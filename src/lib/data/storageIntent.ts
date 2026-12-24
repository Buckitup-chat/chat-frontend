import { readAcceptedBase, freshestOf } from './acceptedSnapshot';
import { getLiveServerState, getLiveServerStateWithin, tsOf, entityKeyFor, type ServerLookup } from './userStorageBase';
import { readableOwnEntries, transitiveDependencyClosure, SessionFencedError, discardEntry, storedWriteState, type OutboxEntry, type SessionToken } from './outbox';
import { intentsOf, resolveIntent, getIntent, type IntentScanResult } from './intents';
import { AccountMismatchError, VaultLockedError } from './keyCustody';
import { assertNever, type StoredRead } from './storedRead';
import { assertSessionUnchanged } from './sessionGuard';
import { nextOwnerTimestamp } from './time';
import { IngestError } from './ingest';
import type { ReadyRowIntent } from './intentRecovery';
import type { DeliveryHandle } from './ingest';
import type { UserStorageRow } from '@buckitup/pq-client/types';
import { verifyReplicatedRow, type RowVerification } from './rowVerification';
import { getVerifiedSignPkey } from './cardRegistry';
import { withNamedLock } from './serialized';
import { wireBool } from '@buckitup/pq-client/schema';
import { insertGuardBlocks } from '@buckitup/pq-client/keyring';
import { notesSlotStateOfValue, planNotesOps, type NoteOp } from '@/lib/notes/notesOps';

export interface StorageIntentPayload {
	kind: 'storage';
	relation: 'user_storage';
	userHash: string;
	uuid: string;
	deletedFlag: boolean;
	valueB64: string;
	jsonPatch?: Record<string, unknown>;
	/** Changes to the notes list, planned against the slot each time it is written (notesOps.ts). */
	notesOps?: NoteOp[];
	/**
	 * Notes-list writes built earlier that these changes replace
	 * (`outbox:<id>`, `intent:<id>`): settled before this write is built, so
	 * none of them is ever delivered beside it (replanNotesWrites).
	 */
	replaces?: string[];
	/** How many of `notesOps`, from the front, are the changes of the writes in `replaces`. */
	replacedOpCount?: number;
	/**
	 * A `jsonPatch` write whose row keeps its patch until it is delivered, so a
	 * row built on an older revision than the server's is planned again from
	 * the patch rather than delivered over that revision (replanPatchWrites).
	 * The keyring's writes only. `replaces` then lists the rows it stands for.
	 */
	planAgainstLatest?: boolean;
	revision: number;
	conflictAttempts?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// A record that keeps entries by id — invitations, answers, a guardian's
// holdings — gains them from another device or tab between our read and our
// write. A patch names such maps in `$keyed` and edits them by key: an entry
// replaces the one under its key whole, null deletes it, and the keys the
// patch does not name stay as they are. The directive and the deletions
// survive coalescing with a pending patch and are stripped by the
// materializer (stripPatchDirectives).
//
// `$sticky` guards a keyed map against a writer that has not seen a final
// entry: `{ $sticky: { holdings: { state: ['dropped', 'given_back'] } } }`
// says an entry whose stored `state` is one of those values is replaced only
// by another such entry — never by a live one, nor deleted. A guardian's
// tombstone thus survives a stale device writing the share back, and an
// answer's decline survives a stale acceptance.
export const KEYED = '$keyed';
export const STICKY = '$sticky';
// `$insertOnly` adds an entry to a keyed map only where nothing stands yet
// (the SDK's keyring INSERT_ONLY): `{ $insertOnly: { entries: { [id]: {
// persona_migration: '3' } } } }` writes `entries[id]` only when the base the
// patch lands on holds no entry under `id` and none under '3' in
// `persona_migration`. It is checked against every base the write is built
// on, a retried write's included, and against a pending patch it is coalesced
// with; a later plain write of the same entry lifts it.
export const INSERT_ONLY = '$insertOnly';
// In a guard, `{ $overDetached: '<detached_at>' }` (the SDK's OVER_DETACHED)
// lets the entry replace a detach: written where the base holds no live entry
// under `id` and `detached[id]` still reads exactly that `detached_at`.
export const OVER_DETACHED = '$overDetached';
type InsertGuards = Record<string, Record<string, Record<string, string>>>;
const insertGuardsOf = (record: Record<string, unknown> | null | undefined): InsertGuards =>
	(isRecord(record?.[INSERT_ONLY]) ? (record[INSERT_ONLY] as InsertGuards) : {});
/** Whether `base` already holds `map[id]`, or any entry `guard` names in another map (the SDK's insertGuardBlocks). */
const insertBlocked = (base: Record<string, unknown> | null | undefined, map: string, id: string, guard: Record<string, string>): boolean =>
	insertGuardBlocks(base, map, id, guard);
type StickyRules = Record<string, Record<string, unknown[]>>;
const keyedMapsOf = (record: Record<string, unknown> | null | undefined): string[] =>
	Array.isArray(record?.[KEYED]) ? (record[KEYED] as unknown[]).filter((k): k is string => typeof k === 'string') : [];
const stickyOf = (record: Record<string, unknown> | null | undefined): StickyRules => (isRecord(record?.[STICKY]) ? (record[STICKY] as StickyRules) : {});
/** Whether `entry` is final under `rule` ({ field: values }). */
const isSticky = (rule: Record<string, unknown[]> | undefined, entry: unknown): boolean =>
	!!rule && isRecord(entry) && Object.entries(rule).some(([field, values]) => Array.isArray(values) && values.includes(entry[field]));

function mergeKeyedMap(base: unknown, patch: Record<string, unknown>, rule: Record<string, unknown[]> | undefined): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...(isRecord(base) ? base : {}) };
	for (const [id, entry] of Object.entries(patch)) {
		if (isSticky(rule, merged[id]) && !isSticky(rule, entry)) continue;
		merged[id] = entry;
	}
	return merged;
}

