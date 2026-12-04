// @vitest-environment jsdom
// A note read through the dialog store (dialogIdentity.ts): its hash, its key
// and the ownership of its rows are the notes identity's, never the
// account's, and only for the session the note's context belongs to. A
// contact dialog reads as it always has.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { accountNotes, type AccountNotes } from '@buckitup/pq-client/notes';
import { buildNoteDialogKeyRow, buildNoteMessageRow, noteDialogContext, notesAuthorCard } from '@buckitup/pq-client/noteDialog';
import { buildDialogKeyRow, dialogHash as computeDialogHash, deriveSenderMsgKey, encryptContent } from '@buckitup/pq-client/dialogs';
import { encodeContent } from '@buckitup/pq-client/content';
import { makeTestIdentity } from './helpers/signedFixtures';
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
const TS = 1_700_000_000;

/** The account's notes, derived from its keys alone: what any device of it derives. */
const notesOf = async (): Promise<AccountNotes> => {
	const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
	const keys = await EncryptionManagerPQ.getInstance().exportVaultKeys();
	return accountNotes({ signSkey: fromBase64(keys.sign_skey), cryptSkey: fromBase64(keys.crypt_skey) });
};

/** A note with one message, as another device of the account wrote it: the card, the dialog key and the message, each signed by the notes identity. */
const seedNote = async (text: string) => {
	const notes = await notesOf();
	const ctx = noteDialogContext(notes, NOTE_ID);
	const sign = <T extends Record<string, unknown>>(relation: string, row: T) => signRow(relation, row, notes.identity.signSkey);
	server.table('user_cards').set(ctx.authorHash, notesAuthorCard(notes, TS) as never);
	const key = sign('dialog_keys', await buildNoteDialogKeyRow(ctx, TS + 1));
	server.table('dialog_keys').set(`${key.dialog_hash}|${key.sender_hash}`, key as never);
	const message = sign('dialog_messages', await buildNoteMessageRow(ctx, { parts: [{ kind: 'text', text }], refs: {}, ownerTimestamp: TS + 2 }));
	server.table('dialog_messages').set(message.message_id as string, message as never);
	return { ctx, message };
};

let A: Client;
beforeEach(() => {
	server.reset();
	net.mode = 'online';
	A = newClient('Alice');
});
afterEach(() => stopAll());

describe('a note in the dialog store', () => {
	it('is the dialog of the notes identity and the note peer, the one any device of the account derives', async () => {
		await register(A);
		const { $dialogs } = A.app;
		const notes = await notesOf();
		const ctx = noteDialogContext(notes, NOTE_ID);

		const identity = $dialogs.getDialogIdentity({ noteId: NOTE_ID })!;
		expect(identity).toMatchObject({
			kind: 'note', ownerHash: A.hash, selfHash: ctx.authorHash, peerHash: ctx.peerHash,
			dialogHash: ctx.dialogHash, noteId: NOTE_ID, peerWrites: false,
		});
		expect(identity.selfHash).not.toBe(A.hash);
		expect($dialogs.getDialogHash({ noteId: NOTE_ID })).toBe(ctx.dialogHash);
		expect($dialogs.selfHashOf(ctx.dialogHash)).toBe(ctx.authorHash);
		expect(Array.from(await identity.ownSenderMsgKey())).toEqual(Array.from(ctx.senderMsgKey()));
	});

	it('reads and decrypts its messages as the notes identity\'s own, and only once the note is known to the session', async () => {
		await register(A);
		const { $dialogs } = A.app;
		const { ctx, message } = await seedNote('milk, eggs');

		// a note the session has not opened reads as the account's dialog would: no key of the account opens it
		const unknown = await $dialogs.decryptMessageRow(message);
		expect(unknown).toMatchObject({ decrypted: false, awaitingKey: true });
		expect(unknown.isMine).not.toBe(true);

		$dialogs.getDialogIdentity({ noteId: NOTE_ID });
		const read = await $dialogs.decryptMessageRow(message);
		expect(read).toMatchObject({ decrypted: true, text: 'milk, eggs', isMine: true });
		expect(Array.from(await $dialogs.getSenderMsgKey(ctx.dialogHash, ctx.authorHash))).toEqual(Array.from(ctx.senderMsgKey()));
		// the peer writes nothing: no key of it is looked for
		expect(await $dialogs.getSenderMsgKey(ctx.dialogHash, ctx.peerHash)).toBeNull();
	});

	it('is forgotten with its session: after a new sign-in its rows wait until the note is opened again', async () => {
		await register(A);
		const { $dialogs } = A.app;
		const { message } = await seedNote('call the bank');
		$dialogs.getDialogIdentity({ noteId: NOTE_ID });
		expect(await $dialogs.decryptMessageRow(message)).toMatchObject({ decrypted: true, isMine: true });

		await A.app.store.logout();
		await A.app.store.login(A.hash);
		await vi.waitFor(() => expect($dialogs.selfHashOf(message.dialog_hash)).toBe(A.hash));
		expect(await $dialogs.decryptMessageRow(message)).toMatchObject({ decrypted: false, awaitingKey: true });

		$dialogs.getDialogIdentity({ noteId: NOTE_ID });
		expect(await $dialogs.decryptMessageRow(message)).toMatchObject({ decrypted: true, text: 'call the bank', isMine: true });
	});
});

