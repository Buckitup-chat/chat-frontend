<template>
	<div>
		<UserList @select="(address, opts) => emit('select', address, opts)" :selected="selected" :pinned-selected="pinnedSelected">
			<template v-if="$slots.pinned" #pinned><slot name="pinned"></slot></template>
		</UserList>
	</div>
</template>

<style lang="scss" scoped></style>

<script setup>
import UserList from '../../components/UserList.vue';

const { selected, pinnedSelected } = defineProps({
	selected: { type: Array, default: () => [] },
	pinnedSelected: { type: Boolean, default: false },
});

const emit = defineEmits(['select']);
</script>