export function mergeJsonPatch(
	base: Record<string, unknown> | null,
	patch: Record<string, unknown>
): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...(base ?? {}), ...patch };
	const baseSlots = (base?.slots ?? {}) as Record<string, unknown>;
	const patchSlots = (patch.slots ?? {}) as Record<string, unknown>;
	if (base?.slots || patch.slots) merged.slots = { ...baseSlots, ...patchSlots };
	if (base?.staleVaults || base?.retiredVaults || 'vaultUuid' in patch || patch.retiredVaults) {
		mergeVaultList(merged, base, patch);
	}
	for (const key of KEYED_FIELDS) {
		if (base?.[key] || patch[key]) merged[key] = mergeKeyed(base?.[key], patch[key]);
	}
	const keyed = keyedMapsOf(patch);
	const sticky = { ...stickyOf(base), ...stickyOf(patch) };
	const baseGuards = insertGuardsOf(base);
	const patchGuards = insertGuardsOf(patch);
	const guards: InsertGuards = {};
	for (const key of keyed) {
		if (!isRecord(patch[key])) continue;
		const written: Record<string, unknown> = {};
		for (const [id, entry] of Object.entries(patch[key])) {
			const guard = patchGuards[key]?.[id];
			if (!isRecord(guard)) {
				written[id] = entry;
				continue;
			}
			if (insertBlocked(base, key, id, guard)) continue;
			written[id] = entry;
			(guards[key] ??= {})[id] = guard;
		}
		merged[key] = mergeKeyedMap(base?.[key], written, sticky[key]);
	}
	// A pending patch's guards stay with its entries, but where this patch writes the entry plainly.
	for (const [key, ids] of Object.entries(baseGuards)) {
		for (const [id, guard] of Object.entries(ids)) {
			const rewritten = keyed.includes(key) && isRecord(patch[key]) && id in patch[key] && !isRecord(patchGuards[key]?.[id]);
			if (!rewritten) (guards[key] ??= {})[id] = guard;
		}
	}
	if (Object.keys(guards).length) merged[INSERT_ONLY] = guards;
	else delete merged[INSERT_ONLY];
	const directive = [...new Set([...keyedMapsOf(base), ...keyed])];
	if (directive.length) merged[KEYED] = directive;
	if (Object.keys(sticky).length) merged[STICKY] = sticky;
	return merged;
}

