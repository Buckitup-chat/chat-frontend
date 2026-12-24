// @vitest-environment jsdom
// What a note takes, enforced by the dialog engine whoever calls it
// (pq_notes_to_self.proposed.md): no reactions, receipts, checkpoints,
// gallery grants or account dialog key in a note, and no account write into
// a dialog with an identity of the account's notes. A note's message the
// client refuses for good is settled, and reported so only once it is.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { accountNotes } from '@buckitup/pq-client/notes';
import { buildNoteDialogKeyDeletion, buildNoteMessageRow, noteDialogContext } from '@buckitup/pq-client/noteDialog';
import { signRow } from '@buckitup/pq-client/rows';
import { fromBase64 } from '@buckitup/pq-client/signature';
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

const NOTE_ID = '00112233445566778899aabbccddeeff';
const NOTE = { noteId: NOTE_ID } as never;
const OWNER = 'u_' + 'e'.repeat(128);
const DIALOG_RELATIONS = ['dialog_keys', 'dialog_messages', 'dialog_message_reactions', 'dialog_message_receipts'];

const notesOf = async () => {
	const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
	const keys = await EncryptionManagerPQ.getInstance().exportVaultKeys();
	return accountNotes({ signSkey: fromBase64(keys.sign_skey), cryptSkey: fromBase64(keys.crypt_skey) });
};
const noteOf = async () => noteDialogContext(await notesOf(), NOTE_ID);

const waitFor = (check: () => unknown) => vi.waitFor(check, { timeout: 20_000, interval: 100 });
const stored = (messageId: string) => server.table('dialog_messages').get(messageId);

/** A message of the note, delivered: what a receipt or a reaction would cite. */
const deliveredNote = async (client: Client, text: string) => {
	const messageId = (await client.app.$dialogs.sendMessage(NOTE, text, () => {})) as unknown as string;
	await waitFor(() => expect(stored(messageId)).toBeTruthy());
	return { messageId, messageSignHash: stored(messageId)!.sign_hash as string };
};

const intents = async (client: Client) => (await (await import('@/lib/data/intents')).intentsOf(client.hash)).entries;
const intentOf = async (id: string) => (await (await import('@/lib/data/intents')).getIntent(id))?.intent as { resolved?: boolean; outcome?: string } | undefined;
const projectionIds = async (client: Client) =>
	(await (await import('@/lib/data/messageProjections')).projectionsOf(client.hash)).projections.map((p: { messageId: string }) => p.messageId);

/** Nothing new was written into any dialog, nor left to be. */
const expectNothingWritten = async (client: Client, postsBefore: number) => {
	await new Promise((resolve) => setTimeout(resolve, 500));
	expect(server.posts.slice(postsBefore).filter((p) => DIALOG_RELATIONS.includes(p.relation))).toEqual([]);
	expect(await intents(client)).toEqual([]);
	expect(await client.app.outbox.pendingEntries(client.hash)).toEqual([]);
};

const mutationOf = (relation: string, row: Record<string, unknown>) => ({ type: 'insert', modified: row, syncMetadata: { relation } });

const failIntentWrites = () => {
	const original = IDBObjectStore.prototype.put;
	IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
		if (this.transaction.db.name === 'buckitup-intents') throw new DOMException('injected storage failure', 'UnknownError');
		return original.apply(this, args);
	};
	return () => { IDBObjectStore.prototype.put = original; };
};

let A: Client;
// Writes fail as with no connection; reads go on.
let writesCut = false;
const beforeEachRoute = () => {
	server.route = (url) => {
		if (writesCut && (url.endsWith('/ingest_each') || url.endsWith('/challenge'))) throw new TypeError('Failed to fetch');
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: { user_hash: OWNER } });
		const where = /\/shapes\?table=user_cards&where=([^&]+)/.exec(url)?.[1];
		if (!where) return undefined;
		const hash = /user_hash='([^']+)'/.exec(decodeURIComponent(where))?.[1];
		const row = hash ? server.table('user_cards').get(hash) : undefined;
		return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
	};
};
beforeEach(() => {
	server.reset();
	net.mode = 'online';
	writesCut = false;
	beforeEachRoute();
	A = newClient('Alice');
});
afterEach(() => stopAll());

