// @vitest-environment jsdom
// Acting as another identity of the person's set without another passkey
// (task-subaccounts-client.md § Activating an identity): the session becomes
// the identity's as a sign-in to it alone would, the master's vault stays
// open, and returning reads the master's keys from it. Every row written
// meanwhile is the identity's, proven by it, never by the master.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import type { BackupContents } from '@/lib/backupContents';

const { server, net, goOnline, register, startApp, stopAll, newClient, proofIsValid } = harness;

// Each vault opened from storage is a passkey prompt; creating one is not.
const prompts = ((globalThis as { __identityPrompts?: { count: number } }).__identityPrompts ??= { count: 0 });
vi.mock('@lo-fi/local-vault', async () => {
	const { vaultModule } = await import('./helpers/twoClients');
	const counter = (globalThis as { __identityPrompts?: { count: number } }).__identityPrompts!;
	return {
		...vaultModule,
		connect: (options: { addNewVault?: boolean }) => {
			if (!options.addNewVault) counter.count++;
			return vaultModule.connect(options as never);
		},
	};
});
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('vue-router', () => ({ useRoute: () => ({ params: {}, query: {} }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const OWNER = 'u_' + 'e'.repeat(128);

const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance();
/** The storage writes the server took from `userHash`. */
const storageWritesOf = (userHash: string) => server.posts.filter(({ relation, row, result }) => relation === 'user_storage' && (row as { user_hash: string }).user_hash === userHash && result.status === 'ok').length;
const contactHashes = (store: Client['app']['store']) => Object.keys(store.contactsMap).sort();
/** The card the app shows as the active identity. */
const shown = (store: Client['app']['store']) => (store.currentUser as { user_hash?: string; name?: string } | null) ?? {};

// How long a test waits for an operation to reach the step it holds: a full
// suite run on a loaded machine is far slower than one file alone.
const HELD = { timeout: 15_000, interval: 50 };
// Every case starts by registering two accounts: seconds alone, far more in a full parallel run.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** A step held until `release`: `reached` once the operation waits on it. */
type Hold = { release: () => void; reached: () => boolean };
const holdOf = (): Hold & { wait: () => Promise<void>; arrive: () => void } => {
	let release!: () => void;
	let reached = false;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	return { release, reached: () => reached, arrive: () => { reached = true; }, wait: () => gate };
};

/** Holds the next ingest request to the server: an identity's card on its way, say. */
const holdNextIngest = (): Hold => {
	const hold = holdOf();
	const route = server.route;
	let armed = true;
	server.route = async (url, init) => {
		if (armed && url.endsWith('/ingest_each')) {
			armed = false;
			hold.arrive();
			await hold.wait();
		}
		return route?.(url, init);
	};
	return hold;
};

/** Holds the next read of `key` from the client's vaults on this device. */
const holdVaultRead = (client: Client, key: string): Hold => {
	const hold = holdOf();
	let armed = true;
	for (const vault of client.vault.vaults.values()) {
		const get = vault.get.bind(vault);
		vault.get = async (k: string) => {
			if (armed && k === key) {
				armed = false;
				hold.arrive();
				await hold.wait();
			}
			return get(k);
		};
	}
	return hold;
};

/** Commits the next intent to IndexedDB, then holds completion of its write. */
const holdNextIntentWrite = async (): Promise<Hold> => {
	const intents = await import('@/lib/data/intents');
	const { IndexedDbStore } = await import('@/lib/data/indexedDbStore');
	const real = new IndexedDbStore('buckitup-intents');
	const hold = holdOf();
	let armed = true;
	intents._setRawIntentStorageForTests({
		get: (key) => real.get(key),
		set: async (key, value) => {
			const held = armed && key.startsWith('intent-');
			if (held) armed = false;
			await real.set(key, value);
			if (held) {
				hold.arrive();
				await hold.wait();
			}
		},
		delete: (key) => real.delete(key),
		clear: () => real.clear(),
		keys: () => real.keys(),
	});
	return hold;
};

/**
 * Holds every scan of this device's intent store until `release`: a switch
 * counting the unsent writes of the identity it leaves waits there.
 */
const holdIntentScans = async (): Promise<Hold> => {
	const intents = await import('@/lib/data/intents');
	const { IndexedDbStore } = await import('@/lib/data/indexedDbStore');
	const real = new IndexedDbStore('buckitup-intents');
	const hold = holdOf();
	let held = true;
	intents._setRawIntentStorageForTests({
		get: (key) => real.get(key),
		set: (key, value) => real.set(key, value),
		delete: (key) => real.delete(key),
		clear: () => real.clear(),
		keys: async () => {
			if (held) {
				hold.arrive();
				await hold.wait();
			}
			return real.keys();
		},
	});
	return { release: () => { held = false; hold.release(); }, reached: hold.reached };
};

/** The class of a refusal: SessionFencedError sets no name of its own, and each app start loads the class anew. */
const fencedName = (error: Error | null) => error?.constructor?.name ?? null;

const settledOf = <T>(running: Promise<T>) => running.then((value) => ({ value, error: null }), (error: Error) => ({ value: null, error }));

/** Another account's backup, made on its own device of the same server: what a keyring entry or a persona hands over. */
const identityFrom = async (name: string): Promise<{ client: Client; backup: BackupContents }> => {
	const client = newClient(name);
	await register(client);
	const backup = JSON.parse(JSON.stringify(await client.app.store.exportBackup())) as BackupContents;
	return { client, backup };
};

let A: Client;
let S: Client;
let backupS: BackupContents;

beforeEach(async () => {
	server.reset();
	net.mode = 'online';
	server.route = (url) => {
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: { user_hash: OWNER } });
		const where = /\/shapes\?table=user_cards&where=([^&]+)/.exec(url)?.[1];
		if (!where) return undefined;
		const hash = /user_hash='([^']+)'/.exec(decodeURIComponent(where))?.[1];
		const row = hash ? server.table('user_cards').get(hash) : undefined;
		return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
	};
	({ client: S, backup: backupS } = await identityFrom('Sam'));
	A = newClient('Alice');
	await register(A);
	// Alice's tab is a sign-in: its one passkey prompt.
	await A.app.store.logout();
	prompts.count = 0;
	await A.app.store.login(A.hash);
	expect(prompts.count).toBe(1);
});
afterEach(() => {
	stopAll();
	try { sessionStorage.clear(); } catch { /* none */ }
});