type KeyedEdits = Record<string, Record<string, unknown> | null>;

// Fields edited entry by entry rather than replaced whole: the contacts slot
// holds { contacts: { [user_hash]: contact } }, the avatars slot { avatars:
// { [avatar_id]: { photo, at } } }. A patch edits entries by key: its fields
// merge into the stored entry, and null deletes it. An entry deleted and added
// again in patches not sent yet must not inherit the deleted one's fields — a
// contact's `confirmed` above all, which only the QR handshake sets — so that
// addition is marked to replace, not merge. `base` is the stored record or an
// earlier pending patch, as for the vault list; the materializer strips the
// deletions and the marker.
const KEYED_FIELDS = ['contacts', 'avatars'] as const;
const REPLACES = '$replaces';

function mergeKeyed(base: unknown, patch: unknown): KeyedEdits {
	const merged: KeyedEdits = { ...((base ?? {}) as KeyedEdits) };
	for (const [hash, edit] of Object.entries((patch ?? {}) as KeyedEdits)) {
		const prev = merged[hash];
		if (edit === null) merged[hash] = null;
		else if (prev === null || edit[REPLACES]) merged[hash] = { ...edit, [REPLACES]: true };
		else merged[hash] = mergeContactEdit(prev, edit);
	}
	return merged;
}

/**
 * One contact edit onto the contact it lands on. A confirmation (`confirmed`,
 * `confirmedAt`) is of a key: an edit that changes `contact_pkey` without
 * confirming the new one takes it away. It runs against the actual base when
 * the patch is merged, so a confirmation another tab made of the new key is
 * not lost to this tab's stale copy.
 */
export function mergeContactEdit(
	prev: Record<string, unknown> | null | undefined,
	edit: Record<string, unknown>,
): Record<string, unknown> {
	const merged = { ...(prev ?? {}), ...edit };
	const keyChanged = edit.contact_pkey !== undefined && prev?.contact_pkey !== undefined && edit.contact_pkey !== prev.contact_pkey;
	if (keyChanged && edit.confirmed !== true) {
		delete merged.confirmed;
		delete merged.confirmedAt;
	}
	return merged;
}

const uuidList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

// The recovery-vault list lives in the root record, which another device may
// patch between our read and the moment this patch lands on its base. So the
// list is never written as a value computed from a read: a replaced vaultUuid
// joins staleVaults here, against the actual base, and a patch removes entries
// only by naming them in retiredVaults. A vault dropped from the list would
// stay live and keep an old set of shares able to open the account.
//
// `base` is either the stored record or an earlier pending patch being
// coalesced with this one, so retiredVaults survives the merge; the
// materializer strips it (stripPatchDirectives) before encrypting.
function mergeVaultList(merged: Record<string, unknown>, base: Record<string, unknown> | null, patch: Record<string, unknown>): void {
	const stale = new Set([...uuidList(base?.staleVaults), ...uuidList(patch.staleVaults)]);
	const replaced = base?.vaultUuid;
	if ('vaultUuid' in patch && typeof replaced === 'string' && replaced !== patch.vaultUuid) stale.add(replaced);
	const retired = new Set([...uuidList(base?.retiredVaults), ...uuidList(patch.retiredVaults)]);
	for (const uuid of retired) stale.delete(uuid);
	if (typeof merged.vaultUuid === 'string') stale.delete(merged.vaultUuid);
	merged.staleVaults = [...stale];
	if (retired.size) merged.retiredVaults = [...retired];
	else delete merged.retiredVaults;
}

/** Keys of a patch that steer the merge and are not part of the stored record. */
export function stripPatchDirectives(record: Record<string, unknown>): Record<string, unknown> {
	const stored = { ...record };
	delete stored.retiredVaults;
	delete stored[KEYED];
	delete stored[STICKY];
	delete stored[INSERT_ONLY];
	for (const key of keyedMapsOf(record)) {
		if (isRecord(stored[key])) stored[key] = Object.fromEntries(Object.entries(stored[key]).filter(([, v]) => v !== null));
	}
	for (const key of KEYED_FIELDS) {
		if (!stored[key]) continue;
		stored[key] = Object.fromEntries(
			Object.entries(stored[key] as KeyedEdits)
				.filter((entry): entry is [string, Record<string, unknown>] => entry[1] !== null)
				.map(([hash, { [REPLACES]: _marker, ...entry }]) => [hash, entry])
		);
	}
	return stored;
}

