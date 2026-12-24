// @vitest-environment jsdom
// Sending a text message into a note (pq_notes_to_self.proposed.md): the
// message is the notes identity's, and so is its dialog key; each card is its
// own identity's. All of it queues in the account's outbox and is proven by
// its rows' author, never by the account — live, offline, after a reload, and
// never in another account's session.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { accountNotes } from '@buckitup/pq-client/notes';
import { buildNoteDialogKeyDeletion, buildNoteDialogKeyRow, buildNoteMessageRow, noteDialogContext, notesAuthorCard } from '@buckitup/pq-client/noteDialog';
import { signedUserCard } from '@buckitup/pq-client/derivedIdentity';
import { decryptRefs } from '@buckitup/pq-client/dialogs';
import { signRow, verifyRow } from '@buckitup/pq-client/rows';
import { fromBase64 } from '@buckitup/pq-client/signature';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';

const { server, net, goOnline, register, signIn, stopAll, newClient, proofIsValid } = harness;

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
const NOTE = { noteId: NOTE_ID };
// The server's owner: some account, never a derived identity (derivedCard.ts).
const OWNER = 'u_' + 'e'.repeat(128);
let deviceAdmin: string | null = OWNER;

/** The account's notes, derived from its keys alone: what another device of it derives. */
const notesOf = async () => {
	const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
	const keys = await EncryptionManagerPQ.getInstance().exportVaultKeys();
	return accountNotes({ signSkey: fromBase64(keys.sign_skey), cryptSkey: fromBase64(keys.crypt_skey) });
};
/** The note's dialog as the account derives it from its keys alone. */
const noteOf = async () => noteDialogContext(await notesOf(), NOTE_ID);

/** Sends `text` into the note as the app does; resolves the message id once it is stored. */
const send = async (client: Client, text: string, onStatus: (status: string) => void = () => {}): Promise<string> =>
	(await client.app.$dialogs.sendMessage(NOTE as never, text, onStatus)) as unknown as string;

/** The rows the server took, in order, as `relation:author`. */
const accepted = () => server.posts
	.filter((p) => p.result.status === 'ok')
	.map((p) => `${p.relation}:${String(p.row.sender_hash ?? p.row.user_hash)}`);

/** Waits until the server holds the note's message, then checks who wrote and proved what. */
const expectDelivered = async (client: Client, messageId: string, text: string) => {
	const ctx = await noteOf();
	await vi.waitFor(() => expect(server.table('dialog_messages').has(messageId)).toBe(true), { timeout: 20_000, interval: 100 });
	const message = server.table('dialog_messages').get(messageId)!;
	expect([message.sender_hash, message.dialog_hash]).toEqual([ctx.authorHash, ctx.dialogHash]);
	// signed by the notes identity: its key, its message
	const keyRow = server.table('dialog_keys').get(`${ctx.dialogHash}|${ctx.authorHash}`)!;
	expect(keyRow.peer_hash).toBe(ctx.peerHash);
	expect(verifyRow('dialog_keys', keyRow, ctx.authorSignPkey())).toEqual({ status: 'ok' });
	expect(verifyRow('dialog_messages', message, ctx.authorSignPkey())).toEqual({ status: 'ok' });

	// the cards first, then the key, then the message: the order the server needs
	const order = accepted();
	const at = (entry: string) => order.indexOf(entry);
	expect(at(`dialog_keys:${ctx.authorHash}`)).toBeGreaterThan(at(`user_cards:${ctx.authorHash}`));
	expect(at(`dialog_keys:${ctx.authorHash}`)).toBeGreaterThan(at(`user_cards:${ctx.peerHash}`));
	expect(at(`dialog_messages:${ctx.authorHash}`)).toBeGreaterThan(at(`dialog_keys:${ctx.authorHash}`));
	expect(at(`user_cards:${ctx.peerHash}`)).toBeGreaterThanOrEqual(0);

	// every request proven by its rows' author; none of the note's by the account
	expect(server.proofs.every(proofIsValid)).toBe(true);
	const noteAuthors = new Set([ctx.authorHash, ctx.peerHash]);
	const noteRows = server.posts.filter((p) => noteAuthors.has(String(p.row.sender_hash ?? p.row.user_hash)));
	expect(noteRows.length).toBeGreaterThanOrEqual(3); // the notes identity's card may be another device's
	expect(server.proofs.filter((p) => p.author === client.hash).every((p) => !noteAuthors.has(p.author))).toBe(true);

	// and it reads back as the notes identity's own
	client.app.$dialogs.getDialogIdentity(NOTE);
	expect(await client.app.$dialogs.decryptMessageRow(message)).toMatchObject({ decrypted: true, text, isMine: true });
};

