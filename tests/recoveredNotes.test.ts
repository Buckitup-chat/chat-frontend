// @vitest-environment jsdom
// Recovered notes (notes.store.ts `recovered`, SDK noteDialogDirectory): the
// dialogs the notes identity keeps that the list does not name. Found from its
// own dialog_keys rows, read with no credential of the account; read, never
// written to, and deleted like a note — messages, then the key, with no entry
// to remove.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fromBase64 } from '@buckitup/pq-client/signature';
import { deriveRootSlotUuid } from '@buckitup/pq-client/slotId';
import { accountNotes } from '@buckitup/pq-client/notes';
import { noteDialogContext } from '@buckitup/pq-client/noteDialog';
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

const OWNER = 'u_' + 'e'.repeat(128);
const waitFor = (check: () => unknown, timeout = 30_000) => vi.waitFor(check, { timeout, interval: 100 });

let cut = false;
const reconnect = () => {
	cut = false;
	harness.goOnline();
	window.dispatchEvent(new Event('online'));
};

const notesStore = async () => (await import('@/store/notes.store')).useNotesStore();
const listed = async () => {
	const store = await notesStore();
	await waitFor(() => expect(store.state.kind).toBe('listed'));
	return store;
};
const keysOf = async () => {
	const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
	const keys = await EncryptionManagerPQ.getInstance().exportVaultKeys();
	return { keys, notes: accountNotes({ signSkey: fromBase64(keys.sign_skey), cryptSkey: fromBase64(keys.crypt_skey) }) };
};
const send = async (client: Client, noteId: string, text: string) =>
	(await client.app.$dialogs.sendMessage({ noteId } as never, text, () => {})) as unknown as string;
const stored = (messageId: string) => server.table('dialog_messages').get(messageId);

/** Writes the notes slot whole, as another device's change would. */
const writeSlotWithout = async (client: Client, noteId: string) => {
	const { _getStorageJsonCodecForTests } = await import('@/lib/data/storageIntent');
	const { putStorageRow } = await import('@/lib/data/userStorage');
	const { keys } = await keysOf();
	const codec = _getStorageJsonCodecForTests()!;
	const rowOf = (uuid: string) => server.table('user_storage').get(`${client.hash}|${uuid}`) as { value_b64?: string } | undefined;
	const root = await codec.decrypt(rowOf(deriveRootSlotUuid(fromBase64(keys.crypt_skey)))!.value_b64!);
	const uuid = (root.slots as Record<string, string>).notes;
	const value = await codec.decrypt(rowOf(uuid)!.value_b64!) as { notes: Record<string, unknown> };
	const notes = { ...value.notes };
	delete notes[noteId];
	const { valueB64 } = await codec.encrypt({ ...value, notes });
	await putStorageRow({ userHash: client.hash, uuid, valueB64, hashB64: null, signSkey: fromBase64(keys.sign_skey) });
	return uuid;
};

/** Rewrites the notes slot's entries whole, as another device's change would. */
const rewriteEntries = async (client: Client, change: (notes: Record<string, unknown>) => Record<string, unknown>) => {
	const { _getStorageJsonCodecForTests } = await import('@/lib/data/storageIntent');
	const { putStorageRow } = await import('@/lib/data/userStorage');
	const { keys } = await keysOf();
	const codec = _getStorageJsonCodecForTests()!;
	const rowOf = (uuid: string) => server.table('user_storage').get(`${client.hash}|${uuid}`) as { value_b64?: string } | undefined;
	const root = await codec.decrypt(rowOf(deriveRootSlotUuid(fromBase64(keys.crypt_skey)))!.value_b64!);
	const uuid = (root.slots as Record<string, string>).notes;
	const value = await codec.decrypt(rowOf(uuid)!.value_b64!) as { notes: Record<string, unknown> };
	const { valueB64 } = await codec.encrypt({ ...value, notes: change(value.notes) });
	await putStorageRow({ userHash: client.hash, uuid, valueB64, hashB64: null, signSkey: fromBase64(keys.sign_skey) });
};

/** A named note and one whose entry is gone: its dialog is recovered. Both with messages on the server. */
const withRecovered = async (client: Client) => {
	const store = await listed();
	const { note: named } = await store.create('Named');
	const { note: lost } = await store.create('Lost');
	const namedMessage = await send(client, named.id, 'in the named one');
	const lostMessages = [await send(client, lost.id, 'kept one'), await send(client, lost.id, 'kept two')];
	await waitFor(() => expect([namedMessage, ...lostMessages].every((id) => stored(id))).toBe(true));
	const slotUuid = await writeSlotWithout(client, lost.id);
	const { notes } = await keysOf();
	const ctx = noteDialogContext(notes, lost.id);
	await waitFor(() => expect(store.recovered.map((n) => n.peerHash)).toEqual([ctx.peerHash]));
	return { store, named, lost, lostMessages, namedMessage, ctx, slotUuid };
};

