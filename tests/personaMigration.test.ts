// @vitest-environment jsdom
// The move of an account's v1 personas from its legacy `personas` slot into
// its own keyring (task-subaccounts-client.md § Personas): each persona's v1
// keys checked against its published card and stored under its user_hash
// with its index, name and hidden state; recorded as moved only once User
// Storage shows the entry; safe to run again after any interruption.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { derivePersona, derivePersonaV2, wipePersona, wipePersonaV2, PERSONAS_SLOT, personasPatch } from '@buckitup/pq-client/personas';
import { backupAccountKeysFrom } from '@buckitup/pq-client/accountBackup';
import { cardKeyFields } from '@buckitup/pq-client/identity';
import { KEYRING_SLOT, PERSONA_MIGRATION, keyringPatch } from '@buckitup/pq-client/keyring';
import { toBytes } from '@buckitup/pq-client/signature';
import { signedUserCard } from '@buckitup/pq-client/derivedIdentity';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import type { BackupContents } from '@/lib/backupContents';

const { server, net, register, startApp, stopAll, newClient } = harness;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('vue-router', () => ({ useRoute: () => ({ params: {}, query: {} }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const OWNER = 'u_' + 'e'.repeat(128);
// Card reads of these hashes get no answer from the server.
const unanswered = new Set<string>();
// While set, the server takes no writes: each stays queued in the outbox.
let writesDown = false;
// A card read of one of these hashes waits at its gate: `reached` resolves when it does.
const holds = new Map<string, { reached: () => void; gate: Promise<void> }>();
const holdCardRead = (userHash: string) => {
	let reached!: () => void;
	let release!: () => void;
	const waiting = new Promise<void>((resolve) => { reached = resolve; });
	holds.set(userHash, { reached, gate: new Promise<void>((resolve) => { release = resolve; }) });
	return { waiting, release };
};

type Entry = { label: string; server: string; card: Record<string, string>; keys: Record<string, string>; added_at: number; persona?: { index: number; hidden?: boolean } };
type Migration = { state: string; moved?: number; recorded?: number; skipped?: number };
type Manager = {
	personaUserHash(index: number): string;
	exportVaultKeys(): Promise<{ sign_skey: string; crypt_skey: string }>;
	migratePersonas(): Promise<Migration>;
	personaMigrationSettled(): Promise<Migration>;
	loadSlotJson(name: string, opts?: { strict?: boolean }): Promise<Record<string, unknown> | null>;
	saveSlotJson(name: string, patch: unknown): Promise<{ status: string }>;
	listKeyring(): Promise<{ state: string; accounts: { userHash: string }[] }>;
	listSet(): Promise<{ nodes: { kind: string; userHash: string; name?: string; index?: number; hidden?: boolean }[] }>;
	exportKeyringAccount(userHash: string): Promise<BackupContents>;
	detachKeyringAccount(userHash: string): Promise<unknown>;
	activateSetIdentity(userHash: string): Promise<unknown>;
	activateKeyringAccount(userHash: string): Promise<unknown>;
};
const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance() as unknown as Manager;
const personasOf = async () => (await import('@/store/personas.store')).usePersonasStore();

/** The master's keyring record as User Storage holds it, entries removed included. */
const keyringRecord = async () => ((await (await em()).loadSlotJson(KEYRING_SLOT, { strict: true })) ?? {}) as { entries?: Record<string, Entry | null>; [PERSONA_MIGRATION]?: Record<string, string> };
const recorded = async () => Object.keys((await keyringRecord())[PERSONA_MIGRATION] ?? {}).map(Number).sort((a, b) => a - b);

/** Persona `index`'s v1 keys and card fields, derived from the master's keys as another device would. */
const v1Persona = async (index: number) => {
	const keys = await (await em()).exportVaultKeys();
	const persona = derivePersona({ signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) }, index);
	try {
		return { card: cardKeyFields(persona), keys: { ...backupAccountKeysFrom(persona) } };
	} finally {
		wipePersona(persona);
	}
};

/** A reload of the app: the account signs in again, and the migration of the sign-in runs. */
const reload = async (client: Client) => {
	await startApp(client);
	await client.app.store.login(client.hash);
	return (await em()).personaMigrationSettled();
};

let A: Client;
let hashes: string[];
// The server's key of Alice's legacy personas slot row.
let legacyRow: string;
/** The legacy slot's row on the server, and every write to it the server has taken. */
const legacyOnServer = () => ({
	row: JSON.stringify(server.table('user_storage').get(legacyRow)),
	writes: server.posts.filter(({ relation, row }) => relation === 'user_storage' && `${row.user_hash}|${row.uuid}` === legacyRow).length,
});
beforeEach(async () => {
	server.reset();
	net.mode = 'online';
	unanswered.clear();
	holds.clear();
	writesDown = false;
	server.route = async (url) => {
		if (writesDown && url.endsWith('/ingest_each')) throw new TypeError('Failed to fetch');
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: { user_hash: OWNER } });
		// a one-shot read of storage rows by address, as the walk reads another account's slots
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
		const hold = hash ? holds.get(hash) : undefined;
		if (hold) {
			holds.delete(hash!);
			hold.reached();
			await hold.gate;
		}
		const row = hash ? server.table('user_cards').get(hash) : undefined;
		return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
	};
	A = newClient('Alice');
	await register(A);
	// three v1 personas as a client from before personas v2 left them: their cards
	// published, their entries in the legacy slot, persona 1 hidden
	const manager = await em();
	const keys = await manager.exportVaultKeys();
	const parent = { signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) };
	for (const [index, name] of ['Work', 'Home', 'Side'].entries()) {
		const persona = derivePersona(parent, index);
		try {
			const row = signedUserCard({ ...persona, cardName: name }, 1_700_000_000 + index, name);
			server.table('user_cards').set(row.user_hash, row);
		} finally {
			wipePersona(persona);
		}
	}
	const rowsBefore = new Set(server.table('user_storage').keys());
	await manager.saveSlotJson(PERSONAS_SLOT, personasPatch({
		0: { name: 'Work', created_at: 1 }, 1: { name: 'Home', created_at: 2, hidden: true }, 2: { name: 'Side', created_at: 3 },
	}));
	const made = [...server.table('user_storage').keys()].filter((k) => !rowsBefore.has(k));
	expect(made).toHaveLength(1);
	legacyRow = made[0];
	hashes = [0, 1, 2].map((i) => manager.personaUserHash(i));
});
afterEach(() => stopAll());

