// @vitest-environment jsdom
// An account's seed (account/v1, @buckitup/pq-client accountSeed) travels with
// its keys through every carrier of an account backup and stays with them in
// the vault, in an activated identity, in the keyring and through a change of
// master. Seeded accounts come from fixed seeds; everything between their
// backup and the next export is the app's own: the stores, the manager, the
// SDK, on the fake server. A payload that is malformed or not the seed's is
// refused before anything is written, a seedless account works as it did, a
// seedless copy never erases a seed, and a seed is never added in place.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils';
import { sha256 } from '@noble/hashes/sha2';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import * as secp from '@noble/secp256k1';
import {
	parseInvite, acceptOffer, sealPayload, signCommand, verifyCommand, encodeBytes, decodeBytes,
} from '@buckitup/pq-client/deviceLink';
import { accountSeedFromHex, accountSeedUserHash, seededAccount, wipeSeededAccount } from '@buckitup/pq-client/accountSeed';
import { backupAccountKeysFrom, inspectAccountBackup } from '@buckitup/pq-client/accountBackup';
import { cardKeyFields, generateIdentityKeys } from '@buckitup/pq-client/identity';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import { prfAuthenticator } from './helpers/prfAuthenticator';
import type { BackupContents } from '@/lib/backupContents';

const { server, net, register, startApp, stopAll, newClient } = harness;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });
(globalThis as { API_URL?: string }).API_URL = 'http://localhost:3000';

