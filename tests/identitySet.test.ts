// @vitest-environment jsdom
// The person's set on the fake server (task-subaccounts-client.md § The
// person's set): each account builds its own personas and keyring on its own
// device, and the master walks them under each account's own keys, along the
// keyring's direction only. Reads of another account's slots are the public
// one-shot reads; the walk keeps no key past itself.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import type { BackupContents } from '@/lib/backupContents';
import type { SetNode } from '@/lib/identitySet/identitySet';

const { server, net, register, startApp, stopAll, newClient } = harness;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('vue-router', () => ({ useRoute: () => ({ params: {}, query: {} }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const OWNER = 'u_' + 'e'.repeat(128);
// Storage rows of these accounts get no answer to a one-shot read.
const unreadable = new Set<string>();

const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance();
const stores = async () => ({
	personas: (await import('@/store/personas.store')).usePersonasStore(),
	keyring: (await import('@/store/keyring.store')).useKeyringStore(),
	set: (await import('@/store/identitySet.store')).useIdentitySetStore(),
});
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const listSet = async () => (await (await em()).listSet()) as { nodes: SetNode[]; complete: boolean };
const shape = (nodes: SetNode[]) => nodes.map((n) => [n.kind, n.kind === 'account' ? n.label : n.name, n.depth]);
// Bob's own set: within an account, its personas are listed before its keyring.
const BOBS_SET = [['master', 'Bob', 0], ['persona', 'Bob at work', 1], ['account', 'Carol', 1]];

/** The client's account as master on its own device. */
const asMaster = async (client: Client) => {
	await startApp(client);
	await client.app.store.login(client.hash);
};
const backupOf = async (client: Client) => copy(await client.app.store.exportBackup()) as BackupContents;

beforeEach(() => {
	server.reset();
	net.mode = 'online';
	unreadable.clear();
	server.route = (url) => {
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: { user_hash: OWNER } });
		const cards = /\/shapes\?table=user_cards&where=([^&]+)/.exec(url)?.[1];
		if (cards) {
			const hash = /user_hash='([^']+)'/.exec(decodeURIComponent(cards))?.[1];
			const row = hash ? server.table('user_cards').get(hash) : undefined;
			return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
		}
		// a one-shot read of storage rows by address, as the public may read them
		const storage = /\/shapes\?table=user_storage&where=([^&]+)/.exec(url)?.[1];
		if (storage) {
			const uuid = /uuid='([^']+)'/.exec(decodeURIComponent(storage))?.[1];
			const rows = [...server.table('user_storage').values()].filter((r) => r.uuid === uuid);
			if (rows.some((r) => unreadable.has(r.user_hash))) throw new TypeError('Failed to fetch');
			return Response.json([...rows.map((r) => ({ key: `${r.user_hash}|${r.uuid}`, value: r, headers: { operation: 'insert' } })), { headers: { control: 'up-to-date' } }]);
		}
		return undefined;
	};
});
afterEach(() => stopAll());

/**
 * Carol; Bob, who has a persona and added Carol; Alice, who added Carol and
 * then Bob: Carol is reached by two paths. (Carol first: once Bob is in
 * Alice's set, adding Carol directly is refused as already there.)
 * `carolAddsAlice` gives Carol a path back to Alice, closing a cycle.
 */
const world = async ({ carolAddsAlice = false } = {}) => {
	const A = newClient('Alice');
	await register(A);
	const backupA = await backupOf(A);
	const C = newClient('Carol');
	await register(C);
	if (carolAddsAlice) await (await stores()).keyring.addFromBackup(copy(backupA));
	const backupC = await backupOf(C);
	const B = newClient('Bob');
	await register(B);
	await (await stores()).personas.create('Bob at work');
	await (await stores()).keyring.addFromBackup(copy(backupC));
	const backupB = await backupOf(B);
	await asMaster(A);
	const { keyring } = await stores();
	await keyring.addFromBackup(copy(backupC));
	await keyring.addFromBackup(copy(backupB));
	return { A, B, C, backupA, backupB, backupC };
};

