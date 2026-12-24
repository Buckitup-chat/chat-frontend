<template>
	<!-- One contact: opens the dialog with them (a hidden one, its profile). No time or receipt is shown:
	     the app keeps no per-dialog summary to read one from without loading every dialog. -->
	<button type="button" class="contact-row" :class="{ _selected: selected, _muted: muted }"
		:aria-label="muted ? `Open ${name}’s profile, hidden` : `Open chat with ${name}`" :aria-current="selected ? 'true' : undefined"
		data-test="contact-row" @click="emit('open', contact.user_hash)">
		<PeerAvatar :user-hash="contact.user_hash" :avatar="contact.avatar" :size="48" />
		<span class="_text">
			<span class="_name">{{ name }}</span>
			<span class="_id">[{{ shortCode }}]</span>
		</span>
	</button>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import PeerAvatar from '@/components/PeerAvatar.vue';

interface ContactLike {
	user_hash: string;
	name?: string;
	avatar?: unknown;
}

const props = withDefaults(defineProps<{ contact: ContactLike; selected?: boolean; muted?: boolean }>(), { selected: false, muted: false });
const emit = defineEmits<{ open: [userHash: string] }>();

const shortCode = computed(() => props.contact.user_hash.slice(2, 7));
const name = computed(() => props.contact.name || shortCode.value);
</script>

<style lang="scss" scoped>
.contact-row {
	display: flex;
	align-items: center;
	gap: var(--space-3);
	width: 100%;
	min-height: 88px;
	padding: var(--space-2) var(--space-4);
	border: 0;
	background: transparent;
	color: var(--color-text);
	text-align: left;
	font-family: inherit;
	cursor: pointer;

	&:hover { background: rgba(28, 23, 32, 0.04); }
	&._selected { background: var(--color-accent-tint); }
	&:focus-visible { outline: 2px solid var(--color-accent); outline-offset: -2px; }
	&._muted { color: var(--color-text-muted); }
}

._text {
	display: flex;
	flex: 1;
	flex-direction: column;
	min-width: 0;
}

._name {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: var(--text-base);
	line-height: var(--leading-base);
	font-weight: var(--weight-medium);
}

._id {
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
	color: var(--color-text-muted);
}
</style>
