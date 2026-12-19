// @vitest-environment jsdom
// Editing and retracting a message of a note (pq_notes_to_self.proposed.md):
// each revision is the notes identity's, built over the message's trusted
// base by the SDK, signed and proven by the notes identity through the
// account's outbox — live, offline, after a reload, and never in another
// account's session.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { accountNotes } from '@buckitup/pq-client/notes';
import { buildNoteEditRow, buildNoteRetractionRow, noteDialogContext } from '@buckitup/pq-client/noteDialog';
import { signRow, verifyRow } from '@buckitup/pq-client/rows';
import { fromBase64 } from '@buckitup/pq-client/signature';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';

const { server, net, goOnline, register, stopAll, newClient, proofIsValid } = harness;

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

const NOTE_ID = '00112233445566778899aabbccddeeff';
const NOTE = { noteId: NOTE_ID } as never;
const OTHER_NOTE_ID = 'ffeeddccbbaa99887766554433221100';
const OTHER_NOTE = { noteId: OTHER_NOTE_ID } as never;
const OWNER = 'u_' + 'e'.repeat(128);

/** The note's dialog as the account derives it from its keys alone. */
const notesOf = async () => {
	const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
	const keys = await EncryptionManagerPQ.getInstance().exportVaultKeys();
	return accountNotes({ signSkey: fromBase64(keys.sign_skey), cryptSkey: fromBase64(keys.crypt_skey) });
};
const noteOf = async (noteId = NOTE_ID) => noteDialogContext(await notesOf(), noteId);

/** A revision of the message by another device of the account, on the server: an edit, or a retraction. */
const fromAnotherDevice = async (messageId: string, text: string | null) => {
	const ctx = await noteOf();
	const current = stored(messageId)!;
	const base = {
		message_id: messageId, dialog_hash: ctx.dialogHash, sender_hash: ctx.authorHash,
		sign_hash: current.sign_hash as string, owner_timestamp: Number(current.owner_timestamp),
	};
	const ownerTimestamp = Number(current.owner_timestamp) + 1;
	const row = text === null
		? await buildNoteRetractionRow(ctx, base, { refs: {}, ownerTimestamp })
		: await buildNoteEditRow(ctx, base, { parts: [{ kind: 'text', text }], refs: {}, ownerTimestamp });
	const signed = signRow('dialog_messages', row, (await notesOf()).identity.signSkey);
	server.table('dialog_messages').set(messageId, signed as never);
	return signed;
};

/** A note's edit stored and not yet built, as one stored before a change from another device arrived. */
const storedEdit = async (client: Client, messageId: string, text: string) => {
	const ctx = await noteOf();
	const { enqueueIntent } = await import('@/lib/data/intents');
	const id = await enqueueIntent({
		kind: 'edit', relation: 'dialog_messages', noteId: NOTE_ID, peerHash: ctx.peerHash, dialogHash: ctx.dialogHash,
		messageId, ownerHash: client.hash, parts: [{ kind: 'text', text }], observedTails: {},
	} as never, client.hash, 'dialog_messages');
	return id!;
};
const intentOf = async (id: string) => (await (await import('@/lib/data/intents')).getIntent(id))?.intent as { resolved?: boolean; outcome?: string } | undefined;

type Outcome = { messageId: string; status: string };
const send = async (client: Client, text: string, note = NOTE): Promise<string> =>
	(await client.app.$dialogs.sendMessage(note, text, () => {})) as unknown as string;
const edit = (client: Client, messageId: string, text: string, note = NOTE) =>
	client.app.$dialogs.editMessage(note, messageId, text) as Promise<Outcome>;
const retract = (client: Client, messageId: string, note = NOTE) =>
	client.app.$dialogs.deleteMessage(note, messageId) as Promise<Outcome>;
const pendingMessages = async (client: Client) =>
	(await client.app.outbox.pendingEntries(client.hash)).filter((e) => e.relation === 'dialog_messages');
const stored = (messageId: string) => server.table('dialog_messages').get(messageId);
const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 20_000, interval: 100 });

