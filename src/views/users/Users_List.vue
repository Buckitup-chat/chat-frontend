<template>
	<div class="_server">
		<div class="_tools">
			<SyncStatus v-if="people.length" :state="syncState" />
			<label class="_search">
				<UiIcon name="search" :size="18" />
				<input v-model="search" type="search" autocomplete="off" placeholder="Name or ID" aria-label="Name or ID" data-test="server-search" />
				<button v-if="search" type="button" class="_clear" aria-label="Clear search" @click="search = ''">
					<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"
						aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
				</button>
			</label>
		</div>

		<div class="_scroll">
			<!-- Read from this device while the server cannot be: cached cards, still verified one by one. -->
			<div v-if="cached" class="_notice" role="status" data-test="server-cached">Offline · showing people saved on this device</div>

			<div class="_section">
				<span>People on this server</span>
				<span data-test="server-count">{{ people.length }}</span>
			</div>

			<ServerUserRow v-for="user in shown" :key="user.user_hash" :user="user" :selected="isSelected(user.user_hash)"
				:contact="isContact(user.user_hash)" :adding="adding === user.user_hash"
				:transferring="$transfers.transferPeers.has(user.user_hash)" :checkpoint-alert="$dialogs.alertingPeers.has(user.user_hash)"
				@open="select" @add="add" @checkpoint="openCheckpoint" />

			<div v-if="!people.length" class="_empty" data-test="server-empty">{{ emptyText }}</div>
		</div>
	</div>
</template>

<script setup>
import { ref, computed, inject, onMounted, onBeforeUnmount, watch } from 'vue';
import SyncStatus from '@/components/SyncStatus.vue';
import UiIcon from '@/components/ui/UiIcon.vue';
import ServerUserRow from '@/views/users/ServerUserRow.vue';
import { userPQStore } from '@/store/userPQ.store';
import { useDialogsStore } from '@/store/dialogs.store';
import { useTransfersStore } from '@/store/transfers.store';
import { useAccountSyncStatus } from '@/composables/useAccountSyncStatus';
import { useAddContact } from '@/composables/useAddContact';
import { isNoteIdentity, onNoteIdentitiesChange } from '@/lib/data/noteDialogs';

const $userPQ = userPQStore();
const $dialogs = useDialogsStore();
const $transfers = useTransfersStore();
const $route = inject('$route', null);
const { adding, isContact, addContact } = useAddContact();
const search = ref('');

const { selected } = defineProps({
	selected: { type: Array, default: () => [] },
});

const emit = defineEmits(['select']);

const isSelected = (address) => selected.includes(address);
const select = (address) => emit('select', address);
const openCheckpoint = (address) => emit('select', address, $dialogs.checkpointAlerts.get(address)?.messageId || '1');

// This account's own notes identities are no one to meet.
const noteIdentitiesSeen = ref(0);
const stopNoteIdentities = onNoteIdentitiesChange(() => { noteIdentitiesSeen.value++; });
onBeforeUnmount(stopNoteIdentities);

const cached = computed(() => !!$userPQ.userCardsFallback);
const syncState = useAccountSyncStatus(() => $userPQ.currentUserHash, () => $userPQ.isOnline, () => cached.value);

// Everyone with a card on this server but the active identity. Rows are keyed by user hash: two people can share a name.
const people = computed(() => {
	void noteIdentitiesSeen.value;
	const me = $userPQ.currentUserHash;
	return $userPQ.allNetworkUsers.filter((u) => u.user_hash && u.user_hash !== me && !isNoteIdentity(u.user_hash));
});

const shown = computed(() => {
	const term = search.value.trim().toLowerCase();
	if (!term) return people.value;
	return people.value.filter((u) => [u.name, u.user_hash?.slice(2)].some((value) => value && value.toLowerCase().includes(term)));
});

const emptyText = computed(() => (cached.value ? 'No people saved on this device' : 'No one else on this server yet'));

// Keep checkpoint alerts current on the list, without subscribing to each dialog.
const scanAlerts = () => {
	const peers = shown.value.map((user) => user.user_hash);
	if (peers.length) void $dialogs.scanCheckpointAlerts(peers);
};
const onVisible = () => { if (document.visibilityState === 'visible') scanAlerts(); };
let rescanTimer;
onMounted(() => {
	scanAlerts();
	document.addEventListener('visibilitychange', onVisible);
	rescanTimer = setInterval(scanAlerts, 30_000);
});
onBeforeUnmount(() => {
	document.removeEventListener('visibilitychange', onVisible);
	clearInterval(rescanTimer);
});
watch(() => shown.value.length, scanAlerts);
watch(() => $route?.params?.address, (now, before) => { if (before && !now) scanAlerts(); });

// Only a verified card is added: its name is what the contact is saved under.
const add = (user) => {
	if (!$userPQ.cardShown(user)) return;
	void addContact(user.user_hash, user.name || '');
};
</script>

<style lang="scss" scoped>
._server {
	display: flex;
	flex: 1;
	flex-direction: column;
	min-height: 0;
}

._tools {
	flex: none;
	padding: var(--space-1) var(--space-4) var(--space-2);
	background: var(--color-surface);

	@media (min-width: 768px) { background: var(--color-bg); }
}

._search {
	display: flex;
	align-items: center;
	gap: var(--space-2);
	height: 40px;
	margin: 0;
	padding: 0 14px;
	border: 1px solid var(--color-border);
	border-radius: var(--radius-pill);
	background: var(--color-bg);
	color: var(--color-text-muted);

	&:focus-within { border-color: var(--color-accent); }

	input {
		flex: 1;
		min-width: 0;
		border: 0;
		outline: 0;
		background: transparent;
		color: var(--color-text);
		font-family: inherit;
		font-size: var(--text-base);

		&::-webkit-search-cancel-button { display: none; }
	}
}

._clear {
	display: inline-flex;
	flex: none;
	align-items: center;
	justify-content: center;
	width: 24px;
	height: 24px;
	padding: 0;
	border: 0;
	border-radius: 50%;
	background: transparent;
	color: var(--color-text-muted);
	cursor: pointer;
}

._scroll {
	flex: 1;
	min-height: 0;
	overflow-y: auto;
	padding-bottom: var(--space-4);
	background: var(--color-surface);

	@media (min-width: 768px) { background: var(--color-bg); }
}

._notice {
	margin: var(--space-2) var(--space-4) 0;
	padding: var(--space-2) var(--space-3);
	border-radius: var(--radius-input);
	background: var(--color-warning-bg);
	color: var(--color-warning);
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
}

._section {
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: var(--space-3) var(--space-4) var(--space-1);
	font-size: var(--text-xs);
	line-height: var(--leading-xs);
	font-weight: var(--weight-medium);
	letter-spacing: 0.06em;
	text-transform: uppercase;
	color: var(--color-text-muted);
}

._empty {
	padding: var(--space-8) var(--space-6);
	text-align: center;
	color: var(--color-text-secondary);
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
}
</style>
