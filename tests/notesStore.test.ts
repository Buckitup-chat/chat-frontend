// @vitest-environment jsdom
// The notes list (src/store/notes.store.ts) over the account's `notes` slot:
// read and followed for the signed-in account; create and rename stored as the
// changes themselves and planned against the latest verified slot when they
// are written — after a reload, past another device's changes, never over a
// slot that is not a notes record, and never in another account's session.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fromBase64 } from '@buckitup/pq-client/signature';
import { deriveRootSlotUuid } from '@buckitup/pq-client/slotId';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';

const { server, net, register, stopAll, newClient } = harness;

vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('vue-router', async () => {
	const { route } = await import('./helpers/twoClients');
	return {
		useRoute: () => ({ params: { get address() { return route.peer; } }, query: {} }),
		useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
	};
});

const waitFor = (check: () => unknown) => vi.waitFor(check, { timeout: 20_000, interval: 100 });

// Writes fail as with no connection; reads go on.
let writesCut = false;
/** The connection is back: writes go, and the app is told so, as a browser tells it. */
const reconnect = () => {
	writesCut = false;
	harness.goOnline();
	window.dispatchEvent(new Event('online'));
};
const accountPostsSince = (from: number, userHash: string) =>
	server.posts.slice(from).filter((p) => p.relation === 'user_storage' && (p.row as { user_hash?: string }).user_hash === userHash);

const notesOf = async () => (await import('@/store/notes.store')).useNotesStore();
const listed = async () => {
	const store = await notesOf();
	await waitFor(() => expect(store.state.kind).not.toBe('loading'));
	return store;
};
const namesIn = (store: Awaited<ReturnType<typeof notesOf>>) => store.notes.map((n) => n.name);

/** The account's storage as the server holds it, read with this device's keys. */
const serverSlots = async (client: Client) => {
	const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
	const { _getStorageJsonCodecForTests } = await import('@/lib/data/storageIntent');
	const keys = await EncryptionManagerPQ.getInstance().exportVaultKeys();
	const codec = _getStorageJsonCodecForTests()!;
	const rowOf = (uuid: string) => server.table('user_storage').get(`${client.hash}|${uuid}`) as { value_b64?: string } | undefined;
	const rootRow = rowOf(deriveRootSlotUuid(fromBase64(keys.crypt_skey)));
	const root = rootRow?.value_b64 ? await codec.decrypt(rootRow.value_b64) : null;
	const notesUuid = (root?.slots as Record<string, string> | undefined)?.notes ?? null;
	const notesRow = notesUuid ? rowOf(notesUuid) : undefined;
	return {
		codec,
		signSkey: fromBase64(keys.sign_skey),
		notesUuid,
		notes: notesRow?.value_b64 ? await codec.decrypt(notesRow.value_b64) : null,
	};
};
const serverNames = async (client: Client) => {
	const { notes } = await serverSlots(client);
	return Object.values((notes?.notes ?? {}) as Record<string, { name: string }>).map((n) => n.name).sort();
};
/** Writes the notes slot as another client would, whole: what it holds is the test's to say. */
const writeSlot = async (client: Client, value: unknown) => {
	const { codec, signSkey, notesUuid } = await serverSlots(client);
	const { putStorageRow } = await import('@/lib/data/userStorage');
	const { valueB64 } = await codec.encrypt(value as Record<string, unknown>);
	await putStorageRow({ userHash: client.hash, uuid: notesUuid!, valueB64, hashB64: null, signSkey });
};

/** Another device of the same account, signed in: the app runs there now. */
const otherDevice = async (first: Client): Promise<Client> => {
	const device: Client = { ...newClient(`${first.name} on another device`), vault: first.vault, hash: first.hash };
	await harness.startApp(device);
	await device.app.store.login(device.hash);
	return device;
};
const backTo = async (client: Client) => {
	await harness.startApp(client);
	await client.app.store.login(client.hash);
};
const pendingStorage = async (client: Client) =>
	(await client.app.outbox.pendingEntries(client.hash)).filter((e) => e.relation === 'user_storage');
