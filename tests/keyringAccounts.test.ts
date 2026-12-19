// @vitest-environment jsdom
// Added accounts (task-subaccounts-client.md § Added accounts: the keyring):
// the full keys of another account in the master's encrypted `keyring` slot,
// added from a backup file or from another account of this device, and
// opened through the same session path as any identity (identityActivation).
// The account keeps its own vault and passkey; nothing ties it to the master
// on the server.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { derivePersonaV2, wipePersonaV2 } from '@buckitup/pq-client/personas';
import { cardKeyFields } from '@buckitup/pq-client/identity';
import { bytesToHex } from '@noble/hashes/utils';
import { toBytes } from '@buckitup/pq-client/signature';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import type { BackupContents } from '@/lib/backupContents';

const { server, net, register, startApp, stopAll, newClient, proofIsValid } = harness;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// Each vault opened from storage is a passkey prompt; creating one is not.
const prompts = ((globalThis as { __keyringPrompts?: { count: number } }).__keyringPrompts ??= { count: 0 });
vi.mock('@lo-fi/local-vault', async () => {
	const { vaultModule } = await import('./helpers/twoClients');
	const counter = (globalThis as { __keyringPrompts?: { count: number } }).__keyringPrompts!;
	return {
		...vaultModule,
		connect: (options: { addNewVault?: boolean }) => {
			if (!options.addNewVault) counter.count++;
			return vaultModule.connect(options as never);
		},
	};
});
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
// Decryption of a backup file, held when a test arms it: the real one runs once released.
type DecryptHold = { reached: boolean; release: () => void; wait: Promise<void> };
const decryptGate = ((globalThis as { __keyringDecrypt?: { hold: DecryptHold | null } }).__keyringDecrypt ??= { hold: null });
vi.mock('@/lib/backupCrypto', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@/lib/backupCrypto')>();
	return {
		...actual,
		decryptBackupFile: async (text: string, password: string) => {
			const gate = (globalThis as { __keyringDecrypt?: { hold: DecryptHold | null } }).__keyringDecrypt!;
			const hold = gate.hold;
			if (hold) {
				gate.hold = null;
				hold.reached = true;
				await hold.wait;
			}
			return actual.decryptBackupFile(text, password);
		},
	};
});
const holdDecryption = (): DecryptHold => {
	let release!: () => void;
	const wait = new Promise<void>((resolve) => { release = resolve; });
	const hold: DecryptHold = { reached: false, release, wait };
	decryptGate.hold = hold;
	return hold;
};
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('vue-router', () => ({ useRoute: () => ({ params: {}, query: {} }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const OWNER = 'u_' + 'e'.repeat(128);
const FAR = 'https://partner.example';

const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance();
const keyringOf = async () => (await import('@/store/keyring.store')).useKeyringStore();
type Store = Client['app']['store'];
const shown = (store: Store) => (store.currentUser as { user_hash?: string; name?: string } | null) ?? {};
const proofsBy = (author: string) => server.proofs.filter((p) => p.author === author);
const cardOn = (userHash: string) => server.table('user_cards').get(userHash);
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
/**
 * `backup`'s keys as an account created before guardian seeds, and so before
 * account seeds, carries them: without the seed, and with or without its meta seed.
 */
const preSeedKeys = (backup: BackupContents, { metaSeed }: { metaSeed: boolean }) => {
	const keys: Record<string, unknown> = copy(backup).keys;
	delete keys.account_seed;
	if (!metaSeed) delete keys.meta_seed;
	return keys;
};

/** Another account's backup, made on its own device of the same server. */
const backupOf = async (name: string): Promise<{ client: Client; backup: BackupContents }> => {
	const client = newClient(name);
	await register(client);
	return { client, backup: copy(await client.app.store.exportBackup()) as BackupContents };
};

let A: Client;
let B: Client;
let backupB: BackupContents;

beforeEach(async () => {
	server.reset();
	net.mode = 'online';
	server.route = (url) => {
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: { user_hash: OWNER } });
		// a one-shot read of storage rows by address, as the set walk reads another account's slots
		const storage = /\/shapes\?table=user_storage&where=([^&]+)/.exec(url)?.[1];
		if (storage) {
			const uuid = /uuid='([^']+)'/.exec(decodeURIComponent(storage))?.[1];
			const rows = [...server.table('user_storage').values()].filter((r) => r.uuid === uuid);
			return Response.json([...rows.map((r) => ({ key: `${r.user_hash}|${r.uuid}`, value: r, headers: { operation: 'insert' } })), { headers: { control: 'up-to-date' } }]);
		}
		const where = /\/shapes\?table=user_cards&where=([^&]+)/.exec(url)?.[1];
		if (!where) return undefined;
		const hash = /user_hash='([^']+)'/.exec(decodeURIComponent(where))?.[1];
		const row = hash ? server.table('user_cards').get(hash) : undefined;
		return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
	};
	({ client: B, backup: backupB } = await backupOf('Bob'));
	A = newClient('Alice');
	await register(A);
	await A.app.store.logout();
	prompts.count = 0;
	await A.app.store.login(A.hash);
});
afterEach(() => stopAll());