describe('moving v1 personas into the keyring', () => {
	it('stores each persona with its v1 keys and published card, index, name and hidden state, and records it', async () => {
		const result = await (await em()).migratePersonas();
		expect(result).toMatchObject({ state: 'complete', moved: 3, recorded: 3, skipped: 0 });

		const { entries = {} } = await keyringRecord();
		for (const [index, name] of ['Work', 'Home', 'Side'].entries()) {
			const entry = entries[hashes[index]]!;
			const v1 = await v1Persona(index);
			expect(entry.card.user_hash).toBe(v1.card.user_hash);
			expect(entry.card.sign_pkey).toBe(v1.card.sign_pkey);
			expect(entry.card.name).toBe(name);
			expect(entry.keys).toEqual(v1.keys);
			expect(entry).toMatchObject({ label: name, persona: index === 1 ? { index, hidden: true } : { index } });
			// the card stored is the server's own, certificates included
			const published = server.table('user_cards').get(hashes[index])!;
			expect(entry.card.crypt_cert).toBe(published.crypt_cert);
		}
		expect(await recorded()).toEqual([0, 1, 2]);
		// the legacy slot stays as it was
		expect((await (await em()).loadSlotJson(PERSONAS_SLOT))?.personas).toMatchObject({ 0: { name: 'Work' }, 1: { name: 'Home', hidden: true } });
	});

	it('lists each persona once, as a persona, hidden as before; never as an added account', async () => {
		await (await em()).migratePersonas();
		const manager = await em();
		expect((await manager.listKeyring()).accounts).toEqual([]);
		const { nodes } = await manager.listSet();
		expect(nodes.map((n) => n.userHash)).toEqual([A.hash, ...hashes]);
		expect(nodes.slice(1).map((n) => ({ kind: n.kind, name: n.name, index: n.index, hidden: n.hidden ?? false })))
			.toEqual([{ kind: 'persona', name: 'Work', index: 0, hidden: false }, { kind: 'persona', name: 'Home', index: 1, hidden: true }, { kind: 'persona', name: 'Side', index: 2, hidden: false }]);
	});

	it('keeps a moved persona\'s entry in step with a rename or a change of visibility', async () => {
		await (await em()).migratePersonas();
		const personas = await personasOf();
		await personas.setHidden(hashes[1], false);
		await personas.rename(hashes[2], 'Weekend');
		const { entries = {} } = await keyringRecord();
		expect(entries[hashes[1]]?.persona).toEqual({ index: 1 });
		expect(entries[hashes[2]]).toMatchObject({ label: 'Weekend', persona: { index: 2 } });
	});

	it('finishes on a later run what an unavailable card read cut short, after a reload: no entry overwritten, none brought back', async () => {
		unanswered.add(hashes[1]);
		const first = await reload(A);
		expect(first).toMatchObject({ state: 'incomplete', moved: 2, recorded: 2 });
		expect(Object.keys((await keyringRecord()).entries ?? {}).sort()).toEqual([hashes[0], hashes[2]].sort());
		expect(await recorded()).toEqual([0, 2]);

		// meanwhile the person relabels Work and removes Side from the keyring
		const manager = await em();
		const work = (await keyringRecord()).entries![hashes[0]]!;
		await manager.saveSlotJson(KEYRING_SLOT, keyringPatch({ [hashes[0]]: { ...work, label: 'Office' } as never }));
		await manager.detachKeyringAccount(hashes[2]);

		unanswered.clear();
		const second = await reload(A);
		expect(second).toMatchObject({ state: 'complete', moved: 1, recorded: 1 });
		const { entries = {} } = await keyringRecord();
		expect(entries[hashes[0]]?.label).toBe('Office');
		expect(entries).not.toHaveProperty(hashes[2]);
		expect(entries[hashes[1]]).toMatchObject({ label: 'Home', persona: { index: 1, hidden: true } });
		expect(await recorded()).toEqual([0, 1, 2]);

		expect(await (await em()).migratePersonas()).toMatchObject({ state: 'complete', moved: 0, recorded: 0 });
		expect((await keyringRecord()).entries).not.toHaveProperty(hashes[2]);
	});

	it('records, without rewriting, an entry an interrupted run wrote, and never brings back one removed before it was recorded', async () => {
		const manager = await em();
		// an earlier run wrote the entries of personas 0 and 1 and stopped before recording them
		const { personaKeyringEntry } = await import('@/lib/personas/personaMigration');
		const keys = await manager.exportVaultKeys();
		const written = [0, 1].map((index) => {
			const persona = derivePersona({ signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) }, index);
			try {
				return personaKeyringEntry(persona, index, { name: `Interrupted ${index}`, created_at: 5 }, { row: server.table('user_cards').get(hashes[index])!, verified: true })!;
			} finally {
				wipePersona(persona);
			}
		});
		await manager.saveSlotJson(KEYRING_SLOT, keyringPatch({ [hashes[0]]: written[0], [hashes[1]]: written[1] }));
		expect(await recorded()).toEqual([]);
		// the person removes persona 1's entry: a removal leaves no entry behind, so it records the index
		await manager.detachKeyringAccount(hashes[1]);
		expect(await recorded()).toEqual([1]);

		expect(await manager.migratePersonas()).toMatchObject({ state: 'complete', moved: 1, recorded: 2 });
		const { entries = {} } = await keyringRecord();
		expect(entries[hashes[0]]).toMatchObject({ label: 'Interrupted 0', added_at: 5 });
		expect(entries).not.toHaveProperty(hashes[1]);
		expect(entries[hashes[2]]).toMatchObject({ label: 'Side', persona: { index: 2 } });
		expect(await recorded()).toEqual([0, 1, 2]);
	});

	// Open decision (task-subaccounts-client.md § v1 migration names no rule for a
	// move written but not recorded): the persona list takes such a persona from
	// the legacy slot, the set walk from its keyring entry. Both are kept as they are.
	it('lists a moved entry not yet recorded from the legacy slot in the persona list, and from the keyring in the set walk', async () => {
		const manager = await em();
		// a run wrote persona 1's entry, renamed and shown, and stopped before recording it
		const { personaKeyringEntry } = await import('@/lib/personas/personaMigration');
		const keys = await manager.exportVaultKeys();
		const persona = derivePersona({ signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) }, 1);
		let entry;
		try {
			entry = personaKeyringEntry(persona, 1, { name: 'Renamed', created_at: 9 }, { row: server.table('user_cards').get(hashes[1])!, verified: true })!;
		} finally {
			wipePersona(persona);
		}
		await manager.saveSlotJson(KEYRING_SLOT, keyringPatch({ [hashes[1]]: entry }));
		expect(await recorded()).toEqual([]);

		const listed = (await (await personasOf()).load(), (await personasOf()).personas).find((p) => p.userHash === hashes[1]);
		const walked = (await manager.listSet()).nodes.find((n) => n.userHash === hashes[1]);
		expect({ name: listed?.name, hidden: !!listed?.hidden }).toEqual({ name: 'Home', hidden: true });
		expect({ name: walked?.name, hidden: !!walked?.hidden }).toEqual({ name: 'Renamed', hidden: false });
	});

	it('records nothing while User Storage has not confirmed the entries', async () => {
		const manager = await em();
		server.reject = (relation, row) => (relation === 'user_storage' && row.user_hash === A.hash
			? { status: 'error', error: 'validation_failed', details: { value_b64: ['is invalid'] }, permanent422: true } as never
			: null);
		await expect(manager.migratePersonas()).rejects.toThrow();
		server.reject = null;
		expect((await keyringRecord()).entries ?? {}).toEqual({});
		expect(await recorded()).toEqual([]);

		// Keep the retry from reaching the server during the reload. Without this,
		// the retry scheduler can deliver it before migration settles.
		const route = server.route;
		server.route = (url, init) => {
			if (url.endsWith('/ingest_each')) {
				const { mutations } = JSON.parse(String(init?.body));
				if (mutations.some((m: { syncMetadata: { relation: string } }) => m.syncMetadata.relation === 'user_storage')) {
					return new Response(null, { status: 503 });
				}
			}
			return route?.(url, init);
		};
		expect(await reload(A)).toMatchObject({ state: 'pending', moved: 3, recorded: 0 });
		expect(await recorded()).toEqual([]);
	});

	it('keeps a moved persona\'s index taken for a new persona', async () => {
		await (await em()).migratePersonas();
		// the legacy slot loses persona 1's listing; the keyring still holds it
		await (await em()).saveSlotJson(PERSONAS_SLOT, personasPatch({ 1: null } as never));
		const made = await (await personasOf()).create('Fourth');
		expect(made.index).toBe(3);
	});

	it('activates a moved persona from its keyring keys, with no legacy listing left', async () => {
		await (await em()).migratePersonas();
		await (await em()).saveSlotJson(PERSONAS_SLOT, personasPatch({ 1: null } as never));
		await A.app.store.activateSetIdentity(hashes[1]);
		expect(A.app.store.currentUserHash).toBe(hashes[1]);
		expect((A.app.store.currentUser as unknown as { user_hash: string }).user_hash).toBe(hashes[1]);
		// its own migration ran, with nothing to move
		expect(await (await em()).personaMigrationSettled()).toMatchObject({ state: 'none' });
	});

	it('exports a moved persona as an account with no lineage, and another account adds it as one', async () => {
		await (await em()).migratePersonas();
		const exported = await (await em()).exportKeyringAccount(hashes[0]);
		const v1 = await v1Persona(0);
		expect(exported.identity.user_hash).toBe(hashes[0]);
		expect(exported.keys).toEqual(v1.keys);
		expect(JSON.stringify(exported)).not.toMatch(/persona|index|parent|owner/);

		const B = newClient('Bob');
		await register(B);
		await (await import('@/store/keyring.store')).useKeyringStore().addFromBackup(JSON.parse(JSON.stringify(exported)));
		const added = (await keyringRecord()).entries![hashes[0]]!;
		expect(added).not.toHaveProperty('persona');
		expect(added.card.user_hash).toBe(hashes[0]);
		expect((await (await em()).listKeyring()).accounts.map((a) => a.userHash)).toEqual([hashes[0]]);
		expect(await recorded()).toEqual([]);
	});
});

