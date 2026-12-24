// @vitest-environment jsdom
// Personas (task-subaccounts-client.md § Personas): identities derived from
// the master's keys and an index. New ones are personas v2, kept in the
// master's keyring with their keys; v1 ones stay listed in its `personas` slot.
// A new persona's card is published proven by the persona, through the owner
// check derived cards pass; once active, a persona is an identity like any
// other (identityActivation.test.ts), and its slot can be rebuilt from its
// cards alone.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { derivePersonaV2, wipePersonaV2 } from '@buckitup/pq-client/personas';
import { KEYRING_SLOT, keyringPatch } from '@buckitup/pq-client/keyring';
import { signedUserCard } from '@buckitup/pq-client/derivedIdentity';
import { verifyUserCard } from '@buckitup/pq-client/verifyCard';
import { toBytes } from '@buckitup/pq-client/signature';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import type { BackupContents } from '@/lib/backupContents';

const { server, net, register, startApp, stopAll, newClient, proofIsValid } = harness;

// Each case registers an account and derives post-quantum keys for several
// identities: seconds alone, far more in a full parallel run.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('vue-router', () => ({ useRoute: () => ({ params: {}, query: {} }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const OWNER = 'u_' + 'e'.repeat(128);
let deviceAdmin: string | null = OWNER;
// Card reads of these hashes get no answer from the server.
const unanswered = new Set<string>();
// Every one-shot card read, by user_hash.
let cardReads: string[] = [];
// A card read of one of these hashes waits for its hold to be released, once.
const heldReads = new Map<string, Hold>();

/** A step held until `release`: `reached` once the operation waits on it. */
type Hold = { release: () => void; reached: () => boolean; wait: () => Promise<void>; arrive: () => void };
const holdOf = (): Hold => {
	let release!: () => void;
	let reached = false;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	return { release, reached: () => reached, arrive: () => { reached = true; }, wait: () => gate };
};
/** Holds the server's answer to the next read of `userHash`'s card. */
const holdCardRead = (userHash: string): Hold => {
	const hold = holdOf();
	heldReads.set(userHash, hold);
	return hold;
};
const settledOf = <T>(running: Promise<T>) => running.then((value) => ({ value, error: null }), (error: Error) => ({ value: null, error }));
/** SessionFencedError sets no name of its own, and each app start loads the class anew. */
const fencedName = (error: Error | null) => error?.constructor?.name ?? null;
const HELD = { timeout: 15_000, interval: 50 };

const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance();
const personasOf = async () => (await import('@/store/personas.store')).usePersonasStore();
type Store = Client['app']['store'];
const shown = (store: Store) => (store.currentUser as { user_hash?: string; name?: string } | null) ?? {};

/** The master's keys, as another device of the account holds them. */
const accountKeys = async () => {
	const keys = await (await em()).exportVaultKeys();
	return { signSkey: toBytes(keys.sign_skey), cryptSkey: toBytes(keys.crypt_skey) };
};
// New personas are v2: kept in the master's keyring, their hashes those of persona/v2.
/** Persona `index`'s card as another device of the account would publish it. */
const cardElsewhere = async (index: number, name: string) => {
	const persona = derivePersonaV2(await accountKeys(), index);
	try {
		return signedUserCard({ ...persona, cardName: name }, 1_700_000_000 + index, name);
	} finally {
		wipePersonaV2(persona);
	}
};
/** Persona `index`'s keyring entry as another device of the account would keep it, from its published card. */
const entryElsewhere = async (index: number, name: string) => {
	const { personaKeyringEntry } = await import('@/lib/personas/personaMigration');
	const persona = derivePersonaV2(await accountKeys(), index);
	try {
		return personaKeyringEntry(persona, index, { name, created_at: 5 }, { row: cardOf(persona.userHash)!, verified: true }, 2)!;
	} finally {
		wipePersonaV2(persona);
	}
};
const hashOf = async (index: number) => (await em()).personaUserHash(index, 2);
const cardOf = (userHash: string) => server.table('user_cards').get(userHash);
const proofsBy = (author: string) => server.proofs.filter((p) => p.author === author);
type PersonasSlot = { kind: 'found'; entries: Map<number, { name: string; created_at: number; hidden?: boolean }> } | { kind: 'absent' | 'unavailable' };
const personasSlot = async () => (await (await em()).readPersonasSlot()) as PersonasSlot;
type Kept = { label: string; persona?: { index: number; version?: number; hidden?: boolean } } | null;
const keptPersonas = async () => Object.values((((await (await em()).loadSlotJson(KEYRING_SLOT)) ?? {}) as { entries?: Record<string, Kept> }).entries ?? {})
	.filter((e): e is NonNullable<Kept> => !!e?.persona);
