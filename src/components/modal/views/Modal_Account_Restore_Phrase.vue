<template>
	<form class="d-flex flex-column gap-3 mt-3" autocomplete="off" @submit.prevent="restoreFromPhrase">
		<p class="small mb-0">
			Enter the 24 words of the account, in order. Its account on the server is found from them, and it is restored
			on this device with a new passkey.
		</p>
		<!-- Not a form field the browser keeps: no autocomplete, autocorrect or spellcheck sees the words. -->
		<textarea
			v-model="phrase"
			class="form-control"
			rows="5"
			name="recovery-words"
			autocomplete="off"
			autocorrect="off"
			autocapitalize="off"
			spellcheck="false"
			placeholder="word1 word2 word3 …"
			data-test="recovery-phrase-input"
			:disabled="processing"
		></textarea>
		<p v-if="problem" class="text-danger small mb-0" data-test="recovery-phrase-problem">
			<strong>{{ problem[0] }}.</strong> {{ problem[1] }}
		</p>
		<button type="submit" class="btn btn-dark w-100" :disabled="!phrase.trim() || processing" data-test="recovery-phrase-restore">
			<span v-if="processing" class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>
			Restore
		</button>
	</form>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { useRestoreAccount } from '@/composables/useRestoreAccount';
import { accountFromRecoveryPhrase, phraseRestoreMessage } from '@/lib/recovery/recoveryPhrase';
import { userPQStore } from '@/store/userPQ.store';
import errorMessage from '@/utils/errorMessage';

const { restore } = useRestoreAccount();
const $userPQ = userPQStore();

// The words stay in this field only: cleared once read, and when the window closes.
const phrase = ref('');
const processing = ref(false);
const problem = ref<[string, string] | null>(null);

// Each restore has its own number. Closing the window, or another session
// opening while the card is looked up, ends the attempt: the shared restore,
// which makes a passkey and writes a vault, is reached only by the attempt
// still current, in the session it started in.
let attempt = 0;
const abandon = () => {
	attempt++;
	processing.value = false;
};
onBeforeUnmount(() => {
	abandon();
	phrase.value = '';
});
watch(() => $userPQ.currentUserHash, abandon);

const restoreFromPhrase = async () => {
	const mine = ++attempt;
	const startedIn = $userPQ.currentUserHash;
	const current = () => mine === attempt && $userPQ.currentUserHash === startedIn;
	processing.value = true;
	problem.value = null;
	try {
		const contents = await accountFromRecoveryPhrase(phrase.value);
		if (!current()) return;
		phrase.value = '';
		// The existing restore: an account already here is offered, not replaced
		// silently, and the import makes a new passkey vault for it.
		await restore(contents);
	} catch (e) {
		if (!current()) return;
		// Logged without the words: no error of the phrase read carries them.
		console.error('[recovery phrase] restore failed', e instanceof Error ? e.name : 'error');
		problem.value = phraseRestoreMessage(e) ?? ['The account could not be restored', errorMessage(e)];
	} finally {
		if (mine === attempt) processing.value = false;
	}
};
</script>
