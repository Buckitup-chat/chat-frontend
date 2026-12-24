// user_storage rows without PGlite: local durability via IndexedDB KV,
// server sync via signed mutations that go through the same durable
// intent → signed snapshot → outbox lifecycle as message/checkpoint writes
// (intents.ts, intentRecovery.ts, storageIntent.ts).
//
// Contract (verified against chat backend tests): the first write of a
// (user_hash, uuid) is an `insert`; every later revision MUST be an `update`
// with parent_sign_hash pointing at the server tip and a strictly newer
// owner_timestamp — a repeated insert is rejected with 422 regardless of
// content.
//
// Invariants this module enforces:
//   1. A durable intent is written before any optimistic projection, key
//      access, canonicalization or signing (§1). If that write fails, the
//      caller gets a definitive 'failed' outcome and nothing is signed.
//   2. A mutation is only signed against a KNOWN server base. "Server
//      unreachable" is not "row absent" — signing an insert from an unknown
//      base produces a guaranteed conflict once connectivity returns. When no
//      base is known yet, the intent stays durable and recoverable
//      ('awaiting-recovery'), not failed (§2, §14).
//   3. A locked vault (no signing key) is the same kind of recoverable wait:
//      the intent stays durable, unsigned, until the next recovery pass has
//      a key (§2).
//   4. Writes to one slot serialize their materialize-then-sign step via a
//      cross-tab lock (storageIntent.ts's withStorageSlotLock), not a
//      session-local Promise chain — the ordering survives reload and holds
//      across tabs (§6).
import { kvGet, kvSet } from './localStore';
import { getServerState, getHeldServerRow, entityKeyFor, localSlotKey } from './userStorageBase';
import { getAccepted } from './acceptedSnapshot';
import { enqueueIntent, updateIntent, intentsOf } from './intents';
import { materializeSignEnqueueStorageIntent } from './intentRecovery';
import { materializeStorageIntent, mergeJsonPatch, projectJsonPatchValue, projectNotesOpsValue, type StorageIntentPayload } from './storageIntent';
import type { NoteOp } from '@/lib/notes/notesOps';
import { pinActiveSession, assertSessionUnchanged } from './sessionGuard';
import { SessionFencedError, pendingEntries, awaitEntryOutcome, type EntryOutcome } from './outbox';
import { IngestError, type DeliveryHandle } from './ingest';
import { nextOwnerTimestamp } from './time';
import type { UserStorageRow } from '@buckitup/pq-client/types';
import { readShapeOnce } from './shapeRead';
import { verifyReplicatedRow } from './rowVerification';
import { getVerifiedSignPkey } from './cardRegistry';
import { wireBool } from '@buckitup/pq-client/schema';

// Slot addresses are not constants here: reads are public, so a fixed uuid
// per slot would be the same address on every account. The installed SDK
// owns the root derivation (@buckitup/pq-client/slotId) and slot map
// (@buckitup/pq-client/slots).

/**
 * 'queued': signed and in the outbox, which delivers it — the connection was
 * missing, or the write waits behind another. 'awaiting-approval': signed and
 * in the outbox, held until the device owner approves this account's
 * user_storage writes. 'awaiting-recovery': durable but not yet signed
 * (locked vault, or no known base); intent recovery signs it later. None is
 * on the server yet; none is lost.
 */
export type StorageSyncStatus = 'synced' | 'syncing' | 'queued' | 'failed' | 'awaiting-recovery' | 'awaiting-approval';

// What we persist locally: the server-shaped row plus local-only metadata.
interface LocalStorageEntry {
	row: UserStorageRow;
	/** local integrity convenience; never sent to the server */
	hash_b64: string | null;
	syncStatus: StorageSyncStatus;
	syncError?: string;
}

// Re-exported: getServerState moved to userStorageBase.ts so storageIntent.ts
// can use it without importing this module (which would cycle back through
// storageIntent.ts). External callers keep importing it from here.
export { getServerState };

const kvKey = localSlotKey;

// Older builds stored the bare row (with a synthetic `version`) instead of
// the entry wrapper. Normalize on read; the next write rewrites the new shape.
const normalizeEntry = (v: unknown): LocalStorageEntry | undefined => {
	if (!v || typeof v !== 'object') return undefined;
	if ('row' in (v as Record<string, unknown>)) return v as LocalStorageEntry;
	const legacyRow = v as UserStorageRow & { hash_b64?: string | null };
	return {
		row: legacyRow,
		hash_b64: legacyRow.hash_b64 ?? null,
		// legacy rows predate status tracking; profile/contacts never reached
		// the server back then, so 'failed' is the truthful default
		syncStatus: 'failed',
	};
};