type Handlers = { onMessage?: (data: unknown, from: string) => void; onJoin?: () => void; onClose?: () => void };
const relay = vi.hoisted(() => ({ sent: [] as unknown[], offers: [] as unknown[], handlers: {} as Handlers }));
vi.mock('@/lib/deviceLink/room', () => ({
	roomSocketUrl: (base: string) => `ws-for:${base}`,
	joinRoom: async () => {
		const h: Handlers = {};
		relay.handlers = h;
		return {
			send: (data: unknown) => { relay.sent.push(data); },
			onMessage: (f: Handlers['onMessage']) => (h.onMessage = f),
			onJoin: (f: Handlers['onJoin']) => (h.onJoin = f),
			onLeave: () => {},
			onClose: (f: Handlers['onClose']) => (h.onClose = f),
			close: () => {},
		};
	},
}));
const clipboard = vi.hoisted(() => ({ text: '' }));
vi.mock('@/utils/copyToClipboard', () => ({ default: (text: string) => { clipboard.text = text; } }));
vi.mock('qrcode', () => ({ default: { toCanvas: () => {} } }));
vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
// The real lock-key derivation, which reads libsodium from the global scope as the browser build provides it.
vi.mock('@lo-fi/local-data-lock', async () => {
	// @ts-expect-error libsodium-wrappers ships no type declarations
	const sodium = (await import('libsodium-wrappers')).default as { ready: Promise<void> };
	await sodium.ready;
	(globalThis as { sodium?: unknown }).sodium = sodium;
	// Its WebAuthn client feature-detects at load, which jsdom lacks the global for once a test's passkey is in place.
	(globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential ??= class PublicKeyCredential {};
	return { ...(await vi.importActual<object>('@lo-fi/local-data-lock')), removeLocalAccount: async () => {} };
});
vi.mock('vue-router', () => ({ useRoute: () => ({ params: {}, query: {} }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const OWNER = 'u_' + 'e'.repeat(128);
const PASSWORD = 'Correct-Horse-9!';
const LEGACY = { lock: 'legacy' } as never;
const SEED_KEYS = ['sign_skey', 'crypt_skey', 'evm_skey', 'contact_skey', 'meta_seed'] as const;

const seedOf = (first: number) => Uint8Array.from({ length: 32 }, (_, i) => first + i);
const SEED_S = seedOf(0x40);
const SEED_T = seedOf(0x80);

type Backup = BackupContents & { version?: number };
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const decodeBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** The backup of the account `seed` derives, as exportBackup writes one: card, five keys, the seed. */
const seededBackup = (seed: Uint8Array, name: string): Backup => {
	const account = seededAccount(seed);
	try {
		return { version: 1, identity: { ...cardKeyFields(account), name }, keys: { ...backupAccountKeysFrom(account) } };
	} finally {
		wipeSeededAccount(account);
	}
};
const without = (backup: Backup, field: string): Backup => {
	const result = copy(backup);
	delete result.keys[field];
	return result;
};
const withoutSeed = (backup: Backup): Backup => without(backup, 'account_seed');

/** An export that carries `seed`, and keys every one of which is what that seed derives. */
const expectSeeded = (exported: Backup, seed: Uint8Array) => {
	expect(exported.keys.account_seed).toBe(bytesToHex(seed));
	expect(exported.identity.user_hash).toBe(accountSeedUserHash(seed));
	expect(inspectAccountBackup({ identity: exported.identity, keys: exported.keys })).toMatchObject({ ok: true });
	const derived = seededBackup(accountSeedFromHex(exported.keys.account_seed as string), 'derived');
	for (const name of SEED_KEYS) expect(exported.keys[name], name).toBe(derived.keys[name]);
	expect(exported.identity.user_hash).toBe(derived.identity.user_hash);
};

const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance();
const keyringStore = async () => (await import('@/store/keyring.store')).useKeyringStore();
const exportOf = async (client: Client) => copy(await client.app.store.exportBackup()) as Backup;
const registry = (client: Client) => (client.vault.raw.get('pq-vaults-registry') ?? []) as Array<{ user_hash: string; vaultId: string }>;
const vaultOf = (client: Client, userHash: string) => {
	const card = registry(client).find((c) => c.user_hash === userHash);
	return card ? client.vault.vaults.get(card.vaultId) : undefined;
};
const vaultEntries = async (client: Client, userHash: string) => new Map(await vaultOf(client, userHash)!.entries!());
/** Everything this device keeps outside the app's IndexedDB: vault rows, locks, the registry, and every vault's entries. */
const deviceState = async (client: Client) => ({
	raw: copy([...client.vault.raw.entries()]),
	vaults: await Promise.all([...client.vault.vaults.entries()].map(async ([id, v]) => [id, copy(await v.entries!())])),
});

/**
 * The backup of an account created before seeds: random identity keys, EVM
 * key and meta seed, as registration made them, and no seed.
 */
const seedlessBackup = (name: string): Backup => {
	const keys = generateIdentityKeys();
	const account = { ...keys, evmSkey: randomBytes(32), metaSeed: randomBytes(32) };
	return { version: 1, identity: { ...cardKeyFields(keys), name }, keys: { ...backupAccountKeysFrom(account as never) } };
};

/** `client` started on a device of its own with an account created before seeds restored there. */
const seedlessOn = async (client: Client, opts: unknown = LEGACY) => {
	await startApp(client);
	const backup = seedlessBackup(client.name);
	expect(await client.app.store.importBackup(copy(backup), opts as never)).toMatchObject({ status: 'active' });
	client.hash = backup.identity.user_hash;
	expect((await vaultEntries(client, client.hash)).has('account_seed')).toBe(false);
	return backup;
};

/** `client` started on a device of its own with the account of `seed` restored there from its backup. */
const seededOn = async (client: Client, seed: Uint8Array, name: string, opts: unknown = LEGACY) => {
	await startApp(client);
	const result = await client.app.store.importBackup(seededBackup(seed, name), opts as never);
	expect(result).toMatchObject({ status: 'active' });
	client.hash = client.app.store.currentUserHash as unknown as string;
	return client;
};

beforeEach(() => {
	server.reset();
	net.mode = 'online';
	relay.sent = [];
	relay.handlers = {};
	clipboard.text = '';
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

describe('a new account', () => {
	it.each([['a password', 'legacy'], ['a passkey', 'prf']] as const)('is registered behind %s with a seed every key derives from, and keeps it after a reload', async (_, lock) => {
		const alice = newClient('Alice');
		if (lock === 'prf') alice.passkey = prfAuthenticator('at-create');
		await register(alice, { lock });
		const seedHex = (await vaultEntries(alice, alice.hash)).get('account_seed') as string;
		expect(seedHex).toMatch(/^[0-9a-f]{64}$/);
		const seed = accountSeedFromHex(seedHex);
		const registered = await exportOf(alice);
		expectSeeded(registered, seed);
		// the card the server holds is the seed's account
		expect(server.table('user_cards').get(alice.hash)?.sign_pkey).toBe(seededBackup(seed, 'derived').identity.sign_pkey);

		const asked = alice.passkey?.calls.length ?? 0;
		await startApp(alice);
		await alice.app.store.login(alice.hash);
		if (lock === 'prf') expect(alice.passkey!.calls.slice(asked)).toEqual(['get']);
		const reloaded = await exportOf(alice);
		expectSeeded(reloaded, seed);
		expect(reloaded.keys).toEqual(registered.keys);
	});

	it('gets a seed of its own: two registrations never share one', async () => {
		const alice = newClient('Alice');
		await register(alice);
		const bob = newClient('Bob');
		await register(bob);
		const seeds = [(await vaultEntries(alice, alice.hash)).get('account_seed'), (await vaultEntries(bob, bob.hash)).get('account_seed')];
		expect(new Set(seeds).size).toBe(2);
	});
});

describe('a seeded account through each carrier', () => {
	it('a password-protected backup file: export, file, restore on another device, its vault, a reload', async () => {
		const { encryptBackupFile, decryptBackupFile } = await import('@/lib/backupCrypto');
		const { parseBackupContents } = await import('@/lib/backupContents');
		const source = await seededOn(newClient('Sam'), SEED_S, 'Sam');
		// what useLocalBackupExport writes and useBackupFile reads back
		const file = await encryptBackupFile(JSON.stringify(await source.app.store.exportBackup(), null, 2), PASSWORD);

		const device = newClient('Sam laptop');
		await startApp(device);
		const contents = parseBackupContents(JSON.parse(await decryptBackupFile(file, PASSWORD)));
		expect(await device.app.store.importBackup(contents, LEGACY)).toMatchObject({ status: 'active', userHash: source.hash });
		device.hash = source.hash;
		expect((await vaultEntries(device, source.hash)).get('account_seed')).toBe(bytesToHex(SEED_S));
		expectSeeded(await exportOf(device), SEED_S);

		// the seed is the vault's: a sign-in after a reload adopts it again
		await startApp(device);
		await device.app.store.login(device.hash);
		expectSeeded(await exportOf(device), SEED_S);
	});

	it('a device link: the receiving screen restores it into a passkey vault', async () => {
		const source = await seededOn(newClient('Sam'), SEED_S, 'Sam');
		const backup = await exportOf(source);

		const device = newClient('Sam phone');
		device.passkey = prfAuthenticator('at-create');
		await startApp(device);
		const { default: Modal_Link_Device } = await import('@/components/modal/views/Modal_Link_Device.vue');
		const svc = { $swal: { fire: vi.fn(async () => ({})) }, $mitt: { emit: vi.fn() }, $router: { replace: vi.fn() } };
		const w: VueWrapper = mount(Modal_Link_Device, { props: { inputData: {} }, global: { provide: svc } });
		await flushPromises();
		await vi.waitFor(() => expect(w.findAll('button').some((b) => b.text().startsWith('Copy code'))).toBe(true));
		await w.findAll('button').find((b) => b.text().startsWith('Copy code'))!.trigger('click');
		const invite = parseInvite(clipboard.text);
		const offer = await vi.waitFor(() => {
			const sent = relay.sent.find((m) => (m as { kind?: string }).kind === 'offer') as { kemPublicKey: string } | undefined;
			expect(sent).toBeDefined();
			return sent!;
		});
		const session = acceptOffer(invite, decodeBytes(offer.kemPublicKey));
		relay.handlers.onMessage!({ kind: 'accept', cipherText: encodeBytes(session.cipherText) }, 'sender');
		await flushPromises();
		await w.findAll('button').find((b) => b.text() === 'The codes match')!.trigger('click');
		// what Modal_Link_Approve sends
		const sealed = await sealPayload(session.key, JSON.stringify({ ...backup, server: 'http://localhost:3000' }));
		relay.handlers.onMessage!(signCommand(session, { kind: 'backup', sealed }), 'sender');
		await flushPromises();
		const receive = await vi.waitFor(() => {
			const button = w.findAll('button').find((b) => b.text() === 'Receive account');
			expect(button).toBeDefined();
			return button!;
		});
		await receive.trigger('click');
		await vi.waitFor(() => expect(relay.sent.map((m) => verifyCommand(session, m)?.kind).filter(Boolean), w.text()).toEqual(['done']), { timeout: 60_000, interval: 50 });
		w.unmount();

		device.hash = source.hash;
		expect(device.app.store.currentUserHash).toBe(source.hash);
		expect(registry(device)[0]).toMatchObject({ user_hash: source.hash, vaultLock: 'prf' });
		expect((await vaultEntries(device, source.hash)).get('account_seed')).toBe(bytesToHex(SEED_S));
		expectSeeded(await exportOf(device), SEED_S);
	});

	it('a guardian recovery vault: published as a backup run seals it, fetched and restored by the recovery', async () => {
		const source = await seededOn(newClient('Sam'), SEED_S, 'Sam');
		const { vaultJsonOf } = await import('@/lib/recovery/backupRun');
		const backup = await exportOf(source);
		const wrapKey = seedOf(0x10);
		const run = { splitId: 'split-1', guardians: [{}, {}], shares: ['a', 'b', 'c'] } as never;
		// what recoveryBackup.store gives the run as its publishVault
		await (await em()).publishRecoveryVault(wrapKey.slice(), vaultJsonOf(run, backup));

		const device = newClient('Sam recovered');
		await startApp(device);
		const { fetchVault } = await import('@/lib/recovery/vault');
		const fetched = await fetchVault(wrapKey.slice());
		// what recoveryFinale.store hands the restore
		expect(await device.app.store.importBackup({ identity: fetched.identity, keys: fetched.keys }, LEGACY)).toMatchObject({ status: 'active' });
		expectSeeded(await exportOf(device), SEED_S);
	});

	it('a passkey recovery copy: turned on by its store, recovered with the passkey into the prepared lock', async () => {
		const source = newClient('Sam');
		source.passkey = prfAuthenticator('at-create');
		await seededOn(source, SEED_S, 'Sam', {});
		const { usePasskeyRecoveryStore } = await import('@/store/passkeyRecovery.store');
		const recovery = usePasskeyRecoveryStore();
		await recovery.load();
		expect(await recovery.enable({ confirmDeviceBound: async () => true })).toMatchObject({ entry: { state: 'active' } });

		// the same passkey on a clean device
		const device = newClient('Sam again');
		device.passkey = source.passkey;
		await startApp(device);
		const { recoverWithPasskey } = await import('@/lib/recovery/passkeyRecovery');
		const { fetchVaults } = await import('@/lib/recovery/vault');
		const { backup, prepared } = await recoverWithPasskey({ credentials: device.passkey.credentials, rpId: 'localhost', fetchVaults });
		expect(await device.app.store.importBackup({ identity: backup.identity, keys: backup.keys }, { lock: prepared } as never)).toMatchObject({ status: 'active' });
		device.hash = source.hash;
		expect((await vaultEntries(device, source.hash)).get('account_seed')).toBe(bytesToHex(SEED_S));
		expectSeeded(await exportOf(device), SEED_S);
	});

	it('the keyring: added from a backup, exported, activated, and made the master with its seed', async () => {
		const master = newClient('Alice');
		master.passkey = prfAuthenticator('at-create');
		const masterBackup = await seedlessOn(master, { lock: 'prf' });
		await (await keyringStore()).addFromBackup(seededBackup(SEED_S, 'Sam'));
		const sam = accountSeedUserHash(SEED_S);

		expectSeeded(copy(await (await em()).exportKeyringAccount(sam)) as Backup, SEED_S);
		await master.app.store.activateKeyringAccount(sam);
		expectSeeded(await exportOf(master), SEED_S);
		await master.app.store.returnToMaster();
		expect((await exportOf(master)).keys.account_seed).toBeUndefined();

		expect(await master.app.store.makeMaster(sam)).toEqual({ status: 'signed-in' });
		expect(registry(master).map((c) => c.user_hash)).toEqual([sam]);
		expect((await vaultEntries(master, sam)).get('account_seed')).toBe(bytesToHex(SEED_S));
		expectSeeded(await exportOf(master), SEED_S);
		// Alice, seedless, went into Sam's keyring as she was
		const alice = copy(await (await em()).exportKeyringAccount(master.hash)) as Backup;
		expect(alice.keys.account_seed).toBeUndefined();
		for (const name of SEED_KEYS) expect(alice.keys[name], name).toBe(masterBackup.keys[name]);

		await startApp(master);
		await master.app.store.login(sam);
		expectSeeded(await exportOf(master), SEED_S);
	});

	// The same keys in another spelling the SDK takes: the vault keeps them as the SDK writes them.
	it.each([
		['its hex keys in capitals', (keys: Backup['keys']) => {
			for (const name of ['contact_skey', 'evm_skey', 'meta_seed']) keys[name] = (keys[name] as string).toUpperCase();
		}],
		['its contact key in base64', (keys: Backup['keys']) => {
			keys.contact_skey = encodeBytes(hexToBytes(keys.contact_skey as string));
		}],
	])('the keyring: a backup with %s is made the master, and opens after a reload', async (_, respell) => {
		const shouted = copy(seededBackup(SEED_S, 'Sam'));
		respell(shouted.keys);
		expect(shouted.keys).not.toEqual(seededBackup(SEED_S, 'Sam').keys);
		expect(inspectAccountBackup({ identity: shouted.identity, keys: shouted.keys })).toMatchObject({ ok: true });
		const master = newClient('Alice');
		master.passkey = prfAuthenticator('at-create');
		await register(master, { lock: 'prf' });
		await (await keyringStore()).addFromBackup(shouted);
		const sam = accountSeedUserHash(SEED_S);

		expect(await master.app.store.makeMaster(sam)).toEqual({ status: 'signed-in' });
		expect(registry(master).map((c) => c.user_hash)).toEqual([sam]);
		expectSeeded(await exportOf(master), SEED_S);

		// the same passkey opens it after a reload
		const asked = master.passkey.calls.length;
		await startApp(master);
		await master.app.store.login(sam);
		expect(master.passkey.calls.slice(asked)).toEqual(['get']);
		expectSeeded(await exportOf(master), SEED_S);
	});

	// Activation takes the keys from the keyring entry, which keeps the backup's spelling.
	it.each([['seeded', true], ['seedless', false]])('the keyring: a %s account added with its contact key in base64 signs contact challenges once activated', async (_, seeded) => {
		const backup = seeded ? seededBackup(SEED_S, 'Sam') : seedlessBackup('Sam');
		const base64Contact = encodeBytes(hexToBytes(backup.keys.contact_skey as string));
		const added = copy(backup);
		added.keys.contact_skey = base64Contact;
		expect(inspectAccountBackup({ identity: added.identity, keys: added.keys })).toMatchObject({ ok: true });
		const master = newClient('Alice');
		await seedlessOn(master);
		await (await keyringStore()).addFromBackup(added);
		const user = backup.identity.user_hash;
		// the entry is stored as it came, base64 and all
		expect((copy(await (await em()).exportKeyringAccount(user)) as Backup).keys.contact_skey).toBe(base64Contact);

		await master.app.store.activateKeyringAccount(user);
		expect(master.app.store.currentUserHash).toBe(user);
		const challenge = bytesToHex(randomBytes(32));
		const signature = await (await em()).signContactChallenge(challenge);

		// the active account's contact key, as its card certifies it under its signing key
		const card = master.app.store.currentUser as unknown as { contact_pkey: string; contact_cert: string; sign_pkey: string };
		const contactPkey = decodeBase64(card.contact_pkey);
		expect(ml_dsa87.verify(decodeBase64(card.contact_cert), contactPkey, decodeBase64(card.sign_pkey))).toBe(true);
		expect(card.contact_pkey).toBe(backup.identity.contact_pkey);
		expect(secp.verify(signature, sha256(hexToBytes(challenge)), contactPkey)).toBe(true);
	});

	// Seeded, the SDK's seed check refuses the vault on reading it back; seedless, the readback's own comparison does.
	it.each([['seeded', true], ['seedless', false]])('the keyring: a change of master to a %s account whose new vault keeps another contact key changes nothing', async (_, seeded) => {
		const added = seeded ? seededBackup(SEED_S, 'Sam') : seedlessBackup('Bob');
		const master = newClient('Alice');
		master.passkey = prfAuthenticator('at-create');
		await register(master, { lock: 'prf' });
		await (await keyringStore()).addFromBackup(added);
		const before = registry(master);
		// every vault made from here stores another account's contact key
		const vaults = master.vault.vaults;
		const add = vaults.set.bind(vaults);
		const foreignContact = seededBackup(SEED_T, 'T').keys.contact_skey;
		vaults.set = (id, vault) => add(id, { ...vault, set: (k, v) => vault.set(k, k === 'contact_skey' ? foreignContact : v) });
		try {
			await expect(master.app.store.makeMaster(added.identity.user_hash)).rejects.toThrow();
		} finally {
			vaults.set = add;
		}
		expect(registry(master)).toEqual(before);
	});

	it('the keyring: another account of this device added with its vault\'s seed', async () => {
		const device = await seededOn(newClient('Sam'), SEED_S, 'Sam');
		await device.app.store.logout();
		await device.app.store.registerNewUser({ name: 'Alice', lock: 'legacy' } as never);
		await (await keyringStore()).addLocal(device.hash);
		expectSeeded(copy(await (await em()).exportKeyringAccount(device.hash)) as Backup, SEED_S);
	});
});

describe('a seeded payload that is not its seed\'s, refused before anything is written', () => {
	const sam = () => seededBackup(SEED_S, 'Sam');
	const cases: Array<[string, () => Backup]> = [
		['the seed wrapped in an array', () => { const b = sam(); return { ...b, keys: { ...b.keys, account_seed: [b.keys.account_seed] } }; }],
		['a null seed', () => { const b = sam(); return { ...b, keys: { ...b.keys, account_seed: null } }; }],
		['an empty seed', () => { const b = sam(); return { ...b, keys: { ...b.keys, account_seed: '' } }; }],
		['another account\'s seed', () => { const b = sam(); return { ...b, keys: { ...b.keys, account_seed: bytesToHex(SEED_T) } }; }],
		['the seed without its guardian seed', () => without(sam(), 'meta_seed')],
		['an EVM key the seed does not derive', () => { const b = sam(); return { ...b, keys: { ...b.keys, evm_skey: seededBackup(SEED_T, 'T').keys.evm_skey } }; }],
	];

	it.each(cases)('restoring a backup with %s', async (_, bad) => {
		const device = newClient('Device');
		await startApp(device);
		const before = await deviceState(device);
		await expect(device.app.store.importBackup(bad(), LEGACY)).rejects.toMatchObject({ name: 'BackupMismatchError' });
		expect(await deviceState(device)).toEqual(before);
		expect(device.app.store.currentUserHash).toBeFalsy();
	});

	it.each(cases)('adding to the keyring an account with %s', async (_, bad) => {
		const master = newClient('Alice');
		await register(master);
		await expect((await keyringStore()).addFromBackup(bad())).rejects.toMatchObject({ name: 'KeyringRefusedError', code: 'damaged' });
		expect((await (await em()).listKeyring()).accounts).toEqual([]);
	});
});

describe('seedless accounts, and copies with and without the seed', () => {
	it.each([['a password', LEGACY], ['a passkey', { lock: 'prf' }]])('restores an account created before seeds, behind %s, which opens after a reload with no seed anywhere', async (_, lock) => {
		const device = newClient('Bob');
		if ((lock as { lock: string }).lock === 'prf') device.passkey = prfAuthenticator('at-create');
		const backup = await seedlessOn(device, lock);
		expect(await exportOf(device)).toMatchObject({ keys: backup.keys });

		await startApp(device);
		await device.app.store.login(device.hash);
		expect(device.app.store.currentUserHash).toBe(device.hash);
		const exported = await exportOf(device);
		expect(exported.keys.account_seed).toBeUndefined();
		for (const name of SEED_KEYS) expect(exported.keys[name], name).toBe(backup.keys[name]);
		expect((await vaultEntries(device, device.hash)).has('account_seed')).toBe(false);
	});

	it('stores a seedless backup\'s contact key given in base64 as the hex the SDK writes, and it opens after a reload', async () => {
		const device = newClient('Bob');
		await startApp(device);
		const backup = seedlessBackup('Bob');
		const respelled = copy(backup);
		respelled.keys.contact_skey = encodeBytes(hexToBytes(backup.keys.contact_skey as string));
		respelled.keys.evm_skey = (backup.keys.evm_skey as string).toUpperCase();
		expect(await device.app.store.importBackup(respelled, LEGACY)).toMatchObject({ status: 'active' });
		device.hash = backup.identity.user_hash;
		const entries = await vaultEntries(device, device.hash);
		expect(entries.get('contact_skey')).toBe(backup.keys.contact_skey);
		expect(entries.get('evm_skey')).toBe(backup.keys.evm_skey);

		await startApp(device);
		await device.app.store.login(device.hash);
		const exported = await exportOf(device);
		for (const name of SEED_KEYS) expect(exported.keys[name], name).toBe(backup.keys[name]);
	});

	it.each([['as the vault spells them', (keys: Backup['keys']) => keys], ['with its contact key in base64', (keys: Backup['keys']) => ({ ...keys, contact_skey: encodeBytes(hexToBytes(keys.contact_skey as string)) })]])('keeps the vault\'s seed when a seedless copy of the same account is restored over it, %s', async (_, respell) => {
		const device = await seededOn(newClient('Sam'), SEED_S, 'Sam');
		await device.app.store.logout();
		const copyOf = withoutSeed(seededBackup(SEED_S, 'Sam'));
		copyOf.keys = respell(copyOf.keys);
		expect(await device.app.store.importBackup(copyOf, LEGACY)).toMatchObject({ status: 'active' });
		expect((await vaultEntries(device, device.hash)).get('account_seed')).toBe(bytesToHex(SEED_S));
		expectSeeded(await exportOf(device), SEED_S);
	});

	it('refuses, writing nothing, a seedless copy whose keys are not the ones the vault\'s seed derives', async () => {
		const device = await seededOn(newClient('Sam'), SEED_S, 'Sam');
		await device.app.store.logout();
		const other = withoutSeed(seededBackup(SEED_S, 'Sam'));
		other.keys.evm_skey = seededBackup(SEED_T, 'T').keys.evm_skey;
		const before = await deviceState(device);
		await expect(device.app.store.importBackup(other, LEGACY)).rejects.toMatchObject({ name: 'AccountSeedConflictError' });
		expect(await deviceState(device)).toEqual(before);
	});

	it('never adds the seed in place to a vault holding the same account without it', async () => {
		const device = newClient('Sam');
		await startApp(device);
		await device.app.store.importBackup(withoutSeed(seededBackup(SEED_S, 'Sam')), LEGACY);
		device.hash = device.app.store.currentUserHash as unknown as string;
		await device.app.store.logout();
		const before = await deviceState(device);
		await expect(device.app.store.importBackup(seededBackup(SEED_S, 'Sam'), LEGACY)).rejects.toMatchObject({ name: 'AccountSeedConflictError' });
		expect(await deviceState(device)).toEqual(before);
		expect((await vaultEntries(device, device.hash)).has('account_seed')).toBe(false);
	});

	it('keeps a keyring entry\'s seed when a seedless copy of it is added again', async () => {
		const master = newClient('Alice');
		await register(master);
		await (await keyringStore()).addFromBackup(seededBackup(SEED_S, 'Sam'));
		await expect((await keyringStore()).addFromBackup(withoutSeed(seededBackup(SEED_S, 'Sam')))).rejects.toMatchObject({ code: 'duplicate' });
		expectSeeded(copy(await (await em()).exportKeyringAccount(accountSeedUserHash(SEED_S))) as Backup, SEED_S);
	});
});

describe('an export started while the identity switches', () => {
	// Each export is held back by `ticks` turns of the event loop's microtasks
	// behind a switch that has begun. Whatever it gives is one identity's whole:
	// the seed it carries derives its keys, and a seedless identity's carries none.
	const exportsAround = async (master: Client, switching: () => Promise<unknown>, shown: Record<string, unknown>) => {
		const outcomes: Array<'fenced' | Backup> = [];
		for (const ticks of [0, 1, 2, 3, 5, 8, 13, 21, 55]) {
			const switched = switching();
			for (let i = 0; i < ticks; i++) await Promise.resolve();
			const exported = (await em()).exportBackup(shown).then(
				(backup) => copy(backup) as Backup,
				// SessionFencedError: the identity shown is no longer the one open, or it changed during the read
				(e: Error) => { expect(e.message).toMatch(/^backup export: /); return 'fenced' as const; },
			);
			outcomes.push(await exported);
			await switched;
		}
		return outcomes;
	};

	it('gives the seeded identity\'s keys with its seed, or nothing, while it returns to the master', async () => {
		const master = newClient('Alice');
		await register(master);
		await (await keyringStore()).addFromBackup(seededBackup(SEED_S, 'Sam'));
		const sam = accountSeedUserHash(SEED_S);
		await master.app.store.activateKeyringAccount(sam);
		const shownSam = copy(master.app.store.currentUser) as unknown as Record<string, unknown>;
		const outcomes = await exportsAround(master, async () => {
			if (master.app.store.currentUserHash !== sam) await master.app.store.activateKeyringAccount(sam);
			await master.app.store.returnToMaster();
		}, shownSam);
		const made = outcomes.filter((o): o is Backup => o !== 'fenced');
		expect(made.length).toBeGreaterThan(0);
		for (const backup of made) expectSeeded(backup, SEED_S);
	});

	it('gives the seedless master\'s keys without a seed, or nothing, while the seeded identity opens', async () => {
		const master = newClient('Alice');
		const aliceKeys = (await seedlessOn(master)).keys;
		await (await keyringStore()).addFromBackup(seededBackup(SEED_S, 'Sam'));
		const sam = accountSeedUserHash(SEED_S);
		const shownAlice = copy(master.app.store.currentUser) as unknown as Record<string, unknown>;
		const outcomes = await exportsAround(master, async () => {
			if (master.app.store.currentUserHash !== master.hash) await master.app.store.returnToMaster();
			await master.app.store.activateKeyringAccount(sam);
		}, shownAlice);
		const made = outcomes.filter((o): o is Backup => o !== 'fenced');
		expect(made.length).toBeGreaterThan(0);
		for (const backup of made) {
			expect(backup.identity.user_hash).toBe(master.hash);
			expect(backup.keys.account_seed).toBeUndefined();
			for (const name of SEED_KEYS) expect(backup.keys[name], name).toBe(aliceKeys[name]);
		}
	});
});
