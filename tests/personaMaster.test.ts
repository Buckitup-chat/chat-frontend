// @vitest-environment jsdom
// Making a persona the master on this device (task-subaccounts-client.md
// § Switching the master), on the fake server with PRF-locked vaults: Alice's
// device, whose passkey opens Alice, makes one of her personas — a v1 one
// moved into her keyring, or a v2 one kept there, both at index 0 — its
// master. The persona is chosen by user_hash. Each persistence boundary is cut
// once, as a closed tab cuts it, and the next start of the app is checked.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import { prfAuthenticator } from './helpers/prfAuthenticator';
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
// The passkey client this device's authenticator stands behind reads it on load.
(globalThis as { PublicKeyCredential?: unknown }).PublicKeyCredential ??= class PublicKeyCredential {};

const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance();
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
afterEach(() => {
	vi.useRealTimers();
	return stopAll();
});


// Loaded once the harness has set the browser globals up.
const sdk = async () => ({
	...(await import('@buckitup/pq-client/personas')),
	...(await import('@buckitup/pq-client/derivedIdentity')),
	...(await import('@buckitup/pq-client/keyring')),
	...(await import('@buckitup/pq-client/signature')),
});
const KEYRING_SLOT = 'keyring';
const PERSONAS_SLOT = 'personas';

type Entry = { label: string; card: Record<string, string>; keys: Record<string, string>; persona?: { index: number; version?: 2; hidden?: boolean } };
type Manager = {
	masterUserHash: string | null;
	exportVaultKeys(): Promise<{ sign_skey: string; crypt_skey: string }>;
	saveSlotJson(name: string, patch: unknown): Promise<{ status: string }>;
	loadSlotJson(name: string, opts?: { strict?: boolean }): Promise<Record<string, unknown> | null>;
	migratePersonas(): Promise<{ state: string; moved?: number }>;
	loadPersonas(): Promise<{ personas: { index: number; version: number; userHash: string }[] }>;
	personaUserHash(index: number, version?: 1 | 2): string;
};
const manager = async () => (await em()) as unknown as Manager;
const keyringEntries = async () => (((await (await manager()).loadSlotJson(KEYRING_SLOT, { strict: true })) ?? {}) as { entries?: Record<string, Entry> }).entries ?? {};
const legacyIndexes = async () => Object.keys(((await (await manager()).loadSlotJson(PERSONAS_SLOT)) as { personas?: object } | null)?.personas ?? {}).map(Number);

/** Alice's persona `index` of `version`: its card published, and, for `keptAt`, its keyring entry claiming that index. */
const persona = async (index: number, name: string, version: 1 | 2, keep: { at?: number } | null) => {
	const { derivePersona, derivePersonaV2, wipePersona, wipePersonaV2, signedUserCard, keyringPatch, toBytes } = await sdk();
	const m = await manager();
	const keys = await m.exportVaultKeys();
	const parent = { signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) };
	const derived = version === 1 ? derivePersona(parent, index) : derivePersonaV2(parent, index);
	try {
		const row = signedUserCard({ ...derived, cardName: name }, 1_700_000_000 + index, name);
		server.table('user_cards').set(row.user_hash, row);
		if (keep) {
			const { personaKeyringEntry } = await import('@/lib/personas/personaMigration');
			const entry = personaKeyringEntry(derived, keep.at ?? index, { name, created_at: 5 }, { row, verified: true }, version)!;
			await m.saveSlotJson(KEYRING_SLOT, keyringPatch({ [row.user_hash]: entry as never }));
		}
		return row.user_hash as string;
	} finally {
		if (version === 1) wipePersona(derived as never); else wipePersonaV2(derived as never);
	}
};

/**
 * Alice, PRF-locked, with two personas at index 0: a v1 one in the legacy
 * slot, moved into her keyring with its keys, and a v2 one kept there.
 */
