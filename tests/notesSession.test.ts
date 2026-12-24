// @vitest-environment jsdom
// The session signs as the account's notes identity and the peers of its
// notes (pq_notes_to_self.proposed.md § Writing as the notes identity). Their
// writes queue in the account's outbox, and every request is proven by the
// author of its rows, as the server checks: never by the account for them.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { accountNotes } from '@buckitup/pq-client/notes';
import { signedUserCard } from '@buckitup/pq-client/derivedIdentity';
import { noteDialogContext, type NoteDialogContext } from '@buckitup/pq-client/noteDialog';
import { verifyUserCard } from '@buckitup/pq-client/verifyCard';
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
const NOTES = { kind: 'notes' } as const;
// The server's owner: some account, never a derived identity (derivedCard.ts).
const OWNER = 'u_' + 'e'.repeat(128);
let deviceAdmin: string | null = OWNER;
const PEER = { kind: 'note-peer', noteId: NOTE_ID } as const;

/** What every module of the running app sees: the client's session after startApp. */
const session = async () => {
	const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
	const em = EncryptionManagerPQ.getInstance();
	const accountKey = async () => fromBase64((await em.exportVaultKeys()).sign_skey);
	const { ensureDerivedCard } = await import('@/lib/notes/derivedCard');
	return {
		em,
		accountKey,
		ids: await import('@/lib/data/sessionIdentities'),
		/** Publishes `signer`'s card as the app does. */
		publish: (signer: typeof NOTES | typeof PEER, verifiedCard?: (userHash: string) => Promise<string | null>) =>
			ensureDerivedCard(em.derivedCard(signer), accountKey, verifiedCard),
		/** The account's notes, derived outside the session: what another device of the account derives. */
		notes: async () => {
			const keys = await em.exportVaultKeys();
			return accountNotes({ signSkey: fromBase64(keys.sign_skey), cryptSkey: fromBase64(keys.crypt_skey) });
		},
	};
};

