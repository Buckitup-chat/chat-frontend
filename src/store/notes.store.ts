// The account's notes list (pq_notes_to_self.proposed.md; SDK notesList): the
// `notes` User Storage slot, read for the signed-in account and read again
// whenever the account's storage changes — another device's rename included.
// Creating and renaming store the change itself, durably; each write plans it
// again against the latest verified slot (lib/notes/notesOps.ts), so it
// survives a reload, waits out a connection, and never brings back a note
// removed meanwhile. Nothing is written over a slot that is not a notes
// record, or that this device cannot decrypt.
//
// Deleting a note (lib/notes/noteDeletion.ts) is recorded on this device and
// taken a step further whenever something it waits for may have changed: the
// account's storage or outbox, a deleted note's dialog, the connection, a
// sign-in. Each step plans again from what the server holds.
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import {
	ABSENT_NOTES_SLOT, foundNotesSlot, newNoteCreation, normalizeNoteName, parseNotesSlot,
	type Note, type NotesSlotState,
} from '@buckitup/pq-client/notesList';
import type { NoteDialogContext } from '@buckitup/pq-client/noteDialog';
import { EncryptionManagerPQ } from '@/libs/EncryptionManagerPQ';
import { getDialogCollections, getUserStorageCollection } from '@/lib/data/collections';
import { onOutboxChange, sameSessionToken, currentSessionToken, type SessionToken } from '@/lib/data/outbox';
import { pinActiveSession } from '@/lib/data/sessionGuard';
import { storeNoteDialogKeyDeletion } from '@/lib/data/messageIntent';
import { userPQStore } from '@/store/userPQ.store';
import { useDialogsStore } from '@/store/dialogs.store';
import type { NoteOp } from '@/lib/notes/notesOps';
import { beginNoteDeletion, deletionsOf, stepNoteDeletion, type NoteDeletionStatus } from '@/lib/notes/noteDeletion';

/** Where a change stands once stored: on the server, or durably on its way there. */
export type NoteWriteStatus = 'synced' | 'queued' | 'awaiting-recovery' | 'awaiting-approval';

/** What the last read of the slot found. */
export type NotesListState =
	| { kind: 'loading' }
	| { kind: 'listed'; notes: Note[]; invalid: string[] }
	/** The slot holds something that is not a notes record: shown as such, never written over. */
	| { kind: 'malformed'; reason: string }
	/** The slot is there and this device cannot decrypt it, or it could not be read. */
	| { kind: 'unreadable'; reason: string }
	/** Neither the server's latest nor a copy on this device says what the list is: not an empty list. */
	| { kind: 'unavailable'; reason: string };

type NotesSlotRead =
	| { kind: 'absent' }
	| { kind: 'found'; value: unknown }
	| { kind: 'undecryptable'; error: unknown }
	| { kind: 'unavailable'; reason: string }
	| { kind: 'invalid'; reason: string };

/** What the store uses of EncryptionManagerPQ (a JS module). */
interface NotesSlotAccess {
	readNotesSlot(opts?: { serverOnly?: boolean }): Promise<NotesSlotRead>;
	saveNotesOps(ops: NoteOp[]): Promise<NoteWriteStatus>;
	noteDialog(noteId: string): NoteDialogContext;
}
const em = () => EncryptionManagerPQ.getInstance() as unknown as NotesSlotAccess;

const messageOf = (e: unknown): string => String((e as Error)?.message ?? e);

