// Changes to the account's notes list (the `notes` User Storage slot, SDK
// notesList) as they are kept until written: the change itself, never a patch
// planned earlier. Each write plans them again, in order, against the latest
// verified slot (storageIntent.ts), so a change another device made in between
// is kept, and a rename never brings back a note removed meanwhile.
import {
	ABSENT_NOTES_SLOT, applyNotesPatch, foundNotesSlot, planCreateNote, planRemoveNote, planRenameNote,
	type NoteCreation, type NotesSlot, type NotesSlotState,
} from '@buckitup/pq-client/notesList';

export type NoteOp =
	/** The request keeps its note id across retries: a retry never makes a second note. */
	| { kind: 'create'; request: NoteCreation }
	| { kind: 'rename'; id: string; name: string }
	/** The list entry, removed last when a note is deleted (noteDeletion.ts); removing one that is not there changes nothing. */
	| { kind: 'remove'; id: string };

export type NotesOpsPlan =
	/** The slot value to write. `dropped`: renames of notes no longer in the list. */
	| { kind: 'write'; value: NotesSlot; dropped: NoteOp[] }
	/** The slot already says all of it: nothing to write. */
	| { kind: 'unchanged'; dropped: NoteOp[] }
	/** Nothing is written over a slot that is not a notes record. */
	| { kind: 'malformed'; reason: string };

export function isNoteOp(v: unknown): v is NoteOp {
	const op = v as { kind?: unknown; request?: { id?: unknown }; id?: unknown; name?: unknown } | null;
	if (op?.kind === 'create') return typeof op.request?.id === 'string';
	if (op?.kind === 'remove') return typeof op.id === 'string';
	return op?.kind === 'rename' && typeof op.id === 'string' && typeof op.name === 'string';
}

/** `ops` in order over `state`, each planned by the SDK against the result of the ones before. */
export function planNotesOps(state: NotesSlotState, ops: readonly NoteOp[]): NotesOpsPlan {
	let current = state;
	let changed = false;
	const dropped: NoteOp[] = [];
	for (const op of ops) {
		const change = op.kind === 'create' ? planCreateNote(current, op.request)
			: op.kind === 'rename' ? planRenameNote(current, op.id, op.name)
				: planRemoveNote(current, op.id);
		switch (change.kind) {
			case 'patch':
				current = foundNotesSlot(applyNotesPatch(current, change.patch));
				changed = true;
				break;
			case 'unchanged':
				break;
			case 'unknown_note':
				dropped.push(op);
				break;
			case 'malformed':
				return { kind: 'malformed', reason: change.reason };
		}
	}
	if (changed && current.kind === 'found') return { kind: 'write', value: current.value as NotesSlot, dropped };
	return { kind: 'unchanged', dropped };
}

/**
 * The slot state a stored value gives: no value is a confirmed absence (no
 * row, a tombstone, an empty value), anything decrypted is `found` whatever
 * it holds. A value that does not decrypt throws.
 */
export async function notesSlotStateOfValue(
	valueB64: string | null | undefined,
	decrypt: (valueB64: string) => Promise<unknown>,
): Promise<NotesSlotState> {
	return valueB64 ? foundNotesSlot(await decrypt(valueB64)) : ABSENT_NOTES_SLOT;
}
