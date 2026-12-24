// Who "me" is in a dialog. In a contact dialog it is the account; in a note
// it is the account's notes identity, writing to the note's peer, which never
// writes (pq_notes_to_self.proposed.md). The dialog store reads a dialog's
// hash, its own sender_msg_key and the ownership of its rows from here, so the
// two kinds share one engine.
//
// An identity belongs to the session it was made in (sessionGuard.ts): it pins
// the session token, and its key is refused, SessionFencedError, once that
// session has ended, even when the same account signs in again.
import { dialogHash as computeDialogHash } from '@buckitup/pq-client/dialogs';
import type { NoteDialogContext } from '@buckitup/pq-client/noteDialog';
import { ownSenderMsgKey } from './messageIntent';
import { assertSessionUnchanged, pinActiveSession } from './sessionGuard';

export interface DialogIdentity {
	readonly kind: 'contact' | 'note';
	/** The account whose session, stores and outbox the dialog belongs to. */
	readonly ownerHash: string;
	/** The author of this side's rows: the account, or the notes identity in a note. */
	readonly selfHash: string;
	readonly peerHash: string;
	readonly dialogHash: string;
	/** The note's id; null for a contact dialog and for a recovered note dialog. */
	readonly noteId: string | null;
	/** Whether the peer writes here, its key rows wrapped to `selfHash`: never in a note. */
	readonly peerWrites: boolean;
	/** This side's sender_msg_key, a fresh copy; SessionFencedError once the identity's session has ended. */
	ownSenderMsgKey(): Promise<Uint8Array>;
}

/** `derive`, run only within the session pinned for `ownerHash` now, and given out only if that session is still current. */
const fencedKey = (ownerHash: string, step: string, derive: () => Promise<Uint8Array>) => {
	const session = pinActiveSession(ownerHash, step);
	return async () => {
		assertSessionUnchanged(session, step);
		const key = await derive();
		try {
			assertSessionUnchanged(session, step);
		} catch (e) {
			key.fill(0);
			throw e;
		}
		return key;
	};
};

/** The account's dialog with a contact; its key derives from the account's vault keys. */
export function contactDialogIdentity(ownerHash: string, peerHash: string): DialogIdentity {
	return Object.freeze({
		kind: 'contact',
		ownerHash,
		selfHash: ownerHash,
		peerHash,
		dialogHash: computeDialogHash(ownerHash, peerHash),
		noteId: null,
		peerWrites: true,
		ownSenderMsgKey: fencedKey(ownerHash, 'contactDialogIdentity', () => ownSenderMsgKey(peerHash)),
	});
}

/**
 * A note's dialog for the account `ownerHash`, from its session's context
 * (EncryptionManagerPQ.noteDialog, fenced the same way).
 */
export function noteDialogIdentity(ownerHash: string, ctx: NoteDialogContext): DialogIdentity {
	return Object.freeze({
		kind: 'note',
		ownerHash,
		selfHash: ctx.authorHash,
		peerHash: ctx.peerHash,
		dialogHash: ctx.dialogHash,
		noteId: ctx.noteId,
		peerWrites: false,
		ownSenderMsgKey: fencedKey(ownerHash, 'noteDialogIdentity', async () => ctx.senderMsgKey()),
	});
}