export interface StorageJsonCodec {
	decrypt(valueB64: string): Promise<Record<string, unknown>>;
	encrypt(value: Record<string, unknown>): Promise<{ valueB64: string; hashB64: string | null }>;
}
let jsonCodec: StorageJsonCodec | null = null;
export function setStorageJsonCodec(codec: StorageJsonCodec | null): void {
	jsonCodec = codec;
}
export function _getStorageJsonCodecForTests(): StorageJsonCodec | null {
	return jsonCodec;
}

/**
 * What a JSON-patch edit makes of the value this device shows, for showing
 * the edit before it is signed or delivered: the materializer's own merge.
 * Undefined when there is no codec or the value cannot be read; the local
 * copy then keeps the value it had.
 */
export async function projectJsonPatchValue(
	previousValueB64: string | null | undefined,
	patch: Record<string, unknown>
): Promise<string | undefined> {
	if (!jsonCodec) return undefined;
	try {
		const base = previousValueB64 ? await jsonCodec.decrypt(previousValueB64) : null;
		return (await jsonCodec.encrypt(stripPatchDirectives(mergeJsonPatch(base, patch)))).valueB64;
	} catch {
		return undefined;
	}
}

export function isReconcilableStorageConflict(e: unknown): boolean {
	return e instanceof IngestError && e.permanent && e.uniqueConflictOnly;
}

export const MAX_CONFLICT_RECONCILE_ATTEMPTS = 3;

export const RECONCILE_RETRY_DELAY_MS = 300;

export class BaseUnavailableError extends Error {}

/** The latest slot already holds what the intent asks: it settles with nothing written. */
export class NothingToWriteError extends Error {}

/**
 * Settles the notes-list writes a replacement stands for: an outbox entry is
 * discarded, a signed intent resolved, each confirmed by reading it back. An
 * entry the server took, or one already settled, counts as settled. True only
 * when every one of them is.
 */
export async function settleReplacedNotesWrites(userHash: string, replaced: readonly string[]): Promise<boolean> {
	let all = true;
	for (const ref of replaced) {
		if (ref.startsWith('outbox:')) {
			const id = ref.slice('outbox:'.length);
			await discardEntry(id).catch(() => undefined);
			const state = await storedWriteState(id, userHash).catch(() => null);
			all = all && !!state && (state.kind === 'accepted' || state.kind === 'rejected' || (state.kind === 'unconfirmed' && state.cause === 'missing'));
		} else if (ref.startsWith('intent:')) {
			const id = ref.slice('intent:'.length);
			await resolveIntent(id, { outcome: 'replanned' });
			const after = await getIntent<{ resolved?: unknown }>(id).catch(() => undefined);
			all = all && (after === null || after?.intent?.resolved === true);
		} else {
			all = false;
		}
	}
	return all;
}

/** How long a notes-list write waits for the user-storage shape to go live before it waits as its changes. */
export const NOTES_LIVE_WAIT_MS = 5_000;

/**
 * What a notes-list edit makes of the value this device shows, for showing it
 * before it is written. Undefined when there is nothing to plan onto (no codec,
 * no known value unless it is known to be empty) or the slot is not a notes
 * record; the local copy then keeps the value it had.
 */
export async function projectNotesOpsValue(
	previousValueB64: string | null | undefined,
	ops: readonly NoteOp[],
	knownEmpty = false,
): Promise<string | undefined> {
	if (!jsonCodec || (!previousValueB64 && !knownEmpty)) return undefined;
	try {
		const plan = planNotesOps(await notesSlotStateOfValue(previousValueB64, (v) => jsonCodec!.decrypt(v)), ops);
		if (plan.kind === 'write') return (await jsonCodec.encrypt(plan.value as Record<string, unknown>)).valueB64;
		return plan.kind === 'unchanged' ? previousValueB64 ?? undefined : undefined;
	} catch {
		return undefined;
	}
}

