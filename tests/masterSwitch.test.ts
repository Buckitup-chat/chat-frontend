// @vitest-environment jsdom
// Changing the master on this device (task-subaccounts-client.md § Switching
// the master), on the fake server with PRF-locked vaults: Alice's device,
// whose passkey opens Alice, makes Bob — an account added to Alice — its
// master. Each persistence boundary is cut once, as a closed tab cuts it, and
// the next start of the app is checked.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import { prfAuthenticator } from './helpers/prfAuthenticator';
import { installFakeLocks } from './helpers/fakeWebLocks';
import { INTEGRATOR_ENTRY } from './helpers/integratorEntry';
import type { BackupContents } from '@/lib/backupContents';
import type { SetNode } from '@/lib/identitySet/identitySet';
import { MASTER_SWITCH_PREFIX } from '@/lib/identitySet/masterSwitch';

const { server, net, register, startApp, stopAll, newClient } = harness;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

// What the switch opened and asked: every seed read from the passkey, every vault handle made.
const H = vi.hoisted(() => ({ seeds: [] as Uint8Array[], handles: [] as Array<{ id: string; locked: boolean }> }));

vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
// The real lock-key derivation, which reads libsodium from the global scope as the browser build provides it.
vi.mock('@lo-fi/local-data-lock', async () => {
	// @ts-expect-error libsodium-wrappers ships no type declarations
	const sodium = (await import('libsodium-wrappers')).default as { ready: Promise<void> };
	await sodium.ready;
	(globalThis as { sodium?: unknown }).sodium = sodium;
	return { ...(await vi.importActual<object>('@lo-fi/local-data-lock')), removeLocalAccount: async () => {} };
});
vi.mock('vue-router', () => ({ useRoute: () => ({ params: {}, query: {} }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/libs/accountVault', async () => {
	const actual = await vi.importActual<typeof import('@/libs/accountVault')>('@/libs/accountVault');
	const kept = <T extends { vault: { id: string; locked: boolean } }>(made: T) => { H.handles.push(made.vault); return made; };
	return {
		...actual,
		readPasskeySeed: async (...args: Parameters<typeof actual.readPasskeySeed>) => {
			const seed = await actual.readPasskeySeed(...args);
			H.seeds.push(seed);
			return seed;
		},
		createPrfVaultWithSeed: async (...args: Parameters<typeof actual.createPrfVaultWithSeed>) => kept(await actual.createPrfVaultWithSeed(...args)),
		openPrfVault: async (...args: Parameters<typeof actual.openPrfVault>) => {
			const handle = await actual.openPrfVault(...args);
			H.handles.push(handle);
			return handle;
		},
	};
});

const OWNER = 'u_' + 'e'.repeat(128);

const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance();
const stores = async () => ({
	personas: (await import('@/store/personas.store')).usePersonasStore(),
	keyring: (await import('@/store/keyring.store')).useKeyringStore(),
});
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const shape = (nodes: SetNode[]) => nodes.map((n) => [n.kind, n.kind === 'account' ? n.label : n.name, n.depth]);
const listSet = async () => shape(((await (await em()).listSet()) as { nodes: SetNode[] }).nodes);
const backupOf = async (client: Client) => copy(await client.app.store.exportBackup()) as BackupContents;
const registry = (client: Client) => (client.vault.raw.get('pq-vaults-registry') ?? []) as Array<{ user_hash: string; vaultId: string; vaultLock?: string }>;
const lockOf = (client: Client, vaultId: string) => client.vault.raw.get(`pq-vault-lock-${vaultId}`) as { credentialId: string; salt: string } | undefined;
const markers = (client: Client) => [...client.vault.raw.keys()].filter((k) => k.startsWith(MASTER_SWITCH_PREFIX));
const vaultRows = (client: Client) => [...client.vault.raw.keys()].filter((k) => k.startsWith('local-vault-')).sort();
const prompts = (client: Client) => client.passkey!.calls.length;
const never = () => new Promise<void>(() => {});

beforeEach(() => {
	server.reset();
	net.mode = 'online';
	H.seeds.length = 0;
	H.handles.length = 0;
	server.route = (url) => {
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: { user_hash: OWNER } });
		const cards = /\/shapes\?table=user_cards&where=([^&]+)/.exec(url)?.[1];
		if (cards) {
			const hash = /user_hash='([^']+)'/.exec(decodeURIComponent(cards))?.[1];
			const row = hash ? server.table('user_cards').get(hash) : undefined;
			return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
		}
		const storage = /\/shapes\?table=user_storage&where=([^&]+)/.exec(url)?.[1];
		if (storage) {
			const uuid = /uuid='([^']+)'/.exec(decodeURIComponent(storage))?.[1];
			const rows = [...server.table('user_storage').values()].filter((r) => r.uuid === uuid);
			return Response.json([...rows.map((r) => ({ key: `${r.user_hash}|${r.uuid}`, value: r, headers: { operation: 'insert' } })), { headers: { control: 'up-to-date' } }]);
		}
		return undefined;
	};
});
afterEach(() => stopAll());

