<template>
	<div data-test="keyring-add">
		<p class="ui-small ui-secondary mt-2">
			The account is added to {{ masterName }}: you can act as it from here without its passkey. It keeps its own passkey,
			backups and devices.
		</p>

		<div class="_divider mt-3">From a backup file</div>
		<div class="_input_block w-100 px-3 mt-2">
			<label for="keyring-server" class="form-label">Its server</label>
			<input id="keyring-server" v-model="server" class="form-control" :placeholder="here" data-test="keyring-server" />
			<div class="ui-small ui-secondary mt-1">Leave empty when the account is on this server ({{ here }}).</div>
		</div>
		<div class="row justify-content-center gx-2 mt-3">
			<div class="col-md-20">
				<button type="button" class="btn btn-dark w-100" :disabled="busy" data-test="keyring-file" @click="fileInput?.click()">Choose a backup file</button>
			</div>
			<input type="file" ref="fileInput" accept=".bukitup" style="height: 0px; width: 0px" @change="handleFile" :key="fileInputKey" />
		</div>

		<template v-if="fileString && requestDecrypt">
			<div class="_input_block w-100 px-3 mt-2 mb-2">
				<label for="keyring-password" class="form-label">Password of the backup</label>
				<div class="d-flex">
					<form autocomplete="off" class="w-100" @submit.prevent="decrypt()">
						<input :type="showPassword ? 'text' : 'password'" id="keyring-password" v-model="password" class="form-control"
							autocomplete="new-password" data-test="keyring-password" />
					</form>
					<button class="btn btn-dark ms-2 d-flex align-items-center" @click="showPassword = !showPassword">
						<i class="bg-white" :class="[showPassword ? '_icon_eye_cross' : '_icon_eye']"> </i>
					</button>
				</div>
			</div>
			<button class="btn btn-dark w-100" :disabled="!password || processing" data-test="keyring-decrypt" @click="decrypt()">
				<span v-if="processing" class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>
				Decrypt and add
			</button>
		</template>

		<div class="_divider mt-4">From another device or site</div>
		<p class="ui-small ui-secondary px-3">
			Show a code here and scan or paste it in the app that has the account, under Add a device. It works across servers.
		</p>
		<div class="px-3">
			<button type="button" class="btn btn-outline-dark w-100" :disabled="busy" data-test="keyring-by-code" @click="addByCode">Show a code</button>
		</div>

		<template v-if="others.length">
			<div class="_divider mt-4">From an account on this device</div>
			<p class="ui-small ui-secondary px-3">Its own passkey is asked for once, to read its keys.</p>
			<ul class="_list">
				<li v-for="account in others" :key="account.user_hash" class="_row" data-test="keyring-local-row">
					<span class="_name">{{ account.name || account.user_hash.slice(0, 12) }}</span>
					<button type="button" class="btn btn-outline-dark btn-sm" :disabled="busy" data-test="keyring-local-add" @click="addLocal(account)">Add</button>
				</li>
			</ul>
		</template>
	</div>
</template>

<script setup lang="ts">
import { computed, inject, ref } from 'vue';
import { userPQStore } from '@/store/userPQ.store';
import { useKeyringStore, type KeyringImport } from '@/store/keyring.store';
import { useBackupFile } from '@/composables/useBackupFile';
import { appServer } from '@/lib/keyring/keyring';
import type { BackupContents } from '@/lib/backupContents';
import errorMessage from '@/utils/errorMessage';

type Swal = { fire: (options: Record<string, unknown>) => unknown };
type LocalAccount = { user_hash: string; name?: string };
type Mitt = { emit: (event: string, data?: unknown) => void };

const $userPQ = userPQStore();
const keyring = useKeyringStore();
const $swal = inject<Swal>('$swal')!;
const $mitt = inject<Mitt | null>('$mitt', null);

const here = appServer();
const server = ref('');
const busy = ref(false);

const masterName = computed(() => ($userPQ.getMyUserByHash($userPQ.masterUserHash) as LocalAccount | undefined)?.name || 'your account');
const others = computed(() => (($userPQ.myLocalUsers ?? []) as LocalAccount[]).filter((a) => a.user_hash !== $userPQ.masterUserHash));

const added = (name: string, noGuardianKeys?: boolean) => {
	$mitt?.emit('modal::close');
	$swal.fire({
		icon: 'success',
		title: 'Account added',
		text: noGuardianKeys
			? `${name} is added. Its backup has no guardian keys, so it cannot act as a guardian from here; add it again from a newer backup for that.`
			: `${name} is added. Switch to it from the account menu.`,
	});
};

// The import belongs to the master's session in which the file was picked: a
// result decrypted after a logout, a switch or a sign-in again is refused.
const {
	fileString, requestDecrypt, password, showPassword, processing, fileInput, fileInputKey, handleFile, decrypt,
} = useBackupFile(async (contents: BackupContents, importing: KeyringImport) => {
	busy.value = true;
	try {
		const result = await importing.add(contents, { server: server.value });
		added(result.label, result.noGuardianKeys);
		return true;
	} finally {
		busy.value = false;
	}
}, { errorTitle: 'The account was not added', begin: () => keyring.beginImport() });

// The device-link screen in keyring mode takes over from here.
const addByCode = () => $mitt?.emit('modal::open', { id: 'keyring_link_device', mode: 'keyring' });

const addLocal = async (account: LocalAccount) => {
	busy.value = true;
	try {
		const result = await keyring.addLocal(account.user_hash, { label: account.name });
		added(result.label, result.noGuardianKeys);
	} catch (e) {
		$swal.fire({ icon: 'error', title: 'The account was not added', text: errorMessage(e) });
	} finally {
		busy.value = false;
	}
};
</script>

<style lang="scss" scoped>
._list {
	list-style: none;
	margin: 0;
	padding: 0 var(--space-3);
}

._row {
	display: flex;
	align-items: center;
	gap: var(--space-2);
	padding: var(--space-2) 0;
}

._name {
	flex: 1;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
</style>
