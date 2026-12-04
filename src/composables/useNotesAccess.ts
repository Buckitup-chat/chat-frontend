import { ref, watch, onScopeDispose, type Ref } from 'vue';
import { notesAccessState, onNotesAccessChange, retryNotesAccess, type NotesAccessState } from '@/lib/notes/notesAccess';

/** The notes access state of `account` (notesAccess.ts), kept current, and a way to ask again now. */
export function useNotesAccess(account: () => string | null | undefined): { state: Ref<NotesAccessState>; retry: () => void } {
	const state = ref<NotesAccessState>(notesAccessState(account()));
	const refresh = () => { state.value = notesAccessState(account()); };
	onScopeDispose(onNotesAccessChange(refresh));
	watch(account, refresh);
	return { state, retry: retryNotesAccess };
}