describe('adding an account from a backup', () => {
	it('keeps it in the master\'s keyring, opens it without a passkey, and back', async () => {
		const { store } = A.app;
		const keyring = await keyringOf();
		const added = await keyring.addFromBackup(copy(backupB));
		expect(added).toMatchObject({ userHash: B.hash, label: 'Bob', name: 'Bob' });
		expect(keyring.accounts.map((a) => a.userHash)).toEqual([B.hash]);
		// the switcher's state holds no key
		expect(JSON.stringify(keyring.accounts)).not.toMatch(/skey|meta_seed/);

		await keyring.activate(keyring.accounts[0]);
		expect(store.currentUserHash).toBe(B.hash);
		expect(shown(store).name).toBe('Bob');
		expect((await (await em()).exportVaultKeys()).sign_pkey).toBe(backupB.identity.sign_pkey);
		const from = server.proofs.length;
		await store.saveContact(OWNER, { name: 'Bob\'s contact' });
		expect(server.proofs.slice(from).every((p) => p.author === B.hash && proofIsValid(p))).toBe(true);

		await store.returnToMaster();
		expect(store.currentUserHash).toBe(A.hash);
		expect(prompts.count).toBe(1);
	});

	it('keeps each identity\'s contacts its own', async () => {
		const { store } = A.app;
		await store.saveContact(OWNER, { name: 'Alice\'s contact' });
		const keyring = await keyringOf();
		await keyring.addFromBackup(copy(backupB));
		await keyring.activate(keyring.accounts[0]);
		expect(await (await em()).loadContacts()).toEqual([]);
		await store.saveContact('u_' + 'f'.repeat(128), { name: 'Bob\'s contact' });

		await store.returnToMaster();
		expect((await (await em()).loadContacts()).map((c: { name: string }) => c.name)).toEqual(['Alice\'s contact']);
	});

	it('is still there after a reload, and opens with the one passkey prompt of the sign-in', async () => {
		await (await keyringOf()).addFromBackup(copy(backupB));
		await startApp(A);
		prompts.count = 0;
		await A.app.store.logout();
		await A.app.store.login(A.hash);
		const keyring = await keyringOf();
		await vi.waitFor(() => expect(keyring.accounts.map((a) => a.userHash)).toEqual([B.hash]), { timeout: 15_000, interval: 50 });
		await keyring.activate(keyring.accounts[0]);
		expect(A.app.store.currentUserHash).toBe(B.hash);
		expect(prompts.count).toBe(1);
	});

	it('refuses the master, an account already added, one of the master\'s personas, and keys that are not the card\'s; it writes nothing for them', async () => {
		const keyring = await keyringOf();
		const alice = copy(await A.app.store.exportBackup()) as BackupContents;
		await expect(keyring.addFromBackup(alice)).rejects.toMatchObject({ code: 'master' });

		await keyring.addFromBackup(copy(backupB));
		await expect(keyring.addFromBackup(copy(backupB))).rejects.toMatchObject({ code: 'duplicate' });

		const { backup: carol } = await backupOf('Carol');
		await startApp(A);
		await A.app.store.login(A.hash);
		const swapped = { identity: carol.identity, keys: { ...carol.keys, crypt_skey: backupB.keys.crypt_skey } };
		await expect((await keyringOf()).addFromBackup(swapped as BackupContents)).rejects.toMatchObject({ code: 'damaged', message: expect.stringMatching(/encryption key does not match/) });

		// the master's persona 0 (a persona v2, as new personas are), as a backup of it would carry it
		const parent = { signSkey: toBytes(alice.keys.sign_skey as string), cryptSkey: toBytes(alice.keys.crypt_skey as string) };
		const persona = derivePersonaV2(parent, 0);
		const personaBackup = {
			identity: { ...cardKeyFields(persona), name: 'Work' },
			keys: {
				sign_skey: btoa(String.fromCharCode(...persona.signSkey)), crypt_skey: btoa(String.fromCharCode(...persona.cryptSkey)),
				contact_skey: bytesToHex(persona.contactSkey), evm_skey: bytesToHex(persona.evmSkey), meta_seed: bytesToHex(persona.metaSeed),
				account_seed: bytesToHex(persona.accountSeed),
			},
		};
		wipePersonaV2(persona);
		const { usePersonasStore } = await import('@/store/personas.store');
		await usePersonasStore().create('Work');
		await expect((await keyringOf()).addFromBackup(personaBackup as BackupContents)).rejects.toMatchObject({ code: 'duplicate', message: expect.stringMatching(/personas/) });

		const listed = await (await em()).listKeyring();
		expect(listed.accounts.map((a: { userHash: string }) => a.userHash)).toEqual([B.hash]);
	});

	it('takes a backup with no guardian seed, and that account then has no guardian keys here', async () => {
		const keyring = await keyringOf();
		const keys = preSeedKeys(backupB, { metaSeed: false });
		const added = await keyring.addFromBackup({ identity: copy(backupB).identity, keys } as BackupContents);
		expect(added.noGuardianKeys).toBe(true);
		expect(keyring.accounts[0].noGuardianKeys).toBe(true);

		await keyring.activate(keyring.accounts[0]);
		const manager = await em();
		expect(await manager.guardianMetaSeed()).toBeNull();
		await expect(manager.guardianMetaSeed({ create: true })).rejects.toThrow(/no guardian keys/);
	});

	it('takes the guardian seed from a later backup of an account added without one, and keeps the rest of its entry', async () => {
		const keyring = await keyringOf();
		const seed = backupB.keys.meta_seed;
		const noSeed = preSeedKeys(backupB, { metaSeed: false });
		await keyring.addFromBackup({ identity: copy(backupB).identity, keys: noSeed } as BackupContents, { server: FAR, label: 'Bob at work' });
		const before = keyring.accounts[0];
		expect(before).toMatchObject({ label: 'Bob at work', server: FAR, noGuardianKeys: true });

		// the same account's backup, this time with its seed, from wherever: label and server are the entry's
		const updated = await keyring.addFromBackup({ identity: copy(backupB).identity, keys: preSeedKeys(backupB, { metaSeed: true }) } as BackupContents, { label: 'Something else' });
		expect(updated).toMatchObject({ userHash: B.hash, label: 'Bob at work', server: FAR, added_at: before.added_at });
		expect(updated.noGuardianKeys).toBeUndefined();
		await keyring.load();
		expect(keyring.accounts).toEqual([{ userHash: B.hash, label: 'Bob at work', name: 'Bob', server: FAR, added_at: before.added_at }]);

		// opened, the account has its own seed, the backup's, and no other
		await keyring.activate(keyring.accounts[0]);
		expect(await (await em()).guardianMetaSeed()).toBe(seed);
	});

	it('refuses a second backup that would replace the seed, or adds nothing new', async () => {
		const keyring = await keyringOf();
		await keyring.addFromBackup(copy(backupB));
		// a backup of the same account with its seed again: an ordinary duplicate
		await expect(keyring.addFromBackup(copy(backupB))).rejects.toMatchObject({ code: 'duplicate' });
		// one without a seed: nothing to take
		const noSeed = preSeedKeys(backupB, { metaSeed: false });
		await expect(keyring.addFromBackup({ identity: copy(backupB).identity, keys: noSeed } as BackupContents)).rejects.toMatchObject({ code: 'duplicate' });
		// one with another seed: the account's seed is never replaced
		// (seedless: a seeded copy with another seed is damaged, refused before this check)
		const other = { identity: copy(backupB).identity, keys: { ...preSeedKeys(backupB, { metaSeed: false }), meta_seed: 'ab'.repeat(32) } };
		await expect(keyring.addFromBackup(other as BackupContents)).rejects.toMatchObject({ code: 'duplicate', message: expect.stringMatching(/seed/) });

		await keyring.activate(keyring.accounts[0]);
		expect(await (await em()).guardianMetaSeed()).toBe(backupB.keys.meta_seed);
	});

	it('shows an entry that no longer checks out as damaged, never opens it, and takes it again from a backup', async () => {
		const keyring = await keyringOf();
		await keyring.addFromBackup(copy(backupB));
		const { backup: carol } = await backupOf('Carol');
		await startApp(A);
		await A.app.store.login(A.hash);
		// the stored entry's KEM key is replaced, as by a write that went wrong
		const manager = await em();
		const stored = copy(backupB);
		await manager.saveSlotJson('keyring', { $keyed: ['entries'], entries: { [B.hash]: {
			label: 'Bob', server: 'http://localhost:3000', card: { ...stored.identity }, keys: { ...stored.keys, crypt_skey: carol.keys.crypt_skey }, added_at: 1,
		} } });
		const reread = await keyringOf();
		await reread.load();
		expect(reread.accounts[0]).toMatchObject({ userHash: B.hash, damaged: expect.stringMatching(/encryption key/) });
		await expect(A.app.store.activateKeyringAccount(B.hash)).rejects.toMatchObject({ code: 'damaged' });
		expect(A.app.store.currentUserHash).toBe(A.hash);

		await reread.addFromBackup(copy(backupB));
		await reread.load();
		expect(reread.accounts[0].damaged).toBeUndefined();
		await reread.activate(reread.accounts[0]);
		expect(A.app.store.currentUserHash).toBe(B.hash);
	});
});