let A: Client;
beforeEach(() => {
	server.reset();
	net.mode = 'online';
	deviceAdmin = OWNER;
	server.route = (url) => {
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: deviceAdmin ? { user_hash: deviceAdmin } : null });
		// a one-shot read of a card, answered from the server's table as Electric does
		const where = /\/shapes\?table=user_cards&where=([^&]+)/.exec(url)?.[1];
		if (!where) return undefined;
		const hash = /user_hash='([^']+)'/.exec(decodeURIComponent(where))?.[1];
		const row = hash ? server.table('user_cards').get(hash) : undefined;
		return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
	};
	A = newClient('Alice');
});
afterEach(() => stopAll());

describe('a text message in a note', () => {
	it('goes with the notes identity\'s card, the note peer\'s and the dialog key, each proven by its own author', async () => {
		await register(A);
		const statuses: string[] = [];
		const messageId = await send(A, 'buy milk', (s) => statuses.push(s));
		await expectDelivered(A, messageId, 'buy milk');
		await vi.waitFor(() => expect(statuses).toContain('synced'));
	}, 40_000);

	it('a second message reuses the dialog key and publishes nothing else again', async () => {
		await register(A);
		const first = await send(A, 'one');
		await expectDelivered(A, first, 'one');
		const before = accepted().filter((e) => !e.startsWith('dialog_messages'));

		const second = await send(A, 'two');
		await vi.waitFor(() => expect(server.table('dialog_messages').has(second)).toBe(true), { timeout: 20_000, interval: 100 });
		expect(accepted().filter((e) => !e.startsWith('dialog_messages'))).toEqual(before);
		// the second cites the first, the notes identity's own: one history, in order
		const ctx = await noteOf();
		const refs = await decryptRefs(ctx.senderMsgKey(), server.table('dialog_messages').get(second)!.refs_map_b64 as string);
		expect(Object.keys(refs)).toContain(first);
		const { $dialogs } = A.app;
		$dialogs.getDialogIdentity(NOTE);
		expect(await $dialogs.decryptMessageRow(server.table('dialog_messages').get(second)!)).toMatchObject({ decrypted: true, text: 'two', isMine: true });
	}, 60_000);

	it('written offline is kept, and goes once the device is online again', async () => {
		await register(A);
		const proofsBefore = server.proofs.length;
		net.mode = 'offline';
		const messageId = await send(A, 'written on the train');
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(server.table('dialog_messages').has(messageId)).toBe(false);
		expect(server.proofs.length).toBe(proofsBefore);

		goOnline();
		await expectDelivered(A, messageId, 'written on the train');
	}, 60_000);

	it('written offline goes after a new sign-in, signed and proven by the notes identity there too', async () => {
		await register(A);
		net.mode = 'offline';
		const messageId = await send(A, 'call the dentist');
		await new Promise((resolve) => setTimeout(resolve, 500));

		await signIn(A);
		goOnline();
		await expectDelivered(A, messageId, 'call the dentist');
	}, 60_000);

	it('written offline goes after a reload, its dialog read as a note\'s before any note is opened there', async () => {
		await register(A);
		const ctx = await noteOf();
		net.mode = 'offline';
		const messageId = await send(A, 'after a reload');
		// everything the note needs waits in the outbox, each entry naming who signs it
		await vi.waitFor(async () => expect((await A.app.outbox.pendingEntries(A.hash)).filter((e) => e.signer).map((e) => e.relation).sort())
			.toEqual(['dialog_keys', 'dialog_messages', 'user_cards', 'user_cards']), { timeout: 10_000, interval: 100 });

		// a reload: fresh modules, no note opened
		await harness.startApp(A);
		const noteDialogs = await import('@/lib/data/noteDialogs');
		expect(noteDialogs.isNoteDialog(ctx.dialogHash)).toBe(false);
		const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
		const noteOpened = vi.spyOn(EncryptionManagerPQ.getInstance(), 'noteDialog');
		const classifiedWhenSent: Record<string, boolean> = {};
		server.reject = (relation, row) => {
			if (row.dialog_hash === ctx.dialogHash) classifiedWhenSent[relation] = noteDialogs.isNoteDialog(ctx.dialogHash);
			return null;
		};

		await A.app.store.login(A.hash);
		goOnline();
		await vi.waitFor(() => expect(server.table('dialog_messages').has(messageId)).toBe(true), { timeout: 20_000, interval: 100 });
		expect(classifiedWhenSent).toEqual({ dialog_keys: true, dialog_messages: true });
		expect(noteOpened).not.toHaveBeenCalled();
		await expectDelivered(A, messageId, 'after a reload');
	}, 60_000);

	it('waiting offline in one account is neither sent nor dropped by another account\'s session', async () => {
		await register(A);
		const ctx = await noteOf();
		net.mode = 'offline';
		const messageId = await send(A, 'only mine');
		await new Promise((resolve) => setTimeout(resolve, 500));

		// another account takes the device, online, for longer than a retry
		goOnline();
		await A.app.store.registerNewUser({ name: 'Bob', lock: 'legacy' } as never);
		await new Promise((resolve) => setTimeout(resolve, 7_000));
		expect(server.table('dialog_messages').has(messageId)).toBe(false);
		const ofTheNote = new Set([ctx.authorHash, ctx.peerHash]);
		expect(server.posts.filter((p) => ofTheNote.has(String(p.row.sender_hash ?? p.row.user_hash)))).toEqual([]);
		expect(server.proofs.filter((p) => ofTheNote.has(p.author))).toEqual([]);

		await A.app.store.login(A.hash);
		goOnline();
		await expectDelivered(A, messageId, 'only mine');
	}, 60_000);

	it('waits, key and all, while the note peer\'s card is held for the server\'s owner, and goes once there is one', async () => {
		await register(A);
		// another device of the account published the notes identity's card already
		const notes = await notesOf();
		server.table('user_cards').set(notes.identity.userHash, notesAuthorCard(notes, 1_700_000_000) as never);
		deviceAdmin = null;

		const messageId = await send(A, 'kept until the owner comes');
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		// the key names the peer: it waits for the peer's card, and the message for the key
		expect(server.posts.filter((p) => p.relation === 'dialog_keys' || p.relation === 'dialog_messages')).toEqual([]);

		deviceAdmin = OWNER;
		await expectDelivered(A, messageId, 'kept until the owner comes');
	}, 60_000);

	it('settles its dialog key on one another device published, which this one had not seen yet', async () => {
		await register(A);
		const notes = await notesOf();
		const ctx = noteDialogContext(notes, NOTE_ID);
		const peer = notes.peer(NOTE_ID);
		server.table('user_cards').set(ctx.authorHash, notesAuthorCard(notes, 1_700_000_000) as never);
		server.table('user_cards').set(ctx.peerHash, signedUserCard(peer, 1_700_000_000) as never);
		// the other device's key: on the server, not yet in this device's shape
		server.hold('dialog_keys');
		const theirs = signRow('dialog_keys', await buildNoteDialogKeyRow(ctx, 1_700_000_001), notes.identity.signSkey);
		server.apply('dialog_keys', 'insert', theirs as never);
		// it shows up once this device's own key has met it
		server.reject = (relation, row) => {
			if (relation === 'dialog_keys' && row.sign_b64 !== theirs.sign_b64) setTimeout(() => server.release('dialog_keys'), 50);
			return null;
		};

		const messageId = await send(A, 'one key for every device');
		await vi.waitFor(() => expect(server.table('dialog_messages').has(messageId)).toBe(true), { timeout: 20_000, interval: 100 });
		expect(server.posts.filter((p) => p.relation === 'dialog_keys').map((p) => p.result.status)).toEqual(['ok', 'exists']);
		expect(server.table('dialog_keys').get(`${ctx.dialogHash}|${ctx.authorHash}`)!.sign_b64).toBe(theirs.sign_b64);
		expect(await A.app.outbox.quarantinedEntries(A.hash)).toEqual([]);
		A.app.$dialogs.getDialogIdentity(NOTE);
		expect(await A.app.$dialogs.decryptMessageRow(server.table('dialog_messages').get(messageId)!)).toMatchObject({ decrypted: true, text: 'one key for every device' });
	}, 60_000);

	it('cites only the note\'s revisions the receive gate admitted, not one that merely carries a valid signature', async () => {
		await register(A);
		const notes = await notesOf();
		const ctx = noteDialogContext(notes, NOTE_ID);
		const sign = <T extends Record<string, unknown>>(relation: string, row: T) => signRow(relation, row, notes.identity.signSkey);
		server.table('user_cards').set(ctx.authorHash, notesAuthorCard(notes, 1_700_000_000) as never);
		server.table('user_cards').set(ctx.peerHash, signedUserCard(notes.peer(NOTE_ID), 1_700_000_000) as never);
		const key = sign('dialog_keys', await buildNoteDialogKeyRow(ctx, 1_700_000_001));
		server.apply('dialog_keys', 'insert', key as never);
		// another device's messages, signed by the notes identity: one whole, one citing a revision nobody has
		const whole = sign('dialog_messages', await buildNoteMessageRow(ctx, { parts: [{ kind: 'text', text: 'whole' }], refs: {}, ownerTimestamp: 1_700_000_002 }));
		const orphan = sign('dialog_messages', await buildNoteMessageRow(ctx, {
			parts: [{ kind: 'text', text: 'orphan' }],
			refs: { 'dmsg_01a23648-0e47-7068-bb0c-000000000000': 'dms_' + '0'.repeat(128) },
			ownerTimestamp: 1_700_000_003,
		}));
		expect(verifyRow('dialog_messages', orphan, ctx.authorSignPkey())).toEqual({ status: 'ok' });
		server.apply('dialog_messages', 'insert', whole as never);
		server.apply('dialog_messages', 'insert', orphan as never);
		// both here before the send (it does not wait for the note's shape)
		const { getDialogCollections } = await import('@/lib/data/collections');
		const colls = getDialogCollections(ctx.dialogHash);
		await vi.waitFor(() => expect(colls.messages.toArray.map((r: { message_id: string }) => r.message_id).sort()).toEqual([whole.message_id, orphan.message_id].sort()), { timeout: 20_000, interval: 100 });

		const messageId = await send(A, 'after both');
		await vi.waitFor(() => expect(server.table('dialog_messages').has(messageId)).toBe(true), { timeout: 20_000, interval: 100 });
		const refs = await decryptRefs(ctx.senderMsgKey(), server.table('dialog_messages').get(messageId)!.refs_map_b64 as string);
		expect(Object.keys(refs)).toContain(whole.message_id);
		expect(Object.keys(refs)).not.toContain(orphan.message_id);
	}, 60_000);

	it('cites the very row the gate admitted, not another presentation of its revision', async () => {
		await register(A);
		const notes = await notesOf();
		const ctx = noteDialogContext(notes, NOTE_ID);
		const sign = <T extends Record<string, unknown>>(relation: string, row: T) => signRow(relation, row, notes.identity.signSkey);
		server.table('user_cards').set(ctx.authorHash, notesAuthorCard(notes, 1_700_000_000) as never);
		server.table('user_cards').set(ctx.peerHash, signedUserCard(notes.peer(NOTE_ID), 1_700_000_000) as never);
		server.apply('dialog_keys', 'insert', sign('dialog_keys', await buildNoteDialogKeyRow(ctx, 1_700_000_001)) as never);
		const theirs = sign('dialog_messages', await buildNoteMessageRow(ctx, { parts: [{ kind: 'text', text: 'theirs' }], refs: {}, ownerTimestamp: 1_700_000_002 }));
		server.apply('dialog_messages', 'insert', theirs as never);
		const { $dialogs } = A.app;
		$dialogs.getDialogIdentity(NOTE);
		expect((await $dialogs.admitMessageRow(theirs)).status).toBe('verified');

		// the shape now presents another row under the same revision: its message_id, sign_hash and signature, another field
		const presented = { ...theirs, owner_timestamp: 1_700_000_099 };
		expect($dialogs.isMessageAdmitted(ctx.dialogHash, presented.message_id, presented.sign_hash)).toBe(true);
		server.table('dialog_messages').set(presented.message_id as string, presented as never);
		for (const listener of server.listeners) listener('dialog_messages', presented as never);

		const messageId = await send(A, 'after it');
		await vi.waitFor(() => expect(server.table('dialog_messages').has(messageId)).toBe(true), { timeout: 20_000, interval: 100 });
		const refs = await decryptRefs(ctx.senderMsgKey(), server.table('dialog_messages').get(messageId)!.refs_map_b64 as string);
		expect(Object.keys(refs)).not.toContain(theirs.message_id);
	}, 60_000);

	it('takes text, replies and files, no gallery grant, and no checkpoint', async () => {
		await register(A);
		const { $dialogs } = A.app;
		const postsBefore = server.posts.length;
		await expect($dialogs.sendMessage(NOTE, [{ kind: 'text', text: 'a' }, { kind: 'avatar_gallery_access', galleryUuid: 'g', galleryKeyB64: 'k' }], () => {}))
			.rejects.toThrow(/text, replies and files only/);
		await expect($dialogs.sendMessage(NOTE, 'cp', () => {}, null, null, 'checkpoint')).rejects.toThrow(/messages only/);
		expect(server.posts.length).toBe(postsBefore);
		expect((await A.app.outbox.pendingEntries(A.hash)).length).toBe(0);
	});
});