const unresolvedNotesIntents = async (client: Client) =>
	(await (await import('@/lib/data/intents')).intentsOf(client.hash)).entries
		.filter((e) => Array.isArray((e.intent as { notesOps?: unknown }).notesOps));

let A: Client;
beforeEach(() => {
	server.reset();
	net.mode = 'online';
	writesCut = false;
	server.route = (url) => {
		if (writesCut && (url.endsWith('/ingest_each') || url.endsWith('/challenge'))) throw new TypeError('Failed to fetch');
		return undefined;
	};
	A = newClient('Alice');
});
afterEach(() => stopAll());

describe('the notes list', () => {
	it('is empty for an account with no notes slot, and creating a note makes the slot', async () => {
		await register(A);
		const store = await listed();
		expect(store.state).toEqual({ kind: 'listed', notes: [], invalid: [] });

		const { note, status } = await store.create('  Groceries  ');
		expect(status).toBe('synced');
		expect(note.name).toBe('Groceries');
		expect(store.notes).toEqual([note]);
		expect(await serverNames(A)).toEqual(['Groceries']);
	}, 60_000);

	it('renames a note and keeps when it was made', async () => {
		await register(A);
		const store = await listed();
		const { note } = await store.create('Draft');
		await expect(store.rename(note.id, 'Final')).resolves.toBe('synced');
		expect(store.notes).toEqual([{ ...note, name: 'Final' }]);
		expect(await serverNames(A)).toEqual(['Final']);
	}, 60_000);

	it('settles a change the slot already holds with nothing written', async () => {
		await register(A);
		const store = await listed();
		const { note } = await store.create('Same');
		const posts = server.posts.length;
		await expect(store.rename(note.id, 'Same')).resolves.toBe('synced');
		expect(server.posts.length).toBe(posts);
		expect(await unresolvedNotesIntents(A)).toEqual([]);
	}, 60_000);

	it('refuses a name that is not one, and a note that is not in the list', async () => {
		await register(A);
		const store = await listed();
		await expect(store.create('   ')).rejects.toThrow();
		await expect(store.rename('0'.repeat(32), 'Ghost')).rejects.toThrow(/not in the list/);
		expect(await unresolvedNotesIntents(A)).toEqual([]);
	}, 60_000);

	it('follows a rename another device of the account made', async () => {
		await register(A);
		const { note } = await (await listed()).create('Mine');
		const B = await otherDevice(A);
		await (await listed()).rename(note.id, 'Renamed elsewhere');

		await backTo(A);
		const store = await listed();
		await waitFor(() => expect(namesIn(store)).toEqual(['Renamed elsewhere']));
		void B;
	}, 60_000);
});