const getLocalEntry = async (userHash: string, uuid: string): Promise<LocalStorageEntry | undefined> =>
	normalizeEntry(await kvGet(kvKey(userHash, uuid)).catch(() => undefined));

const tsOf = (row?: UserStorageRow | null): number => Number(row?.owner_timestamp || 0);

/**
 * Freshest readable row: this device's own copy vs the replicated row, by
 * owner_timestamp. A replicated row counts only once verified; a tombstone
 * that wins makes the slot empty.
 */
export async function getStorageRow(userHash: string, uuid: string): Promise<UserStorageRow | null> {
	const [local, server] = await Promise.all([getLocalEntry(userHash, uuid), getServerState(userHash, uuid)]);
	return freshestReadable(local?.row, server.state === 'found' ? server.row : null);
}

export async function getKnownStorageRow(userHash: string, uuid: string): Promise<UserStorageRow | null> {
	return freshestReadable((await getLocalEntry(userHash, uuid))?.row, getHeldServerRow(userHash, uuid));
}

async function freshestReadable(local: UserStorageRow | undefined, replicated: UserStorageRow | null): Promise<UserStorageRow | null> {
	const verified = !!replicated
		&& (await verifyReplicatedRow('user_storage', replicated as unknown as Record<string, unknown>, getVerifiedSignPkey)).status === 'verified';
	const candidates = [local, verified ? replicated : undefined].filter((r): r is UserStorageRow => !!r);
	if (candidates.length === 0) return null;
	const freshest = candidates.reduce((a, b) => (tsOf(b) > tsOf(a) ? b : a));
	return freshest.deleted_flag ? null : freshest;
}

export interface UpsertResult {
	row: UserStorageRow;
	/** settled by the time this resolves: the server accepted, rejected, or
	 * the write is durably queued and recoverable (locked vault / unknown
	 * base) — see StorageSyncStatus. */
	sync: Promise<{ status: StorageSyncStatus; error?: unknown }>;
	outcome?: Promise<EntryOutcome>;
}

export interface UpsertOptions {
	userHash: string;
	uuid: string;
	valueB64: string;
	hashB64: string | null;
	signSkey: Uint8Array | null;
	/** Signed tombstone. Deletion is a new signed revision, never a server-side op. */
	deletedFlag?: boolean;
}

export interface UpsertJsonPatchOptions {
	userHash: string;
	uuid: string;
	jsonPatch: Record<string, unknown>;
	signSkey: Uint8Array | null;
	deletedFlag?: boolean;
	knownEmpty?: boolean;
	/** Keep the patch with the row until delivery, and plan it again on a newer server revision (StorageIntentPayload). */
	planAgainstLatest?: boolean;
}

interface StorageEdit {
	userHash: string;
	uuid: string;
	deletedFlag: boolean;
	valueB64?: string;
	jsonPatch?: Record<string, unknown>;
	/** Notes-list changes: kept as changes, after any still waiting (notesOps.ts). */
	notesOps?: NoteOp[];
	planAgainstLatest?: boolean;
}

const provisionalRow = (
	userHash: string,
	uuid: string,
	valueB64: string | undefined,
	deletedFlag: boolean,
	previous: UserStorageRow | null
): UserStorageRow => ({
	user_hash: userHash,
	uuid,
	value_b64: valueB64 ?? previous?.value_b64 ?? '',
	deleted_flag: deletedFlag,
	parent_sign_hash: previous?.sign_hash ?? null,
	sign_hash: null,
	owner_timestamp: nextOwnerTimestamp(tsOf(previous)),
	sign_b64: null,
});

async function findUnresolvedStorageIntent(
	userHash: string,
	uuid: string
): Promise<{ id: string; payload: StorageIntentPayload } | null> {
	const { entries } = await intentsOf(userHash);
	for (const entry of entries) {
		const stored = entry.intent as Record<string, unknown>;
		if (stored.kind === 'storage' && stored.uuid === uuid) {
			return { id: entry.id, payload: stored as unknown as StorageIntentPayload };
		}
	}
	return null;
}