/** Persona `index`'s keyring entry as a migration run builds it, from its published card. */
const movedEntry = async (index: number, listed: { name: string; created_at: number; hidden?: boolean }) => {
	const { personaKeyringEntry } = await import('@/lib/personas/personaMigration');
	const keys = await (await em()).exportVaultKeys();
	const persona = derivePersona({ signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) }, index);
	try {
		return personaKeyringEntry(persona, index, listed, { row: server.table('user_cards').get(hashes[index])!, verified: true })!;
	} finally {
		wipePersona(persona);
	}
};

/** A keyring entry of an account, as an import of its backup writes it: no lineage. */
const importedEntry = async (backup: BackupContents, label: string) => {
	const { cardOf, keysOf } = await import('@/lib/keyring/keyring');
	return { label, server: 'http://localhost', card: cardOf(backup.identity as never), keys: keysOf(backup.keys as never), added_at: 11 };
};

/** Another account's backup, registered on its own device; then A signs in again. */
const otherAccount = async (name: string) => {
	const other = newClient(name);
	await register(other);
	const backup = JSON.parse(JSON.stringify(await other.app.store.exportBackup())) as BackupContents;
	return { other, backup };
};

describe('the keyring as the source of a persona once its move is confirmed', () => {
	const listed = async () => (await (await em() as unknown as { loadPersonas(): Promise<{ personas: { index: number; userHash: string; name: string; hidden?: boolean }[] }> }).loadPersonas())
		.personas.map((p) => [p.index, p.name, p.hidden ?? false]).sort((a, b) => Number(a[0]) - Number(b[0]));

	it('renames and hides a moved persona in its keyring entry only, and keeps it so across a reload', async () => {
		expect(await (await em()).migratePersonas()).toMatchObject({ state: 'complete', moved: 3, recorded: 3 });
		const before = legacyOnServer();
		const personas = await personasOf();
		await personas.load();
		await personas.rename(hashes[0], 'Office');
		await personas.setHidden(hashes[1], false);
		await personas.setHidden(hashes[2], true);
		expect(legacyOnServer()).toEqual(before);
		const { entries = {} } = await keyringRecord();
		expect(entries[hashes[0]]).toMatchObject({ label: 'Office', persona: { index: 0 } });
		expect(entries[hashes[1]]?.persona).toEqual({ index: 1 });
		expect(entries[hashes[2]]?.persona).toEqual({ index: 2, hidden: true });

		expect(await reload(A)).toMatchObject({ moved: 0, recorded: 0 });
		expect(await listed()).toEqual([[0, 'Office', false], [1, 'Home', false], [2, 'Side', true]]);
		expect(legacyOnServer()).toEqual(before);
	});

	it('never lets an older client\'s legacy listing override a moved persona\'s name or visibility', async () => {
		await (await em()).migratePersonas();
		// a client from before the move writes the legacy slot as it knows it
		await (await em()).saveSlotJson(PERSONAS_SLOT, personasPatch({ 0: { name: 'Stale', created_at: 1, hidden: true }, 1: { name: 'Stale too', created_at: 2 } }));
		expect(await listed()).toEqual([[0, 'Work', false], [1, 'Home', true], [2, 'Side', false]]);
		expect(await reload(A)).toMatchObject({ moved: 0, recorded: 0 });
		expect(await listed()).toEqual([[0, 'Work', false], [1, 'Home', true], [2, 'Side', false]]);
	});

	it('keeps the legacy slot the list of a persona whose move is not confirmed yet', async () => {
		// no move has run: the legacy slot is the list, and a rename writes it
		const before = legacyOnServer();
		const personas = await personasOf();
		await personas.load();
		await personas.rename(hashes[0], 'Office');
		expect(legacyOnServer().writes).toBe(before.writes + 1);
		expect(await listed()).toEqual([[0, 'Office', false], [1, 'Home', true], [2, 'Side', false]]);
	});

	// Interruption points: (1) the keyring write of the entries lands, then the run stops before
	// the moves are recorded; (2) a card read the server does not answer leaves one persona unmoved.
	it('retries an interrupted move to completion, and writes the legacy slot at no point of it', async () => {
		const before = legacyOnServer();
		const manager = await em();
		unanswered.add(hashes[2]);
		const original = manager.saveSlotJson.bind(manager);
		const spy = vi.spyOn(manager, 'saveSlotJson').mockImplementation(async (name: string, patch: unknown) => {
			// the write that records the moves: the run stops here, once
			const { entries = {}, [PERSONA_MIGRATION]: moves } = patch as { entries?: object; [PERSONA_MIGRATION]?: object };
			if (name === KEYRING_SLOT && moves && Object.keys(moves).length && !Object.keys(entries).length) {
				spy.mockRestore();
				throw new Error('the tab closed');
			}
			return original(name, patch);
		});
		await expect(manager.migratePersonas()).rejects.toThrow('the tab closed');
		spy.mockRestore();
		expect(await recorded()).toEqual([]);
		expect(Object.keys((await keyringRecord()).entries ?? {}).sort()).toEqual([hashes[0], hashes[1]].sort());

		unanswered.clear();
		expect(await reload(A)).toMatchObject({ state: 'complete', moved: 1, recorded: 3 });
		expect(await recorded()).toEqual([0, 1, 2]);
		const personas = await personasOf();
		await personas.load();
		await personas.rename(hashes[2], 'Weekend');
		expect(await listed()).toEqual([[0, 'Work', false], [1, 'Home', true], [2, 'Weekend', false]]);
		expect(legacyOnServer()).toEqual(before);
	});
});

