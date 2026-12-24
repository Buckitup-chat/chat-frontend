import { noteIntentWaiting, type RecoveryPassResult } from './intentRetry';
import { rowMutation, signRow } from '@buckitup/pq-client/rows';
import { sendMutationsAndAwaitShape, DurabilityError, type DeliveryHandle } from './ingest';
import { intentsOf, resolveIntent, getIntent, updateIntent, enqueueIntent, markIntentAwaitingUnlock, resumeIntentAfterUnlock, type IntentEntry } from './intents';
import { VaultLockedError, resolveSigningKey, type SigningKeySource } from './keyCustody';
import {
	currentSessionToken, sameSessionToken, findEntryBySourceIntentId, awaitEntryOutcome, heldStateOf, STATE_UNCONFIRMED_MESSAGE,
	SessionFencedError, readableOwnEntries, type SessionToken,
} from './outbox';
import {
	withStorageSlotLock, signAndDispatchDurably, BaseUnavailableError, NothingToWriteError, settleReplacedNotesWrites, mergeJsonPatch,
	isReconcilableStorageConflict, MAX_CONFLICT_RECONCILE_ATTEMPTS, RECONCILE_RETRY_DELAY_MS,
	type StorageIntentPayload,
} from './storageIntent';
import type { ContentPart } from '@buckitup/pq-client/content';
import { derivedSigner, type DerivedSigner } from './sessionIdentities';
import { markSignedRows } from './noteDialogs';
import { localSlotKey } from './userStorageBase';
import { kvDelete } from './localStore';
import { removeProjection } from './messageProjections';

export interface SignedMutationRecord {
	type?: string;
	relation?: string;
	row?: Record<string, unknown>;
	changes?: Record<string, unknown>;
	syncMetadata?: unknown;
}
export interface ReadyRowIntent {
	kind?: 'ready-row';
	relation: string;
	row: Record<string, unknown>;
	mutationType?: 'insert' | 'update';
	purpose?: string;
	fileIds?: string[];
	entityKey?: string;
	/** The identity derived from the account that signs the row and proves its request; the account when absent. */
	signer?: DerivedSigner;
	/** A notes-list row: the changes it was planned from, kept with it until it is delivered (storageIntent.ts). */
	notesOps?: unknown[];
	/** A keyring row: the patch it was planned from, kept with it until it is delivered (planAgainstLatest). */
	jsonPatch?: Record<string, unknown>;
}

export interface MessageIntentPayload {
	kind: 'message' | 'checkpoint';
	relation: 'dialog_messages';
	peerHash: string;
	dialogHash: string;
	messageId: string;
	ownerHash: string;
	ownerTimestamp: number;
	parts: ContentPart[];
	observedTails: Record<string, string>;
	/** A message of this note of the account, written by its notes identity; a contact dialog when absent. */
	noteId?: string;
}

export interface MessageRevisionIntentPayload {
	kind: 'edit' | 'delete';
	relation: 'dialog_messages';
	peerHash: string;
	dialogHash: string;
	messageId: string;
	ownerHash: string;
	parts?: ContentPart[];
	observedTails: Record<string, string>;
	/** A revision of a message of this note of the account, by its notes identity; a contact dialog when absent. */
	noteId?: string;
	/** A retraction in a recovered note: a dialog of the notes identity known by its peer alone, with no note id. */
	notePeer?: string;
}

export interface ReactionIntentPayload {
	kind: 'reaction';
	relation: 'dialog_message_reactions';
	peerHash: string;
	dialogHash: string;
	messageId: string;
	messageSignHash: string;
	emoji: string;
	desiredActive: boolean;
	ownerHash: string;
}

export interface ReceiptIntentPayload {
	kind: 'receipt';
	relation: 'dialog_message_receipts';
	peerHash: string;
	dialogHash: string;
	ownerHash: string;
	row: Record<string, unknown>;
}

export type DialogIntentPayload = MessageIntentPayload | MessageRevisionIntentPayload | ReactionIntentPayload | ReceiptIntentPayload;
export const DIALOG_INTENT_KINDS = new Set(['message', 'checkpoint', 'edit', 'delete', 'reaction', 'receipt']);

export const isUnsignedDialogIntent = (intent: unknown): intent is DialogIntentPayload => {
	const i = intent as { kind?: unknown; signingClaimToken?: unknown; signedMutation?: unknown; resolved?: unknown } | null;
	return !!i && DIALOG_INTENT_KINDS.has(String(i.kind)) && !i.signingClaimToken && !i.signedMutation && i.resolved !== true;
};

export class IntentChangedError extends Error {
	constructor(intentId: string) {
		super(`intent ${intentId} changed while it was being built — built again from what is stored`);
		this.name = 'IntentChangedError';
	}
}

export type StoredIntentPayload = ReadyRowIntent | DialogIntentPayload | StorageIntentPayload;