const world = async () => {
	const A = newClient('Alice');
	A.passkey = prfAuthenticator('at-create');
	await register(A, { lock: 'prf' });
	const backupA = await backupOf(A);
	const { personasPatch } = await sdk();
	const m = await manager();
	const v1 = await persona(0, 'Old', 1, null);
	await m.saveSlotJson(PERSONAS_SLOT, personasPatch({ 0: { name: 'Old', created_at: 5 } }));
	expect(await m.migratePersonas()).toMatchObject({ state: 'complete', moved: 1 });
	const v2 = await persona(0, 'Work', 2, {});
	return { A, backupA, v1, v2 };
};

const restart = async (client: Client) => {
	client.vault.hold = undefined;
	await startApp(client);
};

/** What Alice's keyring and legacy slot hold of her personas, read as Alice. */
const alicePersonas = async () => {
	const entries = await keyringEntries();
	return { entries: Object.fromEntries(Object.entries(entries).filter(([, e]) => e.persona).map(([h, e]) => [h, e.persona])), legacy: await legacyIndexes() };
};

describe('making a persona the master on this device', () => {
	it('a v2 persona: one prompt, the same passkey opens it after a reload, and Alice is reached through its keyring', async () => {
		const { A, v1, v2 } = await world();
		const before = await alicePersonas();
		expect(before).toEqual({ entries: { [v1]: { index: 0 }, [v2]: { index: 0, version: 2 } }, legacy: [0] });
		const oldVaultId = registry(A)[0].vaultId;
		const oldLock = lockOf(A, oldVaultId)!;
		const asked = prompts(A);
		const keyring = (await import('@/store/keyring.store')).useKeyringStore();
		const personas = (await import('@/store/personas.store')).usePersonasStore();
		const identitySet = (await import('@/store/identitySet.store')).useIdentitySetStore();
		await keyring.load();
		await A.app.store.activateSetIdentity(v2);

		expect(await A.app.store.makeMaster(v2)).toEqual({ status: 'signed-in' });

		await vi.waitFor(() => {
			expect(keyring.state).toBe('listed');
			expect(keyring.accounts.map((account) => account.userHash)).toContain(A.hash);
			expect(personas.state).toBe('recovered');
			expect(personas.visible).toEqual([]);
			expect(identitySet.state).toBe('listed');
			expect(identitySet.byHash(A.hash)).toMatchObject({ kind: 'account', depth: 1 });
		}, { timeout: 10_000 });
		expect(A.passkey!.calls.slice(asked)).toEqual(['get']);
		expect((await manager()).masterUserHash).toBe(v2);
		expect(A.app.store.activeIsMaster).toBe(true);
		const [card, ...others] = registry(A);
		expect(others).toEqual([]);
		expect(card).toMatchObject({ user_hash: v2, vaultLock: 'prf' });
		expect(lockOf(A, card.vaultId)).toMatchObject({ credentialId: oldLock.credentialId });
		expect(vaultRows(A)).toEqual([`local-vault-${card.vaultId}`]);
		expect(markers(A)).toEqual([]);
		// the persona's own keyring holds Alice as a standalone account, with her full keys and no lineage
		const back = (await keyringEntries())[A.hash]!;
		expect(back).toMatchObject({ card: { user_hash: A.hash } });
		expect(back.persona).toBeUndefined();
		expect(Object.keys(back.keys)).toEqual(expect.arrayContaining(['sign_skey', 'crypt_skey', 'evm_skey', 'contact_skey']));
		expect(await listSet()).toEqual([['master', 'Work', 0], ['account', 'Alice', 1], ['persona', 'Old', 2]]);

		// Alice, reached back: her persona entries and their lineage as they were
		await A.app.store.activateSetIdentity(A.hash);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		expect(await alicePersonas()).toEqual(before);

		// a reload: the same passkey opens the persona, once
		await restart(A);
		const again = prompts(A);
		await A.app.store.login(v2);
		expect(A.passkey!.calls.slice(again)).toEqual(['get']);
		expect((await manager()).masterUserHash).toBe(v2);
		await A.app.store.activateSetIdentity(A.hash);
		expect(A.app.store.currentUserHash).toBe(A.hash);
	});

	it('a v1 persona sharing its index with a v2 one: the user_hash chosen is the one made the master', async () => {
		const { A, v1, v2 } = await world();
		expect(await A.app.store.makeMaster(v1)).toEqual({ status: 'signed-in' });
		expect((await manager()).masterUserHash).toBe(v1);
		expect(registry(A).map((c) => c.user_hash)).toEqual([v1]);
		expect((await keyringEntries())[A.hash]?.persona).toBeUndefined();

		await restart(A);
		await A.app.store.login(v1);
		expect((await manager()).masterUserHash).toBe(v1);
		await A.app.store.activateSetIdentity(A.hash);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		expect((await alicePersonas()).entries).toEqual({ [v1]: { index: 0 }, [v2]: { index: 0, version: 2 } });
		await A.app.store.activateSetIdentity(v2);
		expect(A.app.store.currentUserHash).toBe(v2);
	});

	it('leaves another device on Alice, with both personas listed', async () => {
		const { A, backupA, v1, v2 } = await world();
		const phone = newClient('Alice phone');
		await startApp(phone);
		await phone.app.store.importBackup(copy(backupA), { lock: 'legacy' } as never);

		await startApp(A);
		await A.app.store.login(A.hash);
		expect(await A.app.store.makeMaster(v2)).toEqual({ status: 'signed-in' });

		await startApp(phone);
		await phone.app.store.login(A.hash);
		expect((await manager()).masterUserHash).toBe(A.hash);
		expect((await (await manager()).loadPersonas()).personas.map((p) => p.userHash).sort()).toEqual([v1, v2].sort());
	});
});

