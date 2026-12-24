// @vitest-environment jsdom
// Personas v2 (pq_account_seed.proposed.md § Subaccounts): each new persona has
// a seed of its own and is kept in its parent's keyring with its full keys,
// its seed and its lineage `{ index, version: 2 }`. Personas v1 (legacy slot
// entries, moved entries, unversioned lineage, pending v1 creations) stay v1.
// One index space serves both versions.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { derivePersona, derivePersonaV2, wipePersona, wipePersonaV2, personasPatch, PERSONAS_SLOT } from '@buckitup/pq-client/personas';
import { signedUserCard } from '@buckitup/pq-client/derivedIdentity';
import { KEYRING_SLOT, PERSONA_MIGRATION, keyringPatch } from '@buckitup/pq-client/keyring';
import { toBytes } from '@buckitup/pq-client/signature';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import type { BackupContents } from '@/lib/backupContents';
import type { UserCardRow } from '@buckitup/pq-client/types';

const { server, net, register, startApp, stopAll, newClient, proofIsValid } = harness;

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 });

vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('vue-router', () => ({ useRoute: () => ({ params: {}, query: {} }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const OWNER = 'u_' + 'e'.repeat(128);
let deviceAdmin: string | null = OWNER;
// Card reads of these hashes get no answer from the server.
const unanswered = new Set<string>();

type Version = 1 | 2;
type Listed = { index: number; userHash: string; name: string; created_at: number; hidden?: boolean; version: Version };
type Entry = { label: string; card: Record<string, string>; keys: Record<string, string>; added_at: number; persona?: { index: number; version?: 2; hidden?: boolean } };
type Manager = {
	personaUserHash(index: number, version?: Version): string;
	exportVaultKeys(): Promise<{ sign_skey: string; crypt_skey: string }>;
	createPersona(name: string): Promise<Listed & { card: string; resumed: boolean }>;
	loadPersonas(): Promise<{ state: string; personas: Listed[]; pending: unknown }>;
	migratePersonas(): Promise<{ state: string; moved?: number; recovered?: number }>;
	personaMigrationSettled(): Promise<{ state: string; moved?: number; recovered?: number }>;
	renamePersona(userHash: string, name: string): Promise<unknown>;
	setPersonaHidden(userHash: string, hidden: boolean): Promise<unknown>;
	loadSlotJson(name: string, opts?: { strict?: boolean }): Promise<Record<string, unknown> | null>;
	saveSlotJson(name: string, patch: unknown): Promise<{ status: string }>;
	derivedCard(signer: unknown, opts?: { name?: string }): { userHash: string; row(ts: number): UserCardRow };
	exportKeyringAccount(userHash: string): Promise<BackupContents>;
	listKeyring(): Promise<{ accounts: { userHash: string }[] }>;
	listSet(): Promise<{ nodes: { kind: string; userHash: string; index?: number; version?: number }[] }>;
};
const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance() as unknown as Manager;
const personasOf = async () => (await import('@/store/personas.store')).usePersonasStore();
const cardOf = (userHash: string) => server.table('user_cards').get(userHash);
const proofsBy = (author: string) => server.proofs.filter((p) => p.author === author);
const keyringEntries = async () => (((await (await em()).loadSlotJson(KEYRING_SLOT, { strict: true })) ?? {}) as { entries?: Record<string, Entry> }).entries ?? {};
const legacyIndexes = async () => Object.keys(((await (await em()).loadSlotJson(PERSONAS_SLOT)) as { personas?: object } | null)?.personas ?? {}).map(Number);

/** Persona `index`'s card, of `version`, as another device of the account would publish it. */
const cardElsewhere = async (index: number, name: string, version: Version) => {
	const keys = await (await em()).exportVaultKeys();
	const parent = { signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) };
	if (version === 1) {
		const persona = derivePersona(parent, index);
		try {
			return signedUserCard({ ...persona, cardName: name }, 1_700_000_000 + index, name);
		} finally {
			wipePersona(persona);
		}
	}
	const persona = derivePersonaV2(parent, index);
	try {
		return signedUserCard({ ...persona, cardName: name }, 1_700_000_000 + index, name);
	} finally {
		wipePersonaV2(persona);
	}
};
const publishElsewhere = async (index: number, name: string, version: Version) => {
	const row = await cardElsewhere(index, name, version);
	server.table('user_cards').set(row.user_hash, row);
	return row.user_hash;
};

let A: Client;
beforeEach(async () => {
	server.reset();
	net.mode = 'online';
	deviceAdmin = OWNER;
	unanswered.clear();
	server.route = async (url) => {
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: deviceAdmin ? { user_hash: deviceAdmin } : null });
		const storage = /\/shapes\?table=user_storage&where=([^&]+)/.exec(url)?.[1];
		if (storage) {
			const uuid = /uuid='([^']+)'/.exec(decodeURIComponent(storage))?.[1];
			const rows = [...server.table('user_storage').values()].filter((r) => r.uuid === uuid);
			return Response.json([...rows.map((r) => ({ key: `${r.user_hash}|${r.uuid}`, value: r, headers: { operation: 'insert' } })), { headers: { control: 'up-to-date' } }]);
		}
		const where = /\/shapes\?table=user_cards&where=([^&]+)/.exec(url)?.[1];
		if (!where) return undefined;
		const hash = /user_hash='([^']+)'/.exec(decodeURIComponent(where))?.[1];
		if (hash && unanswered.has(hash)) throw new TypeError('Failed to fetch');
		const row = hash ? server.table('user_cards').get(hash) : undefined;
		return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
	};
	A = newClient('Alice');
	await register(A);
});
afterEach(() => stopAll());

