// Per-shape read session tokens for Electric access gating (trust mode).
//
// The server gates shape reads with Bearer tokens issued via POST /read_session
// after a PoP challenge. The SDK owns lazy opening, concurrent-open
// deduplication and renewal. This adapter binds it to the active account,
// card recovery and approval UI, and exposes the synchronous bearerFor()
// that Electric's header resolver calls on every long-poll.
//
// Tokens live in memory only — they are secrets (spec §7) and survive neither
// reload nor logout. A server restart drops all sessions; a 401 on a locally
// valid token triggers a fresh open.

import {
	createReadSessions,
	type ReadSessionOpenContext,
	type ReadSessionOutcome,
	type ReadSessionResult,
	type ReadSessions,
} from '@buckitup/pq-client/transport';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { markShapeBlocked, markShapeUnblocked, isShapeBlocked } from './accessGate';
import { transport } from './transport';
import { derivedSigner, sessionAccount } from './sessionIdentities';
import type { SessionToken } from './outbox';

let current: ReadSessions | null = null;
let generation = 0;

type CardRecovery = 'accepted' | 'stale';
const cardRecoveries = new Map<string, Promise<CardRecovery>>();
let cardRecoveryEpoch = 0;
const cardRecoveryEnded = new Map<string, Error | null>();

const FETCH_TIMEOUT_MS = 15_000;

let encryptionManagerModule: Promise<typeof import('@/libs/EncryptionManagerPQ')> | null = null;
const loadEncryptionManager = () => (encryptionManagerModule ??= import('@/libs/EncryptionManagerPQ'));

// ---------- public API ----------

export function bearerFor(shapeOrTable: string): string {
	return current?.bearer(shapeOrTable) ?? '';
}

export function hasValidToken(shape: string): boolean {
	return current?.hasValidToken(shape) ?? false;
}

export async function handleShapeAuth401(json: { error: string; shape: string }, table?: string): Promise<boolean> {
	const sessions = await signedInSessions();
	if (!sessions) return false;
	return tokenOf(json.shape, await sessions.reopen(json.shape, table)) !== null;
}

export async function openSession(shape: string): Promise<string | null> {
	const sessions = await signedInSessions();
	if (!sessions) return null;
	return tokenOf(shape, await sessions.open(shape));
}

export function invalidateSession(shape: string): void {
	current?.invalidate(shape);
}

export async function whenSignedIn(): Promise<void> {
	const { EncryptionManagerPQ } = await loadEncryptionManager();
	const em = EncryptionManagerPQ.getInstance();
	if (em.isAuth) return;
	await new Promise<void>((resolve) => {
		const onAuthChange = (event: Event) => {
			if (!(event as CustomEvent<{ isAuthenticated?: boolean }>).detail?.isAuthenticated) return;
			em.removeEventListener('authChange', onAuthChange);
			resolve();
		};
		em.addEventListener('authChange', onAuthChange);
	});
}

// ---------- read sessions as the notes identity ----------
//
// A note's dialog is read as the notes identity, never with a session of the
// account: the account's token on a note's shape would tie the two
// (chat: pq_notes_to_self.proposed.md § Access modes). Only `trust` asks for
// one; the notes identity's read scope comes from the account's vouch
// (notesAccess.ts).
//
// The sessions belong to the account session they were opened in
// (sessionGuard.ts): pinned to its token, they give out nothing, open
// nothing and keep nothing once it changes — another account, or the same
// one signed in again. And a token is given only to a read of that notes
// identity's own shapes (`owns`): a collection of another account's note,
// left over from before a switch, never carries this one's.

/** Whether a read belongs to the notes identity `notesHash`. */
export type NotesReadOwner = (notesHash: string) => boolean;

let notes: { sessions: ReadSessions; pinned: SessionToken } | null = null;

// The session fencing (sessionGuard.ts, over the outbox's session token), loaded
// with the first notes session: this module is on every shape read's path,
// which must not pull in the outbox.
type Fencing = typeof import('./sessionGuard') & Pick<typeof import('./outbox'), 'currentSessionToken' | 'sameSessionToken'>;
let fencing: Fencing | null = null;
const loadFencing = async (): Promise<Fencing> => {
	if (!fencing) {
		const [guard, { currentSessionToken, sameSessionToken }] = await Promise.all([import('./sessionGuard'), import('./outbox')]);
		fencing = { ...guard, currentSessionToken, sameSessionToken };
	}
	return fencing;
};
const stillPinned = (pinned: SessionToken) => !!fencing && (fencing.sameSessionToken(pinned, fencing.currentSessionToken()));
let notesRefusedListener: ((account: string) => void) | null = null;
let notesOpenedListener: ((account: string) => void) | null = null;
let notesCardAwaitedListener: ((account: string) => void) | null = null;
let notesReadWaiters: Array<() => void> = [];

