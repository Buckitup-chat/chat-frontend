// An account's seed in its device vault, read and written only through the SDK,
// which checks it against every key the vault holds (account/v1).
import { accountSeedFromHex, accountSeedToHex, generateAccount, seededAccount, wipeSeededAccount } from '@buckitup/pq-client/accountSeed';
import { cardKeyFields, type CardKeyFields } from '@buckitup/pq-client/identity';
import { readAccountSeed, writeAccountKeys, VaultOccupiedError, type VaultEntries } from '@buckitup/pq-client/vault';

export { VaultOccupiedError };

/**
 * The vault's account seed as lowercase hex, once the SDK has checked that it
 * derives every key the vault holds (and `userHash`'s, when given); null for
 * an account created without one. Throws for a seed that is malformed or
 * belongs to other keys.
 */
export const readVaultAccountSeed = async (vault: VaultEntries, expected: { userHash?: string } = {}): Promise<string | null> => {
	// A vault without the entry may be older than the SDK's key checks; it is read as it always was.
	if ((await vault.get('account_seed')) === undefined) return null;
	const seed = await readAccountSeed(vault, expected);
	if (!seed) return null;
	try {
		return accountSeedToHex(seed);
	} finally {
		seed.fill(0);
	}
};

/**
 * Every key of the account `seedHex` derives, with the seed, into `vault`
 * (SDK writeAccountKeys): nothing is written into a vault that holds another
 * account, or this account without its seed (VaultOccupiedError), and a write
 * that stops part way never opens.
 */
export const writeSeededVaultAccount = async (vault: VaultEntries, seedHex: string): Promise<void> => {
	const seed = accountSeedFromHex(seedHex);
	let account: ReturnType<typeof seededAccount> | null = null;
	try {
		account = seededAccount(seed);
		await writeAccountKeys(vault, account);
	} finally {
		seed.fill(0);
		if (account) wipeSeededAccount(account);
	}
};

/**
 * A new account (SDK generateAccount: a random seed and every key derived from
 * it) written with its seed into the empty `vault`, the same way a restored
 * seeded account is. Returns its card's key fields.
 */
export const writeNewVaultAccount = async (vault: VaultEntries): Promise<CardKeyFields> => {
	const account = generateAccount();
	try {
		const card = cardKeyFields(account);
		await writeAccountKeys(vault, account);
		return card;
	} finally {
		wipeSeededAccount(account);
	}
};