describe('an account the master already reaches through another account', () => {
	it('is refused from a backup, a file and this device, as one already in the set; a damaged path to it does not count', async () => {
		// Carol, a second account in Alice's browser; Bob adds her on his own device
		await A.app.store.registerNewUser({ name: 'Carol', lock: 'legacy' } as never);
		const carol = A.app.store.currentUserHash as unknown as string;
		const backupC = copy(await A.app.store.exportBackup()) as BackupContents;
		await startApp(B);
		await B.app.store.login(B.hash);
		await (await keyringOf()).addFromBackup(copy(backupC));
		// Alice adds Bob: she reaches Carol through him
		await startApp(A);
		await A.app.store.login(A.hash);
		const keyring = await keyringOf();
		await keyring.addFromBackup(copy(backupB));
		expect((await (await em()).listSet()).nodes.map((n: { userHash: string }) => n.userHash)).toContain(carol);

		await expect(keyring.addFromBackup(copy(backupC))).rejects.toMatchObject({ code: 'duplicate', message: expect.stringMatching(/already in your set/) });
		await expect(keyring.beginImport().add(copy(backupC), {})).rejects.toMatchObject({ code: 'duplicate' });
		await expect(keyring.addLocal(carol, { label: 'Carol' })).rejects.toMatchObject({ code: 'duplicate' });
		expect((await (await em()).listKeyring()).accounts.map((a: { userHash: string }) => a.userHash)).toEqual([B.hash]);

		// Bob's entry no longer checks out: Carol is reached through nothing healthy, and is added
		const stored = copy(backupB);
		await (await em()).saveSlotJson('keyring', { $keyed: ['entries'], entries: { [B.hash]: {
			label: 'Bob', server: 'http://localhost:3000', card: { ...stored.identity }, keys: { ...stored.keys, crypt_skey: backupC.keys.crypt_skey }, added_at: 1,
		} } });
		await expect(keyring.addFromBackup(copy(backupC))).resolves.toMatchObject({ userHash: carol });
	});

	it('is refused as unavailable while an account on the way cannot be reached, and added once it can', async () => {
		const { client: C, backup: backupC } = await backupOf('Carol');
		await startApp(A);
		await A.app.store.login(A.hash);
		const keyring = await keyringOf();
		await keyring.addFromBackup(copy(backupB));
		// Bob's slots cannot be fetched now; Alice's own are read as before
		const route = server.route;
		const bobsRows = new Set([...server.table('user_storage').values()].filter((r) => r.user_hash === B.hash).map((r) => r.uuid));
		server.route = (url) => {
			const uuid = /uuid='([^']+)'/.exec(decodeURIComponent(url))?.[1];
			if (/\/shapes\?table=user_storage/.test(url) && uuid && bobsRows.has(uuid)) return Promise.reject(new TypeError('Failed to fetch'));
			return route!(url);
		};
		await expect(keyring.addFromBackup(copy(backupC))).rejects.toMatchObject({ code: 'unavailable' });
		expect((await (await em()).listKeyring()).accounts.map((a: { userHash: string }) => a.userHash)).toEqual([B.hash]);
		server.route = route;
		await expect(keyring.addFromBackup(copy(backupC))).resolves.toMatchObject({ userHash: C.hash });
	});
});