export const useNotesStore = defineStore('notes', () => {
	const $userPQ = userPQStore();
	const $dialogs = useDialogsStore();

	/** Whose list `state` is: an account switch never shows the previous account's notes. */
	const current = ref<{ owner: string; state: NotesListState } | null>(null);
	let session = 0;
	let unsubscribe: (() => void) | null = null;
	/** The read under way, and the session it reads for: another session's never holds up this one's. */
	let reading: { session: number; promise: Promise<void>; again: boolean } | null = null;

	/** Where each note this account is deleting here stands, for the account it was read for. */
	const deletionState = ref<{ owner: string; byId: Record<string, NoteDeletionStatus> } | null>(null);
	const deletions = computed<Record<string, NoteDeletionStatus>>(() =>
		deletionState.value && deletionState.value.owner === $userPQ.currentUserHash ? deletionState.value.byId : {});
	let driving: { session: number; promise: Promise<void>; again: boolean } | null = null;
	const followed = new Map<string, () => void>();
	const unfollowAll = () => {
		for (const stop of followed.values()) stop();
		followed.clear();
	};

	const state = computed<NotesListState>(() =>
		current.value && current.value.owner === $userPQ.currentUserHash ? current.value.state : { kind: 'loading' });
	const notes = computed<Note[]>(() => (state.value.kind === 'listed' ? state.value.notes : []));

	const stateOf = (read: NotesSlotRead): NotesListState => {
		if (read.kind === 'undecryptable') return { kind: 'unreadable', reason: messageOf(read.error) };
		if (read.kind === 'unavailable') return { kind: 'unavailable', reason: read.reason };
		if (read.kind === 'invalid') return { kind: 'unreadable', reason: read.reason };
		const slot: NotesSlotState = read.kind === 'absent' ? ABSENT_NOTES_SLOT : foundNotesSlot(read.value);
		const parsed = parseNotesSlot(slot);
		return parsed.kind === 'listed' ? { kind: 'listed', notes: parsed.notes, invalid: parsed.invalid } : parsed;
	};

	/** Reads the slot for the signed-in account. One read at a time; a change during it reads once more. */
	const load = (): Promise<void> => {
		if (reading && reading.session === session) {
			reading.again = true;
			return reading.promise;
		}
		const owner = $userPQ.currentUserHash;
		if (!owner) return Promise.resolve();
		const read = { session, promise: Promise.resolve(), again: false };
		const stillMine = () => read.session === session && $userPQ.currentUserHash === owner;
		read.promise = (async () => {
			do {
				read.again = false;
				let next: NotesListState;
				try {
					next = stateOf(await em().readNotesSlot());
				} catch (e) {
					next = { kind: 'unreadable', reason: messageOf(e) };
				}
				if (!stillMine()) return;
				current.value = { owner, state: next };
			} while (read.again);
		})().finally(() => { if (reading === read) reading = null; });
		reading = read;
		return read.promise;
	};


	onOutboxChange((changed) => { if (changed === $userPQ.currentUserHash) void driveDeletions(); });
	if (typeof window !== 'undefined') window.addEventListener('online', () => { void driveDeletions(); });

	const entryIn = (shown: NotesListState, id: string): 'listed' | 'absent' | 'unknown' => {
		if (shown.kind !== 'listed') return 'unknown';
		return shown.notes.some((n) => n.id === id) || shown.invalid.includes(id) ? 'listed' : 'absent';
	};

	/** The note's entry in the list as this device shows it: unknown unless the list is proven. */
	const listEntryOf = async (id: string): Promise<'listed' | 'absent' | 'unknown'> => {
		await load();
		return entryIn(state.value, id);
	};

	/**
	 * The note's entry as the server holds it, live and verified: the
	 * evidence a deletion plans on, never this device's own unsent copy.
	 */
	const serverListEntryOf = async (id: string): Promise<'listed' | 'absent' | 'unknown'> => {
		try {
			return entryIn(stateOf(await em().readNotesSlot({ serverOnly: true })), id);
		} catch {
			return 'unknown';
		}
	};

	/** A deleted note's dialog changes as the server takes its retractions and its key: the deletion goes on. */
	const follow = (id: string, ctx: NoteDialogContext) => {
		if (followed.has(id)) return;
		const colls = getDialogCollections(ctx.dialogHash);
		const subs = [colls.messages, colls.keys].map((c) => c.subscribeChanges(() => { void driveDeletions(); }));
		followed.set(id, () => { for (const sub of subs) sub.unsubscribe(); });
	};

	/**
	 * Takes every deletion of the signed-in account one step further. One run
	 * at a time per session; a reason to run during it runs it once more.
	 */
	const driveDeletions = (): Promise<void> => {
		if (driving && driving.session === session) {
			driving.again = true;
			return driving.promise;
		}
		const owner = $userPQ.currentUserHash;
		if (!owner) return Promise.resolve();
		let token: SessionToken;
		try {
			token = pinActiveSession(owner, 'notes deletion');
		} catch {
			return Promise.resolve();
		}
		const run = { session, promise: Promise.resolve(), again: false };
		// The run, and every write of it, belongs to the session it started in.
		const stillMine = () => run.session === session && $userPQ.currentUserHash === owner && sameSessionToken(token, currentSessionToken());
		run.promise = (async () => {
			do {
				run.again = false;
				const ids = Object.keys(await deletionsOf(owner).catch(() => ({})));
				const byId: Record<string, NoteDeletionStatus> = {};
				for (const id of ids) {
					if (!stillMine()) return;
					let status: NoteDeletionStatus;
					try {
						const ctx = em().noteDialog(id);
						follow(id, ctx);
						status = await stepNoteDeletion(token, ctx, {
							retract: (messageId) => $dialogs.deleteMessage({ noteId: id }, messageId),
							deleteKey: (keyRow) => storeNoteDialogKeyDeletion(id, keyRow, token),
							removeEntry: async () => {
								await em().saveNotesOps([{ kind: 'remove', id }]);
								if (stillMine()) await load();
							},
							listEntry: () => serverListEntryOf(id),
						});
					} catch (e) {
						status = { kind: 'waiting', reason: messageOf(e) };
					}
					if (status.kind === 'done') followed.get(id)?.();
					if (status.kind === 'done') followed.delete(id);
					else byId[id] = status;
				}
				if (!stillMine()) return;
				deletionState.value = { owner, byId };
			} while (run.again);
		})().finally(() => { if (driving === run) driving = null; });
		driving = run;
		return run.promise;
	};

	/**
	 * Deletes a note: its messages, then its dialog key, then its list entry
	 * (lib/notes/noteDeletion.ts). Recorded on this device first; it goes on
	 * by itself across reloads and reconnections until the note is gone.
	 */
	const deleteNote = async (id: string): Promise<void> => {
		const owner = $userPQ.currentUserHash;
		if (!owner) throw new Error('No user is currently logged in');
		const token = pinActiveSession(owner, 'deleteNote');
		if (await listEntryOf(id) !== 'listed') throw new Error('This note is not in the list; nothing was deleted');
		await beginNoteDeletion(token, id);
		await driveDeletions();
	};

	// The account's storage changes as this or another device writes it: the
	// list follows. Each account is followed only while it is signed in.
	watch(() => $userPQ.currentUserHash, (owner) => {
		session++;
		unsubscribe?.();
		unsubscribe = null;
		current.value = null;
		reading = null;
		deletionState.value = null;
		driving = null;
		unfollowAll();
		if (!owner) return;
		const sub = getUserStorageCollection(owner).subscribeChanges(() => {
			void load();
			void driveDeletions();
		});
		unsubscribe = () => sub.unsubscribe();
		void load();
		void driveDeletions();
	}, { immediate: true });

	/** The change, stored for the account it was asked for, then the list as it stands. */
	const save = async (op: NoteOp): Promise<NoteWriteStatus> => {
		const owner = $userPQ.currentUserHash;
		if (!owner) throw new Error('No user is currently logged in');
		const shown = state.value;
		if (shown.kind === 'malformed') throw new Error(`The notes list cannot be read (${shown.reason}); nothing was changed`);
		if (shown.kind === 'unreadable') throw new Error(`The notes list cannot be read here (${shown.reason}); nothing was changed`);
		const status = await em().saveNotesOps([op]);
		if ($userPQ.currentUserHash !== owner) throw new Error('The account changed while this change was saved');
		await load();
		return status;
	};

	/** A new note. Its id is made here once; a retry of the write never makes a second note. */
	const create = async (name: string): Promise<{ note: Note; status: NoteWriteStatus }> => {
		const request = newNoteCreation(normalizeNoteName(name));
		const status = await save({ kind: 'create', request });
		return { note: { id: request.id, name: request.entry.name, createdAt: request.entry.created_at }, status };
	};

	/** Renames a note in the list. One no longer in it when the change is written stays removed. */
	const rename = async (id: string, name: string): Promise<NoteWriteStatus> => {
		const normalized = normalizeNoteName(name);
		if (state.value.kind === 'listed' && !state.value.notes.some((n) => n.id === id)) {
			throw new Error('This note is not in the list; nothing was renamed');
		}
		if (deletions.value[id]) throw new Error('This note is being deleted; nothing was renamed');
		return save({ kind: 'rename', id, name: normalized });
	};

	return { state, notes, deletions, load, create, rename, deleteNote, driveDeletions };
});
