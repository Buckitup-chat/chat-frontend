// Deleting a whole note (pq_notes_to_self.proposed.md; SDK planNoteDeletion):
// retract every message, then mark the note's dialog key deleted, then remove
// its list entry — in that order, each phase only once the previous one shows
// on the server. A deletion is a durable record on this device: every step
// plans again from what the server holds, so one interrupted anywhere — by a
// reload, a lost connection, another device's change — resumes where it is.
//
// A step writes nothing while any write of the note is still on its way, nor
// on evidence that is incomplete: a shape that is not live, a record that
// cannot be read, or the server not yet showing a phase this device wrote.
import { planNoteDeletion, type NoteDeletionState, type NoteDialogContext } from '@buckitup/pq-client/noteDialog';
import { wireBool } from '@buckitup/pq-client/schema';
import { getDialogCollections } from '@/lib/data/collections';
import { settled } from '@/lib/data/shapeLink';
import { readableOwnEntries, type OutboxEntry } from '@/lib/data/outbox';
import { intentsOf } from '@/lib/data/intents';
import { getAllAcceptedForRelation, freshestOf } from '@/lib/data/acceptedSnapshot';
import { kvGet, kvSet } from '@/lib/data/localStore';
import { withNamedLock } from '@/lib/data/serialized';
import { assertSessionUnchanged } from '@/lib/data/sessionGuard';
import type { SessionToken } from '@/lib/data/outbox';
import type { NoteOp } from './notesOps';

type Row = Record<string, unknown>;

export type NoteDeletionStatus =
	/** Nothing is written now: `reason` says what it waits for. */
	| { kind: 'waiting'; reason: string }
	| { kind: 'retracting'; messages: number }
	| { kind: 'deleting_key' }
	| { kind: 'removing_entry' }
	/** The note is deleted, and no longer being deleted here. */
	| { kind: 'done' }
	/** It cannot go on by itself: a write of the note was refused, or the server holds rows that are not the note's. */
	| { kind: 'failed'; reason: string };

/**
 * What this device wrote for a deletion, by the revision each write was built
 * over: a retracted message's base `sign_hash` by message id, and the
 * `owner_timestamp` of the key it deleted (a key row has no `sign_hash`).
 * While the shape still shows that very revision live — a key no newer than
 * the one deleted — it has not caught up with the write; a newer live
 * revision superseded it.
 */
interface DeletionRecord {
	retracted?: Record<string, string>;
	deletedKeyAt?: number;
}
/** By deletion key: a note's id, or `peer:<peer_hash>` for a recovered note (deletionKeyOf). */
type DeletionRecords = Record<string, DeletionRecord>;

/** What a deletion is of: a note of the list, or a recovered note known by its peer alone. */
export type NoteDeletionTarget = { noteId: string } | { notePeer: string };

export const deletionKeyOf = (target: NoteDeletionTarget): string => ('notePeer' in target ? `peer:${target.notePeer}` : target.noteId);
export const deletionTargetOf = (key: string): NoteDeletionTarget => (key.startsWith('peer:') ? { notePeer: key.slice('peer:'.length) } : { noteId: key });

const recordsKey = (owner: string) => `notes-deletions|${owner}`;

/** The notes this account is deleting on this device, by id. */
export async function deletionsOf(owner: string): Promise<DeletionRecords> {
	return (await kvGet<DeletionRecords>(recordsKey(owner))) ?? {};
}

/**
 * Changes the account's deletion records: read, changed and written under one
 * lock across this device's tabs, so two deletions never write over each
 * other's progress, and counted only once it reads back so. Within the session
 * `token` pins, checked right before the write.
 */
async function updateDeletions(token: SessionToken, change: (records: DeletionRecords) => DeletionRecords): Promise<void> {
	const owner = token.userHash;
	await withNamedLock(`buckitup-notes-deletions:${owner}`, async () => {
		const next = change(await deletionsOf(owner));
		assertSessionUnchanged(token, 'updateDeletions:beforeWrite');
		await kvSet(recordsKey(owner), next, owner);
		const back = await kvGet<DeletionRecords>(recordsKey(owner));
		if (JSON.stringify(back ?? {}) !== JSON.stringify(next)) throw new Error('The note\'s deletion could not be stored on this device');
	});
}

/** Records that the note of `key` (deletionKeyOf) is being deleted: from here on every step, after a reload too, takes it further. */
export async function beginNoteDeletion(token: SessionToken, key: string): Promise<void> {
	await updateDeletions(token, (records) => (records[key] ? records : { ...records, [key]: {} }));
}