describe('creating a v2 persona', () => {
	it('keeps it in the keyring with its full keys, seed and versioned lineage, its card proven by itself; never in the legacy slot', async () => {
		const manager = await em();
		const created = await manager.createPersona('Work');
		expect(created).toMatchObject({ index: 0, version: 2, card: 'published', resumed: false });
		expect(created.userHash).toBe(manager.personaUserHash(0, 2));
		expect(created.userHash).not.toBe(manager.personaUserHash(0, 1));
		expect(cardOf(created.userHash)?.name).toBe('Work');
		expect(proofsBy(created.userHash).length).toBeGreaterThan(0);
		expect(proofsBy(created.userHash).every(proofIsValid)).toBe(true);

		const entry = (await keyringEntries())[created.userHash]!;
		expect(entry).toMatchObject({ label: 'Work', persona: { index: 0, version: 2 }, card: { user_hash: created.userHash } });
		expect(entry.keys.account_seed).toMatch(/^[0-9a-f]{64}$/);
		expect(Object.keys(entry.keys).sort()).toEqual(['account_seed', 'contact_skey', 'crypt_skey', 'evm_skey', 'meta_seed', 'sign_skey']);
		expect(await legacyIndexes()).toEqual([]);

		const loaded = await manager.loadPersonas();
		expect(loaded.personas).toEqual([expect.objectContaining({ index: 0, name: 'Work', version: 2, userHash: created.userHash })]);
		expect((await manager.listKeyring()).accounts).toEqual([]);
	});

	it('exports a v2 persona as a standalone account with its seed and no lineage', async () => {
		const manager = await em();
		const created = await manager.createPersona('Work');
		const exported = await manager.exportKeyringAccount(created.userHash);
		expect(exported.identity.user_hash).toBe(created.userHash);
		expect(exported.keys.account_seed).toMatch(/^[0-9a-f]{64}$/);
		// the backup format's own `version` stays; no lineage does
		expect(Object.keys(exported).sort()).toEqual(['identity', 'keys', 'version']);
		expect(JSON.stringify({ identity: exported.identity, keys: exported.keys })).not.toMatch(/persona|index|version|parent|owner/);
	});
});

