// Restoring an account from its 24-word recovery phrase (account/v1). The SDK
// reads the words and derives the account; its card, published when it was
// created, is found by the derived user_hash and checked, and the account is
// then restored as any backup is. The words are never stored or logged: no
// error here carries them.
import {
	accountSeedFromPhrase, accountSeedUserHash, seededAccount, wipeSeededAccount, RecoveryPhraseError, type RecoveryPhraseFault,
} from '@buckitup/pq-client/accountSeed';
import { matchPublishedCard } from '@buckitup/pq-client/accountBackup';
import { readServerCard } from '@/lib/personas/personas';
import type { BackupContents } from '@/lib/backupContents';

export type PhraseRestoreFailure =
	| `phrase-${RecoveryPhraseFault}`
	// no card for the account these words derive: mistyped words that still
	// check out, or an account whose card never reached this server
	| 'no-card'
	// a card is there but does not check out, or holds other keys than the words derive
	| 'card-mismatch'
	// the server could not be asked
	| 'unavailable';

export class PhraseRestoreError extends Error {
	constructor(readonly reason: PhraseRestoreFailure, options?: { cause?: unknown }) {
		super(`recovery phrase restore: ${reason}`, options);
		this.name = 'PhraseRestoreError';
	}
}

export type CardReader = typeof readServerCard;

/**
 * The account `phrase` encodes, as backup contents: its server card's identity
 * and its five keys with the seed. Throws PhraseRestoreError: for words the SDK
 * refuses, before the server is asked; for a card that is missing, deleted or
 * does not carry exactly the derived keys; and when the server cannot be asked.
 */
export const accountFromRecoveryPhrase = async (phrase: string, { readCard = readServerCard }: { readCard?: CardReader } = {}): Promise<BackupContents> => {
	let seed: Uint8Array;
	try {
		seed = accountSeedFromPhrase(phrase);
	} catch (e) {
		// the SDK's error names a word's position, never a word
		if (e instanceof RecoveryPhraseError) throw new PhraseRestoreError(`phrase-${e.reason}`, { cause: e });
		throw e;
	}
	const account = seededAccount(seed);
	seed.fill(0);
	try {
		const card = await readCard(accountSeedUserHash(account.accountSeed));
		if (card.kind === 'unavailable') throw new PhraseRestoreError('unavailable', { cause: card.error });
		if (card.kind === 'absent') throw new PhraseRestoreError('no-card');
		// The published card, its own certificates included: the one the account already has.
		const match = matchPublishedCard(account, card);
		if (!match.ok) throw new PhraseRestoreError(match.reason === 'deleted' ? 'no-card' : 'card-mismatch');
		return { identity: match.identity, keys: { ...match.keys } };
	} finally {
		wipeSeededAccount(account);
	}
};

/** Title and text for a failed restore from the phrase. */
export const phraseRestoreMessage = (e: unknown): [string, string] | null => {
	if (!(e instanceof PhraseRestoreError)) return null;
	switch (e.reason) {
		case 'phrase-length': return ['Check the words', 'A recovery phrase has exactly 24 words.'];
		case 'phrase-word': {
			const position = /word (\d+)/.exec(String((e.cause as Error | undefined)?.message))?.[1];
			return ['Check the words', `${position ? `Word ${position}` : 'A word'} is not one a recovery phrase uses. Check its spelling.`];
		}
		case 'phrase-checksum': return ['Check the words', 'These words are not a recovery phrase: one may be mistyped, or two may be swapped.'];
		case 'no-card': return ['No account found', 'This server has no account for this recovery phrase. Check the words, or connect to the server the account was made on.'];
		case 'card-mismatch': return ['The account cannot be restored', 'The account this server has for this recovery phrase does not check out. Nothing was restored.'];
		case 'unavailable': return ['The server cannot be reached', 'Nothing was restored. Check the connection and try again.'];
	}
};