describe('a note in the dialog engine', () => {
	it('takes no reaction, receipt, checkpoint or account dialog key, whoever asks', async () => {
		await register(A);
		const ref = await deliveredNote(A, 'mine');
		await waitFor(async () => expect(await intents(A)).toEqual([]));
		const posts = server.posts.length;
		const $d = A.app.$dialogs;

		await expect($d.toggleReaction(NOTE, { ...ref, emoji: '👍', active: false })).rejects.toThrow(/A note takes no reactions/);
		await expect($d.sendReadReceipt(NOTE, ref)).rejects.toThrow(/A note takes no receipts/);
		await $d.sendDeliveredReceipt(NOTE, ref);
		await expect($d.createDialogCheckpoint(NOTE)).rejects.toThrow(/A note takes no checkpoints/);
		await expect($d.initDialogKeys(NOTE)).rejects.toThrow(/A note takes no dialog key/);
		await expect($d.sendMessage(NOTE, 'x', () => {}, null, null, 'checkpoint')).rejects.toThrow(/messages only/);
		await expectNothingWritten(A, posts);
	}, 60_000);

	it('runs none of a contact\'s side paths: gallery grants, gallery reads, checkpoint alerts', async () => {
		await register(A);
		const ctx = await noteOf();
		await deliveredNote(A, 'mine');
		const $d = A.app.$dialogs;
		const onChange = vi.fn();

		await expect($d.ownDialogCarriesGrant(NOTE, { galleryUuid: 'g', galleryKeyB64: 'k' })).resolves.toBeNull();
		await expect($d.readPeerParts(NOTE, ['avatar_gallery_access'])).resolves.toBeNull();
		await expect($d.refreshCheckpointAlert(NOTE)).resolves.toBeNull();
		await expect($d.checkpointPeers([ctx.peerHash, ctx.authorHash])).resolves.toEqual([]);
		$d.followPeerMessages(NOTE, onChange)();
		await deliveredNote(A, 'another');
		expect(onChange).not.toHaveBeenCalled();
	}, 60_000);
});

