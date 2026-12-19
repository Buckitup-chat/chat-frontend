// @vitest-environment jsdom
//
// The recovery phrase, through the app's own screens and the SDK 1.6.0
// account/v1 contract: Backup Center shows the open identity's 24 words only
// after a fresh passkey check on each reveal, drops them on a cancel, a sign-out
// or a switch, and discards an answer that arrives after the identity changed.
// The restore screen derives the account from the words, finds and checks its
// card, and restores it into a new passkey vault on a clean device.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { randomBytes } from '@noble/hashes/utils';
import {
	accountSeedFromHex, accountSeedToPhrase, accountSeedUserHash, seededAccount, wipeSeededAccount,
} from '@buckitup/pq-client/accountSeed';
import { backupAccountKeysFrom } from '@buckitup/pq-client/accountBackup';
import { cardKeyFields, generateIdentityKeys } from '@buckitup/pq-client/identity';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import { prfAuthenticator } from './helpers/prfAuthenticator';
import type { BackupContents } from '@/lib/backupContents';

const { server, net, register, startApp, stopAll, newClient } = harness;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });
(globalThis as { API_URL?: string }).API_URL = 'http://localhost:3000';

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
const LEGACY = { lock: 'legacy' } as never;
const KEYS = ['sign_skey', 'crypt_skey', 'evm_skey', 'contact_skey', 'meta_seed', 'account_seed'] as const;
const SEED_S = Uint8Array.from({ length: 32 }, (_, i) => 0x40 + i);

type Backup = BackupContents & { version?: number };
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const seededBackup = (seed: Uint8Array, name: string): Backup => {
	const account = seededAccount(seed);
	try {
		return { version: 1, identity: { ...cardKeyFields(account), name }, keys: { ...backupAccountKeysFrom(account) } };
	} finally {
		wipeSeededAccount(account);
	}
};
const seedlessBackup = (name: string): Backup => {
	const keys = generateIdentityKeys();
	const account = { ...keys, evmSkey: randomBytes(32), metaSeed: randomBytes(32) };
	return { version: 1, identity: { ...cardKeyFields(keys), name }, keys: { ...backupAccountKeysFrom(account as never) } };
};

const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance();
const keyringStore = async () => (await import('@/store/keyring.store')).useKeyringStore();
const exportOf = async (client: Client) => copy(await client.app.store.exportBackup()) as Backup;
const registry = (client: Client) => (client.vault.raw.get('pq-vaults-registry') ?? []) as Array<{ user_hash: string; vaultId: string; vaultLock?: string }>;
const vaultSeedOf = async (client: Client, userHash: string) => {
	const card = registry(client).find((c) => c.user_hash === userHash)!;
	return (await client.vault.vaults.get(card.vaultId)!.get('account_seed')) as string;
};
const phraseOf = (seedHex: string) => accountSeedToPhrase(accountSeedFromHex(seedHex));
/** Everything this device keeps, as text: vault rows, locks, registry, every vault's entries, and web storage. */
const everythingStored = async (client: Client) => JSON.stringify({
	raw: [...client.vault.raw.entries()],
	vaults: await Promise.all([...client.vault.vaults.values()].map(async (v) => v.entries!())),
	local: { ...localStorage },
	session: { ...sessionStorage },
});

/** A passkey prompt that waits until the test lets it answer. */
const holdNextPrompt = (client: Client) => {
	const credentials = client.passkey!.credentials;
	const get = credentials.get.bind(credentials);
	let release!: () => void;
	const released = new Promise<void>((resolve) => { release = resolve; });
	let asked!: () => void;
	const prompted = new Promise<void>((resolve) => { asked = resolve; });
	credentials.get = async (options?: Parameters<typeof get>[0]) => {
		credentials.get = get;
		asked();
		await released;
		return get(options);
	};
	return { prompted, release };
};