/**
 * Bob on his own device; Alice on hers, PRF-locked, with Bob added to her
 * keyring. Alice's device ends signed in as Alice, its master.
 */
const world = async () => {
	const B = newClient('Bob');
	await register(B);
	const backupB = await backupOf(B);
	const A = newClient('Alice');
	A.passkey = prfAuthenticator('at-create');
	await register(A, { lock: 'prf' });
	const backupA = await backupOf(A);
	await (await stores()).keyring.addFromBackup(copy(backupB));
	return { A, B, backupA, backupB };
};

/** The app started again on `client`'s device, as after a closed tab: what its start clears, it clears. */
const restart = async (client: Client) => {
	client.vault.hold = undefined;
	await startApp(client);
};

describe('making an added account the master on this device', () => {
	it('opens Bob with the same passkey from now on, after one prompt, and keeps Alice in the set through Bob', async () => {
		const { A, B } = await world();
		const oldVaultId = registry(A)[0].vaultId;
		const oldLock = lockOf(A, oldVaultId)!;
		const asked = prompts(A);

		const outcome = await A.app.store.makeMaster(B.hash);

		expect(outcome).toEqual({ status: 'signed-in' });
		expect(A.passkey!.calls.slice(asked)).toEqual(['get']);
		const manager = await em();
		expect(manager.masterUserHash).toBe(B.hash);
		expect(A.app.store.currentUserHash).toBe(B.hash);
		expect(A.app.store.activeIsMaster).toBe(true);
		// the registry names Bob, on a new vault under the same credential and a new salt
		const [card, ...others] = registry(A);
		expect(others).toEqual([]);
		expect(card).toMatchObject({ user_hash: B.hash, vaultLock: 'prf' });
		expect(card.vaultId).not.toBe(oldVaultId);
		expect(lockOf(A, card.vaultId)).toMatchObject({ credentialId: oldLock.credentialId });
		expect(lockOf(A, card.vaultId)!.salt).not.toBe(oldLock.salt);
		// Alice's old vault, its lock and the change's record are gone
		expect(vaultRows(A)).toEqual([`local-vault-${card.vaultId}`]);
		expect(lockOf(A, oldVaultId)).toBeUndefined();
		expect(markers(A)).toEqual([]);
		// Bob's set leads back to Alice: Bob's keyring holds her
		expect(await listSet()).toEqual([['master', 'Bob', 0], ['account', 'Alice', 1]]);
		// no key outlives the change: the seed is wiped, every vault handle but Bob's open one is locked
		expect(H.seeds).toHaveLength(1);
		expect(H.seeds[0].every((b) => b === 0)).toBe(true);
		expect(H.handles.filter((h) => !h.locked).map((h) => h.id)).toEqual([card.vaultId]);
	});

	it('keeps an account another frontend of this origin put on the device\'s list while the change ran', async () => {
		const { A, B } = await world();
		A.vault.hold = (op, key) => {
			if (op === 'set' && key.startsWith(MASTER_SWITCH_PREFIX)) A.vault.raw.set('pq-vaults-registry', [...registry(A), INTEGRATOR_ENTRY]);
		};
		// with the browser's locks: the change holds 'pq-restore', and its own writes of the list do not ask for it again
		const restoreLocks = installFakeLocks({ waitLimitMs: 5_000 });
		try {
			expect(await A.app.store.makeMaster(B.hash)).toEqual({ status: 'signed-in' });
		} finally {
			restoreLocks();
		}

		expect(registry(A).map((c) => c.user_hash)).toEqual([B.hash, INTEGRATOR_ENTRY.user_hash]);
		expect(registry(A)[1]).toEqual(INTEGRATOR_ENTRY);
	});

	it('is not committed when the entry no longer names the old master\'s vault, and its new vault is cleared', async () => {
		const { A, B } = await world();
		const before = vaultRows(A);
		A.vault.hold = (op, key) => {
			if (op === 'set' && key.startsWith(MASTER_SWITCH_PREFIX)) {
				A.vault.raw.set('pq-vaults-registry', registry(A).map((c) => (c.user_hash === A.hash ? { ...c, vaultId: 'vault-set-elsewhere' } : c)));
			}
		};
		await expect(A.app.store.makeMaster(B.hash)).rejects.toThrow('The account vault changed while the change was made.');
		expect(registry(A).map((c) => [c.user_hash, c.vaultId])).toEqual([[A.hash, 'vault-set-elsewhere']]);
		expect(vaultRows(A)).toEqual(before);
		expect(markers(A)).toEqual([]);
	});

	it('signs in to Bob after a reload with one prompt, and Alice is one switch away', async () => {
		const { A, B } = await world();
		await A.app.store.makeMaster(B.hash);
		await restart(A);
		const asked = prompts(A);
		await A.app.store.login(B.hash);
		expect(A.passkey!.calls.slice(asked)).toEqual(['get']);
		expect((await em()).masterUserHash).toBe(B.hash);
		expect(await listSet()).toEqual([['master', 'Bob', 0], ['account', 'Alice', 1]]);
		await A.app.store.activateSetIdentity(A.hash);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		expect(prompts(A)).toBe(asked + 1);
	});

	it('leaves other devices on their own master, and Alice\'s backup restores her, with her set, anywhere', async () => {
		const { A, B, backupA } = await world();
		const phone = newClient('Alice phone');
		await startApp(phone);
		await phone.app.store.importBackup(copy(backupA), { lock: 'legacy' } as never);

		await startApp(A);
		await A.app.store.login(A.hash);
		await A.app.store.makeMaster(B.hash);

		// the phone signs in to Alice as before, and still reaches Bob
		await startApp(phone);
		await phone.app.store.login(A.hash);
		expect((await em()).masterUserHash).toBe(A.hash);
		expect(await listSet()).toEqual([['master', 'Alice', 0], ['account', 'Bob', 1]]);

		// the backup made before the change restores Alice on a clean device
		const fresh = newClient('Alice again');
		await startApp(fresh);
		expect(await fresh.app.store.importBackup(copy(backupA), { lock: 'legacy' } as never)).toMatchObject({ status: 'active', userHash: A.hash });
		expect(await listSet()).toEqual([['master', 'Alice', 0], ['account', 'Bob', 1]]);
	});
});