async function coalesceOrCreateStorageIntent(edit: StorageEdit): Promise<string | null> {
	const { userHash, uuid, deletedFlag, valueB64, jsonPatch, notesOps } = edit;
	const planned = edit.planAgainstLatest && jsonPatch ? { planAgainstLatest: true } : {};
	const existing = await findUnresolvedStorageIntent(userHash, uuid);
	if (existing && !!notesOps !== !!existing.payload.notesOps) {
		// The notes slot is written by its changes alone, every other slot never by them.
		throw new Error(`user_storage ${uuid}: a notes-list change cannot join a write of another kind`);
	}
	if (existing) {
		const next: StorageIntentPayload = notesOps
			? { ...existing.payload, deletedFlag, notesOps: [...existing.payload.notesOps!, ...notesOps], revision: (existing.payload.revision ?? 0) + 1 }
			: jsonPatch
			? {
				...existing.payload,
				...planned,
				deletedFlag,
				jsonPatch: mergeJsonPatch(existing.payload.jsonPatch ?? null, jsonPatch),
				revision: (existing.payload.revision ?? 0) + 1,
			}
			: {
				...existing.payload,
				deletedFlag,
				valueB64: valueB64!,
				jsonPatch: undefined,
				revision: (existing.payload.revision ?? 0) + 1,
			};
		return (await updateIntent(existing.id, next)) ? existing.id : null;
	}
	const payload: StorageIntentPayload = {
		kind: 'storage', relation: 'user_storage', userHash, uuid, deletedFlag,
		valueB64: valueB64 ?? '',
		...(jsonPatch ? { jsonPatch } : {}),
		...(notesOps ? { notesOps } : {}),
		...planned,
		revision: 0,
	};
	return enqueueIntent(payload, userHash, 'user_storage');
}

async function refreshedRowAfterAcceptance(userHash: string, uuid: string, fallback: UserStorageRow): Promise<UserStorageRow> {
	const accepted = await getAccepted('user_storage', entityKeyFor(userHash, uuid), userHash).catch(() => null);
	return (accepted as UserStorageRow | null) ?? fallback;
}

