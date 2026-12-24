<template>
	<div class="_menu">
		<!-- The sections: a dark rail on a desktop, tabs at the bottom on a phone. -->
		<nav class="_rail" aria-label="Sections">
			<div class="_logo" v-if="!$breakpoint.lt('md')"><i class="_icon_logo"></i></div>

			<router-link v-for="tab in tabs" :key="tab.key" :to="tab.to" class="_tab" :class="[`_${tab.key}`, { _active: activeTab === tab.key }]"
				:aria-label="tab.key === 'account' && me ? `Account: ${me.name}` : tab.label" :aria-current="activeTab === tab.key ? 'page' : undefined"
				:title="tab.label" :data-test="`tab-${tab.key}`">
				<!-- On a phone the Account tab is the active identity's picture, ringed like the marker when it is not the main account. -->
				<span v-if="tab.key === 'account' && me && $breakpoint.lt('md')" class="_tab-avatar" :class="{ _other: !me.master }">
					<img v-if="me.avatar" :src="me.avatar" alt="" />
					<Avatar v-else :name="me.userHash" variant="bauhaus" :size="me.master ? 26 : 24" />
				</span>
				<UiIcon v-else :name="tab.icon" :size="$breakpoint.lt('md') ? 24 : 22" />
				<span class="_tab-label">{{ tab.label }}</span>
			</router-link>
		</nav>

		<div class="_sub" :class="{ _flush: flush }">
			<div class="_head" :class="{ _server: menu === 'users' }" v-if="menu">
				<div class="_titles">
					<h1 class="_title">{{ menuRegistry[menu].title }}</h1>
					<!-- The server the people listed are on: the one this build talks to. On a phone its name
					     is never cut: the identity marker beside it gives way, and the rest of the line wraps. -->
					<div v-if="menu === 'users'" class="_subtitle" data-test="server-subtitle"><span class="_host" data-test="server-host">{{ serverHost }}</span> · everyone on this server</div>
				</div>
				<!-- Who the app acts as, and the way to the identity switcher. -->
				<IdentityMarker v-if="menu === 'contacts' || menu === 'users'" />
			</div>
			<div class="_list" v-if="component">
				<component :is="component"></component>
			</div>
			<!-- Screen 11: the queue follows the user out of the dialog. -->
			<TransferDock v-if="menu === 'users'" />
		</div>
	</div>
</template>

<style lang="scss" scoped>
@import '@/scss/variables.scss';
@import '@/scss/breakpoints.scss';

._menu {
	display: flex;
	flex-direction: column-reverse;
	width: 100%;
	height: 100%;
	background: var(--color-surface);

	@include media-breakpoint-up(md) {
		flex-direction: row;
		width: unset;
	}
}

._rail {
	display: flex;
	flex-shrink: 0;
	min-height: 64px;
	background: var(--color-bg);
	border-top: 1px solid var(--color-border);
	padding-bottom: env(safe-area-inset-bottom);

	@include media-breakpoint-up(md) {
		flex-direction: column;
		align-items: center;
		gap: var(--space-2);
		width: 64px;
		padding: var(--space-3) 0;
		border-top: 0;
		background: var(--color-ink);
	}
}

._logo {
	display: flex;
	align-items: center;
	justify-content: center;
	width: 40px;
	height: 40px;
	margin-bottom: var(--space-3);
	border-radius: var(--radius-input);
	background: var(--gradient-brand);

	i { width: 28px; height: 28px; background-color: var(--color-text-on-dark); }
}

._tab {
	flex: 1;
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 2px;
	min-width: 0;
	height: 64px;
	padding-top: var(--space-2);
	color: var(--color-text-secondary);
	font-size: var(--text-xs);
	line-height: var(--leading-xs);
	text-decoration: none;

	&._account { padding-top: 7px; }
	&._active { color: var(--color-accent); font-weight: var(--weight-semibold); }
	&:focus-visible { outline: 2px solid var(--color-accent); outline-offset: -2px; }

	@include media-breakpoint-up(md) {
		flex: 0 0 auto;
		justify-content: center;
		width: 44px;
		height: 44px;
		padding: 0;
		border-radius: var(--radius-input);
		color: var(--color-text-on-dark);

		._tab-label { display: none; }

		&:hover { background: rgba(255, 255, 255, 0.08); }
		&._active { background: rgba(255, 255, 255, 0.14); color: var(--color-text-on-dark); }
		&:focus-visible { outline-color: var(--color-text-on-dark); }

		// Account sits at the bottom of the rail
		&._account { width: 52px; height: 52px; margin-top: auto; padding: 0; border-radius: 14px; }
	}
}

._tab-avatar {
	display: inline-flex;
	flex: none;
	width: 26px;
	height: 26px;
	overflow: hidden;
	border-radius: 50%;

	img { width: 100%; height: 100%; object-fit: cover; }

	&._other {
		width: 24px;
		height: 24px;
		margin: 1px 0;
		overflow: visible;
		box-shadow: 0 0 0 2px var(--color-bg), 0 0 0 4px var(--color-accent);

		img { border-radius: 50%; }
	}
}