describe('an account with personas of both versions', () => {
	it('takes the next index free of legacy entries, keyring reservations and cards of either version, and renames, hides and opens each', async () => {
		const manager = await em();
		// index 0: a v1 persona in the legacy slot; 1: a v1 card no list holds;
		// 2: recorded in the keyring as removed; 3: a v2 card no list holds
		const v1 = await publishElsewhere(0, 'Old', 1);
		await manager.saveSlotJson(PERSONAS_SLOT, personasPatch({ 0: { name: 'Old', created_at: 5 } }));
		await publishElsewhere(1, 'Lost', 1);
		await manager.saveSlotJson(KEYRING_SLOT, keyringPatch({}, { 2: manager.personaUserHash(2, 2) }));
		await publishElsewhere(3, 'Elsewhere', 2);

		const created = await manager.createPersona('New');
		expect(created).toMatchObject({ index: 4, version: 2 });

		const listed = (await manager.loadPersonas()).personas.sort((a, b) => a.index - b.index);
		expect(listed.map((p) => [p.index, p.version, p.name])).toEqual([[0, 1, 'Old'], [4, 2, 'New']]);
		expect(listed[0].userHash).toBe(v1);

		const personas = await personasOf();
		await personas.load();
		await personas.rename(v1, 'Older');
		await personas.rename(created.userHash, 'Newer');
		await personas.setHidden(created.userHash, true);
		expect(cardOf(v1)?.name).toBe('Older');
		expect(cardOf(created.userHash)?.name).toBe('Newer');
		const entry = (await keyringEntries())[created.userHash]!;
		expect(entry).toMatchObject({ label: 'Newer', persona: { index: 4, version: 2, hidden: true } });
		expect((await manager.loadPersonas()).personas.find((p) => p.index === 4)).toMatchObject({ name: 'Newer', hidden: true, version: 2 });
		await personas.setHidden(created.userHash, false);
		expect((await keyringEntries())[created.userHash]?.persona).toEqual({ index: 4, version: 2 });

		const { nodes } = await manager.listSet();
		expect(nodes.find((n) => n.userHash === created.userHash)).toMatchObject({ kind: 'persona', index: 4, version: 2 });
		expect(nodes.find((n) => n.userHash === v1)).toMatchObject({ kind: 'persona', index: 0 });

		await personas.activate(personas.personas.find((p) => p.index === 4)!);
		expect(A.app.store.currentUserHash).toBe(created.userHash);
		await A.app.store.activateSetIdentity(A.hash);
		await personas.activate(personas.personas.find((p) => p.index === 0)!);
		expect(A.app.store.currentUserHash).toBe(v1);
	});

	it('recovers v1 and v2 personas from their verified cards when nothing lists them', async () => {
		const manager = await em();
		const v1 = await publishElsewhere(0, 'Work', 1);
		const v2 = await publishElsewhere(1, 'Home', 2);
		const loaded = await manager.loadPersonas();
		expect(loaded.state).toBe('recovered');
		expect(loaded.personas.map((p) => [p.index, p.version, p.userHash, p.name]).sort()).toEqual([[0, 1, v1, 'Work'], [1, 2, v2, 'Home']]);
		// the v1 one into the keyring with v1 lineage, recorded as moved; the legacy slot not written
		expect(await legacyIndexes()).toEqual([]);
		expect((await keyringEntries())[v1]).toMatchObject({ label: 'Work', persona: { index: 0 } });
		expect((await keyringEntries())[v1]?.persona).toEqual({ index: 0 });
		expect(((await manager.loadSlotJson(KEYRING_SLOT, { strict: true })) as Record<string, unknown>)[PERSONA_MIGRATION]).toEqual({ 0: v1 });
		expect((await keyringEntries())[v2]).toMatchObject({ label: 'Home', persona: { index: 1, version: 2 } });
		expect((await manager.loadPersonas()).state).toBe('listed');
		expect((await manager.createPersona('Next')).index).toBe(2);
	});

	it('recovers the v2 persona of an index whose v1 persona the legacy slot still lists, keeps the v1 one as listed, and does not bring back a detached one', async () => {
		const manager = await em();
		// the keyring is gone; the legacy slot still lists v1 persona 0, and a v2 persona 0 has its card
		const v1 = await publishElsewhere(0, 'Old', 1);
		await manager.saveSlotJson(PERSONAS_SLOT, personasPatch({ 0: { name: 'Old', created_at: 5 } }));
		const v2 = await publishElsewhere(0, 'Home', 2);
		const legacyBefore = await manager.loadSlotJson(PERSONAS_SLOT);

		const loaded = await manager.loadPersonas();
		expect(loaded.state).toBe('recovered');
		expect(loaded.personas.map((p) => [p.index, p.version, p.userHash, p.name]).sort()).toEqual([[0, 1, v1, 'Old'], [0, 2, v2, 'Home']]);
		expect((await keyringEntries())[v2]).toMatchObject({ label: 'Home', persona: { index: 0, version: 2 } });
		// the listed v1 persona stays as the legacy slot lists it, not written to the keyring
		expect(await manager.loadSlotJson(PERSONAS_SLOT)).toEqual(legacyBefore);
		expect((await keyringEntries())[v1]).toBeUndefined();
		await A.app.store.activateSetIdentity(v2);
		expect(A.app.store.currentUserHash).toBe(v2);
		await A.app.store.activateSetIdentity(A.hash);

		// detached on purpose, it stays detached
		await (manager as unknown as { detachKeyringAccount(h: string): Promise<unknown> }).detachKeyringAccount(v2);
		const again = await manager.loadPersonas();
		expect(again.personas.map((p) => [p.index, p.version, p.userHash])).toEqual([[0, 1, v1]]);
		const record = (await manager.loadSlotJson(KEYRING_SLOT, { strict: true })) as { entries?: Record<string, unknown>; detached?: Record<string, unknown> };
		expect(record.entries?.[v2] ?? null).toBeNull();
		expect(record.detached?.[v2]).toMatchObject({ detached_at: expect.any(Number) });
	});

	it('lists a v2 persona whose entry lost its account_seed as damaged and does not open it; a seedless added account still opens', async () => {
		// an account made before the seed: its backup has no account_seed
		const B = newClient('Bob');
		await register(B);
		const preSeedKeys = { ...((await B.app.store.exportBackup()).keys as Record<string, string>) };
		delete preSeedKeys.account_seed;
		const backupB = JSON.parse(JSON.stringify({ ...(await B.app.store.exportBackup()), keys: preSeedKeys }));
		await startApp(A);
		await A.app.store.login(A.hash);
		await (await import('@/store/keyring.store')).useKeyringStore().addFromBackup(backupB);
		const v2 = (await (await em()).createPersona('Home')).userHash;

		// the v2 persona's entry loses its seed, every other key still valid
		const seedless = { ...(await keyringEntries())[v2].keys };
		delete seedless.account_seed;
		await (await em()).saveSlotJson(KEYRING_SLOT, keyringPatch({ [v2]: { ...(await keyringEntries())[v2], keys: seedless } as never }));
		expect((await keyringEntries())[v2].keys.account_seed).toBeUndefined();

		const nodes = (await (await em()).listSet()).nodes as Array<{ userHash: string; damaged?: string }>;
		expect(nodes.find((n) => n.userHash === v2)?.damaged).toBe('It is one of your personas, but its recovery seed is missing.');
		await expect(A.app.store.activateSetIdentity(v2)).rejects.toThrow();
		expect(A.app.store.currentUserHash).toBe(A.hash);

		// the pre-seed account lists and opens
		expect((await (await em()).listKeyring()).accounts).toEqual([expect.objectContaining({ userHash: B.hash })]);
		expect(nodes.find((n) => n.userHash === B.hash)?.damaged).toBeUndefined();
		await A.app.store.activateKeyringAccount(B.hash);
		expect(A.app.store.currentUserHash).toBe(B.hash);
	});

	// An older client creates v1 personas from the legacy slot alone, so it can take an index a v2 persona holds.
	it('recovers both personas of one index, a v1 and a v2, each with its own identity, and opens each', async () => {
		const manager = await em();
		const v1 = await publishElsewhere(0, 'Work', 1);
		const v2 = await publishElsewhere(0, 'Home', 2);
		expect(v1).not.toBe(v2);
		const loaded = await manager.loadPersonas();
		expect(loaded.state).toBe('recovered');
		expect(loaded.personas.map((p) => [p.index, p.version, p.userHash, p.name]).sort()).toEqual([[0, 1, v1, 'Work'], [0, 2, v2, 'Home']]);
		expect((await keyringEntries())[v1]).toMatchObject({ label: 'Work', persona: { index: 0 } });
		expect((await keyringEntries())[v2]).toMatchObject({ label: 'Home', persona: { index: 0, version: 2 } });
		await A.app.store.activateSetIdentity(v1);
		expect(A.app.store.currentUserHash).toBe(v1);
		await A.app.store.activateSetIdentity(v2);
		expect(A.app.store.currentUserHash).toBe(v2);
	});
});