const mountCard = async () => {
	const { default: RecoveryPhraseCard } = await import('@/components/recovery/RecoveryPhraseCard.vue');
	const w: VueWrapper = mount(RecoveryPhraseCard);
	await flushPromises();
	return w;
};
const shownWords = (w: VueWrapper) => w.findAll('[data-test="recovery-phrase-words"] li').map((li) => li.text());
const clickShow = async (w: VueWrapper) => {
	await w.get('[data-test="recovery-phrase-show"]').trigger('click');
	await vi.waitFor(() => expect(w.find('[data-test="recovery-phrase-show"]').exists() && w.get('[data-test="recovery-phrase-show"]').attributes('disabled') !== undefined).toBe(false), { timeout: 30_000, interval: 20 });
};

beforeEach(() => {
	server.reset();
	net.mode = 'online';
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

describe('Show recovery phrase, in Backup Center', () => {
	const registered = async () => {
		const alice = newClient('Alice');
		alice.passkey = prfAuthenticator('at-create');
		await register(alice, { lock: 'prf' });
		return alice;
	};

	it('asks the passkey afresh on every reveal and shows only the open identity\'s 24 words', async () => {
		const alice = await registered();
		const expected = phraseOf(await vaultSeedOf(alice, alice.hash)).split(' ');
		const w = await mountCard();

		const before = alice.passkey!.calls.length;
		await clickShow(w);
		expect(alice.passkey!.calls.slice(before)).toEqual(['get']);
		expect(shownWords(w)).toEqual(expected);
		expect(expected).toHaveLength(24);

		await w.get('[data-test="recovery-phrase-hide"]').trigger('click');
		expect(w.find('[data-test="recovery-phrase-words"]').exists()).toBe(false);
		await clickShow(w);
		expect(alice.passkey!.calls.slice(before)).toEqual(['get', 'get']);
		expect(shownWords(w)).toEqual(expected);

		// the words are nowhere but on the screen
		expect(await everythingStored(alice)).not.toContain(expected.slice(0, 6).join(' '));

		// signing out takes them off it
		await alice.app.store.logout();
		await flushPromises();
		expect(w.find('[data-test="recovery-phrase-words"]').exists()).toBe(false);
		w.unmount();
	});

	it('shows nothing when the passkey check is cancelled, and asks again next time', async () => {
		const alice = await registered();
		const w = await mountCard();
		alice.passkey!.refuseNext();
		await clickShow(w);
		expect(w.find('[data-test="recovery-phrase-words"]').exists()).toBe(false);
		expect(w.get('[data-test="recovery-phrase-notice"]').text()).toMatch(/cancelled/);

		const before = alice.passkey!.calls.length;
		await clickShow(w);
		expect(alice.passkey!.calls.slice(before)).toEqual(['get']);
		expect(shownWords(w)).toHaveLength(24);
		w.unmount();
	});

	it('discards the answer when the identity changes while the passkey is asked', async () => {
		const alice = await registered();
		await (await keyringStore()).addFromBackup(seededBackup(SEED_S, 'Sam'));
		const sam = accountSeedUserHash(SEED_S);
		await alice.app.store.activateKeyringAccount(sam);
		const w = await mountCard();

		// on the screen: Sam's words are asked for, and the master opens before the passkey answers
		const held = holdNextPrompt(alice);
		await w.get('[data-test="recovery-phrase-show"]').trigger('click');
		await held.prompted;
		await alice.app.store.returnToMaster();
		expect(alice.app.store.currentUserHash).toBe(alice.hash);
		held.release();
		await vi.waitFor(() => expect(w.find('.spinner-border').exists()).toBe(false), { timeout: 30_000, interval: 20 });
		await flushPromises();
		expect(w.find('[data-test="recovery-phrase-words"]').exists()).toBe(false);

		// and the manager itself refuses the late answer, whoever asked
		await alice.app.store.activateKeyringAccount(sam);
		const again = holdNextPrompt(alice);
		const revealing = (await em()).revealRecoveryPhrase();
		await again.prompted;
		await alice.app.store.returnToMaster();
		again.release();
		await expect(revealing).rejects.toMatchObject({ message: expect.stringMatching(/^recovery phrase: /) });
		w.unmount();
	});

	it('shows the identity open now: a keyring account\'s own words, and none once it is left', async () => {
		const alice = await registered();
		await (await keyringStore()).addFromBackup(seededBackup(SEED_S, 'Sam'));
		await alice.app.store.activateKeyringAccount(accountSeedUserHash(SEED_S));
		const w = await mountCard();
		await clickShow(w);
		expect(shownWords(w)).toEqual(accountSeedToPhrase(SEED_S).split(' '));
		await alice.app.store.returnToMaster();
		await flushPromises();
		expect(w.find('[data-test="recovery-phrase-words"]').exists()).toBe(false);
		w.unmount();
	});

	it('explains that an account made without a seed has no phrase, and asks no passkey', async () => {
		const bob = newClient('Bob');
		bob.passkey = prfAuthenticator('at-create');
		await startApp(bob);
		const backup = seedlessBackup('Bob');
		await bob.app.store.importBackup(copy(backup), LEGACY);
		const w = await mountCard();
		expect(w.find('[data-test="recovery-phrase-unavailable"]').exists()).toBe(true);
		expect(w.find('[data-test="recovery-phrase-show"]').exists()).toBe(false);
		await expect((await em()).revealRecoveryPhrase()).rejects.toMatchObject({ name: 'RecoveryPhraseUnavailableError' });
		expect(bob.passkey!.calls).toEqual([]);
		w.unmount();
	});
});

describe('Restore from recovery phrase', () => {
	const svc = () => ({
		$swal: { fire: vi.fn(async () => ({})) },
		$swalModal: { value: { open: vi.fn(async () => true) } },
		$mitt: { emit: vi.fn() },
		$router: { replace: vi.fn() },
	});
	const mountRestore = async (provide = svc()) => {
		const { default: Modal } = await import('@/components/modal/views/Modal_Account_Restore_Phrase.vue');
		return mount(Modal, { global: { provide } });
	};
	const submit = async (w: VueWrapper, words: string) => {
		await w.get('[data-test="recovery-phrase-input"]').setValue(words);
		await w.get('form').trigger('submit');
		await vi.waitFor(() => expect(w.get('[data-test="recovery-phrase-restore"]').find('.spinner-border').exists()).toBe(false), { timeout: 60_000, interval: 20 });
	};

	it('brings the same account, all five keys and its seed, back on a clean device behind a new passkey', async () => {
		const alice = newClient('Alice');
		alice.passkey = prfAuthenticator('at-create');
		await register(alice, { lock: 'prf' });
		const original = await exportOf(alice);
		const w0 = await mountCard();
		await clickShow(w0);
		const words = shownWords(w0).join(' ');
		w0.unmount();

		const device = newClient('Alice phone');
		device.passkey = prfAuthenticator('at-create');
		await startApp(device);
		const logged = vi.spyOn(console, 'error');
		const w = await mountRestore();
		await submit(w, `  ${words.toUpperCase().replace(/ /g, '   ')}\n`);
		expect(w.find('[data-test="recovery-phrase-problem"]').exists(), w.text()).toBe(false);
		expect((w.get('[data-test="recovery-phrase-input"]').element as HTMLTextAreaElement).value).toBe('');
		w.unmount();

		expect(device.app.store.currentUserHash).toBe(alice.hash);
		expect(registry(device)).toEqual([expect.objectContaining({ user_hash: alice.hash, vaultLock: 'prf' })]);
		expect(device.passkey!.calls).toContain('create');
		const restored = await exportOf(device);
		expect(restored.identity.user_hash).toBe(original.identity.user_hash);
		for (const name of KEYS) expect(restored.keys[name], name).toBe(original.keys[name]);

		// signs in again after a reload, with the same keys
		await startApp(device);
		await device.app.store.login(alice.hash);
		const reloaded = await exportOf(device);
		for (const name of KEYS) expect(reloaded.keys[name], name).toBe(original.keys[name]);

		expect(await everythingStored(device)).not.toContain(words.split(' ').slice(0, 6).join(' '));
		expect(JSON.stringify(logged.mock.calls)).not.toContain(words.split(' ')[0] + ' ' + words.split(' ')[1]);
		logged.mockRestore();
	});

	it('restores a v2 persona from its own words as the same standalone account, with no trace of its parent', async () => {
		const alice = newClient('Alice');
		alice.passkey = prfAuthenticator('at-create');
		await register(alice, { lock: 'prf' });
		const manager = (await em()) as unknown as {
			createPersona(name: string): Promise<{ index: number; version: number; userHash: string }>;
			exportKeyringAccount(userHash: string): Promise<Backup>;
		};
		const persona = await manager.createPersona('Work');
		expect(persona).toMatchObject({ index: 0, version: 2 });
		const kept = copy(await manager.exportKeyringAccount(persona.userHash));
		await alice.app.store.activatePersona(persona.index, 'Work', persona.version);
		expect(alice.app.store.currentUserHash).toBe(persona.userHash);
		const w0 = await mountCard();
		await clickShow(w0);
		const words = shownWords(w0).join(' ');
		w0.unmount();
		expect(words).toBe(phraseOf(kept.keys.account_seed as string));

		const device = newClient('Work phone');
		device.passkey = prfAuthenticator('at-create');
		await startApp(device);
		const w = await mountRestore();
		await submit(w, words);
		expect(w.find('[data-test="recovery-phrase-problem"]').exists(), w.text()).toBe(false);
		w.unmount();

		expect(device.app.store.currentUserHash).toBe(persona.userHash);
		expect(registry(device)).toEqual([expect.objectContaining({ user_hash: persona.userHash, vaultLock: 'prf' })]);
		const restored = await exportOf(device);
		for (const name of KEYS) expect(restored.keys[name], name).toBe(kept.keys[name]);
		expect(JSON.stringify(restored)).not.toMatch(/persona|parent|"index"/);
		expect(JSON.stringify(restored)).not.toContain(alice.hash);
	});

	// The card lookup is held; the attempt is abandoned; then the card arrives.
	describe('an attempt abandoned while its card is read', () => {
		const holdCardReads = () => {
			const route = server.route!;
			let release!: () => void;
			const released = new Promise<void>((resolve) => { release = resolve; });
			let asked!: () => void;
			const reading = new Promise<void>((resolve) => { asked = resolve; });
			server.route = async (url, init) => {
				if (url.includes('table=user_cards')) { asked(); await released; }
				return route(url, init);
			};
			return { reading, release: () => { server.route = route; release(); } };
		};
		/** What a restore would change on `client`: vaults, locks, registry. */
		const deviceState = async (client: Client) => JSON.stringify({
			raw: [...client.vault.raw.entries()],
			vaults: await Promise.all([...client.vault.vaults.entries()].map(async ([id, v]) => [id, await v.entries!()])),
		});
		const publishedPhrase = async () => {
			const alice = newClient('Alice');
			alice.passkey = prfAuthenticator('at-create');
			await register(alice, { lock: 'prf' });
			return { alice, words: phraseOf(await vaultSeedOf(alice, alice.hash)) };
		};

		it('closing the restore window before the card arrives restores nothing and asks no passkey', async () => {
			const { words } = await publishedPhrase();
			const device = newClient('Device');
			device.passkey = prfAuthenticator('at-create');
			await startApp(device);
			const before = await deviceState(device);
			const services = svc();
			const w = await mountRestore(services);
			const held = holdCardReads();
			await w.get('[data-test="recovery-phrase-input"]').setValue(words);
			await w.get('form').trigger('submit');
			await held.reading;
			w.unmount(); // what closing the modal does
			held.release();
			await vi.waitFor(async () => { await flushPromises(); expect(server.route).toBeTruthy(); });
			for (let i = 0; i < 20; i++) await flushPromises();

			expect(device.passkey!.calls).toEqual([]);
			expect(await deviceState(device)).toBe(before);
			expect(registry(device)).toEqual([]);
			expect(device.app.store.currentUserHash).toBeFalsy();
			expect(services.$router.replace).not.toHaveBeenCalled();
			expect(services.$mitt.emit).not.toHaveBeenCalled();
			expect(services.$swalModal.value.open).not.toHaveBeenCalled();
		});

		it('another account signing in before the card arrives ends the attempt: nothing restored, no passkey', async () => {
			const { words } = await publishedPhrase();
			const device = newClient('Device');
			device.passkey = prfAuthenticator('at-create');
			await startApp(device);
			const bob = seedlessBackup('Bob');
			await device.app.store.importBackup(copy(bob), LEGACY);
			await device.app.store.logout();
			const services = svc();
			const w = await mountRestore(services);
			const held = holdCardReads();
			await w.get('[data-test="recovery-phrase-input"]').setValue(words);
			await w.get('form').trigger('submit');
			await held.reading;
			await device.app.store.login(bob.identity.user_hash);
			const before = await deviceState(device);
			held.release();
			for (let i = 0; i < 20; i++) await flushPromises();
			await vi.waitFor(() => expect(w.get('[data-test="recovery-phrase-restore"]').find('.spinner-border').exists()).toBe(false));

			expect(device.passkey!.calls).toEqual([]);
			expect(await deviceState(device)).toBe(before);
			expect(registry(device).map((c) => c.user_hash)).toEqual([bob.identity.user_hash]);
			expect(device.app.store.currentUserHash).toBe(bob.identity.user_hash);
			expect(services.$router.replace).not.toHaveBeenCalled();
			expect(services.$mitt.emit).not.toHaveBeenCalled();
			expect(services.$swalModal.value.open).not.toHaveBeenCalled();
			w.unmount();
		});
	});

	it.each([
		['too few words', () => accountSeedToPhrase(SEED_S).split(' ').slice(0, 23).join(' '), /24 words/],
		['a word not on the list', () => accountSeedToPhrase(SEED_S).replace(/^\S+/, 'notaword'), /Word 1 is not/],
		['a mistyped word that is on the list', () => {
			const words = accountSeedToPhrase(SEED_S).split(' ');
			[words[0], words[1]] = [words[1], words[0]];
			return words.join(' ');
		}, /not a recovery phrase/],
	])('refuses %s without asking the server or a passkey', async (_, words, message) => {
		const device = newClient('Device');
		device.passkey = prfAuthenticator('at-create');
		await startApp(device);
		const asked = vi.fn();
		const route = server.route;
		server.route = (url) => { if (url.includes('table=user_cards')) asked(url); return route!(url); };
		const w = await mountRestore();
		await submit(w, words());
		expect(w.get('[data-test="recovery-phrase-problem"]').text()).toMatch(message);
		expect(asked).not.toHaveBeenCalled();
		expect(device.passkey!.calls).toEqual([]);
		expect(registry(device)).toEqual([]);
		w.unmount();
	});

	it('says no account was found when the words derive one the server has no card for', async () => {
		const device = newClient('Device');
		device.passkey = prfAuthenticator('at-create');
		await startApp(device);
		const w = await mountRestore();
		await submit(w, accountSeedToPhrase(SEED_S));
		expect(w.get('[data-test="recovery-phrase-problem"]').text()).toMatch(/No account found/);
		expect(device.passkey!.calls).toEqual([]);
		expect(registry(device)).toEqual([]);
		w.unmount();
	});

	it('says the server cannot be reached, apart from a missing account, and restores nothing', async () => {
		const alice = newClient('Alice');
		alice.passkey = prfAuthenticator('at-create');
		await register(alice, { lock: 'prf' });
		const words = phraseOf(await vaultSeedOf(alice, alice.hash));
		const device = newClient('Device');
		device.passkey = prfAuthenticator('at-create');
		await startApp(device);
		net.mode = 'offline';
		const w = await mountRestore();
		await submit(w, words);
		expect(w.get('[data-test="recovery-phrase-problem"]').text()).toMatch(/cannot be reached/);
		expect(device.passkey!.calls).toEqual([]);
		expect(registry(device)).toEqual([]);
		w.unmount();
	});

	it('refuses a card on the server that holds other keys than the words derive', async () => {
		const sam = seededBackup(SEED_S, 'Sam');
		const alice = newClient('Alice');
		await register(alice, { lock: 'legacy' });
		// Sam's user_hash, Alice's card: what a server could hand out
		const aliceCard = server.table('user_cards').get(alice.hash)!;
		server.table('user_cards').set(sam.identity.user_hash, { ...aliceCard, user_hash: sam.identity.user_hash });
		const device = newClient('Device');
		device.passkey = prfAuthenticator('at-create');
		await startApp(device);
		const w = await mountRestore();
		await submit(w, accountSeedToPhrase(SEED_S));
		expect(w.get('[data-test="recovery-phrase-problem"]').text()).toMatch(/does not check out/);
		expect(registry(device)).toEqual([]);
		w.unmount();
	});
});