describe('v1 personas recovered from their cards', () => {
	it('go into the keyring, recorded as moved, never into a legacy slot', async () => {
		// Bob, whose v1 personas' cards are published and whose slots list none
		const B = newClient('Bob');
		await register(B);
		const manager = await em();
		const keys = await manager.exportVaultKeys();
		const parent = { signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) };
		for (const [index, name] of ['Work', 'Home'].entries()) {
			const persona = derivePersona(parent, index);
			try {
				const row = signedUserCard({ ...persona, cardName: name }, 1_700_000_000 + index, name);
				server.table('user_cards').set(row.user_hash, row);
			} finally {
				wipePersona(persona);
			}
		}
		const bobHashes = [0, 1].map((i) => manager.personaUserHash(i));
		const loaded = await (await em() as unknown as { loadPersonas(): Promise<{ state: string; personas: { index: number; version: number; name: string }[] }> }).loadPersonas();
		expect(loaded.state).toBe('recovered');
		expect(loaded.personas.map((p) => [p.index, p.version, p.name])).toEqual([[0, 1, 'Work'], [1, 1, 'Home']]);
		const record = await keyringRecord();
		expect(record.entries?.[bobHashes[0]]).toMatchObject({ label: 'Work', persona: { index: 0 } });
		expect(record.entries?.[bobHashes[1]]).toMatchObject({ label: 'Home', persona: { index: 1 } });
		expect(record[PERSONA_MIGRATION]).toEqual({ 0: bobHashes[0], 1: bobHashes[1] });
		expect(await manager.loadSlotJson(PERSONAS_SLOT)).toBeNull();
		expect(server.posts.filter(({ relation, row }) => relation === 'user_storage' && row.user_hash === B.hash).length).toBeGreaterThan(0);
		// the next list is read from the keyring: nothing scanned or written again
		const writes = server.posts.length;
		expect((await (await em() as unknown as { loadPersonas(): Promise<{ state: string }> }).loadPersonas()).state).toBe('listed');
		expect(server.posts.length).toBe(writes);
	});
});

describe('a keyring the server lost while the vault copy kept only the records of moved personas', () => {
	it('writes the v1 records back as they were, keeps the newer state another device wrote, brings back no removed entry, and leaves the v2 persona at the same index usable', async () => {
		const manager = await em();
		const backupA = JSON.parse(JSON.stringify(await A.app.store.exportBackup())) as BackupContents;
		const rowsBefore = new Set(server.table('user_storage').keys());
		expect(await manager.migratePersonas()).toMatchObject({ state: 'complete', moved: 3, recorded: 3 });
		const made = [...server.table('user_storage').keys()].filter((k) => !rowsBefore.has(k));
		expect(made).toHaveLength(1);
		const keyringRow = made[0];
		// the moved personas' entries are removed again; the records of their moves stay
		await manager.saveSlotJson(KEYRING_SLOT, keyringPatch({ [hashes[0]]: null, [hashes[1]]: null, [hashes[2]]: null }));
		const kept = await keyringRecord();
		expect(kept[PERSONA_MIGRATION]).toEqual({ 0: hashes[0], 1: hashes[1], 2: hashes[2] });
		expect(Object.values(kept.entries ?? {}).filter(Boolean)).toEqual([]);

		// the server loses the keyring row
		server.table('user_storage').delete(keyringRow);
		// Alice's phone then writes newer state into the keyring it finds missing: a v2 persona at
		// index 0, and a record of index 2. Its own move of the v1 personas cannot read their cards.
		for (const h of hashes) unanswered.add(h);
		const phone = newClient('Alice phone');
		await startApp(phone);
		await phone.app.store.importBackup(backupA, { lock: 'legacy' } as never);
		phone.hash = A.hash;
		await (await em()).personaMigrationSettled();
		const keys = await (await em()).exportVaultKeys();
		const v2 = derivePersonaV2({ signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) }, 0);
		const card = signedUserCard({ ...v2, cardName: 'Theirs' }, 1_700_000_100, 'Theirs');
		server.table('user_cards').set(card.user_hash, card);
		const { personaKeyringEntry } = await import('@/lib/personas/personaMigration');
		const theirs = personaKeyringEntry(v2, 0, { name: 'Theirs', created_at: 5 }, { row: card, verified: true }, 2)!;
		wipePersonaV2(v2);
		const elsewhere = 'u_' + '9'.repeat(128);
		await (await em()).saveSlotJson(KEYRING_SLOT, { ...keyringPatch({ [card.user_hash]: theirs as never }), $keyed: ['entries', PERSONA_MIGRATION], [PERSONA_MIGRATION]: { 2: elsewhere } });
		expect((await keyringRecord())[PERSONA_MIGRATION]).toEqual({ 2: elsewhere });
		unanswered.clear();

		// Alice signs in again on her laptop, its copy holding only the records
		await reload(A);
		await (await em() as unknown as { keyringCopySettled(): Promise<unknown> }).keyringCopySettled();
		const record = await keyringRecord();
		expect(record[PERSONA_MIGRATION]).toEqual({ 0: hashes[0], 1: hashes[1], 2: elsewhere });
		expect(record.entries?.[card.user_hash]).toMatchObject({ label: 'Theirs', persona: { index: 0, version: 2 } });
		for (const h of hashes) expect(record.entries?.[h] ?? null).toBeNull();

		// the v2 persona at index 0 is still listed and opens; a new persona skips the recorded
		// indexes (one index space: #runPersonaCreation reserves what the keyring records)
		const nodes = (await (await em()).listSet()).nodes;
		expect(nodes.some((n) => n.userHash === card.user_hash)).toBe(true);
		const created = await (await em() as unknown as { createPersona(name: string): Promise<{ index: number; version: number }> }).createPersona('New');
		expect(created).toMatchObject({ index: 3, version: 2 });
		await A.app.store.activatePersona(0, 'Theirs', 2 as never);
		expect(A.app.store.currentUserHash).toBe(card.user_hash);
	});
});