describe('the round trip: Alice, a persona, Alice again', () => {
	it('makes Alice the master again with the same passkey, keeping her persona entry and its lineage, and after a reload', async () => {
		const { A, v1, v2 } = await world();
		const before = await alicePersonas();
		const credential = lockOf(A, registry(A)[0].vaultId)!.credentialId;
		expect(await A.app.store.makeMaster(v2)).toEqual({ status: 'signed-in' });
		const asked = prompts(A);

		// back: Alice's keyring already holds the persona, as her persona — that entry is the path back
		expect(await A.app.store.makeMaster(A.hash)).toEqual({ status: 'signed-in' });

		expect(A.passkey!.calls.slice(asked)).toEqual(['get']);
		expect((await manager()).masterUserHash).toBe(A.hash);
		const [card, ...others] = registry(A);
		expect(others).toEqual([]);
		expect(card).toMatchObject({ user_hash: A.hash, vaultLock: 'prf' });
		expect(lockOf(A, card.vaultId)).toMatchObject({ credentialId: credential });
		expect(markers(A)).toEqual([]);
		expect(await alicePersonas()).toEqual(before);
		expect((await keyringEntries())[v2]).toMatchObject({ label: 'Work', persona: { index: 0, version: 2 } });

		await restart(A);
		const again = prompts(A);
		await A.app.store.login(A.hash);
		expect(A.passkey!.calls.slice(again)).toEqual(['get']);
		expect((await manager()).masterUserHash).toBe(A.hash);
		expect(await alicePersonas()).toEqual(before);
		expect((await (await manager()).loadPersonas()).personas.map((p) => p.userHash).sort()).toEqual([v1, v2].sort());
		await A.app.store.activateSetIdentity(v2);
		expect(A.app.store.currentUserHash).toBe(v2);
	});

	it('keeps each master\'s keyring copy to its own vault and keyring across the round trip, and ignores one naming another owner', async () => {
		type Copy = { owner: string; record: { entries?: Record<string, unknown> } };
		const vaultOfMaster = (userHash: string) => {
			const card = registry(A).find((c) => c.user_hash === userHash)!;
			return A.vault.vaults.get(card.vaultId)!;
		};
		const copyIn = async (userHash: string) => {
			const text = await vaultOfMaster(userHash).get('keyring_copy');
			return typeof text === 'string' ? JSON.parse(text) as Copy : null;
		};
		const live = (entries: Record<string, unknown> | undefined) => Object.entries(entries ?? {}).filter(([, e]) => e).map(([h]) => h).sort();
		const { A, v1, v2 } = await world();

		expect(await A.app.store.makeMaster(v2)).toEqual({ status: 'signed-in' });
		expect(await (await em() as unknown as { keyringCopySettled(): Promise<{ state: string }> }).keyringCopySettled()).toMatchObject({ state: 'complete' });
		const personaCopy = await copyIn(v2);
		expect(personaCopy?.owner).toBe(v2);
		expect(live(personaCopy?.record.entries)).toEqual([A.hash]);

		expect(await A.app.store.makeMaster(A.hash)).toEqual({ status: 'signed-in' });
		expect(await (await em() as unknown as { keyringCopySettled(): Promise<{ state: string }> }).keyringCopySettled()).toMatchObject({ state: 'complete' });
		const aliceCopy = await copyIn(A.hash);
		expect(aliceCopy?.owner).toBe(A.hash);
		expect(live(aliceCopy?.record.entries)).toEqual([v1, v2].sort());
		expect(live((await keyringEntries()) as Record<string, unknown>)).toEqual([v1, v2].sort());

		// the persona's copy — holding Alice's standalone entry, which her own keyring lacks — put in
		// Alice's vault: never read as hers, so nothing of it is written into her keyring
		await vaultOfMaster(A.hash).set('keyring_copy', JSON.stringify(personaCopy));
		await restart(A);
		await A.app.store.login(A.hash);
		const reconciled = await (await em() as unknown as { keyringCopySettled(): Promise<{ state: string; restored?: number }> }).keyringCopySettled();
		expect(reconciled.restored ?? 0).toBe(0);
		expect((await keyringEntries())[A.hash]).toBeUndefined();
		expect((await copyIn(A.hash))?.owner).toBe(A.hash);
	});

	// Alice's entry for the persona, as the persona's master change finds it, altered as `alter` says.
	const backWith = async (alter: (entry: Entry) => Entry) => {
		const { A, v2 } = await world();
		expect(await A.app.store.makeMaster(v2)).toEqual({ status: 'signed-in' });
		await A.app.store.activateSetIdentity(A.hash);
		const { keyringPatch } = await sdk();
		const altered = alter((await keyringEntries())[v2]!);
		const stored = server.table('user_storage');
		const snapshot = () => new Map([...stored].filter(([, r]) => r.user_hash === A.hash).map(([key, r]) => [key, JSON.stringify(r)]));
		const unaltered = snapshot();
		await (await manager()).saveSlotJson(KEYRING_SLOT, keyringPatch({ [v2]: altered as never }));
		const rows = () => [...snapshot().values()].sort();
		// the row of Alice's keyring as the alteration left it on the server
		const keyringRowKey = [...snapshot()].find(([key, row]) => unaltered.get(key) !== row)![0];
		const keyringRow = () => JSON.stringify(stored.get(keyringRowKey));
		await A.app.store.returnToMaster();
		return { A, v2, altered, rows, keyringRow };
	};

	// The same keys, spelled another way the SDK accepts: the entry is Alice's path back as it is.
	for (const [what, respell] of [
		['the contact key in base64', (keys: Record<string, string>) => ({ ...keys, contact_skey: Buffer.from(keys.contact_skey, 'hex').toString('base64') })],
		['the guardian seed in capitals', (keys: Record<string, string>) => ({ ...keys, meta_seed: keys.meta_seed.toUpperCase() })],
	] as const) {
		it(`accepts Alice's entry for the persona with ${what}, and leaves it on the server byte for byte`, async () => {
			const { A, v2, altered, keyringRow } = await backWith((entry) => ({ ...entry, keys: respell(entry.keys) }));
			expect(altered.keys).not.toEqual((await keyringEntries())[v2]?.keys ?? null);
			const before = keyringRow();
			expect(await A.app.store.makeMaster(A.hash)).toEqual({ status: 'signed-in' });
			expect((await manager()).masterUserHash).toBe(A.hash);
			expect(keyringRow()).toBe(before);
			const raw = ((await (await manager()).loadSlotJson(KEYRING_SLOT)) as { entries: Record<string, Entry> }).entries[v2];
			expect(raw).toEqual(altered);
		});
	}

	it('refuses, writing nothing, when Alice\'s entry for the persona has its keys but a lineage her keys do not derive', async () => {
		const { A, v2, altered, rows } = await backWith((entry) => ({ ...entry, persona: { index: 3, version: 2 } }));
		const before = rows();
		const asked = prompts(A);
		await expect(A.app.store.makeMaster(A.hash)).rejects.toMatchObject({ code: 'conflict' });
		expect(prompts(A)).toBe(asked);
		expect(markers(A)).toEqual([]);
		expect(rows()).toEqual(before);
		expect((await manager()).masterUserHash).toBe(v2);
		await A.app.store.activateSetIdentity(A.hash);
		const raw = ((await (await manager()).loadSlotJson(KEYRING_SLOT)) as { entries: Record<string, Entry> }).entries[v2];
		expect(raw?.persona).toEqual(altered.persona);
	});

	it('refuses, writing nothing, when Alice\'s entry for the persona holds other keys', async () => {
		const { A, v2, rows } = await backWith((entry) => ({ ...entry, keys: { ...entry.keys, crypt_skey: entry.keys.sign_skey } }));
		const before = rows();
		const asked = prompts(A);
		await expect(A.app.store.makeMaster(A.hash)).rejects.toMatchObject({ code: 'conflict' });
		expect(prompts(A)).toBe(asked);
		expect(markers(A)).toEqual([]);
		expect(rows()).toEqual(before);
		expect((await manager()).masterUserHash).toBe(v2);
	});
});

