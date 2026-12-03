<template>
	<div class="_notes">
		<!-- Notes sit inside Chats: back to the chats list. -->
		<button type="button" class="_back" @click="backToChats"><i class="_icon_back"></i>Chats</button>
		<!-- #107 item 1: a server with no owner yet keeps the notes on this device. -->
		<div class="_owner_wait" v-if="sync === 'awaiting_owner' || access === 'no_owner'" role="status">
			<i class="_icon_timer"></i>Notes are kept on this device until this server has an owner.
		</div>
		<!-- A gated server: the account allows its notes there itself (notesAccess.ts). -->
		<div class="_owner_wait _access" v-else-if="accessNotice" role="status" :data-access="access">
			<i class="_icon_timer"></i><span>{{ accessNotice }}</span>
			<button v-if="access !== 'authorizing'" type="button" class="_retry" @click="retryAccess">Check again</button>
		</div>
		<div class="_tools">
			<div class="_search">
				<div class="_input_search">
					<div class="_icon_search"></div>
					<input type="text" v-model="search" autocomplete="off" placeholder="Search..." aria-label="Search notes" />
					<div class="_icon_times" v-if="search" role="button" aria-label="Clear search" @click="search = ''"></div>
				</div>
			</div>
			<button type="button" class="_new btn btn-primary rounded-pill" :disabled="!canCreate" @click="createNote">
				<i class="_icon_plus"></i>New note
			</button>
		</div>

		<div class="text-center mt-4" v-if="state.kind === 'loading'">
			<div class="spinner-border text-primary" role="status" style="width: 1.5rem; height: 1.5rem;">
				<span class="visually-hidden">Loading...</span>
			</div>
		</div>
		<div class="_state" v-else-if="state.kind !== 'listed'">{{ stateText }}</div>
		<template v-else>
			<div class="_state" v-if="!notes.length && !recovered.length">
				{{ search ? 'No notes match your search' : 'No notes yet. Each note is a separate chat with yourself; it syncs to your other devices.' }}
			</div>
			<div class="_rows">
				<UiRow v-for="note in notes" :key="note.id" class="_note" :data-note-id="note.id" icon="notes" button
					:title="note.name" :sub="subOf(note.id, shortDayTime(note.createdAt))"
					:tone="toneOf(note.id)" :selected="selectedNote === note.id" @select="open({ name: 'note', params: { noteId: note.id } })" />
			</div>
			<template v-if="!term && recoveredState.kind === 'unavailable'">
				<h2 class="_heading">Unnamed notes</h2>
				<div class="_state _unnamed_unavailable">Notes that are not in your list cannot be checked right now.</div>
			</template>
			<template v-else-if="recovered.length">
				<h2 class="_heading">Unnamed notes</h2>
				<div class="_rows">
					<UiRow v-for="note in recovered" :key="note.peerHash" class="_unnamed" :data-peer-hash="note.peerHash" icon="notes" button
						title="Unnamed note" :sub="subOf(`peer:${note.peerHash}`, 'Found on the server, not in your list')"
						:tone="toneOf(`peer:${note.peerHash}`)" :selected="selectedPeer === note.peerHash"
						@select="open({ name: 'note_unnamed', params: { peerHash: note.peerHash } })" />
				</div>
			</template>
		</template>
	</div>
</template>

<script setup lang="ts">
// The account's notes (notes.store.ts): a list like the chats list, each note
// a chat with yourself. Searched by name; a new note opens at once. Notes the
// list does not name but the server still holds are listed apart, unnamed.
import { computed, inject, ref } from 'vue';
import { useRoute, useRouter, type RouteLocationRaw } from 'vue-router';
import UiRow from '@/components/ui/UiRow.vue';
import { useMenu } from '@/composables/useMenu';
import { useNotesStore } from '@/store/notes.store';
import { shortDayTime } from '@/lib/shortDate';
import { promptNoteName, type NotePromptSwal } from '@/lib/notes/notePrompts';
import { useAccountSyncStatus } from '@/composables/useAccountSyncStatus';
import { useNotesAccess } from '@/composables/useNotesAccess';
import type { NotesAccessState } from '@/lib/notes/notesAccess';
import { userPQStore } from '@/store/userPQ.store';

const $swal = inject<NotePromptSwal>('$swal')!;
const $route = useRoute();
const $router = useRouter();
const $notes = useNotesStore();
const { close: closeMenu } = useMenu();