export function withStorageSlotLock<T>(userHash: string, uuid: string, fn: () => Promise<T>): Promise<T> {
	return withNamedLock(`buckitup-storage-slot:${userHash}|${uuid}`, fn);
}

export function signAndDispatchDurably(
	dispatch: (onDurable: () => void) => Promise<DeliveryHandle>
): { durable: Promise<void>; dispatchPromise: Promise<DeliveryHandle> } {
	let releaseDurable!: () => void;
	const durable = new Promise<void>((resolve) => { releaseDurable = resolve; });
	const dispatchPromise = dispatch(releaseDurable);
	dispatchPromise.then(releaseDurable, releaseDurable);
	return { durable, dispatchPromise };
}

const rowOfMutation = (m: unknown): Record<string, unknown> | null => {
	const shaped = m as { modified?: Record<string, unknown>; changes?: Record<string, unknown> } | undefined;
	return shaped?.modified ?? shaped?.changes ?? null;
};

export type StorageBaseBlockReason =
	| 'accepted_locked'
	| 'accepted_corrupt'
	| 'accepted_unavailable'
	/** An own outbox or intent record that could be a write to this slot cannot be read. */
	| 'pending_unreadable'
	/** An own write to this slot is built but not signed yet: it has no sign_hash to build on. */
	| 'pending_unsigned'
	/** No base is proven, and the shape is not live, so absence is not proven either. */
	| 'replicated_unavailable'
	/** The slot's replicated row does not verify, and nothing trusted here is newer: it may be the slot's state. */
	| 'replicated_unverified'
	/** The slot's replicated row cannot be verified yet (its author's card is not here), and nothing trusted here is newer. */
	| 'replicated_unverifiable';

export type StorageBaseDecision =
	| { kind: 'update'; base: UserStorageRow }
	| { kind: 'insert' }
	| { kind: 'blocked'; reason: StorageBaseBlockReason };

type PendingBase =
	| { kind: 'read'; row: UserStorageRow | null }
	| { kind: 'blocked'; reason: 'pending_unreadable' | 'pending_unsigned' };

const isOpenEntry = (entry: OutboxEntry): boolean =>
	entry.status !== 'quarantined' && entry.status !== 'discarded' && entry.status !== 'accepted';

async function pendingStorageBase(userHash: string, uuid: string, excludeIds: string[]): Promise<PendingBase> {
	const unreadable = { kind: 'blocked', reason: 'pending_unreadable' } as const;
	let outbox: OutboxEntry[];
	let intents: IntentScanResult;
	try {
		[outbox, intents] = await Promise.all([readableOwnEntries(userHash), intentsOf(userHash)]);
	} catch (e) {
		if (e instanceof SessionFencedError || e instanceof AccountMismatchError) throw e;
		return unreadable;
	}
	if (intents.issues.some((issue) => issue.owner === 'current')) return unreadable;

	const exclude = excludeIds.length ? transitiveDependencyClosure(outbox, excludeIds) : null;
	const slotRows: unknown[] = [];
	for (const entry of outbox) {
		if (entry.relation === 'user_storage' && isOpenEntry(entry) && !exclude?.has(entry.id)) slotRows.push(rowOfMutation(entry.mutations[0]));
	}
	for (const { intent } of intents.entries) {
		const built = intent as { kind?: unknown; relation?: unknown; row?: UserStorageRow; signedMutation?: unknown; outboxId?: string };
		if (built.kind === 'storage' || built.relation !== 'user_storage') continue;
		if (built.row?.user_hash !== userHash || built.row.uuid !== uuid) continue;
		if (built.outboxId && exclude?.has(built.outboxId)) continue;
		if (!built.signedMutation) return { kind: 'blocked', reason: 'pending_unsigned' };
		slotRows.push(rowOfMutation(built.signedMutation));
	}

	let best: UserStorageRow | null = null;
	for (const candidate of slotRows) {
		const row = candidate as UserStorageRow | null;
		if (!row || row.user_hash !== userHash || row.uuid !== uuid) continue;
		if (typeof row.sign_hash !== 'string' || !row.sign_hash) return unreadable;
		best = freshestOf(best, row);
	}
	return { kind: 'read', row: best };
}