describe('a note\'s dialog key met on the server', () => {
	/** The notes identity's key rows of the note as two devices write them, and the server holding the first. */
	const twoDevicesKeys = async () => {
		await register(A);
		const notes = await notesOf();
		const ctx = noteDialogContext(notes, NOTE_ID);
		const sign = <T extends Record<string, unknown>>(row: T) => signRow('dialog_keys', row, notes.identity.signSkey);
		server.table('user_cards').set(ctx.authorHash, notesAuthorCard(notes, 1_700_000_000) as never);
		server.table('user_cards').set(ctx.peerHash, signedUserCard(notes.peer(NOTE_ID), 1_700_000_000) as never);
		const theirs = sign(await buildNoteDialogKeyRow(ctx, 1_700_000_001));
		const ours = sign(await buildNoteDialogKeyRow(ctx, 1_700_000_001));
		const { derivedRowAppliedOnServer } = await import('@/lib/data/confirm');
		const applied = (type: 'insert' | 'update', row: Record<string, unknown>) =>
			derivedRowAppliedOnServer({ type, syncMetadata: { relation: 'dialog_keys' }, modified: row });
		return { ctx, theirs, ours, sign, applied };
	};

	it('stands for this device\'s live insert when it is another device\'s live key: the same sender_msg_key', async () => {
		const { theirs, ours, applied } = await twoDevicesKeys();
		server.apply('dialog_keys', 'insert', theirs as never);
		expect(ours.sign_b64).not.toBe(theirs.sign_b64);
		await expect(applied('insert', ours)).resolves.toBe(true);
	}, 30_000);

	it('does not stand for a deletion of the key unless it is that exact row', async () => {
		const { ctx, theirs, sign, applied } = await twoDevicesKeys();
		server.apply('dialog_keys', 'insert', theirs as never);
		const deletion = sign(buildNoteDialogKeyDeletion(ctx, theirs, 1_700_000_002));
		// the server still holds the live key: the deletion has not applied
		await expect(applied('update', deletion)).resolves.toBe(false);
		// once the server holds this very deletion, it has
		server.table('dialog_keys').set(`${ctx.dialogHash}|${ctx.authorHash}`, deletion as never);
		await expect(applied('update', deletion)).resolves.toBe(true);
	}, 30_000);

	it('does not stand for a live insert when the key on the server is deleted', async () => {
		const { ctx, theirs, ours, sign, applied } = await twoDevicesKeys();
		server.table('dialog_keys').set(`${ctx.dialogHash}|${ctx.authorHash}`, sign(buildNoteDialogKeyDeletion(ctx, theirs, 1_700_000_002)) as never);
		await expect(applied('insert', ours)).resolves.toBe(false);
	}, 30_000);
});