/** The writes of the step, from the app's existing durable paths. */
export interface NoteDeletionWrites {
	/** A message of the note retracted (a note revision intent, FE-2.3). */
	retract(messageId: string): Promise<unknown>;
	/** The note's dialog key marked deleted (storeNoteDialogKeyDeletion). */
	deleteKey(keyRow: Row): Promise<unknown>;
	/** The list entry removed (a `remove` notes-list change). */
	removeEntry(): Promise<unknown>;
	/** Whether the server holds the note's list entry, live and verified: unknown when that is not proven. */
	listEntry(): Promise<'listed' | 'absent' | 'unknown'>;
}

const rowOf = (m: unknown): Row | null =>
	(m as { modified?: Row; changes?: Row } | null)?.modified ?? (m as { changes?: Row } | null)?.changes ?? null;

const namesNote = (ops: unknown, noteId: string): boolean => Array.isArray(ops) && (ops as NoteOp[]).some((op) =>
	(op.kind === 'create' ? op.request?.id : op.id) === noteId);

type PendingWrites = { kind: 'none' } | { kind: 'pending'; reason: string } | { kind: 'refused'; reason: string };

/**
 * Whether a write of the note is on its way — a message, a revision, its key,
 * a change of its list entry — in the outbox or as an intent; or was refused
 * and waits for the person. Every record of the account is read, or the
 * answer is that it cannot be known yet.
 */
async function pendingNoteWrites(owner: string, ctx: NoteDialogContext): Promise<PendingWrites> {
	let outbox: OutboxEntry[];
	let intents: Awaited<ReturnType<typeof intentsOf>>;
	try {
		// An intent is resolved only once its write is stored in the outbox:
		// read in this order, a write on its way from one to the other is seen
		// in one of them. Read at once, it can be in neither.
		intents = await intentsOf(owner);
		outbox = await readableOwnEntries(owner);
	} catch (e) {
		return { kind: 'pending', reason: `this device's writes cannot be read now (${String((e as Error)?.message ?? e)})` };
	}
	if (intents.issues.some((issue) => issue.owner === 'current')) return { kind: 'pending', reason: 'a stored change of this account cannot be read now' };
	const noteId = ctx.noteId;
	const named = (ops: unknown) => noteId !== null && namesNote(ops, noteId);
	for (const entry of outbox) {
		const ofNote = rowOf(entry.mutations[0])?.dialog_hash === ctx.dialogHash || named(entry.notesOps);
		if (!ofNote || entry.status === 'accepted' || entry.status === 'discarded') continue;
		if (entry.status === 'quarantined') return { kind: 'refused', reason: `a write of the note was refused: ${entry.lastError ?? 'by the server'}` };
		return { kind: 'pending', reason: 'a write of the note is on its way' };
	}
	for (const { intent } of intents.entries) {
		const stored = intent as { dialogHash?: unknown; row?: Row; notesOps?: unknown; resolved?: unknown };
		if (stored.resolved === true) continue;
		if (stored.dialogHash === ctx.dialogHash || stored.row?.dialog_hash === ctx.dialogHash || named(stored.notesOps)) {
			return { kind: 'pending', reason: 'a change of the note is stored and not yet sent' };
		}
	}
	return { kind: 'none' };
}

const LIVE_WAIT_MS = 5_000;

const liveWithin = async (coll: unknown): Promise<boolean> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const state = await Promise.race([
		settled(coll as Parameters<typeof settled>[0]),
		new Promise<{ state: 'failed' }>((resolve) => { timer = setTimeout(() => resolve({ state: 'failed' }), LIVE_WAIT_MS); }),
	]).finally(() => clearTimeout(timer));
	return state.state === 'live';
};

/**
 * The note's messages as the server holds them: the live shape's tips, each
 * replaced by this device's accepted revision when that one is newer and
 * live. A message is confirmed on acceptance, not visibility, and recorded in
 * the accepted snapshot as it is accepted (coordinator.ts reconcileAccepted):
 * a live revision the server took and the shape does not show yet — a new
 * message, or an edit over another device's retraction — is live there
 * unless a newer revision retracts it, which the shape will show. An accepted
 * retraction never stands in for the shape: a phase waits until the shape
 * shows it, so another device's newer revision over it is seen first.
 * Not known when the accepted snapshot cannot be read.
 */
async function messageTips(ctx: NoteDialogContext, messages: { toArray: Row[] }): Promise<Row[] | null> {
	let accepted: Row[];
	try {
		accepted = (await getAllAcceptedForRelation('dialog_messages')).filter((r) =>
			r.dialog_hash === ctx.dialogHash && r.sender_hash === ctx.authorHash);
	} catch {
		return null;
	}
	const tips = new Map(messages.toArray.filter((r) => r.dialog_hash === ctx.dialogHash).map((r) => [r.message_id, r]));
	for (const row of accepted) {
		const shown = tips.get(row.message_id);
		if (!wireBool(row.deleted_flag) && row !== shown && freshestOf(shown, row) === row) tips.set(row.message_id, row);
	}
	return [...tips.values()];
}