describe('an interrupted creation', () => {
	it('resumes a v2 creation with its version, index and identity after its card went out', async () => {
		const manager = await em();
		const { kvSet } = await import('@/lib/data/localStore');
		const row = manager.derivedCard({ kind: 'persona', index: 0, version: 2 }, { name: 'Work' }).row(1_800_000_000);
		expect(row.user_hash).toBe(manager.personaUserHash(0, 2));
		server.table('user_cards').set(row.user_hash, row);
		await kvSet(`pending-persona|${A.hash}`, { index: 0, version: 2, name: 'Work', created_at: 1_800_000_000, row }, A.hash);

		const finished = await manager.createPersona('Ignored');
		expect(finished).toMatchObject({ index: 0, version: 2, userHash: row.user_hash, name: 'Work', resumed: true, card: 'published' });
		expect((await keyringEntries())[row.user_hash]).toMatchObject({ label: 'Work', persona: { index: 0, version: 2 } });
		expect(await legacyIndexes()).toEqual([]);
		expect(await manager.createPersona('Home')).toMatchObject({ index: 1, version: 2, resumed: false });
	});

	it('resumes a pending v1 creation as v1: its identity and index, in the keyring with v1 lineage and recorded, never the legacy slot, and it still opens', async () => {
		const manager = await em();
		const { kvSet } = await import('@/lib/data/localStore');
		const row = manager.derivedCard({ kind: 'persona', index: 0 }, { name: 'Old' }).row(1_800_000_000);
		expect(row.user_hash).toBe(manager.personaUserHash(0, 1));
		await kvSet(`pending-persona|${A.hash}`, { index: 0, name: 'Old', created_at: 1_800_000_000, row }, A.hash);
		const storageWrites = () => server.posts.filter(({ relation, row: r }) => relation === 'user_storage' && r.user_hash === A.hash).map(({ row: r }) => r.uuid);
		const before = storageWrites().length;

		const finished = await manager.createPersona('Ignored');
		expect(finished).toMatchObject({ index: 0, version: 1, userHash: row.user_hash, resumed: true, card: 'published' });
		expect(await legacyIndexes()).toEqual([]);
		expect(await manager.loadSlotJson(PERSONAS_SLOT)).toBeNull();
		const entry = (await keyringEntries())[row.user_hash];
		expect(entry).toMatchObject({ label: 'Old', added_at: 1_800_000_000, card: { user_hash: row.user_hash } });
		expect(entry?.persona).toEqual({ index: 0 });
		const record = (await manager.loadSlotJson(KEYRING_SLOT, { strict: true })) as Record<string, Record<string, string>>;
		expect(record[PERSONA_MIGRATION]).toEqual({ 0: row.user_hash });
		// on the server, only the keyring (and the root naming it) took writes: no personas slot row
		const keyringUuid = [...server.table('user_storage').values()].filter((r) => r.user_hash === A.hash && storageWrites().slice(before).includes(r.uuid as string)).map((r) => r.uuid);
		expect(new Set(storageWrites().slice(before)).size).toBe(new Set(keyringUuid).size);
		expect(await (await em() as unknown as { readPersonasSlot(): Promise<{ kind: string }> }).readPersonasSlot()).toMatchObject({ kind: 'absent' });
		await A.app.store.activatePersona(0, 'Old');
		expect(A.app.store.currentUserHash).toBe(row.user_hash);
	});

	it('holds a v2 card for the server\'s owner, then lists and opens the persona once it goes out', async () => {
		deviceAdmin = null;
		const personas = await personasOf();
		const created = await personas.create('Work');
		expect(created).toMatchObject({ index: 0, version: 2, card: 'awaiting' });
		expect(cardOf(created.userHash)).toBeUndefined();
		expect(await keyringEntries()).toEqual({});
		await expect(A.app.store.activatePersona(0, 'Work', 2)).rejects.toThrow(/not on the server yet/);

		deviceAdmin = OWNER;
		await vi.waitFor(() => expect(cardOf(created.userHash)?.name).toBe('Work'), { timeout: 15_000, interval: 100 });
		expect(proofsBy(created.userHash).every(proofIsValid)).toBe(true);
		await personas.load();
		expect(personas.visible.map((p) => [p.index, p.version])).toEqual([[0, 2]]);
		expect((await keyringEntries())[created.userHash]).toMatchObject({ persona: { index: 0, version: 2 } });
		await personas.activate(personas.visible[0]);
		expect(A.app.store.currentUserHash).toBe(created.userHash);
	});
});