describe('activating an identity', () => {
	it('goes master → identity → master with the one passkey prompt of the sign-in', async () => {
		const { store } = A.app;
		const manager = await em();

		await store.activateIdentity(backupS);
		expect(store.currentUserHash).toBe(S.hash);
		expect(shown(store).user_hash).toBe(S.hash);
		expect(store.masterUserHash).toBe(A.hash);
		expect(store.activeIsMaster).toBe(false);
		expect((await manager.exportVaultKeys()).sign_pkey).toBe(backupS.identity.sign_pkey);

		await store.returnToMaster();
		expect(store.currentUserHash).toBe(A.hash);
		expect(store.activeIsMaster).toBe(true);
		expect(prompts.count).toBe(1);
	});

	it('signs and proves every row written as the identity by the identity, none by the master', async () => {
		const { store } = A.app;
		await store.activateIdentity(backupS);
		const from = server.proofs.length;
		await store.updateCurrentUserProfile({ name: 'Sam here', notes: 'as Sam' });
		await store.saveContact(OWNER, { name: 'Owner' });

		const proofs = server.proofs.slice(from);
		expect(proofs.length).toBeGreaterThan(0);
		expect(proofs.every(proofIsValid)).toBe(true);
		expect(proofs.some((p) => p.author === A.hash)).toBe(false);
		expect(proofs.some((p) => p.author === S.hash)).toBe(true);
		expect(server.posts.slice(-proofs.length).every(({ row }) => (row as { user_hash?: string }).user_hash !== A.hash)).toBe(true);
	});

	it('keeps each identity\'s contacts, profile and notes its own', async () => {
		const { store } = A.app;
		const manager = await em();
		const alicesNotes = manager.notesUserHash;
		await store.saveContact(OWNER, { name: 'Alice\'s contact' });

		await store.activateIdentity(backupS);
		await vi.waitFor(() => expect(shown(store).name).toBe('Sam'), HELD);
		expect(contactHashes(store)).toEqual([]);
		expect(await manager.loadContacts()).toEqual([]);
		expect(manager.notesUserHash).not.toBe(alicesNotes);
		const samsNotes = manager.notesUserHash;
		await store.saveContact('u_' + 'f'.repeat(128), { name: 'Sam\'s contact' });

		await store.returnToMaster();
		await vi.waitFor(() => expect(contactHashes(store)).toEqual([OWNER]), HELD);
		expect((await manager.loadContacts()).map((c: { name: string }) => c.name)).toEqual(['Alice\'s contact']);
		expect(manager.notesUserHash).toBe(alicesNotes);
		expect(shown(store).name).toBe('Alice');

		await store.activateIdentity(backupS);
		expect(manager.notesUserHash).toBe(samsNotes);
		expect((await manager.loadContacts()).map((c: { name: string }) => c.name)).toEqual(['Sam\'s contact']);
	});

	it('leaves the identity\'s unsent writes in its outbox, counted, and sends them once it is active again', async () => {
		const { store } = A.app;
		await store.activateIdentity(backupS);
		// the slot exists: a write to it waits for nothing but the connection
		await store.saveContact('u_' + 'f'.repeat(128), { name: 'Sent' });
		const before = storageWritesOf(S.hash);
		// shapes stay as they were read; the writes find no server
		const route = server.route;
		server.route = (url, init) => {
			if (url.endsWith('/ingest_each') || url.endsWith('/challenge')) throw new TypeError('Failed to fetch');
			return route?.(url, init);
		};
		const saved = await store.saveContact(OWNER, { name: 'Queued' });
		expect(saved && saved.status).not.toBe('synced');
		expect(await store.unsentWriteCount()).toBeGreaterThan(0);

		await store.returnToMaster();
		const left = (store.leftIdentities as { userHash: string; pendingWrites: number | null }[]).find((entry) => entry.userHash === S.hash);
		expect(left?.pendingWrites).toBeGreaterThan(0);
		server.route = route;
		goOnline();
		// the master's session never sends them: they are sealed with the identity's keys
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(storageWritesOf(S.hash)).toBe(before);

		await store.activateIdentity(backupS);
		await vi.waitFor(() => expect(storageWritesOf(S.hash)).toBeGreaterThan(before), { timeout: 15_000, interval: 100 });
		await vi.waitFor(async () => expect(await store.unsentWriteCount()).toBe(0), { timeout: 15_000, interval: 100 });
		expect(server.proofs.every(proofIsValid)).toBe(true);
	}, 30_000);

	it('publishes the card of an identity new to this server, proven by itself', async () => {
		server.table('user_cards').delete(S.hash);
		const { store } = A.app;
		await store.activateIdentity(backupS);
		expect(server.table('user_cards').get(S.hash)?.sign_pkey).toBeTruthy();
		const cardProofs = server.proofs.filter((p) => p.author === S.hash);
		expect(cardProofs.length).toBeGreaterThan(0);
		expect(cardProofs.every(proofIsValid)).toBe(true);
	});

	it('refuses keys that are not the identity\'s before leaving the active one', async () => {
		const { store } = A.app;
		const alices = await store.exportBackup();
		const swapped = { identity: backupS.identity, keys: { ...backupS.keys, crypt_skey: alices.keys.crypt_skey } };
		await expect(store.activateIdentity(swapped)).rejects.toThrow(/encryption key does not match/);
		const foreignSigner = { identity: backupS.identity, keys: { ...backupS.keys, sign_skey: alices.keys.sign_skey } };
		await expect(store.activateIdentity(foreignSigner)).rejects.toThrow(/belongs to another account/);
		expect(store.currentUserHash).toBe(A.hash);
		expect(shown(store).user_hash).toBe(A.hash);
		expect(store.leftIdentities).toEqual([]);
		expect(prompts.count).toBe(1);
	});

	it('returns to the master when the identity cannot open on the server', async () => {
		const { store } = A.app;
		server.table('user_cards').delete(S.hash);
		server.reject = (relation, row) => (relation === 'user_cards' && (row as { user_hash: string }).user_hash === S.hash
			? { status: 'error', error: 'validation_failed', details: {}, permanent422: true } as never
			: null);
		await expect(store.activateIdentity(backupS)).rejects.toThrow();
		expect(store.currentUserHash).toBe(A.hash);
		expect(store.activeIsMaster).toBe(true);
		expect(shown(store).user_hash).toBe(A.hash);
		expect(prompts.count).toBe(1);
		// the master's session works as before
		server.reject = null;
		await store.saveContact(OWNER, { name: 'After' });
		expect(server.proofs.at(-1)).toMatchObject({ author: A.hash });
	});

	it('runs rapid switches one after another and ends where the last one asked', async () => {
		const { store } = A.app;
		const switches = [
			store.activateIdentity(backupS),
			store.returnToMaster(),
			store.activateIdentity(backupS),
		];
		await Promise.all(switches);
		const manager = await em();
		const outbox = A.app.outbox;
		expect(store.currentUserHash).toBe(S.hash);
		expect(shown(store).user_hash).toBe(S.hash);
		// one session, wholly the identity's: its keys, its outbox session, its notes
		expect((await manager.exportVaultKeys()).sign_pkey).toBe(backupS.identity.sign_pkey);
		expect(outbox.currentSessionUserHash()).toBe(S.hash);
		expect(manager.notesUserHash).not.toBeNull();
		await store.saveContact(OWNER, { name: 'After the switches' });
		expect(server.proofs.at(-1)).toMatchObject({ author: S.hash });
		expect(server.proofs.every(proofIsValid)).toBe(true);
		expect(prompts.count).toBe(1);

		// and back again, each switch from where the one before it ended
		await Promise.all([store.returnToMaster(), store.activateIdentity(backupS), store.returnToMaster()]);
		expect(store.isAuthenticated).toBe(true);
		expect(store.currentUserHash).toBe(A.hash);
		expect(outbox.currentSessionUserHash()).toBe(A.hash);
		expect(prompts.count).toBe(1);
	});

	it('drops a profile that arrives after the switch', async () => {
		const { store } = A.app;
		const manager = await em();
		await store.activateIdentity(backupS);
		let release: (profile: unknown) => void = () => {};
		const late = new Promise((resolve) => { release = resolve; });
		// the master's profile is still loading when the next switch comes
		const spy = vi.spyOn(manager, 'loadUserProfile').mockImplementationOnce(() => late as never);
		await store.returnToMaster();
		await store.activateIdentity(backupS);
		release({ name: 'Alice (late)', notes: '' });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(shown(store).user_hash).toBe(S.hash);
		expect(shown(store).name).toBe('Sam');
		spy.mockRestore();
	});
});

