// The person's set as the switcher and Backup Center show it (task-subaccounts-
// client.md § The person's set, § Backups, § UI): SetNodes, never a key. Read
// while the master is active and kept while another identity is; dropped when
// the master changes or the session ends.
import { defineStore } from 'pinia';
import { computed, onScopeDispose, ref, watch } from 'vue';
import { EncryptionManagerPQ } from '@/libs/EncryptionManagerPQ';
import { userPQStore } from '@/store/userPQ.store';
import { usePersonasStore } from '@/store/personas.store';
import { useKeyringStore } from '@/store/keyring.store';
import type { SetNode } from '@/lib/identitySet/identitySet';
import type { BackupContents } from '@/lib/backupContents';

/** idle; loading; listed (whole); incomplete (a branch could not be read); error. */
export type SetState = 'idle' | 'loading' | 'listed' | 'incomplete' | 'error';

type Manager = {
	listSet(): Promise<{ nodes: SetNode[]; complete: boolean }>;
	detachKeyringAccount(userHash: string): Promise<{ userHash: string; slot: string }>;
	exportKeyringAccount(userHash: string): Promise<BackupContents>;
};

export const useIdentitySetStore = defineStore('identitySet', () => {
	const $userPQ = userPQStore();
	const em = () => EncryptionManagerPQ.getInstance() as unknown as Manager;

	const nodes = ref<SetNode[]>([]);
	const state = ref<SetState>('idle');
	const error = ref<string | null>(null);
	let loadedFor: string | null = null;
	let generation = 0;
	// One read at a time; a change asked for while one runs gets a read of its own once it settles.
	let running: Promise<void> | null = null;
	let readAgain = false;

	const byHash = (userHash: string | null | undefined) => nodes.value.find((n) => n.userHash === userHash) ?? null;
	/** Identities reached through another account than the master: the master's own are listed in their own sections. */
	const reachedFurther = computed(() => nodes.value.filter((n): n is Exclude<SetNode, { kind: 'master' }> => n.kind !== 'master' && n.depth > 1));
	/** What comes back with the master's account: every identity of the set that opens, the master aside. */
	const recoverable = computed(() => nodes.value.filter((n) => n.kind !== 'master' && !(n.kind === 'account' && n.damaged)).length);
	const masterOnly = computed(() => state.value === 'listed' && nodes.value.length === 1);

	const reset = () => {
		generation++;
		readAgain = false;
		nodes.value = [];
		state.value = 'idle';
		error.value = null;
		loadedFor = null;
	};

	const readOnce = async () => {
		const master = $userPQ.masterUserHash;
		if (!master || !$userPQ.activeIsMaster) return;
		const at = generation;
		state.value = 'loading';
		error.value = null;
		try {
			const walk = await em().listSet();
			if (at !== generation || $userPQ.masterUserHash !== master) return;
			nodes.value = walk.nodes;
			state.value = walk.complete ? 'listed' : 'incomplete';
			loadedFor = master;
		} catch (e) {
			if (at !== generation || $userPQ.masterUserHash !== master) return;
			state.value = 'error';
			error.value = (e as Error)?.message ?? String(e);
		}
	};

	/**
	 * Reads the set. Called while a read runs, it reads once more after that
	 * one settles, so the last change asked for is the one listed; reads never
	 * overlap, so an older result cannot land over a newer one. The promise
	 * settles when no read is left to do.
	 */
	const load = (): Promise<void> => {
		if (running) {
			readAgain = true;
			return running;
		}
		running = (async () => {
			try {
				do {
					readAgain = false;
					await readOnce();
				} while (readAgain);
			} finally {
				running = null;
			}
		})();
		return running;
	};

	/** Reads again a set that could not be read whole: offline, or an account unreadable for now. */
	const retry = () => (state.value === 'incomplete' || state.value === 'error' ? load() : Promise.resolve());

	const activate = (node: SetNode) => $userPQ.activateSetIdentity(node.userHash);

	/** Detaches an added account of the master; the set is read again, since what it led to may go with it. */
	const detach = async (userHash: string) => {
		const result = await em().detachKeyringAccount(userHash);
		await load();
		return result;
	};

	const exportAccount = (userHash: string) => em().exportKeyringAccount(userHash);

	// The master's own personas and added accounts changed (created, renamed, added): what the set holds did too.
	const personas = usePersonasStore();
	const keyring = useKeyringStore();
	watch(() => [
		personas.personas.map((p) => `${p.userHash}:${p.name}:${p.hidden ? 1 : 0}`).join(),
		keyring.accounts.map((a) => a.userHash).join(),
	], () => {
		if ($userPQ.activeIsMaster && (loadedFor || running)) void load();
	});
	watch([() => $userPQ.masterUserHash, () => $userPQ.activeIsMaster], ([master, isMaster], [previousMaster]) => {
		if (master !== previousMaster && master !== loadedFor) reset();
		if (isMaster && master !== loadedFor && state.value !== 'loading') void load();
	}, { immediate: true });
	// Back online: a set that could not be read whole is read again.
	const onOnline = () => { if ($userPQ.activeIsMaster) void retry(); };
	if (typeof window !== 'undefined') {
		window.addEventListener('online', onOnline);
		onScopeDispose(() => window.removeEventListener('online', onOnline));
	}

	return { nodes, state, error, byHash, reachedFurther, recoverable, masterOnly, load, retry, activate, detach, exportAccount, reset };
});
