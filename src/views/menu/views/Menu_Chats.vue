<template>
	<Chats_List @select="(address, opts) => select(address, opts)" :selected="selected">
		<!-- Notes are chats with yourself: pinned at the top of the chats list. -->
		<template #pinned>
			<Account_Item_PQ class="_notes_entry w-100" icon="notes" :account="NOTES_ROW" role="button" tabindex="0"
				aria-label="Notes" @click="openNotes" @keydown.enter="openNotes" />
		</template>
	</Chats_List>
	<div class="text-center mt-4" v-if="isLoading">
		<div class="spinner-border text-primary" role="status" style="width: 1.5rem; height: 1.5rem;">
			<span class="visually-hidden">Loading...</span>
		</div>
	</div>
	<div class="fs-5 text-center mb-2 mt-4 text-muted" v-else-if="!hasUsers">{{ emptyText }}</div>
</template>

<script setup>
import { useMenu } from '@/composables/useMenu';

import Chats_List from '@/views/chats/Chats_List.vue';
import Account_Item_PQ from '@/components/Account_Item_PQ.vue';
import { ref, inject, watch, onMounted, computed } from 'vue';
import { userPQStore } from '@/store/userPQ.store';

const $route = inject('$route');
const $router = inject('$router');
const { isOpen: $menuOpened, close: closeMenu } = useMenu();
const $userPQ = userPQStore();

const selected = ref([]);

const select = (address, opts = {}) => {
	selected.value = [address];
	// The alert dot opens the dialog already asking for the comparison; the
	// intent rides the query so a reload or a shared link behaves the same.
	$router.push({
		name: 'chat',
		params: { address },
		...(opts.checkpoint ? { query: { checkpoint: opts.checkpoint === true ? '1' : opts.checkpoint } } : {}),
	});
	closeMenu();
};

const NOTES_ROW = { name: 'Notes', notes: 'Chats with yourself' };

const openNotes = () => {
	$router.push({ name: 'notes' });
};

const isLoading = computed(() => !$userPQ.isInitialized);

const hasUsers = computed(() => $userPQ.allNetworkUsers.length > 0);
const emptyText = computed(() => ($userPQ.userCardsFallback ? 'No cached users available offline' : 'Network users list is empty'));

onMounted(async () => {
	if ($menuOpened.value && $route.params.address) checkSelection();
});

watch(
	() => $menuOpened.value,
	async (newVal) => {
		if (newVal && $route.params.address) checkSelection();
	},
);

watch(
	() => $route.params?.address,
	async (newVal) => {
		checkSelection();
	},
);

const checkSelection = () => {
	selected.value = [$route.params.address];
};
</script>