describe('Alice\'s keyring copy and a v1 and a v2 persona at the same index', () => {
	it('restores the v2 persona from her copy while the server records the v1 one\'s move at that index', async () => {
		const { A, backupA, v1, v2 } = await world();
		expect(await (await em() as unknown as { keyringCopySettled(): Promise<{ state: string }> }).keyringCopySettled()).toMatchObject({ state: 'complete' });
		// Alice's keyring row: the one a keyring write changes
		const rowsOf = () => new Map([...server.table('user_storage')].filter(([, r]) => r.user_hash === A.hash).map(([k, r]) => [k, JSON.stringify(r)]));
		const before = rowsOf();
		await (await manager()).saveSlotJson(KEYRING_SLOT, { $keyed: ['entries'], entries: {} });
		const keyringRow = [...rowsOf()].find(([k, r]) => before.get(k) !== r)![0];
		// the server loses it, and another device of Alice's writes it again holding only the v1 move's record
		const lostAt = Number(server.table('user_storage').get(keyringRow)!.owner_timestamp);
		server.table('user_storage').delete(keyringRow);
		// The phone's row must be newer than the lost one. Alice's rapid writes
		// are stamped "last + 1" and run ahead of the clock, while the phone
		// stamps its first write with the plain clock. On a real server the
		// latest row is older than this device's copy only after data loss: the
		// loop that follows is docs/backlog.md item 10, not this scenario.
		vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
		try {
			vi.setSystemTime(Math.max(Date.now(), (lostAt + 1) * 1000));
			const phone = newClient('Alice phone');
			await startApp(phone);
			await phone.app.store.importBackup(copy(backupA), { lock: 'legacy' });
			await (await manager()).saveSlotJson(KEYRING_SLOT, { $keyed: ['entries', 'persona_migration'], entries: {}, persona_migration: { 0: v1 } });
		} finally {
			vi.useRealTimers();
		}
		// the server holds the phone's row, newer than the lost one
		await vi.waitFor(() => expect(Number(server.table('user_storage').get(keyringRow)?.owner_timestamp)).toBeGreaterThan(lostAt), { timeout: 60_000, interval: 20 });
		// this device signs Alice in again: her copy restores both personas, the v2 one despite the record at index 0
		await restart(A);
		await A.app.store.login(A.hash);
		expect(await (await em() as unknown as { keyringCopySettled(): Promise<{ state: string; restored?: number }> }).keyringCopySettled()).toMatchObject({ state: 'complete' });
		const entries = await keyringEntries();
		expect(entries[v2]?.persona).toEqual({ index: 0, version: 2 });
	});

	// docs/backlog.md item 10: with the phone's row older than the lost one, the write-back is planned again forever.
	it.todo('restores the v2 persona when the other device\'s row is older than the one the server lost');
});

