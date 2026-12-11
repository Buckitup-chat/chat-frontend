<template>
	<template v-if="store.prfSupport !== 'unsupported'">
		<p v-if="note" class="small-note">{{ note }}</p>
		<button :class="buttonClass" :disabled="busy" data-test="restore-with-passkey" @click="restoreWithPasskey">
			<span v-if="busy" class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>
			Restore with passkey
		</button>
	</template>
</template>

<script setup lang="ts">
import { inject, onMounted, ref } from 'vue';
import { usePasskeyRecoveryStore, passkeyRecoveryMessage } from '@/store/passkeyRecovery.store';
import { useRestoreAccount } from '@/composables/useRestoreAccount';
import errorMessage from '@/utils/errorMessage';
import { shortUserId } from '@/lib/shortUserId';
import type { Recovered } from '@/lib/recovery/passkeyRecovery';
import type { BackupContents } from '@/lib/backupContents';

type Swal = { fire: (options: Record<string, unknown>) => Promise<{ isConfirmed?: boolean; value?: unknown }> };

defineProps({
	buttonClass: { type: String, default: 'btn btn-outline-light w-100' },
	note: { type: String, default: '' },
});

const store = usePasskeyRecoveryStore();
const { restore } = useRestoreAccount();
const $swal = inject<Swal>('$swal')!;
const busy = ref(false);

onMounted(() => store.detectSupport());

// This passkey keeps copies of several accounts (a master changed on a device,
// then recovery turned on for each): the person picks one. Names can repeat,
// so each is shown with its short id; nothing is picked for them.
const choose = async (copies: readonly BackupContents[]): Promise<string | null> => {
	const answer = await $swal.fire({
		icon: 'question',
		title: 'Choose the account to restore',
		text: 'This passkey restores more than one account. Only the one you choose is restored on this device; the others stay as they are, and this passkey restores any of them again.',
		input: 'radio',
		inputOptions: Object.fromEntries(copies.map((copy) => [
			copy.identity.user_hash,
			`${copy.identity.name || 'Unnamed account'} · ${shortUserId(copy.identity.user_hash)}`,
		])),
		inputValidator: (value: string) => (value ? null : 'Choose an account.'),
		showCancelButton: true,
		confirmButtonText: 'Restore',
	});
	return answer.isConfirmed && typeof answer.value === 'string' ? answer.value : null;
};

const restoreWithPasskey = async () => {
	busy.value = true;
	let found: Recovered | null = null;
	try {
		const recovered = await store.recover({ choose });
		found = recovered;
		const restored = await restore(recovered.backup, { lock: recovered.prepared });
		if (!restored) recovered.prepared.seed.fill(0);
	} catch (e) {
		console.error('[passkey recovery] restore failed', e);
		found?.prepared.seed.fill(0);
		const [title, text] = passkeyRecoveryMessage(e) ?? ['The account could not be restored', errorMessage(e)];
		$swal.fire({ icon: 'error', title, text });
	} finally {
		busy.value = false;
	}
};
</script>
