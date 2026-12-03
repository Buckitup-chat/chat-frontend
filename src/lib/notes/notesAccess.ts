// The access the notes identity needs on a gated server (chat:
// pq_notes_to_self.proposed.md § Access modes). In `guarded` and `trust` the
// account vouches for its notes identity, as for anyone it invites: the
// SDK's contact-access grant of device storage read and write, issued by the
// account (contactVouches.ts, EncryptionManagerPQ.setContactAccess).
//
// It is asked for on demand: when the server first refuses the notes
// identity — a write held `not_in_trust_chain` (outbox approval scope
// `notes:<shape>`) or, in `trust`, a refused read session — never before, so
// an `open` server never sees the vouch. Once the grant is confirmed by
// verified rows, the held writes are sent again and parked reads reopen.
// A grant the server still refuses means the notes identity, one step
// further from the owner than the account, is past the owner's maximum chain
// depth: that is said, not retried silently. A confirmed grant is the
// client's preflight only; admission is the server's answer to the next write.
//
// Parked note reads (collections.ts) try again on every pass while one waits:
// paced by the same backoff, at once on reconnect and on "Check again". Access
// can change by other ways than this vouch (the owner's own vouch, the server
// leaving `trust`), so a read is never left waiting on the grant alone. A
// read that opens ends the wait.
//
// A read parked before the notes identity's card is on the server wakes when
// the card is accepted. The tab that sent it wakes its own reads (ingest.ts);
// every other tab of the account learns it from the outbox's change
// notification, which reaches them all: a notes card it saw queued that is
// queued no more. One wake per card, whatever else the outbox does. A card
// published by another device of the account passes through no outbox here:
// such reads also try again on this module's backoff — no vouch asked for, no
// status shown, and no card written to read — until one opens.
import { contactAccessView, type ContactAccessView } from '@buckitup/pq-client/contactAccess';
import { contactAccess } from '@/lib/data/contactVouches';
import { onDerivedApprovalHolds, type HeldWriteProbe } from '@/lib/data/ingest';
import { isNotesCardAwaited, notesReadAccessChanged, onNotesCardAwaited, onNotesReadOpened, onNotesReadRefused } from '@/lib/data/readSession';
import { onOutboxChange, pendingEntries } from '@/lib/data/outbox';
import { sessionAccount } from '@/lib/data/sessionIdentities';

export type NotesAccessState =
	/** Nothing of the notes waits on access. */
	| 'open'
	/** The account's vouch for its notes identity is being issued or confirmed. */
	| 'authorizing'
	/** The account itself is not approved on this server yet, so it cannot vouch. */
	| 'account_waits'
	/** The server has no owner yet. */
	| 'no_owner'
	/** The server's identity or vouches cannot be read now. */
	| 'device_unavailable'
	/** Vouched, and still refused: the account is at the owner's maximum chain depth. */
	| 'too_deep';

const RETRY_MS = 15_000;
const RETRY_MAX_MS = 300_000;

interface Need {
	account: string;
	/** Approval scopes of the notes identity holding writes. */
	scopes: string[];
	probe: ((scope: string) => Promise<HeldWriteProbe>) | null;
	/** A read session of the notes identity was refused. */
	readRefused: boolean;
	/** A read of the notes identity waits for its card on the server. */
	cardAwaited: boolean;
	/** The last pass found the grant confirmed. */
	granted: boolean;
}

let need: Need | null = null;
let current: { account: string; state: NotesAccessState } | null = null;
const listeners = new Set<() => void>();
let running: Promise<void> | null = null;
let again = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let delay = RETRY_MS;
let stopOutboxWatch: (() => void) | null = null;
/** A notes card of the account was queued at the last outbox change seen. */
let cardQueued = false;

/** The notes access state of `account`; `open` for any other account. */
export function notesAccessState(account: string | null | undefined): NotesAccessState {
	return account && current?.account === account ? current.state : 'open';
}

export function onNotesAccessChange(listener: () => void): () => void {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
}

/** Takes the notes identity's holds and read refusals of the signed-in account from now on. */
export function startNotesAccess(): void {
	onDerivedApprovalHolds(holdsChanged);
	onNotesReadRefused(readRefused);
	onNotesReadOpened(readOpened);
	onNotesCardAwaited(cardAwaited);
	if (typeof window !== 'undefined') window.addEventListener('online', retryNotesAccess);
	stopOutboxWatch?.();
	cardQueued = false;
	stopOutboxWatch = onOutboxChange((userHash) => void outboxChanged(userHash));
	// a card queued before this tab started counts as seen
	try {
		void outboxChanged(sessionAccount());
	} catch {
		/* no account open: nothing is watched for */
	}
}

/** Forgets everything: the session ended. Parked reads wake, and stop: their session is gone. */
export function stopNotesAccess(): void {
	onDerivedApprovalHolds(null);
	onNotesReadRefused(null);
	onNotesReadOpened(null);
	onNotesCardAwaited(null);
	if (typeof window !== 'undefined') window.removeEventListener('online', retryNotesAccess);
	stopOutboxWatch?.();
	stopOutboxWatch = null;
	cardQueued = false;
	if (timer) clearTimeout(timer);
	timer = null;
	need = null;
	again = false;
	delay = RETRY_MS;
	set(null);
	notesReadAccessChanged();
}

/** Asks again now (reconnect, "check again"), with the retry delay reset. */
export function retryNotesAccess(): void {
	if (!need) return;
	delay = RETRY_MS;
	kick();
}