describe('a change with no connection', () => {
	it('is stored and shown at once, kept across a reload, and goes once the connection is back', async () => {
		await register(A);
		const store = await listed();
		await store.create('Online');
		writesCut = true;

		const { note, status } = await store.create('Offline');
		expect(status).toBe('queued');
		expect(namesIn(store).sort()).toEqual(['Offline', 'Online']);

		await backTo(A);
		const reloaded = await listed();
		await waitFor(() => expect(namesIn(reloaded).sort()).toEqual(['Offline', 'Online']));
		expect(await serverNames(A)).toEqual(['Online']);

		reconnect();
		await waitFor(async () => expect(await serverNames(A)).toEqual(['Offline', 'Online']));
		expect(reloaded.notes.map((n) => n.id)).toContain(note.id);
	}, 90_000);

	it('is planned against the slot as it is when written: another device\'s note made meanwhile is kept', async () => {
		await register(A);
		await (await listed()).create('First');
		writesCut = true;
		await (await listed()).create('Here');

		writesCut = false;
		await otherDevice(A);
		await (await listed()).create('There');
		expect(await serverNames(A)).toEqual(['First', 'There']);

		await backTo(A);
		await waitFor(async () => expect(await serverNames(A)).toEqual(['First', 'Here', 'There']));
		await waitFor(async () => expect(namesIn(await listed()).sort()).toEqual(['First', 'Here', 'There']));
	}, 90_000);

	it('never brings back a note removed meanwhile: its rename is dropped, and nothing is written', async () => {
		await register(A);
		const store = await listed();
		const { note: kept } = await store.create('Kept');
		const { note: gone } = await store.create('Gone');
		writesCut = true;
		await expect(store.rename(gone.id, 'Gone, renamed')).resolves.toBe('queued');

		// another device removes it
		writesCut = false;
		await otherDevice(A);
		const { notes } = await serverSlots(A);
		const remaining = { ...(notes as { notes: Record<string, unknown> }).notes };
		delete remaining[gone.id];
		await writeSlot(A, { ...notes, notes: remaining });
		const { notesUuid } = await serverSlots(A);
		const posts = server.posts.length;

		await backTo(A);
		await waitFor(async () => expect(await unresolvedNotesIntents(A)).toEqual([]));
		await waitFor(async () => expect(await pendingStorage(A)).toEqual([]));
		expect(await serverNames(A)).toEqual(['Kept']);
		expect(accountPostsSince(posts, A.hash).filter((p) => (p.row as { uuid?: string }).uuid === notesUuid)).toEqual([]);
		await waitFor(async () => expect((await listed()).notes.map((n) => n.id)).toEqual([kept.id]));
	}, 90_000);
});

describe('a notes slot that is not a notes record', () => {
	it('is shown as such and never written over: not by a new change, nor by one stored before', async () => {
		await register(A);
		const store = await listed();
		await store.create('Before');
		writesCut = true;
		await store.create('Waiting');

		// the other device writes it after this device's change (owner timestamps are whole seconds)
		await new Promise((resolve) => setTimeout(resolve, 1_100));
		writesCut = false;
		await otherDevice(A);
		await writeSlot(A, { notes: 'not a map' });

		await backTo(A);
		const reloaded = await listed();
		await waitFor(() => expect(reloaded.state.kind).toBe('malformed'));
		await expect(reloaded.create('Refused')).rejects.toThrow(/cannot be read/);
		// the stored change, signed against the earlier slot, is planned again from its changes before
		// it goes, meets the malformed slot, and waits as its changes: not lost, not written
		window.dispatchEvent(new Event('online'));
		await waitFor(async () => {
			expect(await pendingStorage(A)).toEqual([]);
			expect((await unresolvedNotesIntents(A)).length).toBe(1);
		});
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect((await serverSlots(A)).notes).toEqual({ notes: 'not a map' });
	}, 90_000);

	it('keeps entries that are not valid notes, listed apart', async () => {
		await register(A);
		const store = await listed();
		const { note } = await store.create('Valid');
		const { notes } = await serverSlots(A);
		await writeSlot(A, { ...notes, notes: { ...(notes as { notes: object }).notes, ['f'.repeat(32)]: { name: 42 } } });

		await waitFor(() => expect(store.state).toMatchObject({ kind: 'listed', invalid: ['f'.repeat(32)] }));
		await store.rename(note.id, 'Still valid');
		expect(Object.keys((await serverSlots(A)).notes!.notes as object).sort()).toEqual([note.id, 'f'.repeat(32)].sort());
	}, 60_000);
});

