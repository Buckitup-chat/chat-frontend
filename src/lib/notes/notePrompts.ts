// The dialogs the Notes screens ask through (the app's $swal): a note's name,
// checked as the SDK will store it, and the confirmation of a deletion.
import { NoteMetadataError, normalizeNoteName } from '@buckitup/pq-client/notesList';

export interface NotePromptSwal {
	fire(opts: Record<string, unknown>): Promise<{ isConfirmed?: boolean; value?: unknown }>;
}

/** A note's name, normalized (normalizeNoteName); null when the person cancels. */
export async function promptNoteName(
	swal: NotePromptSwal,
	{ title, confirm, value = '' }: { title: string; confirm: string; value?: string },
): Promise<string | null> {
	const result = await swal.fire({
		title,
		input: 'text',
		inputValue: value,
		inputPlaceholder: 'Name',
		inputAttributes: { 'aria-label': 'Note name', maxlength: '256' },
		showConfirmButton: true,
		showCancelButton: true,
		confirmButtonText: confirm,
		cancelButtonText: 'Cancel',
		inputValidator: (input: string) => {
			try {
				normalizeNoteName(input);
				return null;
			} catch (e) {
				return e instanceof NoteMetadataError ? 'Give the note a name of one line, up to 128 characters' : String(e);
			}
		},
	});
	if (!result.isConfirmed || typeof result.value !== 'string') return null;
	return normalizeNoteName(result.value);
}

/** Whether the person confirms deleting a note: every message of it, on every device. */
export async function confirmNoteDeletion(swal: NotePromptSwal, name: string): Promise<boolean> {
	const { isConfirmed } = await swal.fire({
		icon: 'warning',
		title: `Delete “${name}”?`,
		text: 'The note and every message in it are deleted on all your devices. This cannot be undone.',
		showConfirmButton: true,
		showCancelButton: true,
		confirmButtonText: 'Delete',
		cancelButtonText: 'Cancel',
	});
	return !!isConfirmed;
}