describe('the person\'s set', () => {
	it('lists the master\'s accounts and what each leads to, each identity once, under each account\'s own keys', async () => {
		const { A, B, C } = await world();
		const walk = await listSet();
		expect(walk.complete).toBe(true);
		expect(shape(walk.nodes)).toEqual([
			['master', 'Alice', 0],
			['account', 'Carol', 1],
			['account', 'Bob', 1],
			['persona', 'Bob at work', 2],
		]);
		// Carol is listed once, where the shorter path meets her: Alice's own keyring
		expect(walk.nodes.filter((n) => n.userHash === C.hash)).toEqual([expect.objectContaining({ owner: A.hash, depth: 1 })]);
		expect(walk.nodes.find((n) => n.kind === 'persona')).toMatchObject({ owner: B.hash });
		// no key reaches what the switcher holds
		expect(JSON.stringify(walk.nodes)).not.toMatch(/skey|meta_seed/);
	});

	it('follows the keyring\'s direction: Bob, added by Alice, has no path back to her', async () => {
		const { A, B } = await world();
		await asMaster(B);
		const walk = await listSet();
		expect(shape(walk.nodes)).toEqual(BOBS_SET);
		expect(walk.nodes.some((n) => n.userHash === A.hash)).toBe(false);
	});

	it('ends a cycle at the identity already met', async () => {
		const { A, B } = await world({ carolAddsAlice: true });
		const walk = await listSet();
		expect(walk.nodes.filter((n) => n.userHash === A.hash)).toHaveLength(1);
		expect(walk.nodes.map((n) => n.userHash).sort()).toEqual([...new Set(walk.nodes.map((n) => n.userHash))].sort());
		// from Bob, the cycle leads to Alice through Carol, and stops there
		await asMaster(B);
		const fromBob = await listSet();
		expect(shape(fromBob.nodes)).toEqual([
			...BOBS_SET, ['account', 'Alice', 2],
		]);
	});

	it('marks an account it cannot read, lists the rest, and says the set is incomplete', async () => {
		const { B } = await world();
		unreadable.add(B.hash);
		const walk = await listSet();
		expect(walk.complete).toBe(false);
		expect(walk.nodes.find((n) => n.userHash === B.hash)).toMatchObject({ unavailable: expect.stringMatching(/cannot be read/) });
		// what Bob leads to is not listed; Carol still is, through Alice's own keyring
		expect(shape(walk.nodes)).toEqual([['master', 'Alice', 0], ['account', 'Carol', 1], ['account', 'Bob', 1]]);
	});

	it('opens an identity reached through another account, with the one session\'s keys only', async () => {
		const { B } = await world();
		const { set } = await stores();
		await vi.waitFor(() => expect(set.state).toBe('listed'), { timeout: 30_000, interval: 50 });
		const persona = set.nodes.find((n) => n.kind === 'persona')!;
		await set.activate(persona);
		expect((await em()).activeIdentity?.name).toBe('Bob at work');
		// from there, straight to another identity of the set
		await set.activate(set.nodes.find((n) => n.userHash === B.hash)!);
		expect((await em()).activeIdentity?.user_hash).toBe(B.hash);
	});

	it('detaches an added account: it and what only it led to leave the set; its own account is untouched', async () => {
		const { B, C } = await world();
		const { set } = await stores();
		await set.load();
		await set.detach(B.hash);
		expect(shape(set.nodes)).toEqual([['master', 'Alice', 0], ['account', 'Carol', 1]]);
		expect((await (await em()).listKeyring()).accounts.map((a: { userHash: string }) => a.userHash)).toEqual([C.hash]);
		// Bob signs in on his own device as before, with his persona and Carol
		await asMaster(B);
		expect(shape((await listSet()).nodes)).toEqual(BOBS_SET);
	});

	it('exports an added account as a backup that restores it on its own elsewhere', async () => {
		const { B } = await world();
		const exported = copy(await (await em()).exportKeyringAccount(B.hash)) as BackupContents;
		const { checkAccount } = await import('@/lib/keyring/keyring');
		expect(checkAccount(exported as never)).toMatchObject({ ok: true });
		const elsewhere = newClient('Bob elsewhere');
		await startApp(elsewhere);
		const result = await elsewhere.app.store.importBackup(exported, { lock: 'legacy' } as never);
		expect(result).toMatchObject({ status: 'active', userHash: B.hash });
		// restored, Bob leads to what he always did
		expect(shape((await listSet()).nodes)).toEqual(BOBS_SET);
	});

	it('comes back whole on another device from a backup of the master', async () => {
		await world();
		const before = shape((await listSet()).nodes);
		// a backup of Alice: her keys; the set comes back through her User Storage, as on any device
		const latest = copy(await (await import('@/store/userPQ.store')).userPQStore().exportBackup()) as BackupContents;
		const device = newClient('Alice again');
		await startApp(device);
		await device.app.store.importBackup(latest, { lock: 'legacy' } as never);
		expect(shape((await listSet()).nodes)).toEqual(before);
	});
});