/** The indexes the legacy slot lists or the keyring keeps a persona under; the slot's state when neither holds any. */
const listedIndexes = async () => {
	const slot = await personasSlot();
	const kept = (await keptPersonas()).map((e) => e.persona!.index);
	if (slot.kind !== 'found' && !kept.length) return slot.kind;
	return [...new Set([...(slot.kind === 'found' ? slot.entries.keys() : []), ...kept])].sort((a, b) => a - b);
};

let A: Client;
beforeEach(async () => {
	server.reset();
	net.mode = 'online';
	deviceAdmin = OWNER;
	unanswered.clear();
	heldReads.clear();
	cardReads = [];
	server.route = async (url) => {
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: deviceAdmin ? { user_hash: deviceAdmin } : null });
		const where = /\/shapes\?table=user_cards&where=([^&]+)/.exec(url)?.[1];
		if (!where) return undefined;
		const hash = /user_hash='([^']+)'/.exec(decodeURIComponent(where))?.[1];
		if (hash) cardReads.push(hash);
		const held = hash ? heldReads.get(hash) : undefined;
		if (held && hash) {
			heldReads.delete(hash);
			held.arrive();
			await held.wait();
		}
		if (hash && unanswered.has(hash)) throw new TypeError('Failed to fetch');
		const row = hash ? server.table('user_cards').get(hash) : undefined;
		return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
	};
	A = newClient('Alice');
	await register(A);
});
afterEach(() => stopAll());

