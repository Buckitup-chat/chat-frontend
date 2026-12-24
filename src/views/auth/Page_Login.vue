<template>
	<div class="d-flex flex-column justify-content-center align-items-center _block px-2 pt-5"
		v-if="!$userPQ.currentUser">
		<div class="_icon_logo bg-white"></div>

		<!-- <div class="px-3 w-100 mb-3" v-if="$userPQ.myLocalUsers?.length && mode !== 'existing'">
			<button class="btn btn-outline-light w-100" @click="setMode('existing')">Connect existing account</button>
		</div> -->

		<div class="_input_block mb-3 w-100" v-if="$userPQ.myLocalUsers?.length">
			<div class="fs-4 text-center mb-2">Connect existing account</div>
			<Account_Selector />
		</div>



		<div class="px-3 w-100 mb-3">
			<button class="btn btn-outline-light w-100" @click="setMode('create')">
				Create new account
			</button>
		</div>

		<div class="px-3 w-100 mb-3">
			<button class="btn btn-outline-light w-100" @click="setMode('restore')">Import from local backup</button>
		</div>

		<div class="px-3 w-100 mb-3">
			<button class="btn btn-outline-light w-100" data-test="restore-from-phrase" @click="setMode('phrase')">Restore from recovery phrase</button>
		</div>

		<div class="px-3 w-100 mb-3">
			<button class="btn btn-outline-light w-100" @click="setMode('connect')">Sync with other device</button>
		</div>

		<!-- After device-link on purpose: a person with any working device is better served by it. -->
		<div v-if="recovering" class="px-3 w-100 mb-3">
			<button class="btn btn-light w-100" data-test="continue-recovering" @click="continueRecovering()">Continue recovering</button>
		</div>
		<div v-else class="px-3 w-100 mb-3">
			<button class="btn btn-outline-light w-100" data-test="recover-with-friends" @click="setMode('friends')">Recover with friends</button>
		</div>

		<div class="px-3 w-100 mb-3">
			<PasskeyRestoreButton />
		</div>

		<div class="px-3 w-100 mb-3 opacity-50">
			<button class="btn btn-outline-light w-100" @click="wipe()">Wipe all</button>
		</div>
	</div>
</template>

<style lang="scss" scoped>
._block {
	width: 100%;
	max-width: 23rem;
	height: 100%;

	._icon_logo {
		min-height: 6rem;
		min-width: 6rem;
		margin-bottom: 2rem;
	}
}
</style>

<script setup>
import { userPQStore } from '@/store/userPQ.store';

import { userStore } from '@/store/user.store';



import Account_Selector from '@/components/Account_Selector.vue';
import PasskeyRestoreButton from '@/components/recovery/PasskeyRestoreButton.vue';
import { computed, inject, ref, onMounted, onUnmounted } from 'vue';
import { useRecoveryRestoreStore } from '@/store/recoveryRestore.store';
import { requestWipe } from '@/lib/wipeDevice';

const $mitt = inject('$mitt');
const $user = userStore();
const $userPQ = userPQStore();
const $swal = inject('$swal');
// const $loader = useLoader();
// const $isProd = inject('$isProd');
// const $router = inject('$router');
const $encryptionManager = inject('$encryptionManager');

const mode = ref();

onMounted(async () => {
	await updateData();

	if ($userPQ.myLocalUsers?.length) {
		mode.value = 'existing';
	}

	$mitt.on('account::created', updateData);
});

onUnmounted(async () => {
	$mitt.off('account::created', updateData);
});

const updateData = async () => {
	$user.vaults = await $encryptionManager.getVaults();
};

// The data goes on the next load, before anything opens a database
// (src/lib/wipeDevice.ts), and none of it can be brought back.
const wipe = async () => {
	const { isConfirmed } = await $swal.fire({
		icon: 'warning',
		title: 'Wipe all data from this device?',
		text: 'Every account on this device goes, with its keys, the messages not sent yet and the files kept here. An account without a backup cannot be restored.',
		showConfirmButton: true,
		confirmButtonText: 'Wipe all',
		showCancelButton: true,
		cancelButtonText: 'Cancel',
	});
	if (!isConfirmed) return;
	try {
		requestWipe();
	} catch (e) {
		$swal.fire({ icon: 'error', title: 'This device could not be wiped', text: e.message });
		return;
	}
	// Logging out may open a database, so the session ends first; the wipe goes ahead either way.
	await $userPQ.endSession().catch((e) => console.error('[wipe] the session did not end cleanly', e));
	location.reload();
};

function setMode(m) {
	mode.value = m;
	if (m === 'create') $mitt.emit('modal::open', { id: 'account_create' });
	if (m === 'restore') $mitt.emit('modal::open', { id: 'account_restore_local' });
	if (m === 'phrase') $mitt.emit('modal::open', { id: 'account_restore_phrase' });
	if (m === 'connect') $mitt.emit('modal::open', { id: 'account_link_device' });
	if (m === 'friends') $mitt.emit('modal::open', { id: 'account_recover_friends' });
}

// A recovery started on this device goes on in its temporary account, while that account is still here.
const $restore = useRecoveryRestoreStore();
const recovering = computed(() => !!$restore.temporary && !!$userPQ.myLocalUsers?.some((u) => u.user_hash === $restore.temporary));
// When its keys are gone or the passkey picked is another account's, the
// person has to see why nothing happened.
const RESUME_ERRORS = {
	LocalVaultMissingError: ['This recovery\'s keys are missing on this device', 'Start the recovery again: your guardians will need to approve a new device.'],
	AccountPasskeyMismatchError: ['That passkey belongs to another account', 'Try again and choose the passkey this recovery created.'],
};
const continueRecovering = async () => {
	try {
		await $userPQ.login($restore.temporary);
	} catch (e) {
		console.error('[recovery] could not sign in to the temporary account:', e);
		const [title, text] = RESUME_ERRORS[e?.name] ?? ['The recovery could not be opened', e?.message ?? String(e)];
		$swal.fire({ icon: 'error', title, text });
	}
};
</script>