async function upsertStorageEditLive(
	edit: StorageEdit,
	hashB64: string | null,
	signSkey: Uint8Array | null,
	opts: { untilQueued?: boolean; knownEmpty?: boolean } = {}
): Promise<UpsertResult> {
	const { userHash, uuid, deletedFlag } = edit;
	const key = kvKey(userHash, uuid);
	const token = pinActiveSession(userHash, 'upsertStorageRow');

	const intentId = await coalesceOrCreateStorageIntent(edit);
	if (intentId === null) {
		const local = await getLocalEntry(userHash, uuid);
		// Nothing durable exists for this edit: no optimistic projection, no
		// signing, no network (§1) — a visible, definitive failure.
		return {
			row: local?.row ?? provisionalRow(userHash, uuid, edit.valueB64, deletedFlag, null),
			sync: Promise.resolve({ status: 'failed' as const, error: 'this edit could not be stored durably' }),
		};
	}

	assertSessionUnchanged(token, 'upsertStorageEditLive:afterDurableIntent');
	const local = await getLocalEntry(userHash, uuid);
	// A JSON-patch edit is kept locally as what it makes of the freshest value
	// known, so a reload before the write reaches the server still shows it.
	// With no known value there is nothing to merge onto: a record holding
	// only the patch would hide the rest of it (the slot map, the vault) for
	// as long as the write waits — unless the caller knows there is no rest.
	const projectedValue = edit.notesOps
		? await knownValueNow(userHash, uuid).then((base) => projectNotesOpsValue(base, edit.notesOps!, opts.knownEmpty))
		: edit.jsonPatch
			? await freshestKnownValue(userHash, uuid).then((base) =>
				(base || opts.knownEmpty ? projectJsonPatchValue(base, edit.jsonPatch!) : undefined))
			: edit.valueB64;
	const projected = provisionalRow(userHash, uuid, projectedValue, deletedFlag, local?.row ?? null);
	// Nothing new to show: the local copy must not outrank the server's — not
	// on the first such edit, and not on a later one over that empty copy.
	if (projectedValue === undefined) projected.owner_timestamp = local ? tsOf(local.row) : 0;
	assertSessionUnchanged(token, 'upsertStorageEditLive:beforeOptimisticProjection');
	await kvSet(key, { row: projected, hash_b64: hashB64, syncStatus: 'syncing' } satisfies LocalStorageEntry, userHash);

	if (!signSkey) {
		assertSessionUnchanged(token, 'upsertStorageEditLive:beforeAwaitingRecoveryNoKey');
		await kvSet(key, { row: projected, hash_b64: hashB64, syncStatus: 'awaiting-recovery' } satisfies LocalStorageEntry, userHash);
		return { row: projected, sync: Promise.resolve({ status: 'awaiting-recovery' as const }) };
	}

	const queuedBefore = new Set(await queuedSlotWrites(userHash, uuid));
	const result = await materializeSignEnqueueStorageIntent(userHash, uuid, intentId, signSkey, token, materializeStorageIntent);

	if (result.kind === 'already-claimed') {
		return { row: projected, sync: Promise.resolve({ status: 'syncing' as const }) };
	}
	if (result.kind === 'settled') {
		// Nothing was written, and this device's copy is dropped: the slot shows its own value.
		return { row: local?.row ?? projected, sync: Promise.resolve({ status: 'synced' as const }) };
	}
	if (result.kind === 'base-unavailable' || result.kind === 'awaiting-unlock') {
		assertSessionUnchanged(token, 'upsertStorageEditLive:beforeAwaitingRecoveryBaseUnavailable');
		await kvSet(key, { row: projected, hash_b64: hashB64, syncStatus: 'awaiting-recovery', syncError: result.message } satisfies LocalStorageEntry, userHash);
		return { row: projected, sync: Promise.resolve({ status: 'awaiting-recovery' as const, error: result.message }) };
	}

	const settle = async (outcome: EntryOutcome): Promise<UpsertResult> => {
		assertSessionUnchanged(token, 'upsertStorageEditLive:afterAcceptanceWait');
		// A later edit to this slot owns the local copy now; this verdict is
		// about an older one.
		const current = await getLocalEntry(userHash, uuid);
		if (current && tsOf(current.row) > tsOf(projected)) return { row: current.row, sync: Promise.resolve({ status: current.syncStatus }) };
		if (outcome.kind === 'accepted') {
			const finalRow = await refreshedRowAfterAcceptance(userHash, uuid, projected);
			assertSessionUnchanged(token, 'upsertStorageEditLive:beforeSyncedProjection');
			await kvSet(key, { row: finalRow, hash_b64: hashB64, syncStatus: 'synced' } satisfies LocalStorageEntry, userHash);
			return { row: finalRow, sync: Promise.resolve({ status: 'synced' as const }) };
		}
		const message = outcome.kind === 'rejected' ? outcome.error : 'discarded before delivery';
		if (outcome.kind === 'discarded' && (edit.notesOps || edit.planAgainstLatest)) {
			// A notes-list or keyring row is dropped only to be planned again from
			// its changes or patch (replanNotesWrites, replanPatchWrites).
			await kvSet(key, { row: projected, hash_b64: hashB64, syncStatus: 'awaiting-recovery', syncError: message } satisfies LocalStorageEntry, userHash);
			return { row: projected, sync: Promise.resolve({ status: 'awaiting-recovery' as const }) };
		}
		await kvSet(key, { row: projected, hash_b64: hashB64, syncStatus: 'failed', syncError: message } satisfies LocalStorageEntry, userHash);
		console.warn(`[userStorage] ${uuid}: sync failed:`, message);
		return { row: projected, sync: Promise.resolve({ status: 'failed' as const, error: message }) };
	};
	const markQueued = async (outcome: Promise<EntryOutcome>, error?: unknown): Promise<UpsertResult> => {
		assertSessionUnchanged(token, 'upsertStorageEditLive:beforeQueuedProjection');
		const syncError = error === undefined ? undefined : String((error as Error)?.message || error);
		await kvSet(key, { row: projected, hash_b64: hashB64, syncStatus: 'queued', syncError } satisfies LocalStorageEntry, userHash);
		return { row: projected, sync: Promise.resolve({ status: 'queued' as const, error }), outcome };
	};

	const markAwaitingApproval = async (outcome: Promise<EntryOutcome>): Promise<UpsertResult> => {
		assertSessionUnchanged(token, 'upsertStorageEditLive:beforeAwaitingApprovalProjection');
		await kvSet(key, { row: projected, hash_b64: hashB64, syncStatus: 'awaiting-approval' } satisfies LocalStorageEntry, userHash);
		return { row: projected, sync: Promise.resolve({ status: 'awaiting-approval' as const }), outcome };
	};

	let handle: DeliveryHandle | null = null;
	try {
		handle = await result.dispatchPromise;
		if (handle.phase === 'accepted') return await settle({ kind: 'accepted' });
		if (handle.held?.reason === 'awaiting_approval') {
			void handle.acceptance.then(settle).catch(() => { /* session changed: the next session reads the server */ });
			return await markAwaitingApproval(handle.acceptance);
		}
		if (opts.untilQueued) {
			// Done for the caller once durable; the local copy still follows
			// the server's verdict when it comes.
			void handle.acceptance.then(settle).catch(() => { /* session changed: the next session reads the server */ });
			return await markQueued(handle.acceptance);
		}
		return await settle(await handle.acceptance);
	} catch (e: unknown) {
		if (e instanceof SessionFencedError) throw e;
		// A send the server has not refused, of a write the outbox still
		// holds, is queued rather than failed: the outbox delivers it when the
		// connection is back, and the local copy follows that outcome.
		// Only an entry this call put in the outbox: one queued earlier says
		// nothing about whether this edit got there.
		const queuedId = !handle && !(e instanceof IngestError && e.permanent)
			? (await queuedSlotWrites(userHash, uuid)).filter((id) => !queuedBefore.has(id)).at(-1) ?? null
			: null;
		if (queuedId) {
			const outcome = awaitEntryOutcome(queuedId, userHash);
			void outcome.then(settle).catch(() => { /* session changed: the next session reads the server */ });
			return markQueued(outcome, e);
		}
		const message = String((e as Error)?.message || e);
		if (edit.planAgainstLatest && e instanceof IngestError && !e.permanent) {
			// A keyring row the send found built on another revision than the
			// server's, dropped to be planned again from its patch (ingest.ts,
			// requirePatchRowCurrent): waiting, as for the discarded outcome above.
			assertSessionUnchanged(token, 'upsertStorageEditLive:beforeAwaitingRecoveryReplanned');
			await kvSet(key, { row: projected, hash_b64: hashB64, syncStatus: 'awaiting-recovery', syncError: message } satisfies LocalStorageEntry, userHash);
			return { row: projected, sync: Promise.resolve({ status: 'awaiting-recovery' as const, error: e }) };
		}
		assertSessionUnchanged(token, 'upsertStorageEditLive:beforeFailedProjectionOnThrow');
		await kvSet(key, { row: projected, hash_b64: hashB64, syncStatus: 'failed', syncError: message } satisfies LocalStorageEntry, userHash);
		console.warn(`[userStorage] ${uuid}: sync failed:`, message);
		return { row: projected, sync: Promise.resolve({ status: 'failed' as const, error: e }) };
	}
}