describe('creating a persona', () => {
	it('takes the lowest free index, publishes its card proven by the persona, and lists it', async () => {
		const personas = await personasOf();
		const work = await personas.create('Work');
		const home = await personas.create('Home');

		expect([work.index, home.index]).toEqual([0, 1]);
		expect(work).toMatchObject({ name: 'Work', card: 'published', resumed: false, userHash: await hashOf(0) });
		for (const p of [work, home]) {
			const card = cardOf(p.userHash)!;
			expect(card.name).toBe(p.name);
			expect(verifyUserCard(card).status).toBe('verified');
			// proven by the persona itself, never by the account
			expect(proofsBy(p.userHash).length).toBeGreaterThan(0);
			expect(proofsBy(p.userHash).every(proofIsValid)).toBe(true);
		}
		expect(server.posts.filter(({ relation, row }) => relation === 'user_cards' && row.user_hash === work.userHash).length).toBe(1);
		// a persona is a contact like any account, never one of a note's identities
		const { isNoteIdentity } = await import('@/lib/data/noteDialogs');
		expect(isNoteIdentity(work.userHash)).toBe(false);
		expect(await listedIndexes()).toEqual([0, 1]);
		expect(personas.visible.map((p) => p.name)).toEqual(['Work', 'Home']);
	});

	it('skips an index whose card the server holds though the slot does not list it', async () => {
		const personas = await personasOf();
		await personas.create('Work');
		// another device of the account published index 1 and has not listed it yet
		server.table('user_cards').set(await hashOf(1), await cardElsewhere(1, 'Elsewhere'));
		const created = await personas.create('Home');
		expect(created.index).toBe(2);
		expect(cardOf(await hashOf(1))?.name).toBe('Elsewhere');
		expect(await listedIndexes()).toEqual([0, 2]);
	});

	it('creates nothing when the server does not answer for an index it would take', async () => {
		unanswered.add(await hashOf(0));
		await expect((await personasOf()).create('Work')).rejects.toThrow(/needs the server/);
		expect(cardOf(await hashOf(1))).toBeUndefined();
		expect(await listedIndexes()).toBe('absent');
	});

	it('gives two creations at once on this device two indexes', async () => {
		const personas = await personasOf();
		const [one, two] = await Promise.all([personas.create('One'), personas.create('Two')]);
		expect(new Set([one.index, two.index])).toEqual(new Set([0, 1]));
		expect(await listedIndexes()).toEqual([0, 1]);
		expect(cardOf(one.userHash)?.name).toBe('One');
		expect(cardOf(two.userHash)?.name).toBe('Two');
	});

	it('moves on when another device publishes the same index first', async () => {
		const zero = await hashOf(0);
		const theirs = await cardElsewhere(0, 'Theirs');
		// the other device's card lands just before ours: the server meets ours with it
		let raced = false;
		server.reject = (relation, row) => {
			if (!raced && relation === 'user_cards' && (row as { user_hash: string }).user_hash === zero) {
				raced = true;
				server.table('user_cards').set(zero, theirs);
				return { status: 'exists', conflicted: true } as never;
			}
			return null;
		};
		const created = await (await personasOf()).create('Mine');
		expect(raced).toBe(true);
		expect(created.index).toBe(1);
		expect(cardOf(zero)?.name).toBe('Theirs');
		expect(cardOf(created.userHash)?.name).toBe('Mine');
		// the other device lists index 0 itself; this one lists only what it made
		expect(await listedIndexes()).toEqual([1]);
	});

	it('finishes a creation that stopped after its card was published, and makes no second persona', async () => {
		const manager = await em();
		const { kvSet } = await import('@/lib/data/localStore');
		// the earlier attempt signed and published index 0, then stopped before the slot
		const row = manager.derivedCard({ kind: 'persona', index: 0 }, { name: 'Work' }).row(1_800_000_000);
		server.table('user_cards').set(row.user_hash, row);
		await kvSet(`pending-persona|${A.hash}`, { index: 0, name: 'Work', created_at: 1_800_000_000, row }, A.hash);

		// the next creation takes it up (the store is not open, so no list read does first)
		const finished = await manager.createPersona('Ignored');
		expect(finished).toMatchObject({ index: 0, name: 'Work', resumed: true, card: 'published' });
		expect(await listedIndexes()).toEqual([0]);
		expect(cardOf(await hashOf(1))).toBeUndefined();

		// the one after is an ordinary one
		expect(await manager.createPersona('Home')).toMatchObject({ index: 1, resumed: false });
	});

	it('finishes a creation that stopped before its card went out', async () => {
		const manager = await em();
		const { kvSet } = await import('@/lib/data/localStore');
		const row = manager.derivedCard({ kind: 'persona', index: 0 }, { name: 'Work' }).row(1_800_000_000);
		await kvSet(`pending-persona|${A.hash}`, { index: 0, name: 'Work', created_at: 1_800_000_000, row }, A.hash);

		// reading the list takes it up
		const personas = await personasOf();
		await personas.load();
		expect(personas.pending).toBeNull();
		expect(personas.visible.map((p) => [p.index, p.name])).toEqual([[0, 'Work']]);
		expect(toBytes(cardOf(row.user_hash)!.sign_b64!)).toEqual(toBytes(row.sign_b64!));
		expect(await listedIndexes()).toEqual([0]);
		const { kvGet } = await import('@/lib/data/localStore');
		expect(await kvGet(`pending-persona|${A.hash}`)).toBeUndefined();
	});

	it('holds the card, unsent, while the server has no owner, and sends it once one appears', async () => {
		deviceAdmin = null;
		const personas = await personasOf();
		const created = await personas.create('Work');
		expect(created).toMatchObject({ index: 0, card: 'awaiting' });
		expect(cardOf(created.userHash)).toBeUndefined();
		expect(proofsBy(created.userHash)).toEqual([]);
		// the persona's card would make it the server's owner: it cannot be opened yet
		await expect(A.app.store.activatePersona(0, 'Work', 2)).rejects.toThrow(/not on the server yet/);
		expect(A.app.store.currentUserHash).toBe(A.hash);

		deviceAdmin = OWNER;
		await vi.waitFor(() => expect(cardOf(created.userHash)?.name).toBe('Work'), { timeout: 15_000, interval: 100 });
		expect(proofsBy(created.userHash).every(proofIsValid)).toBe(true);
		await A.app.store.activatePersona(0, 'Work', 2);
		expect(A.app.store.currentUserHash).toBe(created.userHash);
	}, 30_000);
});