const proofsBy = (author: string) => server.proofs.filter((p) => p.author === author).map((p) => ({ author: p.author, valid: proofIsValid(p) }));
/** The reason a delivery is held for, or what it is when it is no delivery. */
const held = async (publishing: ReturnType<Awaited<ReturnType<typeof session>>['publish']>) => {
	const handle = await publishing;
	return typeof handle === 'string' ? handle : handle.held?.reason ?? handle.phase;
};
const accepted = async (handle: Awaited<ReturnType<Awaited<ReturnType<typeof session>>['publish']>>) => {
	if (typeof handle === 'string') throw new Error(`expected a delivery, got ${handle}`);
	expect((await handle.acceptance).kind).toBe('accepted');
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

describe('the notes identity in the session', () => {
	it('is derived at sign-in, the same as on any device of the account, and gone at logout', async () => {
		await register(A);
		const { em, ids, notes } = await session();
		expect(em.notesUserHash).toBe((await notes()).identity.userHash);
		expect(ids.derivedSigner(A.hash, NOTES).userHash).toBe(em.notesUserHash);

		// each signing key is a copy: the sender wipes it after a request, and the next is whole
		const first = await ids.derivedSigner(A.hash, NOTES).signingKey();
		first.fill(0);
		const second = await ids.derivedSigner(A.hash, NOTES).signingKey();
		expect(second.some((b) => b !== 0)).toBe(true);

		await A.app.store.logout();
		expect(em.notesUserHash).toBeNull();
		expect(() => ids.derivedSigner(A.hash, NOTES)).toThrow(/not open/);
	});

	it('publishes its card proven by itself, never by the account', async () => {
		await register(A);
		const { em, publish } = await session();
		const notesHash = em.notesUserHash;
		await accepted(await publish(NOTES));

		expect(verifyUserCard(server.table('user_cards').get(notesHash)!).status).toBe('verified');
		expect(proofsBy(notesHash)).toEqual([{ author: notesHash, valid: true }]);
		// every request was proven by its rows' author
		expect(server.proofs.every(proofIsValid)).toBe(true);
		// a second call finds it
		expect(await publish(NOTES)).toBe('present');
	});

	it('queues a write offline in the account\'s outbox, and replays it after a new sign-in, proven by the notes identity', async () => {
		await register(A);
		const { em, publish } = await session();
		const notesHash = em.notesUserHash;

		net.mode = 'offline';
		// the live attempt fails for want of a connection; the write is stored
		await publish(NOTES).catch(() => {});
		const pending = await A.app.outbox.pendingEntries(A.hash);
		expect(pending.map((e) => [e.userHash, e.signer])).toEqual([[A.hash, NOTES]]);
		expect(server.table('user_cards').has(notesHash)).toBe(false);

		await signIn(A);
		goOnline();
		await vi.waitFor(() => expect(server.table('user_cards').has(notesHash)).toBe(true), { timeout: 15_000, interval: 100 });
		expect(proofsBy(notesHash).at(-1)).toEqual({ author: notesHash, valid: true });
	}, 30_000);

	it('counts another device\'s card of the same identity as its own', async () => {
		await register(A);
		const { em, publish, notes } = await session();
		// another device of the account published first, with its own signature and timestamp
		server.table('user_cards').set(em.notesUserHash, signedUserCard((await notes()).identity, 1_700_000_000));

		// it raced: the card was not seen when this device decided to publish
		await accepted(await publish(NOTES, async () => null));
		expect(await A.app.outbox.quarantinedEntries(A.hash)).toEqual([]);
	});
});

describe('a derived card', () => {
	it('is held, unsent, while the device has no owner, and goes by itself once it has one: the first card taken there would own it', async () => {
		await register(A);
		const { em, publish } = await session();
		deviceAdmin = null;
		expect(await held(publish(NOTES))).toBe('awaiting_owner');
		expect(server.table('user_cards').has(em.notesUserHash)).toBe(false);
		expect(proofsBy(em.notesUserHash)).toEqual([]);
		const [entry] = await A.app.outbox.pendingEntries(A.hash);
		expect(entry.ownerHeld).toBeDefined();
		expect(await A.app.outbox.heldStateOf(entry.id, A.hash)).toMatchObject({ kind: 'held', reason: 'awaiting_owner' });

		deviceAdmin = OWNER;
		await vi.waitFor(() => expect(server.table('user_cards').has(em.notesUserHash)).toBe(true), { timeout: 15_000, interval: 100 });
		expect(proofsBy(em.notesUserHash)).toEqual([{ author: em.notesUserHash, valid: true }]);
		await vi.waitFor(async () => expect(await A.app.outbox.pendingEntries(A.hash)).toEqual([]));
	}, 30_000);

	it('asks the server for its owner each time: a node reset while the tab is open leaves the server with none', async () => {
		await register(A);
		const { em, publish } = await session();
		await accepted(await publish(PEER));

		deviceAdmin = null;
		server.table('user_cards').clear();
		expect(await held(publish(NOTES))).toBe('awaiting_owner');
		expect(server.table('user_cards').has(em.notesUserHash)).toBe(false);
		expect(proofsBy(em.notesUserHash)).toEqual([]);
	});

	it('asks the server whether it holds the card: one this tab saw before a node reset does not stand in for it', async () => {
		await register(A);
		const { em, publish, notes } = await session();
		// another device of the account published it, and this tab has seen it
		server.table('user_cards').set(em.notesUserHash, signedUserCard((await notes()).identity, 1_700_000_000));
		expect(await publish(NOTES)).toBe('present');

		deviceAdmin = null;
		server.table('user_cards').clear();
		// the card this tab verified is not 'present': one is queued, and held for the owner
		expect(await held(publish(NOTES))).toBe('awaiting_owner');
		expect(server.table('user_cards').has(em.notesUserHash)).toBe(false);
		expect(proofsBy(em.notesUserHash)).toEqual([]);
	});

	it.each([
		['got no answer, as for the network', () => { throw new TypeError('Failed to fetch'); }, true],
		['was refused, as for the server', () => new Response(null, { status: 500 }), false],
	])('waits while the owner read %s', async (_, answer, network) => {
		await register(A);
		const { em, publish } = await session();
		const device = server.route;
		server.route = (url, init) => (url.endsWith('/device_identity') ? answer() : device?.(url, init));
		expect(await publish(NOTES).catch((e) => e)).toMatchObject({ permanent: false, network, message: expect.stringMatching(/owner could not be read/) });
		expect((await A.app.outbox.pendingEntries(A.hash))[0].lastErrorNetwork).toBe(network || undefined);
		expect(proofsBy(em.notesUserHash)).toEqual([]);
	});

	it('waits as for the network when the read of the server\'s card gets no answer', async () => {
		await register(A);
		const { em, publish } = await session();
		deviceAdmin = null;
		const route = server.route;
		server.route = (url, init) => {
			if (url.includes('table=user_cards')) throw new TypeError('Failed to fetch');
			return route?.(url, init);
		};
		expect(await publish(NOTES, async () => null).catch((e) => e)).toMatchObject({ permanent: false, network: true });
		expect((await A.app.outbox.pendingEntries(A.hash))[0].lastErrorNetwork).toBe(true);
		expect(proofsBy(em.notesUserHash)).toEqual([]);
	});

	it('that the server already holds settles even while the device has no owner: meeting it makes no one the owner', async () => {
		await register(A);
		const { em, publish, notes } = await session();
		deviceAdmin = null;
		server.table('user_cards').set(em.notesUserHash, signedUserCard((await notes()).identity, 1_700_000_000));
		await accepted(await publish(NOTES, async () => null));
		expect(await A.app.outbox.pendingEntries(A.hash)).toEqual([]);
	});

	it('is queued once, however often it is asked for while it waits, and is not the account\'s own card write', async () => {
		await register(A);
		const { publish } = await session();
		net.mode = 'offline';
		await publish(NOTES).catch(() => {});
		expect(await publish(NOTES)).toBe('queued');
		expect(await publish(NOTES)).toBe('queued');
		expect(await A.app.outbox.pendingEntries(A.hash)).toHaveLength(1);
		// the account's card logic does not count it as one of the account's card writes
		expect(await A.app.outbox.pendingCardWrites(A.hash)).toEqual([]);
	});

	it('refused by the server is not queued again: the one in the outbox waits for the user\'s Retry or Discard', async () => {
		await register(A);
		const { em, publish } = await session();
		server.reject = (relation) => relation === 'user_cards'
			? { status: 'error', error: 'validation_failed', details: { sign_b64: ['is invalid'] }, permanent422: true }
			: null;
		await expect(publish(NOTES)).rejects.toThrow();
		expect(await A.app.outbox.quarantinedEntries(A.hash)).toHaveLength(1);

		expect(await publish(NOTES)).toBe('queued');
		expect(await publish(NOTES)).toBe('queued');
		expect(await A.app.outbox.quarantinedEntries(A.hash)).toHaveLength(1);
		expect(await A.app.outbox.pendingEntries(A.hash)).toEqual([]);
		expect(proofsBy(em.notesUserHash)).toHaveLength(1);

		// discarded, it no longer stands in the way of a new one
		server.reject = null;
		const [refused] = await A.app.outbox.quarantinedEntries(A.hash);
		await A.app.outbox.discardEntry(refused.id);
		await accepted(await publish(NOTES));
	});

	it('cannot be signed once its account is closed', async () => {
		await register(A);
		const { em } = await session();
		const card = em.derivedCard(PEER);
		expect(verifyUserCard(card.row(1_700_000_000)).status).toBe('verified');
		await A.app.store.logout();
		expect(() => card.row(1_700_000_001)).toThrow(/open on this device/);
	});

	it('stays the identity it was made for, and is refused for a malformed signer', async () => {
		await register(A);
		const { em } = await session();
		const signer: { kind: 'note-peer'; noteId: string } = { ...PEER };
		const card = em.derivedCard(signer);
		signer.noteId = 'ff'.repeat(16);
		expect(card.signer).toEqual(PEER);
		expect(card.row(1_700_000_000).user_hash).toBe(card.userHash);
		expect(() => em.derivedCard({ kind: 'notes', label: 'x' })).toThrow(TypeError);
	});
});

describe('a note dialog context', () => {
	const OTHER_NOTE = 'ffeeddccbbaa99887766554433221100';
	// By name: each app start of the harness loads its own copy of the modules, and of their error classes.
	const LOCKED = expect.objectContaining({ name: 'VaultLockedError' });
	const REFUSED = expect.objectContaining({ name: 'NoteDialogError' });
	// sessionGuard.ts's SessionFencedError, which carries no name of its own
	const FENCED = expect.objectContaining({ message: expect.stringMatching(/: fenced — /) });
	/** What a context shows of itself, its keys included: equal contexts are the same dialog with the same keys. */
	const facts = (ctx: NoteDialogContext) => ({
		noteId: ctx.noteId,
		authorHash: ctx.authorHash,
		peerHash: ctx.peerHash,
		dialogHash: ctx.dialogHash,
		authorSignPkey: Array.from(ctx.authorSignPkey()),
		senderMsgKey: Array.from(ctx.senderMsgKey()),
	});

	it('is the note\'s dialog between the notes identity and the note peer, the same as on any device of the account', async () => {
		await register(A);
		const { em, notes } = await session();
		const ctx = em.noteDialog(NOTE_ID);

		// another device of the account derives it from the keys alone
		expect(facts(ctx)).toEqual(facts(noteDialogContext(await notes(), NOTE_ID)));
		expect(ctx.authorHash).toBe(em.notesUserHash);
		expect(ctx.peerHash).toBe(em.notePeerHash(NOTE_ID));
		expect(ctx.authorHash).not.toBe(A.hash);
		const card = ctx.peerCard(1_700_000_000);
		expect([card.user_hash, verifyUserCard(card).status]).toEqual([ctx.peerHash, 'verified']);

		// another note is another dialog of the same author
		const other = em.noteDialog(OTHER_NOTE);
		expect(other.authorHash).toBe(ctx.authorHash);
		expect(other.dialogHash).not.toBe(ctx.dialogHash);
		expect(() => em.noteDialog('NOT-A-NOTE')).toThrow(REFUSED);
	});

	it('ends with its session: after logout it reads no key, nor after the same account signs in again, which makes its own', async () => {
		await register(A);
		const { em } = await session();
		const ctx = em.noteDialog(NOTE_ID);
		const recovered = em.recoveredNoteDialog(ctx.peerHash);
		const before = facts(ctx);

		await A.app.store.logout();
		for (const old of [ctx, recovered]) {
			expect(() => old.senderMsgKey()).toThrow(FENCED);
			expect(() => old.authorSignPkey()).toThrow(FENCED);
		}
		expect(() => ctx.peerCard(1_700_000_001)).toThrow(FENCED);
		expect(() => em.noteDialog(NOTE_ID)).toThrow(LOCKED);
		expect(() => em.recoveredNoteDialog(before.peerHash)).toThrow(LOCKED);

		// the same account signed in again: a new session, whose contexts are the same dialog
		await A.app.store.login(A.hash);
		expect(facts(em.noteDialog(NOTE_ID))).toEqual(before);
		// a context of the session that ended stays ended
		for (const old of [ctx, recovered]) {
			expect(() => old.senderMsgKey()).toThrow(FENCED);
			expect(() => old.authorSignPkey()).toThrow(FENCED);
		}
		expect(() => ctx.peerCard(1_700_000_002)).toThrow(FENCED);
	});

	it('belongs to its session\'s account: another account open on the device has its own, and never lends its keys to the first one\'s', async () => {
		await register(A);
		const { em } = await session();
		const ofA = em.noteDialog(NOTE_ID);
		const factsOfA = facts(ofA);

		// a second account of the device: registering it closes the first
		await A.app.store.registerNewUser({ name: 'Bob', lock: 'legacy' } as never);
		const bob = A.app.store.currentUserHash as unknown as string;
		expect(bob).not.toBe(A.hash);
		const ofBob = em.noteDialog(NOTE_ID);
		expect(ofBob.authorHash).not.toBe(factsOfA.authorHash);
		expect(ofBob.dialogHash).not.toBe(factsOfA.dialogHash);
		// the first account's context reads nothing of the open one
		expect(() => ofA.senderMsgKey()).toThrow(FENCED);
		expect(() => ofA.peerCard(1_700_000_003)).toThrow(FENCED);

		// switching back gives the first account its own dialog again; neither earlier context comes back
		await A.app.store.login(A.hash);
		expect(facts(em.noteDialog(NOTE_ID))).toEqual(factsOfA);
		expect(() => ofA.senderMsgKey()).toThrow(FENCED);
		expect(() => ofBob.senderMsgKey()).toThrow(FENCED);
	});

	it('of a recovered dialog is the same dialog without a note id, and signs no peer card', async () => {
		await register(A);
		const { em } = await session();
		const named = em.noteDialog(NOTE_ID);
		const recovered = em.recoveredNoteDialog(named.peerHash);

		expect(facts(recovered)).toEqual({ ...facts(named), noteId: null });
		expect(() => recovered.peerCard(1_700_000_000)).toThrow(REFUSED);
		// the notes identity is the author of every note, never a peer
		expect(() => em.recoveredNoteDialog(em.notesUserHash!)).toThrow(REFUSED);
	});
});

describe('a note peer', () => {
	it('queued in an earlier session, goes in the next one without the note being opened there', async () => {
		await register(A);
		const { em, publish } = await session();
		const peerHash = em.notePeerHash(NOTE_ID);
		net.mode = 'offline';
		await publish(PEER).catch(() => {});

		// a new session, which has not looked at the note: it derives the peer from the entry
		await signIn(A);
		goOnline();
		await vi.waitFor(() => expect(server.table('user_cards').has(peerHash)).toBe(true), { timeout: 15_000, interval: 100 });
		expect(proofsBy(peerHash)).toEqual([{ author: peerHash, valid: true }]);
		expect(await A.app.outbox.quarantinedEntries(A.hash)).toEqual([]);
	}, 30_000);
});

describe('the account\'s outbox', () => {
	it('never proves rows the account did not write and no identity of it signed, nor a signer\'s entry whose rows are another\'s', async () => {
		await register(A);
		const { em, notes } = await session();
		const { enqueue } = A.app.outbox;
		const peer = (await notes()).peer(NOTE_ID);
		const card = (row: ReturnType<typeof signedUserCard>) => [{ type: 'insert', syncMetadata: { relation: 'user_cards' }, modified: row }];

		net.mode = 'offline';
		await enqueue(card(signedUserCard(peer, 1_700_000_000)), A.hash);
		await enqueue(card(signedUserCard(peer, 1_700_000_001)), A.hash, { signer: NOTES });
		goOnline();
		const { drainPendingWrites } = await import('@/lib/data/ingest');
		drainPendingWrites(A.hash, async () => fromBase64((await em.exportVaultKeys()).sign_skey));

		await vi.waitFor(async () => expect(await A.app.outbox.quarantinedEntries(A.hash)).toHaveLength(2), { timeout: 15_000, interval: 100 });
		expect(proofsBy(peer.userHash)).toEqual([]);
		expect(server.table('user_cards').has(peer.userHash)).toBe(false);
	}, 30_000);

	it('keeps a derived write for its own account: another account\'s session neither sends nor drops it', async () => {
		await register(A);
		const { em, publish } = await session();
		const notesHash = em.notesUserHash!;
		deviceAdmin = null;
		expect(await held(publish(NOTES))).toBe('awaiting_owner');

		// another account takes the device, and the server gets its owner meanwhile
		await A.app.store.registerNewUser({ name: 'Bob', lock: 'legacy' } as never);
		const bob = A.app.store.currentUserHash as unknown as string;
		deviceAdmin = OWNER;
		// longer than the owner hold's first retry (outbox RETRY_BASE_MS), which would send it in a session of its account
		await new Promise((resolve) => setTimeout(resolve, 7_000));
		expect(server.table('user_cards').has(notesHash)).toBe(false);
		expect(proofsBy(notesHash)).toEqual([]);
		// the first account's records are sealed for it: the open one finds none of them its own
		expect((await A.app.outbox.pendingEntries(bob)).filter((e) => e.signer)).toEqual([]);

		// back in its own account's session, it was kept, and goes, proven by the notes identity
		await A.app.store.login(A.hash);
		await vi.waitFor(() => expect(server.table('user_cards').has(notesHash)).toBe(true), { timeout: 15_000, interval: 100 });
		expect(proofsBy(notesHash)).toEqual([{ author: notesHash, valid: true }]);
	}, 45_000);
});