describe('a moved v1 persona whose keyring entry is gone while the legacy slot still lists it', () => {
	type Loaded = { state: string; personas: { index: number; version: number; userHash: string; name: string }[] };
	const loadPersonas = async () => (await em() as unknown as { loadPersonas(): Promise<Loaded> }).loadPersonas();
	const listedHashes = async () => (await loadPersonas()).personas.map((p) => p.userHash).sort();
	/** Moves the three personas, then runs `change` on the keyring; returns the keyring row's server key. */
	const movedThen = async (change: () => Promise<unknown>) => {
		const before = new Set(server.table('user_storage').keys());
		expect(await (await em()).migratePersonas()).toMatchObject({ state: 'complete', moved: 3 });
		const made = [...server.table('user_storage').keys()].filter((k) => !before.has(k));
		expect(made).toHaveLength(1);
		await change();
		return made[0];
	};
	const save = async (patch: unknown) => (await em()).saveSlotJson(KEYRING_SLOT, patch);
	const v1Entry = async (index: number, lineage: number) => {
		const keys = await (await em()).exportVaultKeys();
		const persona = derivePersona({ signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) }, index);
		try {
			const { personaKeyringEntry } = await import('@/lib/personas/personaMigration');
			return personaKeyringEntry(persona, lineage, { name: 'Work', created_at: 1 }, { row: server.table('user_cards').get(hashes[index])!, verified: true }, 1)!;
		} finally {
			wipePersona(persona);
		}
	};

	it.each([
		['its entry removed', false, () => save(keyringPatch({ [hashes[0]]: null }))],
		['its entry detached, with a tombstone', false, () => save({ $keyed: ['entries', 'detached'], entries: { [hashes[0]]: null }, detached: { [hashes[0]]: { detached_at: Math.floor(Date.now() / 1000) } } })],
		['its entry removed and the index recorded for another user_hash', true, async () => {
			await save(keyringPatch({ [hashes[0]]: null }));
			await save({ $keyed: [PERSONA_MIGRATION], [PERSONA_MIGRATION]: { 0: 'u_' + '9'.repeat(128) } });
		}],
		['its entry replaced by one whose lineage is damaged', true, async () => save(keyringPatch({ [hashes[0]]: await v1Entry(0, 1) as never }))],
	])('%s: listed after a reload is %s', async (_, listed, change) => {
		await movedThen(change);
		await reload(A);
		const loaded = await loadPersonas();
		expect(loaded.state).toBe('listed');
		expect(loaded.personas.map((p) => p.userHash).includes(hashes[0])).toBe(listed);
		// the other moved personas stay, from the keyring
		expect(loaded.personas.map((p) => p.userHash)).toEqual(expect.arrayContaining([hashes[1], hashes[2]]));
	});

	it('is not listed, while a persona never moved, a v2 persona at its index and the reservation of its index stay', async () => {
		// a v1 persona the slot lists whose card is not published: never moved
		await (await em()).saveSlotJson(PERSONAS_SLOT, personasPatch({ 3: { name: 'Unmoved', created_at: 4 } }));
		await movedThen(() => save(keyringPatch({ [hashes[0]]: null })));
		// a v2 persona at index 0, kept in the keyring
		const keys = await (await em()).exportVaultKeys();
		const v2 = derivePersonaV2({ signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) }, 0);
		const card = signedUserCard({ ...v2, cardName: 'Theirs' }, 1_700_000_100, 'Theirs');
		server.table('user_cards').set(card.user_hash, card);
		const { personaKeyringEntry } = await import('@/lib/personas/personaMigration');
		const theirs = personaKeyringEntry(v2, 0, { name: 'Theirs', created_at: 5 }, { row: card, verified: true }, 2)!;
		wipePersonaV2(v2);
		await save(keyringPatch({ [card.user_hash]: theirs as never }));

		await reload(A);
		const unmoved = (await em()).personaUserHash(3);
		expect(await listedHashes()).toEqual([hashes[1], hashes[2], unmoved, card.user_hash].sort());
		expect((await keyringRecord())[PERSONA_MIGRATION]?.[0]).toBe(hashes[0]);
		// a new persona skips the recorded index 0, as it skips 1–3
		const created = await (await em() as unknown as { createPersona(name: string): Promise<{ index: number }> }).createPersona('New');
		expect(created.index).toBe(4);
		await A.app.store.activatePersona(0, 'Theirs', 2 as never);
		expect(A.app.store.currentUserHash).toBe(card.user_hash);
	});

	// On a device that holds no copy of the keyring row (Alice's phone, restored from her file; its own
	// move of the v1 personas cannot read their cards), a keyring the server cannot prove is read as before.
	it.each([
		['lost from the server: the legacy slot lists the persona', 'lost'],
		['not verifying on the server: nothing is listed', 'unverified'],
	])('a keyring %s', async (_, how) => {
		const backupA = JSON.parse(JSON.stringify(await A.app.store.exportBackup())) as BackupContents;
		const keyringRow = await movedThen(() => save(keyringPatch({ [hashes[0]]: null })));
		const row = server.table('user_storage').get(keyringRow)!;
		if (how === 'lost') {
			server.table('user_storage').delete(keyringRow);
		} else {
			const sign = row.sign_b64 as string;
			server.table('user_storage').set(keyringRow, { ...row, sign_b64: (sign[0] === 'A' ? 'B' : 'A') + sign.slice(1) });
		}
		for (const h of hashes) unanswered.add(h);
		const phone = newClient('Alice phone');
		await startApp(phone);
		await phone.app.store.importBackup(backupA, { lock: 'legacy' } as never);
		await (await em()).personaMigrationSettled();
		const loaded = await loadPersonas();
		if (how === 'lost') expect(loaded.personas.map((p) => p.userHash)).toContain(hashes[0]);
		else expect(loaded).toMatchObject({ state: 'unavailable', personas: [] });
	});
});