async function outboxChanged(userHash: string): Promise<void> {
	let account: string;
	try {
		account = sessionAccount();
	} catch {
		return;
	}
	if (userHash !== account) return;
	let queued: boolean;
	try {
		queued = (await pendingEntries(account)).some((e) => (e.status ?? 'pending') === 'pending' && e.signer?.kind === 'notes' && e.relation === 'user_cards');
	} catch {
		return; // unreadable now: the next change tells
	}
	const sent = cardQueued && !queued;
	cardQueued = queued;
	if (sent && isNotesCardAwaited()) notesReadAccessChanged();
}

const needFor = (account: string): Need => {
	if (need?.account !== account) need = { account, scopes: [], probe: null, readRefused: false, cardAwaited: false, granted: false };
	return need;
};

const waiting = (n: Need) => n.scopes.length > 0 || n.readRefused || n.cardAwaited;
/** Waiting on access, not only on the card: a vouch may be asked for and a status shown. */
const waitingOnAccess = (n: Need) => n.scopes.length > 0 || n.readRefused;

function holdsChanged(account: string, scopes: string[], probe: (scope: string) => Promise<HeldWriteProbe>): void {
	const notesScopes = scopes.filter((scope) => scope.startsWith('notes:'));
	if (!notesScopes.length && need?.account !== account) return;
	const n = needFor(account);
	n.scopes = notesScopes;
	n.probe = probe;
	if (!waiting(n)) {
		if (timer) clearTimeout(timer);
		timer = null;
		set({ account, state: 'open' });
		return;
	}
	kick();
}

function readRefused(account: string): void {
	const n = needFor(account);
	// Refused after the grant was confirmed: the chain does not reach the notes identity.
	if (n.granted) set({ account, state: 'too_deep' });
	n.readRefused = true;
	// The first refusal acts at once; one while a pass runs or is scheduled (a
	// woken read refused again) waits for it, so refusals never drive a loop.
	if (!running && !timer) kick();
}

// The card may come from another device of the account: the next try is the backoff's, never at once.
function cardAwaited(account: string): void {
	const n = needFor(account);
	n.cardAwaited = true;
	if (!running) schedule();
}

function readOpened(account: string): void {
	const n = need;
	if (n?.account !== account || (!n.readRefused && !n.cardAwaited)) return;
	n.readRefused = false;
	n.cardAwaited = false;
	if (waiting(n)) return;
	if (timer) clearTimeout(timer);
	timer = null;
	delay = RETRY_MS;
	set({ account, state: 'open' });
}

function kick(): void {
	if (timer) clearTimeout(timer);
	timer = null;
	if (running) {
		again = true;
		return;
	}
	running = (async () => {
		do {
			again = false;
			await pass().catch((e) => console.warn('[notesAccess] pass failed:', e));
			// Parked reads try again after every pass: access may have changed however it was given,
			// and a card may have reached the server from another device.
			if (need?.readRefused || need?.cardAwaited) notesReadAccessChanged();
		} while (again);
	})().finally(() => {
		running = null;
		schedule();
	});
}

function schedule(): void {
	if (!need || !waiting(need) || timer) return;
	timer = setTimeout(() => {
		timer = null;
		kick();
	}, delay);
	delay = Math.min(delay * 2, RETRY_MAX_MS);
}

function set(next: { account: string; state: NotesAccessState } | null): void {
	if (current?.account === next?.account && current?.state === next?.state) return;
	current = next;
	for (const listener of listeners) {
		try { listener(); } catch (e) { console.warn('[notesAccess] listener threw:', e); }
	}
}

const stateOfView = (view: ContactAccessView): NotesAccessState => {
	if (view.notice === 'no-owner' || view.notice === 'last:skipped:no-owner') return 'no_owner';
	if (view.notice === 'unavailable') return 'device_unavailable';
	if (view.notice === 'cannot-grant' || view.notice === 'grant-not-in-effect' || view.notice === 'last:skipped:not-vouched') return 'account_waits';
	return 'authorizing';
};

async function pass(): Promise<void> {
	const n = need;
	if (!n || !waitingOnAccess(n)) return;
	const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
	const em = EncryptionManagerPQ.getInstance();
	const notesHash: string | null = em.currentUserHash === n.account ? em.notesUserHash : null;
	if (!notesHash) return;
	const stillNeeded = () => need === n && em.currentUserHash === n.account;

	if (current?.account !== n.account || current.state === 'open') set({ account: n.account, state: 'authorizing' });
	let view: ContactAccessView;
	try {
		view = contactAccessView(await contactAccess.snapshot(n.account, notesHash));
		if (view.confirmed !== 'granted' && !view.pending && view.canChange) {
			await em.setContactAccess(n.account, notesHash, true);
			if (!stillNeeded()) return;
			view = contactAccessView(await contactAccess.snapshot(n.account, notesHash));
		}
	} catch {
		if (stillNeeded()) set({ account: n.account, state: 'device_unavailable' });
		return;
	}
	if (!stillNeeded()) return;
	// A grant whose issuer has lost its own access gives nothing: the account waits first.
	if (view.confirmed !== 'granted' || view.inEffect === false) {
		n.granted = false;
		set({ account: n.account, state: stateOfView(view) });
		return;
	}

	n.granted = true;
	const verdicts: HeldWriteProbe[] = [];
	for (const scope of n.scopes) verdicts.push(n.probe ? await n.probe(scope) : 'unknown');
	if (!stillNeeded()) return;
	if (verdicts.includes('refused')) set({ account: n.account, state: 'too_deep' });
	// A refused read decides on its next try, woken after this pass: opened, or refused again (too deep).
	else if (verdicts.every((v) => v === 'accepted') && !n.readRefused) set({ account: n.account, state: 'open' });
}
