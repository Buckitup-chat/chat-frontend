<template>
	<!-- Who the app acts as, in the Contacts header; it opens the switcher. -->
	<button v-if="active" type="button" class="identity-marker" :class="{ _other: !active.master }" :aria-label="label"
		aria-haspopup="dialog" :aria-expanded="open" data-test="identity-marker" @click="open = true">
		<!-- Ring: the main account shows a plain picture; any other identity a smaller one ringed in the accent. -->
		<span class="_avatar" data-test="identity-marker-avatar">
			<img v-if="avatarSrc" :src="avatarSrc" alt="" />
			<Avatar v-else :name="active.userHash" variant="bauhaus" :size="active.master ? 32 : 28" />
		</span>
		<span class="_name" data-test="identity-marker-name">{{ active.name }}</span>
		<svg class="_chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"
			stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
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

	// Not the main account: the same white pill, a smaller picture inside an accent ring.
	&._other {
		gap: 10px;
		padding-left: 6px;
		color: var(--color-accent-dark);

		._avatar {
			width: 28px;
			height: 28px;
			box-shadow: 0 0 0 2px var(--color-bg), 0 0 0 4px var(--color-accent);
		}

		._chevron { color: var(--color-accent-dark); }
	}
}

._avatar {
	display: inline-flex;
	flex: none;
	width: 32px;
	height: 32px;
	border-radius: 50%;

	img, svg { width: 100%; height: 100%; border-radius: 50%; object-fit: cover; }
}

._name {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
	font-weight: var(--weight-medium);
}

._chevron {
	flex: none;
	color: var(--color-text-muted);
}
</style>