/** Called with the account whose notes identity the trust chain refused a read session. */
export function onNotesReadRefused(listener: ((account: string) => void) | null): void {
	notesRefusedListener = listener;
}

/** Called with the account a read of whose notes identity parked waiting for its card on the server. */
export function onNotesCardAwaited(listener: ((account: string) => void) | null): void {
	notesCardAwaitedListener = listener;
}

/** Called with the account whose notes identity opened a read session. */
export function onNotesReadOpened(listener: ((account: string) => void) | null): void {
	notesOpenedListener = listener;
}

/**
 * A read of the notes identity's that was parked (refused, or waiting for its
 * card) got its rows: whatever opened it — a session, or a server no longer
 * gating reads — the wait it reported is over (notesAccess.ts).
 */
export function notesReadSucceeded(owns: NotesReadOwner): void {
	let account: string;
	try {
		account = sessionAccount();
		if (!owns(derivedSigner(account, { kind: 'notes' }).userHash)) return;
	} catch {
		return;
	}
	notesOpenedListener?.(account);
}

let notesCardAwaited = false;

/**
 * Resolves when the notes identity's read access may have changed, or its
 * session ended: the parked read tries again. `card`: the read waits for the
 * notes identity's card to reach the server (notesCardAwaited).
 */
export function waitForNotesReadAccess(reason: 'access' | 'card' = 'access'): Promise<void> {
	const parked = new Promise<void>((resolve) => { notesReadWaiters.push(resolve); });
	if (reason === 'card') {
		notesCardAwaited = true;
		try {
			notesCardAwaitedListener?.(sessionAccount());
		} catch {
			/* no account open: nothing retries it */
		}
	}
	return parked;
}

/** Whether a parked read waits for the notes identity's card (notesAccess.ts watches the outbox for it). */
export function isNotesCardAwaited(): boolean {
	return notesCardAwaited;
}

/** Wakes the reads parked on waitForNotesReadAccess, to open their sessions again. */
export function notesReadAccessChanged(): void {
	notesCardAwaited = false;
	for (const resolve of notesReadWaiters.splice(0)) resolve();
}

const notesCurrent = (): ReadSessions | null => (notes && stillPinned(notes.pinned) ? notes.sessions : null);

/** The notes identity's token for a shape, for a read it `owns`; '' otherwise. */
export function notesBearerFor(shapeOrTable: string, owns: NotesReadOwner): string {
	const sessions = notesCurrent();
	return sessions && owns(sessions.userHash) ? sessions.bearer(shapeOrTable) ?? '' : '';
}

/**
 * Opens (again) the notes identity's session for a shape a read it `owns`
 * asked one for: `opened`; `refused` by the trust chain; `no_card`, the
 * server holds no card of the notes identity yet (it goes out with the first
 * note write, and the read waits for it); or `unavailable` (no account open,
 * a read of another notes identity, the session changed under it, no answer).
 */
export async function openNotesSession(shape: string, table: string | undefined, owns: NotesReadOwner): Promise<'opened' | 'refused' | 'no_card' | 'unavailable'> {
	const opened = notesSessions(await loadFencing());
	if (!opened || !owns(opened.sessions.userHash)) return 'unavailable';
	try {
		const result = await opened.sessions.reopen(shape, table);
		if (!stillPinned(opened.pinned)) return 'unavailable';
		if (result.kind === 'opened') return 'opened';
		if (result.kind === 'unknown_user') return 'no_card';
		return result.kind === 'not_in_trust_chain' ? 'refused' : 'unavailable';
	} catch {
		return 'unavailable';
	}
}

function dropNotesSessions(): void {
	notes?.sessions.dispose();
	notes = null;
	notesReadAccessChanged();
}

