// Durable application writes over the SDK's /ingest_each transport and
// per-row outcome classification. Each row is committed independently;
// earlier accepted rows remain committed if a later row is refused. The app
// retains outbox state and uses txids to reconcile optimistic collections.
//
// Idempotency: a unique-key conflict ("has already been taken") is NOT
// success by itself — the server row may be a different revision, and
// swallowing the conflict silently loses updates. The retry wrapper treats a
// conflict as applied only after proving the server row carries our exact
// signature (see confirm.ts).
import { api } from '@/api/client';
import { unanswered } from './transport';
import { mutationAppliedOnServer, derivedRowAppliedOnServer, type MutationLike } from './confirm';
import { discoverDependencies, reconcileAccepted } from './coordinator';
import { OWNER_FIELD, ownerOf } from './writeContracts';
import { VaultLockedError, AccountMismatchError, resolveSigningKey, type SigningKeySource } from './keyCustody';
import { derivedSigner, sessionAccount, type DerivedSigner } from './sessionIdentities';
import { readDeviceIdentity } from './deviceOwner';
import { readShapeOnce } from './shapeRead';
import { notesReadAccessChanged } from './readSession';
import { markSignedRows, noteWriteRefusal } from './noteDialogs';
import {
	enqueue, stopDrainLoop as stopOutboxLoop, awaitEntryOutcome, dependencyBlockFor, wakeAccountSender, releaseNetworkBackoffs,
	approvalHeldShapes, approvalProbeCandidate, isDerivedApprovalScope, sendApprovalProbe, onApprovalHeldChange, AWAITING_APPROVAL_MESSAGE, AWAITING_OWNER_MESSAGE,
	awaitDeliveryVerdict, submitEntryToSender, SessionFencedError, dependencyCandidates, DependencyDiscoveryError, wakeOutbox, markEntryDispatching,
	type HeldReason, type DeliveryVerdict, type DiscoveryOutcome, type EntryOutcome, type OutboxEntry,
} from './outbox';
import { setWriteProber, syncBlockedWrites } from './accessGate';
import type { IngestRowResult } from '@buckitup/pq-client/types';
import {
	checkResults, classifyRowResult, NOT_IN_TRUST_CHAIN, TransportError, validationReasons,
	type ValidationReason, type WriteRejection,
} from '@buckitup/pq-client/transport';
import { notifyServerAnswered } from './intentRetry';

export class IngestError extends Error {
	/** true when retrying can never succeed (server-side validation) */
	permanent: boolean;
	/** true when every failed row is a unique-key conflict — candidate for identity check */
	uniqueConflictOnly: boolean;
	/** indexes of the rows that actually conflicted (never rows the server accepted) */
	conflictIndexes: number[];
	status: number | null;
	results: IngestRowResult[] | null;
	/** true when no answer came back at all: a fact about connectivity, not about this write */
	network: boolean;
	approvalBlocked: boolean;
	blockedIndexes: number[];
	/** true when the write waits for the device to have an owner (requireOwnerOrCard) */
	ownerAwaited: boolean;

	constructor(
		message: string,
		opts: {
			permanent?: boolean;
			uniqueConflictOnly?: boolean;
			conflictIndexes?: number[];
			status?: number | null;
			results?: IngestRowResult[] | null;
			network?: boolean;
			approvalBlocked?: boolean;
			blockedIndexes?: number[];
			ownerAwaited?: boolean;
		} = {}
	) {
		super(message);
		this.name = 'IngestError';
		this.permanent = opts.permanent ?? false;
		this.uniqueConflictOnly = opts.uniqueConflictOnly ?? false;
		this.conflictIndexes = opts.conflictIndexes ?? [];
		this.status = opts.status ?? null;
		this.results = opts.results ?? null;
		this.network = opts.network ?? false;
		this.approvalBlocked = opts.approvalBlocked ?? false;
		this.blockedIndexes = opts.blockedIndexes ?? [];
		this.ownerAwaited = opts.ownerAwaited ?? false;
	}
}

export { NOT_IN_TRUST_CHAIN };

const rejectionOf = (r: IngestRowResult): WriteRejection | null => {
	const outcome = classifyRowResult(r);
	return outcome.kind === 'rejected' ? outcome.rejection : null;
};

const isApprovalBlocked = (r: IngestRowResult): boolean => rejectionOf(r)?.kind === 'gate';

const validationHas = (r: IngestRowResult, reason: ValidationReason): boolean =>
	r.status === 'error' && r.error === 'validation_failed' && validationReasons(r.details).has(reason);

const isUniqueConflict = (r: IngestRowResult): boolean => validationHas(r, 'unique_conflict');

const isTimestampNotNewer = (r: IngestRowResult): boolean => validationHas(r, 'stale_timestamp');

