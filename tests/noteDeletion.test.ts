// @vitest-environment jsdom
// Deleting a whole note (src/lib/notes/noteDeletion.ts, notes.store.ts
// deleteNote): every message retracted, then the dialog key marked deleted,
// then the list entry removed — in that order on the server, each phase
// planned from what the server holds. A deletion survives a reload and a lost
// connection, waits for writes of the note still on their way and for evidence
// it lacks, and takes in what another device writes meanwhile.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fromBase64 } from '@buckitup/pq-client/signature';
import { deriveRootSlotUuid } from '@buckitup/pq-client/slotId';
import { accountNotes } from '@buckitup/pq-client/notes';
import { buildNoteDialogKeyRow, buildNoteEditRow, buildNoteRetractionRow, noteDialogContext } from '@buckitup/pq-client/noteDialog';
import { signRow } from '@buckitup/pq-client/rows';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';

const { server, net, register, stopAll, newClient } = harness;

vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
/** Runs once, before the next scan of stored intents goes on (then cleared). */
const intentsHook = vi.hoisted(() => ({ beforeNextScan: null as null | (() => Promise<void>) }));
/** While set, a write into the dialog `dialogHash` waits for `open` before it is stored in the outbox. */
const writeGate = vi.hoisted(() => ({ dialogHash: null as string | null, open: null as Promise<void> | null }));
vi.mock('@/lib/data/coordinator', async () => {
	const actual = await vi.importActual<typeof import('@/lib/data/coordinator')>('@/lib/data/coordinator');
	return {
		...actual,
		discoverDependencies: async (...args: Parameters<typeof actual.discoverDependencies>) => {
			const row = (args[0][0] as { modified?: { dialog_hash?: string } } | undefined)?.modified;
			if (writeGate.open && row?.dialog_hash === writeGate.dialogHash) await writeGate.open;
			return actual.discoverDependencies(...args);
		},
	};
});
vi.mock('@/lib/data/intents', async () => {
	const actual = await vi.importActual<typeof import('@/lib/data/intents')>('@/lib/data/intents');
	return {
		...actual,
		intentsOf: async (...args: Parameters<typeof actual.intentsOf>) => {
			const before = intentsHook.beforeNextScan;
			intentsHook.beforeNextScan = null;
			if (before) await before();
			return actual.intentsOf(...args);
		},
	};
});
vi.mock('vue-router', async () => {
	const { route } = await import('./helpers/twoClients');
	return {
		useRoute: () => ({ params: { get address() { return route.peer; } }, query: {} }),
		useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
	};
});

