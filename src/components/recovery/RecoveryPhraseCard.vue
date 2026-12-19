<template>
	<div class="card mb-3 shadow-sm border-0 rp-card" data-test="recovery-phrase-card">
		<div class="card-body d-flex flex-column gap-2">
			<h5 class="card-title mb-0 fw-bold">Recovery phrase</h5>

			<template v-if="!available">
				<p class="card-text text-secondary mb-0" data-test="recovery-phrase-unavailable">
					This account was created without a recovery phrase, so there is none to show. Keep a backup file,
					set up community backup or recovery with passkey to be able to get it back.
				</p>
			</template>

			<template v-else-if="words">
				<p class="card-text small mb-0">
					These 24 words restore {{ shownName }} on any device. Write them down in order and keep them where only
					you can reach them: anyone who has them has the account.
				</p>
				<ol class="rp-words mb-0" data-test="recovery-phrase-words">
					<li v-for="(word, i) in words" :key="i">{{ word }}</li>
				</ol>
				<button class="btn btn-dark" data-test="recovery-phrase-hide" @click="hide">Hide the words</button>
			</template>

			<template v-else>
				<p class="card-text text-secondary mb-0">
					24 words that restore this account on any device, without a backup file. Your passkey is checked each
					time they are shown.
				</p>
				<p v-if="notice" class="rp-warn mb-0" data-test="recovery-phrase-notice">{{ notice }}</p>
				<button class="btn btn-outline-dark" :disabled="busy" data-test="recovery-phrase-show" @click="reveal">
					<span v-if="busy" class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>
					Show recovery phrase
				</button>
			</template>
		</div>
	</div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { userPQStore } from '@/store/userPQ.store';
import { SessionFencedError } from '@/lib/data/sessionGuard';
import { PasskeyCheckUnavailableError, RecoveryPhraseUnavailableError } from '@/libs/EncryptionManagerPQ';
import errorMessage from '@/utils/errorMessage';

const $userPQ = userPQStore();

// The words live only here, for the identity they were shown for, and go when
// the card closes, the identity changes or the session ends.
const words = ref<string[] | null>(null);
const shownName = ref('');
const notice = ref('');
const busy = ref(false);
// Each reveal has its own number: an answer to an earlier one is dropped.
let attempt = 0;

const available = computed(() => $userPQ.currentUserHash !== null && $userPQ.hasRecoveryPhrase());

const hide = () => {
	attempt++;
	words.value = null;
	shownName.value = '';
	busy.value = false;
};

watch(() => $userPQ.currentUserHash, () => {
	hide();
	notice.value = '';
});
onBeforeUnmount(hide);

const cancelled = (e: unknown) => e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'AbortError');

const reveal = async () => {
	const mine = ++attempt;
	const shownFor = $userPQ.currentUserHash;
	busy.value = true;
	notice.value = '';
	try {
		const result = await $userPQ.revealRecoveryPhrase();
		if (mine !== attempt || $userPQ.currentUserHash !== shownFor || result.userHash !== shownFor) return;
		words.value = result.words;
		shownName.value = ($userPQ.currentUser as { name?: string } | null)?.name || 'this account';
	} catch (e) {
		if (mine !== attempt) return;
		if (e instanceof SessionFencedError) notice.value = 'The account changed while your passkey was checked, so nothing is shown.';
		else if (cancelled(e)) notice.value = 'The passkey check was cancelled. The words stay hidden.';
		else if (e instanceof RecoveryPhraseUnavailableError || e instanceof PasskeyCheckUnavailableError) notice.value = e.message;
		else notice.value = `The words could not be shown: ${errorMessage(e)}`;
	} finally {
		if (mine === attempt) busy.value = false;
	}
};
</script>

<style lang="scss" scoped>
.rp-card {
	background-color: #f8f9fa;
	border-radius: 12px;
}
.rp-warn {
	padding: 10px 12px;
	border-radius: 8px;
	background: #fff4e5;
}
.rp-words {
	display: grid;
	grid-template-columns: repeat(3, minmax(0, 1fr));
	gap: 4px 16px;
	padding-left: 1.75rem;
	font-family: var(--font-mono, monospace);
	user-select: text;
}
</style>