describe('a note\'s accepted rows, kept as the account\'s own are', () => {
	it('are recorded in the account\'s store under their author, the notes identity, and read as no one else\'s', async () => {
		await register(A);
		const messageId = await send(A, 'kept');
		await expectDelivered(A, messageId, 'kept');
		const ctx = await noteOf();
		const { getAccepted } = await import('@/lib/data/acceptedSnapshot');
		const { readAcceptedEvidence } = await import('@/lib/data/operationLifecycle');
		await vi.waitFor(async () => expect(await getAccepted('dialog_messages', messageId, A.hash)).toMatchObject({ message_id: messageId, sender_hash: ctx.authorHash }));
		expect(await readAcceptedEvidence('dialog_messages', messageId, A.hash, ctx.authorHash)).toMatchObject({ kind: 'present' });
		// the account is not its author: read as the account's own, it is no evidence
		expect(await readAcceptedEvidence('dialog_messages', messageId, A.hash)).toMatchObject({ kind: 'corrupt', failure: 'foreign_owner' });
		const keyId = `${ctx.dialogHash}|${ctx.authorHash}`;
		expect(await readAcceptedEvidence('dialog_keys', keyId, A.hash, ctx.authorHash)).toMatchObject({ kind: 'present' });
		// no card of the note's identities in the account's store: a card's snapshot is its owner's
		expect(await getAccepted('user_cards', ctx.authorHash, A.hash)).toBeNull();
	}, 60_000);

	it('let the next message and an edit go without waiting for the note\'s shape', async () => {
		await register(A);
		const first = await send(A, 'first');
		await expectDelivered(A, first, 'first');
		const ctx = await noteOf();
		await vi.waitFor(async () => expect(await (await import('@/lib/data/acceptedSnapshot')).getAccepted('dialog_messages', first, A.hash)).toBeTruthy());
		// a reload whose note shapes never catch up (a slow or gated server)
		server.freeze('dialog_keys', () => false);
		server.freeze('dialog_messages', () => false);
		await harness.startApp(A);
		await A.app.store.login(A.hash);

		const started = Date.now();
		// delivery is awaited on the server here, not its echo in the frozen shape
		const { $dialogs } = A.app;
		const { intentId, payload, token } = await $dialogs.captureMessageIntent(NOTE, 'second', null, null, 'message');
		void $dialogs.dispatchMessageIntent(intentId, payload, token, () => {});
		const second = String((payload as { messageId: unknown }).messageId);
		await vi.waitFor(() => expect(server.table('dialog_messages').has(second)).toBe(true), { timeout: 8_000, interval: 50 });
		// the dialog key from the accepted store, the refs from it too: no shape waited for
		expect(Date.now() - started).toBeLessThan(5_000);
		const refs = await decryptRefs(ctx.senderMsgKey(), server.table('dialog_messages').get(second)!.refs_map_b64 as string);
		expect(Object.keys(refs)).toContain(first);
		expect(server.posts.filter((p) => p.relation === 'dialog_keys')).toHaveLength(1);

		const firstSign = server.table('dialog_messages').get(first)!.sign_hash;
		void A.app.$dialogs.editMessage(NOTE, first, 'first, edited').catch(() => {});
		// built on the accepted row, with no shape to read it from
		await vi.waitFor(() => expect(server.table('dialog_messages').get(first)!.sign_hash).not.toBe(firstSign), { timeout: 15_000, interval: 100 });
		A.app.$dialogs.getDialogIdentity(NOTE);
		expect(await A.app.$dialogs.decryptMessageRow(server.table('dialog_messages').get(first)!)).toMatchObject({ decrypted: true, text: 'first, edited' });
	}, 60_000);
});