describe('two devices with different masters, as the change of master leaves them', () => {
	it('each sees what the other adds later, through the other master: Alice\'s phone through Bob, Bob\'s device through Alice', async () => {
		const { A, B, backupA } = await world();
		// Alice's phone: Alice, restored from her file, stays its master
		const phone = newClient('Alice phone');
		await startApp(phone);
		await phone.app.store.importBackup(copy(backupA), { lock: 'legacy' } as never);
		// Alice's own device makes Bob its master: Bob's keyring gets Alice
		await startApp(A);
		await A.app.store.login(A.hash);
		await A.app.store.makeMaster(B.hash);
		expect(await listSet()).toEqual([['master', 'Bob', 0], ['account', 'Alice', 1]]);

		// the phone adds Carol to Alice
		const C = newClient('Carol');
		await register(C);
		const backupC = await backupOf(C);
		await startApp(phone);
		await phone.app.store.login(A.hash);
		await (await stores()).keyring.addFromBackup(copy(backupC));
		expect(await listSet()).toEqual([['master', 'Alice', 0], ['account', 'Bob', 1], ['account', 'Carol', 1]]);

		// the other device, its master Bob, reaches Carol through Alice
		await restart(A);
		await A.app.store.login(B.hash);
		expect(await listSet()).toEqual([['master', 'Bob', 0], ['account', 'Alice', 1], ['account', 'Carol', 2]]);

		// it adds Dave to Bob; the phone reaches Dave through Bob
		const D = newClient('Dave');
		await register(D);
		const backupD = await backupOf(D);
		await restart(A);
		await A.app.store.login(B.hash);
		await (await stores()).keyring.addFromBackup(copy(backupD));
		await startApp(phone);
		await phone.app.store.login(A.hash);
		expect(await listSet()).toEqual([['master', 'Alice', 0], ['account', 'Bob', 1], ['account', 'Carol', 1], ['account', 'Dave', 2]]);
		// and opens him from there
		await phone.app.store.activateSetIdentity(D.hash);
		expect(phone.app.store.currentUserHash).toBe(D.hash);
	});
});

