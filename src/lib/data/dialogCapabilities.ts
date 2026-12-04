// What a dialog offers, by its kind. A note is an ordinary dialog written by
// the notes identity (chat: pq_notes_to_self.proposed.md § A note is a
// dialog): the chat engine and window are the same, and a note leaves out only
// what the spec forbids, what the SDK or the backend does not support yet, and
// what needs a contact on the other side.

export interface DialogCapabilities {
	/** New messages, edits, replies; false for a recovered note (read and deleted only). */
	write: boolean;
	/** Quoting a message of the dialog in a reply. */
	replies: boolean;
	/** Backend: `chat` validation.ex refuses a reaction to the reactor's own message — every message of a note is. */
	reactions: boolean;
	/** Spec: a note's peer never reads, and no receipt is ever written in a note. */
	receipts: boolean;
	/** SDK 1.4.0: `checkNoteWrite` refuses `files` for a note (task-notes-client.md, PR 6). */
	attachments: boolean;
	/**
	 * Checkpoints. Not prohibited for a note, but the checkpoint engine
	 * (dialogs.store createDialogCheckpoint, checkpointComparison.ts) addresses
	 * a dialog by a contact's peer hash, which a note has not.
	 */
	checkpoints: boolean;
	/** Guardians, photo galleries and transfers are a contact's: a note's peer is no one. */
	contact: boolean;
}

export const CONTACT_DIALOG: Readonly<DialogCapabilities> = Object.freeze({
	write: true, replies: true, reactions: true, receipts: true, attachments: true, checkpoints: true, contact: true,
});

/** A note of the account; `recovered`: found on the server with no list entry. */
export const noteDialog = (recovered: boolean): Readonly<DialogCapabilities> => Object.freeze({
	write: !recovered, replies: !recovered, reactions: false, receipts: false, attachments: false, checkpoints: false, contact: false,
});

/** The content parts a note's message may carry: text, and quotes of its own messages (replies). */
const NOTE_PART_KINDS = new Set(['text', 'quote']);

export const noteTakesParts = (parts: ReadonlyArray<{ kind?: unknown }>): boolean =>
	parts.every((p) => NOTE_PART_KINDS.has(String(p?.kind)));
