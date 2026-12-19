// @vitest-environment jsdom
// The master's keyring copy across a change of master (task-subaccounts-client.md
// § Switching the master, § Added accounts): the copies the old master's vault
// retains are carried into the new master's vault before the registry names
// it, each kept to its own owner — the new master's own one as its copy, the
// others aside — so Alice's copy can heal her keyring when she is the master
// again, and never reaches the persona's keyring while the persona is. On the
// fake server with PRF-locked vaults; each boundary is cut once, as a closed
// tab cuts it, and the next start of the app is checked.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import { prfAuthenticator } from './helpers/prfAuthenticator';
import type { BackupContents } from '@/lib/backupContents';
import { MASTER_SWITCH_PREFIX } from '@/lib/identitySet/masterSwitch';

const { server, net, register, startApp, stopAll, newClient } = harness;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

// What the switch opened and asked: every seed read from the passkey, every vault handle made.
const H = vi.hoisted(() => ({
	seeds: [] as Uint8Array[],
	handles: [] as Array<{ id: string; locked: boolean }>,
	// Runs before every write through a vault handle the switch makes: throw to fail it, or never resolve to cut there.
	onSet: null as null | ((vaultId: string, key: string) => void | Promise<void>),
}));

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
	const kept = <T extends { vault: { id: string; locked: boolean; set(k: string, v: unknown): Promise<unknown> } }>(made: T) => {
		H.handles.push(made.vault);
		// The handle is frozen: a stand-in that runs H.onSet before each write and passes everything else on.
		const vault = made.vault;
		const set = async (k: string, v: unknown) => {
			await H.onSet?.(vault.id, k);
			return vault.set(k, v);
		};
		const standIn = new Proxy({}, {
			get: (_, p) => {
				if (p === 'set') return set;
				const value = Reflect.get(vault, p);
				return typeof value === 'function' ? value.bind(vault) : value;
			},
			has: (_, p) => p in vault,
		});
		return { ...made, vault: standIn as T['vault'] };
	};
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
const backupOf = async (client: Client) => copy(await client.app.store.exportBackup()) as BackupContents;
const registry = (client: Client) => (client.vault.raw.get('pq-vaults-registry') ?? []) as Array<{ user_hash: string; vaultId: string; vaultLock?: string }>;
const markers = (client: Client) => [...client.vault.raw.keys()].filter((k) => k.startsWith(MASTER_SWITCH_PREFIX));
const vaultRows = (client: Client) => [...client.vault.raw.keys()].filter((k) => k.startsWith('local-vault-')).sort();
const never = () => new Promise<void>(() => {});