const OWNER = 'u_' + 'e'.repeat(128);
const waitFor = (check: () => unknown, timeout = 30_000) => vi.waitFor(check, { timeout, interval: 100 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Writes fail as with no connection: all of them, or only those of one relation. Reads go on. */
let cut: 'all' | 'user_storage' | 'dialog_messages' | null = null;
const reconnect = () => {
	cut = null;
	harness.goOnline();
	window.dispatchEvent(new Event('online'));
};

/** This device's writes the server has not yet accepted. */
const unsent = async (client: Client) => {
	const { readableOwnEntries } = await import('@/lib/data/outbox');
	return (await readableOwnEntries(client.hash)).filter((e) => e.status !== 'accepted' && e.status !== 'discarded');
};

const notesStore = async () => (await import('@/store/notes.store')).useNotesStore();
const listed = async () => {
	const store = await notesStore();
	await waitFor(() => expect(store.state.kind).toBe('listed'));
	return store;
};
const noteOf = async (noteId: string) => {
	const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
	const keys = await EncryptionManagerPQ.getInstance().exportVaultKeys();
	return noteDialogContext(accountNotes({ signSkey: fromBase64(keys.sign_skey), cryptSkey: fromBase64(keys.crypt_skey) }), noteId);
};
const send = async (client: Client, noteId: string, text: string) =>
	(await client.app.$dialogs.sendMessage({ noteId } as never, text, () => {})) as unknown as string;
const stored = (messageId: string) => server.table('dialog_messages').get(messageId);
const keyOf = (ctx: { dialogHash: string; authorHash: string }) => server.table('dialog_keys').get(`${ctx.dialogHash}|${ctx.authorHash}`);

/** The notes slot as the server holds it, read with this device's keys. */
const serverNotes = async (client: Client) => {
	const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
	const { _getStorageJsonCodecForTests } = await import('@/lib/data/storageIntent');
	const keys = await EncryptionManagerPQ.getInstance().exportVaultKeys();
	const codec = _getStorageJsonCodecForTests()!;
	const rowOf = (uuid: string) => server.table('user_storage').get(`${client.hash}|${uuid}`) as { value_b64?: string } | undefined;
	const rootRow = rowOf(deriveRootSlotUuid(fromBase64(keys.crypt_skey)));
	const root = rootRow?.value_b64 ? await codec.decrypt(rootRow.value_b64) : null;
	const uuid = (root?.slots as Record<string, string> | undefined)?.notes;
	const row = uuid ? rowOf(uuid) : undefined;
	const value = row?.value_b64 ? await codec.decrypt(row.value_b64) : null;
	return { uuid, ids: Object.keys((value?.notes ?? {}) as object) };
};

/** A note with messages, all on the server. */
const noteWith = async (client: Client, texts: string[]) => {
	const store = await listed();
	const { note } = await store.create('Doomed');
	const ids: string[] = [];
	for (const text of texts) ids.push(await send(client, note.id, text));
	await waitFor(() => expect(ids.every((id) => stored(id))).toBe(true));
	return { store, note, ids, ctx: await noteOf(note.id) };
};

/** The note is gone from the server: every message retracted, the key deleted, the entry removed — in that order. */
const expectDeletedInOrder = async (client: Client, noteId: string, messageIds: string[], from = 0) => {
	const ctx = await noteOf(noteId);
	// Three phases, each signed, sent and confirmed in turn: on a loaded machine
	// they take longer than one wait. The order checked below is the claim; the
	// test's own timeout still bounds a deletion that stalls.
	await waitFor(async () => {
		expect(messageIds.map((id) => stored(id)?.deleted_flag)).toEqual(messageIds.map(() => true));
		expect(keyOf(ctx)?.deleted_flag).toBe(true);
		expect((await serverNotes(client)).ids).not.toContain(noteId);
	}, 90_000);
	const { uuid } = await serverNotes(client);
	const posts = server.posts.slice(from).map((p, i) => ({ ...p, i })).filter((p) => p.result.status === 'ok');
	const retractions = posts.filter((p) => p.relation === 'dialog_messages' && p.row.deleted_flag === true && messageIds.includes(p.row.message_id as string));
	const keyDeletion = posts.find((p) => p.relation === 'dialog_keys' && p.row.deleted_flag === true && p.row.dialog_hash === ctx.dialogHash)!;
	const removal = posts.filter((p) => p.relation === 'user_storage' && (p.row as { uuid?: string }).uuid === uuid).at(-1)!;
	expect(new Set(retractions.map((p) => p.row.message_id))).toEqual(new Set(messageIds));
	expect(Math.max(...retractions.map((p) => p.i))).toBeLessThan(keyDeletion.i);
	expect(keyDeletion.i).toBeLessThan(removal.i);
};

let A: Client;
beforeEach(() => {
	intentsHook.beforeNextScan = null;
	writeGate.dialogHash = null;
	writeGate.open = null;
	server.reset();
	net.mode = 'online';
	cut = null;
	server.route = (url, init) => {
		if (cut === 'all' && (url.endsWith('/ingest_each') || url.endsWith('/challenge'))) throw new TypeError('Failed to fetch');
		if ((cut === 'user_storage' || cut === 'dialog_messages') && url.endsWith('/ingest_each')) {
			const relation = JSON.parse(String(init?.body ?? '{}')).mutations?.[0]?.syncMetadata?.relation;
			if (relation === cut) throw new TypeError('Failed to fetch');
		}
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: { user_hash: OWNER } });
		const where = /\/shapes\?table=user_cards&where=([^&]+)/.exec(url)?.[1];
		if (!where) return undefined;
		const hash = /user_hash='([^']+)'/.exec(decodeURIComponent(where))?.[1];
		const row = hash ? server.table('user_cards').get(hash) : undefined;
		return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
	};
	A = newClient('Alice');
});
afterEach(() => {
	vi.restoreAllMocks();
	return stopAll();
});