describe('a creation that waited for the server\'s owner', () => {
	it('is listed and selectable by itself once its card goes out, with no list read asked for', async () => {
		deviceAdmin = null;
		const personas = await personasOf();
		await vi.waitFor(() => expect(['listed', 'recovered']).toContain(personas.state), HELD);
		const work = await personas.create('Work');
		expect(work).toMatchObject({ index: 0, card: 'awaiting' });
		expect(personas.pending).toMatchObject({ index: 0, name: 'Work' });
		expect(personas.visible).toEqual([]);

		deviceAdmin = OWNER;
		await vi.waitFor(() => expect(personas.visible.map((p) => p.name)).toEqual(['Work']), { timeout: 30_000, interval: 100 });
		expect(personas.pending).toBeNull();
		expect(await listedIndexes()).toEqual([0]);

		await personas.activate(personas.visible[0]);
		expect(A.app.store.currentUserHash).toBe(work.userHash);
	}, 60_000);

	it('loses its index to another device, leaves that persona as it is, and goes on at a free index', async () => {
		deviceAdmin = null;
		const personas = await personasOf();
		const { kvGet } = await import('@/lib/data/localStore');
		const marker = `pending-persona|${A.hash}`;
		const zero = await hashOf(0);

		const mine = await personas.create('Mine');
		expect(mine).toMatchObject({ index: 0, card: 'awaiting', slot: 'pending' });
		// not listed and not openable while it waits; its creation stays recoverable
		expect(personas.pending).toMatchObject({ index: 0, name: 'Mine' });
		expect(personas.visible).toEqual([]);
		expect(await listedIndexes()).toBe('absent');
		expect((await kvGet<{ index: number }>(marker))?.index).toBe(0);
		await personas.load();
		expect(personas.pending).toMatchObject({ index: 0, name: 'Mine' });
		expect((await kvGet<{ index: number }>(marker))?.index).toBe(0);

		// meanwhile another device of the account, on a server with an owner, claimed index 0 and listed it;
		// reads of that card get no answer here for now, so nothing settles the claim before the owner appears
		unanswered.add(zero);
		server.table('user_cards').set(zero, await cardElsewhere(0, 'Theirs'));
		await (await em()).saveSlotJson(KEYRING_SLOT, keyringPatch({ [zero]: await entryElsewhere(0, 'Theirs') }));

		// the owner appears; this device's queued card goes out and meets theirs
		deviceAdmin = OWNER;
		await vi.waitFor(() => expect(server.posts.some(({ relation, row }) => relation === 'user_cards' && row.user_hash === zero)).toBe(true), { timeout: 20_000, interval: 100 });
		expect(cardOf(zero)?.name).toBe('Theirs');
		expect((await kvGet<{ index: number }>(marker))?.index).toBe(0);
		unanswered.delete(zero);

		await personas.load();
		expect(personas.pending).toBeNull();
		expect((await keptPersonas()).map((e) => [e.persona!.index, e.label]).sort()).toEqual([[0, 'Theirs'], [1, 'Mine']]);
		const one = await hashOf(1);
		expect(cardOf(zero)?.name).toBe('Theirs');
		expect(cardOf(one)?.name).toBe('Mine');
		expect(verifyUserCard(cardOf(one)!).status).toBe('verified');
		expect(proofsBy(one).every(proofIsValid)).toBe(true);
		expect(await kvGet(marker)).toBeUndefined();
		// nothing of the lost claim is left to send
		expect((await A.app.outbox.pendingEntries(A.hash)).filter((e) => e.relation === 'user_cards')).toEqual([]);
		expect(personas.visible.map((p) => p.name)).toEqual(['Theirs', 'Mine']);
	}, 60_000);

	it('learns of the loss while still held, drops its queued card, and waits at a free index instead', async () => {
		deviceAdmin = null;
		const personas = await personasOf();
		const zero = await hashOf(0);
		const one = await hashOf(1);
		const queuedCardsOf = async (hash: string) => (await A.app.outbox.pendingEntries(A.hash))
			.filter((e) => e.relation === 'user_cards' && (e.mutations[0] as { modified?: { user_hash?: string } }).modified?.user_hash === hash);

		await personas.create('Mine');
		expect(await queuedCardsOf(zero)).toHaveLength(1);
		// the other device's card for index 0 reaches the server while this one's is still held
		server.table('user_cards').set(zero, await cardElsewhere(0, 'Theirs'));

		await personas.load();
		expect(await queuedCardsOf(zero)).toEqual([]);
		expect(personas.pending).toMatchObject({ index: 1, name: 'Mine' });
		expect(await queuedCardsOf(one)).toHaveLength(1);
		expect(cardOf(one)).toBeUndefined();

		deviceAdmin = OWNER;
		await vi.waitFor(() => expect(cardOf(one)?.name).toBe('Mine'), { timeout: 20_000, interval: 100 });
		await personas.load();
		expect(personas.pending).toBeNull();
		expect(cardOf(zero)?.name).toBe('Theirs');
		expect(server.posts.some(({ relation, row }) => relation === 'user_cards' && row.user_hash === zero)).toBe(false);
		// the winner is the account's persona too: found from its card, and kept under its own name
		expect(personas.visible.map((p) => [p.index, p.name])).toEqual([[0, 'Theirs'], [1, 'Mine']]);
	}, 60_000);
});