function notesSessions({ pinActiveSession, assertSessionUnchanged, sameSessionToken }: Fencing): { sessions: ReadSessions; pinned: SessionToken } | null {
	let account: string;
	let identity: ReturnType<typeof derivedSigner>;
	let pinned: SessionToken;
	try {
		account = sessionAccount();
		identity = derivedSigner(account, { kind: 'notes' });
		pinned = pinActiveSession(account, 'notes read session');
	} catch {
		if (notes) dropNotesSessions();
		return null;
	}
	if (notes && (!sameSessionToken(notes.pinned, pinned) || notes.sessions.userHash !== identity.userHash)) dropNotesSessions();
	if (notes) return notes;
	const sessions = createReadSessions({
		transport,
		identity: {
			userHash: identity.userHash,
			sign: async (message) => {
				// never signs for a session that has ended
				assertSessionUnchanged(pinned, 'notes read session');
				const key = await identity.signingKey();
				try {
					return ml_dsa87.sign(message, key);
				} finally {
					key.fill(0);
				}
			},
		},
		timeoutMs: FETCH_TIMEOUT_MS,
		// No card is written to read: the notes identity's card goes out with its first write.
		onOutcome: (_shape, outcome) => {
			if (!stillPinned(pinned)) return;
			if (outcome.kind === 'opened') notesOpenedListener?.(account);
			if (outcome.kind === 'not_in_trust_chain') notesRefusedListener?.(account);
		},
	});
	notes = { sessions, pinned };
	return notes;
}

export function clearSessions(): void {
	dropNotesSessions();
	current?.dispose();
	current = null;
	cardRecoveries.clear();
	cardRecoveryEnded.clear();
	generation++;
}

// ---------- internals ----------

type EncryptionManager = InstanceType<typeof import('@/libs/EncryptionManagerPQ').EncryptionManagerPQ>;

function tokenOf(shape: string, result: ReadSessionResult): string | null {
	if (result.kind === 'opened') return result.token;
	if (result.kind === 'refused') throw new Error(`read_session for ${shape}: HTTP ${result.status}`);
	return null;
}

async function signedInSessions(): Promise<ReadSessions | null> {
	const gen = generation;
	const { EncryptionManagerPQ } = await loadEncryptionManager();
	if (gen !== generation) return null;
	const em = EncryptionManagerPQ.getInstance();
	if (!em.isAuth) return null;
	const userHash = em.currentUserHash as string | null;
	if (!userHash) return null;
	if (current && current.userHash !== userHash) {
		current.dispose();
		current = null;
	}
	current ??= createReadSessions({
		transport,
		identity: { userHash, sign: (message) => em.signChallenge(message) },
		timeoutMs: FETCH_TIMEOUT_MS,
		openSession: (shape, context) => openWithCardRecovery(em, shape, context, gen),
		onOutcome: noteOutcome,
	});
	return current;
}

function noteOutcome(shape: string, outcome: ReadSessionOutcome): void {
	if (outcome.kind === 'opened' && isShapeBlocked(outcome.shape)) markShapeUnblocked(outcome.shape);
	if (outcome.kind === 'not_in_trust_chain') markShapeBlocked(shape);
}

async function openWithCardRecovery(
	em: EncryptionManager, shape: string, context: ReadSessionOpenContext, gen: number,
): Promise<ReadSessionOutcome> {
	const stale = () => gen !== generation;
	const epoch = cardRecoveryEpoch;
	const request = { signal: context.signal };
	const first = await transport.openReadSession(context.userHash, shape, context.sign, request);
	if (first.kind !== 'unknown_user') return first;

	if (!(await recoverCard(em, context.userHash, epoch, stale)) || stale()) return first;
	const retry = await transport.openReadSession(context.userHash, shape, context.sign, request);
	if (retry.kind === 'unknown_user' && !stale()) cardRecoveryEnded.set(context.userHash, null);
	return retry;
}

async function recoverCard(em: EncryptionManager, userHash: string, epoch: number, stale: () => boolean): Promise<boolean> {
	if (cardRecoveryEnded.has(userHash)) {
		const failure = cardRecoveryEnded.get(userHash);
		if (failure) throw failure;
		return false;
	}
	if (epoch !== cardRecoveryEpoch) return true;
	let recovery = cardRecoveries.get(userHash);
	if (!recovery) {
		recovery = em.recoverOwnCard(userHash) as Promise<CardRecovery>;
		const running = recovery;
		cardRecoveries.set(userHash, running);
		void running.then(
			(outcome) => { if (outcome === 'accepted' && cardRecoveries.get(userHash) === running) cardRecoveryEpoch++; },
			(e: unknown) => { if (cardRecoveries.get(userHash) === running) cardRecoveryEnded.set(userHash, e instanceof Error ? e : new Error(String(e))); },
		).finally(() => { if (cardRecoveries.get(userHash) === running) cardRecoveries.delete(userHash); });
	}
	try {
		return (await recovery) === 'accepted';
	} catch (e) {
		if (stale()) return false;
		throw e;
	}
}