describe('deleting a note', () => {
	it('retracts every message, then deletes the dialog key, then removes the entry', async () => {
		await register(A);
		const { store, note, ids } = await noteWith(A, ['one', 'two']);
		const from = server.posts.length;

		await store.deleteNote(note.id);
		await expectDeletedInOrder(A, note.id, ids, from);
		await waitFor(() => expect(store.deletions).toEqual({}));
		expect(store.notes.map((n) => n.id)).not.toContain(note.id);
		// the note takes no new message
		await expect(new Promise((resolve, reject) => {
			void A.app.$dialogs.sendMessage({ noteId: note.id } as never, 'too late', (status: string, e?: unknown) => {
				if (status === 'error') reject(e);
				if (status === 'synced') resolve(status);
			});
		})).rejects.toThrow(/deleted/);
	}, 120_000);

	it('refuses a note that is not in the list, and a rename of one being deleted', async () => {
		await register(A);
		const { store, note } = await noteWith(A, ['keeps it at its first phase']);
		await expect(store.deleteNote('0'.repeat(32))).rejects.toThrow(/not in the list/);
		cut = 'all';
		await store.deleteNote(note.id);
		await expect(store.rename(note.id, 'Saved?')).rejects.toThrow(/being deleted/);
	}, 60_000);
});

describe('a deletion interrupted', () => {
	it('with no connection, goes on after a reload once the connection is back', async () => {
		await register(A);
		const { store, note, ids } = await noteWith(A, ['one', 'two']);
		const from = server.posts.length;
		cut = 'all';
		await store.deleteNote(note.id);
		await waitFor(() => expect(store.deletions[note.id]).toBeTruthy());
		expect(keyOf(await noteOf(note.id))?.deleted_flag).toBeFalsy();

		await harness.startApp(A);
		await A.app.store.login(A.hash);
		const reloaded = await listed();
		await waitFor(() => expect(reloaded.deletions[note.id]).toBeTruthy());
		reconnect();
		await expectDeletedInOrder(A, note.id, ids, from);
		await waitFor(() => expect(reloaded.deletions).toEqual({}));
	}, 120_000);

	it('after the key is deleted and before the entry is removed, removes the entry after a reload', async () => {
		await register(A);
		const { store, note, ids, ctx } = await noteWith(A, ['one']);
		const from = server.posts.length;
		cut = 'user_storage';
		await store.deleteNote(note.id);
		await waitFor(() => expect(keyOf(ctx)?.deleted_flag).toBe(true));
		await pause(1_000);
		expect((await serverNotes(A)).ids).toContain(note.id);

		await harness.startApp(A);
		await A.app.store.login(A.hash);
		await listed();
		reconnect();
		await expectDeletedInOrder(A, note.id, ids, from);
	}, 120_000);
});