describe('account switching', () => {
	it('shows each account its own list, and sends one account\'s stored change only in its session', async () => {
		await register(A);
		const alice = await listed();
		await alice.create('Alice\'s');
		writesCut = true;
		await alice.create('Alice\'s, waiting');

		writesCut = false;
		const before = server.posts.length;
		await A.app.store.registerNewUser({ name: 'Bob', lock: 'legacy' } as never);
		const bob = await listed();
		await waitFor(() => expect(bob.state).toEqual({ kind: 'listed', notes: [], invalid: [] }));
		await bob.create('Bob\'s');
		expect(namesIn(bob)).toEqual(['Bob\'s']);
		window.dispatchEvent(new Event('online'));
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		// not a row of Alice's storage written in Bob's session
		expect(accountPostsSince(before, A.hash)).toEqual([]);

		await A.app.store.login(A.hash);
		const back = await listed();
		await waitFor(async () => expect((await serverNames(A)).sort()).toEqual(['Alice\'s', 'Alice\'s, waiting']));
		await waitFor(() => expect(namesIn(back).sort()).toEqual(['Alice\'s', 'Alice\'s, waiting']));
	}, 90_000);
});

describe('a notes-list write built and not yet delivered', () => {
	it('keeps its changes with it, and is planned again before it goes once another revision is the latest', async () => {
		await register(A);
		const store = await listed();
		await store.create('First');
		const { notesUuid } = await serverSlots(A);

		// signed and stored, not sent: this tab does not send the account's writes now
		A.app.outbox._setLeaderForTests(false);
		const { note, status } = await store.create('Here');
		expect(status).toBe('queued');
		const [entry] = await pendingStorage(A);
		expect(entry.notesOps).toEqual([{ kind: 'create', request: expect.objectContaining({ id: note.id }) }]);

		await otherDevice(A);
		await (await listed()).create('There');
		const posts = server.posts.length;

		// a reload: the stored row was planned before 'There'; it never goes as it is
		await backTo(A);
		await waitFor(async () => expect(await serverNames(A)).toEqual(['First', 'Here', 'There']));
		const written = accountPostsSince(posts, A.hash).filter((p) => (p.row as { uuid?: string }).uuid === notesUuid);
		expect(written.map((p) => p.result.status)).toEqual(['ok']);
		expect(await pendingStorage(A)).toEqual([]);
	}, 90_000);
});

describe('a notes list this device cannot prove', () => {
	it('is unavailable, not empty, while the user-storage shape never goes live and nothing is held here', async () => {
		await register(A);
		await (await listed()).create('On the server');
		// another device of the account, whose user-storage shape connects and never catches up
		server.freeze('user_storage', () => false);
		const B: Client = { ...newClient('Alice on another device'), vault: A.vault, hash: A.hash };
		await harness.startApp(B);
		await B.app.store.login(B.hash);

		const store = await listed();
		expect(store.state).toMatchObject({ kind: 'unavailable' });
		expect(store.notes).toEqual([]);
		await expect(store.create('Not now')).rejects.toThrow(/cannot be reached/);

		server.thaw('user_storage');
		await store.load();
		await waitFor(() => expect(namesIn(store)).toEqual(['On the server']));
	}, 90_000);

	it('is unavailable, not empty, while the account record on the server does not verify', async () => {
		await register(A);
		await (await listed()).create('Kept');
		const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
		const keys = await EncryptionManagerPQ.getInstance().exportVaultKeys();
		const rootKey = `${A.hash}|${deriveRootSlotUuid(fromBase64(keys.crypt_skey))}`;
		const root = server.table('user_storage').get(rootKey)!;
		const signature = String(root.sign_b64);
		server.table('user_storage').set(rootKey, { ...root, sign_b64: (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1) });

		await otherDevice(A);
		const store = await listed();
		expect(store.state).toMatchObject({ kind: 'unavailable' });
		expect(store.notes).toEqual([]);
	}, 90_000);
});

describe('a read of the list for an account no longer signed in', () => {
	it('never holds up the next account\'s list', async () => {
		await register(A);
		const store = await listed();
		const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
		const read = EncryptionManagerPQ.prototype.readNotesSlot;
		let stalled = 0;
		vi.spyOn(EncryptionManagerPQ.prototype, 'readNotesSlot').mockImplementation(function (this: InstanceType<typeof EncryptionManagerPQ>) {
			// Alice's next read never answers
			if (stalled++ === 0) return new Promise(() => {});
			return read.call(this);
		});
		void store.load();

		await A.app.store.registerNewUser({ name: 'Bob', lock: 'legacy' } as never);
		await waitFor(() => expect(store.state).toEqual({ kind: 'listed', notes: [], invalid: [] }));
		await store.create('Bob\'s');
		expect(namesIn(store)).toEqual(['Bob\'s']);
	}, 60_000);
});