describe('the keyring of an account with personas of both versions', () => {
	it('records a removed v2 persona\'s index, so its index stays taken', async () => {
		const manager = await em();
		const created = await manager.createPersona('Work');
		await (await import('@/store/keyring.store')).useKeyringStore();
		await (manager as unknown as { detachKeyringAccount(h: string): Promise<unknown> }).detachKeyringAccount(created.userHash);
		const record = (await manager.loadSlotJson(KEYRING_SLOT, { strict: true })) as Record<string, Record<string, string>>;
		expect(record[PERSONA_MIGRATION]).toEqual({ 0: created.userHash });
		expect((await manager.createPersona('Home')).index).toBe(1);
	});
});

describe('a v1 and a v2 persona at the same index', () => {
	it('lists both identities with their own hashes and visibility, opens each, and keeps the index taken', async () => {
		const manager = await em();
		// a v1 persona at index 0 in the legacy slot, hidden; a resumed v2
		// creation at index 0 kept in the keyring, shown; both cards published
		const v1 = await publishElsewhere(0, 'Old', 1);
		await manager.saveSlotJson(PERSONAS_SLOT, personasPatch({ 0: { name: 'Old', created_at: 5, hidden: true } }));
		const v2 = await publishElsewhere(0, 'Work', 2);
		const { personaKeyringEntry } = await import('@/lib/personas/personaMigration');
		const keys = await manager.exportVaultKeys();
		const persona = derivePersonaV2({ signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) }, 0);
		const entry = personaKeyringEntry(persona, 0, { name: 'Work', created_at: 6 }, { row: cardOf(v2)!, verified: true }, 2)!;
		wipePersonaV2(persona);
		await manager.saveSlotJson(KEYRING_SLOT, keyringPatch({ [v2]: entry }));

		const both = [[0, 1, v1, 'Old', true], [0, 2, v2, 'Work', false]];
		const listedNow = async () => (await manager.loadPersonas()).personas
			.map((p) => [p.index, p.version, p.userHash, p.name, p.hidden ?? false]).sort((a, b) => Number(a[1]) - Number(b[1]));
		expect(await listedNow()).toEqual(both);

		const personas = await personasOf();
		await personas.load();
		expect(personas.visible.map((p) => p.userHash)).toEqual([v2]);
		expect(personas.hidden.map((p) => p.userHash)).toEqual([v1]);

		await personas.activate(personas.visible[0]);
		expect(A.app.store.currentUserHash).toBe(v2);
		// back on the master, whose activation moves the v1 persona into the keyring too
		await A.app.store.activateSetIdentity(A.hash);
		await manager.personaMigrationSettled();
		await personas.activate(personas.hidden[0]);
		expect(A.app.store.currentUserHash).toBe(v1);
		await A.app.store.activateSetIdentity(A.hash);
		await manager.personaMigrationSettled();
		expect(await listedNow()).toEqual(both);

		expect((await manager.createPersona('Next')).index).toBe(1);
	});

	it('renames, hides and shows each by its user_hash: an edit of one never reaches the other, and the list keeps both', async () => {
		const manager = await em();
		const v1 = await publishElsewhere(0, 'Old', 1);
		await manager.saveSlotJson(PERSONAS_SLOT, personasPatch({ 0: { name: 'Old', created_at: 5, hidden: true } }));
		const v2 = await publishElsewhere(0, 'Work', 2);
		const { personaKeyringEntry } = await import('@/lib/personas/personaMigration');
		const keys = await manager.exportVaultKeys();
		const persona = derivePersonaV2({ signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) }, 0);
		const entry = personaKeyringEntry(persona, 0, { name: 'Work', created_at: 6 }, { row: cardOf(v2)!, verified: true }, 2)!;
		wipePersonaV2(persona);
		await manager.saveSlotJson(KEYRING_SLOT, keyringPatch({ [v2]: entry }));
		const listedNow = async () => (await manager.loadPersonas()).personas
			.map((p) => [p.version, p.userHash, p.name, p.hidden ?? false]).sort((a, b) => Number(a[0]) - Number(b[0]));
		const shown = (personas: Awaited<ReturnType<typeof personasOf>>) =>
			personas.personas.map((p) => [p.version, p.userHash, p.name, p.hidden ?? false]).sort((a, b) => Number(a[0]) - Number(b[0]));

		const personas = await personasOf();
		await personas.load();
		// the v2 one, by its user_hash: the v1 one at the same index keeps its name and its card
		await personas.rename(v2, 'Office');
		expect(cardOf(v2)?.name).toBe('Office');
		expect(cardOf(v1)?.name).toBe('Old');
		expect(await listedNow()).toEqual([[1, v1, 'Old', true], [2, v2, 'Office', false]]);
		expect(shown(personas)).toEqual([[1, v1, 'Old', true], [2, v2, 'Office', false]]);
		// the v1 one shown, the v2 one hidden: each changes only itself
		await personas.setHidden(v1, false);
		expect(await listedNow()).toEqual([[1, v1, 'Old', false], [2, v2, 'Office', false]]);
		await personas.setHidden(v2, true);
		expect(await listedNow()).toEqual([[1, v1, 'Old', false], [2, v2, 'Office', true]]);
		expect(shown(personas)).toEqual([[1, v1, 'Old', false], [2, v2, 'Office', true]]);
		await personas.rename(v1, 'Older');
		expect(cardOf(v1)?.name).toBe('Older');
		expect(cardOf(v2)?.name).toBe('Office');
		expect(shown(personas)).toEqual([[1, v1, 'Older', false], [2, v2, 'Office', true]]);
		expect((await keyringEntries())[v2]).toMatchObject({ label: 'Office', persona: { index: 0, version: 2, hidden: true } });
	});
});