/** Writes to this slot the outbox holds and the server has not refused, oldest first. */
async function queuedSlotWrites(userHash: string, uuid: string): Promise<string[]> {
	try {
		return (await pendingEntries(userHash))
			.filter((entry) => {
				if (entry.relation !== 'user_storage') return false;
				const m = entry.mutations[0] as { modified?: UserStorageRow; changes?: UserStorageRow } | undefined;
				return (m?.modified ?? m?.changes)?.uuid === uuid;
			})
			.map((entry) => entry.id);
	} catch {
		return [];
	}
}

/** freshestKnownValue without waiting for the user-storage shape: what this device holds now. */
async function knownValueNow(userHash: string, uuid: string): Promise<string | null> {
	const [shown, accepted] = await Promise.all([
		getKnownStorageRow(userHash, uuid).catch(() => null),
		getAccepted('user_storage', entityKeyFor(userHash, uuid), userHash).catch(() => null) as Promise<UserStorageRow | null>,
	]);
	const best = [shown, accepted].filter((r): r is UserStorageRow => !!r?.value_b64)
		.reduce<UserStorageRow | null>((a, b) => (!a || tsOf(b) > tsOf(a) ? b : a), null);
	return best?.value_b64 ?? null;
}

/** The freshest value of a slot this device knows: its own copy, what it last had accepted, or the server's. */
async function freshestKnownValue(userHash: string, uuid: string): Promise<string | null> {
	const [shown, accepted] = await Promise.all([
		getStorageRow(userHash, uuid).catch(() => null),
		getAccepted('user_storage', entityKeyFor(userHash, uuid), userHash).catch(() => null) as Promise<UserStorageRow | null>,
	]);
	const best = [shown, accepted].filter((r): r is UserStorageRow => !!r?.value_b64)
		.reduce<UserStorageRow | null>((a, b) => (!a || tsOf(b) > tsOf(a) ? b : a), null);
	return best?.value_b64 ?? null;
}

