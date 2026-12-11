<template>
	<!-- Who the app acts as, in the Contacts header; it opens the switcher. -->
	<button v-if="active" type="button" class="identity-marker" :class="{ _other: !active.master }" :aria-label="label"
		aria-haspopup="dialog" :aria-expanded="open" data-test="identity-marker" @click="open = true">
		<span class="_avatar">
			<img v-if="avatarSrc" :src="avatarSrc" alt="" />
			<Avatar v-else :name="active.userHash" variant="bauhaus" :size="active.master ? 32 : 34" />
		</span>
		<span class="_text">
			<span class="_name" data-test="identity-marker-name">{{ active.name }}</span>
			<span v-if="!active.master" class="_kind" data-test="identity-marker-kind">{{ active.kind }}</span>
		</span>
		<i class="_icon_arrow_down _chevron" aria-hidden="true"></i>
	</button>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import Avatar from 'vue-boring-avatars';
import { userPQStore } from '@/store/userPQ.store';
import { useIdentitySwitcher } from '@/composables/useIdentitySwitcher';

const $userPQ = userPQStore();
const { active, open } = useIdentitySwitcher();

const avatarSrc = computed(() => {
	const avatar = ($userPQ.currentUser as { avatar?: unknown } | null)?.avatar;
	return typeof avatar === 'string' ? avatar : '';
});

const label = computed(() => {
	const entry = active.value;
	if (!entry) return '';
	return entry.master
		? `Active identity: ${entry.name}. Switch identity`
		: `Active identity: ${entry.name}, not your main account. Switch identity`;
});
</script>

<style lang="scss" scoped>
.identity-marker {
	display: inline-flex;
	flex: none;
	align-items: center;
	gap: var(--space-2);
	max-width: 60%;
	height: 40px;
	padding: 0 10px 0 4px;
	border: 1px solid var(--color-border);
	border-radius: var(--radius-pill);
	background: var(--color-bg);
	color: var(--color-text);
	cursor: pointer;

	&:hover { border-color: var(--color-border-strong); }
	&:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }

	// Not the main account: tinted, with what the identity is under its name.
	&._other {
		height: 44px;
		border-color: transparent;
		background: var(--color-accent-tint);
		color: var(--color-accent-dark);

		._name { font-weight: var(--weight-semibold); line-height: 18px; }
	}
}

._avatar {
	display: inline-flex;
	flex: none;
	overflow: hidden;
	border-radius: 50%;

	img { width: 32px; height: 32px; object-fit: cover; }
}

._text {
	display: flex;
	flex-direction: column;
	align-items: flex-start;
	min-width: 0;
}

._name {
	max-width: 100%;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
	font-weight: var(--weight-medium);
}

._kind {
	font-size: var(--text-xs);
	line-height: 14px;
}

._chevron {
	flex: none;
	width: 16px;
	min-width: 16px;
	height: 16px;
	background-color: currentColor;
}
</style>