describe('a moved v1 persona removed or detached since, in the set and in every way to open it', () => {
	const save = async (patch: unknown) => (await em()).saveSlotJson(KEYRING_SLOT, patch);
	const setHashes = async () => (await (await em()).listSet()).nodes.map((n) => n.userHash);
	const registryOf = (client: Client) => JSON.stringify(client.vault.raw.get('pq-vaults-registry'));
	/** Publishes `client`'s current account's v1 persona `index` card under `name`; returns its user_hash. */
	const publishV1 = async (index: number, name: string) => {
		const keys = await (await em()).exportVaultKeys();
		const persona = derivePersona({ signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) }, index);
		try {
			const row = signedUserCard({ ...persona, cardName: name }, 1_700_000_000 + index, name);
			server.table('user_cards').set(row.user_hash, row);
			return row.user_hash as string;
		} finally {
			wipePersona(persona);
		}
	};
	/** A v2 persona at `index` of the current account, its card published and its entry kept. */
	const keptV2 = async (index: number, name: string) => {
		const keys = await (await em()).exportVaultKeys();
		const v2 = derivePersonaV2({ signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) }, index);
		const card = signedUserCard({ ...v2, cardName: name }, 1_700_000_100, name);
		server.table('user_cards').set(card.user_hash, card);
		const { personaKeyringEntry } = await import('@/lib/personas/personaMigration');
		const entry = personaKeyringEntry(v2, index, { name, created_at: 5 }, { row: card, verified: true }, 2)!;
		wipePersonaV2(v2);
		await save(keyringPatch({ [card.user_hash]: entry as never }));
		return card.user_hash as string;
	};

	it.each([
		['removed', () => save(keyringPatch({ [hashes[0]]: null }))],
		['detached', () => save({ $keyed: ['entries', 'detached'], entries: { [hashes[0]]: null }, detached: { [hashes[0]]: { detached_at: Math.floor(Date.now() / 1000) } } })],
	])('%s: left out of the set and refused, a stale selection included, the session unchanged; a v2 persona at its index, one never moved and the recorded index stay', async (_, change) => {
		expect(await (await em()).migratePersonas()).toMatchObject({ state: 'complete', moved: 3 });
		// persona 3: listed by the legacy slot, its card published after the move ran, never moved
		const unmoved = await publishV1(3, 'Unmoved');
		await (await em()).saveSlotJson(PERSONAS_SLOT, personasPatch({ 3: { name: 'Unmoved', created_at: 4 } }));
		const v2 = await keptV2(0, 'Theirs');
		// the switcher lists Work: a selection held from here goes stale
		expect(await setHashes()).toContain(hashes[0]);
		await change();

		expect(await setHashes()).toEqual(expect.arrayContaining([A.hash, v2, unmoved, hashes[1], hashes[2]]));
		expect(await setHashes()).not.toContain(hashes[0]);
		const registry = registryOf(A);
		const markers = (await keyringRecord())[PERSONA_MIGRATION];
		await expect(A.app.store.activateSetIdentity(hashes[0])).rejects.toMatchObject({ name: 'KeyringRefusedError', code: 'unavailable' });
		expect(A.app.store.currentUserHash).toBe(A.hash);
		await expect(A.app.store.activatePersona(0, 'Work', 1)).rejects.toMatchObject({ name: 'KeyringRefusedError', code: 'unavailable' });
		expect(A.app.store.currentUserHash).toBe(A.hash);
		await expect(A.app.store.activateKeyringAccount(hashes[0])).rejects.toMatchObject({ name: 'KeyringRefusedError' });
		expect(A.app.store.currentUserHash).toBe(A.hash);
		expect(registryOf(A)).toBe(registry);
		expect((await keyringRecord())[PERSONA_MIGRATION]).toEqual(markers);

		// the v2 persona at index 0 opens; from it, the removed one is refused directly too
		await A.app.store.activateSetIdentity(v2);
		expect(A.app.store.currentUserHash).toBe(v2);
		await expect(A.app.store.activatePersona(0, 'Work', 1)).rejects.toMatchObject({ name: 'KeyringRefusedError', code: 'unavailable' });
		expect(A.app.store.currentUserHash).toBe(v2);
		// the persona never moved opens
		await A.app.store.activatePersona(3, 'Unmoved', 1);
		expect(A.app.store.currentUserHash).toBe(unmoved);
		// a new persona skips the recorded index 0, as it skips 1–3
		await A.app.store.activateSetIdentity(A.hash);
		expect(await (await em() as unknown as { createPersona(name: string): Promise<{ index: number }> }).createPersona('New')).toMatchObject({ index: 4 });
		expect(registryOf(A)).toBe(registry);
	});

	it('is judged by the keyring of the persona\'s own owner: Bob\'s ended persona is left out, his persona never moved stays though Alice records that index', async () => {
		// Bob: persona 1 moved, then removed; persona 0 listed by his legacy slot only (no card)
		const B = newClient('Bob');
		await register(B);
		const bobMoved = await publishV1(1, 'Bob home');
		await (await em()).saveSlotJson(PERSONAS_SLOT, personasPatch({ 0: { name: 'Bob work', created_at: 1 }, 1: { name: 'Bob home', created_at: 2 } }));
		expect(await (await em()).migratePersonas()).toMatchObject({ moved: 1 });
		const bobUnmoved = (await em()).personaUserHash(0);
		await save(keyringPatch({ [bobMoved]: null }));
		const backupB = JSON.parse(JSON.stringify(await B.app.store.exportBackup())) as BackupContents;

		// Alice: her personas moved, persona 0 removed; Bob added to her keyring
		await startApp(A);
		await A.app.store.login(A.hash);
		await (await em()).personaMigrationSettled();
		expect((await keyringRecord())[PERSONA_MIGRATION]).toEqual({ 0: hashes[0], 1: hashes[1], 2: hashes[2] });
		await save(keyringPatch({ [hashes[0]]: null }));
		await (await import('@/store/keyring.store')).useKeyringStore().addFromBackup(backupB);

		const set = await setHashes();
		expect(set).toEqual(expect.arrayContaining([A.hash, hashes[1], hashes[2], B.hash, bobUnmoved]));
		expect(set).not.toContain(hashes[0]);
		expect(set).not.toContain(bobMoved);
		await expect(A.app.store.activateSetIdentity(bobMoved)).rejects.toMatchObject({ name: 'KeyringRefusedError', code: 'unavailable' });
		expect(A.app.store.currentUserHash).toBe(A.hash);
	});
});