/** The signed-in account's own key row in its dialog with a contact, on the server, and the key it carries. */
const seedOwnContactKey = async () => {
	const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
	const em = EncryptionManagerPQ.getInstance();
	const keys = await em.exportVaultKeys();
	const signSkey = fromBase64(keys.sign_skey);
	const peer = makeTestIdentity(7, 'contact');
	const key = deriveSenderMsgKey(signSkey, fromBase64(keys.crypt_skey), peer.userHash);
	const row = signRow('dialog_keys', await buildDialogKeyRow({
		senderHash: A.hash, peerHash: peer.userHash, senderMsgKey: key,
		peerCryptPkey: peer.card.crypt_pkey as string, ownerTimestamp: TS,
	}), signSkey);
	server.table('dialog_keys').set(`${row.dialog_hash}|${row.sender_hash}`, row as never);
	return { em, peerHash: peer.userHash, dialogHash: row.dialog_hash as string, key };
};

/** Holds the next vault key export until released: a key read paused where it reads the account's keys. */
const holdNextKeyExport = (em: { exportVaultKeys(): Promise<unknown> }) => {
	const real = em.exportVaultKeys.bind(em);
	let release!: () => void;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	const spy = vi.spyOn(em, 'exportVaultKeys').mockImplementationOnce(async () => { await gate; return real(); });
	return { spy, release };
};

describe('a read that outlives its session', () => {
	// sessionGuard.ts's SessionFencedError, which carries no name of its own
	const FENCED = expect.objectContaining({ message: expect.stringMatching(/: fenced — /) });

	it('of a dialog identity\'s key is refused once its session has ended, the same account signed in again included', async () => {
		await register(A);
		const { $dialogs } = A.app;
		const contact = $dialogs.getDialogIdentity('u_' + 'a'.repeat(128))!;
		const note = $dialogs.getDialogIdentity({ noteId: NOTE_ID })!;
		await expect(contact.ownSenderMsgKey()).resolves.toBeInstanceOf(Uint8Array);
		await expect(note.ownSenderMsgKey()).resolves.toBeInstanceOf(Uint8Array);

		await A.app.store.logout();
		await A.app.store.login(A.hash);
		await expect(contact.ownSenderMsgKey()).rejects.toEqual(FENCED);
		await expect(note.ownSenderMsgKey()).rejects.toEqual(FENCED);
		// the new session's identities have the key
		await expect($dialogs.getDialogIdentity(contact.peerHash)!.ownSenderMsgKey()).resolves.toBeInstanceOf(Uint8Array);
	});

	it('of a sender key gives nothing out, and leaves nothing for the next session to find, when its session ends while it runs', async () => {
		await register(A);
		const { $dialogs } = A.app;
		const { em, dialogHash, key } = await seedOwnContactKey();
		const { spy, release } = holdNextKeyExport(em);

		const stale = $dialogs.getSenderMsgKey(dialogHash, A.hash);
		await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
		await A.app.store.logout();
		await A.app.store.login(A.hash);
		release();
		expect(await stale).toBeNull();

		// the new session derives the key itself: the stale read cached nothing
		const before = spy.mock.calls.length;
		expect(Array.from((await $dialogs.getSenderMsgKey(dialogHash, A.hash))!)).toEqual(Array.from(key));
		expect(spy.mock.calls.length).toBe(before + 1);
	});

	it('of a sender key is never joined by the next session, which reads its own', async () => {
		await register(A);
		const { $dialogs } = A.app;
		const { em, dialogHash, key } = await seedOwnContactKey();
		const { spy, release } = holdNextKeyExport(em);

		const stale = $dialogs.getSenderMsgKey(dialogHash, A.hash);
		await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
		await A.app.store.logout();
		await A.app.store.login(A.hash);
		// asked again while the earlier session's read is still held
		expect(Array.from((await $dialogs.getSenderMsgKey(dialogHash, A.hash))!)).toEqual(Array.from(key));
		release();
		expect(await stale).toBeNull();
	});

	it('of a note\'s registration ends with the session, before any account change is seen', async () => {
		await register(A);
		const { $dialogs, outbox } = A.app;
		const { ctx } = await seedNote('water the plants');
		$dialogs.getDialogIdentity({ noteId: NOTE_ID });
		expect($dialogs.selfHashOf(ctx.dialogHash)).toBe(ctx.authorHash);

		outbox.stopLeaderElection(); // the session ends; the signed-in account has not changed yet
		expect($dialogs.selfHashOf(ctx.dialogHash)).toBe(A.hash);
	});

	it('of a message gives no content out when its session ends after the key is read', async () => {
		await register(A);
		const { $dialogs, outbox } = A.app;
		const { dialogHash, key } = await seedOwnContactKey();
		const row = {
			dialog_hash: dialogHash, sender_hash: A.hash, message_id: 'dmsg_stale',
			content_b64: await encryptContent(key, encodeContent([{ kind: 'text', text: 'the safe code is 4711' }])),
		};
		// an ordinary chat reads as before, and its key is now cached
		expect(await $dialogs.decryptMessageRow(row)).toMatchObject({ decrypted: true, text: 'the safe code is 4711', isMine: true });

		const stale = $dialogs.decryptMessageRow(row);
		outbox.stopLeaderElection(); // the session ends while the content is being decrypted
		const read = await stale;
		expect(read).toMatchObject({ decrypted: false, awaitingKey: true });
		expect(JSON.stringify(read)).not.toContain('4711');
	});
});

