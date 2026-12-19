<template>
	<!-- The app runs offline (vault login, persisted history, outbox) — the
	     banner only names the state, nothing below it is disabled. -->
	<div v-if="!$userPQ.isOnline" ref="offlineBanner" class="_offline_banner">
		Offline — showing local data; sending resumes when the network returns
	</div>

	<QuarantinedWritesBanner v-if="$userPQ.currentUser" />
	<AccessGateBanner v-if="$userPQ.currentUser" />
	<PasskeyRecoveryReminder v-if="$userPQ.currentUser && $userPQ.activeIsMaster && !$restore.active" />
	<RecoveryAlertBanner v-if="$userPQ.currentUser && !$restore.active" />
	<RecoveryFinaleBanner v-if="$userPQ.currentUser && !$restore.active" />

	<!-- Signed in as a temporary account that is recovering another: the recovery is all there is (plan § 7.5). -->
	<div v-if="$restore.active" class="_recovering">
		<RecoverScreen />
	</div>

	<div class="wrapper" v-else-if="$userPQ.currentUser">
		<Menu class="_menu" :class="{ _opened: $menuOpened }" />

		<div class="_menu_backdrop" :class="{ _opened: $menuOpened && $breakpoint.lt('md') }"
			@click="closeMenu()">
		</div>

		<div class="_main">
			<router-view v-slot="{ Component, route }">
				<component :is="Component" :key="route.path" />
			</router-view>
		</div>

		<!-- Outside the menu: on a phone the menu is moved off screen while a chat is open. -->
		<IdentitySwitcherDialog />
	</div>

	<div v-if="!$userPQ.currentUser" class="_login">
		<router-view v-slot="{ Component, route }">
			<component :is="Component" :key="route.path" />
		</router-view>
	</div>

	<Modal ref="$modal" />

	<Swal ref="$swalModal" />

	<Loader />
</template>

<style lang="scss" scoped>
@import '@/scss/variables.scss';
@import '@/scss/breakpoints.scss';

._offline_banner {
	position: fixed;
	top: 0;
	left: 0;
	right: 0;
	z-index: 2000;
	padding: 3px 10px;
	background: #17161a;
	color: #fff;
	font-size: 12px;
	text-align: center;
	opacity: .92;
}

._recovering {
	min-height: 100vh;
	min-height: 100dvh;
	overflow-y: auto;
	padding: 16px 0;
}

._login {
	width: 100vw;
	/* full browser width */
	display: flex;
	/* use Flexbox */
	justify-content: center;
	/* horizontally center items */
	align-items: center;
	/* vertically center items */
}

// The offline banner is fixed over the top of the screen: the shell starts under it,
// however many lines it wraps to (--offline-inset, measured in the script below).
.wrapper {
	display: flex;
	box-sizing: border-box;
	height: 100vh;
	height: 100dvh;
	padding-top: var(--offline-inset, 0px);
	flex-direction: row;
}

._menu {
	z-index: 10;
	white-space: nowrap;
	height: calc(100% - var(--offline-inset, 0px));
	flex-shrink: 0;
	position: fixed;
	top: var(--offline-inset, 0px);
	left: 0;
	width: 100%;
	transform: translateX(-100%);
	transition: transform 0.3s ease;

	&._opened {
		transform: translateX(0);
	}

	@include media-breakpoint-up(md) {
		position: unset;
		width: unset;
		height: 100%;
		transform: none;
	}

	overflow: hidden;
}

._menu_backdrop {
	position: fixed;
	height: 100%;
	width: 100%;
	z-index: 9;
	background-color: rgba(0, 0, 0, 0.3);
	opacity: 0;
	transition: opacity 0.3s ease;
	pointer-events: none;

	&._opened {
		opacity: 1;
		pointer-events: all;
		cursor: pointer;
	}
}

/* 📌 Main Section */
._main {
	display: flex;
	flex-direction: row;
	overflow: hidden;
	height: 100%;
	width: 100%;
}

/* 📌 Mobile: Move `_menu` to Bottom */
@include media-breakpoint-up(md) {
	.wrapper {
		flex-direction: row;
	}

	._main {
		flex-grow: 1; // Takes remaining space
		height: 100%; // Adjust height to fit bottom menu
	}
}
</style>