describe('a deletion and the writes around it', () => {
	it('waits for a message of the note still on its way, and retracts it too', async () => {
		await register(A);
		const { store, note, ids } = await noteWith(A, ['sent']);
		const from = server.posts.length;
		cut = 'all';
		const late = await send(A, note.id, 'still on its way');
		await store.deleteNote(note.id);
		await waitFor(() => expect(store.deletions[note.id]).toMatchObject({ kind: 'waiting' }));

		reconnect();
		await expectDeletedInOrder(A, note.id, [...ids, late], from);
		// the late message went out before it was retracted
		expect(server.posts.slice(from).some((p) => p.relation === 'dialog_messages' && p.row.message_id === late && !p.row.deleted_flag)).toBe(true);
	}, 120_000);

	it('does not delete the key while the note\'s only live message is still on its way', async () => {
		await register(A);
		const { store, note, ids } = await noteWith(A, ['retracted already']);
		await A.app.$dialogs.deleteMessage({ noteId: note.id } as never, ids[0]);
		await waitFor(() => expect(stored(ids[0])?.deleted_flag).toBe(true));
		const from = server.posts.length;
		cut = 'all';
		const late = await send(A, note.id, 'the only live one, on its way');
		await store.deleteNote(note.id);
		await waitFor(() => expect(store.deletions[note.id]).toMatchObject({ kind: 'waiting' }));

		reconnect();
		await expectDeletedInOrder(A, note.id, [late], from);
	}, 120_000);

	it('does not delete the key when the note\'s last message moves from its intent to the outbox while the deletion reads them', async () => {
		await register(A);
		const { store, note, ids } = await noteWith(A, ['retracted already']);
		await A.app.$dialogs.deleteMessage({ noteId: note.id } as never, ids[0]);
		await waitFor(() => expect(stored(ids[0])?.deleted_flag).toBe(true));
		const ctx = await noteOf(note.id);
		const { readableOwnEntries } = await import('@/lib/data/outbox');
		const { intentsOf } = await import('@/lib/data/intents');
		const lateEntries = async () => (await readableOwnEntries(A.hash)).filter((e) => (e.mutations[0] as { modified?: { dialog_hash?: string } } | undefined)?.modified?.dialog_hash === ctx.dialogHash);

		// The note's last live message is stored as an intent; its write has not reached the outbox yet.
		cut = 'all';
		let open!: () => void;
		writeGate.open = new Promise<void>((resolve) => { open = resolve; });
		writeGate.dialogHash = ctx.dialogHash;
		const late = await send(A, note.id, 'the only live one');
		await waitFor(async () => expect((await intentsOf(A.hash)).entries.length).toBe(1));
		await store.deleteNote(note.id);
		await waitFor(() => expect(store.deletions[note.id]).toMatchObject({ kind: 'waiting' }));
		expect(await lateEntries()).toEqual([]);
		expect((await intentsOf(A.hash)).entries).toHaveLength(1);
		const from = server.posts.length;

		// The write reaches the outbox, and its intent is resolved, after the
		// deletion read the outbox and before it reads the intents. The
		// message's own send gets no answer: neither the server nor the shape
		// shows it.
		cut = 'dialog_messages';
		intentsHook.beforeNextScan = async () => {
			open();
			await waitFor(async () => {
				expect((await lateEntries()).length).toBe(1);
				expect((await intentsOf(A.hash)).entries).toEqual([]);
			});
		};
		await store.driveDeletions();
		await pause(1_000);

		expect(server.posts.slice(from).filter((p) => p.relation === 'dialog_keys')).toEqual([]);
		expect(keyOf(ctx)?.deleted_flag).toBeFalsy();
		expect(store.deletions[note.id]).toMatchObject({ kind: 'waiting' });
		expect(stored(late)).toBeUndefined();
	}, 120_000);

	it('does not delete the key while the note\'s last message is accepted but not yet shown', async () => {
		await register(A);
		const { store, note, ids } = await noteWith(A, ['retracted already']);
		await A.app.$dialogs.deleteMessage({ noteId: note.id } as never, ids[0]);
		await waitFor(() => expect(stored(ids[0])?.deleted_flag).toBe(true));
		const from = server.posts.length;
		// The server takes the next message; the shape does not show it yet.
		server.hold('dialog_messages');
		const late = await send(A, note.id, 'accepted, not shown yet');
		await waitFor(async () => {
			expect(stored(late)).toBeTruthy();
			expect(await unsent(A)).toEqual([]);
		});

		await store.deleteNote(note.id);
		await pause(1_000);
		server.release('dialog_messages');
		await expectDeletedInOrder(A, note.id, [late], from);
	}, 120_000);

	it('writes nothing while the note\'s messages are not known, and goes on once they are', async () => {
		await register(A);
		const { note, ids } = await noteWith(A, ['one']);
		// The message is accepted before the reload: an entry still unconfirmed
		// would be sent again after it, a write that is not the deletion's.
		await waitFor(async () => expect(await unsent(A)).toEqual([]));
		// a reload: the note's dialog connects and does not catch up
		server.freeze('dialog_messages');
		await harness.startApp(A);
		await A.app.store.login(A.hash);
		const store = await listed();
		const from = server.posts.length;
		await store.deleteNote(note.id);
		await waitFor(() => expect(store.deletions[note.id]).toMatchObject({ kind: 'waiting', reason: expect.stringMatching(/not known/) }), 20_000);
		await pause(1_000);
		expect(server.posts.slice(from).filter((p) => p.relation !== 'user_cards')).toEqual([]);

		server.thaw('dialog_messages');
		await expectDeletedInOrder(A, note.id, ids, from);
	}, 120_000);

	it('takes in a message and a rename another device wrote meanwhile', async () => {
		await register(A);
		const { store, note, ids } = await noteWith(A, ['one']);
		const from = server.posts.length;
		cut = 'all';
		await store.deleteNote(note.id);

		// another device of the account, online, writes into the note and renames it
		cut = null;
		const B: Client = { ...newClient('Alice on another device'), vault: A.vault, hash: A.hash };
		await harness.startApp(B);
		await B.app.store.login(B.hash);
		const theirs = await send(B, note.id, 'from the other device');
		await waitFor(() => expect(stored(theirs)).toBeTruthy());
		await (await listed()).rename(note.id, 'Renamed elsewhere');

		await harness.startApp(A);
		await A.app.store.login(A.hash);
		await listed();
		reconnect();
		await expectDeletedInOrder(A, note.id, [...ids, theirs], from);
	}, 150_000);
});

