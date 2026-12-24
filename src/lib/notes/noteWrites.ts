import { checkNoteWrite, type NoteDialogContext, type NoteWriteCheck } from '@buckitup/pq-client/noteDialog';

export const NOTE_REACTION_RELATION = 'dialog_message_reactions';

export type NoteRowCheck = NoteWriteCheck | { ok: false; reason: 'reaction' };

export function checkNoteRow(ctx: NoteDialogContext, relation: string, row: Record<string, unknown>): NoteRowCheck {
	const check = checkNoteWrite(ctx, relation, row);
	if (check.ok && relation === NOTE_REACTION_RELATION) return { ok: false, reason: 'reaction' };
	return check;
}