/**
 * Ends the session (the outbox token, as logout does) from inside the AES-GCM
 * decryption of `sealedB64` (nonce, then ciphertext), then lets it finish.
 * Other decryptions running meanwhile pass through untouched. Resolves the
 * number of times that ciphertext was decrypted.
 */
const endSessionWhileDecrypting = (outbox: { stopLeaderElection(): void }, sealedB64: string) => {
	const target = fromBase64(sealedB64).subarray(12);
	const subtle = globalThis.crypto.subtle;
	const real = subtle.decrypt.bind(subtle);
	const seen = { count: 0 };
	vi.spyOn(subtle, 'decrypt').mockImplementation(async (...args: Parameters<SubtleCrypto['decrypt']>) => {
		const data = new Uint8Array(ArrayBuffer.isView(args[2]) ? args[2].buffer.slice(args[2].byteOffset, args[2].byteOffset + args[2].byteLength) : args[2]);
		if (data.length === target.length && data.every((b, i) => b === target[i])) {
			seen.count++;
			outbox.stopLeaderElection();
		}
		return real(...args);
	});
	return seen;
};

describe('a note read whose session ends while it decrypts', () => {
	it('of a message\'s refs does not refuse the message: it waits, as for a key not here yet', async () => {
		await register(A);
		const { $dialogs, outbox } = A.app;
		const { message } = await seedNote('rent due friday');
		expect(message.refs_map_b64).toBeTruthy();
		$dialogs.getDialogIdentity({ noteId: NOTE_ID });
		// the key is read in the session; the refs are the next thing decrypted
		expect(await $dialogs.decryptMessageRow(message)).toMatchObject({ decrypted: true });

		const refsDecrypted = endSessionWhileDecrypting(outbox, message.refs_map_b64 as string);
		const verdict = await $dialogs.admitMessageRow(message);
		expect(refsDecrypted.count).toBe(1);
		expect(verdict.status).not.toBe('invalid');
	});

	it('of a message\'s history gives no revision out', async () => {
		await register(A);
		const { $dialogs, outbox } = A.app;
		const { ctx, message } = await seedNote('passport in the drawer');
		server.table('dialog_messages_versions').set(`${message.message_id}|${message.sign_hash}`, message as never);
		$dialogs.getDialogIdentity({ noteId: NOTE_ID });
		// in the session, the revision reads
		expect(await $dialogs.getMessageHistory(ctx.dialogHash, message.message_id)).toEqual([
			expect.objectContaining({ verified: true, text: 'passport in the drawer' }),
		]);

		const contentDecrypted = endSessionWhileDecrypting(outbox, message.content_b64 as string);
		const history = await $dialogs.getMessageHistory(ctx.dialogHash, message.message_id);
		expect(contentDecrypted.count).toBe(1);
		expect(history).toEqual([]);
	});
});

describe('a contact dialog in the dialog store', () => {
	it('is the account\'s, as before notes', async () => {
		await register(A);
		const { $dialogs } = A.app;
		const peer = 'u_' + 'a'.repeat(128);
		const identity = $dialogs.getDialogIdentity(peer)!;
		expect(identity).toMatchObject({
			kind: 'contact', ownerHash: A.hash, selfHash: A.hash, peerHash: peer,
			dialogHash: computeDialogHash(A.hash, peer), noteId: null, peerWrites: true,
		});
		expect($dialogs.getDialogHash(peer)).toBe(identity.dialogHash);
		expect($dialogs.selfHashOf(identity.dialogHash)).toBe(A.hash);
	});
});