let A: Client;
beforeEach(() => {
	server.reset();
	net.mode = 'online';
	cut = false;
	server.route = (url) => {
		if (cut && (url.endsWith('/ingest_each') || url.endsWith('/challenge'))) throw new TypeError('Failed to fetch');
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: { user_hash: OWNER } });
		const where = /\/shapes\?table=user_cards&where=([^&]+)/.exec(url)?.[1];
		if (!where) return undefined;
		const hash = /user_hash='([^']+)'/.exec(decodeURIComponent(where))?.[1];
		const row = hash ? server.table('user_cards').get(hash) : undefined;
		return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
	};
	A = newClient('Alice');
});
afterEach(() => stopAll());

describe('recovered notes', () => {
	it('are the notes identity\'s dialogs the list does not name, and only those', async () => {
		await register(A);
		const { store, named, ctx } = await withRecovered(A);
		expect(store.notes.map((n) => n.id)).toEqual([named.id]);
		expect(store.recovered).toEqual([{ peerHash: ctx.peerHash, dialogHash: ctx.dialogHash }]);
		// a note the list names is never also recovered, nor one deleted to the end
		await store.deleteNote(named.id);
		await waitFor(() => expect(store.deletions).toEqual({}));
		await store.load();
		expect(store.recovered).toEqual([{ peerHash: ctx.peerHash, dialogHash: ctx.dialogHash }]);
	}, 120_000);

	it('leave out a key row that does not verify as the notes identity\'s', async () => {
		await register(A);
		const { store, ctx } = await withRecovered(A);
		const key = server.table('dialog_keys').get(`${ctx.dialogHash}|${ctx.authorHash}`)!;
		const forged = String(key.sign_b64);
		server.table('dialog_keys').set(`${ctx.dialogHash}|${ctx.authorHash}`, { ...key, sign_b64: (forged[0] === 'A' ? 'B' : 'A') + forged.slice(1) } as never);
		harness.goOnline();
		await store.load();
		await waitFor(() => expect(store.recovered).toEqual([]));
	}, 60_000);

	it('are read as the notes identity\'s, and take no new message or edit', async () => {
		await register(A);
		const { ctx, lostMessages } = await withRecovered(A);
		const target = { notePeer: ctx.peerHash } as never;
		const identity = A.app.$dialogs.getDialogIdentity(target)!;
		expect([identity.dialogHash, identity.noteId, identity.selfHash]).toEqual([ctx.dialogHash, null, ctx.authorHash]);
		const read = await Promise.all(lostMessages.map((id) => A.app.$dialogs.decryptMessageRow(stored(id)!)));
		expect(read.map((r: { text: string; isMine: boolean }) => [r.text, r.isMine])).toEqual([['kept one', true], ['kept two', true]]);

		const posts = server.posts.length;
		await expect(A.app.$dialogs.sendMessage(target, 'new', () => {})).rejects.toThrow(/recovered note takes no new message/);
		await expect(A.app.$dialogs.editMessage(target, lostMessages[0], 'edited')).rejects.toThrow(/recovered note takes no edit/);
		expect(server.posts.slice(posts).filter((p) => p.relation === 'dialog_messages')).toEqual([]);
	}, 60_000);

	it('do not hold up the list\'s own notes: those are known as notes, never contacts, though the keys cannot be read', async () => {
		await register(A);
		const { named } = await withRecovered(A);
		const { notes } = await keysOf();
		const peer = notes.peerHash(named.id);
		// a reload, no note opened: the notes identity's keys never catch up
		server.freeze('dialog_keys', () => false);
		await harness.startApp(A);
		await A.app.store.login(A.hash);
		const store = await listed();
		expect(store.notes.map((n) => n.id)).toContain(named.id);
		const posts = server.posts.length;
		await expect(A.app.$dialogs.sendMessage(peer, 'to a note as a contact', () => {})).rejects.toThrow(/not a contact/);
		const { isNoteDialog } = await import('@/lib/data/noteDialogs');
		expect(isNoteDialog(noteDialogContext(notes, named.id).dialogHash)).toBe(true);
		expect(server.posts.slice(posts)).toEqual([]);
	}, 90_000);

	it('are unavailable, not none, while the notes identity\'s keys cannot be read live', async () => {
		await register(A);
		await withRecovered(A);
		server.freeze('dialog_keys', () => false);
		await harness.startApp(A);
		await A.app.store.login(A.hash);
		const store = await listed();
		await waitFor(() => expect(store.recoveredState).toMatchObject({ kind: 'unavailable' }), 20_000);
		expect(store.recovered).toEqual([]);
		server.thaw('dialog_keys');
		await store.load();
		await waitFor(() => expect(store.recovered.length).toBe(1));
	}, 90_000);
});

