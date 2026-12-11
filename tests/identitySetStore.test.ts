// @vitest-environment jsdom
// The set's store: reads never overlap, a change met during a read gets a read
// of its own after it, and a set read in part is read again on retry or when
// the device comes back online. Each read is a promise the test settles.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick, reactive } from 'vue';
import type { SetNode } from '@/lib/identitySet/identitySet';

const MASTER = 'u_' + 'a'.repeat(128);
const BOB = 'u_' + 'b'.repeat(128);
const CAROL = 'u_' + 'c'.repeat(128);

type Walk = { nodes: SetNode[]; complete: boolean };
const reads: { resolve: (walk: Walk) => void; reject: (e: unknown) => void }[] = [];
const listSet = vi.fn(() => new Promise<Walk>((resolve, reject) => { reads.push({ resolve, reject }); }));
vi.mock('@/libs/EncryptionManagerPQ', () => ({ EncryptionManagerPQ: { getInstance: () => ({ listSet }) } }));

const userPQ = reactive({ masterUserHash: MASTER as string | null, activeIsMaster: true, activateSetIdentity: vi.fn() });
vi.mock('@/store/userPQ.store', () => ({ userPQStore: () => userPQ }));
const personas = reactive({ personas: [] as { index: number; name: string; hidden?: boolean }[] });
vi.mock('@/store/personas.store', () => ({ usePersonasStore: () => personas }));
const keyring = reactive({ accounts: [] as { userHash: string }[] });
vi.mock('@/store/keyring.store', () => ({ useKeyringStore: () => keyring }));

const { useIdentitySetStore } = await import('@/store/identitySet.store');

const master: SetNode = { kind: 'master', userHash: MASTER, name: 'Alice', depth: 0 };
const account = (userHash: string, label: string): SetNode =>
	({ kind: 'account', userHash, label, name: label, server: 'https://here.example', owner: MASTER, added_at: 1, depth: 1 });
const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); await nextTick(); };
const hashes = (store: { nodes: SetNode[] }) => store.nodes.map((n) => n.userHash);

afterEach(() => useIdentitySetStore().$dispose());
beforeEach(() => {
	setActivePinia(createPinia());
	reads.length = 0;
	listSet.mockClear();
	userPQ.masterUserHash = MASTER;
	userPQ.activeIsMaster = true;
	personas.personas = [];
	keyring.accounts = [];
});

describe('the set\'s store', () => {
	it('reads again after a read in flight when the master\'s keyring changed meanwhile, and keeps the newer result', async () => {
		const set = useIdentitySetStore();
		await settle();
		// the first read (on mount) is in flight; Bob is added meanwhile
		expect(listSet).toHaveBeenCalledTimes(1);
		expect(set.state).toBe('loading');
		keyring.accounts = [{ userHash: BOB }];
		await settle();
		// no second read runs alongside the first
		expect(listSet).toHaveBeenCalledTimes(1);

		reads[0].resolve({ nodes: [master], complete: true });
		await settle();
		// the older result does not end the matter: the change gets a read of its own
		expect(listSet).toHaveBeenCalledTimes(2);
		expect(set.state).toBe('loading');
		reads[1].resolve({ nodes: [master, account(BOB, 'Bob')], complete: true });
		await settle();
		expect(set.state).toBe('listed');
		expect(hashes(set)).toEqual([MASTER, BOB]);
	});

	it('folds several changes met during one read into one read after it', async () => {
		const set = useIdentitySetStore();
		await settle();
		keyring.accounts = [{ userHash: BOB }];
		await settle();
		personas.personas = [{ index: 0, name: 'Alice at work' }];
		await settle();
		keyring.accounts = [{ userHash: BOB }, { userHash: CAROL }];
		await settle();
		reads[0].resolve({ nodes: [master], complete: true });
		await settle();
		reads[1].resolve({ nodes: [master, account(BOB, 'Bob'), account(CAROL, 'Carol')], complete: true });
		await settle();
		expect(listSet).toHaveBeenCalledTimes(2);
		expect(hashes(set)).toEqual([MASTER, BOB, CAROL]);
	});

	it('a load awaited during a read settles only once the latest read has', async () => {
		const set = useIdentitySetStore();
		await settle();
		let settled = false;
		void set.load().then(() => { settled = true; });
		reads[0].resolve({ nodes: [master], complete: true });
		await settle();
		expect(settled).toBe(false);
		reads[1].resolve({ nodes: [master, account(BOB, 'Bob')], complete: true });
		await settle();
		expect(settled).toBe(true);
		expect(hashes(set)).toEqual([MASTER, BOB]);
	});

	it('drops a read of a master that is no longer the master', async () => {
		const set = useIdentitySetStore();
		await settle();
		userPQ.masterUserHash = 'u_' + 'f'.repeat(128);
		await settle();
		reads[0].resolve({ nodes: [master, account(BOB, 'Bob')], complete: true });
		await settle();
		expect(set.nodes).toEqual([]);
		expect(set.state).not.toBe('listed');
	});

	it('reads an incomplete set again on retry, and lists it whole once its accounts can be read', async () => {
		const set = useIdentitySetStore();
		await settle();
		reads[0].resolve({ nodes: [master, { ...account(BOB, 'Bob'), unavailable: 'Bob cannot be read now' } as SetNode], complete: false });
		await settle();
		expect(set.state).toBe('incomplete');

		void set.retry();
		await settle();
		expect(listSet).toHaveBeenCalledTimes(2);
		reads[1].resolve({ nodes: [master, account(BOB, 'Bob'), account(CAROL, 'Carol')], complete: true });
		await settle();
		expect(set.state).toBe('listed');
		expect(hashes(set)).toEqual([MASTER, BOB, CAROL]);
		// a whole set is not read again by retry
		await set.retry();
		expect(listSet).toHaveBeenCalledTimes(2);
	});

	it('reads a set that failed offline again when the device comes back online', async () => {
		const set = useIdentitySetStore();
		await settle();
		reads[0].reject(new TypeError('Failed to fetch'));
		await settle();
		expect(set.state).toBe('error');

		window.dispatchEvent(new Event('online'));
		await settle();
		expect(listSet).toHaveBeenCalledTimes(2);
		reads[1].resolve({ nodes: [master, account(BOB, 'Bob')], complete: true });
		await settle();
		expect(set.state).toBe('listed');
		expect(set.error).toBeNull();
	});
});