describe('a persona as the active identity', () => {
	it('does not open when a sign-in comes while its card is being read: the sign-in keeps its session', async () => {
		const { store, outbox } = A.app;
		const work = await (await personasOf()).create('Work');
		const alicesPkey = (await (await em()).exportVaultKeys()).sign_pkey;
		const read = holdCardRead(work.userHash);
		const opening = settledOf(store.activatePersona(0, 'Work', 2));
		await vi.waitFor(() => expect(read.reached()).toBe(true), HELD);
		await store.login(A.hash);
		read.release();

		expect(fencedName((await opening).error)).toBe('SessionFencedError');
		expect(store.isAuthenticated).toBe(true);
		expect(store.currentUserHash).toBe(A.hash);
		expect(store.activeIsMaster).toBe(true);
		expect(outbox.currentSessionUserHash()).toBe(A.hash);
		expect((await (await em()).exportVaultKeys()).sign_pkey).toBe(alicesPkey);
		const from = server.proofs.length;
		await store.saveContact(OWNER, { name: 'After' });
		expect(server.proofs.slice(from).map((p) => p.author)).toEqual(expect.arrayContaining([A.hash]));
		expect(server.proofs.slice(from).some((p) => p.author === work.userHash)).toBe(false);
	});

	it('is the persona\'s own: its keys, its card, its contacts; the master\'s are untouched', async () => {
		const { store } = A.app;
		const personas = await personasOf();
		await store.saveContact(OWNER, { name: 'Alice\'s contact' });
		const work = await personas.create('Work');
		await personas.create('Home');

		await personas.activate(work);
		expect(store.currentUserHash).toBe(work.userHash);
		expect(shown(store)).toMatchObject({ user_hash: work.userHash, name: 'Work' });
		expect(store.activeIsMaster).toBe(false);
		expect(store.masterUserHash).toBe(A.hash);
		expect((await (await em()).exportVaultKeys()).sign_pkey).toBe(cardOf(work.userHash)!.sign_pkey);
		expect(Object.keys(store.contactsMap)).toEqual([]);
		const from = server.proofs.length;
		await store.saveContact('u_' + 'f'.repeat(128), { name: 'Work\'s contact' });
		expect(server.proofs.slice(from).map((p) => p.author)).not.toContain(A.hash);
		expect(server.proofs.slice(from).every((p) => p.author === work.userHash && proofIsValid(p))).toBe(true);

		// the switcher keeps the list while the persona is active, and goes to another persona directly
		expect(personas.visible.map((p) => p.name)).toEqual(['Work', 'Home']);
		await personas.activate(personas.visible[1]);
		expect(shown(store).name).toBe('Home');
		expect(Object.keys(store.contactsMap)).toEqual([]);

		await store.returnToMaster();
		await vi.waitFor(() => expect(Object.keys(store.contactsMap)).toEqual([OWNER]), { timeout: 15_000, interval: 50 });
		expect(store.currentUserHash).toBe(A.hash);
	});

	it('cannot create, rename or hide personas: the slot is the master\'s', async () => {
		const personas = await personasOf();
		const work = await personas.create('Work');
		await personas.activate(work);
		await expect(personas.create('Nested')).rejects.toThrow(/account your passkey opens/);
		await expect(personas.rename(work.userHash, 'Renamed')).rejects.toThrow(/account your passkey opens/);
		await expect(personas.setHidden(work.userHash, true)).rejects.toThrow(/account your passkey opens/);
	});
});