describe('deleting a recovered note', () => {
	/** Its messages retracted, then its key deleted — and nothing written to the list. */
	const expectDeleted = async (ctx: { dialogHash: string; authorHash: string }, messageIds: string[], from: number, slotUuid: string) => {
		await waitFor(() => {
			expect(messageIds.map((id) => stored(id)?.deleted_flag)).toEqual(messageIds.map(() => true));
			expect(server.table('dialog_keys').get(`${ctx.dialogHash}|${ctx.authorHash}`)?.deleted_flag).toBe(true);
		});
		const posts = server.posts.slice(from).map((p, i) => ({ ...p, i })).filter((p) => p.result.status === 'ok');
		const retractions = posts.filter((p) => p.relation === 'dialog_messages' && p.row.deleted_flag === true);
		const keyDeletion = posts.find((p) => p.relation === 'dialog_keys' && p.row.deleted_flag === true)!;
		expect(new Set(retractions.map((p) => p.row.message_id))).toEqual(new Set(messageIds));
		expect(Math.max(...retractions.map((p) => p.i))).toBeLessThan(keyDeletion.i);
		expect(posts.filter((p) => p.relation === 'user_storage' && (p.row as { uuid?: string }).uuid === slotUuid)).toEqual([]);
	};

	it('retracts its messages, then deletes its key; it is recovered no more', async () => {
		await register(A);
		const { store, ctx, lostMessages, slotUuid } = await withRecovered(A);
		const from = server.posts.length;
		await store.deleteRecovered(ctx.peerHash);
		await expectDeleted(ctx, lostMessages, from, slotUuid);
		await waitFor(() => expect(store.deletions).toEqual({}));
		await store.load();
		expect(store.recovered).toEqual([]);
	}, 120_000);

	it('goes on after a reload once the connection is back', async () => {
		await register(A);
		const { store, ctx, lostMessages, slotUuid } = await withRecovered(A);
		const from = server.posts.length;
		cut = true;
		await store.deleteRecovered(ctx.peerHash);
		await waitFor(() => expect(store.deletions[`peer:${ctx.peerHash}`]).toBeTruthy());

		await harness.startApp(A);
		await A.app.store.login(A.hash);
		const reloaded = await listed();
		await waitFor(() => expect(reloaded.deletions[`peer:${ctx.peerHash}`]).toBeTruthy());
		reconnect();
		await expectDeleted(ctx, lostMessages, from, slotUuid);
		await waitFor(() => expect(reloaded.deletions).toEqual({}));
	}, 120_000);

	it('writes nothing while the server\'s list is not known, though this device\'s copy shows it', async () => {
		await register(A);
		const { ctx, lostMessages, slotUuid } = await withRecovered(A);
		// a reload: this device's copy of the list is known, the server's account storage does not catch up
		server.freeze('user_storage', () => false);
		await harness.startApp(A);
		await A.app.store.login(A.hash);
		const store = await listed();
		await waitFor(() => expect(store.recovered.map((n) => n.peerHash)).toEqual([ctx.peerHash]));
		const from = server.posts.length;
		await store.deleteRecovered(ctx.peerHash);
		await waitFor(() => expect(store.deletions[`peer:${ctx.peerHash}`]).toMatchObject({ kind: 'waiting', reason: expect.stringMatching(/list_entry/) }), 20_000);
		expect(server.posts.slice(from).filter((p) => p.relation.startsWith('dialog_'))).toEqual([]);

		server.thaw('user_storage');
		await store.driveDeletions();
		await expectDeleted(ctx, lostMessages, from, slotUuid);
	}, 120_000);

	it('places an entry with malformed metadata as the list\'s own, and skips a key that is not a note id', async () => {
		await register(A);
		const { store, named, ctx, lostMessages, slotUuid } = await withRecovered(A);
		// the named note's metadata is malformed under its valid id; a key that is no note id appears
		await rewriteEntries(A, (notes) => ({ ...notes, [named.id]: { name: 42 }, 'not-a-note-id': { name: 'stray', created_at: 0 } }));
		await store.load();
		await waitFor(() => expect(store.state).toMatchObject({ kind: 'listed', invalid: expect.arrayContaining([named.id, 'not-a-note-id']) }));
		// the malformed entry is still the list's note, not a recovered one
		expect(store.recovered.map((n) => n.peerHash)).toEqual([ctx.peerHash]);

		// and the stray key does not stop a recovered note's deletion from reading the list
		const from = server.posts.length;
		await store.deleteRecovered(ctx.peerHash);
		await expectDeleted(ctx, lostMessages, from, slotUuid);
	}, 120_000);

	it('refuses a peer that is not a recovered note', async () => {
		await register(A);
		const { store, named } = await withRecovered(A);
		const { notes } = await keysOf();
		await expect(store.deleteRecovered(notes.peerHash(named.id))).rejects.toThrow(/not a recovered note/);
		await expect(store.deleteRecovered('u_' + 'f'.repeat(128))).rejects.toThrow(/not a recovered note/);
	}, 60_000);
});
