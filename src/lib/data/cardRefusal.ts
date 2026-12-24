import { ref } from 'vue';

/** What the server's live answer said of a card it no longer confirms (EncryptionManagerPQ #confirmKeyringCard). */
export type CardRefusalReason = 'missing' | 'deleted' | 'invalid';

// The active identity whose writes are held because the server refused its
// card on reconnect, and why. One at a time: only the active identity writes.
const refusal = ref<{ userHash: string; reason: CardRefusalReason } | null>(null);

export function setCardRefusal(userHash: string, reason: CardRefusalReason): void {
	refusal.value = { userHash, reason };
}

/** Clears `userHash`'s refusal, or any when not given. */
export function clearCardRefusal(userHash?: string): void {
	if (!userHash || refusal.value?.userHash === userHash) refusal.value = null;
}

/** Why `userHash`'s writes are held, or null; reactive. */
export function cardRefusalOf(userHash: string | null | undefined): CardRefusalReason | null {
	return userHash && refusal.value?.userHash === userHash ? refusal.value.reason : null;
}