describe('a deletion and what the server shows', () => {
	const retractionsOf = (messageId: string, from: number) => server.posts.slice(from)
		.filter((p) => p.relation === 'dialog_messages' && p.row.message_id === messageId && p.row.deleted_flag === true && p.result.status === 'ok');

	it('waits for a shape that has not caught up with its retractions, and retracts nothing twice', async () => {
		await register(A);
		const { store, note, ids, ctx } = await noteWith(A, ['one', 'two']);
		const from = server.posts.length;
		// the note's dialog stays live but keeps showing the messages as they were
		server.freeze('dialog_messages');

		await store.deleteNote(note.id);
		await waitFor(() => expect(ids.map((id) => retractionsOf(id, from).length)).toEqual([1, 1]));
		await waitFor(() => expect(store.deletions[note.id]).toMatchObject({ kind: 'waiting', reason: expect.stringMatching(/retractions/) }));
		await store.driveDeletions();
		await pause(2_000);
		expect(ids.map((id) => retractionsOf(id, from).length)).toEqual([1, 1]);
		expect(keyOf(ctx)?.deleted_flag).toBeFalsy();

		server.thaw('dialog_messages');
		await expectDeletedInOrder(A, note.id, ids, from);
		expect(ids.map((id) => retractionsOf(id, from).length)).toEqual([1, 1]);
	}, 120_000);

	it('removes the entry by what the server holds, not by this device\'s copy of the list', async () => {
		await register(A);
		const { store, note, ids, ctx } = await noteWith(A, ['one']);
		const from = server.posts.length;
		cut = 'user_storage';
		await store.deleteNote(note.id);
		await waitFor(() => expect(keyOf(ctx)?.deleted_flag).toBe(true));
		// the entry's removal is lost before it reached the server; this device's copy already shows it removed
		const slotWrites = async () => (await A.app.outbox.pendingEntries(A.hash)).filter((e) => e.relation === 'user_storage');
		await waitFor(async () => expect((await slotWrites()).length).toBe(1));
		await A.app.outbox.discardEntry((await slotWrites())[0].id);
		await waitFor(() => expect(store.notes.map((n) => n.id)).not.toContain(note.id));
		expect((await serverNotes(A)).ids).toContain(note.id);

		reconnect();
		await store.driveDeletions();
		await expectDeletedInOrder(A, note.id, ids, from);
		await waitFor(() => expect(store.deletions).toEqual({}));
	}, 120_000);
});