describe('while another identity is active', () => {
	it('keeps passkey recovery and a community recovery to the master, and gives the identity\'s own guardian seed', async () => {
		const { store } = A.app;
		const manager = await em();
		const alicesSeed = await manager.guardianMetaSeed();
		await store.activateIdentity(backupS);
		expect(() => manager.passkeyRecoveryScope()).toThrow(/passkey/);
		expect(await manager.currentVaultLock()).toBeNull();
		expect(await manager.loadRecoveryProgress()).toBeNull();
		await expect(manager.saveRecoveryProgress({})).rejects.toThrow();
		expect(await manager.guardianMetaSeed()).toBe(backupS.keys.meta_seed);
		expect(await manager.guardianMetaSeed()).not.toBe(alicesSeed);

		await store.returnToMaster();
		expect(await manager.guardianMetaSeed()).toBe(alicesSeed);
		expect(() => manager.passkeyRecoveryScope()).not.toThrow();
	});

	it('never lends the master\'s guardian seed to an identity that came without one', async () => {
		const { store } = A.app;
		const manager = await em();
		// an account from before guardian seeds, and so before account seeds
		const keys: Record<string, unknown> = { ...backupS.keys };
		delete keys.meta_seed;
		delete keys.account_seed;
		await store.activateIdentity({ identity: backupS.identity, keys });
		expect(await manager.guardianMetaSeed()).toBeNull();
		await expect(manager.guardianMetaSeed({ create: true })).rejects.toThrow(/no guardian keys/);
	});

	it('logs out completely: the master locks and no identity\'s keys are left', async () => {
		const { store } = A.app;
		const manager = await em();
		await store.activateIdentity(backupS);
		await store.logout();
		expect(manager.isAuth).toBe(false);
		expect(manager.masterUserHash).toBeNull();
		expect(manager.activeIdentity).toBeNull();
		expect(manager.notesUserHash).toBeNull();
		await expect(manager.exportVaultKeys()).rejects.toThrow();
		await expect(store.returnToMaster()).rejects.toThrow();
		expect(store.leftIdentities).toEqual([]);
	});

	it('comes back as the master after a reload, and says which identity it left', async () => {
		await A.app.store.activateIdentity(backupS);
		// only the two public hashes are kept for the reload, nothing of the identity's card or keys
		expect(JSON.parse(sessionStorage.getItem('bkp:identity-active') ?? 'null')).toEqual({ master: A.hash, identity: S.hash });
		// a reload: the app starts again in this tab, and the sign-in is the master's
		await startApp(A);
		await A.app.store.logout();
		await A.app.store.login(A.hash);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		expect(A.app.store.activeIsMaster).toBe(true);
		expect(A.app.store.returnedAfterReload).toBe(true);
		expect(A.app.store.identityBeforeReload).toBe(S.hash);

		A.app.store.dismissReturnedAfterReload();
		expect(A.app.store.identityBeforeReload).toBeNull();

		// a later sign-in in the same tab is an ordinary one
		await A.app.store.logout();
		await A.app.store.login(A.hash);
		expect(A.app.store.returnedAfterReload).toBe(false);
		expect(A.app.store.identityBeforeReload).toBeNull();
	});
});