describe('renaming and hiding', () => {
	it('renames the card and the entry together, and hides an entry without freeing its index', async () => {
		const personas = await personasOf();
		const work = await personas.create('Work');
		await personas.rename(work.userHash, 'Office');
		expect(cardOf(work.userHash)?.name).toBe('Office');
		expect(verifyUserCard(cardOf(work.userHash)!).status).toBe('verified');
		expect(proofsBy(work.userHash).every(proofIsValid)).toBe(true);
		expect(personas.visible.map((p) => p.name)).toEqual(['Office']);

		await personas.setHidden(work.userHash, true);
		expect(personas.visible).toEqual([]);
		expect(personas.hidden.map((p) => p.name)).toEqual(['Office']);
		expect((await keptPersonas()).find((e) => e.persona!.index === 0)).toMatchObject({ label: 'Office', persona: { index: 0, version: 2, hidden: true } });
		// a hidden persona keeps its index taken, and can still be opened
		expect((await personas.create('Next')).index).toBe(1);
		await personas.activate(personas.hidden[0]);
		expect(A.app.store.currentUserHash).toBe(work.userHash);
		await A.app.store.returnToMaster();

		await personas.setHidden(work.userHash, false);
		expect(personas.visible.map((p) => p.name)).toEqual(['Office', 'Next']);
	});
});

describe('recovering personas without the slot', () => {
	/** A restore of Alice on a fresh device, after the server lost her storage rows: no slot anywhere. */
	const restoreWithoutSlot = async (backup: BackupContents) => {
		for (const [key, row] of [...server.table('user_storage')]) if (row.user_hash === A.hash) server.table('user_storage').delete(key);
		const device = newClient('Alice again');
		await startApp(device);
		await device.app.store.importBackup(backup, { lock: 'legacy' } as never);
		return device;
	};

	it('finds them again from their verified cards, names included, and writes the slot', async () => {
		const personas = await personasOf();
		await personas.create('Work');
		await personas.create('Home');
		const backup = JSON.parse(JSON.stringify(await A.app.store.exportBackup())) as BackupContents;

		const device = await restoreWithoutSlot(backup);
		const restored = await personasOf();
		await vi.waitFor(() => expect(restored.state).toBe('recovered'), { timeout: 15_000 });
		expect(restored.visible.map((p) => [p.index, p.name])).toEqual([[0, 'Work'], [1, 'Home']]);
		expect(await listedIndexes()).toEqual([0, 1]);

		await restored.load();
		expect(restored.state).toBe('listed');
		await restored.activate(restored.visible[0]);
		expect(shown(device.app.store).name).toBe('Work');
	}, 30_000);

	it('stops after five absences in a row, and leaves a persona past them out', async () => {
		const personas = await personasOf();
		await personas.create('Work');
		server.table('user_cards').set(await hashOf(6), await cardElsewhere(6, 'Far'));
		const six = await hashOf(6);
		const backup = JSON.parse(JSON.stringify(await A.app.store.exportBackup())) as BackupContents;

		await restoreWithoutSlot(backup);
		cardReads = [];
		const restored = await personasOf();
		await vi.waitFor(() => expect(restored.state).toBe('recovered'), { timeout: 15_000 });
		expect(restored.visible.map((p) => p.name)).toEqual(['Work']);
		expect(cardReads).toContain(await hashOf(5));
		expect(cardReads).not.toContain(six);
	}, 30_000);

	it('writes nothing when a read gets no answer: what lies past it is unknown', async () => {
		const personas = await personasOf();
		await personas.create('Work');
		const backup = JSON.parse(JSON.stringify(await A.app.store.exportBackup())) as BackupContents;
		unanswered.add(await hashOf(1));

		await restoreWithoutSlot(backup);
		const restored = await personasOf();
		await restored.load();
		expect(restored.state).toBe('incomplete');
		expect(restored.visible.map((p) => p.name)).toEqual(['Work']);
		expect(await listedIndexes()).toBe('absent');

		unanswered.clear();
		await restored.load();
		expect(restored.state).toBe('recovered');
		expect(await listedIndexes()).toEqual([0]);
	}, 30_000);
});

describe('another account', () => {
	it('has its own personas: none of Alice\'s are listed or derived for it', async () => {
		const alices = await (await personasOf()).create('Work');
		await A.app.store.logout();
		expect((await personasOf()).personas).toEqual([]);

		const B = newClient('Bob');
		await register(B);
		const bobs = await personasOf();
		await vi.waitFor(() => expect(['recovered', 'listed']).toContain(bobs.state), { timeout: 15_000 });
		expect(bobs.personas).toEqual([]);
		expect(await hashOf(0)).not.toBe(alices.userHash);
		// Bob's lowest free index is his own 0: Alice's card does not take it
		expect((await bobs.create('Bob\'s work')).index).toBe(0);
	}, 30_000);
});