const $userPQ = userPQStore();
const sync = useAccountSyncStatus(() => $userPQ.currentUserHash, () => $userPQ.isOnline, () => $userPQ.userCardsFallback);
const { state: access, retry: retryAccess } = useNotesAccess(() => $userPQ.currentUserHash);
// What each access state means for the notes; nothing while they go through.
const ACCESS_NOTICES: Partial<Record<NotesAccessState, string>> = {
	authorizing: 'Setting up your notes on this server. They are kept on this device meanwhile.',
	account_waits: 'Notes are kept on this device until the server\'s owner approves your account.',
	device_unavailable: 'This server cannot be checked right now. Notes are kept on this device.',
	too_deep: 'This server does not take notes from your account: it is too many invitations away from the server\'s owner. Notes are kept on this device.',
};
const accessNotice = computed(() => ACCESS_NOTICES[access.value] ?? '');

const search = ref('');
const state = computed(() => $notes.state);
const recoveredState = computed(() => $notes.recoveredState);
const term = computed(() => search.value.trim().toLowerCase());

const notes = computed(() => $notes.notes.filter((n) => !term.value || n.name.toLowerCase().includes(term.value)));
// An unnamed note has no name to match: it shows while nothing is searched.
const recovered = computed(() => (term.value ? [] : $notes.recovered));

const selectedNote = computed(() => ($route.name === 'note' ? String($route.params.noteId) : ''));
const selectedPeer = computed(() => ($route.name === 'note_unnamed' ? String($route.params.peerHash) : ''));

const canCreate = computed(() => state.value.kind === 'listed' || state.value.kind === 'unavailable');

const stateText = computed(() => {
	const shown = state.value;
	if (shown.kind === 'malformed') return 'Your notes list cannot be read. Nothing is changed until it can.';
	if (shown.kind === 'unreadable') return 'Your notes list cannot be read on this device.';
	if (shown.kind === 'unavailable') return 'Your notes are not available right now. They appear once this device can reach the server.';
	return '';
});

// A note being deleted says so, and how far along it is.
const subOf = (key: string, fallback: string) => {
	const deletion = $notes.deletions[key];
	if (!deletion) return fallback;
	if (deletion.kind === 'failed') return `Not deleted: ${deletion.reason}`;
	return 'Deleting…';
};
const toneOf = (key: string) => {
	const deletion = $notes.deletions[key];
	if (!deletion) return '';
	return deletion.kind === 'failed' ? 'danger' : 'warning';
};

const backToChats = () => {
	void $router.push({ name: 'chats' });
};

const open = (to: RouteLocationRaw) => {
	void $router.push(to);
	closeMenu();
};

const createNote = async () => {
	const name = await promptNoteName($swal, { title: 'New note', confirm: 'Create' });
	if (name === null) return;
	try {
		const { note } = await $notes.create(name);
		open({ name: 'note', params: { noteId: note.id } });
	} catch (e) {
		void $swal.fire({ icon: 'error', title: 'Note not created', text: String((e as Error)?.message ?? e) });
	}
};
</script>

<style lang="scss" scoped>
._notes {
	display: flex;
	flex-direction: column;
	gap: var(--space-2);
}

._back {
	align-self: flex-start;
	display: inline-flex;
	align-items: center;
	gap: var(--space-1);
	padding: var(--space-1) var(--space-2) var(--space-1) 0;
	border: 0;
	background: transparent;
	color: var(--color-accent);
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
	cursor: pointer;

	i { width: 16px; height: 16px; background-color: currentColor; }
	&:focus-visible { outline: 2px solid var(--color-accent); }
}

._owner_wait {
	display: flex;
	align-items: center;
	gap: var(--space-2);
	padding: var(--space-2) var(--space-3);
	border-radius: var(--radius-card);
	background: var(--color-warning-bg);
	color: var(--color-warning);
	font-size: var(--text-sm);
	line-height: var(--leading-sm);

	i { flex-shrink: 0; width: 16px; height: 16px; background-color: currentColor; }
}

._access {
	flex-wrap: wrap;

	span { flex: 1 1 12rem; }
}

._retry {
	padding: 0;
	border: 0;
	background: transparent;
	color: inherit;
	font-size: inherit;
	text-decoration: underline;
	cursor: pointer;

	&:focus-visible { outline: 2px solid currentColor; }
}

._tools {
	display: flex;
	align-items: center;
	gap: var(--space-2);
}

._search {
	flex: 1;
	min-width: 0;
}

._new {
	display: inline-flex;
	align-items: center;
	gap: var(--space-1);
	flex-shrink: 0;
	white-space: nowrap;

	i { width: 16px; height: 16px; background-color: currentColor; }
}

._state {
	padding: var(--space-4) var(--space-1);
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
	color: var(--color-text-secondary);
	text-align: center;
}

._heading {
	margin: var(--space-4) 0 var(--space-1);
	padding: 0 var(--space-1);
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
	font-weight: var(--weight-semibold);
	color: var(--color-text-secondary);
}
</style>