describe('adding an account from a backup file on the add screen', () => {
	const PASSWORD = 'Correct-Horse-9!';

	type Screen = { modal: import('@vue/test-utils').VueWrapper; svc: { $swal: { fire: ReturnType<typeof vi.fn> }; $mitt: { emit: ReturnType<typeof vi.fn> } } };

	/** The add screen as the app mounts it. */
	const openAddScreen = async (): Promise<Screen> => {
		const { mount } = await import('@vue/test-utils');
		const { default: Modal_Keyring_Add } = await import('@/components/modal/views/Modal_Keyring_Add.vue');
		const svc = { $swal: { fire: vi.fn(async () => ({})) }, $mitt: { emit: vi.fn() } };
		return { modal: mount(Modal_Keyring_Add, { global: { provide: svc } }), svc };
	};

	/** Picks an encrypted file of `backup` on the screen and types its password. */
	const pickFile = async ({ modal }: Screen, backup: BackupContents, name: string) => {
		const { encryptBackupFile } = await import('@/lib/backupCrypto');
		const body = await encryptBackupFile(JSON.stringify(copy(backup)), PASSWORD);
		// the input is remounted after a file: find the one there now
		const input = modal.get('input[type="file"]');
		Object.defineProperty(input.element, 'files', { value: [new File([body], name)], configurable: true });
		await input.trigger('change');
		await vi.waitFor(() => expect(modal.find('[data-test="keyring-password"]').exists()).toBe(true), { timeout: 15_000, interval: 50 });
		await modal.get('[data-test="keyring-password"]').setValue(PASSWORD);
	};

	/** The add screen with an encrypted backup of Bob picked and its password typed. */
	const pickBobsFile = async () => {
		const screen = await openAddScreen();
		await pickFile(screen, backupB, 'bob.bukitup');
		return screen;
	};

	const keyringHashes = async () => (await (await em()).listKeyring()).accounts.map((a: { userHash: string }) => a.userHash);

	it('adds the account the file holds', async () => {
		const { modal, svc } = await pickBobsFile();
		await modal.get('[data-test="keyring-decrypt"]').trigger('click');
		await vi.waitFor(async () => expect((await (await em()).listKeyring()).accounts.map((a: { userHash: string }) => a.userHash)).toEqual([B.hash]), { timeout: 30_000, interval: 100 });
		expect(svc.$swal.fire).toHaveBeenCalledWith(expect.objectContaining({ icon: 'success' }));
		modal.unmount();
	});

	it('writes nothing when the master signs out and back in while the file decrypts', async () => {
		const { modal, svc } = await pickBobsFile();
		const decryption = holdDecryption();
		await modal.get('[data-test="keyring-decrypt"]').trigger('click');
		await vi.waitFor(() => expect(decryption.reached).toBe(true), { timeout: 15_000, interval: 50 });

		// the same master, a new session
		await A.app.store.logout();
		await A.app.store.login(A.hash);
		decryption.release();

		await vi.waitFor(() => expect(svc.$swal.fire).toHaveBeenCalled(), { timeout: 30_000, interval: 100 });
		expect(svc.$swal.fire).toHaveBeenCalledWith(expect.objectContaining({ icon: 'error', title: 'The account was not added' }));
		expect(svc.$swal.fire).not.toHaveBeenCalledWith(expect.objectContaining({ icon: 'success' }));
		expect((await (await em()).listKeyring()).accounts).toEqual([]);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		modal.unmount();
	});

	it('never imports a first file that finishes after a second was picked in a new session; the second imports as usual', async () => {
		const { client: C, backup: backupC } = await backupOf('Carol');
		await startApp(A);
		await A.app.store.login(A.hash);

		const screen = await openAddScreen();
		const { modal, svc } = screen;
		await pickFile(screen, backupB, 'bob.bukitup');
		const first = holdDecryption();
		await modal.get('[data-test="keyring-decrypt"]').trigger('click');
		await vi.waitFor(() => expect(first.reached).toBe(true), { timeout: 15_000, interval: 50 });

		// the same master, a new session; then another file is picked in it
		await A.app.store.logout();
		await A.app.store.login(A.hash);
		await pickFile(screen, backupC, 'carol.bukitup');

		// the first file's decryption finishes now: its result belongs to nothing.
		// The decrypt button stays disabled until it has settled, whatever became of it.
		first.release();
		await vi.waitFor(() => expect(modal.get('[data-test="keyring-decrypt"]').attributes('disabled')).toBeUndefined(), { timeout: 30_000, interval: 50 });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(await keyringHashes()).toEqual([]);
		expect(svc.$swal.fire).not.toHaveBeenCalledWith(expect.objectContaining({ icon: 'success' }));

		// the second file goes in as any file does
		await modal.get('[data-test="keyring-decrypt"]').trigger('click');
		await vi.waitFor(async () => expect(await keyringHashes()).toEqual([C.hash]), { timeout: 30_000, interval: 100 });
		expect(svc.$swal.fire).toHaveBeenCalledWith(expect.objectContaining({ icon: 'success' }));
		expect(await keyringHashes()).not.toContain(B.hash);
		modal.unmount();
	});
});