/** The note as the server holds it: only a shape that is live is evidence; anything less is not known. */
async function deletionEvidence(ctx: NoteDialogContext, listEntry: NoteDeletionWrites['listEntry']): Promise<NoteDeletionState> {
	const colls = getDialogCollections(ctx.dialogHash) as unknown as { messages: { toArray: Row[] }; keys: { toArray: Row[] } };
	const [messagesLive, keysLive, entry] = await Promise.all([liveWithin(colls.messages), liveWithin(colls.keys), listEntry()]);
	const key = keysLive ? colls.keys.toArray.find((r) => r.sender_hash === ctx.authorHash) ?? null : null;
	const tips = messagesLive ? await messageTips(ctx, colls.messages) : null;
	return {
		messages: tips ? { status: 'complete', tips } : { status: 'incomplete' },
		dialogKey: !keysLive ? { status: 'unknown' } : key ? { status: 'found', row: key } : { status: 'absent' },
		listEntry: { status: entry },
	};
}

/**
 * One step of deleting the note of `ctx`: plans from the server's state
 * (planNoteDeletion) and writes the next phase, or says why it waits. Writes
 * nothing while a write of the note is on its way, while the evidence is
 * incomplete, or while the server does not yet show a phase this device wrote;
 * a write is recorded only once it is stored, so a step that stops part way
 * plans the same phase again.
 *
 * Fenced to the session `token` pins: checked after every wait and right
 * before every write and every record it keeps, so a step still running after
 * a logout or an account switch writes nothing, for anyone.
 */
export async function stepNoteDeletion(token: SessionToken, key: string, ctx: NoteDialogContext, writes: NoteDeletionWrites): Promise<NoteDeletionStatus> {
	const owner = token.userHash;
	const fence = (step: string) => assertSessionUnchanged(token, `stepNoteDeletion:${step}`);
	fence('start');
	const record = (await deletionsOf(owner))[key];
	if (!record) return { kind: 'done' };

	const pending = await pendingNoteWrites(owner, ctx);
	fence('afterPending');
	if (pending.kind === 'refused') return { kind: 'failed', reason: pending.reason };
	if (pending.kind === 'pending') return { kind: 'waiting', reason: pending.reason };

	const state = await deletionEvidence(ctx, writes.listEntry);
	fence('afterEvidence');
	// A phase this device wrote that the shape does not show yet: the shape
	// still holds, live, the very revision the write was built over. A live
	// revision other than that one is newer than the write and superseded it:
	// no reason to wait, and planNoteDeletion verifies it and plans the phase
	// again over it.
	if (state.messages.status === 'complete' && record.retracted) {
		const behind = state.messages.tips.some((m) => !wireBool(m.deleted_flag)
			&& typeof m.message_id === 'string' && record.retracted![m.message_id] === m.sign_hash);
		if (behind) return { kind: 'waiting', reason: 'the server does not show the retractions yet' };
	}
	if (record.deletedKeyAt !== undefined && state.dialogKey.status === 'found' && !wireBool(state.dialogKey.row.deleted_flag)
		&& Number(state.dialogKey.row.owner_timestamp) <= record.deletedKeyAt) {
		return { kind: 'waiting', reason: 'the server does not show the dialog key deleted yet' };
	}

	const plan = planNoteDeletion(ctx, state);
	switch (plan.phase) {
		case 'blocked':
			return { kind: 'waiting', reason: `the server's state is not known yet: ${plan.missing.join(', ')}` };
		case 'invalid':
			return { kind: 'failed', reason: plan.reason };
		case 'retract_messages': {
			const bases = Object.fromEntries(plan.messages.map((m) => [m.message_id as string, String(m.sign_hash)]));
			for (const id of Object.keys(bases)) {
				fence('beforeRetract');
				await writes.retract(id);
			}
			await updateDeletions(token, (records) => (records[key]
				? { ...records, [key]: { ...records[key], retracted: { ...records[key].retracted, ...bases } } }
				: records));
			return { kind: 'retracting', messages: Object.keys(bases).length };
		}
		case 'delete_dialog_key':
			fence('beforeKeyDeletion');
			await writes.deleteKey(plan.dialogKey);
			await updateDeletions(token, (records) => (records[key]
				? { ...records, [key]: { ...records[key], deletedKeyAt: Number(plan.dialogKey.owner_timestamp) } }
				: records));
			return { kind: 'deleting_key' };
		case 'remove_list_entry':
			fence('beforeEntryRemoval');
			await writes.removeEntry();
			return { kind: 'removing_entry' };
		case 'done':
			await updateDeletions(token, (records) => {
				const rest = { ...records };
				delete rest[key];
				return rest;
			});
			return { kind: 'done' };
	}
}