describe('planning notes-list writes again (replanNotesWrites)', () => {
	/** 'First' delivered; 'Here' signed and stored in the outbox, not sent. */
	const stored = async () => {
		await register(A);
		const store = await listed();
		await store.create('First');
		const { notesUuid } = await serverSlots(A);
		A.app.outbox._setLeaderForTests(false);
		const { note } = await store.create('Here');
		const [entry] = await pendingStorage(A);
		const { replanNotesWrites } = await import('@/lib/data/intentRecovery');
		return { notesUuid: notesUuid!, note, entry, replan: () => replanNotesWrites(A.hash, notesUuid!) };
	};
	const waitingIntents = async () => (await unresolvedNotesIntents(A))
		.filter((e) => (e.intent as { kind?: string }).kind === 'storage')
		.map((e) => e.intent as { notesOps: unknown[]; replaces?: string[]; replacedOpCount?: number; userHash: string; uuid: string });
	const failIdb = (dbName: string, method: 'put' | 'get', key?: string) => {
		const original = IDBObjectStore.prototype[method] as (...args: unknown[]) => IDBRequest;
		IDBObjectStore.prototype[method] = function (this: IDBObjectStore, ...args: unknown[]) {
			if (this.transaction.db.name === dbName && (key === undefined || args[0] === key)) throw new DOMException('injected storage failure', 'UnknownError');
			return original.apply(this, args);
		} as never;
		return () => { IDBObjectStore.prototype[method] = original as never; };
	};

	it('stores the changes, then settles what they replace; a run that stops part way adds nothing twice, and nothing is built before', async () => {
		const { note, entry, replan } = await stored();
		const { materializeStorageIntent } = await import('@/lib/data/storageIntent');
		const { pinActiveSession } = await import('@/lib/data/sessionGuard');

		// the outbox cannot be written: the changes are stored, the row they replace is not settled
		const restore = failIdb('buckitup-outbox', 'put');
		try {
			await expect(replan()).resolves.toBe(false);
			await expect(replan()).resolves.toBe(false);
			const [waiting] = await waitingIntents();
			expect(waiting.notesOps).toEqual([{ kind: 'create', request: expect.objectContaining({ id: note.id }) }]);
			expect(waiting.replaces).toEqual([`outbox:${entry.id}`]);
			expect(waiting.replacedOpCount).toBe(1);
			expect((await pendingStorage(A)).map((e) => e.id)).toEqual([entry.id]);
			await expect(materializeStorageIntent(waiting as never, pinActiveSession(A.hash, 'test'))).rejects.toThrow(/not settled/);
		} finally {
			restore();
		}

		await expect(replan()).resolves.toBe(true);
		expect((await pendingStorage(A)).map((e) => e.id)).not.toContain(entry.id);
		A.app.outbox._setLeaderForTests(true);
		window.dispatchEvent(new Event('online'));
		await waitFor(async () => expect(await serverNames(A)).toEqual(['First', 'Here']));
	}, 90_000);

	it('settles nothing while the changes cannot be stored', async () => {
		const { entry, replan } = await stored();
		const restore = failIdb('buckitup-intents', 'put');
		try {
			await expect(replan()).resolves.toBe(false);
		} finally {
			restore();
		}
		expect(await waitingIntents()).toEqual([]);
		expect((await pendingStorage(A)).map((e) => e.id)).toEqual([entry.id]);
	}, 60_000);

	it('reads every record of the account or plans nothing: one it cannot read stops it with nothing changed', async () => {
		const { entry, replan } = await stored();
		const restore = failIdb('buckitup-outbox', 'get', entry.id);
		try {
			await expect(replan()).rejects.toThrow(/cannot be read/);
		} finally {
			restore();
		}
		expect(await waitingIntents()).toEqual([]);
		expect((await pendingStorage(A)).map((e) => e.id)).toEqual([entry.id]);
	}, 60_000);
});