// An import is one-way (task-subaccounts-client.md § Acceptance, D2): no change of master, no path back.
describe('two devices with different masters, after an import only', () => {
	it('Alice adds Bob from his file: Bob\'s keyring does not get Alice, and Bob\'s own device sees nothing of her set', async () => {
		// Bob on his own device, its master; Alice adds him from his file on hers
		const { A, B } = await world();
		const C = newClient('Carol');
		await register(C);
		const backupC = await backupOf(C);
		const D = newClient('Dave');
		await register(D);
		const backupD = await backupOf(D);

		// Alice's device adds Carol to Alice afterwards
		await restart(A);
		await A.app.store.login(A.hash);
		await (await stores()).keyring.addFromBackup(copy(backupC));

		// Bob's device, which never switched, adds Dave to Bob
		await startApp(B);
		await B.app.store.login(B.hash);
		await (await stores()).keyring.addFromBackup(copy(backupD));
		// Bob's keyring, as Bob's device reads and verifies it from the server: Dave, and no Alice
		const bobKeyring = (await (await em()).loadSlotJson('keyring', { strict: true })) as { entries?: Record<string, unknown> } | null;
		expect(Object.keys(bobKeyring?.entries ?? {})).toEqual([D.hash]);
		// its set: Bob and Dave, nothing of Alice or Carol
		expect(await listSet()).toEqual([['master', 'Bob', 0], ['account', 'Dave', 1]]);

		// Alice's device reaches Bob and his set: Dave through Bob
		await restart(A);
		await A.app.store.login(A.hash);
		expect(await listSet()).toEqual([['master', 'Alice', 0], ['account', 'Bob', 1], ['account', 'Carol', 1], ['account', 'Dave', 2]]);
		await A.app.store.activateSetIdentity(D.hash);
		expect(A.app.store.currentUserHash).toBe(D.hash);
	});
});