describe('an account whose certificate is not its own', () => {
	it('is refused on import; a stored entry with one is listed as damaged and never opened', async () => {
		const { backup: carol } = await backupOf('Carol');
		await startApp(A);
		await A.app.store.login(A.hash);
		const keyring = await keyringOf();
		// Carol's contact certificate on Bob's card: a valid signature, but not Bob's over Bob's key
		const forged = { identity: { ...copy(backupB).identity, contact_cert: carol.identity.contact_cert }, keys: copy(backupB).keys };
		await expect(keyring.addFromBackup(forged as BackupContents)).rejects.toMatchObject({ code: 'damaged', message: expect.stringMatching(/contact certificate/) });
		expect((await (await em()).listKeyring()).accounts).toEqual([]);

		// an entry stored with a crypt certificate that is not Bob's
		await (await em()).saveSlotJson('keyring', { $keyed: ['entries'], entries: { [B.hash]: {
			label: 'Bob', server: 'http://localhost:3000', card: { ...copy(backupB).identity, crypt_cert: carol.identity.crypt_cert }, keys: copy(backupB).keys, added_at: 1,
		} } });
		await keyring.load();
		expect(keyring.accounts).toEqual([expect.objectContaining({ userHash: B.hash, damaged: expect.stringMatching(/crypt certificate/) })]);
		await expect(A.app.store.activateKeyringAccount(B.hash)).rejects.toMatchObject({ code: 'damaged' });
		expect(A.app.store.currentUserHash).toBe(A.hash);
	});
});