describe('a direct v1 activation, by what the master\'s keyring proves', () => {
	const save = async (patch: unknown) => (await em()).saveSlotJson(KEYRING_SLOT, patch);
	const registryOf = (client: Client) => JSON.stringify(client.vault.raw.get('pq-vaults-registry'));
	const settled = async () => (await em() as unknown as { keyringCopySettled(): Promise<{ state: string }> }).keyringCopySettled();
	/** Moves the three personas and removes persona 0's entry; returns the keyring row's server key. */
	const movedAndRemoved = async () => {
		const before = new Set(server.table('user_storage').keys());
		expect(await (await em()).migratePersonas()).toMatchObject({ state: 'complete', moved: 3 });
		const made = [...server.table('user_storage').keys()].filter((k) => !before.has(k));
		expect(made).toHaveLength(1);
		await save(keyringPatch({ [hashes[0]]: null }));
		return made[0];
	};
	const refused = { name: 'KeyringRefusedError', code: 'unavailable' };
	/** The server loses keyring row `keyringRow`, and the laptop its own stored row of it: only the vault copy keeps the records. */
	const lose = async (keyringRow: string) => {
		server.table('user_storage').delete(keyringRow);
		const [, uuid] = keyringRow.split('|');
		const { kvDelete } = await import('@/lib/data/localStore');
		const { localSlotKey } = await import('@/lib/data/userStorageBase');
		await kvDelete(localSlotKey(A.hash, uuid));
	};
	/** Holds Alice's next read of her vault's keyring copy — the sign-in's reconciliation reads it — until `release`. */
	const holdCopyRead = () => {
		const card = (A.vault.raw.get('pq-vaults-registry') as Array<{ user_hash: string; vaultId: string }>).find((c) => c.user_hash === A.hash)!;
		const vault = A.vault.vaults.get(card.vaultId)!;
		const get = vault.get.bind(vault);
		let reached!: () => void;
		let release!: () => void;
		const reading = new Promise<void>((resolve) => { reached = resolve; });
		const gate = new Promise<void>((resolve) => { release = resolve; });
		let held = false;
		vault.get = async (k: string) => {
			if (k === 'keyring_copy' && !held) {
				held = true;
				reached();
				await gate;
			}
			return get(k);
		};
		return { reading, release };
	};

	it('refuses while the keyring row does not verify and this device holds no copy of it, though the persona\'s card verifies', async () => {
		const backupA = JSON.parse(JSON.stringify(await A.app.store.exportBackup())) as BackupContents;
		const keyringRow = await movedAndRemoved();
		const row = server.table('user_storage').get(keyringRow)!;
		const sign = row.sign_b64 as string;
		server.table('user_storage').set(keyringRow, { ...row, sign_b64: (sign[0] === 'A' ? 'B' : 'A') + sign.slice(1) });
		// Alice's phone, restored from her file: its own move cannot read the cards
		for (const h of hashes) unanswered.add(h);
		const phone = newClient('Alice phone');
		await startApp(phone);
		await phone.app.store.importBackup(backupA, { lock: 'legacy' } as never);
		await (await em()).personaMigrationSettled();
		await settled();
		// the cards answer again: persona 0's verifies
		unanswered.clear();
		const registry = registryOf(phone);
		await expect(phone.app.store.activatePersona(0, 'Work', 1)).rejects.toMatchObject(refused);
		expect(phone.app.store.currentUserHash).toBe(A.hash);
		expect(registryOf(phone)).toBe(registry);
	});

	it('waits for the sign-in\'s write-back of a lost keyring row, then refuses the persona whose move it ended, the session unchanged', async () => {
		await lose(await movedAndRemoved());
		// the sign-in's reconciliation is held where it reads the vault copy
		const { reading, release } = holdCopyRead();
		await startApp(A);
		await A.app.store.login(A.hash);
		await reading;

		const registry = registryOf(A);
		let done = false;
		const attempt = A.app.store.activatePersona(0, 'Work', 1).finally(() => { done = true; });
		attempt.catch(() => {});
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(done).toBe(false);
		release();
		await expect(attempt).rejects.toMatchObject(refused);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		expect(registryOf(A)).toBe(registry);
		expect(await settled()).toMatchObject({ state: 'complete' });
		expect((await keyringRecord())[PERSONA_MIGRATION]).toEqual({ 0: hashes[0], 1: hashes[1], 2: hashes[2] });
		// a moved persona still in the keyring opens
		await A.app.store.activatePersona(1, 'Home', 1);
		expect(A.app.store.currentUserHash).toBe(hashes[1]);
	});

	it('opens a v1 persona never moved once the keyring is proven absent and the sign-in has settled', async () => {
		// the sign-in's move cannot read the cards, so it moves nothing
		for (const h of hashes) unanswered.add(h);
		await reload(A);
		await settled();
		unanswered.clear();
		expect(await keyringRecord()).toEqual({});
		await A.app.store.activatePersona(1, 'Home', 1);
		expect(A.app.store.currentUserHash).toBe(hashes[1]);
	});

	it('(a) a set selection waits for the sign-in\'s write-back too: the ended persona is refused and not listed, the session unchanged', async () => {
		await lose(await movedAndRemoved());
		const { reading, release } = holdCopyRead();
		await startApp(A);
		await A.app.store.login(A.hash);
		await reading;

		const registry = registryOf(A);
		const attempt = A.app.store.activateSetIdentity(hashes[0]);
		attempt.catch(() => {});
		// the switcher's listing, asked for in the same window
		const listing = (await em()).listSet();
		release();
		await expect(attempt).rejects.toMatchObject(refused);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		expect(registryOf(A)).toBe(registry);
		const listed = (await listing).nodes.map((n) => n.userHash);
		expect(listed).not.toContain(hashes[0]);
		expect(listed).toEqual(expect.arrayContaining([hashes[1], hashes[2]]));
		expect((await keyringRecord())[PERSONA_MIGRATION]).toEqual({ 0: hashes[0], 1: hashes[1], 2: hashes[2] });
	});

	it('(a) after a sign-in whose write-back could not run, an absent keyring proves nothing: the ended persona is refused in every way, the session unchanged', async () => {
		await lose(await movedAndRemoved());
		// the sign-in finds the server unreachable: its reconciliation settles unavailable, nothing written back
		net.mode = 'offline';
		await startApp(A);
		await A.app.store.login(A.hash);
		expect(await settled()).toMatchObject({ state: 'unavailable' });
		// the server answers again, holding no keyring row
		net.mode = 'online';
		const registry = registryOf(A);
		await expect(A.app.store.activateSetIdentity(hashes[0])).rejects.toMatchObject(refused);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		await expect(A.app.store.activatePersona(0, 'Work', 1)).rejects.toMatchObject(refused);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		expect(registryOf(A)).toBe(registry);
		expect((await (await em()).listSet()).nodes.map((n) => n.userHash)).not.toContain(hashes[0]);
	});

	it('(b, c) with the write-back still queued, sees this device\'s queued row and refuses the ended persona; once it lands, a moved and a never-moved persona open', async () => {
		const keyringRow = await movedAndRemoved();
		await lose(keyringRow);
		// persona 3: listed by the legacy slot, its card published; the sign-in's move cannot read it, so it stays unmoved
		const keys = await (await em()).exportVaultKeys();
		const p3 = derivePersona({ signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) }, 3);
		const row3 = signedUserCard({ ...p3, cardName: 'Unmoved' }, 1_700_000_003, 'Unmoved');
		wipePersona(p3);
		server.table('user_cards').set(row3.user_hash, row3);
		await (await em()).saveSlotJson(PERSONAS_SLOT, personasPatch({ 3: { name: 'Unmoved', created_at: 4 } }));
		unanswered.add(row3.user_hash);
		// the server takes no writes: the sign-in's write-back stays queued
		writesDown = true;
		await reload(A);
		expect(await settled()).toMatchObject({ state: 'pending' });
		// the server still holds no keyring row: only this device's queued one has the records
		expect(server.table('user_storage').has(keyringRow)).toBe(false);
		unanswered.clear();

		const registry = registryOf(A);
		await expect(A.app.store.activatePersona(0, 'Work', 1)).rejects.toMatchObject(refused);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		await expect(A.app.store.activateSetIdentity(hashes[0])).rejects.toMatchObject(refused);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		expect(registryOf(A)).toBe(registry);

		// the write-back lands
		writesDown = false;
		const outbox = A.app.outbox as unknown as { pendingEntries(userHash: string): Promise<unknown[]> };
		await vi.waitFor(async () => expect(await outbox.pendingEntries(A.hash)).toEqual([]), { timeout: 30_000, interval: 100 });
		expect((await keyringRecord())[PERSONA_MIGRATION]).toEqual({ 0: hashes[0], 1: hashes[1], 2: hashes[2] });
		await expect(A.app.store.activatePersona(0, 'Work', 1)).rejects.toMatchObject(refused);
		expect(A.app.store.currentUserHash).toBe(A.hash);
		await A.app.store.activatePersona(1, 'Home', 1);
		expect(A.app.store.currentUserHash).toBe(hashes[1]);
		await A.app.store.activatePersona(3, 'Unmoved', 1);
		expect(A.app.store.currentUserHash).toBe(row3.user_hash);
	});
});