function decideStorageBase(
	accepted: StoredRead<UserStorageRow>,
	pending: PendingBase,
	replicated: ServerLookup,
	replicatedVerification: RowVerification | null,
	{ planAgainstLatest = false }: { planAgainstLatest?: boolean } = {}
): StorageBaseDecision {
	switch (accepted.kind) {
		case 'locked': return { kind: 'blocked', reason: 'accepted_locked' };
		case 'corrupt': return { kind: 'blocked', reason: 'accepted_corrupt' };
		case 'unavailable': return { kind: 'blocked', reason: 'accepted_unavailable' };
		case 'present':
		case 'missing': break;
		default: return assertNever(accepted);
	}
	if (pending.kind === 'blocked') return pending;
	// A write planned against the server's latest revision (a keyring write)
	// whose slot the server proves absent, with no row of this device's still
	// on its way, is an insert: the revision this device accepted earlier is
	// gone, and an update naming it as parent would be planned again on it
	// at every attempt (ingest.ts, requirePatchRowCurrent).
	if (planAgainstLatest && replicated.state === 'absent' && pending.row === null) return { kind: 'insert' };

	const trusted = freshestOf(accepted.kind === 'present' ? accepted.row : null, pending.row);
	let replicatedBase: UserStorageRow | null = null;
	if (replicated.state === 'found') {
		if (replicatedVerification?.status === 'verified') replicatedBase = replicated.row;
		else if (!trusted || Number(replicated.row.owner_timestamp) >= Number(trusted.owner_timestamp)) {
			return { kind: 'blocked', reason: replicatedVerification?.status === 'unavailable' ? 'replicated_unverifiable' : 'replicated_unverified' };
		}
	}
	const base = freshestOf(replicatedBase, trusted);
	if (base) return { kind: 'update', base };
	if (accepted.kind === 'missing' && pending.row === null && replicated.state === 'absent') return { kind: 'insert' };
	return { kind: 'blocked', reason: 'replicated_unavailable' };
}

export async function resolveStorageBase(
	userHash: string,
	uuid: string,
	token: SessionToken,
	excludeIds: string[] = [],
	opts: { planAgainstLatest?: boolean } = {}
): Promise<StorageBaseDecision> {
	const [accepted, replicated, pending] = await Promise.all([
		readAcceptedBase('user_storage', entityKeyFor(userHash, uuid), userHash),
		getLiveServerState(userHash, uuid),
		pendingStorageBase(userHash, uuid, excludeIds),
	]);
	const replicatedVerification = replicated.state === 'found'
		? await verifyReplicatedRow('user_storage', replicated.row as unknown as Record<string, unknown>, getVerifiedSignPkey)
		: null;
	assertSessionUnchanged(token, 'resolveStorageBase:afterBaseLookup');
	return decideStorageBase(accepted, pending, replicated, replicatedVerification, opts);
}

async function materializeJsonPatchValue(patch: Record<string, unknown>, decision: StorageBaseDecision & { kind: 'update' | 'insert' }): Promise<string> {
	if (!jsonCodec) {
		throw new Error('materializeStorageIntent: a jsonPatch intent requires setStorageJsonCodec to have been called (vault locked or codec never registered)');
	}
	const baseValue = decision.kind === 'update' ? decision.base.value_b64 : '';
	const base = baseValue ? await jsonCodec.decrypt(baseValue) : null;
	const merged = stripPatchDirectives(mergeJsonPatch(base, patch));
	const { valueB64 } = await jsonCodec.encrypt(merged);
	return valueB64;
}

