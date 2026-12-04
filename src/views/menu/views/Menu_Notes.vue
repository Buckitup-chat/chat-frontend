<template>
	<!-- Laid out as the chats and contacts lists: status, search, rows, then the create button. -->
	<div class="_notes_list">
		<div class="d-flex align-items-center justify-content-between mb-1 w-100">
			<!-- Notes sit inside Chats: back to the chats list. -->
			<button type="button" class="_back btn btn-link btn-sm p-0 text-decoration-none d-inline-flex align-items-center" @click="backToChats">
				<i class="_icon_back icon-inline me-1"></i>Chats
			</button>
			<SyncStatus :state="sync" />
		</div>
		<!-- #107 item 1: a server with no owner yet keeps the notes on this device. -->
		<div class="_owner_wait small text-muted text-wrap px-2 mb-1" v-if="sync === 'awaiting_owner' || access === 'no_owner'" role="status">
			Notes are kept on this device until this server has an owner.
		</div>
		<!-- A gated server: the account allows its notes there itself (notesAccess.ts). -->
		<div class="_access small text-muted text-wrap px-2 mb-1" v-else-if="accessNotice" role="status" :data-access="access">
			{{ accessNotice }}
			<button v-if="access !== 'authorizing'" type="button" class="_retry btn btn-link btn-sm p-0 align-baseline" @click="retryAccess">Check again</button>
		</div>

		<div class="_search mb-1">
			<div class="_input_search">
				<div class="_icon_search"></div>
				<input type="text" v-model="search" autocomplete="off" placeholder="Search..." aria-label="Search notes" />
				<div class="_icon_times" v-if="search" role="button" aria-label="Clear search" @click="search = ''"></div>
			</div>
		</div>

		<div class="_list">
			<div class="text-center mt-4" v-if="state.kind === 'loading'">
				<div class="spinner-border text-primary" role="status" style="width: 1.5rem; height: 1.5rem;">
					<span class="visually-hidden">Loading...</span>
				</div>
			</div>
			<div class="_state fs-6 text-center text-wrap mb-2 mt-4 px-3 text-muted" v-else-if="state.kind !== 'listed'">{{ stateText }}</div>
			<template v-else>
				<div class="_state fs-6 text-center text-wrap mb-2 mt-4 px-3 text-muted" v-if="!notes.length && !recovered.length">
					{{ search ? 'No notes match your search' : 'No notes yet. Each note is a separate chat with yourself; it syncs to your other devices.' }}
				</div>
				<div v-for="note in notes" :key="note.id" class="_row _note" :class="{ _selected: selectedNote === note.id }"
					:data-note-id="note.id" role="button" tabindex="0"
					@click="open({ name: 'note', params: { noteId: note.id } })" @keydown.enter="open({ name: 'note', params: { noteId: note.id } })">
					<Account_Item_PQ class="w-100" icon="notes" :account="{ name: note.name, notes: subOf(note.id, shortDayTime(note.createdAt)) }" />
				</div>
				<template v-if="!term && recoveredState.kind === 'unavailable'">
					<h2 class="_heading small fw-semibold text-muted px-2 mt-3 mb-1">Unnamed notes</h2>
					<div class="_state _unnamed_unavailable small text-muted text-wrap px-2">Notes that are not in your list cannot be checked right now.</div>
				</template>
				<template v-else-if="recovered.length">
					<h2 class="_heading small fw-semibold text-muted px-2 mt-3 mb-1">Unnamed notes</h2>
					<div v-for="note in recovered" :key="note.peerHash" class="_row _unnamed" :class="{ _selected: selectedPeer === note.peerHash }"
						:data-peer-hash="note.peerHash" role="button" tabindex="0"
						@click="open({ name: 'note_unnamed', params: { peerHash: note.peerHash } })"
						@keydown.enter="open({ name: 'note_unnamed', params: { peerHash: note.peerHash } })">
						<Account_Item_PQ class="w-100" icon="notes"
							:account="{ name: 'Unnamed note', notes: subOf(`peer:${note.peerHash}`, 'Found on the server, not in your list') }" />
					</div>
				</template>
			</template>
			<div class="px-2 mt-2">
				<button type="button" class="_new btn btn-dark rounded-pill d-flex align-items-center justify-content-center p-2 w-100"
					:disabled="!canCreate" @click="createNote">
					<i class="_icon_plus bg-white"></i>
					<span class="ms-2">New note</span>
				</button>
			</div>
		</div>
	</div>
</template>

<script setup lang="ts">
// The account's notes (notes.store.ts): a list like the chats list, each note
// a chat with yourself. Searched by name; a new note opens at once. Notes the
// list does not name but the server still holds are listed apart, unnamed.
import { computed, inject, ref } from 'vue';
import { useRoute, useRouter, type RouteLocationRaw } from 'vue-router';
import Account_Item_PQ from '@/components/Account_Item_PQ.vue';
import SyncStatus from '@/components/SyncStatus.vue';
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
@import '@/scss/variables.scss';

/* The chats and contacts lists' own layout (UserList.vue, Contacts_List.vue). */
._notes_list {
	display: flex;
	flex-direction: column;
	overflow: hidden;
	flex-grow: 1;
	height: calc(100dvh - 3rem);

	._list {
		flex-grow: 1;
		overflow-y: auto;
	}

	._row {
		display: flex;
		align-items: center;
		padding: 0.5rem;
		width: 100%;
		cursor: pointer;
		border-radius: $blockRadiusSm;

		&:hover {
			background-color: lighten($black, 90%);
		}

		&._selected {
			background-color: lighten($black, 85%);
		}
	}
}
</style>
