<template>
	<!-- A reload always opens the main account; this says so once, and offers the identity it left (task-subaccounts-client.md § UI). -->
	<div v-if="$userPQ.returnedAfterReload && active" class="identity-reload-notice" role="status" data-test="identity-returned-notice">
		<i class="_icon_reload _lead" aria-hidden="true"></i>
		<div class="_body">
			<div>
				<div class="_title">You’re back as {{ active.name }}</div>
				<div class="_text" data-test="identity-returned-text">{{ text }}</div>
			</div>
			<button v-if="canReopen" type="button" class="_switch" :disabled="busy" data-test="identity-returned-switch-back" @click="switchBack">
				<span class="_avatar"><Avatar :name="previous!.userHash" variant="bauhaus" :size="20" /></span>
				Switch to {{ previous!.name }}
			</button>
			<button v-else-if="!previous?.damaged" type="button" class="_switch" data-test="identity-returned-switch" @click="openSwitcher">Switch identity</button>
		</div>
		<button type="button" class="_dismiss" aria-label="Dismiss" data-test="identity-returned-dismiss" @click="$userPQ.dismissReturnedAfterReload()">
			<i class="_icon_times" aria-hidden="true"></i>
		</button>
	</div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import Avatar from 'vue-boring-avatars';
import { userPQStore } from '@/store/userPQ.store';
import { useIdentitySwitcher } from '@/composables/useIdentitySwitcher';

const $userPQ = userPQStore();
const { active, open, busy, loading, entryOf, switchTo } = useIdentitySwitcher();

// Only the left identity's user hash survives the reload; its name and whether
// it still opens come from the lists read since.
const previous = computed(() => entryOf($userPQ.identityBeforeReload as string | null));
const canReopen = computed(() => !!previous.value?.activate && !previous.value.damaged);

const text = computed(() => {
	const entry = previous.value;
	if (entry?.damaged) return `You were ${entry.name} before the reload. It can’t be opened now: its saved keys didn’t pass the check.`;
	if (entry && !entry.activate) return `You were ${entry.name} before the reload. It can’t be opened from this list.`;
	if (entry) return `You were ${entry.name} before the reload.`;
	if ($userPQ.identityBeforeReload && !loading.value) return 'The identity you were before the reload is not in your list now.';
	return 'The page was reloaded while you were another identity.';
});

const switchBack = async () => {
	const entry = previous.value;
	if (!entry) return;
	if (await switchTo(entry)) $userPQ.dismissReturnedAfterReload();
};

const openSwitcher = () => {
	$userPQ.dismissReturnedAfterReload();
	open.value = true;
};
</script>

<style lang="scss" scoped>
.identity-reload-notice {
	display: flex;
	align-items: flex-start;
	flex: none;
	gap: 10px;
	margin: var(--space-1) var(--space-4) var(--space-2);
	padding: var(--space-3) var(--space-3) var(--space-3) 14px;
	border-radius: var(--radius-card);
	background: var(--color-accent-tint);
	color: var(--color-accent-dark);
}

._lead { flex: none; width: 20px; height: 20px; margin-top: 2px; background-color: currentColor; }

._body {
	display: flex;
	flex: 1;
	flex-direction: column;
	gap: var(--space-2);
}

._title {
	font-size: var(--text-base);
	line-height: var(--leading-base);
	font-weight: var(--weight-semibold);
}

._text {
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
}

._switch {
	display: inline-flex;
	align-self: flex-start;
	align-items: center;
	gap: 6px;
	height: 36px;
	padding: 0 14px;
	border: 1px solid var(--color-accent);
	border-radius: var(--radius-button);
	background: var(--color-bg);
	color: var(--color-accent-dark);
	font-size: var(--text-sm);
	font-weight: var(--weight-medium);
	cursor: pointer;

	&:disabled { opacity: 0.6; cursor: default; }
}

._avatar {
	display: inline-flex;
	flex: none;
	overflow: hidden;
	border-radius: 50%;
	box-shadow: 0 0 0 2px var(--color-bg), 0 0 0 4px var(--color-accent);
}

._dismiss {
	display: inline-flex;
	flex: none;
	align-items: center;
	justify-content: center;
	width: 32px;
	height: 32px;
	border: 0;
	background: transparent;
	color: inherit;
	cursor: pointer;

	i { width: 18px; height: 18px; background-color: currentColor; }
}
</style>