describe('a deletion\'s session and records', () => {
	it('records every deletion begun at once: none writes over another\'s', async () => {
		await register(A);
		const { beginNoteDeletion, deletionsOf } = await import('@/lib/notes/noteDeletion');
		const { pinActiveSession } = await import('@/lib/data/sessionGuard');
		const token = pinActiveSession(A.hash, 'test');
		const ids = ['1', '2', '3', '4', '5'].map((d) => d.repeat(32));
		await Promise.all(ids.map((id) => beginNoteDeletion(token, id)));
		expect(Object.keys(await deletionsOf(A.hash)).sort()).toEqual(ids);
	}, 60_000);

	it('writes nothing once its session is over, though a step was already under way', async () => {
		await register(A);
		const { note } = await noteWith(A, ['one']);
		// every write of the note has settled: the step goes as far as reading its evidence
		const { intentsOf } = await import('@/lib/data/intents');
		await waitFor(async () => {
			expect(await A.app.outbox.pendingEntries(A.hash)).toEqual([]);
			expect((await intentsOf(A.hash)).entries).toEqual([]);
		});
		const { beginNoteDeletion, stepNoteDeletion } = await import('@/lib/notes/noteDeletion');
		const { pinActiveSession } = await import('@/lib/data/sessionGuard');
		const token = pinActiveSession(A.hash, 'test');
		await beginNoteDeletion(token, note.id);
		const writes = { retract: vi.fn(), deleteKey: vi.fn(), removeEntry: vi.fn() };
		const posts = server.posts.length;
		let switched = false;

		// the account switches while the step reads its evidence
		const stepping = stepNoteDeletion(token, note.id, await noteOf(note.id), {
			...writes,
			listEntry: async () => {
				await A.app.store.registerNewUser({ name: 'Bob', lock: 'legacy' } as never);
				switched = true;
				return 'listed';
			},
		});
		await expect(stepping).rejects.toThrow(/fenced/);
		expect(switched).toBe(true);
		expect([writes.retract, writes.deleteKey, writes.removeEntry].map((w) => w.mock.calls.length)).toEqual([0, 0, 0]);
		await pause(1_000);
		expect(server.posts.slice(posts).filter((p) => p.relation.startsWith('dialog_'))).toEqual([]);
	}, 60_000);
});