describe('a change of master stopped part way', () => {
	it('before Alice is on the server in Bob\'s keyring: nothing changes here, and no passkey is asked', async () => {
		const { A, B } = await world();
		const before = { registry: registry(A), rows: vaultRows(A) };
		const asked = prompts(A);
		server.reject = (relation, row) => (relation === 'user_storage' && row.user_hash === B.hash
			? { status: 'error', error: 'validation_failed', details: { value_b64: ['is invalid'] }, permanent422: true } as never
			: null);

		await expect(A.app.store.makeMaster(B.hash)).rejects.toThrow();

		// it stopped where it was cut: the server refused Bob's keyring write
		expect(server.posts.some((p) => p.relation === 'user_storage' && p.row.user_hash === B.hash && p.result.status === 'error')).toBe(true);
		expect(prompts(A)).toBe(asked);
		expect(registry(A)).toEqual(before.registry);
		expect(vaultRows(A)).toEqual(before.rows);
		expect(markers(A)).toEqual([]);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		expect(A.app.store.activeIsMaster).toBe(true);
	});

	it('at the passkey prompt: dismissed, the new vault is never made and Alice stays the master', async () => {
		const { A, B } = await world();
		const before = { registry: registry(A), rows: vaultRows(A) };
		A.passkey!.refuseNext();

		await expect(A.app.store.makeMaster(B.hash)).rejects.toThrow(/cancelled/);

		expect(registry(A)).toEqual(before.registry);
		expect(vaultRows(A)).toEqual(before.rows);
		expect(markers(A)).toEqual([]);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		expect(A.app.store.activeIsMaster).toBe(true);
	});

	it('after the path back, before the record: the next start finds Alice\'s device as it was, Bob leading to her', async () => {
		const { A, B } = await world();
		const before = { registry: registry(A), rows: vaultRows(A) };
		let reached = false;
		A.vault.hold = (op, key) => {
			if (op === 'set' && key.startsWith(MASTER_SWITCH_PREFIX)) { reached = true; return never(); }
		};
		void A.app.store.makeMaster(B.hash);
		await vi.waitFor(() => expect(reached).toBe(true), { timeout: 60_000, interval: 20 });

		await restart(A);
		expect(registry(A)).toEqual(before.registry);
		expect(vaultRows(A)).toEqual(before.rows);
		await A.app.store.login(A.hash);
		expect((await em()).masterUserHash).toBe(A.hash);
		// from Bob, Alice is reached now: the one thing the stopped change left
		await A.app.store.activateSetIdentity(B.hash);
		await A.app.store.returnToMaster();
		expect(await listSet()).toEqual([['master', 'Alice', 0], ['account', 'Bob', 1]]);
	});

	it('with the new vault made, before the registry names it: the next start clears that vault and Alice signs in', async () => {
		const { A, B } = await world();
		const before = { registry: registry(A), rows: vaultRows(A) };
		let reached = false;
		A.vault.hold = (op, key) => {
			if (op === 'set' && key === 'pq-vaults-registry') { reached = true; return never(); }
		};
		void A.app.store.makeMaster(B.hash);
		await vi.waitFor(() => expect(reached).toBe(true), { timeout: 60_000, interval: 20 });
		// the new vault and the record are on disk; the registry has not moved
		expect(vaultRows(A)).toHaveLength(2);
		expect(markers(A)).toHaveLength(1);

		await restart(A);
		expect(markers(A)).toEqual([]);
		expect(vaultRows(A)).toEqual(before.rows);
		expect(registry(A)).toEqual(before.registry);
		await A.app.store.login(A.hash);
		expect((await em()).masterUserHash).toBe(A.hash);
	});

	it('after the registry names Bob, before Alice\'s vault is cleared: the next start clears it and Bob signs in', async () => {
		const { A, B } = await world();
		const oldVaultId = registry(A)[0].vaultId;
		let reached = false;
		A.vault.hold = (op, key) => {
			if (op === 'remove' && key === `local-vault-${oldVaultId}`) { reached = true; return never(); }
		};
		void A.app.store.makeMaster(B.hash);
		await vi.waitFor(() => expect(reached).toBe(true), { timeout: 60_000, interval: 20 });
		expect(registry(A).map((c) => c.user_hash)).toEqual([B.hash]);
		expect(markers(A)).toHaveLength(1);

		await restart(A);
		expect(markers(A)).toEqual([]);
		expect(vaultRows(A)).toEqual([`local-vault-${registry(A)[0].vaultId}`]);
		expect(lockOf(A, oldVaultId)).toBeUndefined();
		await A.app.store.login(B.hash);
		expect((await em()).masterUserHash).toBe(B.hash);
		expect(await listSet()).toEqual([['master', 'Bob', 0], ['account', 'Alice', 1]]);
	});
});

describe('what cannot become the master', () => {
	// A persona kept in a keyring with its keys can be made the master, and
	// one only listed cannot: personaMaster.test.ts.

	it('an account that signs in on this device with a vault of its own', async () => {
		const { A, B, backupB } = await world();
		await A.app.store.logout();
		await A.app.store.importBackup(copy(backupB), { lock: 'legacy' } as never);
		await A.app.store.logout();
		await A.app.store.login(A.hash);
		await expect(A.app.store.makeMaster(B.hash)).rejects.toMatchObject({ code: 'local' });
	});

	it('anything, from a master locked the older way', async () => {
		const B = newClient('Bob');
		await register(B);
		const backupB = await backupOf(B);
		const C = newClient('Carol');
		await register(C);
		await (await stores()).keyring.addFromBackup(copy(backupB));
		await expect(C.app.store.makeMaster(B.hash)).rejects.toMatchObject({ code: 'lock' });
	});
});
