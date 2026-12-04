// The rows the client writes into a note (src/lib/notes/noteWrites.ts): the
// SDK's rules, with reactions refused because the server refuses them.
import { describe, it, expect } from 'vitest';
import { generateIdentityKeys } from '@buckitup/pq-client/identity';
import { accountNotes } from '@buckitup/pq-client/notes';
import { checkNoteWrite, noteDialogContext, recoveredNoteDialogContext } from '@buckitup/pq-client/noteDialog';
import { checkNoteRow, NOTE_REACTION_RELATION } from '@/lib/notes/noteWrites';

const NOTE_ID = '00112233445566778899aabbccddeeff';
const notes = accountNotes(generateIdentityKeys());
const named = noteDialogContext(notes, NOTE_ID);
const recovered = recoveredNoteDialogContext(notes, named.peerHash);

const reaction = (over: Record<string, unknown> = {}) => ({
	dialog_hash: named.dialogHash,
	reactor_hash: named.authorHash,
	message_id: 'm1',
	deleted_flag: false,
	...over,
});
const message = { dialog_hash: named.dialogHash, sender_hash: named.authorHash, message_id: 'm1', deleted_flag: false };

describe('a row written into a note', () => {
	it('is never a reaction: one by the notes identity that the SDK allows is refused, a withdrawal included', () => {
		// the SDK's rule alone allows it; the server does not
		expect(checkNoteWrite(named, NOTE_REACTION_RELATION, reaction())).toEqual({ ok: true, signer: named.authorHash });
		expect(checkNoteRow(named, NOTE_REACTION_RELATION, reaction())).toEqual({ ok: false, reason: 'reaction' });
		expect(checkNoteRow(named, NOTE_REACTION_RELATION, reaction({ deleted_flag: true }))).toEqual({ ok: false, reason: 'reaction' });
		expect(checkNoteRow(recovered, NOTE_REACTION_RELATION, reaction({ deleted_flag: true }))).toEqual({ ok: false, reason: 'reaction' });
	});

	it('keeps the SDK\'s reason for a reaction of another dialog or author', () => {
		expect(checkNoteRow(named, NOTE_REACTION_RELATION, reaction({ dialog_hash: 'di_other' }))).toEqual({ ok: false, reason: 'wrong_dialog' });
		expect(checkNoteRow(named, NOTE_REACTION_RELATION, reaction({ reactor_hash: named.peerHash }))).toEqual({ ok: false, reason: 'wrong_author' });
	});

	it('is otherwise what the SDK allows, signed by whom it says', () => {
		expect(checkNoteRow(named, 'dialog_messages', message)).toEqual({ ok: true, signer: named.authorHash });
		expect(checkNoteRow(recovered, 'dialog_messages', message)).toEqual({ ok: false, reason: 'recovered_note' });
		expect(checkNoteRow(named, 'dialog_message_receipts', {})).toEqual({ ok: false, reason: 'receipt' });
	});
});