/**
 * Write a slot revision (opaque ciphertext the caller already built).
 *
 * The returned promise resolves once the intent is durable and either
 * signed+settled ('synced'/'failed') or durably waiting on a key or base
 * ('awaiting-recovery') — never as a bare optimistic success. §6: ordering
 * across overlapping writes to the same (user_hash, uuid) is enforced by a
 * cross-tab lock around materialize-then-sign (storageIntent.ts), not a
 * session-local queue, so it holds after reload and between tabs. A genuine
 * server conflict reconciles (reread the authoritative base, reapply this
 * same valueB64, re-sign, retry) rather than quarantining outright — see
 * materializeSignEnqueueStorageIntent.
 */
export function upsertStorageRow(opts: UpsertOptions): Promise<UpsertResult> {
	const { userHash, uuid, valueB64, hashB64, signSkey, deletedFlag = false } = opts;
	return upsertStorageEditLive({ userHash, uuid, deletedFlag, valueB64 }, hashB64, signSkey);
}

export function upsertStorageJsonPatch(opts: UpsertJsonPatchOptions): Promise<UpsertResult> {
	const { userHash, uuid, jsonPatch, signSkey, deletedFlag = false } = opts;
	return upsertStorageEditLive({ userHash, uuid, deletedFlag, jsonPatch }, null, signSkey);
}

/**
 * A write that counts only once the server has it: what another device or a
 * recovering client reads from the server — a vault the shares must find, a
 * slot a map points to — is not written until it is there.
 * upsertStorageRow is for the ones that can live with a local-only row, and
 * saveStorageJsonPatch for an edit a person makes on this device.
 */
export async function putStorageRow(opts: UpsertOptions): Promise<UserStorageRow> {
	return settledOnServer(await upsertStorageRow(opts));
}

/** putStorageRow for a JSON-patch intent (the root record). */
export async function putStorageJsonPatch(opts: UpsertJsonPatchOptions): Promise<UserStorageRow> {
	return settledOnServer(await upsertStorageJsonPatch(opts));
}

/**
 * An edit a person makes to their own record — the profile. It is saved once
 * it is durable on this device and shown from there, across reloads; the
 * outbox or intent recovery takes it to the server. Resolves with where it
 * is: 'synced' when the server has it, 'queued' when it waits in the
 * outbox, 'awaiting-approval' when it waits there for the device owner's
 * approval, 'awaiting-recovery' when it waits to be signed. Throws only when
 * it can never get there: refused by the server, or not durable at all.
 */
export async function saveStorageJsonPatch(
	opts: UpsertJsonPatchOptions
): Promise<'synced' | 'queued' | 'awaiting-recovery' | 'awaiting-approval'> {
	const { userHash, uuid, jsonPatch, signSkey, deletedFlag = false, knownEmpty = false, planAgainstLatest = false } = opts;
	const write = await upsertStorageEditLive({ userHash, uuid, deletedFlag, jsonPatch, planAgainstLatest }, null, signSkey, { untilQueued: true, knownEmpty });
	const sync = await write.sync;
	if (sync.status === 'failed') throw new Error('The change could not be saved', { cause: sync.error });
	// 'syncing' here means another context holds this intent for signing: it
	// is durable and on its way, like a queued write.
	return sync.status === 'syncing' ? 'queued' : sync.status;
}

export interface SaveNotesOpsOptions {
	userHash: string;
	uuid: string;
	notesOps: NoteOp[];
	signSkey: Uint8Array | null;
	knownEmpty?: boolean;
}

/**
 * Changes to the notes list (notesOps.ts), saved as saveStorageJsonPatch saves
 * an edit: once durable on this device, where it is shown from, with the
 * outbox or intent recovery taking it to the server. Kept as the changes
 * themselves and planned against the latest slot each time they are written.
 * 'synced' also when the slot already held them.
 */