describe('a nested persona offered as the master', () => {
	it('marks one whose keys and lineage the walk verified, and not one only a legacy slot lists; the switch agrees with each', async () => {
		const { A, v1, v2 } = await world();
		// a v1 persona Alice's legacy slot lists and no keyring keeps
		const side = await persona(1, 'Side', 1, null);
		const { personasPatch } = await sdk();
		await (await manager()).saveSlotJson(PERSONAS_SLOT, personasPatch({ 1: { name: 'Side', created_at: 6 } }));
		expect(await A.app.store.makeMaster(v2)).toEqual({ status: 'signed-in' });

		const { nodes } = (await (await em()).listSet()) as { nodes: Array<SetNode & { promotable?: boolean }> };
		const nodeOf = (userHash: string) => nodes.find((n) => n.userHash === userHash);
		expect(nodeOf(v1)).toMatchObject({ kind: 'persona', depth: 2, owner: A.hash, promotable: true });
		expect(nodeOf(side)).toMatchObject({ kind: 'persona', depth: 2, owner: A.hash });
		expect(nodeOf(side)?.promotable).toBeUndefined();
		// only nested personas are marked: Alice, an added account, is offered as before
		expect(nodeOf(A.hash)?.promotable).toBeUndefined();

		await expect(A.app.store.makeMaster(side)).rejects.toMatchObject({ code: 'persona' });
		expect(await A.app.store.makeMaster(v1)).toEqual({ status: 'signed-in' });
		expect((await manager()).masterUserHash).toBe(v1);
	});
});