describe('a migration run racing other keyring writes', () => {
	it('keeps an entry written while it waited for a card, with its label and hidden state, and a removal recorded meanwhile', async () => {
		const manager = await em();
		const held = holdCardRead(hashes[1]);
		const running = manager.migratePersonas();
		await held.waiting;

		// while persona 1's card read is held: another writer moves persona 1 with
		// a newer label and shown, and moves persona 2 and removes it again
		await manager.saveSlotJson(KEYRING_SLOT, keyringPatch({ [hashes[1]]: await movedEntry(1, { name: 'Newer', created_at: 9 }) }));
		await manager.saveSlotJson(KEYRING_SLOT, keyringPatch({ [hashes[2]]: await movedEntry(2, { name: 'Side', created_at: 9 }) }));
		await manager.saveSlotJson(KEYRING_SLOT, keyringPatch({ [hashes[2]]: null }, { 2: hashes[2] }));
		held.release();

		expect(await running).toMatchObject({ state: 'complete' });
		const { entries = {} } = await keyringRecord();
		expect(entries[hashes[1]]).toMatchObject({ label: 'Newer', added_at: 9, persona: { index: 1 } });
		expect(entries[hashes[1]]?.persona).not.toHaveProperty('hidden');
		expect(entries).not.toHaveProperty(hashes[2]);
		expect(entries[hashes[0]]).toMatchObject({ label: 'Work', persona: { index: 0 } });
		expect(await recorded()).toEqual([0, 1, 2]);
	});

	it('writes a patch that keeps a newer entry and a recorded removal on whatever base it is built or retried on', async () => {
		const { mergeJsonPatch, stripPatchDirectives } = await import('@/lib/data/storageIntent');
		const manager = await em();
		const patches: Record<string, unknown>[] = [];
		const save = manager.saveSlotJson.bind(manager);
		vi.spyOn(manager, 'saveSlotJson').mockImplementation(async (name, patch) => {
			if (name === KEYRING_SLOT) patches.push(JSON.parse(JSON.stringify(patch)));
			return save(name, patch);
		});
		await manager.migratePersonas();
		vi.restoreAllMocks();
		const write = patches.find((p) => Object.keys((p as { entries?: object }).entries ?? {}).length === 3)!;
		expect(write).toBeDefined();

		// the base a retry builds on, after a conflict: persona 1 moved by another writer, persona 2 removed and recorded
		const newer = await movedEntry(1, { name: 'Newest', created_at: 12 });
		const later = { entries: { [hashes[1]]: newer }, [PERSONA_MIGRATION]: { 2: hashes[2] } };
		const merged = stripPatchDirectives(mergeJsonPatch(later, write)) as { entries: Record<string, Entry> };
		expect(merged.entries[hashes[1]]).toEqual(newer);
		expect(merged.entries).not.toHaveProperty(hashes[2]);
		expect(merged.entries[hashes[0]]).toMatchObject({ label: 'Work' });
		expect(merged).not.toHaveProperty('$insertOnly');

		// coalesced with a pending write that names the same entry, the pending one stays
		const pending = keyringPatch({ [hashes[1]]: newer as never });
		expect((stripPatchDirectives(mergeJsonPatch(mergeJsonPatch(pending, write), {})) as { entries: Record<string, Entry> }).entries[hashes[1]]).toEqual(newer);
		// a later plain write after it replaces the migration's entry
		const relabelled = { ...newer, label: 'Relabelled' };
		const coalesced = mergeJsonPatch(write, keyringPatch({ [hashes[1]]: relabelled as never }));
		expect((stripPatchDirectives(mergeJsonPatch(later, coalesced)) as { entries: Record<string, Entry> }).entries[hashes[1]]).toEqual(relabelled);
		// on an empty base it adds them all
		expect(Object.keys((stripPatchDirectives(mergeJsonPatch(null, write)) as { entries: object }).entries)).toHaveLength(3);
	});
});

describe('the keyring of a migrated persona', () => {
	it('is walked with the persona\'s stored keys: the persona listed once, an account it holds reachable and selectable, a backlink no cycle', async () => {
		const { other: B, backup: backupB } = await otherAccount('Bob');
		await reload(A);
		const masterBackup = JSON.parse(JSON.stringify(await A.app.store.exportBackup())) as BackupContents;
		expect((await keyringRecord()).entries?.[hashes[0]]).toMatchObject({ persona: { index: 0 } });

		// persona 0, active, holds Bob and a backlink to its master in its own keyring
		await A.app.store.activateSetIdentity(hashes[0]);
		expect(A.app.store.currentUserHash).toBe(hashes[0]);
		await (await em()).saveSlotJson(KEYRING_SLOT, keyringPatch({
			[B.hash]: await importedEntry(backupB, 'Bob') as never,
			[A.hash]: await importedEntry(masterBackup, 'Back to Alice') as never,
		}));
		await A.app.store.activateSetIdentity(A.hash);
		expect(A.app.store.currentUserHash).toBe(A.hash);

		const { nodes } = await (await em()).listSet();
		expect(nodes.map((n) => n.userHash)).toEqual([A.hash, ...hashes, B.hash]);
		expect(nodes.filter((n) => n.userHash === hashes[0])).toEqual([expect.objectContaining({ kind: 'persona', index: 0 })]);
		expect(nodes.find((n) => n.userHash === B.hash)).toMatchObject({ kind: 'account', owner: hashes[0], depth: 2 });

		await A.app.store.activateSetIdentity(B.hash);
		expect(A.app.store.currentUserHash).toBe(B.hash);
	});
});

describe('a keyring entry whose lineage index does not derive its user_hash', () => {
	it('is damaged: neither the set walk nor a direct activation opens it; an ordinary import still opens', async () => {
		const { other: B, backup: backupB } = await otherAccount('Bob');
		const { other: C, backup: backupC } = await otherAccount('Carol');
		await reload(A);
		const manager = await em();
		// Bob's entry claims to be A's persona 5, which derives another user_hash
		expect(manager.personaUserHash(5)).not.toBe(B.hash);
		await manager.saveSlotJson(KEYRING_SLOT, keyringPatch({ [B.hash]: { ...(await importedEntry(backupB, 'Bob')), persona: { index: 5 } } as never }));
		await (await import('@/store/keyring.store')).useKeyringStore().addFromBackup(backupC);

		const { nodes } = await manager.listSet();
		expect(nodes.find((n) => n.userHash === B.hash)).toMatchObject({ kind: 'account', damaged: expect.any(String) });
		expect(nodes.find((n) => n.userHash === C.hash)).not.toHaveProperty('damaged');
		const listed = (await manager.listKeyring()).accounts as { userHash: string; damaged?: string }[];
		expect(listed.find((a) => a.userHash === B.hash)?.damaged).toEqual(expect.any(String));

		await expect(A.app.store.activateSetIdentity(B.hash)).rejects.toThrow();
		await expect(manager.activateKeyringAccount(B.hash)).rejects.toMatchObject({ code: 'damaged' });
		expect(A.app.store.currentUserHash).toBe(A.hash);

		await A.app.store.activateKeyringAccount(C.hash);
		expect(A.app.store.currentUserHash).toBe(C.hash);
	});
});
