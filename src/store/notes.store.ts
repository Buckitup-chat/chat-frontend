// The account's notes list (pq_notes_to_self.proposed.md; SDK notesList): the
// `notes` User Storage slot, read for the signed-in account and read again
// whenever the account's storage changes — another device's rename included.
// Creating and renaming store the change itself, durably; each write plans it
// again against the latest verified slot (lib/notes/notesOps.ts), so it
// survives a reload, waits out a connection, and never brings back a note
// removed meanwhile. Nothing is written over a slot that is not a notes
// record, or that this device cannot decrypt.
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import {
	ABSENT_NOTES_SLOT, foundNotesSlot, newNoteCreation, normalizeNoteName, parseNotesSlot,
	type Note, type NotesSlotState,
} from '@buckitup/pq-client/notesList';
import { EncryptionManagerPQ } from '@/libs/EncryptionManagerPQ';
import { getUserStorageCollection } from '@/lib/data/collections';
import { userPQStore } from '@/store/userPQ.store';
import type { NoteOp } from '@/lib/notes/notesOps';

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
	readNotesSlot(): Promise<NotesSlotRead>;
	saveNotesOps(ops: NoteOp[]): Promise<NoteWriteStatus>;
}
const em = () => EncryptionManagerPQ.getInstance() as unknown as NotesSlotAccess;

const messageOf = (e: unknown): string => String((e as Error)?.message ?? e);

export const useNotesStore = defineStore('notes', () => {
	const $userPQ = userPQStore();

	/** Whose list `state` is: an account switch never shows the previous account's notes. */
	const current = ref<{ owner: string; state: NotesListState } | null>(null);
	let session = 0;
	let unsubscribe: (() => void) | null = null;
	/** The read under way, and the session it reads for: another session's never holds up this one's. */
	let reading: { session: number; promise: Promise<void>; again: boolean } | null = null;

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

	// The account's storage changes as this or another device writes it: the
	// list follows. Each account is followed only while it is signed in.
	watch(() => $userPQ.currentUserHash, (owner) => {
		session++;
		unsubscribe?.();
		unsubscribe = null;
		current.value = null;
		reading = null;
		if (!owner) return;
		const sub = getUserStorageCollection(owner).subscribeChanges(() => { void load(); });
		unsubscribe = () => sub.unsubscribe();
		void load();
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
		return save({ kind: 'rename', id, name: normalized });
	};

	return { state, notes, load, create, rename };
});