describe('the identities of the account\'s notes', () => {
	it('are no contacts: the account writes nothing to the notes identity, known from sign-in', async () => {
		await register(A);
		// no note opened in this session
		const notesIdentity = (await notesOf()).identity.userHash;
		await waitFor(async () => expect(await intents(A)).toEqual([]));
		const posts = server.posts.length;
		const $d = A.app.$dialogs;

		await expect($d.sendMessage(notesIdentity, 'hello me', () => {})).rejects.toThrow(/not a contact/);
		await expect($d.initDialogKeys(notesIdentity)).rejects.toThrow(/not a contact/);
		await expect($d.checkpointPeers([notesIdentity])).resolves.toEqual([]);
		await expectNothingWritten(A, posts);
		expect(await projectionIds(A)).toEqual([]);
	}, 60_000);

	it('are no contacts: a note\'s peer takes no message, revision, reaction, receipt or checkpoint of the account', async () => {
		await register(A);
		const ctx = await noteOf();
		const ref = await deliveredNote(A, 'mine');
		await waitFor(async () => expect(await intents(A)).toEqual([]));
		const posts = server.posts.length;
		const $d = A.app.$dialogs;
		const peer = ctx.peerHash;

		await expect($d.sendMessage(peer, 'hello', () => {})).rejects.toThrow(/not a contact/);
		await expect($d.editMessage(peer, ref.messageId, 'edited')).rejects.toThrow(/not a contact/);
		await expect($d.deleteMessage(peer, ref.messageId)).rejects.toThrow(/not a contact/);
		await expect($d.toggleReaction(peer, { ...ref, emoji: '👍', active: false })).rejects.toThrow(/not a contact/);
		await expect($d.sendReadReceipt(peer, ref)).rejects.toThrow(/not a contact/);
		await $d.sendDeliveredReceipt(peer, ref);
		await expect($d.createDialogCheckpoint(peer)).rejects.toThrow(/not a contact/);
		await expect($d.initDialogKeys(peer)).rejects.toThrow(/not a contact/);
		await expectNothingWritten(A, posts);
	}, 60_000);

	it('are no contacts as soon as the note is opened, before anything is written in it', async () => {
		await register(A);
		await waitFor(async () => expect(await intents(A)).toEqual([]));
		const posts = server.posts.length;
		const { peerHash } = A.app.$dialogs.getDialogIdentity(NOTE)!;

		await expect(A.app.$dialogs.sendMessage(peerHash, 'hello', () => {})).rejects.toThrow(/not a contact/);
		await expect(A.app.$dialogs.initDialogKeys(peerHash)).rejects.toThrow(/not a contact/);
		await expectNothingWritten(A, posts);
	}, 60_000);

	it('take no account-signed row from the send path itself, whatever built it', async () => {
		await register(A);
		const ctx = await noteOf();
		const ref = await deliveredNote(A, 'mine');
		const { sendMutationsAndAwaitShape } = await import('@/lib/data/ingest');
		const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
		const signSkey = fromBase64((await EncryptionManagerPQ.getInstance().exportVaultKeys()).sign_skey);
		const posts = server.posts.length;

		// a receipt of the account in the note's dialog; refused before it is signed or stored
		const receipt = {
			receipt_hash: 'r'.repeat(16), dialog_hash: ctx.dialogHash, message_id: ref.messageId, peer_hash: A.hash,
			type: 'delivered', message_sign_hash: ref.messageSignHash, owner_timestamp: 1_900_000_000,
		};
		await expect(sendMutationsAndAwaitShape([mutationOf('dialog_message_receipts', receipt)], signSkey))
			.rejects.toMatchObject({ permanent: true, message: expect.stringMatching(/note's dialog/) });
		// the account's dialog key to a note's peer
		const key = { dialog_hash: 'd'.repeat(16), user_hash: A.hash, peer_hash: ctx.peerHash, owner_timestamp: 1_900_000_000 };
		await expect(sendMutationsAndAwaitShape([mutationOf('dialog_keys', key)], signSkey))
			.rejects.toMatchObject({ permanent: true });
		await expectNothingWritten(A, posts);
	}, 60_000);
});

describe('a note\'s message refused for good', () => {
	/** The note deleted on another device: the notes identity's key in its dialog carries deleted_flag. */
	const deletedElsewhere = async () => {
		const ctx = await noteOf();
		const keyId = `${ctx.dialogHash}|${ctx.authorHash}`;
		const live = server.table('dialog_keys').get(keyId)!;
		const deletion = signRow('dialog_keys', buildNoteDialogKeyDeletion(ctx, live as never, Number(live.owner_timestamp) + 1), (await notesOf()).identity.signSkey);
		server.table('dialog_keys').set(keyId, deletion as never);
	};

	it('is settled, reported as an error, and leaves no bubble to restore', async () => {
		await register(A);
		await deliveredNote(A, 'before');
		await deletedElsewhere();
		const posts = server.posts.length;
		const $d = A.app.$dialogs;

		const { intentId, payload, token } = await $d.captureMessageIntent(NOTE, 'after', null, null, 'message');
		const statuses: string[] = [];
		await $d.dispatchMessageIntent(intentId, payload, token, (s: string) => statuses.push(s));
		expect(statuses.at(-1)).toBe('error');
		expect(await intentOf(intentId)).toMatchObject({ resolved: true, outcome: 'refused' });
		expect(await projectionIds(A)).not.toContain(payload.messageId);

		// a reload finds nothing to build or send again
		await harness.startApp(A);
		await A.app.store.login(A.hash);
		await expectNothingWritten(A, posts);
	}, 60_000);

	it('is reported only once its settlement is durable: until then it stays for recovery, which settles it', async () => {
		await register(A);
		await deliveredNote(A, 'before');
		await deletedElsewhere();
		const posts = server.posts.length;
		const $d = A.app.$dialogs;

		const { intentId, payload, token } = await $d.captureMessageIntent(NOTE, 'after', null, null, 'message');
		const statuses: string[] = [];
		const restore = failIntentWrites();
		try {
			await $d.dispatchMessageIntent(intentId, payload, token, (s: string) => statuses.push(s));
		} finally {
			restore();
		}
		expect(statuses.at(-1)).toBe('awaiting_recovery');
		expect(await intentOf(intentId)).not.toMatchObject({ resolved: true });
		expect(await projectionIds(A)).toContain(payload.messageId);

		await harness.startApp(A);
		await A.app.store.login(A.hash);
		await waitFor(async () => expect(await intentOf(intentId)).toMatchObject({ resolved: true, outcome: 'refused' }));
		await waitFor(async () => expect(await projectionIds(A)).not.toContain(payload.messageId));
		await expectNothingWritten(A, posts);
	}, 60_000);
});

describe('outbox replay', () => {
	/** An entry put in the outbox as another build, or one from before the rules, would have left it: no check on the way in. */
	const queuedAsIs = async (client: Client, relation: string, row: Record<string, unknown>, signer?: { kind: 'notes' }) => {
		const id = await client.app.outbox.enqueue([mutationOf(relation, row)], client.hash, { dependsOn: [], ...(signer ? { signer } : {}) });
		return id!;
	};
	const quarantined = async (client: Client, id: string) =>
		(await client.app.outbox.quarantinedEntries(client.hash)).some((e) => e.id === id);
	const wake = async (client: Client) => {
		const { resumePendingWrites } = await import('@/lib/data/ingest');
		const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
		resumePendingWrites(client.hash, fromBase64((await EncryptionManagerPQ.getInstance().exportVaultKeys()).sign_skey));
	};
	const accountReceipt = (client: Client, dialogHash: string, ref: { messageId: string; messageSignHash: string }) => ({
		receipt_hash: 'r'.repeat(16), dialog_hash: dialogHash, message_id: ref.messageId, peer_hash: client.hash,
		type: 'delivered', message_sign_hash: ref.messageSignHash, owner_timestamp: 1_900_000_000,
	});

	it('refuses an account-signed row in a note\'s dialog for good, and never sends it', async () => {
		await register(A);
		const ctx = await noteOf();
		const ref = await deliveredNote(A, 'mine');
		const posts = server.posts.length;

		const id = await queuedAsIs(A, 'dialog_message_receipts', accountReceipt(A, ctx.dialogHash, ref));
		await wake(A);
		await waitFor(async () => expect(await quarantined(A, id)).toBe(true));
		expect(server.posts.slice(posts)).toEqual([]);
	}, 60_000);

	it('refuses a row a note\'s identity does not write: the notes identity\'s reaction', async () => {
		await register(A);
		const ctx = await noteOf();
		const ref = await deliveredNote(A, 'mine');
		const posts = server.posts.length;

		const id = await queuedAsIs(A, 'dialog_message_reactions', {
			reaction_hash: 'x'.repeat(16), dialog_hash: ctx.dialogHash, message_id: ref.messageId, reactor_hash: ctx.authorHash,
			message_sign_hash: ref.messageSignHash, emoji: '👍', owner_timestamp: 1_900_000_000,
		}, { kind: 'notes' });
		await wake(A);
		await waitFor(async () => expect(await quarantined(A, id)).toBe(true));
		expect(server.posts.slice(posts)).toEqual([]);
	}, 60_000);

	it('after a reload, knows the notes the queue names before it sends any of it', async () => {
		await register(A);
		const ctx = await noteOf();
		const ref = await deliveredNote(A, 'mine');
		// no writes go through: the account's receipt, then a message of the note, both wait
		server.route = ((route) => (url: string, init?: RequestInit) => {
			if (url.endsWith('/ingest_each') || url.endsWith('/challenge')) throw new TypeError('Failed to fetch');
			return route?.(url, init);
		})(server.route);
		const receipt = await queuedAsIs(A, 'dialog_message_receipts', accountReceipt(A, ctx.dialogHash, ref));
		const messageId = (await A.app.$dialogs.sendMessage(NOTE, 'queued', () => {})) as unknown as string;
		await waitFor(async () => expect((await A.app.outbox.pendingEntries(A.hash)).some((e) => e.signer)).toBe(true));

		// a reload: no note is opened, and the receipt is first in the queue
		await harness.startApp(A);
		server.route = null;
		beforeEachRoute();
		await A.app.store.login(A.hash);
		await waitFor(() => expect(stored(messageId)).toBeTruthy());
		await waitFor(async () => expect(await quarantined(A, receipt)).toBe(true));
		expect(server.posts.filter((p) => p.relation === 'dialog_message_receipts')).toEqual([]);
	}, 60_000);
});

describe('a note\'s message bubble', () => {
	const bubble = (client: Client, id: string) => client.app.$dialogs.optimisticItems.get(id) as { status?: string } | undefined;

	it('is retired by its delivered row, verified under the notes identity\'s key', async () => {
		await register(A);
		const ctx = await noteOf();
		const { messageId } = await deliveredNote(A, 'delivered');
		expect(await projectionIds(A)).toContain(messageId);

		await A.app.$dialogs.retireProjections(ctx.dialogHash, new Map([[messageId, stored(messageId)]]));
		expect(await projectionIds(A)).not.toContain(messageId);
	}, 60_000);

	it('after a reload reads as delivered, and is retired by its row', async () => {
		await register(A);
		const ctx = await noteOf();
		const { messageId } = await deliveredNote(A, 'delivered before the reload');

		await harness.startApp(A);
		await A.app.store.login(A.hash);
		await waitFor(async () => {
			await A.app.$dialogs.ensureProjectionsHydrated();
			expect(bubble(A, messageId)?.status).toBe('synced');
		});
		await A.app.$dialogs.retireProjections(ctx.dialogHash, new Map([[messageId, stored(messageId)]]));
		expect(bubble(A, messageId)).toBeUndefined();
		expect(await projectionIds(A)).not.toContain(messageId);
	}, 60_000);

	it('refused by the server reads as failed, after a reload too, and is discarded with its write', async () => {
		await register(A);
		await deliveredNote(A, 'before');
		server.reject = (relation) => (relation === 'dialog_messages'
			? { status: 'error', error: 'validation_failed', details: { content_b64: ['is invalid'] }, permanent422: true }
			: null);
		const statuses: string[] = [];
		const messageId = (await A.app.$dialogs.sendMessage(NOTE, 'refused', (s: string) => statuses.push(s))) as unknown as string;
		await waitFor(() => expect(statuses.at(-1)).toBe('error'));

		await harness.startApp(A);
		await A.app.store.login(A.hash);
		await waitFor(async () => {
			await A.app.$dialogs.ensureProjectionsHydrated();
			expect(bubble(A, messageId)?.status).toBe('error');
		});
		A.app.$dialogs.discardFailedItem(messageId);
		await waitFor(async () => {
			expect(await projectionIds(A)).not.toContain(messageId);
			expect(await A.app.outbox.quarantinedEntries(A.hash)).toEqual([]);
		});
		expect(stored(messageId)).toBeUndefined();
	}, 60_000);
});

describe('a note\'s message bubble is confirmed only by its own row', () => {
	const NOTE_B_ID = 'ffeeddccbbaa99887766554433221100';
	const bubble = (client: Client, id: string) => client.app.$dialogs.optimisticItems.get(id);
	/** A message of the note written while writes fail: its bubble waits for its row. */
	const waiting = async (client: Client) => {
		writesCut = true;
		const messageId = (await client.app.$dialogs.sendMessage(NOTE, 'waiting', () => {})) as unknown as string;
		await waitFor(async () => expect((await client.app.outbox.pendingEntries(client.hash)).some((e) => e.signer)).toBe(true));
		return messageId;
	};
	const expectKept = async (client: Client, messageId: string) => {
		expect(await projectionIds(client)).toContain(messageId);
	};

	it('not by the row of another message', async () => {
		await register(A);
		const ctx = await noteOf();
		const other = await deliveredNote(A, 'delivered');
		const messageId = await waiting(A);

		await A.app.$dialogs.retireProjections(ctx.dialogHash, new Map([[messageId, stored(other.messageId)]]));
		await expectKept(A, messageId);
	}, 60_000);

	it('not by a row of that message in another dialog, even signed by the notes identity', async () => {
		await register(A);
		const ctx = await noteOf();
		await deliveredNote(A, 'delivered');
		const messageId = await waiting(A);
		const notes = await notesOf();
		const elsewhere = signRow('dialog_messages', await buildNoteMessageRow(noteDialogContext(notes, NOTE_B_ID), {
			messageId, parts: [{ kind: 'text', text: 'elsewhere' }], refs: {}, ownerTimestamp: 1_900_000_000,
		}), notes.identity.signSkey);

		await A.app.$dialogs.retireProjections(ctx.dialogHash, new Map([[messageId, elsewhere]]));
		await expectKept(A, messageId);
	}, 60_000);

	it('not by another account\'s notes identity, though this device knows it', async () => {
		await register(A);
		const ctx = await noteOf();
		await deliveredNote(A, 'delivered');
		const messageId = await waiting(A);

		// another account on this device keeps notes: its notes identity is known here from then on
		writesCut = false;
		await A.app.store.registerNewUser({ name: 'Bob', lock: 'legacy' } as never);
		const bobs = await notesOf();
		const bobMessage = (await A.app.$dialogs.sendMessage(NOTE, 'bob', () => {})) as unknown as string;
		await waitFor(() => expect(stored(bobMessage)).toBeTruthy());
		const row = await buildNoteMessageRow(noteDialogContext(bobs, NOTE_ID), {
			messageId, parts: [{ kind: 'text', text: 'not yours' }], refs: {}, ownerTimestamp: 1_900_000_000,
		});
		const theirs = signRow('dialog_messages', { ...row, dialog_hash: ctx.dialogHash }, bobs.identity.signSkey);

		writesCut = true;
		await A.app.store.login(A.hash);
		await waitFor(async () => {
			await A.app.$dialogs.ensureProjectionsHydrated();
			expect(bubble(A, messageId)).toBeTruthy();
		});
		await A.app.$dialogs.retireProjections(ctx.dialogHash, new Map([[messageId, theirs]]));
		expect(bubble(A, messageId)).toBeTruthy();
		await expectKept(A, messageId);
	}, 60_000);
});
