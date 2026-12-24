<template>
	<!-- A person's picture: their photo once known, their generated avatar until then. -->
	<span ref="root" class="peer-avatar" :style="{ width: `${size}px`, height: `${size}px` }">
		<img v-if="src" loading="lazy" :src="src" alt="" @error="onError" />
		<Avatar v-else-if="userHash" :name="userHash" variant="bauhaus" :size="size" />
	</span>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import Avatar from 'vue-boring-avatars';
import { useAvatarsStore } from '@/store/avatars.store';
import { userPQStore } from '@/store/userPQ.store';

const props = withDefaults(defineProps<{
	userHash: string;
	size?: number;
	/** What the caller already holds of their picture: a data URL, or the cached photo element (Account_Item_PQ). */
	avatar?: unknown;
}>(), { size: 40, avatar: undefined });

/** Fired once, the first time the picture is on screen: a list checks its row's card then (lazy verification). */
const emit = defineEmits<{ visible: [] }>();

const $avatars = useAvatarsStore() as unknown as {
	peerAvatarSrc: (hash: string, opts: { fetch: boolean; fallback?: unknown }) => string | null | undefined;
};
const $userPQ = userPQStore() as unknown as { contactsMap?: Record<string, { avatar?: unknown }> };

const root = ref<HTMLElement | null>(null);
const onScreen = ref(typeof IntersectionObserver === 'undefined');
const failed = ref(false);
let observer: IntersectionObserver | null = null;

onMounted(() => {
	if (onScreen.value) {
		emit('visible');
		return;
	}
	if (!root.value) return;
	observer = new IntersectionObserver((entries) => {
		if (!entries.some((e) => e.isIntersecting)) return;
		onScreen.value = true;
		emit('visible');
		observer?.disconnect();
		observer = null;
	});
	observer.observe(root.value);
});
onBeforeUnmount(() => observer?.disconnect());

// The same source the lists use: a local account's data URL, else the contact's cached photo, fetched only once on screen.
const src = computed(() => {
	if (failed.value) return '';
	if (typeof props.avatar === 'string') return props.avatar;
	const fallback = props.avatar ?? $userPQ.contactsMap?.[props.userHash]?.avatar;
	return $avatars.peerAvatarSrc(props.userHash, { fetch: onScreen.value, fallback }) || '';
});

const onError = () => {
	failed.value = true;
};
</script>

<style scoped>
.peer-avatar {
	display: inline-flex;
	flex: none;
	overflow: hidden;
	border-radius: 50%;
}

.peer-avatar img,
.peer-avatar :deep(svg) {
	width: 100%;
	height: 100%;
	object-fit: cover;
}
</style>