type OnSigned = (mutation: { changes?: Record<string, unknown> }) => void;
interface SignAndDispatchOptions {
	onSigned?: OnSigned;
	token?: SessionToken;
	onDurable?: (outboxId: string) => void | Promise<void>;
	excludeFromDependencies?: string[];
	bootstrap?: boolean;
	onLinked?: () => void;
	builtFrom?: unknown;
	/** Called by a recovery pass, which counts what it leaves waiting itself. */
	duringRecovery?: boolean;
}
export async function withIntentSigningLock<T>(intentId: string, fn: () => Promise<T>): Promise<T> {
	return withIntentLock(intentId, () => fn());
}
async function queuedLock<T>(queues: Map<string, Promise<void>>, key: string, lockName: string, fn: (locked: boolean) => Promise<T>): Promise<T> {
	const previous = queues.get(key) ?? Promise.resolve();
	let release!: () => void;
	const done = new Promise<void>((resolve) => { release = resolve; });
	const turn = previous.then(() => done);
	queues.set(key, turn);
	await previous;
	try {
		const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
		if (!locks?.request) return await fn(false);
		return await locks.request(lockName, () => fn(true));
	} finally {
		release();
		if (queues.get(key) === turn) queues.delete(key);
	}
}

const intentQueues = new Map<string, Promise<void>>();
function withIntentLock<T>(intentId: string, fn: (locked: boolean) => Promise<T>): Promise<T> {
	return queuedLock(intentQueues, intentId, `buckitup-intent-sign:${intentId}`, fn);
}

export const intentEntityKey = (payload: unknown): string | null => {
	const p = payload as { kind?: string; messageId?: string; ownerHash?: string; emoji?: string; row?: { receipt_hash?: unknown } } | null;
	switch (p?.kind) {
		case 'message':
		case 'checkpoint':
		case 'edit':
		case 'delete':
			return `dialog_messages:${p.messageId}`;
		case 'reaction':
			return `dialog_message_reactions:${p.ownerHash}|${p.messageId}|${p.emoji}`;
		case 'receipt':
			return `dialog_message_receipts:${String(p.row?.receipt_hash)}`;
		case 'ready-row': {
			const ready = payload as ReadyRowIntent;
			if (typeof ready.entityKey === 'string') return ready.entityKey;
			if (ready.relation === 'dialog_messages' && ready.row?.message_id) return `dialog_messages:${ready.row.message_id}`;
			if (ready.relation === 'dialog_message_receipts' && ready.row?.receipt_hash) return `dialog_message_receipts:${ready.row.receipt_hash}`;
			return null;
		}
		default:
			return null;
	}
};

const entityQueues = new Map<string, Promise<void>>();

/**
 * Builds and hands over the intents of one entity one at a time, whichever
 * path runs them — the store's dispatch or recoverIntents — so each is built
 * on the base the previous one left. Intents of other entities do not wait.
 */
export function withIntentEntityLock<T>(payload: unknown, fn: () => Promise<T>): Promise<T> {
	const key = intentEntityKey(payload);
	if (!key) return fn();
	return queuedLock(entityQueues, key, `buckitup-intent-entity:${key}`, () => fn());
}

/** Signed by the account's key, or by the derived identity the intent names (a copy of its key, wiped after). */
async function buildSignedMutation(intent: ReadyRowIntent, signSkey: Uint8Array, account: string): Promise<SignedMutationRecord> {
	if (!intent.signer) return rowMutation(intent.relation, signRow(intent.relation, intent.row, signSkey), intent.mutationType ?? 'insert');
	const key = await derivedSigner(account, intent.signer).signingKey();
	try {
		return rowMutation(intent.relation, signRow(intent.relation, intent.row, key), intent.mutationType ?? 'insert');
	} finally {
		key.fill(0);
	}
}

const pendingSignAndDispatch = new Map<string, Promise<DeliveryHandle>>();
const handleForOutboxId = async (outboxId: string | null, userHash: string): Promise<DeliveryHandle> => {
	if (!outboxId) {
		throw new Error(
			'signAndDispatchIntent: this intent is marked resolved but carries no durable outbox linkage — cannot positively confirm its outcome'
		);
	}
	const state = await heldStateOf(outboxId, userHash);
	const handle: DeliveryHandle = { outboxId, phase: 'queued', acceptance: awaitEntryOutcome(outboxId, userHash) };
	if (state.kind === 'held') handle.held = { reason: state.reason, message: state.message };
	if (state.kind === 'unconfirmed') handle.held = { reason: 'state_unconfirmed', message: STATE_UNCONFIRMED_MESSAGE };
	return handle;
};

export async function signAndDispatchIntent(
	intentId: string,
	intent: ReadyRowIntent,
	signSkey: Uint8Array,
	opts: SignAndDispatchOptions = {}
): Promise<DeliveryHandle> {
	const inFlight = pendingSignAndDispatch.get(intentId);
	if (inFlight) return inFlight;

	const promise = withIntentLock(intentId, (locked) => signAndDispatchIntentUnguarded(intentId, intent, signSkey, opts, locked));
	pendingSignAndDispatch.set(intentId, promise);
	try {
		return await promise;
	} finally {
		if (pendingSignAndDispatch.get(intentId) === promise) pendingSignAndDispatch.delete(intentId);
	}
}