beforeEach(() => {
	server.reset();
	net.mode = 'online';
	H.seeds.length = 0;
	H.handles.length = 0;
	H.onSet = null;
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


// Loaded once the harness has set the browser globals up.
const sdk = async () => ({
	...(await import('@buckitup/pq-client/personas')),
	...(await import('@buckitup/pq-client/derivedIdentity')),
	...(await import('@buckitup/pq-client/keyring')),
	...(await import('@buckitup/pq-client/signature')),
});
const KEYRING_SLOT = 'keyring';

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


const restart = async (client: Client) => {
	client.vault.hold = undefined;
	await startApp(client);
};



const RETAINED = 'keyring_copies_retained';
type Retained = Record<string, { entries?: Record<string, unknown>; detached?: Record<string, unknown> }>;
const live = (entries: Record<string, unknown> | undefined) => Object.entries(entries ?? {}).filter(([, e]) => e).map(([h]) => h).sort();
const keyringStore = async () => (await import('@/store/keyring.store')).useKeyringStore();
const settled = async () => (await em() as unknown as { keyringCopySettled(): Promise<{ state: string; restored?: number }> }).keyringCopySettled();
/** The vault the registry gives `userHash` on `client`, or the one with id `vaultId`. */
const vaultOf = (client: Client, { userHash, vaultId }: { userHash?: string; vaultId?: string }) => {
	const id = vaultId ?? registry(client).find((c) => c.user_hash === userHash)!.vaultId;
	return client.vault.vaults.get(id)!;
};
const jsonIn = async (vault: { get(k: string): Promise<unknown> }, key: string) => {
	const text = await vault.get(key);
	return typeof text === 'string' ? JSON.parse(text) : null;
};

/**
 * Bob, Carol and Dave on their own devices; Alice, PRF-locked, with Bob and
 * Dave added and a v2 persona kept in her keyring. `keyringRow`: her keyring's
 * row on the server.
 */
const accounts = async () => {
	const regular = async (name: string) => {
		const c = newClient(name);
		await register(c);
		return { client: c, backup: await backupOf(c) };
	};
	const B = await regular('Bob');
	const C = await regular('Carol');
	const D = await regular('Dave');
	const A = newClient('Alice');
	A.passkey = prfAuthenticator('at-create');
	await register(A, { lock: 'prf' });
	const backupA = await backupOf(A);
	const rows = () => [...server.table('user_storage')].filter(([, r]) => r.user_hash === A.hash).map(([k]) => k);
	const before = new Set(rows());
	await (await keyringStore()).addFromBackup(copy(B.backup));
	const made = rows().filter((k) => !before.has(k));
	expect(made).toHaveLength(1);
	await (await keyringStore()).addFromBackup(copy(D.backup));
	const v2 = await persona(0, 'Work', 2, {});
	expect(live(await keyringEntries())).toEqual([B.client.hash, D.client.hash, v2].sort());
	expect(await settled()).toMatchObject({ state: expect.any(String) });
	return { A, backupA, B: B.client.hash, C: C.client.hash, D: D.client.hash, backupC: C.backup, v2, keyringRow: made[0] };
};

describe('a change of master carries the retained keyring copies into the new vault', () => {
	it('Alice → persona → Alice with her server keyring lost meanwhile: her copy heals it, server entries and tombstones win, and the persona\'s keyring never holds her entries', async () => {
		const { A, backupA, B, C, D, backupC, v2, keyringRow } = await accounts();
		const aliceCopy = await jsonIn(vaultOf(A, { userHash: A.hash }), 'keyring_copy');
		expect(aliceCopy?.owner).toBe(A.hash);

		expect(await A.app.store.makeMaster(v2)).toEqual({ status: 'signed-in' });
		expect(await settled()).toMatchObject({ state: 'complete' });
		// the persona's vault: its own copy as its copy, Alice's kept aside under her
		const personaVault = vaultOf(A, { userHash: v2 });
		expect((await jsonIn(personaVault, 'keyring_copy'))?.owner).toBe(v2);
		expect(Object.keys((await jsonIn(personaVault, RETAINED)) as Retained)).toEqual([A.hash]);
		expect(((await jsonIn(personaVault, RETAINED)) as Retained)[A.hash]).toEqual(aliceCopy.record);

		// Alice's keyring is lost on the server; another device of hers, restored from her file,
		// detaches Dave and adds Carol into the keyring that is left
		server.table('user_storage').delete(keyringRow);
		const phone = newClient('Alice phone');
		await startApp(phone);
		await phone.app.store.importBackup(copy(backupA), { lock: 'legacy' });
		const detachedAt = Math.floor(Date.now() / 1000);
		await (await manager()).saveSlotJson(KEYRING_SLOT, { $keyed: ['entries', 'detached'], entries: { [D]: null }, detached: { [D]: { detached_at: detachedAt } } });
		await (await keyringStore()).addFromBackup(copy(backupC));

		// the persona signs in again on this device: its keyring holds Alice, and nothing of her copy
		await restart(A);
		await A.app.store.login(v2);
		expect(await settled()).toMatchObject({ state: 'complete' });
		expect(live(await keyringEntries())).toEqual([A.hash]);

		// Alice is the master again: her copy heals what the server lacks, and what it holds stays
		expect(await A.app.store.makeMaster(A.hash)).toEqual({ status: 'signed-in' });
		expect(await settled()).toMatchObject({ state: 'complete' });
		const entries = await keyringEntries();
		expect(live(entries)).toEqual([B, C, v2].sort());
		// the persona, her path back, is written from her retained copy with its lineage, not as a standalone entry
		expect(entries[v2]?.persona).toEqual(aliceCopy.record.entries[v2].persona);
		expect(entries[v2]?.persona).toMatchObject({ index: 0, version: 2 });
		const record = (await (await manager()).loadSlotJson(KEYRING_SLOT, { strict: true })) as { detached?: Record<string, unknown> };
		expect(record.detached?.[D]).toEqual({ detached_at: detachedAt });
		// Alice's vault: her copy, the persona's kept aside under the persona, one each
		const aliceVault = vaultOf(A, { userHash: A.hash });
		expect((await jsonIn(aliceVault, 'keyring_copy'))?.owner).toBe(A.hash);
		expect(Object.keys((await jsonIn(aliceVault, RETAINED)) as Retained)).toEqual([v2]);
	});

	it('a carried copy that cannot be written stops the change and leaves Alice\'s vault as it was', async () => {
		const { A, B, D, v2 } = await accounts();
		const before = { registry: registry(A), rows: vaultRows(A) };
		const oldVaultId = registry(A)[0].vaultId;
		const aliceCopy = await jsonIn(vaultOf(A, { vaultId: oldVaultId }), 'keyring_copy');
		let tried = false;
		H.onSet = (vaultId, key) => {
			if (vaultId !== oldVaultId && key === RETAINED) { tried = true; throw new Error('The disk is full.'); }
		};
		await expect(A.app.store.makeMaster(v2)).rejects.toThrow(/disk is full/);
		expect(tried).toBe(true);
		H.onSet = null;
		expect(registry(A)).toEqual(before.registry);
		expect(vaultRows(A)).toEqual(before.rows);
		expect(markers(A)).toEqual([]);
		expect((await manager()).masterUserHash).toBe(A.hash);
		await restart(A);
		await A.app.store.login(A.hash);
		expect((await manager()).masterUserHash).toBe(A.hash);
		expect(await jsonIn(vaultOf(A, { userHash: A.hash }), 'keyring_copy')).toEqual(aliceCopy);
		expect(live(await keyringEntries())).toEqual([B, D, v2].sort());
	});
});

describe('the path back to Alice when her keyring has lost the persona', () => {
	/**
	 * Alice → persona, then Alice's keyring lost on the server; `prepare` runs with the
	 * persona the master and its vault at hand, then Alice is made the master again.
	 * `outcome`: the change's result, or what it was refused with.
	 */
	const back = async (
		prepare: (s: { A: Client; v2: string; personaVault: ReturnType<typeof vaultOf>; keyringRow: string; forgetOnDevice: () => Promise<void> }) => Promise<void> = async () => {},
		asAlice: (w: Awaited<ReturnType<typeof accounts>>) => Promise<void> = async () => {},
		{ forgetBeforeSwitch = false } = {},
	) => {
		const world = await accounts();
		const { A, v2, keyringRow } = world;
		await asAlice(world);
		const uuid = server.table('user_storage').get(keyringRow)!.uuid as string;
		const forgetOnDevice = async () => {
			// Delete the local row while Alice's session can still address it.
			expect(A.app.store.currentUserHash).toBe(A.hash);
			const { kvDelete, kvGet } = await import('@/lib/data/localStore');
			const localKey = `us|${A.hash}|${uuid}`;
			await kvDelete(localKey);
			expect(await kvGet(localKey)).toBeUndefined();
			const { IndexedDbStore } = await import('@/lib/data/indexedDbStore');
			await new IndexedDbStore('buckitup-accepted-snapshot').delete(`user_storage:${A.hash}|${uuid}`);
		};
		if (forgetBeforeSwitch) await forgetOnDevice();
		expect(await A.app.store.makeMaster(v2)).toEqual({ status: 'signed-in' });
		server.table('user_storage').delete(keyringRow);
		await prepare({ A, v2, personaVault: vaultOf(A, { userHash: v2 }), keyringRow, forgetOnDevice });
		const outcome = await A.app.store.makeMaster(A.hash).catch((e: unknown) => e);
		return { ...world, outcome };
	};
	const record = async () => (await (await manager()).loadSlotJson(KEYRING_SLOT, { strict: true })) as { entries?: Record<string, Entry | null>; detached?: Record<string, unknown> };
	/** Refused with `code`: the persona still the master, no record of a change, Alice's rows on the server as `rows` left them. */
	const refused = async ({ A, v2, outcome }: Awaited<ReturnType<typeof back>>, code: string, rows: string) => {
		expect(outcome).toMatchObject({ code });
		expect((await manager()).masterUserHash).toBe(v2);
		expect(registry(A).map((c) => c.user_hash)).toEqual([v2]);
		expect(markers(A)).toEqual([]);
		expect(aliceRows(A)).toBe(rows);
	};
	const aliceRows = (A: Client) => JSON.stringify([...server.table('user_storage')].filter(([, r]) => r.user_hash === A.hash));
	/** The persona's own signing key, as Alice's retained copy holds it before `prepare` changes anything. */
	const personaSignKey = async (personaVault: ReturnType<typeof vaultOf>, persona: string) => {
		const retained = (await jsonIn(personaVault, RETAINED)) as Record<string, { entries: Record<string, Entry> }>;
		return Object.values(retained)[0].entries[persona].keys.sign_skey;
	};
	/** Written standalone on the server, from the persona's own keys: no lineage, and the switch made. */
	const standalone = async (world: Awaited<ReturnType<typeof back>>, signKey: string) => {
		expect(world.outcome).toEqual({ status: 'signed-in' });
		expect((await manager()).masterUserHash).toBe(world.A.hash);
		expect(server.table('user_storage').has(world.keyringRow)).toBe(true);
		const entry = (await record()).entries?.[world.v2];
		expect(entry).toMatchObject({ card: { user_hash: world.v2 } });
		expect(entry?.persona).toBeUndefined();
		expect(entry?.keys.sign_skey).toBe(signKey);
		expect(entry?.keys.crypt_skey).not.toBe(entry?.keys.sign_skey);
	};

	it('writes the persona from Alice\'s retained copy with its lineage, confirmed on the server', async () => {
		const world = await back();
		expect(world.outcome).toEqual({ status: 'signed-in' });
		const written = await record();
		expect(written.entries?.[world.v2]?.persona).toMatchObject({ index: 0, version: 2 });
		expect(server.table('user_storage').has(world.keyringRow)).toBe(true);
		// a keyring write builds on this device's own copy of the slot, as every write does: with the
		// server's row lost, that copy's entries come back with it. Bob and Dave were never detached here.
		expect(live(written.entries as Record<string, unknown>)).toEqual([world.B, world.D, world.v2].sort());
		expect(written.detached ?? {}).toEqual({});
	});

	it('keeps an account detached on this device detached when the lost row is written again from this device\'s copy', async () => {
		let detachedAt = 0;
		// Alice detaches Dave on this device before the persona becomes the master: her copy of the slot holds the detach
		const world = await back(undefined, async ({ D }) => {
			await (await em() as unknown as { detachKeyringAccount(h: string): Promise<unknown> }).detachKeyringAccount(D);
			detachedAt = ((await record()).detached?.[D] as { detached_at: number }).detached_at;
		});
		expect(world.outcome).toEqual({ status: 'signed-in' });
		expect(await settled()).toMatchObject({ state: 'complete' });
		const written = await record();
		expect(written.entries?.[world.D] ?? null).toBeNull();
		expect(written.detached?.[world.D]).toEqual({ detached_at: detachedAt });
		expect(live(written.entries as Record<string, unknown>)).toEqual([world.B, world.v2].sort());
	});

	it('never writes a retained lineage that does not derive under Alice\'s keys: it writes the persona standalone instead', async () => {
		let signKey = '';
		const world = await back(async ({ personaVault, v2: persona }) => {
			signKey = await personaSignKey(personaVault, persona);
			const retained = (await jsonIn(personaVault, RETAINED)) as Record<string, { entries: Record<string, Entry> }>;
			const [owner] = Object.keys(retained);
			retained[owner].entries[persona] = { ...retained[owner].entries[persona], persona: { index: 3, version: 2 } };
			await personaVault.set(RETAINED, JSON.stringify(retained));
		}, undefined, { forgetBeforeSwitch: true });
		await standalone(world, signKey);
	});

	it('never writes a retained entry whose keys are not the persona\'s: it writes the persona standalone, with its own keys', async () => {
		let signKey = '';
		const world = await back(async ({ personaVault, v2: persona }) => {
			signKey = await personaSignKey(personaVault, persona);
			const retained = (await jsonIn(personaVault, RETAINED)) as Record<string, { entries: Record<string, Entry> }>;
			const [owner] = Object.keys(retained);
			const entry = retained[owner].entries[persona];
			retained[owner].entries[persona] = { ...entry, keys: { ...entry.keys, crypt_skey: entry.keys.sign_skey } };
			await personaVault.set(RETAINED, JSON.stringify(retained));
		}, undefined, { forgetBeforeSwitch: true });
		await standalone(world, signKey);
	});

	it('without a retained copy, writes the persona standalone and confirms it on the server before the switch', async () => {
		let signKey = '';
		const world = await back(async ({ personaVault, v2: persona }) => {
			signKey = await personaSignKey(personaVault, persona);
			await personaVault.set(RETAINED, 'null');
		}, undefined, { forgetBeforeSwitch: true });
		await standalone(world, signKey);
	});

	// The guarded write lands on this device's copy of Alice's slot, which still holds the
	// persona's entry: the insert-only guard keeps that entry, and the server, given the row
	// again from that copy, confirms it with its lineage verified under Alice's keys.
	it('without a retained copy, keeps the entry this device\'s copy still holds, its lineage verified on the server', async () => {
		let signKey = '';
		const world = await back(async ({ personaVault, v2: persona }) => {
			signKey = await personaSignKey(personaVault, persona);
			await personaVault.set(RETAINED, 'null');
		});
		expect(world.outcome).toEqual({ status: 'signed-in' });
		expect(server.table('user_storage').has(world.keyringRow)).toBe(true);
		const entry = (await record()).entries?.[world.v2];
		expect(entry?.persona).toEqual({ index: 0, version: 2 });
		expect(entry?.keys.sign_skey).toBe(signKey);
	});

	it('refuses when Alice\'s keyring on the server cannot be verified, writing nothing', async () => {
		let rows = '';
		const world = await back(async ({ A, personaVault, keyringRow }) => {
			await personaVault.set(RETAINED, 'null');
			// Alice's keyring written again, then its row broken on the server
			await A.app.store.activateSetIdentity(A.hash);
			await (await manager()).saveSlotJson(KEYRING_SLOT, { $keyed: ['entries'], entries: {} });
			await A.app.store.returnToMaster();
			const row = server.table('user_storage').get(keyringRow)!;
			const sign = row.sign_b64 as string;
			server.table('user_storage').set(keyringRow, { ...row, sign_b64: (sign[0] === 'A' ? 'B' : 'A') + sign.slice(1) });
			rows = aliceRows(A);
		});
		await refused(world, 'offline', rows);
	});

	it('refuses a detach this device holds of the persona though the server lost the row with it, writing nothing', async () => {
		let rows = '';
		const world = await back(async ({ A, v2: persona, personaVault, keyringRow }) => {
			await personaVault.set(RETAINED, 'null');
			await A.app.store.activateSetIdentity(A.hash);
			await (await manager()).saveSlotJson(KEYRING_SLOT, { $keyed: ['entries', 'detached'], entries: { [persona]: null }, detached: { [persona]: { detached_at: Math.floor(Date.now() / 1000) } } });
			await A.app.store.returnToMaster();
			// lost on the server again, detach and all: only this device's copy knows of it
			server.table('user_storage').delete(keyringRow);
			rows = aliceRows(A);
		});
		await refused(world, 'detached', rows);
	});

	it('does not refuse for a detach of the persona the server refused for good: the way back is written, and the refusal kept', async () => {
		type Outbox = { pendingEntries(u: string): Promise<unknown[]>; quarantinedEntries(u: string): Promise<Array<{ lastError: string | null }>> };
		const world = await back(async ({ A, v2: persona, personaVault, forgetOnDevice }) => {
			await personaVault.set(RETAINED, 'null');
			await A.app.store.activateSetIdentity(A.hash);
			// Alice's keyring written again on the server, without the persona and without a detach of it
			await forgetOnDevice();
			await (await manager()).saveSlotJson(KEYRING_SLOT, { $keyed: ['entries'], entries: {} });
			// a detach of the persona, which the server refuses for good
			server.reject = (relation, row) => (relation === 'user_storage' && row.user_hash === A.hash
				? { status: 'error', error: 'validation_failed', details: { value_b64: ['is invalid'] }, permanent422: true } as never
				: null);
			await (await manager()).saveSlotJson(KEYRING_SLOT, { $keyed: ['entries', 'detached'], entries: { [persona]: null }, detached: { [persona]: { detached_at: Math.floor(Date.now() / 1000) } } })
				.catch(() => undefined);
			const outbox = A.app.outbox as unknown as Outbox;
			await vi.waitFor(async () => expect(await outbox.quarantinedEntries(A.hash)).toHaveLength(1), { timeout: 30_000, interval: 100 });
			server.reject = null;
			await A.app.store.returnToMaster();
			// what this device holds of Alice's keyring is the refused detach; the server has neither it nor the persona
			const onServer = await record();
			expect(onServer.entries?.[persona] ?? null).toBeNull();
		});
		const { A, v2: persona, backupA } = world;
		expect(world.outcome).toEqual({ status: 'signed-in' });
		expect((await manager()).masterUserHash).toBe(A.hash);
		// the refused write stays where it failed, with the server's verdict
		const quarantined = await (A.app.outbox as unknown as Outbox).quarantinedEntries(A.hash);
		expect(quarantined).toHaveLength(1);
		expect(quarantined[0].lastError).toEqual(expect.stringContaining('ingest rejected'));

		// Alice's keyring as another device of hers reads and verifies it from the server
		const phone = newClient('Alice phone');
		await startApp(phone);
		await phone.app.store.importBackup(copy(backupA), { lock: 'legacy' });
		const read = await record();
		expect(read.entries?.[persona]).toMatchObject({ card: { user_hash: persona } });
		expect(read.detached?.[persona] ?? null).toBeNull();
	});

	describe('a change on the server between the read and the standalone write', () => {
		/** Runs `land` as Alice right before the fallback's guarded write of the persona goes out. */
		const racing = (land: (persona: string, m: Manager) => Promise<void>) => back(async ({ personaVault, v2: persona }) => {
			await personaVault.set(RETAINED, 'null');
			const m = await manager();
			const original = m.saveSlotJson.bind(m);
			let landed = false;
			vi.spyOn(m, 'saveSlotJson').mockImplementation(async (name: string, patch: unknown) => {
				const guarded = !!(patch as Record<string, { entries?: Record<string, unknown> }>)?.$insertOnly?.entries?.[persona];
				if (name === KEYRING_SLOT && guarded && !landed) {
					landed = true;
					await land(persona, m);
				}
				return original(name, patch);
			});
		});
		afterEach(() => vi.restoreAllMocks());

		it('a detach that lands first: the write is dropped, the switch refused, and the detach stays', async () => {
			const at = Math.floor(Date.now() / 1000);
			const world = await racing(async (persona, m) => {
				await m.saveSlotJson(KEYRING_SLOT, { $keyed: ['entries', 'detached'], entries: { [persona]: null }, detached: { [persona]: { detached_at: at } } });
			});
			expect(world.outcome).toMatchObject({ code: 'detached' });
			expect((await manager()).masterUserHash).toBe(world.v2);
			expect(markers(world.A)).toEqual([]);
			await world.A.app.store.activateSetIdentity(world.A.hash);
			const after = await record();
			expect(after.entries?.[world.v2] ?? null).toBeNull();
			expect(after.detached?.[world.v2]).toEqual({ detached_at: at });
		});

		it('an entry with other keys that lands first: the write is dropped, the switch refused as a conflict, and that entry stays', async () => {
			let other: Entry | null = null;
			const world = await racing(async (persona, m) => {
				// another account's entry of Alice's keyring, put under the persona's user_hash
				const entries = (await record()).entries ?? {};
				const someone = Object.values(entries).find((e) => e && e.card.user_hash !== persona)!;
				other = { ...someone, card: { ...someone.card, user_hash: persona } } as Entry;
				await m.saveSlotJson(KEYRING_SLOT, { $keyed: ['entries'], entries: { [persona]: other } });
			});
			expect(world.outcome).toMatchObject({ code: 'conflict' });
			expect((await manager()).masterUserHash).toBe(world.v2);
			await world.A.app.store.activateSetIdentity(world.A.hash);
			expect((await record()).entries?.[world.v2]).toEqual(other);
		});
	});

	it('still refuses a normal addition of a persona as a plain account', async () => {
		const { A, v2 } = await accounts();
		expect(A.app.store.activeIsMaster).toBe(true);
		const contents = await (await em() as unknown as { exportKeyringAccount(h: string): Promise<unknown> }).exportKeyringAccount(v2);
		const { useKeyringStore } = await import('@/store/keyring.store');
		await expect(useKeyringStore().addFromBackup(copy(contents) as never)).rejects.toMatchObject({ code: 'duplicate' });
	});

	it('refuses over a detach of the persona in Alice\'s keyring, writing nothing: the detach stays', async () => {
		const detachedAt = Math.floor(Date.now() / 1000);
		let rowsBefore = '';
		const { A, v2, outcome } = await back(async ({ A, v2: persona }) => {
			// Alice's keyring, written again as Alice with the persona detached
			await A.app.store.activateSetIdentity(A.hash);
			await (await manager()).saveSlotJson(KEYRING_SLOT, { $keyed: ['entries', 'detached'], entries: { [persona]: null }, detached: { [persona]: { detached_at: detachedAt } } });
			await A.app.store.returnToMaster();
			rowsBefore = JSON.stringify([...server.table('user_storage')].filter(([, r]) => r.user_hash === A.hash));
		});
		expect(outcome).toMatchObject({ code: 'detached' });
		expect((await manager()).masterUserHash).toBe(v2);
		expect(registry(A).map((c) => c.user_hash)).toEqual([v2]);
		expect(markers(A)).toEqual([]);
		expect(JSON.stringify([...server.table('user_storage')].filter(([, r]) => r.user_hash === A.hash))).toBe(rowsBefore);
		await A.app.store.activateSetIdentity(A.hash);
		const after = await record();
		expect(after.entries?.[v2] ?? null).toBeNull();
		expect(after.detached?.[v2]).toEqual({ detached_at: detachedAt });
	});
});

describe('a change of master cut while the copies are carried', () => {
	it('before the carried copies are written: the next start clears the new vault, and Alice\'s copy is as it was', async () => {
		const { A, v2 } = await accounts();
		const before = { registry: registry(A), rows: vaultRows(A) };
		const oldVaultId = registry(A)[0].vaultId;
		const aliceCopy = await jsonIn(vaultOf(A, { vaultId: oldVaultId }), 'keyring_copy');
		let reached = false;
		H.onSet = (vaultId, key) => {
			if (vaultId !== oldVaultId && key === RETAINED) { reached = true; return never(); }
		};
		void A.app.store.makeMaster(v2);
		await vi.waitFor(() => expect(reached).toBe(true), { timeout: 30_000, interval: 20 });
		H.onSet = null;
		await restart(A);
		expect(markers(A)).toEqual([]);
		expect(registry(A)).toEqual(before.registry);
		expect(vaultRows(A)).toEqual(before.rows);
		await A.app.store.login(A.hash);
		expect((await manager()).masterUserHash).toBe(A.hash);
		expect(await jsonIn(vaultOf(A, { userHash: A.hash }), 'keyring_copy')).toEqual(aliceCopy);
	});

	it('after they are written, before the registry names the persona: the next start clears the new vault, and Alice signs in with her copy', async () => {
		const { A, v2 } = await accounts();
		const before = { registry: registry(A), rows: vaultRows(A) };
		const oldVaultId = registry(A)[0].vaultId;
		const aliceCopy = await jsonIn(vaultOf(A, { vaultId: oldVaultId }), 'keyring_copy');
		let reached = false;
		A.vault.hold = (op, key) => {
			if (op === 'set' && key === 'pq-vaults-registry') { reached = true; return never(); }
		};
		void A.app.store.makeMaster(v2);
		await vi.waitFor(() => expect(reached).toBe(true), { timeout: 60_000, interval: 20 });
		const newVaultId = [...A.vault.vaults.keys()].find((id) => id !== oldVaultId && !registry(A).some((c) => c.vaultId === id))!;
		expect(((await jsonIn(vaultOf(A, { vaultId: newVaultId }), RETAINED)) as Retained)[A.hash]).toEqual(aliceCopy.record);
		await restart(A);
		expect(markers(A)).toEqual([]);
		expect(registry(A)).toEqual(before.registry);
		expect(vaultRows(A)).toEqual(before.rows);
		await A.app.store.login(A.hash);
		expect(await jsonIn(vaultOf(A, { userHash: A.hash }), 'keyring_copy')).toEqual(aliceCopy);
	});

	it('after the registry names the persona, before Alice\'s vault is cleared: the persona signs in with Alice\'s copy kept aside, not as its own', async () => {
		const { A, v2 } = await accounts();
		const oldVaultId = registry(A)[0].vaultId;
		const aliceCopy = await jsonIn(vaultOf(A, { vaultId: oldVaultId }), 'keyring_copy');
		let reached = false;
		A.vault.hold = (op, key) => {
			if (op === 'remove' && key === `local-vault-${oldVaultId}`) { reached = true; return never(); }
		};
		void A.app.store.makeMaster(v2);
		await vi.waitFor(() => expect(reached).toBe(true), { timeout: 60_000, interval: 20 });
		await restart(A);
		expect(markers(A)).toEqual([]);
		await A.app.store.login(v2);
		expect((await manager()).masterUserHash).toBe(v2);
		const personaVault = vaultOf(A, { userHash: v2 });
		expect(((await jsonIn(personaVault, RETAINED)) as Retained)[A.hash]).toEqual(aliceCopy.record);
		expect(await settled()).toMatchObject({ state: 'complete' });
		expect((await jsonIn(personaVault, 'keyring_copy'))?.owner).toBe(v2);
		expect(live(await keyringEntries())).toEqual([A.hash]);
	});
});

describe('a change of master carries a pending backup snapshot and the card proofs, each kept to its owner', () => {
	const SNAPSHOT = 'keyring_snapshot';
	const CARDS = 'keyring_cards';
	const SNAPSHOTS_RETAINED = 'keyring_snapshots_retained';
	const CARDS_RETAINED = 'keyring_cards_retained';
	type Snapshot = { owner: string; entries: Record<string, unknown>; taken_at: number };
	type Proofs = { owner: string; cards?: Record<string, { origin: string }>; refused?: Record<string, { origin: string; reason: string; confirmed_before?: boolean }> };
	const snapshotSettled = async () => (await em() as unknown as { keyringSnapshotSettled(): Promise<{ state: string; restored?: string[] }> }).keyringSnapshotSettled();
	/**
	 * Alice's vault holding a backup file's snapshot whose merge has not run to
	 * the end: Carol in it, as a backup file's keyring holds an added account.
	 */
	const pendingSnapshot = async (A: Client, backupC: BackupContents, C: string) => {
		const { cardOf, keysOf, serverOrigin } = await import('@/lib/keyring/keyring');
		const carol = { label: 'Carol', server: serverOrigin(''), card: cardOf(backupC.identity as never), keys: keysOf(backupC.keys as never), added_at: 1_700_000_100 };
		const snapshot: Snapshot = { owner: A.hash, entries: { [C]: carol }, taken_at: Math.floor(Date.now() / 1000) };
		await vaultOf(A, { userHash: A.hash }).set(SNAPSHOT, JSON.stringify(snapshot));
		return snapshot;
	};
	/** Writes the server took to Alice's keyring row since post `from`. */
	const keyringWrites = (keyringRow: string, from: number) => server.posts.slice(from)
		.filter(({ relation, row, result }) => relation === 'user_storage' && `${row.user_hash}|${row.uuid}` === keyringRow && result?.status === 'ok').length;
	/** Card reads of `hashes` that get no answer, as on a dropped connection; returns the undo. */
	const cardReadsUnanswered = (hashes: string[]) => {
		const previous = server.route!;
		server.route = (url, init) => {
			const where = /\/shapes\?table=user_cards&where=([^&]+)/.exec(url)?.[1];
			const hash = where ? /user_hash='([^']+)'/.exec(decodeURIComponent(where))?.[1] : undefined;
			if (hash && hashes.includes(hash)) throw new TypeError('Failed to fetch');
			return previous(url, init);
		};
		return () => { server.route = previous; };
	};

	it('a pending snapshot: kept aside under Alice while the persona is master, never merged by it; merged with one write when Alice is master again', async () => {
		const { A, backupC, C, v2, keyringRow } = await accounts();
		const snapshot = await pendingSnapshot(A, backupC, C);

		expect(await A.app.store.makeMaster(v2)).toEqual({ status: 'signed-in' });
		expect(await snapshotSettled()).toMatchObject({ state: 'none' });
		const personaVault = vaultOf(A, { userHash: v2 });
		expect(await jsonIn(personaVault, SNAPSHOT)).toBeNull();
		expect(await jsonIn(personaVault, SNAPSHOTS_RETAINED)).toEqual({ [A.hash]: snapshot });
		expect(live(await keyringEntries())).toEqual([A.hash]);

		const from = server.posts.length;
		expect(await A.app.store.makeMaster(A.hash)).toEqual({ status: 'signed-in' });
		expect(await snapshotSettled()).toMatchObject({ state: 'merged', restored: [C] });
		expect(live(await keyringEntries())).toContain(C);
		expect(keyringWrites(keyringRow, from)).toBe(1);
		const aliceVault = vaultOf(A, { userHash: A.hash });
		expect(await jsonIn(aliceVault, SNAPSHOT)).toBeNull();
		expect(await jsonIn(aliceVault, SNAPSHOTS_RETAINED)).toBeNull();
		// a later sign-in has nothing left to merge, and writes nothing
		await restart(A);
		await A.app.store.login(A.hash);
		expect(await snapshotSettled()).toMatchObject({ state: 'none' });
		expect(keyringWrites(keyringRow, from)).toBe(1);
	});

	it('a carried snapshot whose entry is already in the keyring: kept as it is, nothing written for it', async () => {
		const { A, backupC, C, v2, keyringRow } = await accounts();
		await pendingSnapshot(A, backupC, C);
		await (await keyringStore()).addFromBackup(copy(backupC));
		expect(await A.app.store.makeMaster(v2)).toEqual({ status: 'signed-in' });

		const from = server.posts.length;
		expect(await A.app.store.makeMaster(A.hash)).toEqual({ status: 'signed-in' });
		const merge = await snapshotSettled();
		expect(merge).toMatchObject({ state: 'merged', restored: [] });
		expect((merge as { kept?: string[] }).kept).toEqual([C]);
		expect(keyringWrites(keyringRow, from)).toBe(0);
		expect(await jsonIn(vaultOf(A, { userHash: A.hash }), SNAPSHOT)).toBeNull();
	});

	it('card proofs: Alice\'s kept aside, never the persona\'s; back with Alice, a confirmation still opens offline and a refusal still refuses', async () => {
		const { A, B, D, v2 } = await accounts();
		// Dave's card goes from the server; Alice's next sign-in records the refusal
		const daveCard = server.table('user_cards').get(D)!;
		server.table('user_cards').delete(D);
		await restart(A);
		await A.app.store.login(A.hash);
		await settled();
		const aliceProofs = (await jsonIn(vaultOf(A, { userHash: A.hash }), CARDS)) as Proofs;
		expect(aliceProofs.owner).toBe(A.hash);
		expect(aliceProofs.cards?.[B]).toBeDefined();
		expect(aliceProofs.refused?.[D]).toMatchObject({ reason: 'missing', confirmed_before: true });
		// Dave's card comes back, but no read of it or of Bob's gets an answer from here on
		server.table('user_cards').set(D, daveCard);
		cardReadsUnanswered([B, D]);

		expect(await A.app.store.makeMaster(v2)).toEqual({ status: 'signed-in' });
		const personaVault = vaultOf(A, { userHash: v2 });
		expect(await jsonIn(personaVault, CARDS_RETAINED)).toEqual({ [A.hash]: aliceProofs });
		const personaOwn = (await jsonIn(personaVault, CARDS)) as Proofs | null;
		expect(personaOwn === null || personaOwn.owner === v2).toBe(true);
		expect(Object.keys(personaOwn?.cards ?? {})).not.toContain(B);
		expect(Object.keys(personaOwn?.refused ?? {})).not.toContain(D);

		expect(await A.app.store.makeMaster(A.hash)).toEqual({ status: 'signed-in' });
		await settled();
		expect(await jsonIn(vaultOf(A, { userHash: A.hash }), CARDS)).toEqual(aliceProofs);
		expect(await jsonIn(vaultOf(A, { userHash: A.hash }), CARDS_RETAINED)).toEqual(expect.not.objectContaining({ [A.hash]: expect.anything() }));

		net.mode = 'offline';
		await restart(A);
		await A.app.store.login(A.hash);
		await expect(A.app.store.activateKeyringAccount(D)).rejects.toMatchObject({ reason: 'shape_unavailable' });
		expect(A.app.store.currentUserHash).toBe(A.hash);
		await A.app.store.activateKeyringAccount(B);
		expect(A.app.store.currentUserHash).toBe(B);
	});

	it.each([['keyring_snapshots_retained'], ['keyring_cards_retained']])('a carried %s that cannot be written stops the change and leaves Alice\'s vault as it was', async (key) => {
		const { A, backupC, C, v2, B } = await accounts();
		const snapshot = await pendingSnapshot(A, backupC, C);
		const oldVaultId = registry(A)[0].vaultId;
		const proofs = await jsonIn(vaultOf(A, { vaultId: oldVaultId }), CARDS);
		expect((proofs as Proofs).cards?.[B]).toBeDefined();
		const before = { registry: registry(A), rows: vaultRows(A) };
		let tried = false;
		H.onSet = (vaultId, k) => {
			if (vaultId !== oldVaultId && k === key) { tried = true; throw new Error('The disk is full.'); }
		};
		await expect(A.app.store.makeMaster(v2)).rejects.toThrow(/disk is full/);
		expect(tried).toBe(true);
		H.onSet = null;
		expect(registry(A)).toEqual(before.registry);
		expect(vaultRows(A)).toEqual(before.rows);
		expect(markers(A)).toEqual([]);
		expect((await manager()).masterUserHash).toBe(A.hash);
		const aliceVault = vaultOf(A, { vaultId: oldVaultId });
		expect(await jsonIn(aliceVault, SNAPSHOT)).toEqual(snapshot);
		expect(await jsonIn(aliceVault, CARDS)).toEqual(proofs);
		// Alice signs in again with her vault as it was, and the snapshot merges
		await restart(A);
		await A.app.store.login(A.hash);
		expect(await snapshotSettled()).toMatchObject({ state: 'merged', restored: [C] });
	});

	// Every record the change carries, made unreadable in Alice's vault one at a
	// time: a read that throws, or a stored text that does not parse. A record
	// that is not there at all is carried as nothing (the tests above).
	const CARRIED = ['keyring_copy', RETAINED, SNAPSHOT, SNAPSHOTS_RETAINED, CARDS, CARDS_RETAINED];
	it.each([
		...CARRIED.map((key) => [key, 'a read that fails'] as const),
		...CARRIED.map((key) => [key, 'a text that does not parse'] as const),
	])('Alice\'s %s unreadable (%s) stops the change before the registry names the persona, and her vault stays usable', async (key, failure) => {
		const { A, backupC, C, v2 } = await accounts();
		const snapshot = await pendingSnapshot(A, backupC, C);
		const aliceVault = vaultOf(A, { userHash: A.hash });
		const stored = await aliceVault.get(key);
		const before = { registry: registry(A), rows: vaultRows(A) };
		const get = aliceVault.get.bind(aliceVault);
		let failed = false;
		if (failure === 'a text that does not parse') {
			await aliceVault.set(key, '{"owner":');
		} else {
			aliceVault.get = async (k: string) => {
				if (k === key) { failed = true; throw new Error('The vault could not be read.'); }
				return get(k);
			};
		}
		await expect(A.app.store.makeMaster(v2)).rejects.toThrow();
		aliceVault.get = get;
		if (failure === 'a read that fails') expect(failed).toBe(true);
		// the unparsable text put back as it was, so the vault can be checked as a whole
		else await aliceVault.set(key, stored);
		expect(registry(A)).toEqual(before.registry);
		expect(vaultRows(A)).toEqual(before.rows);
		expect(markers(A)).toEqual([]);
		expect((await manager()).masterUserHash).toBe(A.hash);
		expect(await jsonIn(aliceVault, SNAPSHOT)).toEqual(snapshot);
		// Alice's vault opens as it was, and her pending snapshot merges
		await restart(A);
		await A.app.store.login(A.hash);
		expect((await manager()).masterUserHash).toBe(A.hash);
		expect(await snapshotSettled()).toMatchObject({ state: 'merged', restored: [C] });
	});
});