describe('a persona the master cannot be made', () => {
	it('one only the legacy slot lists, without its keys in the keyring', async () => {
		const { A } = await world();
		const { personasPatch } = await sdk();
		const m = await manager();
		const listedOnly = await persona(1, 'Listed', 1, null);
		await m.saveSlotJson(PERSONAS_SLOT, personasPatch({ 1: { name: 'Listed', created_at: 6 } }));
		await expect(A.app.store.makeMaster(listedOnly)).rejects.toMatchObject({ code: 'persona' });
		expect(markers(A)).toEqual([]);
	});

	it('one whose keyring entry claims an index that does not derive it', async () => {
		const { A } = await world();
		const forged = await persona(1, 'Forged', 2, { at: 3 });
		expect((await keyringEntries())[forged]?.persona).toEqual({ index: 3, version: 2 });
		const asked = prompts(A);
		await expect(A.app.store.makeMaster(forged)).rejects.toMatchObject({ code: 'damaged' });
		expect(prompts(A)).toBe(asked);
		expect(markers(A)).toEqual([]);
	});
});

describe('a persona\'s change of master stopped part way leaves Alice\'s vault usable', () => {
	it('cancelled at the passkey prompt', async () => {
		const { A, v2 } = await world();
		const before = { registry: registry(A), rows: vaultRows(A) };
		A.passkey!.refuseNext();
		await expect(A.app.store.makeMaster(v2)).rejects.toThrow(/cancelled/);
		expect(registry(A)).toEqual(before.registry);
		expect(vaultRows(A)).toEqual(before.rows);
		expect(markers(A)).toEqual([]);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		await restart(A);
		await A.app.store.login(A.hash);
		expect((await manager()).masterUserHash).toBe(A.hash);
	});

	it('failed before Alice is on the server in the persona\'s keyring: no prompt, nothing changed', async () => {
		const { A, v2 } = await world();
		const before = { registry: registry(A), rows: vaultRows(A) };
		const asked = prompts(A);
		server.reject = (relation, row) => (relation === 'user_storage' && row.user_hash === v2
			? { status: 'error', error: 'validation_failed', details: { value_b64: ['is invalid'] }, permanent422: true } as never
			: null);
		await expect(A.app.store.makeMaster(v2)).rejects.toThrow();
		expect(prompts(A)).toBe(asked);
		expect(registry(A)).toEqual(before.registry);
		expect(vaultRows(A)).toEqual(before.rows);
		expect(markers(A)).toEqual([]);
		server.reject = undefined as never;
		await restart(A);
		await A.app.store.login(A.hash);
		expect((await manager()).masterUserHash).toBe(A.hash);
	});

	it('after the path back, before the record: the next start finds Alice as she was', async () => {
		const { A, v2 } = await world();
		const before = { registry: registry(A), rows: vaultRows(A) };
		let reached = false;
		A.vault.hold = (op, key) => {
			if (op === 'set' && key.startsWith(MASTER_SWITCH_PREFIX)) { reached = true; return never(); }
		};
		void A.app.store.makeMaster(v2);
		await vi.waitFor(() => expect(reached).toBe(true), { timeout: 60_000, interval: 20 });
		await restart(A);
		expect(registry(A)).toEqual(before.registry);
		expect(vaultRows(A)).toEqual(before.rows);
		await A.app.store.login(A.hash);
		expect((await manager()).masterUserHash).toBe(A.hash);
		await A.app.store.activateSetIdentity(v2);
		expect((await keyringEntries())[A.hash]?.card).toMatchObject({ user_hash: A.hash });
	});

	it('with the new vault made, before the registry names it: the next start clears it and Alice signs in', async () => {
		const { A, v2 } = await world();
		const before = { registry: registry(A), rows: vaultRows(A) };
		let reached = false;
		A.vault.hold = (op, key) => {
			if (op === 'set' && key === 'pq-vaults-registry') { reached = true; return never(); }
		};
		void A.app.store.makeMaster(v2);
		await vi.waitFor(() => expect(reached).toBe(true), { timeout: 60_000, interval: 20 });
		expect(vaultRows(A)).toHaveLength(2);
		await restart(A);
		expect(markers(A)).toEqual([]);
		expect(vaultRows(A)).toEqual(before.rows);
		expect(registry(A)).toEqual(before.registry);
		await A.app.store.login(A.hash);
		expect((await manager()).masterUserHash).toBe(A.hash);
	});

	it('after the registry names the persona, before Alice\'s vault is cleared: the next start clears it and the persona signs in', async () => {
		const { A, v2 } = await world();
		const oldVaultId = registry(A)[0].vaultId;
		let reached = false;
		A.vault.hold = (op, key) => {
			if (op === 'remove' && key === `local-vault-${oldVaultId}`) { reached = true; return never(); }
		};
		void A.app.store.makeMaster(v2);
		await vi.waitFor(() => expect(reached).toBe(true), { timeout: 60_000, interval: 20 });
		expect(registry(A).map((c) => c.user_hash)).toEqual([v2]);
		await restart(A);
		expect(markers(A)).toEqual([]);
		expect(lockOf(A, oldVaultId)).toBeUndefined();
		await A.app.store.login(v2);
		expect((await manager()).masterUserHash).toBe(v2);
	});
});