describe('a reply in a note', () => {
	it('quotes the note\'s own message with the chat\'s quote mechanism, and an edit keeps the quote', async () => {
		await register(A);
		const original = await send(A, 'the plan');
		await expectDelivered(A, original, 'the plan');
		const { $dialogs } = A.app;
		$dialogs.getDialogIdentity(NOTE);
		const ctx = await noteOf();
		const originalRow = server.table('dialog_messages').get(original)!;
		const quote = { kind: 'quote', authorHash: ctx.authorHash, messageId: original, signHash: originalRow.sign_hash, snapshot: [{ kind: 'text', text: 'the plan' }] };
		const reply = (await $dialogs.sendMessage(NOTE, [quote, { kind: 'text', text: 'agreed' }], () => {})) as unknown as string;
		await vi.waitFor(() => expect(server.table('dialog_messages').has(reply)).toBe(true), { timeout: 20_000, interval: 100 });
		const quoted = await $dialogs.decryptMessageRow(server.table('dialog_messages').get(reply)!);
		expect(quoted).toMatchObject({ decrypted: true, isMine: true });
		expect(quoted.parts.map((p: { kind: string }) => p.kind)).toEqual(['quote', 'text']);
		expect(quoted.parts[0]).toMatchObject({ messageId: original, signHash: originalRow.sign_hash });

		const before = server.table('dialog_messages').get(reply)!.sign_hash;
		await $dialogs.editMessage(NOTE, reply, 'agreed, with changes');
		await vi.waitFor(() => expect(server.table('dialog_messages').get(reply)!.sign_hash).not.toBe(before), { timeout: 20_000, interval: 100 });
		const edited = await $dialogs.decryptMessageRow(server.table('dialog_messages').get(reply)!);
		expect(edited.parts.map((p: { kind: string }) => p.kind)).toEqual(['quote', 'text']);
		expect(edited.parts[1]).toMatchObject({ text: 'agreed, with changes' });
	}, 60_000);
});