describe('recovering v2 personas when the keyring is proven missing', () => {
	/**
	 * Alice with a v1 persona at index 0, listed in the legacy slot under a label
	 * and hidden state of its own, and a v2 persona at index 1 in her keyring.
	 * `lose` then does what it does to the keyring's row on the server, and she
	 * is restored from a backup on a fresh device, which holds no copy of it.
	 */
	const restoredWith = async (lose: (key: string, v2Hash: string) => void) => {
		const manager = await em();
		const v1 = await publishElsewhere(0, 'Old card name', 1);
		await manager.saveSlotJson(PERSONAS_SLOT, personasPatch({ 0: { name: 'Old label', created_at: 5, hidden: true } }));
		const before = new Set(server.table('user_storage').keys());
		const v2 = await manager.createPersona('New');
		const keyringRows = [...server.table('user_storage').keys()].filter((key) => !before.has(key));
		expect(keyringRows).toHaveLength(1);
		const backup = JSON.parse(JSON.stringify(await A.app.store.exportBackup())) as BackupContents;
		lose(keyringRows[0], v2.userHash);
		const device = newClient('Alice again');
		await startApp(device);
		await device.app.store.importBackup(backup, { lock: 'legacy' } as never);
		return { v1, v2, keyringRow: keyringRows[0] };
	};

	it('recovers a v2 persona from its verified card while the legacy slot survives, keeping the slot\'s label and hidden state', async () => {
		const { v1, v2, keyringRow } = await restoredWith((key) => server.table('user_storage').delete(key));
		expect(server.table('user_storage').has(keyringRow)).toBe(false);
		const manager = await em();
		// The activation's move of v1 personas finds the keyring missing and
		// rebuilds it with the v2 persona, before anything else writes it.
		expect(await manager.personaMigrationSettled()).toMatchObject({ state: 'complete', moved: 1, recovered: 1 });
		const loaded = await manager.loadPersonas();
		expect(loaded.personas.map((p) => [p.index, p.version, p.userHash, p.name, p.hidden ?? false]).sort())
			.toEqual([[0, 1, v1, 'Old label', true], [1, 2, v2.userHash, 'New', false]]);
		expect((await keyringEntries())[v2.userHash]).toMatchObject({ label: 'New', persona: { index: 1, version: 2 } });
		expect((await keyringEntries())[v1]).toMatchObject({ label: 'Old label', persona: { index: 0, hidden: true } });
		expect(await legacyIndexes()).toEqual([0]);
		expect(cardOf(v1)?.name).toBe('Old card name');
		const again = await manager.loadPersonas();
		expect(again.state).toBe('listed');
		expect(again.personas.find((p) => p.index === 0)).toMatchObject({ name: 'Old label', hidden: true });
		expect((await manager.createPersona('Next')).index).toBe(2);
	});

	it('recovers nothing while the keyring cannot be read: an unverifiable row is not a missing one', async () => {
		const { keyringRow } = await restoredWith((key) => {
			const row = server.table('user_storage').get(key)!;
			const sign = row.sign_b64 as string;
			server.table('user_storage').set(key, { ...row, sign_b64: (sign[0] === 'A' ? 'B' : 'A') + sign.slice(1) });
		});
		const tampered = server.table('user_storage').get(keyringRow);
		const loaded = await (await em()).loadPersonas();
		expect(loaded.state).toBe('unavailable');
		expect(server.table('user_storage').get(keyringRow)).toBe(tampered);
	});

	it('leaves the keyring missing while a v2 card cannot be read, and rebuilds it once it can', async () => {
		const { v2 } = await restoredWith((key, v2Hash) => {
			server.table('user_storage').delete(key);
			unanswered.add(v2Hash);
		});
		const manager = await em();
		expect(await manager.personaMigrationSettled()).toMatchObject({ state: 'incomplete', moved: 0, recovered: 0 });
		const loaded = await manager.loadPersonas();
		expect(loaded.state).toBe('incomplete');
		expect(loaded.personas.map((p) => p.index)).toEqual([0]);
		expect(await manager.loadSlotJson(KEYRING_SLOT, { strict: true })).toBeNull();

		unanswered.clear();
		expect(await manager.migratePersonas())
			.toMatchObject({ state: 'complete', moved: 1, recovered: 1 });
		expect((await keyringEntries())[v2.userHash]).toMatchObject({ label: 'New', persona: { index: 1, version: 2 } });
	});

	it('never brings back a v2 persona whose removal the keyring recorded', async () => {
		const manager = await em();
		await publishElsewhere(0, 'Old', 1);
		await manager.saveSlotJson(PERSONAS_SLOT, personasPatch({ 0: { name: 'Old', created_at: 5 } }));
		const removed = await manager.createPersona('Gone');
		await (manager as unknown as { detachKeyringAccount(h: string): Promise<unknown> }).detachKeyringAccount(removed.userHash);
		const loaded = await manager.loadPersonas();
		expect(loaded.personas.map((p) => p.index)).toEqual([0]);
		expect((await keyringEntries())[removed.userHash]).toBeUndefined();
	});
});