describe('a phase this device wrote, superseded on the server', () => {
	const notesSignSkey = async () => {
		const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
		const keys = await EncryptionManagerPQ.getInstance().exportVaultKeys();
		return accountNotes({ signSkey: fromBase64(keys.sign_skey), cryptSkey: fromBase64(keys.crypt_skey) }).identity.signSkey;
	};
	const retractionsOf = (messageId: string, from: number) => server.posts.slice(from)
		.filter((p) => p.relation === 'dialog_messages' && p.row.message_id === messageId && p.row.deleted_flag === true && p.result.status === 'ok');

	it('retracts a message this device made live again over another device\'s retraction, though the shape shows only the retraction', async () => {
		await register(A);
		const { store, note, ids, ctx } = await noteWith(A, ['one']);
		const first = stored(ids[0])!;
		const firstAt = Number(first.owner_timestamp);
		// This device's clock reads at least two seconds past the message, so
		// its edit is signed later than the retraction below, at firstAt + 1.
		const realNow = Date.now.bind(Date);
		vi.spyOn(Date, 'now').mockImplementation(() => Math.max(realNow(), (firstAt + 2) * 1000));
		// This device edits the message while it still shows it live; the edit waits to be sent.
		cut = 'all';
		await A.app.$dialogs.editMessage({ noteId: note.id } as never, ids[0], 'edited here');
		// Meanwhile another device retracts it, older than the edit; this device's shape shows the retraction, then stays behind.
		const retraction = await buildNoteRetractionRow(ctx, {
			message_id: ids[0], dialog_hash: ctx.dialogHash, sender_hash: ctx.authorHash,
			sign_hash: first.sign_hash as string, owner_timestamp: firstAt,
		}, { refs: {}, ownerTimestamp: firstAt + 1 });
		server.table('dialog_messages').set(ids[0], signRow('dialog_messages', retraction, await notesSignSkey()) as never);
		server.freeze('dialog_messages');
		const from = server.posts.length;
		// The edit is sent: newer than the retraction, the server takes it, and the message is live again.
		reconnect();
		await waitFor(() => expect(stored(ids[0])).toMatchObject({ deleted_flag: false }));
		await waitFor(async () => expect(await unsent(A)).toEqual([]));
		expect(Number(stored(ids[0])!.owner_timestamp)).toBeGreaterThan(firstAt + 1);
		expect(server.frozen.get('dialog_messages')!.get(ids[0])).toMatchObject({ deleted_flag: true });

		await store.deleteNote(note.id);
		await pause(1_500);
		// No dialog key deleted while the message is live on the server.
		const keyDeletion = server.posts.slice(from).find((p) => p.relation === 'dialog_keys' && p.row.deleted_flag === true && p.result.status === 'ok');
		if (keyDeletion) expect(stored(ids[0])?.deleted_flag).toBe(true);

		server.thaw('dialog_messages');
		await expectDeletedInOrder(A, note.id, ids, from);
		await waitFor(() => expect(store.deletions).toEqual({}));
	}, 120_000);

	it('retracts again a message whose newer live revision another device wrote over the retraction', async () => {
		await register(A);
		const { store, note, ids, ctx } = await noteWith(A, ['one']);
		const from = server.posts.length;
		// the shape stays behind while this device's retraction lands
		server.freeze('dialog_messages');
		await store.deleteNote(note.id);
		await waitFor(() => expect(retractionsOf(ids[0], from).length).toBe(1));
		await waitFor(() => expect(store.deletions[note.id]).toMatchObject({ kind: 'waiting', reason: expect.stringMatching(/retractions/) }));

		// another device's edit, verified, newer than the retraction: the message is live again
		const tombstone = stored(ids[0])!;
		const edit = await buildNoteEditRow(ctx, {
			message_id: ids[0], dialog_hash: ctx.dialogHash, sender_hash: ctx.authorHash,
			sign_hash: tombstone.sign_hash as string, owner_timestamp: Number(tombstone.owner_timestamp),
		}, { parts: [{ kind: 'text', text: 'back again' }], refs: {}, ownerTimestamp: Number(tombstone.owner_timestamp) + 1 });
		server.table('dialog_messages').set(ids[0], signRow('dialog_messages', edit, await notesSignSkey()) as never);
		server.thaw('dialog_messages');

		await expectDeletedInOrder(A, note.id, ids, from);
		expect(retractionsOf(ids[0], from).length).toBe(2);
		await waitFor(() => expect(store.deletions).toEqual({}));
	}, 120_000);

	it('deletes again a dialog key whose newer live revision another device wrote over the deletion', async () => {
		await register(A);
		const { store, note, ids, ctx } = await noteWith(A, ['one']);
		await A.app.$dialogs.deleteMessage({ noteId: note.id } as never, ids[0]);
		await waitFor(() => expect(stored(ids[0])?.deleted_flag).toBe(true));
		const from = server.posts.length;
		server.freeze('dialog_keys');
		await store.deleteNote(note.id);
		await waitFor(() => expect(keyOf(ctx)?.deleted_flag).toBe(true));
		await waitFor(() => expect(store.deletions[note.id]).toMatchObject({ kind: 'waiting', reason: expect.stringMatching(/dialog key/) }));
		// the shape behind is waited for: the key is deleted once
		const keyDeletions = () => server.posts.slice(from).filter((p) => p.relation === 'dialog_keys' && p.row.deleted_flag === true && p.result.status === 'ok');
		await store.driveDeletions();
		await pause(1_500);
		expect(keyDeletions().length).toBe(1);

		// another device's live key, verified, newer than the deletion
		const deleted = keyOf(ctx)!;
		const live = await buildNoteDialogKeyRow(ctx, Number(deleted.owner_timestamp) + 1);
		server.table('dialog_keys').set(`${ctx.dialogHash}|${ctx.authorHash}`, signRow('dialog_keys', live, await notesSignSkey()) as never);
		server.thaw('dialog_keys');

		await waitFor(async () => {
			expect(keyOf(ctx)?.deleted_flag).toBe(true);
			expect((await serverNotes(A)).ids).not.toContain(note.id);
		});
		expect(keyDeletions().length).toBe(2);
		await waitFor(() => expect(store.deletions).toEqual({}));
	}, 120_000);
});