export async function saveStorageNotesOps(
	opts: SaveNotesOpsOptions
): Promise<'synced' | 'queued' | 'awaiting-recovery' | 'awaiting-approval'> {
	const { userHash, uuid, notesOps, signSkey, knownEmpty = false } = opts;
	const write = await upsertStorageEditLive({ userHash, uuid, deletedFlag: false, notesOps }, null, signSkey, { untilQueued: true, knownEmpty });
	const sync = await write.sync;
	if (sync.status === 'failed') throw new Error('The change could not be saved', { cause: sync.error });
	return sync.status === 'syncing' ? 'queued' : sync.status;
}

/**
 * A write the server has not taken yet, but this device holds durably in the
 * outbox, which delivers it when the network returns: not lost, not done. A
 * caller that can act on a local value (and queue its own follow-ups the
 * same way) tells it apart from a write that failed.
 */
export class StorageNotOnServerError extends Error {
	constructor(readonly status: StorageSyncStatus, cause?: unknown, readonly outcome?: Promise<EntryOutcome>) {
		super('Saved on this device, but the server did not take it', { cause: cause ?? status });
	}
}

// 'awaiting-recovery' is a durable local intent, not a server verdict: it
// throws here just like 'failed', or a caller would report as saved (or show
// shares for) a row the server does not have yet. Queued writes throw
// StorageNotOnServerError.
async function settledOnServer(write: UpsertResult): Promise<UserStorageRow> {
	const sync = await write.sync;
	if (sync.status === 'queued' || sync.status === 'syncing' || sync.status === 'awaiting-approval') {
		throw new StorageNotOnServerError(sync.status, sync.error, write.outcome);
	}
	if (sync.status !== 'synced') {
		throw new Error('Saved on this device, but the server did not take it', { cause: sync.error ?? sync.status });
	}
	return write.row;
}

/** Sync status of the locally stored revision, for UI indicators. */
export async function getStorageSyncStatus(userHash: string, uuid: string): Promise<StorageSyncStatus | null> {
	const local = await getLocalEntry(userHash, uuid);
	return local?.syncStatus ?? null;
}

export { entityKeyFor as storageEntityKeyFor };

// ---------- account-free reads ----------
//
// Everything above needs an account: the collection is built per user_hash and
// the KV is keyed by it. Recovery has neither, so it reads the raw shape.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Reads the live user_storage rows at one uuid, without an account.
 *
 * Every other reader here goes through the account's collection, because
 * every other caller has an account. Recovery does not: the signing key is
 * gone, so `user_hash` cannot be computed and the collection cannot be built.
 * Reads are public (pq_user_storage §FR-3), and a uuid derived from the
 * recovered secret is enough to name the rows.
 *
 * Plural on purpose. The row key is (user_hash, uuid) and only half of it is
 * known here, so anyone who learns the locator — every guardian does, it
 * travels with their share — can write their own row at the same address.
 * Returning the first match would let one such row shadow the real vault and
 * report the backup as missing. The caller tries each candidate; AES-GCM is
 * what identifies the owner's row, and nothing else can.
 *
 * An empty array means nothing is stored there — a legitimate answer meaning
 * this secret has no backup on this server. `anonymous` reads as a client
 * with no account does, even from a signed-in session (readShapeOnce).
 */
export async function getPublicStorageRowsByUuid(
	uuid: string, signal?: AbortSignal, { anonymous = false }: { anonymous?: boolean } = {},
): Promise<UserStorageRow[]> {
	// Validation, not sanitization, as with every other identifier this layer
	// puts in a where clause: encodeURIComponent protects the URL, not the SQL
	// behind it, and this uuid can arrive from a guardian's message.
	if (!UUID_RE.test(uuid)) throw new Error(`Invalid user_storage uuid: ${JSON.stringify(uuid)}`);

	// readShapeOnce, not the collection: it forces a fresh snapshot, which
	// matters here because recovery reads a row it may have written seconds ago
	// on another device. wireBool, not a local truthiness test: no Electric
	// parser runs on a raw shape read, so a tombstone arrives as true, 't', 1
	// or '1' depending on the hop, and misreading one hands back a vault its
	// owner deliberately revoked.
	const rows = await readShapeOnce<UserStorageRow>('user_storage', `uuid='${uuid}'`, signal, { anonymous });
	return rows.filter((v) => !wireBool(v.deleted_flag));
}