async function signAndDispatchIntentUnguarded(
	intentId: string,
	intent: ReadyRowIntent,
	signSkey: Uint8Array,
	opts: SignAndDispatchOptions,
	locked: boolean
): Promise<DeliveryHandle> {
	let persisted: IntentEntry<Record<string, unknown>> | null;
	try {
		persisted = await getIntent<Record<string, unknown>>(intentId);
	} catch (e) {
		throw new Error(`signAndDispatchIntent: could not read intent ${intentId} — refusing to guess its outcome: ${e}`);
	}
	if (persisted === null) {
		throw new Error(`signAndDispatchIntent: intent ${intentId} not found — nothing to sign or replay`);
	}
	const userHash = persisted.userHash;
	const stored = persisted.intent as Record<string, unknown>;
	// A note's row, recovered before any note is opened: its dialog is a note's (noteDialogs.ts).
	markSignedRows([{ modified: intent.row }], intent.signer);

	if (stored.resolved === true) {
		return handleForOutboxId((stored.ref as string | null) ?? null, userHash);
	}

	const claimed = stored.signedMutation as SignedMutationRecord | undefined;

	if (claimed && stored.dispatchConfirmed) {
		const outboxId = (stored.outboxId as string | null) ?? null;
		await resolveIntent(intentId, { outcome: 'durably-dispatched', ref: outboxId });
		return handleForOutboxId(outboxId, userHash);
	}

	let mutation: SignedMutationRecord;
	if (claimed) {
		const existing = await findEntryBySourceIntentId(userHash, intentId);
		if (existing) {
			await updateIntent(intentId, { ...intent, signedMutation: claimed, dispatchConfirmed: true, outboxId: existing.outboxId });
			await resolveIntent(intentId, { outcome: 'durably-dispatched', ref: existing.outboxId });
			return handleForOutboxId(existing.outboxId, userHash);
		}
		mutation = claimed;
	} else {
		if (opts.builtFrom !== undefined && JSON.stringify(stored) !== JSON.stringify(opts.builtFrom)) {
			throw new IntentChangedError(intentId);
		}
		if (!locked) {
			const claimToken = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
			const claimedOk = await updateIntent(intentId, { ...intent, signingClaimToken: claimToken });
			if (!claimedOk) {
				throw new Error('Could not durably claim this intent for signing.');
			}
			const verify = await getIntent<Record<string, unknown>>(intentId);
			if ((verify?.intent as Record<string, unknown> | undefined)?.signingClaimToken !== claimToken) {
				throw new Error(
					'signAndDispatchIntent: lost a concurrent claim for this intent with no cross-context lock available (§3) — never signed, the intent stays durable for the winner (or a later retry) to finish'
				);
			}
		}
		if (opts.token && !sameSessionToken(opts.token, currentSessionToken())) {
			throw new SessionFencedError(`signAndDispatchIntent: the session changed before intent ${intentId} was signed`);
		}
		mutation = await buildSignedMutation(intent, signSkey, userHash);
		if (!opts.token || sameSessionToken(opts.token, currentSessionToken())) {
			opts.onSigned?.(mutation as { changes?: Record<string, unknown> });
		}
		const claimedOk = await updateIntent(intentId, { ...intent, signedMutation: mutation });
		if (!claimedOk) {
			throw new Error('Could not durably claim the signed snapshot — refusing to dispatch an unclaimed signature.');
		}
	}

	try {
		const result = await sendMutationsAndAwaitShape([mutation], signSkey, {
			targeted: opts.bootstrap,
			sourceIntentId: intentId,
			excludeFromDependencies: opts.excludeFromDependencies,
			...(intent.fileIds?.length ? { fileIds: intent.fileIds } : {}),
			...(intent.signer ? { signer: intent.signer } : {}),
			...(intent.notesOps?.length ? { notesOps: intent.notesOps } : {}),
			...(intent.jsonPatch ? { jsonPatch: intent.jsonPatch } : {}),
			onDurable: async (outboxId) => {
				if (opts.token && !sameSessionToken(opts.token, currentSessionToken())) {
					throw new SessionFencedError(`signAndDispatchIntent: the session changed before intent ${intentId} was linked to its outbox entry`);
				}
				await opts.onDurable?.(outboxId);
				try {
					const confirmed = await updateIntent(intentId, {
						...intent, signedMutation: mutation, dispatchConfirmed: true, outboxId,
					}).catch((e) => {
						console.warn('[intents] durable dispatch-confirmed write threw:', intentId, e);
						return false;
					});
					if (!confirmed) {
						console.warn(
							'[intents] could not durably mark dispatch as confirmed — recovery will find it via the outbox\'s own sourceIntentId link instead:',
							intentId
						);
						return;
					}
					await resolveIntent(intentId, { outcome: 'durably-dispatched', ref: outboxId });
				} finally {
					opts.onLinked?.();
				}
			},
		});
		await resolveIntent(intentId, { outcome: 'durably-dispatched', ref: result.outboxId });
		return result;
	} catch (e) {
		if (!(e instanceof DurabilityError)) {
			const current = await getIntent<Record<string, unknown>>(intentId).catch(() => null);
			const currentStored = current?.intent as Record<string, unknown> | undefined;
			if (currentStored?.dispatchConfirmed) {
				await resolveIntent(intentId, { outcome: 'durably-dispatched', ref: (currentStored.outboxId as string | null) ?? null });
			} else {
				console.warn('[intents] leaving intent for the next recovery attempt — no durable dispatch-confirmed proof yet:', intentId, e);
				noteIntentWaiting(userHash, { duringPass: opts.duringRecovery });
			}
		}
		throw e;
	}
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export type StorageMaterializer = (payload: StorageIntentPayload, token: SessionToken, excludeIds?: string[]) => Promise<ReadyRowIntent>;

export type StorageDispatchResult =
	| { kind: 'already-claimed' }
	| { kind: 'base-unavailable'; message: string }
	/** The account's keys are locked: nothing was built or signed; the intent waits for the unlock. */
	| { kind: 'awaiting-unlock'; message: string }
	/** The slot already holds what the intent asks: settled with nothing written. */
	| { kind: 'settled' }
	| { kind: 'dispatched'; dispatchPromise: Promise<DeliveryHandle> };

export async function materializeSignEnqueueStorageIntent(
	userHash: string,
	uuid: string,
	intentId: string,
	signSkey: Uint8Array,
	token: SessionToken,
	materialize: StorageMaterializer,
	excludeFromDependencies: string[] = [],
	duringRecovery = false,
): Promise<StorageDispatchResult> {
	const lockResult = await withStorageSlotLock(userHash, uuid, async (): Promise<
		| { kind: 'already-claimed' }
		| { kind: 'base-unavailable'; message: string }
		| { kind: 'awaiting-unlock'; message: string }
		| { kind: 'settled' }
		| { kind: 'dispatching'; payload: StorageIntentPayload; dispatchPromise: Promise<DeliveryHandle> }
	> => {
		const current = await getIntent<Record<string, unknown>>(intentId);
		if (!current || current.intent.kind !== 'storage') {
			return { kind: 'already-claimed' };
		}
		const payload = current.intent as unknown as StorageIntentPayload;

		let readyRow: ReadyRowIntent;
		try {
			readyRow = await materialize(payload, token, excludeFromDependencies);
		} catch (e) {
			if (e instanceof BaseUnavailableError) {
				noteIntentWaiting(userHash, { duringPass: duringRecovery });
				return { kind: 'base-unavailable', message: e.message };
			}
			if (e instanceof VaultLockedError) return { kind: 'awaiting-unlock', message: e.message };
			if (e instanceof NothingToWriteError) {
				// Settled only once that reads back: otherwise the next recovery plans it again.
				const settled = await resolveIntent(intentId, { outcome: 'noop' })
					&& (await getIntent<{ resolved?: unknown }>(intentId).catch(() => undefined))?.intent?.resolved === true;
				if (settled) {
					// The slot holds every change this device had waiting: its own copy of it is not newer.
					await kvDelete(localSlotKey(userHash, uuid)).catch(() => {});
					return { kind: 'settled' };
				}
				noteIntentWaiting(userHash, { duringPass: duringRecovery });
				return { kind: 'base-unavailable', message: `${e.message}; its settlement could not be stored, so recovery plans it again` };
			}
			throw e;
		}

		const { durable, dispatchPromise } = signAndDispatchDurably((onLinked) =>
			signAndDispatchIntent(intentId, readyRow, signSkey, { token, onLinked, excludeFromDependencies, duringRecovery })
		);
		await durable;
		return { kind: 'dispatching', payload, dispatchPromise };
	});

	if (lockResult.kind !== 'dispatching') return lockResult;

	const { payload, dispatchPromise } = lockResult;
	const reconciledDispatch = dispatchPromise.catch(async (e: unknown) => {
		if (!isReconcilableStorageConflict(e)) throw e;
		const attempts = payload.conflictAttempts ?? 0;
		if (attempts >= MAX_CONFLICT_RECONCILE_ATTEMPTS) throw e;

		await sleep(RECONCILE_RETRY_DELAY_MS);
		const nextPayload: StorageIntentPayload = { ...payload, conflictAttempts: attempts + 1 };
		const nextIntentId = await enqueueIntent(nextPayload, userHash, 'user_storage');
		if (!nextIntentId) throw e;

		const superseded = await findEntryBySourceIntentId(userHash, intentId);
		const nextExclude = superseded ? [...excludeFromDependencies, superseded.outboxId] : excludeFromDependencies;

		const retryResult = await materializeSignEnqueueStorageIntent(userHash, uuid, nextIntentId, signSkey, token, materialize, nextExclude, duringRecovery);
		if (retryResult.kind === 'dispatched') return retryResult.dispatchPromise;
		// The conflicting revision already holds the change: done, with nothing more to send.
		if (retryResult.kind === 'settled') return { outboxId: null, phase: 'accepted', acceptance: Promise.resolve({ kind: 'accepted' }) } satisfies DeliveryHandle;
		if (retryResult.kind === 'base-unavailable') throw new BaseUnavailableError(retryResult.message);
		if (retryResult.kind === 'awaiting-unlock') throw new VaultLockedError(retryResult.message);
		throw e;
	});

	return { kind: 'dispatched', dispatchPromise: reconciledDispatch };
}

const storageRowOf = (m: unknown): { user_hash?: unknown; uuid?: unknown } | null =>
	(m as { modified?: Record<string, unknown>; changes?: Record<string, unknown> } | null)?.modified
	?? (m as { changes?: Record<string, unknown> } | null)?.changes ?? null;

/**
 * Turns the notes-list writes of a slot that are built and not yet delivered
 * back into their changes, so a row planned against an older revision of the
 * slot is never delivered (ingest.ts); planned again, a change that did land
 * settles with nothing written.
 *
 * Crash-safe and idempotent. The changes go into the slot's waiting intent
 * together with the records they come from (`replaces`), in the order they
 * were made, after those it already replaces and before any made since; the
 * intent counts only once it reads back with them. Only then are the
 * records settled — each discarded or resolved, and read back so. A run that
 * stops part way leaves them listed: the next run settles them without adding
 * their changes again, and the intent is not built until they are settled
 * (materializeStorageIntent). Every record of the account is read, or none:
 * one that cannot be read stops the run with nothing changed.
 *
 * True once every write it replaces is settled.
 */
export async function replanNotesWrites(userHash: string, uuid: string): Promise<boolean> {
	return withStorageSlotLock(userHash, uuid, async () => {
		const outbox = await readableOwnEntries(userHash);
		const scan = await intentsOf(userHash);
		if (scan.issues.some((issue) => issue.owner === 'current')) {
			throw new Error('replanNotesWrites: an intent record of this account cannot be read — nothing is planned again');
		}
		const inSlot = (row: { user_hash?: unknown; uuid?: unknown } | null | undefined) => row?.user_hash === userHash && row.uuid === uuid;
		const sent = outbox.filter((e) => e.relation === 'user_storage' && e.notesOps?.length && inSlot(storageRowOf(e.mutations[0]))
			&& e.status !== 'quarantined' && e.status !== 'discarded' && e.status !== 'accepted' && e.status !== 'server_accepted_pending_reconcile');
		const inOutbox = new Set(sent.map((e) => e.sourceIntentId).filter(Boolean));
		const signed = scan.entries.filter((e) => {
			const intent = e.intent as Partial<ReadyRowIntent> & { resolved?: unknown };
			return intent.kind === 'ready-row' && intent.relation === 'user_storage' && intent.resolved !== true
				&& !!intent.notesOps?.length && inSlot(intent.row as { user_hash?: unknown; uuid?: unknown });
		});
		const waiting = scan.entries.find((e) => (e.intent as Partial<StorageIntentPayload>).kind === 'storage' && (e.intent as StorageIntentPayload).uuid === uuid);
		const current = waiting?.intent as StorageIntentPayload | undefined;
		const listed = new Set(current?.replaces ?? []);

		// A signed intent already in the outbox is its entry: settled with it, its changes counted once.
		const found = [
			...sent.map((e) => ({ at: e.createdAt, ref: `outbox:${e.id}`, ops: e.notesOps! })),
			...signed.map((e) => ({ at: e.createdAt, ref: `intent:${e.id}`, ops: inOutbox.has(e.id) ? [] : (e.intent as ReadyRowIntent).notesOps! })),
		].filter((w) => !listed.has(w.ref)).sort((a, b) => a.at - b.at);
		let replaces = [...listed];
		if (found.length) {
			const ops = found.flatMap((w) => w.ops) as NonNullable<StorageIntentPayload['notesOps']>;
			const refs = found.map((w) => w.ref);
			const before = current?.replacedOpCount ?? 0;
			const existing = current?.notesOps ?? [];
			const next: StorageIntentPayload = current
				? {
					...current,
					notesOps: [...existing.slice(0, before), ...ops, ...existing.slice(before)],
					replaces: [...(current.replaces ?? []), ...refs],
					replacedOpCount: before + ops.length,
				}
				: { kind: 'storage', relation: 'user_storage', userHash, uuid, deletedFlag: false, valueB64: '', notesOps: ops, replaces: refs, replacedOpCount: ops.length, revision: 0 };
			const id = waiting ? ((await updateIntent(waiting.id, next)) ? waiting.id : null) : await enqueueIntent(next, userHash, 'user_storage');
			if (!id) return false;
			const back = await getIntent<StorageIntentPayload>(id).catch(() => null);
			if (!back || !refs.every((ref) => back.intent.replaces?.includes(ref))) return false;
			replaces = back.intent.replaces ?? [];
		}
		if (!replaces.length) return false;
		return settleReplacedNotesWrites(userHash, replaces);
	});
}

/**
 * replanNotesWrites for the slot's keyring writes (planAgainstLatest): the
 * rows built and not yet delivered that never landed go back into the slot's
 * waiting intent as their patches, oldest first and before the edits made
 * since, and are then settled (discarded, or resolved). A row never landed
 * when no request has carried it (its entry's `unsent` mark, and `including`,
 * the entry the caller found so), or when its owner_timestamp is newer than
 * `newerThan`, the server's latest revision: the server takes only a newer
 * timestamp and never moves back. Any other row may have landed, and is left
 * to be delivered and checked as it is. The intent is then built on the latest revision
 * (materializeStorageIntent), each patch's insert-only and tombstone guards
 * checked against it. Crash-safe and idempotent as replanNotesWrites is.
 *
 * True once every write it replaces is settled.
 */
export async function replanPatchWrites(userHash: string, uuid: string, newerThan: number, including?: string): Promise<boolean> {
	return withStorageSlotLock(userHash, uuid, async () => {
		const outbox = await readableOwnEntries(userHash);
		const scan = await intentsOf(userHash);
		if (scan.issues.some((issue) => issue.owner === 'current')) {
			throw new Error('replanPatchWrites: an intent record of this account cannot be read — nothing is planned again');
		}
		const inSlot = (row: { user_hash?: unknown; uuid?: unknown } | null | undefined) => row?.user_hash === userHash && row.uuid === uuid;
		const unsent = (row: { user_hash?: unknown; uuid?: unknown; owner_timestamp?: unknown } | null | undefined) =>
			inSlot(row) && Number(row!.owner_timestamp) > newerThan;
		// An entry no request has carried (`unsent`), and the one this run is for, never landed whatever its timestamp.
		const sent = outbox.filter((e) => e.relation === 'user_storage' && e.jsonPatch
			&& (e.unsent || e.id === including ? inSlot(storageRowOf(e.mutations[0]) as never) : unsent(storageRowOf(e.mutations[0]) as never))
			&& e.status !== 'quarantined' && e.status !== 'discarded' && e.status !== 'accepted' && e.status !== 'server_accepted_pending_reconcile');
		const inOutbox = new Set(sent.map((e) => e.sourceIntentId).filter(Boolean));
		const signed = scan.entries.filter((e) => {
			const intent = e.intent as Partial<ReadyRowIntent> & { resolved?: unknown };
			return intent.kind === 'ready-row' && intent.relation === 'user_storage' && intent.resolved !== true
				&& !!intent.jsonPatch && unsent(intent.row as never);
		});
		const waiting = scan.entries.find((e) => (e.intent as Partial<StorageIntentPayload>).kind === 'storage' && (e.intent as StorageIntentPayload).uuid === uuid);
		const current = waiting?.intent as StorageIntentPayload | undefined;
		if (current?.notesOps) throw new Error('replanPatchWrites: the slot\'s waiting write is a notes-list write');
		const listed = new Set(current?.replaces ?? []);

		// A signed intent already in the outbox is its entry: settled with it, its patch counted once.
		const found = [
			...sent.map((e) => ({ at: e.createdAt, ref: `outbox:${e.id}`, patch: e.jsonPatch! })),
			...signed.map((e) => ({ at: e.createdAt, ref: `intent:${e.id}`, patch: inOutbox.has(e.id) ? null : (e.intent as ReadyRowIntent).jsonPatch! })),
		].filter((w) => !listed.has(w.ref)).sort((a, b) => a.at - b.at);
		let replaces = [...listed];
		if (found.length) {
			const replaced = found.reduce<Record<string, unknown> | null>((merged, w) => (w.patch ? mergeJsonPatch(merged, w.patch) : merged), null) ?? {};
			const refs = found.map((w) => w.ref);
			const next: StorageIntentPayload = current
				? {
					...current,
					planAgainstLatest: true,
					jsonPatch: current.jsonPatch ? mergeJsonPatch(replaced, current.jsonPatch) : replaced,
					replaces: [...(current.replaces ?? []), ...refs],
				}
				: { kind: 'storage', relation: 'user_storage', userHash, uuid, deletedFlag: false, valueB64: '', jsonPatch: replaced, planAgainstLatest: true, replaces: refs, revision: 0 };
			const id = waiting ? ((await updateIntent(waiting.id, next)) ? waiting.id : null) : await enqueueIntent(next, userHash, 'user_storage');
			if (!id) return false;
			const back = await getIntent<StorageIntentPayload>(id).catch(() => null);
			if (!back || !refs.every((ref) => back.intent.replaces?.includes(ref))) return false;
			replaces = back.intent.replaces ?? [];
		}
		if (!replaces.length) return false;
		return settleReplacedNotesWrites(userHash, replaces);
	});
}

const warnUndelivered = (intentId: string, e: unknown) =>
	console.warn('[intents] recovered intent is stored; its delivery is the outbox\'s now:', intentId, e);

async function handOverDurably(
	intentId: string, readyRow: ReadyRowIntent, signSkey: Uint8Array, token: SessionToken, builtFrom?: unknown, duringRecovery = false,
): Promise<void> {
	const { durable, dispatchPromise } = signAndDispatchDurably((onLinked) =>
		signAndDispatchIntent(intentId, readyRow, signSkey, { token, onLinked, builtFrom, duringRecovery })
	);
	void dispatchPromise.catch((e) => warnUndelivered(intentId, e));
	await durable;
}

/**
 * Inside withIntentEntityLock: builds and hands over, oldest first, the
 * unsigned intents of the same entity captured before `intentId`, so a later
 * action never goes out ahead of an earlier one whichever path runs it.
 */
/** A note's message or revision the client refuses for good: built again, it is refused again. */
export const isRefusedNoteIntent = (payload: unknown, e: unknown): boolean => {
	const stored = payload as { kind?: unknown; noteId?: unknown; notePeer?: unknown } | null;
	return (stored?.kind === 'message' || stored?.kind === 'edit' || stored?.kind === 'delete')
		&& (stored.noteId !== undefined || stored.notePeer !== undefined)
		&& (e as { permanent?: unknown } | null)?.permanent === true;
};

const settledRefusals = new WeakSet<object>();

/** Whether this refusal's intent was settled, and read back settled from storage. */
export const refusalSettled = (e: unknown): boolean => typeof e === 'object' && e !== null && settledRefusals.has(e);

/**
 * Builds a stored dialog intent. A note's message or revision the client
 * refuses for good (a deleted note, a retracted message, a row that is not
 * the note's) is settled as `refused` before the refusal is rethrown: no
 * recovery builds it again, and the later writes of its message are not held
 * behind it. The refusal counts as settled (`refusalSettled`) only once the
 * intent reads back resolved; otherwise it stays stored, and the next
 * recovery refuses and settles it again.
 */
export async function materializeOrSettle(
	intentId: string,
	payload: DialogIntentPayload,
	token: SessionToken,
	materialize: (payload: DialogIntentPayload, token: SessionToken) => Promise<ReadyRowIntent | null>,
): Promise<ReadyRowIntent | null> {
	try {
		return await materialize(payload, token);
	} catch (e) {
		if (isRefusedNoteIntent(payload, e) && typeof e === 'object' && e !== null && await resolveIntent(intentId, { outcome: 'refused' })) {
			// gone, or resolved: nothing is left to build again
			const after = await getIntent<{ resolved?: unknown }>(intentId).catch(() => undefined);
			if (after === null || after?.intent?.resolved === true) {
				settledRefusals.add(e);
				// a message that will never be sent leaves no bubble to restore
				const messageId = (payload as { kind?: unknown; messageId?: unknown }).kind === 'message' ? (payload as { messageId?: unknown }).messageId : null;
				if (typeof messageId === 'string') {
					await removeProjection(messageId).catch((err) => console.warn('[intents] the refused message\'s projection was left behind (never shown):', messageId, err));
				}
			}
		}
		throw e;
	}
}

export async function handOverEarlierOfEntity(
	intentId: string,
	payload: unknown,
	token: SessionToken,
	signSkey: Uint8Array,
	materialize?: (payload: DialogIntentPayload, token: SessionToken) => Promise<ReadyRowIntent | null>,
): Promise<void> {
	const key = intentEntityKey(payload);
	if (!key) return;
	const { entries } = await intentsOf(token.userHash);
	for (const earlier of entries) {
		if (earlier.id === intentId) return;
		if (intentEntityKey(earlier.intent) !== key) continue;
		const stored = earlier.intent as Record<string, unknown>;
		if (stored.signedMutation && stored.resolved !== true) {
			await handOverDurably(earlier.id, stored as unknown as ReadyRowIntent, signSkey, token);
			continue;
		}
		if (!materialize || !isUnsignedDialogIntent(earlier.intent)) continue;
		let readyRow: ReadyRowIntent | null;
		try {
			readyRow = await materializeOrSettle(earlier.id, earlier.intent, token, materialize);
		} catch (e) {
			if (refusalSettled(e)) continue;
			throw e;
		}
		if (readyRow === null) {
			await resolveIntent(earlier.id, { outcome: 'noop' });
			continue;
		}
		await handOverDurably(earlier.id, readyRow, signSkey, token, earlier.intent);
	}
}

export async function recoverIntents(
	userHash: string,
	signingKey: SigningKeySource,
	opts: {
		materializeMessage?: (payload: DialogIntentPayload, token: SessionToken) => Promise<ReadyRowIntent | null>;
		materializeStorage?: (payload: StorageIntentPayload, token: SessionToken) => Promise<ReadyRowIntent>;
		applyContactAccess?: (entry: IntentEntry) => Promise<unknown>;
	} = {}
): Promise<RecoveryPassResult> {
	const token = currentSessionToken();
	if (!token || token.userHash !== userHash) {
		console.warn('[intents] recovery refused — no active session bound to', userHash);
		return { waiting: 0 };
	}
	// Intents this pass leaves stored for a later one; an intent waiting for the
	// vault to unlock is not counted: unlocking, not time, brings it back.
	let waiting = 0;

	let entries: IntentEntry[];
	try {
		const scan = await intentsOf(userHash);
		entries = scan.entries;
		for (const issue of scan.issues) {
			if (issue.kind === 'corrupt') {
				console.warn('[intents] recovery found a corrupt record it could not parse — skipped, left in place, other intents still recovered:', issue.key, issue.error);
			}
		}
	} catch (e) {
		console.warn('[intents] recovery scan failed — storage itself is unreadable, nothing was recovered this pass:', e);
		return { waiting: 1 };
	}
	const awaitUnlock = async (entry: IntentEntry, e: unknown) => {
		if (!(await withIntentLock(entry.id, () => markIntentAwaitingUnlock(entry.id, userHash)))) {
			console.warn('[intents] could not record an intent as awaiting unlock; it stays as it was:', entry.id, e);
		}
	};
	for (const entry of entries) {
		if (!sameSessionToken(token, currentSessionToken())) {
			console.warn('[intents] recovery aborted mid-scan — active session changed');
			return { waiting: 0 };
		}
		try {
			let signSkey: Uint8Array;
			try {
				signSkey = await resolveSigningKey(signingKey);
			} catch (e) {
				if (e instanceof VaultLockedError) {
					await awaitUnlock(entry, e);
					continue;
				}
				throw e;
			}
			if (!sameSessionToken(token, currentSessionToken())) {
				console.warn('[intents] recovery aborted — active session changed', entry.id);
				return { waiting: 0 };
			}
			if (!(await withIntentLock(entry.id, () => resumeIntentAfterUnlock(entry.id, userHash)))) continue;

			const stored = entry.intent as StoredIntentPayload;
			if ((stored as { kind?: unknown }).kind === 'contact-access') {
				if (!opts.applyContactAccess) {
					console.warn('[intents] no contact-access handler registered, will retry later:', entry.id);
					waiting++;
					continue;
				}
				await opts.applyContactAccess(entry);
			} else if (DIALOG_INTENT_KINDS.has(String(stored.kind))) {
				if (!opts.materializeMessage) {
					console.warn('[intents] no message materializer registered, will retry later:', entry.id);
					waiting++;
					continue;
				}
				const materialize = opts.materializeMessage;
				const step = await withIntentEntityLock(stored, async (): Promise<'next' | 'abort'> => {
					const fresh = await getIntent<Record<string, unknown>>(entry.id);
					if (!fresh || fresh.intent?.resolved === true) return 'next';
					const current = fresh.intent as unknown as StoredIntentPayload;
					let readyRow: ReadyRowIntent | null;
					try {
						await handOverEarlierOfEntity(entry.id, current, token, signSkey, materialize);
						readyRow = await materializeOrSettle(entry.id, current as DialogIntentPayload, token, materialize);
					} catch (e) {
						if (e instanceof VaultLockedError) {
							await awaitUnlock(entry, e);
							return 'next';
						}
						if (refusalSettled(e)) {
							console.warn('[intents] a note\'s write is refused for good and settled; it is not built again:', entry.id, e);
							return 'next';
						}
						if (isRefusedNoteIntent(current, e)) {
							console.warn('[intents] a note\'s write is refused for good, but could not be settled durably; the next recovery settles it:', entry.id, e);
							waiting++;
							return 'next';
						}
						throw e;
					}
					if (!sameSessionToken(token, currentSessionToken())) {
						console.warn('[intents] recovery aborted after materialization — active session changed', entry.id);
						return 'abort';
					}
					if (readyRow === null) {
						await resolveIntent(entry.id, { outcome: 'noop' });
						return 'next';
					}
					await handOverDurably(entry.id, readyRow, signSkey, token, isUnsignedDialogIntent(current) ? current : undefined, true);
					return 'next';
				});
				if (step === 'abort') return { waiting: 0 };
			} else if (stored.kind === 'storage') {
				if (!opts.materializeStorage) {
					console.warn('[intents] no storage materializer registered, will retry later:', entry.id);
					waiting++;
					continue;
				}
				const result = await materializeSignEnqueueStorageIntent(
					stored.userHash, stored.uuid, entry.id, signSkey, token, opts.materializeStorage, [], true
				);
				if (result.kind === 'dispatched') void result.dispatchPromise.catch((e) => warnUndelivered(entry.id, e));
				else if (result.kind === 'awaiting-unlock') await awaitUnlock(entry, result.message);
				else if (result.kind === 'base-unavailable') {
					console.warn('[intents] storage base unavailable during recovery, will retry later:', entry.id, result.message);
					waiting++;
				}
			} else {
				await withIntentEntityLock(stored, async () => {
					const fresh = await getIntent<Record<string, unknown>>(entry.id);
					if (!fresh || fresh.intent?.resolved === true) return;
					await handOverEarlierOfEntity(entry.id, fresh.intent, token, signSkey, opts.materializeMessage);
					await handOverDurably(entry.id, fresh.intent as unknown as ReadyRowIntent, signSkey, token, undefined, true);
				});
			}
		} catch (e) {
			console.warn('[intents] recovery failed for one intent, will retry later:', entry.id, e);
			waiting++;
		}
	}
	return { waiting };
}