describe('a resumed creation whose card has not landed', () => {
	const pendingOf = async (index: number, version: Version, name: string) => {
		const manager = await em();
		const { kvSet } = await import('@/lib/data/localStore');
		const signer = version === 2 ? { kind: 'persona', index, version: 2 } : { kind: 'persona', index };
		const row = manager.derivedCard(signer, { name }).row(1_800_000_000);
		await kvSet(`pending-persona|${A.hash}`, { index, ...(version === 2 ? { version: 2 } : {}), name, created_at: 1_800_000_000, row }, A.hash);
		return row;
	};
	const postedFor = (userHash: string) => server.posts.filter(({ relation, row }) => relation === 'user_cards' && row.user_hash === userHash);

	it('leaves an index the other version claimed to it, and retries a v2 creation at a free index as v2', async () => {
		const manager = await em();
		const mine = await pendingOf(0, 2, 'Work');
		// while this creation was stopped, an older client claimed index 0 with a v1 persona
		const theirs = await publishElsewhere(0, 'Theirs', 1);
		const finished = await manager.createPersona('Ignored');
		expect(finished).toMatchObject({ index: 1, version: 2, name: 'Work', resumed: true, card: 'published' });
		expect(finished.userHash).toBe(manager.personaUserHash(1, 2));
		expect(postedFor(mine.user_hash)).toEqual([]);
		expect(cardOf(mine.user_hash)).toBeUndefined();
		expect(cardOf(theirs)?.name).toBe('Theirs');
		expect((await keyringEntries())[finished.userHash]).toMatchObject({ label: 'Work', persona: { index: 1, version: 2 } });
	});

	it('leaves an index a listed v2 persona holds to it, and retries a pending v1 creation as v1', async () => {
		const manager = await em();
		const mine = await pendingOf(0, 1, 'Old');
		// another device made a v2 persona at index 0 and kept it in the keyring; its card is published
		const { personaKeyringEntry } = await import('@/lib/personas/personaMigration');
		const theirs = await publishElsewhere(0, 'Theirs', 2);
		const keys = await manager.exportVaultKeys();
		const persona = derivePersonaV2({ signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) }, 0);
		const entry = personaKeyringEntry(persona, 0, { name: 'Theirs', created_at: 5 }, { row: cardOf(theirs)!, verified: true }, 2)!;
		wipePersonaV2(persona);
		await manager.saveSlotJson(KEYRING_SLOT, keyringPatch({ [theirs]: entry }));

		const finished = await manager.createPersona('Ignored');
		expect(finished).toMatchObject({ index: 1, version: 1, name: 'Old', resumed: true, card: 'published' });
		expect(finished.userHash).toBe(manager.personaUserHash(1, 1));
		expect(postedFor(mine.user_hash)).toEqual([]);
		expect(await legacyIndexes()).toEqual([]);
		expect((await keyringEntries())[finished.userHash]).toMatchObject({ label: 'Old', persona: { index: 1 } });
		expect((await keyringEntries())[theirs]).toMatchObject({ label: 'Theirs', persona: { index: 0, version: 2 } });
	});

	it('resumes the same identity when its card already landed, though the other version claimed the index too', async () => {
		const manager = await em();
		const mine = await pendingOf(0, 2, 'Work');
		server.table('user_cards').set(mine.user_hash, mine);
		const theirs = await publishElsewhere(0, 'Theirs', 1);
		const finished = await manager.createPersona('Ignored');
		expect(finished).toMatchObject({ index: 0, version: 2, userHash: mine.user_hash, name: 'Work', resumed: true, card: 'published' });
		expect(cardOf(theirs)?.name).toBe('Theirs');
		expect((await keyringEntries())[mine.user_hash]).toMatchObject({ persona: { index: 0, version: 2 } });
	});

	it('drops a card still held for the server\'s owner once the other version claims its index, and waits at a free index', async () => {
		deviceAdmin = null;
		const manager = await em();
		const created = await manager.createPersona('Work');
		expect(created).toMatchObject({ index: 0, version: 2, card: 'awaiting' });
		const queued = async (userHash: string) => (await A.app.outbox.pendingEntries(A.hash))
			.filter((e) => e.relation === 'user_cards' && (e.mutations[0] as { modified?: { user_hash?: string } }).modified?.user_hash === userHash);
		expect(await queued(created.userHash)).toHaveLength(1);
		const theirs = await publishElsewhere(0, 'Theirs', 1);

		const loaded = await manager.loadPersonas();
		expect(await queued(created.userHash)).toEqual([]);
		expect(loaded.pending).toMatchObject({ index: 1, version: 2, name: 'Work' });
		deviceAdmin = OWNER;
		const one = manager.personaUserHash(1, 2);
		await vi.waitFor(() => expect(cardOf(one)?.name).toBe('Work'), { timeout: 20_000, interval: 100 });
		expect(postedFor(created.userHash)).toEqual([]);
		expect(cardOf(theirs)?.name).toBe('Theirs');
	});
});