describe('an account record that does not say where the notes are', () => {
	const writeRoot = async (value: unknown) => {
		const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
		const { _getStorageJsonCodecForTests } = await import('@/lib/data/storageIntent');
		const { putStorageRow } = await import('@/lib/data/userStorage');
		const keys = await EncryptionManagerPQ.getInstance().exportVaultKeys();
		const { valueB64 } = await _getStorageJsonCodecForTests()!.encrypt(value as Record<string, unknown>);
		await putStorageRow({ userHash: A.hash, uuid: deriveRootSlotUuid(fromBase64(keys.crypt_skey)), valueB64, hashB64: null, signSkey: fromBase64(keys.sign_skey) });
	};
	const refused = async () => {
		const store = await listed();
		await store.load();
		await waitFor(() => expect(store.state.kind).toBe('unreadable'));
		expect(store.notes).toEqual([]);
		await expect(store.create('Not over it')).rejects.toThrow(/cannot be read/);
		// and the write path refuses it on its own, whoever calls it
		const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
		const { newNoteCreation } = await import('@buckitup/pq-client/notesList');
		await expect((EncryptionManagerPQ.getInstance() as unknown as { saveNotesOps(ops: unknown[]): Promise<string> })
			.saveNotesOps([{ kind: 'create', request: newNoteCreation('Not over it') }])).rejects.toThrow(/cannot be used/);
		expect(await unresolvedNotesIntents(A)).toEqual([]);
	};

	it('is refused when the notes address is not a slot address', async () => {
		await register(A);
		await writeRoot({ slots: { notes: 'not-a-slot' } });
		await refused();
	}, 60_000);

	it('is refused when the notes address is not text', async () => {
		await register(A);
		await writeRoot({ slots: { notes: 42 } });
		await refused();
	}, 60_000);

	it('is refused when its slot map is not a map', async () => {
		await register(A);
		await writeRoot({ slots: ['notes'] });
		await refused();
	}, 60_000);

	it('is refused when it is not a record', async () => {
		await register(A);
		await writeRoot(['not', 'a', 'record']);
		await refused();
	}, 60_000);
});

describe('a notes-list row the server seems to hold already', () => {
	it('is taken as delivered only when the server\'s row verifies: a forged row with its sign_hash does not stand for it', async () => {
		await register(A);
		const store = await listed();
		await store.create('First');
		const { notesUuid } = await serverSlots(A);
		A.app.outbox._setLeaderForTests(false);
		await store.create('Here');
		const [entry] = await pendingStorage(A);
		const ours = ((entry.mutations[0] as { modified?: Record<string, unknown>; changes?: Record<string, unknown> }).modified
			?? (entry.mutations[0] as { changes?: Record<string, unknown> }).changes)!;

		// the server's latest carries this row's sign_hash, under a signature that does not verify
		const signature = String(ours.sign_b64);
		const forged = { ...ours, sign_b64: (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1) };
		server.table('user_storage').set(`${A.hash}|${notesUuid}`, forged as never);
		const posts = server.posts.length;

		A.app.outbox._setLeaderForTests(true);
		window.dispatchEvent(new Event('online'));
		await new Promise((resolve) => setTimeout(resolve, 3_000));
		// not taken as delivered: it waits, and is neither settled nor sent
		expect(accountPostsSince(posts, A.hash).filter((p) => (p.row as { uuid?: string }).uuid === notesUuid)).toEqual([]);
		const [after] = await pendingStorage(A);
		expect(after?.id).toBe(entry.id);
		expect(after.status).not.toBe('server_accepted_pending_reconcile');
	}, 60_000);
});
