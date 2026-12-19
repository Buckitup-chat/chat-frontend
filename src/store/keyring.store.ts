// The master's added accounts as the switcher shows them (task-subaccounts-
// client.md § Added accounts, § UI): labels, names, servers and what keeps an
// entry from opening — never a key (lib/keyring KeyringView). Read while the
// master is active and kept while another identity is; dropped when the
// master changes or the session ends.
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { EncryptionManagerPQ } from '@/libs/EncryptionManagerPQ';
import { userPQStore } from '@/store/userPQ.store';
import type { BackupContents } from '@/lib/backupContents';
import type { KeyringView } from '@/lib/keyring/keyring';

export type KeyringState = 'idle' | 'loading' | 'listed' | 'unavailable' | 'error';

type Added = KeyringView & { slot: string };
type Manager = {
	listKeyring(): Promise<{ state: 'listed' | 'unavailable'; accounts: KeyringView[] }>;
	addToKeyring(contents: BackupContents, opts: { server?: string; label?: string }): Promise<Added>;
	addLocalAccount(userHash: string, opts: { label?: string }): Promise<Added>;
	beginKeyringImport(): { add(contents: BackupContents, opts: { server?: string; label?: string }): Promise<Added> };
};

/** An addition begun in one master session; `add` refuses once that session has ended. */
export interface KeyringImport {
	add(contents: BackupContents, opts?: { server?: string; label?: string }): Promise<Added>;
}

export const useKeyringStore = defineStore('keyring', () => {
	const $userPQ = userPQStore();
	const em = () => EncryptionManagerPQ.getInstance() as unknown as Manager;

	const accounts = ref<KeyringView[]>([]);
	const state = ref<KeyringState>('idle');
	const error = ref<string | null>(null);
	let loadedFor: string | null = null;
	let generation = 0;

	const sorted = computed(() => [...accounts.value].sort((a, b) => a.added_at - b.added_at || a.label.localeCompare(b.label)));
	const byHash = (userHash: string | null | undefined) => accounts.value.find((a) => a.userHash === userHash) ?? null;

	const reset = () => {
		generation++;
		accounts.value = [];
		state.value = 'idle';
		error.value = null;
		loadedFor = null;
	};

	const load = async () => {
		const master = $userPQ.masterUserHash;
		if (!master || !$userPQ.activeIsMaster) return;
		const at = generation;
		state.value = 'loading';
		error.value = null;
		try {
			const listed = await em().listKeyring();
			if (at !== generation || $userPQ.masterUserHash !== master) return;
			accounts.value = listed.accounts;
			state.value = listed.state;
			loadedFor = master;
		} catch (e) {
			if (at !== generation || $userPQ.masterUserHash !== master) return;
			state.value = 'error';
			error.value = (e as Error)?.message ?? String(e);
		}
	};

	const put = (added: Added) => {
		const view: KeyringView = {
			userHash: added.userHash, label: added.label, name: added.name, server: added.server, added_at: added.added_at,
			...(added.noGuardianKeys ? { noGuardianKeys: true } : {}),
		};
		accounts.value = [...accounts.value.filter((a) => a.userHash !== view.userHash), view];
	};

	/** Adds an account from a backup's contents; the one path every source takes (EncryptionManagerPQ.addToKeyring). */
	const addFromBackup = async (contents: BackupContents, opts: { server?: string; label?: string } = {}) => {
		const master = $userPQ.masterUserHash;
		const added = await em().addToKeyring(contents, opts);
		if ($userPQ.masterUserHash === master) put(added);
		return added;
	};

	/**
	 * Begins an addition whose contents arrive later (a backup file being read,
	 * its password typed, decrypted): bound to the master's session now, so a
	 * result that arrives after a logout, a switch or a sign-in again is refused.
	 */
	const beginImport = (): KeyringImport => {
		const master = $userPQ.masterUserHash;
		const importing = em().beginKeyringImport();
		return {
			add: async (contents, opts = {}) => {
				const added = await importing.add(contents, opts);
				if ($userPQ.masterUserHash === master) put(added);
				return added;
			},
		};
	};

	/** Adds another account of this device: its own vault opens with its own passkey, then it is added as a backup would be, in the session it began in. */
	const addLocal = async (userHash: string, opts: { label?: string } = {}) => {
		const master = $userPQ.masterUserHash;
		const added = await em().addLocalAccount(userHash, opts);
		if ($userPQ.masterUserHash === master) put(added);
		return added;
	};

	const activate = (account: KeyringView) => $userPQ.activateKeyringAccount(account.userHash);

	watch([() => $userPQ.masterUserHash, () => $userPQ.activeIsMaster], ([master, isMaster], [previousMaster]) => {
		if (master !== previousMaster && master !== loadedFor) reset();
		if (isMaster && master !== loadedFor && state.value !== 'loading') void load();
	}, { immediate: true });

	return { accounts: sorted, state, error, byHash, load, addFromBackup, beginImport, addLocal, activate, reset };
});