// Each operation belongs to the identity and session it began in. One still
// running when the session changes neither changes nor reads the next one.
describe('an operation overlapping a switch', () => {
	/** The session open now is `userHash`'s, whole: auth, outbox, keys, notes, and a write proven by it. */
	const expectWholeSession = async (userHash: string, signPkey: string) => {
		const { store, outbox } = A.app;
		const manager = await em();
		expect(store.isAuthenticated).toBe(true);
		expect(store.currentUserHash).toBe(userHash);
		expect(shown(store).user_hash).toBe(userHash);
		expect(outbox.currentSessionUserHash()).toBe(userHash);
		expect((await manager.exportVaultKeys()).sign_pkey).toBe(signPkey);
		expect(manager.notesUserHash).not.toBeNull();
		await store.saveContact(OWNER, { name: 'Still here' });
		expect(server.proofs.at(-1)).toMatchObject({ author: userHash });
		expect(proofIsValid(server.proofs.at(-1)!)).toBe(true);
	};

	it('a profile save begun as the master never renames the identity switched to', async () => {
		const { store } = A.app;
		const manager = await em();
		const alicesPkey = (await manager.exportVaultKeys()).sign_pkey;
		// The save has stored Alice's intent but has yet to plan or sign it.
		const intentWrite = await holdNextIntentWrite();
		const saving = settledOf(store.updateCurrentUserProfile({ name: 'Alice renamed', notes: 'by Alice' }));
		let fromSwitch: number;
		try {
			await vi.waitFor(() => expect(intentWrite.reached()).toBe(true), HELD);
			await store.activateIdentity(backupS);
			fromSwitch = server.proofs.length;
		} finally {
			intentWrite.release();
		}

		const { error } = await saving;
		expect(fencedName(error)).toBe('SessionFencedError');
		expect(store.currentUserHash).toBe(S.hash);
		expect(shown(store).name).toBe('Sam');
		expect(manager.activeIdentity?.name).toBe('Sam');
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(server.table('user_cards').get(S.hash)?.name).toBe('Sam');
		// nothing of the master's went out from the identity's session
		expect(server.proofs.slice(fromSwitch).some((p) => p.author === A.hash)).toBe(false);

		await store.returnToMaster();
		expect(alicesPkey).toBe((await manager.exportVaultKeys()).sign_pkey);
	}, 30_000);

	it('a backup export never mixes the identity shown before a switch with the keys after it', async () => {
		const { store } = A.app;
		const manager = await em();
		const alice = { ...shown(store) };
		await store.activateIdentity(backupS);
		await expect(manager.exportBackup(alice)).rejects.toThrow(/not the one open now/);

		// the export of the identity open now is wholly its own
		const backup = await store.exportBackup();
		expect(backup.identity.user_hash).toBe(S.hash);
		expect(backup.keys.sign_skey).toBe(backupS.keys.sign_skey);
		expect(backup.keys.meta_seed).toBe(backupS.keys.meta_seed);
	});

	it('a backup export whose keys are still being read when the session changes returns nothing', async () => {
		const { store } = A.app;
		// the master's guardian seed is read from its vault: held there
		const seedRead = holdVaultRead(A, 'meta_seed');
		const exporting = settledOf(store.exportBackup());
		await vi.waitFor(() => expect(seedRead.reached()).toBe(true), HELD);
		await store.activateIdentity(backupS);
		await store.returnToMaster();
		seedRead.release();

		const { value, error } = await exporting;
		expect(value).toBeNull();
		expect(fencedName(error)).toBe('SessionFencedError');
		const fresh = await store.exportBackup();
		expect(fresh.identity.user_hash).toBe(A.hash);
	});

	it('a logout while an identity opens leaves nothing open', async () => {
		server.table('user_cards').delete(S.hash);
		const { store, outbox } = A.app;
		const manager = await em();
		// the identity's card is on its way to the server
		const card = holdNextIngest();
		const switching = settledOf(store.activateIdentity(backupS));
		await vi.waitFor(() => expect(card.reached()).toBe(true), HELD);
		await store.logout();
		card.release();

		expect((await switching).error).toBeInstanceOf(Error);
		expect(store.isAuthenticated).toBe(false);
		expect(store.currentUserHash).toBeNull();
		expect(shown(store)).toEqual({});
		expect(manager.masterUserHash).toBeNull();
		expect(manager.activeIdentity).toBeNull();
		expect(manager.notesUserHash).toBeNull();
		expect(outbox.currentSessionUserHash()).toBeNull();
	}, 30_000);

	it('a sign-in while an identity opens keeps its own session: the switch does not take it over', async () => {
		server.table('user_cards').delete(S.hash);
		const { store } = A.app;
		const alicesPkey = (await (await em()).exportVaultKeys()).sign_pkey;
		const card = holdNextIngest();
		const switching = settledOf(store.activateIdentity(backupS));
		await vi.waitFor(() => expect(card.reached()).toBe(true), HELD);
		await store.login(A.hash);
		card.release();

		expect(fencedName((await switching).error)).toBe('SessionFencedError');
		await expectWholeSession(A.hash, alicesPkey);
		// a sign-in asks for the passkey; the switch did not
		expect(prompts.count).toBe(2);
	}, 30_000);

	it('a sign-in while returning to the master is not torn down by the return', async () => {
		const { store } = A.app;
		const manager = await em();
		const alicesPkey = (await manager.exportVaultKeys()).sign_pkey;
		await store.activateIdentity(backupS);
		// the return reads the master's keys from its vault: held there
		const keysRead = holdVaultRead(A, 'sign_skey');
		const returning = settledOf(store.returnToMaster());
		await vi.waitFor(() => expect(keysRead.reached()).toBe(true), HELD);
		await store.login(A.hash);
		keysRead.release();

		expect(fencedName((await returning).error)).toBe('SessionFencedError');
		await expectWholeSession(A.hash, alicesPkey);
	}, 30_000);

	it('a sign-in while an activation counts what it leaves keeps its keys and outbox session', async () => {
		const { store } = A.app;
		const manager = await em();
		const alicesPkey = (await manager.exportVaultKeys()).sign_pkey;
		const count = await holdIntentScans();
		const switching = settledOf(store.activateIdentity(backupS));
		await vi.waitFor(() => expect(count.reached()).toBe(true), HELD);
		await new Promise((resolve) => setTimeout(resolve, 50));
		await store.login(A.hash);
		count.release();

		expect(fencedName((await switching).error)).toBe('SessionFencedError');
		// the sign-in's session is whole, and the switch left no entry in the switcher
		await expectWholeSession(A.hash, alicesPkey);
		expect(store.activeIsMaster).toBe(true);
		expect(manager.leftIdentities()).toEqual([]);
		expect(store.leftIdentities).toEqual([]);
	}, 30_000);

	it('a sign-in while a return to the master counts what it leaves keeps its keys and outbox session', async () => {
		const { store } = A.app;
		const manager = await em();
		const alicesPkey = (await manager.exportVaultKeys()).sign_pkey;
		await store.activateIdentity(backupS);
		const count = await holdIntentScans();
		const returning = settledOf(store.returnToMaster());
		await vi.waitFor(() => expect(count.reached()).toBe(true), HELD);
		await new Promise((resolve) => setTimeout(resolve, 50));
		await store.login(A.hash);
		count.release();

		expect(fencedName((await returning).error)).toBe('SessionFencedError');
		await expectWholeSession(A.hash, alicesPkey);
		expect(store.activeIsMaster).toBe(true);
		expect(manager.leftIdentities()).toEqual([]);
		expect(store.leftIdentities).toEqual([]);
	}, 30_000);

	it('a logout while returning to the master stays a logout', async () => {
		const { store, outbox } = A.app;
		const manager = await em();
		await store.activateIdentity(backupS);
		const keysRead = holdVaultRead(A, 'sign_skey');
		const returning = settledOf(store.returnToMaster());
		await vi.waitFor(() => expect(keysRead.reached()).toBe(true), HELD);
		await store.logout();
		keysRead.release();

		expect((await returning).error).toBeInstanceOf(Error);
		expect(store.isAuthenticated).toBe(false);
		expect(manager.masterUserHash).toBeNull();
		expect(manager.notesUserHash).toBeNull();
		expect(outbox.currentSessionUserHash()).toBeNull();
	});
});