/** The message as the server holds it: the notes identity's, signed by it, over `parentSignHash`; and what it reads as. */
const expectRevision = async (client: Client, messageId: string, parentSignHash: string, read: Record<string, unknown>) => {
	const ctx = await noteOf();
	const row = stored(messageId)!;
	expect([row.sender_hash, row.dialog_hash, row.parent_sign_hash]).toEqual([ctx.authorHash, ctx.dialogHash, parentSignHash]);
	expect(verifyRow('dialog_messages', row, ctx.authorSignPkey())).toEqual({ status: 'ok' });
	// every request proven by its rows' author, the account never for the note's
	expect(server.proofs.every(proofIsValid)).toBe(true);
	expect(server.posts.filter((p) => p.relation === 'dialog_messages' && p.row.message_id === messageId).every((p) => p.row.sender_hash === ctx.authorHash)).toBe(true);
	client.app.$dialogs.getDialogIdentity(NOTE);
	expect(await client.app.$dialogs.decryptMessageRow(row)).toMatchObject(read);
};

/** A message of the note, delivered: its id and the revision the server holds. */
const delivered = async (client: Client, text: string) => {
	const messageId = await send(client, text);
	await waitFor(() => expect(stored(messageId)).toBeTruthy());
	return { messageId, signHash: stored(messageId)!.sign_hash as string };
};

// The connection is lost for writes: every write and its challenge fails as
// a network error does, so the outbox queues them as it does offline. Reads
// go on: the note's dialog is already known here (this harness's cold
// offline mode never loads a collection, which an edit reads its base from).
let writesCut = false;
const goOffline = () => { writesCut = true; };
const backOnline = () => { writesCut = false; goOnline(); };