const isExistsConflict = (r: IngestRowResult): boolean => rejectionOf(r)?.kind === 'exists';

function validateBatchResults(results: unknown, mutationCount: number, status: number): IngestRowResult[] {
	try {
		return checkResults(results, mutationCount, status);
	} catch (e) {
		if (e instanceof TransportError) throw new IngestError(e.message, { permanent: false, status });
		throw e;
	}
}

let writesHeldFor: string | null = null;

/**
 * Holds every write while `userHash` (an identity opened offline from a card
 * the server confirmed before) waits for the live card check; null releases.
 * The session's owner sets and clears it (EncryptionManagerPQ).
 */
export function holdWrites(userHash: string | null): void {
	writesHeldFor = userHash;
}

export interface SendResult {
	txids: number[];
	results: IngestRowResult[];
}

/**
 * Send one logical transaction of mutations. Throws IngestError:
 * permanent=true → drop the write (rollback optimistic state, surface to UI),
 * permanent=false → transient, caller may retry.
 * uniqueConflictOnly=true → all failures are key conflicts; the retry wrapper
 * may resolve them via the signature identity check.
 */
export async function sendMutations(mutations: unknown[], signSkey: Uint8Array): Promise<SendResult> {
	// Held as no connection is: the write stays queued and is retried once released.
	if (writesHeldFor) throw new IngestError(`ingest held: ${writesHeldFor}'s card is not confirmed by the server yet`, { permanent: false, network: true });
	let resp: Response;
	try {
		resp = await api.ingestWithAuthEach(mutations, signSkey);
	} catch (e) {
		if (e instanceof VaultLockedError || e instanceof AccountMismatchError) throw e;
		// Only a request that got no answer — fetch failed or timed out — is a
		// fact about connectivity; a server that answered with garbage is not.
		throw new IngestError(`ingest network error: ${e}`, { permanent: false, network: unanswered(e) });
	}

	// Any answer below 500 proves the connection, whatever it says about the
	// write; a 429 asks for a pause, not for more requests.
	if (resp.status < 500 && resp.status !== 429) notifyServerAnswered();

	// The server reports per-row outcomes in the body even on 4xx.
	let body: { results?: IngestRowResult[] } | null = null;
	try {
		body = await resp.json();
	} catch {
		/* non-JSON body */
	}

	const results = validateBatchResults(body?.results, mutations.length, resp.status);

	// A PK conflict the server can resolve itself against a registered Shape
	// module comes back as status "exists" (HTTP 200, not "error"), with its
	// own verdict on whether our row IS the stored one: `conflicted: false`
	// is an idempotent retry — already applied by an earlier attempt whose
	// response we never saw — and must be treated as success, not failure.
	// `conflicted: true` is a genuine different-revision conflict and, like
	// the text-matched fallback below, a final verdict worth retrying.
	const isResolvedConflict = (r: IngestRowResult): boolean => {
		const rejection = rejectionOf(r);
		return rejection?.kind === 'exists' && !rejection.conflicted;
	};

	const failed = results.filter((r) => r.status !== 'ok' && !isResolvedConflict(r));
	const blockedIndexes = failed.filter(isApprovalBlocked).map((r) => r.index);
	if (failed.length > 0 && blockedIndexes.length === failed.length) {
		throw new IngestError(
			`ingest: ${blockedIndexes.length}/${results.length} rows wait for approval by the device owner (${NOT_IN_TRUST_CHAIN})`,
			{ permanent: false, approvalBlocked: true, blockedIndexes, status: resp.status, results }
		);
	}
	if (failed.length > 0) {
		// A 422 row outcome is the server's final verdict — validation or a
		// business rule (e.g. "cannot react to own message"). Retrying the
		// same signed mutation can never change it; only network-level
		// failures (5xx, 429, no response) are worth retrying.
		const permanent = resp.status === 422;
		const isConflict = (r: IngestRowResult) => isExistsConflict(r) || isUniqueConflict(r) || isTimestampNotNewer(r);
		const uniqueConflictOnly = failed.every(isConflict);
		// Only the rows the server actually rejected need an identity check;
		// rows it reported as ok are already confirmed by this response and
		// must not be made to depend on shape propagation.
		const conflictIndexes = failed.filter(isConflict).map((r) => r.index);
		throw new IngestError(
			`ingest rejected ${failed.length}/${results.length} rows: ${JSON.stringify(failed[0]?.details || failed[0]?.error)}`,
			{ permanent, uniqueConflictOnly, conflictIndexes, blockedIndexes, status: resp.status, results }
		);
	}

	return {
		txids: results.filter((r) => typeof r.txid === 'number').map((r) => r.txid as number),
		results,
	};
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface RetryOptions {
	retries?: number;
	/**
	 * In-process retries after a request that got no answer at all; defaults
	 * to `retries`. A write already in the outbox keeps at most one: beyond a
	 * lost response its retry belongs to the outbox schedule, and waiting here
	 * would hold the send lock that every other write of the account needs.
	 */
	networkRetries?: number;
	baseDelayMs?: number;
	maxDelayMs?: number;
	/** Identity check for unique-key conflicts; overridable for tests. */
	confirmApplied?: (mutation: MutationLike, opts?: { attempts?: number; delayMs?: number }) => Promise<boolean>;
}

/**
 * sendMutations + exponential backoff for transient failures.
 *
 * A unique-conflict outcome is resolved through the identity check: if the
 * server already holds exactly our signed rows (e.g. a retry after a network
 * error where the first attempt actually landed), that is success; otherwise
 * it is a permanent conflict surfaced to the caller.
 */
export async function sendMutationsWithRetry(
	mutations: unknown[],
	signSkey: Uint8Array,
	opts: RetryOptions = {}
): Promise<SendResult> {
	const {
		retries = 4,
		baseDelayMs = 1000,
		maxDelayMs = 30000,
		confirmApplied = mutationAppliedOnServer,
	} = opts;
	const networkRetries = opts.networkRetries ?? retries;
	let lastError: unknown;

	for (let attempt = 0; attempt <= retries; attempt++) {
		try {
			return await sendMutations(mutations, signSkey);
		} catch (e) {
			lastError = e;

			if (e instanceof IngestError && e.uniqueConflictOnly) {
				const confirmations = await Promise.all(
					e.conflictIndexes.map((index) => confirmApplied(mutations[index] as MutationLike))
				);
				if (confirmations.every(Boolean)) {
					const txids = (e.results ?? [])
						.filter((r) => typeof r.txid === 'number')
						.map((r) => r.txid as number);
					return { txids, results: e.results ?? [] };
				}
				throw new IngestError('conflicting row already exists on the server with different content', {
					permanent: true,
					uniqueConflictOnly: true,
					conflictIndexes: e.conflictIndexes,
					status: e.status,
					results: e.results,
				});
			}

			if (e instanceof IngestError && (e.permanent || e.approvalBlocked)) throw e;
			if (e instanceof VaultLockedError || e instanceof AccountMismatchError) throw e;
			if (attempt === retries) break;
			if (e instanceof IngestError && e.network && attempt >= networkRetries) break;
			const delay = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
			await sleep(delay + Math.random() * delay * 0.25);
		}
	}
	throw lastError;
}

// Re-exported so callers can attribute a durable intent (intents.ts, §3.1) to
// its owner before a mutation exists to read syncMetadata.relation from.
export { OWNER_FIELD };

/** Durable storage refused the write — the mutation was NOT sent. */
export class DurabilityError extends Error {
	constructor() {
		super('This message could not be stored for sending. Nothing was sent — try again.');
		this.name = 'DurabilityError';
	}
}

export interface DeliveryHandle {
	outboxId: string | null;
	phase: 'accepted' | 'queued';
	result?: SendResult;
	acceptance: Promise<EntryOutcome>;
	held?: { reason: HeldReason | 'state_unconfirmed'; message: string };
}

export interface LiveSendOptions {
	onDurable?: (outboxId: string) => void | Promise<void>;
	sourceIntentId?: string;
	excludeFromDependencies?: string[];
	targeted?: boolean;
	fileIds?: string[];
	/** The write is signed by this identity derived from the open account, not by the account. */
	signer?: DerivedSigner;
	/** A notes-list write: the changes its row was planned from, kept on the outbox entry. */
	notesOps?: unknown[];
	/** A keyring write: the patch its row was planned from, kept on the outbox entry. */
	jsonPatch?: Record<string, unknown>;
}

export async function sendMutationsAndAwaitShape(
	mutations: unknown[],
	signSkey: SigningKeySource,
	opts: LiveSendOptions = {}
): Promise<DeliveryHandle> {
	// A derived identity's write is the account's record: it queues, seals and
	// replays in the account's outbox, which keeps who signs it (sessionIdentities.ts).
	markSignedRows(mutations, opts.signer);
	const owner = opts.signer ? sessionAccount() : ownerOf(mutations);
	if (opts.signer && derivedSigner(owner, opts.signer).userHash !== ownerOf(mutations)) {
		throw new Error('sendMutationsAndAwaitShape: the rows are not the derived signer\'s');
	}
	// Whatever the caller, the account never signs a row into a note's dialog,
	// nor opens a dialog with an identity of a note, and a note's identity
	// writes only its own rows (noteDialogs.ts). Refused before it is stored.
	const refusal = noteWriteRefusal(mutations, opts.signer);
	if (refusal) throw Object.assign(new Error(`sendMutationsAndAwaitShape: ${refusal}`), { permanent: true });
	let discovery: DiscoveryOutcome;
	try {
		discovery = await discoverDependencies(mutations, owner, opts.excludeFromDependencies, opts.fileIds ? { fileIds: opts.fileIds } : {});
	} catch (e) {
		discovery = { kind: 'blocked', block: dependencyBlockFor(e, { kind: 'discovery', observedKeys: null }) };
	}
	const extra = {
		...(opts.fileIds?.length ? { fileIds: opts.fileIds } : {}),
		...(opts.signer ? { signer: opts.signer } : {}),
		...(opts.notesOps?.length ? { notesOps: opts.notesOps } : {}),
		...(opts.jsonPatch ? { jsonPatch: opts.jsonPatch, unsent: true } : {}),
	};
	const outboxId = await enqueue(mutations, owner, discovery.kind === 'blocked'
		? { discoveryBlocked: discovery.block, sourceIntentId: opts.sourceIntentId, observeAttempt: true, ...extra }
		: { dependsOn: discovery.dependsOn, sourceIntentId: opts.sourceIntentId, observeAttempt: true, ...extra });
	// ADR §11: a write that cannot be stored fails visibly; nothing is sent.
	if (outboxId === null) throw new DurabilityError();
	await opts.onDurable?.(outboxId);

	const submission = await submitEntryToSender(owner, outboxId, replaySend(owner, signSkey), senderHooks, { targeted: opts.targeted });
	const queued = (acceptance: Promise<EntryOutcome> = awaitEntryOutcome(outboxId, owner)): DeliveryHandle => ({
		outboxId,
		phase: 'queued',
		acceptance,
		...(submission.disposition.kind === 'queued' && submission.disposition.held ? { held: submission.disposition.held } : {}),
	});
	if (submission.disposition.kind === 'queued') return queued();
	if (submission.disposition.kind === 'settled') {
		const { outcome } = submission.disposition;
		return outcome.kind === 'accepted'
			? { outboxId, phase: 'accepted', acceptance: awaitEntryOutcome(outboxId, owner) }
			: queued(Promise.resolve(outcome));
	}

	const attempt = await submission.attempt;
	switch (attempt.kind) {
		case 'accepted':
			return { outboxId, phase: 'accepted', result: attempt.result as SendResult, acceptance: awaitEntryOutcome(outboxId, owner) };
		case 'failed':
			if (attempt.error instanceof IngestError) {
				if (attempt.error.approvalBlocked) return { ...queued(), held: { reason: 'awaiting_approval', message: AWAITING_APPROVAL_MESSAGE } };
				if (attempt.error.ownerAwaited) return { ...queued(), held: { reason: 'awaiting_owner', message: AWAITING_OWNER_MESSAGE } };
			}
			throw attempt.error;
		case 'fenced':
			throw new SessionFencedError(`sendMutationsAndAwaitShape: the session changed before outbox entry ${outboxId} was sent`);
		case 'settled-elsewhere':
			return attempt.outcome.kind === 'accepted'
				? { outboxId, phase: 'accepted', acceptance: awaitEntryOutcome(outboxId, owner) }
				: queued(Promise.resolve(attempt.outcome));
		case 'deferred':
			return queued();
		default: {
			const unknown: never = attempt;
			throw new Error(`sendMutationsAndAwaitShape: unknown attempt ${JSON.stringify(unknown)}`);
		}
	}
}

/**
 * How the sender sends an entry of `account`'s queue: one HTTP request per
 * attempt. A failure is recorded on the entry with its next attempt time, and
 * the outbox schedule is the only retry. A unique-key conflict is still
 * checked against the server's row (our exact signature is success).
 *
 * The request is proven by the rows' author: the account with its own key, or
 * the derived identity the entry names, its key derived from the account's
 * here. Never the account for another author: the server would refuse it, and
 * it would tie the two. The key is taken when the request is made, so a
 * locked account throws VaultLockedError before anything is sent.
 */
const namesDialogOrPeer = (m: unknown): boolean => {
	const row = (m as { modified?: Record<string, unknown>; changes?: Record<string, unknown> } | null)?.modified
		?? (m as { changes?: Record<string, unknown> } | null)?.changes;
	return typeof row?.dialog_hash === 'string' || typeof row?.peer_hash === 'string';
};

/**
 * Marks every note the account's queue names, from a complete read of it. A
 * queue that cannot be read whole leaves the note rules unproven: never "no
 * notes". While the account is locked that is the non-attempt a locked
 * signing key is (VaultLockedError); otherwise the attempt fails, nothing is
 * sent, and the schedule retries it.
 */
async function markQueuedNotes(account: string, signingKey: SigningKeySource): Promise<void> {
	let entries: OutboxEntry[];
	try {
		({ entries } = await dependencyCandidates(account));
	} catch (e) {
		// A locked account throws VaultLockedError here, as at the signing key below.
		await resolveSigningKey(signingKey);
		const reason = e instanceof DependencyDiscoveryError ? e.reason : String((e as Error)?.message ?? e);
		throw new IngestError(`outbox: the note rules cannot be checked, the queue cannot be read whole (${reason})`, { permanent: false });
	}
	for (const e of entries) markSignedRows(e.mutations, e.signer);
}

/** How long a notes-list write waits for the user-storage shape to go live before this attempt waits instead. */
const NOTES_ROW_LIVE_WAIT_MS = 5_000;

/**
 * A notes-list row goes only while it is still planned against the slot's
 * latest revision: its parent is the revision the server holds now, verified
 * (the server checks only that the timestamp is newer, so an older plan would
 * overwrite another device's change). Before every attempt — the first, a
 * retry, after a reload. A row the server already holds, verified, goes and
 * meets it: a sign_hash alone proves nothing, a forged row can carry it.
 * While the latest revision cannot be read or verified the attempt waits; once
 * another revision is the latest, the slot's undelivered notes writes are
 * planned again from their changes (replanNotesWrites) and this row is dropped.
 */
async function requireNotesRowCurrent(account: string, mutations: unknown[]): Promise<void> {
	const row = ((mutations[0] as { modified?: Record<string, unknown>; changes?: Record<string, unknown> } | undefined)?.modified
		?? (mutations[0] as { changes?: Record<string, unknown> } | undefined)?.changes ?? {}) as { uuid?: string; sign_hash?: string | null; parent_sign_hash?: string | null };
	const uuid = String(row.uuid ?? '');
	const [{ getLiveServerStateWithin }, { verifyReplicatedRow }, { getVerifiedSignPkey }] = await Promise.all([
		import('./userStorageBase'), import('./rowVerification'), import('./cardRegistry'),
	]);
	const live = await getLiveServerStateWithin(account, uuid, NOTES_ROW_LIVE_WAIT_MS);
	if (live.state === 'unavailable') {
		throw new IngestError('outbox: a notes-list write waits until the slot\'s latest revision can be read', { permanent: false });
	}
	const tip = live.state === 'found' ? live.row : null;
	if (tip && (await verifyReplicatedRow('user_storage', tip as unknown as Record<string, unknown>, getVerifiedSignPkey)).status !== 'verified') {
		throw new IngestError('outbox: a notes-list write waits until the slot\'s latest revision can be verified', { permanent: false });
	}
	if (tip && tip.sign_hash === row.sign_hash) return;
	if ((tip?.sign_hash ?? null) === (row.parent_sign_hash ?? null)) return;
	const { replanNotesWrites } = await import('./intentRecovery');
	let replanned: boolean;
	try {
		replanned = await replanNotesWrites(account, uuid);
	} catch (e) {
		throw new IngestError(`outbox: a notes-list write planned against an older revision of the slot cannot be planned again now (${String((e as Error)?.message ?? e)})`, { permanent: false });
	}
	if (replanned) wakeOutbox(account);
	throw new IngestError(replanned
		? 'outbox: a notes-list write planned against an older revision of the slot is planned again'
		: 'outbox: a notes-list write planned against an older revision of the slot waits to be planned again', { permanent: false });
}

/**
 * A keyring row (an entry with its `jsonPatch`) goes only while it cannot
 * overwrite a revision it was not built on. Before every attempt, the slot's
 * latest revision is read and verified as for a notes-list row, and:
 *   - it is this row, or the one this row was built on: the row goes;
 *   - no request has carried this row yet (the entry's `unsent` mark): it
 *     never landed, whatever the latest revision's timestamp, and is planned
 *     again from its patch on that revision (replanPatchWrites);
 *   - it is as new as this row or newer, and a request may have carried this
 *     row: it may have landed in an attempt that got no answer, and been
 *     written over since. It goes as it is — the server takes only a newer
 *     timestamp, so it cannot overwrite that revision — and the server's
 *     answer settles it as for any write: the same row stands, or a conflict
 *     the delivery path checks. It is never planned again over that revision;
 *   - it is older than this row, or there is none while this row names one:
 *     this row never landed (the latest revision would be it or newer), and
 *     would replace a revision it was not built on. It is planned again.
 * Planned again, it goes back into the slot's waiting intent with the slot's
 * other keyring rows that never landed, and is dropped.
 * While the latest revision cannot be read or verified the attempt waits. What
 * remains is the time between that read and the server taking the row: a
 * revision another device writes then is still overwritten, since the server
 * checks only the timestamp.
 */
async function requirePatchRowCurrent(account: string, mutations: unknown[], entry: OutboxEntry): Promise<void> {
	const row = ((mutations[0] as { modified?: Record<string, unknown>; changes?: Record<string, unknown> } | undefined)?.modified
		?? (mutations[0] as { changes?: Record<string, unknown> } | undefined)?.changes ?? {}) as {
		uuid?: string; sign_hash?: string | null; parent_sign_hash?: string | null; owner_timestamp?: number | string;
	};
	const uuid = String(row.uuid ?? '');
	const [{ getLiveServerStateWithin }, { verifyReplicatedRow }, { getVerifiedSignPkey }] = await Promise.all([
		import('./userStorageBase'), import('./rowVerification'), import('./cardRegistry'),
	]);
	const live = await getLiveServerStateWithin(account, uuid, NOTES_ROW_LIVE_WAIT_MS);
	if (live.state === 'unavailable') {
		throw new IngestError('outbox: a keyring write waits until the slot\'s latest revision can be read', { permanent: false });
	}
	const tip = live.state === 'found' ? live.row : null;
	if (tip && (await verifyReplicatedRow('user_storage', tip as unknown as Record<string, unknown>, getVerifiedSignPkey)).status !== 'verified') {
		throw new IngestError('outbox: a keyring write waits until the slot\'s latest revision can be verified', { permanent: false });
	}
	if (tip && tip.sign_hash === row.sign_hash) return;
	if ((tip?.sign_hash ?? null) === (row.parent_sign_hash ?? null)) return;
	if (!entry.unsent && tip && Number(tip.owner_timestamp) >= Number(row.owner_timestamp)) return;
	const { replanPatchWrites } = await import('./intentRecovery');
	let replanned: boolean;
	try {
		replanned = await replanPatchWrites(account, uuid, tip ? Number(tip.owner_timestamp) : -1, entry.id);
	} catch (e) {
		throw new IngestError(`outbox: a keyring write built on an older revision of the slot cannot be planned again now (${String((e as Error)?.message ?? e)})`, { permanent: false });
	}
	if (replanned) wakeOutbox(account);
	throw new IngestError(replanned
		? 'outbox: a keyring write built on an older revision of the slot is planned again'
		: 'outbox: a keyring write built on an older revision of the slot waits to be planned again', { permanent: false });
}

const replaySend = (account: string, signingKey: SigningKeySource) => async (mutations: unknown[], entry?: OutboxEntry) => {
	// Its confirmation reads the row's dialog: a note's is read as a note's (noteDialogs.ts).
	markSignedRows(mutations, entry?.signer);
	const author = ownerOf(mutations) || account;
	const signer = entry?.signer ? derivedSigner(account, entry.signer) : null;
	if (author !== (signer?.userHash ?? account)) {
		throw new IngestError('outbox: the rows were not written by the account or the identity of it the entry names', { permanent: true });
	}
	// The note rules hold on every attempt: an entry stored before them, or by
	// another build, is refused for good rather than sent. An account row
	// naming a dialog or a peer is checked against every note the queue names,
	// so a reload checks it before any note is opened.
	if (!signer && mutations.some(namesDialogOrPeer)) await markQueuedNotes(account, signingKey);
	const refusal = noteWriteRefusal(mutations, entry?.signer);
	if (refusal) throw new IngestError(`outbox: ${refusal}`, { permanent: true });
	if (entry?.notesOps?.length && entry.relation === 'user_storage') await requireNotesRowCurrent(account, mutations);
	if (entry?.jsonPatch && entry.relation === 'user_storage') await requirePatchRowCurrent(account, mutations, entry);
	if (signer && entry?.relation === 'user_cards') await requireOwnerOrCard(author);
	const key = signer ? await signer.signingKey() : await resolveSigningKey(signingKey);
	try {
		// From here a request may carry the row: a keyring write records so
		// first, or is not sent this attempt (requirePatchRowCurrent).
		if (entry?.jsonPatch && entry.unsent && !(await markEntryDispatching(entry.id))) {
			throw new IngestError('outbox: a keyring write could not be recorded as sent; it is not sent this attempt', { permanent: false });
		}
		return await sendMutationsWithRetry(mutations, key, {
			retries: 0,
			networkRetries: 0,
			...(signer && entry?.signer ? { confirmApplied: (mutation: MutationLike) => derivedRowAppliedOnServer(mutation, entry.signer) } : {}),
		});
	} finally {
		// A derived key is a copy made for this request (sessionIdentities.ts).
		if (signer) key.fill(0);
	}
};

// The backend makes the first card it takes over HTTP the device's owner
// (OwnerBootstrap): a derived identity's card waits until the device has one,
// so that no identity derived from an account ends up owning a server. A card
// the server already holds goes at once: the insert only meets it, which makes
// no one the owner, and derivedRowAppliedOnServer settles that.
// Waiting for an owner is a hold, not a failure (the entry's ownerHeld): the
// retry schedule asks again, and the card goes once the device has one.
// Both are asked of the server before each attempt, never remembered and never
// taken from a card cache: a node reset leaves the server with neither, while
// the tab and its caches stay as they were.
async function requireOwnerOrCard(cardHash: string): Promise<void> {
	const device = await readDeviceIdentity();
	if (device.kind !== 'identity') {
		// No answer is a fact about the connection; a server's answer is the server's.
		throw new IngestError(`the device's owner could not be read: a derived card waits for it (${device.error})`, { permanent: false, network: device.kind === 'no-answer' });
	}
	if (device.identity.adminHash || await serverHoldsCard(cardHash)) return;
	throw new IngestError('the device has no owner yet: a derived card waits for one', { permanent: false, ownerAwaited: true });
}

/**
 * Whether the server holds a row of `userHash`'s card now, deleted or not: any
 * row means the insert only meets it. A read that got no answer is a fact
 * about the connection, and throws as one; a refused read tells nothing, and
 * counts as no. Read with no credential of the account: the card is a derived
 * identity's, and the account's read session would link the two.
 */
export async function serverHoldsCard(userHash: string): Promise<boolean> {
	try {
		const rows = await readShapeOnce<{ user_hash?: unknown }>('user_cards', `user_hash='${userHash}'`, undefined, { anonymous: true });
		return rows.some((r) => r.user_hash === userHash);
	} catch (e) {
		if (unanswered(e)) throw new IngestError(`whether the server holds the card could not be read: a derived card waits for it (${e})`, { permanent: false, network: true });
		return false;
	}
}

// A derived identity's rows (a note's) keep their accepted snapshot in the
// account's store, the entry's own (coordinator.ts reconcileAccepted).
const senderHooks = {
	reconcile: async (mutations: unknown[], result?: unknown, entry?: OutboxEntry) => {
		await reconcileAccepted(mutations, result, entry?.signer ? { derived: true, signer: entry.signer, account: entry.userHash } : {});
		// The notes identity's card is on the server: reads parked for it can open their sessions now.
		if (entry?.signer?.kind === 'notes' && entry.relation === 'user_cards') notesReadAccessChanged();
	},
	rediscover: (entry: OutboxEntry) => rediscoverDependencies(entry),
};

let approvalSession: { userHash: string; signSkey: SigningKeySource } | null = null;

/**
 * Who takes the approval holds of the identities derived from the account
 * (notesAccess.ts): the account vouches for them itself, so they are not the
 * device owner's to approve and the gate banner does not show them. `probe`
 * sends one held write of a scope and says whether the server took it.
 */
export type DerivedHoldsHandler = (account: string, scopes: string[], probe: (scope: string) => Promise<HeldWriteProbe>) => void;
let derivedHolds: DerivedHoldsHandler | null = null;
export function onDerivedApprovalHolds(handler: DerivedHoldsHandler | null): void {
	derivedHolds = handler;
}

async function syncApprovalHeld(userHash: string): Promise<void> {
	if (approvalSession?.userHash !== userHash) return;
	let scopes: Set<string>;
	try {
		scopes = await approvalHeldShapes(userHash);
	} catch {
		return; // unreadable now: the gate keeps what it showed
	}
	if (approvalSession?.userHash !== userHash) return;
	const derived = [...scopes].filter(isDerivedApprovalScope);
	syncBlockedWrites(userHash, [...scopes].filter((scope) => !isDerivedApprovalScope(scope)));
	derivedHolds?.(userHash, derived, (scope) => probeHeldScope(userHash, scope));
}

/**
 * What one held write of a scope met: `accepted` (the scope is released),
 * `refused` (the trust chain refused it again), or `unknown` (no answer, or
 * nothing held to send).
 */
export type HeldWriteProbe = 'accepted' | 'refused' | 'unknown';

async function probeHeldScope(userHash: string, scope: string): Promise<HeldWriteProbe> {
	const session = approvalSession;
	if (session?.userHash !== userHash) return 'unknown';
	const candidate = await approvalProbeCandidate(userHash, scope);
	if (!candidate || approvalSession !== session) return 'unknown';
	const attempt = await sendApprovalProbe(userHash, candidate.id, replaySend(userHash, session.signSkey), senderHooks);
	if (attempt?.kind === 'failed' && attempt.error instanceof IngestError && attempt.error.approvalBlocked) return 'refused';
	if (attempt?.kind !== 'accepted') return 'unknown';
	if (approvalSession === session) wakeSender(userHash, session.signSkey);
	return 'accepted';
}

const probeHeldWrite = async (userHash: string, scope: string): Promise<boolean> => (await probeHeldScope(userHash, scope)) === 'accepted';

let approvalWired = false;
function wireApproval(): void {
	if (approvalWired) return;
	approvalWired = true;
	onApprovalHeldChange((userHash) => void syncApprovalHeld(userHash));
	setWriteProber(probeHeldWrite);
}

export function stopDrainLoop(): void {
	approvalSession = null;
	stopOutboxLoop();
}

function wakeSender(owner: string, signSkey: SigningKeySource, opts: { releaseNetworkBackoffs?: boolean } = {}): void {
	wireApproval();
	if (approvalSession?.userHash !== owner || approvalSession.signSkey !== signSkey) {
		approvalSession = { userHash: owner, signSkey };
	}
	void syncApprovalHeld(owner);
	void (async () => {
		if (opts.releaseNetworkBackoffs) await releaseNetworkBackoffs(owner);
		wakeAccountSender(owner, replaySend(owner, signSkey), senderHooks);
	})();
}

export function resumePendingWrites(userHash: string, signSkey: SigningKeySource): void {
	wakeSender(userHash, signSkey, { releaseNetworkBackoffs: true });
}

/**
 * Send one stored write now — the exact stored mutation, never rebuilt — by a
 * targeted run of the account's sender, without draining the rest of the
 * queue: a write whose acceptance something waits on before the session
 * starts (a bootstrap card at sign-in). Its readiness (dependencies, held
 * state, schedule) is the sender's, as for any write. A transient failure is
 * recorded on the entry and reported as `retrying`, as is a write that is not
 * ready now; a rejection quarantines it and is reported as `rejected`. In a
 * tab that does not lead the account's sending, the leader tab sends it and
 * this waits for its verdict.
 */
export async function deliverStoredWrite(outboxId: string, userHash: string, signSkey: SigningKeySource): Promise<DeliveryVerdict> {
	let submission: Awaited<ReturnType<typeof submitEntryToSender>>;
	try {
		submission = await submitEntryToSender(userHash, outboxId, replaySend(userHash, signSkey), senderHooks, { targeted: true });
	} catch {
		return awaitDeliveryVerdict(outboxId, userHash); // not readable as this account's entry now: its stored verdict decides
	}
	const { disposition } = submission;
	if (disposition.kind === 'settled') return disposition.outcome;
	if (disposition.kind === 'queued') {
		return disposition.reason === 'not-sender' ? awaitDeliveryVerdict(outboxId, userHash) : { kind: 'retrying' };
	}
	const attempt = await submission.attempt;
	switch (attempt.kind) {
		case 'accepted': return { kind: 'accepted' };
		case 'failed':
			return attempt.error instanceof IngestError && attempt.error.permanent
				? { kind: 'rejected', error: attempt.error.message }
				: { kind: 'retrying' };
		case 'fenced': throw new SessionFencedError(`deliverStoredWrite: the session changed before outbox entry ${outboxId} was sent`);
		case 'settled-elsewhere': return attempt.outcome;
		case 'deferred': return awaitDeliveryVerdict(outboxId, userHash);
		default: {
			const unknown: never = attempt;
			throw new Error(`deliverStoredWrite: unknown attempt ${JSON.stringify(unknown)}`);
		}
	}
}

export const rediscoverDependencies = async (entry: OutboxEntry): Promise<DiscoveryOutcome> => {
	const block = entry.discoveryBlocked;
	if (!block || block.observedKeys === null) {
		return { kind: 'blocked', block: dependencyBlockFor(null, { kind: block?.kind ?? 'discovery', observedKeys: null }) };
	}
	return discoverDependencies(entry.mutations, entry.userHash, [entry.id], {
		observedKeys: block.observedKeys,
		...(entry.fileIds?.length ? { fileIds: entry.fileIds } : {}),
		...(block.kind === 'admission' ? { admission: block.admission ?? { scope: '', generation: null } } : { freshnessChecked: true }),
	});
};

/**
 * Replay writes that never got a server confirmation — after login (keys just
 * became available) and on reconnect. The mutations were signed when created,
 * so they replay verbatim; only the auth challenge needs the live key.
 */
export function drainPendingWrites(userHash: string, signSkey: SigningKeySource): void {
	// The loop owns pacing from here: it drains what is due now and keeps its
	// own timer until the queue empties, so a 503 with no connectivity change
	// cannot strand the queue until the next login (ADR §5). Login, a reload,
	// a leader takeover or another tab's wake prove nothing about the server or
	// the connection: every stored retry time stands.
	wakeSender(userHash, signSkey);
}