describe('an account of another server', () => {
	it('is opened here, its card published here when this server has none, and shown as from there · on here', async () => {
		// this server never had its card (gone before the add, so it never confirmed one: a first-time
		// account here, which publishes its card; a card it confirmed and then lost is refused instead)
		server.table('user_cards').delete(B.hash);
		const keyring = await keyringOf();
		await keyring.addFromBackup(copy(backupB), { server: FAR });
		expect(keyring.accounts[0].server).toBe(FAR);
		const { serverLine } = await import('@/lib/keyring/keyring');
		expect(serverLine(keyring.accounts[0].server)).toMatch(/^from partner\.example · on /);

		await keyring.activate(keyring.accounts[0]);
		expect(A.app.store.currentUserHash).toBe(B.hash);
		expect(cardOn(B.hash)?.sign_pkey).toBe(backupB.identity.sign_pkey);
		expect(proofsBy(B.hash).every(proofIsValid)).toBe(true);
	});
});

describe('adding another account of this device', () => {
	it('opens its own vault with its own passkey, adds it, and leaves it signing in on its own as before', async () => {
		// Carol is a second account in Alice's browser
		await A.app.store.registerNewUser({ name: 'Carol', lock: 'legacy' } as never);
		const carol = A.app.store.currentUserHash as unknown as string;
		const carolCard = copy(await A.app.store.exportBackup()) as BackupContents;
		await A.app.store.logout();
		await A.app.store.login(A.hash);

		prompts.count = 0;
		const keyring = await keyringOf();
		const added = await keyring.addLocal(carol, { label: 'Carol' });
		expect(added).toMatchObject({ userHash: carol, label: 'Carol' });
		// one prompt: Carol's own passkey, to read her keys
		expect(prompts.count).toBe(1);
		// Alice's session is as it was
		expect(A.app.store.currentUserHash).toBe(A.hash);
		expect(A.app.store.activeIsMaster).toBe(true);

		await keyring.activate(keyring.accounts[0]);
		expect(A.app.store.currentUserHash).toBe(carol);
		expect(prompts.count).toBe(1);

		// Carol keeps her own vault and passkey: she signs in alone as before, with the same keys
		await A.app.store.logout();
		expect((await (await em()).getLocalUserCards()).map((c: { user_hash: string }) => c.user_hash)).toContain(carol);
		await A.app.store.login(carol);
		expect(A.app.store.currentUserHash).toBe(carol);
		expect((await (await em()).exportVaultKeys()).sign_pkey).toBe(carolCard.identity.sign_pkey);
	});

	it('refuses the master itself', async () => {
		await expect((await keyringOf()).addLocal(A.hash)).rejects.toMatchObject({ code: 'master' });
	});

	/** Carol, a second account of this browser; her vault's next key read held until released. */
	const carolWithHeldVault = async () => {
		await A.app.store.registerNewUser({ name: 'Carol', lock: 'legacy' } as never);
		const carol = A.app.store.currentUserHash as unknown as string;
		await A.app.store.logout();
		await A.app.store.login(A.hash);
		const card = (await (await em()).getLocalUserCards()).find((c: { user_hash: string }) => c.user_hash === carol) as { vaultId: string };
		const vault = A.vault.vaults.get(card.vaultId)!;
		const get = vault.get.bind(vault);
		let release!: () => void;
		let reached = false;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		let armed = true;
		vault.get = async (key: string) => {
			if (armed && key === 'sign_skey') {
				armed = false;
				reached = true;
				await gate;
			}
			return get(key);
		};
		return { carol, release, reached: () => reached };
	};
	const fencedName = (error: unknown) => (error as { constructor?: { name?: string } } | null)?.constructor?.name ?? null;

	it('writes nothing when the master signs in again while the other vault opens', async () => {
		const held = await carolWithHeldVault();
		const keyring = await keyringOf();
		const adding = keyring.addLocal(held.carol, { label: 'Carol' }).then(() => null, (e: unknown) => e);
		await vi.waitFor(() => expect(held.reached()).toBe(true), { timeout: 15_000, interval: 50 });
		// the same master, a new session
		await A.app.store.logout();
		await A.app.store.login(A.hash);
		held.release();

		expect(fencedName(await adding)).toBe('SessionFencedError');
		expect((await (await em()).listKeyring()).accounts).toEqual([]);
		expect(A.app.store.currentUserHash).toBe(A.hash);
	});

	it('writes nothing when the master signs out while the other vault opens', async () => {
		const held = await carolWithHeldVault();
		const keyring = await keyringOf();
		const adding = keyring.addLocal(held.carol, { label: 'Carol' }).then(() => null, (e: unknown) => e);
		await vi.waitFor(() => expect(held.reached()).toBe(true), { timeout: 15_000, interval: 50 });
		await A.app.store.logout();
		held.release();

		expect(await adding).toBeInstanceOf(Error);
		expect(A.app.store.isAuthenticated).toBe(false);
		await A.app.store.login(A.hash);
		expect((await (await em()).listKeyring()).accounts).toEqual([]);
	});
});

describe('while another identity is active', () => {
	it('cannot add accounts: the keyring is the master\'s', async () => {
		const keyring = await keyringOf();
		await keyring.addFromBackup(copy(backupB));
		await keyring.activate(keyring.accounts[0]);
		await expect(keyring.addFromBackup(copy(backupB))).rejects.toThrow(/account your passkey opens/);
		// the list stays shown while the added account is active
		expect(keyring.accounts.map((a) => a.userHash)).toEqual([B.hash]);
	});
});