<script setup>

import { userPQStore } from '@/store/userPQ.store';
import { useRecoveryHoldingsStore } from '@/store/recoveryHoldings.store';
import { useRecoveryHelpStore } from '@/store/recoveryHelp.store';
import { useAvatarsStore } from '@/store/avatars.store';
import { useTransfersStore } from '@/store/transfers.store';
import { initPersistence } from '@/lib/data/persistence';


import { useBreakpoint } from '@/composables/useBreakpoint';



import { useMenu } from '@/composables/useMenu';

import Loader from './components/Loader.vue';
import QuarantinedWritesBanner from '@/components/QuarantinedWritesBanner.vue';
import AccessGateBanner from '@/components/AccessGateBanner.vue';
import PasskeyRecoveryReminder from '@/components/PasskeyRecoveryReminder.vue';
import RecoveryAlertBanner from '@/components/RecoveryAlertBanner.vue';
import RecoverScreen from '@/components/recovery/restore/RecoverScreen.vue';
import RecoveryFinaleBanner from '@/components/RecoveryFinaleBanner.vue';
import { useRecoveryRestoreStore } from '@/store/recoveryRestore.store';
import Menu from '@/views/menu/Menu_.vue';
import IdentitySwitcherDialog from '@/components/identity/IdentitySwitcherDialog.vue';
import Modal from '@/components/modal/Modal_.vue';
import Swal from '@/components/swal/Swal_.vue';
import { ref, provide, watch, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';

const $userPQ = userPQStore();
const $restore = useRecoveryRestoreStore();
// Created with the app, not with the first screen that shows a photo: it
// sends the gallery into a dialog the first time this account writes there.
useAvatarsStore();
// Uploads a reload interrupted come back paused with the account they belong to.
const $transfers = useTransfersStore();
watch(() => $userPQ.currentUser?.user_hash, (owner) => void $transfers.signedIn(owner ?? null), { immediate: true });
const $breakpoint = useBreakpoint();


// const $swal = inject('$swal');
// const $loader = useLoader();
// const $isProd = inject('$isProd');

const $appstate = ref({});
provide('$appstate', $appstate);

const $route = useRoute();
provide('$route', $route);

const $router = useRouter();
provide('$router', $router);

const { isOpen: $menuOpened, open: openMenu, close: closeMenu } = useMenu();

const $modal = ref();
provide('$modal', $modal);

const $swalModal = ref();
provide('$swalModal', $swalModal);

// The offline banner's height, wrapped or not, for everything laid out under it (--offline-inset).
const offlineBanner = ref(null);
let bannerObserver = null;
watch(offlineBanner, (banner) => {
	bannerObserver?.disconnect();
	bannerObserver = null;
	const root = document.documentElement.style;
	if (!banner) {
		root.removeProperty('--offline-inset');
		return;
	}
	bannerObserver = new ResizeObserver(() => root.setProperty('--offline-inset', `${banner.offsetHeight}px`));
	bannerObserver.observe(banner);
}, { flush: 'post' });

$userPQ.setLegacyLockConsent(() => $swalModal.value?.open({
	id: 'confirm',
	title: 'This passkey cannot lock the account the new way',
	content: 'Your browser or passkey provider does not support the PRF extension. The account can still be locked with the older method, which keeps the key to this device\'s account data in the passkey\'s account details, where password managers do not guard it as a secret. Continue with the older lock?',
}) ?? false);

watch(
	() => $breakpoint.current,
	() => {
		if ($breakpoint.gt('xs')) openMenu();
	},
);

	onMounted(async () => {
		// Must resolve before the first collection is built: collections
		// created earlier would silently run in-memory. Resolves false (and
		// the app runs exactly as before) when OPFS is unavailable.
		await initPersistence();

		$userPQ.initialize();
		// The shares this account keeps as a guardian: read again on chain every few minutes (plan § 7.3).
		useRecoveryHoldingsStore().watchWhileOpen();
		// The pieces this account approved returning go by themselves once the send gate opens (plan § 7.5).
		useRecoveryHelpStore().watchWhileOpen();
	});
</script>
