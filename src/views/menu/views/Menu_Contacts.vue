<template>
	<Contacts_List @select="openChat" @profile="openProfile" :selected="selected" />
</template>

<script setup>
import { useMenu } from '@/composables/useMenu';

import Contacts_List from '@/views/contacts/Contacts_List.vue';
import { inject, computed } from 'vue';

const $route = inject('$route');
const $router = inject('$router');
const { close: closeMenu } = useMenu();

// The row of the dialog or profile open beside the list.
const selected = computed(() => {
	const address = $route.params?.address;
	return address && ($route.name === 'chat' || $route.name === 'contact') ? [address] : [];
});

// A contact's row opens the dialog with them; their profile is one tap away in its header.
const openChat = (address) => {
	$router.push({ name: 'chat', params: { address } });
	closeMenu();
};

const openProfile = (address) => {
	$router.push({ name: 'contact', params: { address } });
	closeMenu();
};
</script>
