// Whose read session a file's reads carry (manifest, chunk rows, chunk bytes).
//
// A file is read as its uploader's dialog is: a contact's with the account's
// read session, a note's — uploaded by the notes identity — with the notes
// identity's (readSession.ts), and never with the account's. The account's
// session on a note's file would tell the server the two belong together
// (pq_notes_to_self.proposed.md § Writing as the notes identity).
import { isNoteIdentity } from './noteDialogs';
import { bearerFor, handleShapeAuth401, notesBearerFor, openNotesSession } from './readSession';

export interface FileReadAuth {
	/** The Authorization header for a shape or endpoint; '' for none. */
	bearer(shapeOrTable: string): string;
	/** Opens the session for `shape` again after the server asked for one; whether a token is there now. */
	reopen(shape: string, table?: string): Promise<boolean>;
}

const ACCOUNT: FileReadAuth = {
	bearer: bearerFor,
	reopen: (shape, table) => handleShapeAuth401({ error: 'read_session_required', shape }, table),
};

/** The reads of a file uploaded by `uploaderHash`, the author of the message carrying it. */
export const fileReadAuth = (uploaderHash: string): FileReadAuth => {
	if (!isNoteIdentity(uploaderHash)) return ACCOUNT;
	const owns = (identity: string) => identity === uploaderHash;
	return {
		bearer: (shapeOrTable) => notesBearerFor(shapeOrTable, owns),
		reopen: async (shape, table) => (await openNotesSession(shape, table, owns)) === 'opened',
	};
};