let A: Client;
beforeEach(() => {
	server.reset();
	net.mode = 'online';
	writesCut = false;
	server.route = (url) => {
		if (writesCut && (url.endsWith('/ingest_each') || url.endsWith('/challenge'))) throw new TypeError('Failed to fetch');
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

describe('editing a note\'s message', () => {
	it('replaces its text with a revision the notes identity signs over the one before, and keeps the history', async () => {
		await register(A);
		const { messageId, signHash } = await delivered(A, 'milk');
		await expect(edit(A, messageId, 'milk, eggs')).resolves.toMatchObject({ messageId, status: 'dispatched' });
		await waitFor(() => expect(stored(messageId)!.parent_sign_hash).toBe(signHash));
		await expectRevision(A, messageId, signHash, { decrypted: true, text: 'milk, eggs', isMine: true });

		// the first revision is archived, and reads as it was
		const ctx = await noteOf();
		const history = await A.app.$dialogs.getMessageHistory(ctx.dialogHash, messageId);
		expect(history.map((h: { text: string; verified: boolean }) => [h.text, h.verified])).toContainEqual(['milk', true]);
	}, 60_000);

	it('written offline over a message not sent yet, goes after it once online, in order', async () => {
		await register(A);
		goOffline();
		const messageId = await send(A, 'draft');
		await waitFor(async () => expect((await A.app.outbox.pendingEntries(A.hash)).some((e) => e.relation === 'dialog_messages')).toBe(true));
		// it is stored behind the message in the outbox, and says so
		await expect(edit(A, messageId, 'final')).resolves.toMatchObject({ messageId, status: 'queued' });
		expect((await pendingMessages(A)).map((e) => (e.mutations[0] as { type?: string }).type)).toEqual(['insert', 'update']);
		expect(stored(messageId)).toBeUndefined();

		backOnline();
		await waitFor(() => expect(stored(messageId)?.parent_sign_hash).toBeTruthy());
		const posted = server.posts.filter((p) => p.relation === 'dialog_messages' && p.row.message_id === messageId && p.result.status === 'ok');
		expect(posted.map((p) => p.row.parent_sign_hash ? 'edit' : 'message')).toEqual(['message', 'edit']);
		await expectRevision(A, messageId, posted[0].row.sign_hash as string, { decrypted: true, text: 'final', isMine: true });
	}, 60_000);

	it('written offline goes after a reload, signed by the notes identity there too', async () => {
		await register(A);
		const { messageId, signHash } = await delivered(A, 'call mum');
		goOffline();
		await expect(edit(A, messageId, 'call mum on sunday')).resolves.toMatchObject({ status: 'queued' });
		await waitFor(async () => expect((await A.app.outbox.pendingEntries(A.hash)).some((e) => e.relation === 'dialog_messages' && e.signer)).toBe(true));

		await harness.startApp(A);
		await A.app.store.login(A.hash);
		backOnline();
		await waitFor(() => expect(stored(messageId)!.parent_sign_hash).toBe(signHash));
		await expectRevision(A, messageId, signHash, { decrypted: true, text: 'call mum on sunday', isMine: true });
	}, 60_000);

	it('waiting offline in one account is neither sent nor dropped by another account\'s session', async () => {
		await register(A);
		const { messageId, signHash } = await delivered(A, 'mine');
		goOffline();
		await expect(edit(A, messageId, 'still mine')).resolves.toMatchObject({ status: 'queued' });
		await waitFor(async () => expect((await A.app.outbox.pendingEntries(A.hash)).some((e) => e.relation === 'dialog_messages')).toBe(true));

		backOnline();
		await A.app.store.registerNewUser({ name: 'Bob', lock: 'legacy' } as never);
		await new Promise((resolve) => setTimeout(resolve, 7_000));
		expect(stored(messageId)!.sign_hash).toBe(signHash);

		await A.app.store.login(A.hash);
		backOnline();
		await waitFor(() => expect(stored(messageId)!.parent_sign_hash).toBe(signHash));
		await expectRevision(A, messageId, signHash, { decrypted: true, text: 'still mine', isMine: true });
	}, 60_000);

	it('takes text, replies and files, no gallery grant', async () => {
		await register(A);
		const { messageId } = await delivered(A, 'plain');
		await expect(A.app.$dialogs.editMessage(NOTE, messageId, [{ kind: 'avatar_gallery_access', galleryUuid: 'g', galleryKeyB64: 'k' }]))
			.rejects.toThrow(/text, replies and files only/);
	}, 60_000);
});

describe('retracting a note\'s message', () => {
	it('leaves a tombstone the notes identity signs over the message', async () => {
		await register(A);
		const { messageId, signHash } = await delivered(A, 'secret');
		await retract(A, messageId);
		await waitFor(() => expect(stored(messageId)!.deleted_flag).toBe(true));
		await expectRevision(A, messageId, signHash, { decrypted: true, text: '' });
		expect(JSON.stringify(stored(messageId))).not.toContain('secret');
	}, 60_000);

	it('takes no edit afterwards, and a second retraction sends nothing', async () => {
		await register(A);
		const { messageId } = await delivered(A, 'gone soon');
		await retract(A, messageId);
		await waitFor(() => expect(stored(messageId)!.deleted_flag).toBe(true));
		const tombstone = stored(messageId)!.sign_hash;
		const posts = server.posts.length;

		await retract(A, messageId);
		await expect(A.app.$dialogs.editMessage(NOTE, messageId, 'back again')).rejects.toThrow(/deleted/);
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(server.posts.length).toBe(posts);
		expect(stored(messageId)!.sign_hash).toBe(tombstone);
		// nothing is left waiting to be sent
		const { intentsOf } = await import('@/lib/data/intents');
		expect((await intentsOf(A.hash)).entries.filter((e) => (e.intent as { messageId?: string }).messageId === messageId && !(e.intent as { resolved?: boolean }).resolved)).toEqual([]);
		expect(await A.app.outbox.pendingEntries(A.hash)).toEqual([]);
	}, 60_000);

	it('written offline goes after a reload', async () => {
		await register(A);
		const { messageId, signHash } = await delivered(A, 'temporary');
		goOffline();
		await expect(retract(A, messageId)).resolves.toMatchObject({ status: 'queued' });
		await waitFor(async () => expect((await A.app.outbox.pendingEntries(A.hash)).some((e) => e.relation === 'dialog_messages' && e.signer)).toBe(true));

		await harness.startApp(A);
		await A.app.store.login(A.hash);
		backOnline();
		await waitFor(() => expect(stored(messageId)!.deleted_flag).toBe(true));
		await expectRevision(A, messageId, signHash, { decrypted: true, text: '' });
	}, 60_000);
});

describe('a note\'s revision with no connection at all', () => {
	it('builds on what the device knows while the note\'s shape never finishes loading', async () => {
		await register(A);
		const { messageId, signHash } = await delivered(A, 'known here');
		// the rows already here stay readable; the shape never catches up
		net.mode = 'offline-warm';
		await expect(edit(A, messageId, 'known here, edited')).resolves.toMatchObject({ messageId, status: 'dispatched' });
		await expectRevision(A, messageId, signHash, { decrypted: true, text: 'known here, edited', isMine: true });
	}, 60_000);

	it('writes, edits and retracts a message offline, and they go in order once online', async () => {
		await register(A);
		net.mode = 'offline';
		const messageId = await send(A, 'first draft');
		await waitFor(async () => expect((await pendingMessages(A)).length).toBe(1));

		await expect(edit(A, messageId, 'second draft')).resolves.toMatchObject({ messageId, status: 'queued' });
		await expect(retract(A, messageId)).resolves.toMatchObject({ messageId, status: 'queued' });
		await expect(edit(A, messageId, 'too late')).rejects.toThrow(/deleted/);
		expect(server.posts.filter((p) => p.relation === 'dialog_messages')).toEqual([]);

		goOnline();
		await waitFor(() => expect(stored(messageId)?.deleted_flag).toBe(true));
		const posted = server.posts.filter((p) => p.relation === 'dialog_messages' && p.result.status === 'ok');
		expect(posted.map((p) => [p.row.parent_sign_hash ?? null, p.row.deleted_flag ?? false]))
			.toEqual([[null, false], [posted[0].row.sign_hash, false], [posted[1].row.sign_hash, true]]);
		await expectRevision(A, messageId, posted[1].row.sign_hash as string, { decrypted: true, text: '' });
	}, 90_000);
});

describe('what a note\'s revision returns', () => {
	it('is queued while it cannot go, and goes from there', async () => {
		await register(A);
		const { messageId, signHash } = await delivered(A, 'queued');
		goOffline();
		await expect(edit(A, messageId, 'queued, then sent')).resolves.toMatchObject({ messageId, status: 'queued' });
		expect((await pendingMessages(A)).length).toBe(1);
		backOnline();
		await waitFor(() => expect(stored(messageId)!.parent_sign_hash).toBe(signHash));
	}, 60_000);

	it('fails when the server refuses it and nothing is left to send', async () => {
		await register(A);
		const { messageId, signHash } = await delivered(A, 'refused');
		server.reject = (relation, row) => (relation === 'dialog_messages' && row.parent_sign_hash
			? { status: 'error', error: 'validation_failed', details: { content_b64: ['is invalid'] }, permanent422: true }
			: null);
		await expect(edit(A, messageId, 'never stands')).rejects.toThrow();
		expect(await pendingMessages(A)).toEqual([]);
		expect(stored(messageId)!.sign_hash).toBe(signHash);
	}, 60_000);
});

describe('two notes of one account', () => {
	it('a revision through one note never takes the other note\'s message as its base', async () => {
		await register(A);
		const delivered2 = await send(A, 'in the other note', OTHER_NOTE);
		await waitFor(() => expect(stored(delivered2)).toBeTruthy());
		goOffline();
		const queued2 = await send(A, 'queued in the other note', OTHER_NOTE);
		await waitFor(async () => expect((await pendingMessages(A)).length).toBe(1));
		const posts = server.posts.length;

		// found by its id among the account's accepted rows: the other note's
		await expect(edit(A, delivered2, 'hijack')).rejects.toThrow(/not a message of this note/);
		// found by its id among the account's queued rows: the other note's
		await expect(edit(A, queued2, 'hijack')).rejects.toThrow(/not a message of this note/);
		await expect(retract(A, queued2)).rejects.toThrow(/not a message of this note/);

		// nothing was stored for either note
		const { intentsOf } = await import('@/lib/data/intents');
		const revisions = (await intentsOf(A.hash)).entries.filter((e) => ['edit', 'delete'].includes((e.intent as { kind?: string }).kind ?? ''));
		expect(revisions).toEqual([]);
		expect((await pendingMessages(A)).map((e) => (e.mutations[0] as { type?: string }).type)).toEqual(['insert']);

		// an intent naming this note over the other's message is refused where it is built too
		const ctx = await noteOf();
		const { materializeMessageIntent, pinActiveSession } = await import('@/lib/data/messageIntent');
		await expect(materializeMessageIntent({
			kind: 'edit', relation: 'dialog_messages', noteId: NOTE_ID, peerHash: ctx.peerHash, dialogHash: ctx.dialogHash,
			messageId: queued2, ownerHash: A.hash, parts: [{ kind: 'text', text: 'hijack' }], observedTails: {},
		} as never, pinActiveSession(A.hash, 'test'))).rejects.toThrow(/not a message of this note/);

		backOnline();
		await waitFor(() => expect(stored(queued2)).toBeTruthy());
		expect(server.posts.slice(posts).filter((p) => p.relation === 'dialog_messages').every((p) => !p.row.parent_sign_hash)).toBe(true);
		expect([stored(delivered2)!.parent_sign_hash, stored(queued2)!.parent_sign_hash]).toEqual([null, null]);
		expect(stored(queued2)!.dialog_hash).toBe((await noteOf(OTHER_NOTE_ID)).dialogHash);
	}, 60_000);
});

describe('the base a note\'s revision builds on', () => {
	it('is the latest verified revision once the note\'s shape goes live, not an older one already known here', async () => {
		await register(A);
		const { messageId } = await delivered(A, 'v1');
		// an edit stored here, then a reload: the device's copy holds v1 while the
		// shape connects, and the shape brings v2 from another device
		await storedEdit(A, messageId, 'v3');
		server.freeze('dialog_messages');
		const theirs = await fromAnotherDevice(messageId, 'v2 from the other device');
		setTimeout(() => server.thaw('dialog_messages'), 1_000);
		await harness.startApp(A);
		await A.app.store.login(A.hash);

		await waitFor(() => expect(stored(messageId)!.parent_sign_hash).toBe(theirs.sign_hash));
		await expectRevision(A, messageId, theirs.sign_hash as string, { decrypted: true, text: 'v3', isMine: true });
	}, 60_000);

	it('is the copy known here when the shape stays behind', async () => {
		await register(A);
		const { messageId, signHash } = await delivered(A, 'v1');
		server.freeze('dialog_messages');
		await harness.startApp(A);
		await A.app.store.login(A.hash);

		await expect(edit(A, messageId, 'v2')).resolves.toMatchObject({ status: 'dispatched' });
		expect(stored(messageId)!.parent_sign_hash).toBe(signHash);
		server.thaw('dialog_messages');
		await expectRevision(A, messageId, signHash, { decrypted: true, text: 'v2', isMine: true });
	}, 60_000);
});

describe('a note\'s revision refused for good', () => {
	it('is settled in recovery and never built again', async () => {
		await register(A);
		const { messageId } = await delivered(A, 'retracted elsewhere');
		const tombstone = await fromAnotherDevice(messageId, null);
		const id = await storedEdit(A, messageId, 'too late');
		const posts = server.posts.length;

		await harness.startApp(A);
		await A.app.store.login(A.hash);
		await waitFor(async () => expect(await intentOf(id)).toMatchObject({ resolved: true, outcome: 'refused' }));
		expect(server.posts.length).toBe(posts);
		expect(stored(messageId)!.sign_hash).toBe(tombstone.sign_hash);
		expect(await A.app.outbox.pendingEntries(A.hash)).toEqual([]);
	}, 60_000);

	it('does not hold the later writes of its message', async () => {
		await register(A);
		const { messageId } = await delivered(A, 'retracted elsewhere');
		const tombstone = await fromAnotherDevice(messageId, null);
		const id = await storedEdit(A, messageId, 'too late');

		await expect(retract(A, messageId)).resolves.toMatchObject({ status: 'dispatched' });
		expect(await intentOf(id)).toMatchObject({ resolved: true, outcome: 'refused' });
		expect(stored(messageId)!.sign_hash).toBe(tombstone.sign_hash);
		const { intentsOf } = await import('@/lib/data/intents');
		expect((await intentsOf(A.hash)).entries).toEqual([]);
	}, 60_000);

	it('rejects its edit, and is settled, when the retraction arrives after the edit was stored', async () => {
		await register(A);
		const { messageId } = await delivered(A, 'retracted elsewhere');
		// this device still shows the message when the edit is checked and stored
		server.freeze('dialog_messages');
		const tombstone = await fromAnotherDevice(messageId, null);
		const { onIntentChange, intentsOf } = await import('@/lib/data/intents');
		// the next change of the account's intents is the edit's
		await waitFor(async () => expect((await intentsOf(A.hash)).entries).toEqual([]));
		await new Promise((resolve) => setTimeout(resolve, 500));
		let thawed = false;
		const stop = onIntentChange(() => { if (!thawed) { thawed = true; server.thaw('dialog_messages'); } });

		await expect(edit(A, messageId, 'too late')).rejects.toThrow(/deleted/);
		stop();
		expect(thawed).toBe(true);
		// refused where it was built, and settled there: nothing is left for recovery to build again
		expect((await intentsOf(A.hash)).entries).toEqual([]);
		expect(stored(messageId)!.sign_hash).toBe(tombstone.sign_hash);
		expect(await A.app.outbox.pendingEntries(A.hash)).toEqual([]);
	}, 60_000);
});
