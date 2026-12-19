<template>
	<Users_List @select="select" :selected="selected" />
</template>

<script setup>
import { useMenu } from '@/composables/useMenu';

import Users_List from '@/views/users/Users_List.vue';
import { inject, computed } from 'vue';

const $route = inject('$route');
const $router = inject('$router');
const { close: closeMenu } = useMenu();

// The row of the profile (or dialog) open beside the list, by user hash.
const selected = computed(() => {
	const address = $route.params?.address;
	return address && ($route.name === 'contact' || $route.name === 'chat') ? [address] : [];
});

// Opening a person or their checkpoint keeps Server as the dialog's parent list.
const select = (address, checkpoint) => {
	$router.push({
		name: 'chat',
		params: { address },
		...(checkpoint ? { query: { checkpoint } } : {}),
	});
	closeMenu();
};
</script>