// The notes list's changes, planned against the slot the write builds on: the
// latest verified revision, or this account's own still on its way.
async function materializeNotesOpsValue(ops: readonly NoteOp[], decision: StorageBaseDecision & { kind: 'update' | 'insert' }, slot: string): Promise<string> {
	if (!jsonCodec) {
		throw new Error('materializeStorageIntent: a notes intent requires setStorageJsonCodec to have been called (vault locked or codec never registered)');
	}
	const base = decision.kind === 'update' && !wireBool(decision.base.deleted_flag) ? decision.base.value_b64 : null;
	let state;
	try {
		state = await notesSlotStateOfValue(base, (v) => jsonCodec!.decrypt(v));
	} catch (e) {
		throw new BaseUnavailableError(`the notes slot ${slot} does not decrypt; nothing is written over it (${String((e as Error)?.message ?? e)})`);
	}
	const plan = planNotesOps(state, ops);
	if (plan.kind === 'malformed') throw new BaseUnavailableError(`the notes slot ${slot} is not a notes record (${plan.reason}); nothing is written over it`);
	if (plan.dropped.length) console.warn('[storageIntent] renames of notes no longer in the list are not written:', plan.dropped);
	if (plan.kind === 'unchanged') throw new NothingToWriteError(`the notes slot ${slot} already holds these changes`);
	return (await jsonCodec.encrypt(plan.value as Record<string, unknown>)).valueB64;
}

export async function materializeStorageIntent(
	payload: StorageIntentPayload,
	token: SessionToken,
	excludeIds: string[] = []
): Promise<ReadyRowIntent> {
	if (token.userHash !== payload.userHash) {
		throw new SessionFencedError(
			`materializeStorageIntent: token account (${token.userHash}) does not match payload.userHash (${payload.userHash})`
		);
	}
	assertSessionUnchanged(token, 'materializeStorageIntent:start');

	if (payload.replaces?.length && !(await settleReplacedNotesWrites(payload.userHash, payload.replaces))) {
		throw new BaseUnavailableError(`the notes-list writes this one replaces in ${entityKeyFor(payload.userHash, payload.uuid)} are not settled yet; it waits for recovery`);
	}
	assertSessionUnchanged(token, 'materializeStorageIntent:afterReplacedSettled');
	if (payload.notesOps) {
		// Planned only against the slot as the server holds it now: never a
		// row signed offline from what this device last saw.
		const live = await getLiveServerStateWithin(payload.userHash, payload.uuid, NOTES_LIVE_WAIT_MS);
		assertSessionUnchanged(token, 'materializeStorageIntent:afterLiveNotesSlot');
		if (live.state === 'unavailable') {
			throw new BaseUnavailableError(`the notes slot ${entityKeyFor(payload.userHash, payload.uuid)} is planned against the server's latest; it waits for the connection`);
		}
	}

	const decision = await resolveStorageBase(payload.userHash, payload.uuid, token, excludeIds, {
		planAgainstLatest: !!(payload.planAgainstLatest && payload.jsonPatch),
	});
	if (decision.kind === 'blocked' && decision.reason === 'accepted_locked') {
		throw new VaultLockedError(`user_storage base for ${entityKeyFor(payload.userHash, payload.uuid)} cannot be read while the account is locked`);
	}
	if (decision.kind === 'blocked') {
		throw new BaseUnavailableError(
			`user_storage base for ${entityKeyFor(payload.userHash, payload.uuid)} is not proven (${decision.reason}); the intent waits for recovery`
		);
	}
	const base = decision.kind === 'update' ? decision.base : null;

	const valueB64 = payload.notesOps
		? await materializeNotesOpsValue(payload.notesOps, decision, entityKeyFor(payload.userHash, payload.uuid))
		: payload.jsonPatch
			? await materializeJsonPatchValue(payload.jsonPatch, decision)
			: payload.valueB64;
	assertSessionUnchanged(token, 'materializeStorageIntent:afterJsonPatchMerge');

	return {
		kind: 'ready-row',
		relation: 'user_storage',
		...(payload.notesOps ? { notesOps: payload.notesOps } : {}),
		...(payload.planAgainstLatest && payload.jsonPatch ? { jsonPatch: payload.jsonPatch } : {}),
		mutationType: decision.kind,
		row: {
			user_hash: payload.userHash,
			uuid: payload.uuid,
			value_b64: valueB64,
			deleted_flag: payload.deletedFlag,
			owner_timestamp: nextOwnerTimestamp(tsOf(base)),
			parent_sign_hash: base?.sign_hash ?? null,
		},
	};
}