._sub {
	flex: 1;
	min-height: 0;
	display: flex;
	flex-direction: column;
	overflow-y: auto;

	@include media-breakpoint-up(md) {
		width: 340px;
		flex: 0 0 340px;
		background: var(--color-bg);
		border-right: 1px solid var(--color-border);
	}
}

._head {
	display: flex;
	flex: none;
	align-items: center;
	justify-content: space-between;
	gap: var(--space-3);
	padding: var(--space-4) var(--space-4) var(--space-2);

	@include media-breakpoint-up(md) {
		padding-top: var(--space-5);
	}
}

._titles {
	display: flex;
	flex-direction: column;
	min-width: 0;
}

._host { white-space: nowrap; }

// Server on a phone: the host's name is never cut. The rest of the line wraps under it, and the
// marker gives way once the title column is down to the host's width (its name truncates).
@include media-breakpoint-down(md) {
	._head._server {
		._titles {
			flex: 1 1 0;
			min-width: min-content;
		}

		._subtitle { overflow: visible; white-space: normal; }

		:deep(.identity-marker) {
			flex: 0 1 auto;
			min-width: 0;
			max-width: 50%;
		}
	}
}

._title {
	margin: 0;
	font-size: var(--text-xl);
	line-height: var(--leading-xl);
	font-weight: var(--weight-semibold);
	color: var(--color-text);

	@include media-breakpoint-up(md) {
		font-size: var(--text-2xl);
		line-height: var(--leading-2xl);
	}
}

._subtitle {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: var(--text-xs);
	line-height: var(--leading-xs);
	color: var(--color-text-secondary);
}

._list {
	flex: 1;
	padding: var(--space-2) var(--space-4) 0;

	@include media-breakpoint-up(md) {
		padding: var(--space-2) var(--space-3) 0;
	}
}

// Contacts and Server lay out their own search and full-width rows.
._flush ._list {
	display: flex;
	flex-direction: column;
	min-height: 0;
	padding: 0;
}

._flush {
	overflow: hidden;
}
</style>

<script setup>
import Avatar from 'vue-boring-avatars';
import TransferDock from '@/components/chat/TransferDock.vue';
import IdentityMarker from '@/components/identity/IdentityMarker.vue';
import UiIcon from '@/components/ui/UiIcon.vue';
import { useNotesStore } from '@/store/notes.store';
import { userPQStore } from '@/store/userPQ.store';
import { useBreakpoint } from '@/composables/useBreakpoint';
import { appServer } from '@/lib/keyring/keyring';
import { sectionOf, tabOf } from '@/views/menu/sections';
import { shallowRef, defineAsyncComponent, inject, watch, computed, ref } from 'vue';
const $route = inject('$route');
const $breakpoint = useBreakpoint();
const $userPQ = userPQStore();
// The notes list is followed from sign-in, wherever the person is: its notes'
// identities are known at once, and a deletion goes on without Notes open.
useNotesStore();

const tabs = [
	{ key: 'contacts', label: 'Contacts', icon: 'contacts', to: '/contacts' },
	{ key: 'server', label: 'Server', icon: 'server', to: '/users' },
	{ key: 'rooms', label: 'Rooms', icon: 'rooms', to: '/rooms' },
	{ key: 'account', label: 'Account', icon: 'account', to: '/account' },
];

const menuRegistry = {
	contacts: { component: 'Menu_Contacts', title: 'Contacts' },
	users: { component: 'Menu_Users', title: 'Server' },
	rooms: { component: 'Menu_Rooms', title: 'Rooms' },
	notes: { component: 'Menu_Notes', title: 'Notes' },
	account: { component: 'Menu_Account', title: 'Account' },
};

// The active identity, for the Account tab's picture.
const me = computed(() => {
	const current = $userPQ.currentUser;
	if (!current?.user_hash) return null;
	return {
		userHash: current.user_hash,
		name: current.name || '',
		avatar: typeof current.avatar === 'string' ? current.avatar : '',
		master: !!$userPQ.activeIsMaster,
	};
});

const serverHost = computed(() => {
	try {
		return new URL(appServer()).host;
	} catch {
		return appServer();
	}
});

// A dialog or a profile stays in the section it was opened from (sections.ts).
const lastList = ref(null);
const menu = computed(() => sectionOf($route.name, lastList.value));
watch(menu, (value) => {
	if (value && value !== 'notes') lastList.value = value;
}, { immediate: true });

const activeTab = computed(() => tabOf(menu.value));
const flush = computed(() => menu.value === 'contacts' || menu.value === 'users');

const component = shallowRef(null);
watch(menu, (val) => {
	const registry = val && menuRegistry[val];
	if (!registry) { component.value = null; return; }
	component.value = defineAsyncComponent(() => import(`./views/${registry.component}.vue`));
}, { immediate: true });
</script>
