import { getDialogCollections, getUserCardsCollection } from './collections';
import { readAcceptedEvidence } from './operationLifecycle';
import { verifyReplicatedRow } from './rowVerification';
import { getVerifiedSignPkey } from './cardRegistry';
import { readDialogRow } from './dialogCache';
import { readCachedCard } from './userCardsCache';
import { settled } from './shapeLink';
import { cardVerification } from './userCardsLink';
import { enqueueIntent } from './intents';
import {
	intentEntityKey, signAndDispatchIntent,
	type DialogIntentPayload, type MessageIntentPayload, type MessageRevisionIntentPayload, type ReadyRowIntent,
} from './intentRecovery';
import type { SessionToken } from './outbox';
import { pinActiveSession, assertSessionUnchanged, SessionFencedError } from './sessionGuard';
import { VaultLockedError } from './keyCustody';
import { nextOwnerTimestamp } from './time';
import { kvGet, kvSet } from './localStore';
import type { UserCardRow } from '@buckitup/pq-client/types';
import { EncryptionManagerPQ } from '@/libs/EncryptionManagerPQ';
import { decodeHexOrBase64 } from '@/libs/enigma';
import { fileRefsOf, type ContentPart } from '@buckitup/pq-client/content';
import {
	buildNoteDialogKeyDeletion, buildNoteDialogKeyRow, buildNoteEditRow, buildNoteMessageRow, buildNoteRetractionRow, type NoteDialogContext,
} from '@buckitup/pq-client/noteDialog';
import { ensureDerivedCard, type DerivedCard } from '@/lib/notes/derivedCard';
import { checkNoteRow } from '@/lib/notes/noteWrites';
import { pendingCardWrites } from './outbox';
import type { DerivedSigner } from './sessionIdentities';
import {
	buildDialogKeyRow, buildMessageRow, buildRevisionRow, deriveSenderMsgKey, encryptContent, reactionHash as computeReactionHash, wrapSenderMsgKey,
	type DialogRowCrypto,
} from '@buckitup/pq-client/dialogs';

function decode(str: string, fieldName: string): Uint8Array {
	const result = decodeHexOrBase64(str);
	if (!result) throw new Error(`${fieldName} is empty`);
	return result;
}

export { SessionFencedError, pinActiveSession, assertSessionUnchanged };


async function vaultKeys() {
	let em: InstanceType<typeof EncryptionManagerPQ> | null;
	try {
		em = EncryptionManagerPQ.getInstance() as unknown as InstanceType<typeof EncryptionManagerPQ>;
	} catch (e) {
		throw new VaultLockedError(String((e as Error)?.message ?? e));
	}
	if (!em) throw new VaultLockedError('vault instance not available');
	try {
		return await em.exportVaultKeys();
	} catch (e) {
		throw new VaultLockedError(String((e as Error)?.message ?? e));
	}
}

async function signSkeyBytes(): Promise<Uint8Array> {
	const keys = await vaultKeys();
	return decode(keys.sign_skey, 'sign_skey');
}

export async function ownSenderMsgKey(peerHash: string): Promise<Uint8Array> {
	const keys = await vaultKeys();
	const signSkey = decode(keys.sign_skey, 'sign_skey');
	const kemSkey = decode(keys.crypt_skey, 'crypt_skey');
	return deriveSenderMsgKey(signSkey, kemSkey, peerHash);
}

const pendingKeyPublish = new Map<string, Promise<void>>();

const keyPublishedHereKey = (myHash: string, dialogHash: string) => `dialog-key-published-here:${myHash}|${dialogHash}`;

async function keyPublishedHere(myHash: string, dialogHash: string): Promise<boolean> {
	let mark: unknown;
	try {
		mark = await kvGet<boolean>(keyPublishedHereKey(myHash, dialogHash));
	} catch (e) {
		if (e instanceof VaultLockedError) {
			throw new VaultLockedError('whether this device published its dialog key cannot be read while the account is locked', { cause: e });
		}
		throw new Error(`Whether this device published its dialog key cannot be read — the message waits for recovery: ${String((e as Error)?.message ?? e)}`, { cause: e });
	}
	return mark === true;
}

export async function ensureOwnDialogKeyPublished(
	peerHash: string,
	dialogHash: string,
	myHash: string,
	token: SessionToken
): Promise<void> {
	const guardKey = `${dialogHash}|${myHash}`;
	const inFlight = pendingKeyPublish.get(guardKey);
	if (inFlight) return inFlight;

	const promise = ensureOwnDialogKeyPublishedUnguarded(peerHash, dialogHash, myHash, token);
	pendingKeyPublish.set(guardKey, promise);
	try {
		await promise;
	} finally {
		if (pendingKeyPublish.get(guardKey) === promise) pendingKeyPublish.delete(guardKey);
	}
}

async function ensureOwnDialogKeyPublishedUnguarded(
	peerHash: string,
	dialogHash: string,
	myHash: string,
	token: SessionToken
): Promise<void> {
	if (token.userHash !== myHash) {
		throw new SessionFencedError(
			`ensureOwnDialogKeyPublished: token account (${token.userHash}) does not match the row's own owner (${myHash})`
		);
	}
	const keyId = `${dialogHash}|${myHash}`;
	const dialogColls = getDialogCollections(dialogHash);
	const keysState = await settled(dialogColls.keys as unknown as Parameters<typeof settled>[0]);
	const myKeyRow = (dialogColls.keys.get(keyId)
		?? (keysState.state === 'failed' ? await readDialogRow('dialog_keys', keyId) : null)) as Record<string, unknown> | null | undefined;
	const [rowVerification, current] = await Promise.all([
		myKeyRow ? verifyReplicatedRow('dialog_keys', myKeyRow, getVerifiedSignPkey) : null,
		keyPublishedHere(myHash, dialogHash),
	]);
	if (current && myKeyRow && rowVerification?.status === 'verified' && !myKeyRow.deleted_flag) return;

	const accepted = await readAcceptedEvidence('dialog_keys', keyId, myHash);
	switch (accepted.kind) {
		case 'present':
			if (current && !accepted.row.deleted_flag) return;
			break;
		case 'missing': break;
		case 'locked': throw new VaultLockedError('the accepted dialog key cannot be read while the account is locked');
		case 'corrupt':
		case 'unavailable':
			throw new Error(`The accepted dialog key cannot be read (${accepted.failure}) — the message waits for recovery`);
	}
	assertSessionUnchanged(token, 'ensureOwnDialogKeyPublished:afterAcceptedSnapshotLookup');
	if (myKeyRow && rowVerification?.status !== 'verified') {
		throw new Error(`The dialog key row cannot be verified (${rowVerification?.status}) — the message waits for recovery`);
	}
	if (keysState.state === 'failed') {
		throw new Error(`Dialog keys are not readable yet — the message waits for recovery: ${String((keysState.error as Error)?.message ?? keysState.error)}`, { cause: keysState.error });
	}

	assertSessionUnchanged(token, 'ensureOwnDialogKeyPublished:beforeVaultAccess');
	const senderMsgKey = await ownSenderMsgKey(peerHash);
	assertSessionUnchanged(token, 'ensureOwnDialogKeyPublished:afterVaultExport');
	const cards = getUserCardsCollection();
	const cardsState = await settled(cards as unknown as Parameters<typeof settled>[0]);
	assertSessionUnchanged(token, 'ensureOwnDialogKeyPublished:afterPeerCardPreload');
	const cachedPeerCard = cardsState.state === 'failed' && !cards.get(peerHash) ? await readCachedCard(peerHash) : null;
	const peerCard = [cards.get(peerHash) as UserCardRow | undefined, cachedPeerCard]
		.find((card) => card && cardVerification(card).status === 'verified') ?? null;
	if (!peerCard || !peerCard.crypt_pkey) {
		throw new Error('Peer crypt_pkey not found');
	}
	const peerCryptPkey = decode(peerCard.crypt_pkey, 'peerCard.crypt_pkey');
	const existing = (myKeyRow && rowVerification?.status === 'verified' ? myKeyRow : null)
		?? (accepted.kind === 'present' ? (accepted.row as Record<string, unknown>) : null);
	const keysRow = await buildDialogKeyRow({
		senderHash: myHash,
		peerHash,
		dialogHash,
		senderMsgKey,
		peerCryptPkey,
		ownerTimestamp: nextOwnerTimestamp(existing ? Number(existing.owner_timestamp) : null),
	}, dialogRowCrypto);
	assertSessionUnchanged(token, 'ensureOwnDialogKeyPublished:beforeKeyPublish');
	const readyRow: ReadyRowIntent = { kind: 'ready-row', relation: 'dialog_keys', row: keysRow, mutationType: existing ? 'update' : 'insert' };
	const intentId = await enqueueIntent(readyRow, myHash, 'dialog_keys');
	if (intentId === null) {
		throw new Error('This action could not be stored for sending. Nothing was sent — try again.');
	}
	assertSessionUnchanged(token, 'ensureOwnDialogKeyPublished:beforeSigning');
	const signSkey = await signSkeyBytes();
	assertSessionUnchanged(token, 'ensureOwnDialogKeyPublished:afterSignSkeyExport');
	const handle = await signAndDispatchIntent(intentId, readyRow, signSkey, { token });
	const outcome = handle.phase === 'accepted' ? { kind: 'accepted' as const } : await handle.acceptance;
	if (outcome.kind !== 'accepted') {
		const reason = outcome.kind === 'rejected' ? outcome.error : 'discarded before delivery';
		throw new Error(`Dialog key creation was not accepted: ${reason}`);
	}
	await discardSupersededKeyWrites(keyId, myHash)
		.then(() => kvSet(keyPublishedHereKey(myHash, dialogHash), true, myHash))
		.catch(() => undefined);
}

type Row = Record<string, unknown>;

async function discardSupersededKeyWrites(keyId: string, owner: string): Promise<void> {
	const [{ quarantinedEntries, discardEntry }, { entityKeyOf }] = await Promise.all([import('./outbox'), import('./writeContracts')]);
	for (const entry of await quarantinedEntries(owner)) {
		if (entry.relation !== 'dialog_keys') continue;
		const m = entry.mutations?.[0] as { modified?: Row; changes?: Row } | undefined;
		if (entityKeyOf('dialog_keys', m?.modified ?? m?.changes) === keyId) await discardEntry(entry.id);
	}
}

async function ownPendingRowOf(relation: string, entityKey: string, owner: string): Promise<Row | null> {
	const [{ pendingEntries }, { entityKeyOf }, { freshestOf }] = await Promise.all([
		import('./outbox'), import('./writeContracts'), import('./acceptedSnapshot'),
	]);
	let best: Row | null = null;
	for (const entry of await pendingEntries(owner)) {
		if (entry.relation !== relation) continue;
		const m = entry.mutations?.[0] as { modified?: Row; changes?: Row } | undefined;
		const row = m?.modified ?? m?.changes;
		if (row && entityKeyOf(relation, row) === entityKey) best = freshestOf(best, row);
	}
	return best;
}

// How long a revision waits for its dialog's shape to go live before it
// builds on the rows already known here.
const LIVE_BASE_WAIT_MS = 5_000;

const liveWithin = async (coll: Parameters<typeof settled>[0], ms: number): Promise<boolean> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const state = await Promise.race([
		settled(coll),
		new Promise<{ state: 'failed' }>((resolve) => { timer = setTimeout(() => resolve({ state: 'failed' }), ms); }),
	]).finally(() => clearTimeout(timer));
	return state.state === 'live';
};

// `knownFirst`: the shape is waited for while it may still go live
// (LIVE_BASE_WAIT_MS), so the base is the latest verified revision; when it
// fails or stays behind, as it does offline, a row already known here
// (verified on the shape, or own) is the base. The shape is waited for
// without a bound only when no row is known.
export async function trustedRowBase(
	relation: 'dialog_messages' | 'dialog_message_reactions',
	entityKey: string,
	owner: string,
	dialogHash: string,
	opts: { knownFirst?: boolean } = {},
): Promise<Row | null> {
	const { getAccepted, freshestOf } = await import('./acceptedSnapshot');
	const colls = getDialogCollections(dialogHash);
	const coll = (relation === 'dialog_messages' ? colls.messages : colls.reactions) as unknown as { preload?: () => Promise<void>; get(k: string): unknown };
	const read = async (): Promise<Row | null> => {
		const shapeRow = (coll.get(entityKey) ?? null) as Row | null;
		const verified = shapeRow && (await verifyReplicatedRow(relation, shapeRow, getVerifiedSignPkey)).status === 'verified' ? shapeRow : null;
		const own = freshestOf(await getAccepted(relation, entityKey, owner), await ownPendingRowOf(relation, entityKey, owner));
		return freshestOf(verified, own);
	};
	if (opts.knownFirst) {
		if (await liveWithin(coll as unknown as Parameters<typeof settled>[0], LIVE_BASE_WAIT_MS)) return read();
		const known = await read();
		if (known) return known;
	}
	await coll.preload?.().catch(() => {});
	return read();
}

/**
 * A note's message as this device knows it, for a revision: the latest
 * verified on the note's shape once it is live, or the freshest known here —
 * verified, or the notes identity's own still in the outbox — while it is not
 * (trustedRowBase `knownFirst`). Null when unknown. Refused when the row is
 * not this message of this note by the notes identity: a row found by its id
 * alone may be another note's.
 */
export async function noteMessageBase(
	note: { dialogHash: string; authorHash: string },
	messageId: string,
	owner: string,
): Promise<Row | null> {
	const base = await trustedRowBase('dialog_messages', messageId, owner, note.dialogHash, { knownFirst: true });
	if (base && (base.message_id !== messageId || base.dialog_hash !== note.dialogHash || base.sender_hash !== note.authorHash)) {
		throw Object.assign(new Error(`Message ${messageId} is not a message of this note`), { permanent: true });
	}
	return base;
}

const dialogRowCrypto: DialogRowCrypto = { encrypt: encryptContent, wrap: wrapSenderMsgKey };

const unsignedRow = (row: Row): Row => {
	const copy = { ...row };
	delete copy.sign_b64;
	delete copy.sign_hash;
	return copy;
};

const fileIdsOf = (parts: ContentPart[] | undefined): string[] =>
	(parts ?? []).flatMap(fileRefsOf).map((ref) => ref.fileId).filter(Boolean);

export async function materializeMessageIntent(
	payload: DialogIntentPayload,
	token: SessionToken
): Promise<ReadyRowIntent | null> {
	const readyRow = await materializeUnkeyed(payload, token);
	const entityKey = intentEntityKey(payload);
	return readyRow && entityKey ? { ...readyRow, entityKey } : readyRow;
}

async function materializeUnkeyed(
	payload: DialogIntentPayload,
	token: SessionToken
): Promise<ReadyRowIntent | null> {
	if (token.userHash !== payload.ownerHash) {
		throw new SessionFencedError(
			`materializeMessageIntent: token account (${token.userHash}) does not match payload.ownerHash (${payload.ownerHash})`
		);
	}
	assertSessionUnchanged(token, 'materializeMessageIntent:start');
	switch (payload.kind) {
		case 'message':
		case 'checkpoint':
			return materializeNewMessage(payload, token);
		case 'edit':
		case 'delete': {
			if (payload.noteId !== undefined || payload.notePeer !== undefined) return materializeNoteRevision(payload, token);
			const myKey = await ownSenderMsgKey(payload.peerHash);
			assertSessionUnchanged(token, 'materializeMessageIntent:afterKeyDerive');
			const base = await trustedRowBase('dialog_messages', payload.messageId, payload.ownerHash, payload.dialogHash);
			if (!base || base.sender_hash !== payload.ownerHash) {
				throw new Error(`materializeMessageIntent: no own revision of ${payload.messageId} to build on yet — the ${payload.kind} waits for recovery`);
			}
			const ownerTimestamp = nextOwnerTimestamp(Number(base.owner_timestamp));
			const revision = await buildRevisionRow(
				myKey,
				{
					message_id: payload.messageId,
					dialog_hash: payload.dialogHash,
					sender_hash: payload.ownerHash,
					sign_hash: base.sign_hash as string | null,
					owner_timestamp: base.owner_timestamp as number,
				},
				payload.kind === 'edit'
					? { parts: payload.parts ?? [], refs: payload.observedTails, ownerTimestamp }
					: { deleted: true, refs: payload.observedTails, ownerTimestamp },
				dialogRowCrypto,
			);
			assertSessionUnchanged(token, 'materializeMessageIntent:afterEncrypt');
			const fileIds = payload.kind === 'edit' ? fileIdsOf(payload.parts) : [];
			return {
				kind: 'ready-row',
				relation: 'dialog_messages',
				mutationType: 'update',
				...(fileIds.length ? { fileIds } : {}),
				row: unsignedRow(revision),
			};
		}
		case 'reaction': {
			await ensureOwnDialogKeyPublished(payload.peerHash, payload.dialogHash, payload.ownerHash, token);
			const myKey = await ownSenderMsgKey(payload.peerHash);
			assertSessionUnchanged(token, 'materializeMessageIntent:afterKeyDerive');
			const reactionHash = computeReactionHash(myKey, payload.messageId, payload.ownerHash, payload.emoji);
			const base = await trustedRowBase('dialog_message_reactions', reactionHash, payload.ownerHash, payload.dialogHash);
			const baseActive = !!base && !base.deleted_flag && base.message_sign_hash === payload.messageSignHash;
			if (baseActive === payload.desiredActive || (!base && !payload.desiredActive)) return null;
			const typeB64 = await encryptContent(myKey, payload.desiredActive ? payload.emoji : '');
			assertSessionUnchanged(token, 'materializeMessageIntent:afterEncrypt');
			return {
				kind: 'ready-row',
				relation: 'dialog_message_reactions',
				mutationType: base ? 'update' : 'insert',
				row: {
					reaction_hash: reactionHash,
					dialog_hash: payload.dialogHash,
					message_id: payload.messageId,
					message_sign_hash: payload.messageSignHash,
					reactor_hash: payload.ownerHash,
					type_b64: typeB64,
					deleted_flag: !payload.desiredActive,
					owner_timestamp: nextOwnerTimestamp(base ? Number(base.owner_timestamp) : null),
				},
			};
		}
		case 'receipt':
			await ensureOwnDialogKeyPublished(payload.peerHash, payload.dialogHash, payload.ownerHash, token);
			assertSessionUnchanged(token, 'materializeMessageIntent:afterKeyPublish');
			return { kind: 'ready-row', relation: 'dialog_message_receipts', mutationType: 'insert', row: payload.row };
	}
}

// ---------- notes (pq_notes_to_self.proposed.md) ----------
//
// A note's message is the notes identity's, to the note peer. What it needs
// goes through the account's outbox, each row proven by its own author: the
// notes identity's card and the note peer's (derivedCard.ts), the notes
// identity's dialog key wrapped to the peer, then the message. The outbox
// orders them (coordinator.ts: a key after its author's and its peer's queued
// cards, a message after its dialog's queued key), so the message is built
// and stored even while none of them has gone out.

const NOTES_SIGNER: DerivedSigner = { kind: 'notes' };

/** A note by its id, or a recovered note by its peer alone. */
export type NoteTarget = { noteId: string } | { notePeer: string };

/** The note's context for this session: EncryptionManagerPQ.noteDialog, or recoveredNoteDialog for a recovered note. */
function noteDialogOf(target: NoteTarget): NoteDialogContext {
	const em = EncryptionManagerPQ.getInstance() as unknown as {
		noteDialog(noteId: string): NoteDialogContext;
		recoveredNoteDialog(peerHash: string): NoteDialogContext;
	};
	return 'notePeer' in target ? em.recoveredNoteDialog(target.notePeer) : em.noteDialog(target.noteId);
}

/** The note's context for this session, checked against what the intent recorded. */
function noteContextFor(payload: MessageIntentPayload | MessageRevisionIntentPayload): NoteDialogContext {
	const notePeer = 'notePeer' in payload ? payload.notePeer : undefined;
	const ctx = noteDialogOf(notePeer !== undefined ? { notePeer } : { noteId: payload.noteId! });
	if (ctx.dialogHash !== payload.dialogHash || ctx.peerHash !== payload.peerHash) {
		throw new Error(`materializeMessageIntent: the note ${payload.noteId ?? notePeer} is not the dialog this message was written for`);
	}
	return ctx;
}

/** A write that failed once it was stored in the outbox still goes: what depends on it waits there for it. */
async function storedDespite(e: unknown, stored: () => Promise<boolean>): Promise<void> {
	if (e instanceof SessionFencedError || e instanceof VaultLockedError || !(await stored())) throw e;
}

async function ensureNoteCards(ctx: NoteDialogContext, noteId: string, owner: string, token: SessionToken): Promise<void> {
	const em = EncryptionManagerPQ.getInstance() as unknown as { derivedCard(signer: DerivedSigner): DerivedCard };
	for (const signer of [NOTES_SIGNER, { kind: 'note-peer', noteId } as DerivedSigner]) {
		assertSessionUnchanged(token, 'materializeNoteMessage:beforeCard');
		const card = em.derivedCard(signer);
		try {
			await ensureDerivedCard(card, signSkeyBytes);
		} catch (e) {
			await storedDespite(e, async () => (await pendingCardWrites(owner, card.userHash)).length > 0);
		}
	}
}

/**
 * The notes identity's dialog key of the note, unless a verified one is on
 * the server or one is queued. Any of them carries the same sender_msg_key,
 * derived from the note: a second row only meets the first.
 */
async function ensureNoteDialogKey(ctx: NoteDialogContext, owner: string, token: SessionToken): Promise<void> {
	const keyId = `${ctx.dialogHash}|${ctx.authorHash}`;
	if (await ownPendingRowOf('dialog_keys', keyId, owner)) return;
	const colls = getDialogCollections(ctx.dialogHash);
	// The note's shape when it is live already: the key as the server holds it
	// now, a deletion on another device included. Otherwise the key this device
	// saw accepted, without waiting for the shape; only with neither is the
	// shape waited for.
	if (!(await liveWithin(colls.keys as unknown as Parameters<typeof settled>[0], 0))) {
		const accepted = await readAcceptedEvidence('dialog_keys', keyId, owner, ctx.authorHash);
		if (accepted.kind === 'locked') throw new VaultLockedError('the note\'s accepted dialog key cannot be read while the account is locked');
		if (accepted.kind === 'present') {
			if (!accepted.row.deleted_flag) return;
			throw Object.assign(new Error('This note has been deleted: nothing was sent'), { permanent: true });
		}
	}
	const keysState = await settled(colls.keys as unknown as Parameters<typeof settled>[0]);
	const stored = (colls.keys.get(keyId) ?? (keysState.state === 'failed' ? await readDialogRow('dialog_keys', keyId) : null)) as Row | null | undefined;
	assertSessionUnchanged(token, 'materializeNoteMessage:afterKeyRead');
	if (stored) {
		const verdict = await verifyReplicatedRow('dialog_keys', stored, getVerifiedSignPkey);
		if (verdict.status !== 'verified') {
			throw new Error(`The note's dialog key cannot be verified (${verdict.status}) — the message waits for recovery`);
		}
		if (!stored.deleted_flag) return;
		throw Object.assign(new Error('This note has been deleted: nothing was sent'), { permanent: true });
	}

	// A key needs both cards on the server: its author's, which verifies it, and its peer's.
	await ensureNoteCards(ctx, ctx.noteId!, owner, token);
	const readyRow: ReadyRowIntent = {
		kind: 'ready-row', relation: 'dialog_keys', mutationType: 'insert', signer: NOTES_SIGNER,
		row: await buildNoteDialogKeyRow(ctx, nextOwnerTimestamp(), dialogRowCrypto),
	};
	requireNoteRow(ctx, readyRow);
	assertSessionUnchanged(token, 'materializeNoteMessage:beforeKeyPublish');
	const intentId = await enqueueIntent(readyRow, owner, 'dialog_keys');
	if (intentId === null) throw new Error('This action could not be stored for sending. Nothing was sent — try again.');
	try {
		// The account's key runs its outbox; the row is signed and proven by the notes identity (readyRow.signer).
		await signAndDispatchIntent(intentId, readyRow, await signSkeyBytes(), { token });
	} catch (e) {
		await storedDespite(e, async () => !!(await ownPendingRowOf('dialog_keys', keyId, owner)));
	}
}

/**
 * Marks a note's dialog key deleted (noteDeletion.ts): the notes identity's
 * revision of `keyRow`, the verified key the deletion plan found, stored as a
 * ready-row intent and sent through the account's outbox like the key itself.
 * Only within the session `token` pins: the deletion's own. Resolves once it
 * is stored; delivery is the outbox's.
 */
export async function storeNoteDialogKeyDeletion(target: NoteTarget, keyRow: Row, token: SessionToken): Promise<void> {
	assertSessionUnchanged(token, 'storeNoteDialogKeyDeletion:start');
	const owner = token.userHash;
	const ctx = noteDialogOf(target);
	const readyRow: ReadyRowIntent = {
		kind: 'ready-row', relation: 'dialog_keys', mutationType: 'update', signer: NOTES_SIGNER,
		row: unsignedRow(buildNoteDialogKeyDeletion(ctx, keyRow, nextOwnerTimestamp(Number(keyRow.owner_timestamp))) as unknown as Row),
	};
	requireNoteRow(ctx, readyRow);
	assertSessionUnchanged(token, 'storeNoteDialogKeyDeletion:beforeStore');
	const intentId = await enqueueIntent(readyRow, owner, 'dialog_keys');
	if (intentId === null) throw new Error('The note\'s deletion could not be stored. Nothing was sent — try again.');
	const keyId = `${ctx.dialogHash}|${ctx.authorHash}`;
	try {
		await signAndDispatchIntent(intentId, readyRow, await signSkeyBytes(), { token });
	} catch (e) {
		await storedDespite(e, async () => !!(await ownPendingRowOf('dialog_keys', keyId, owner)));
	}
}

/** The client's note rules (noteWrites.ts) on a row about to be signed. */
function requireNoteRow(ctx: NoteDialogContext, readyRow: ReadyRowIntent): void {
	const check = checkNoteRow(ctx, readyRow.relation, readyRow.row);
	if (!check.ok) throw Object.assign(new Error(`A note does not take this row (${check.reason})`), { permanent: true });
}

async function materializeNoteMessage(payload: MessageIntentPayload, token: SessionToken): Promise<ReadyRowIntent> {
	const ctx = noteContextFor(payload);
	await ensureNoteDialogKey(ctx, payload.ownerHash, token);
	assertSessionUnchanged(token, 'materializeNoteMessage:afterKeyPublish');
	const message = await buildNoteMessageRow(ctx, {
		messageId: payload.messageId,
		parts: payload.parts,
		refs: payload.observedTails,
		ownerTimestamp: payload.ownerTimestamp,
	}, dialogRowCrypto);
	assertSessionUnchanged(token, 'materializeNoteMessage:afterEncrypt');
	// A message goes after the manifests of the files it carries (coordinator.ts), as in any dialog.
	const fileIds = fileIdsOf(payload.parts);
	const readyRow: ReadyRowIntent = {
		kind: 'ready-row', relation: 'dialog_messages', mutationType: 'insert', signer: NOTES_SIGNER,
		...(fileIds.length ? { fileIds } : {}),
		row: unsignedRow(message),
	};
	requireNoteRow(ctx, readyRow);
	return readyRow;
}

/**
 * An edit or retraction of a note's message, by the notes identity, over its
 * trusted base (noteMessageBase): the verified row on the server, or its own
 * still in the outbox (a derived signer's rows keep no accepted snapshot). A retracted
 * message takes no edit, and retracting it again changes nothing.
 */
async function materializeNoteRevision(payload: MessageRevisionIntentPayload, token: SessionToken): Promise<ReadyRowIntent | null> {
	const ctx = noteContextFor(payload);
	const base = await noteMessageBase(ctx, payload.messageId, payload.ownerHash);
	assertSessionUnchanged(token, 'materializeNoteRevision:afterBase');
	if (!base) {
		throw new Error(`materializeMessageIntent: no own revision of ${payload.messageId} to build on yet — the ${payload.kind} waits for recovery`);
	}
	if (base.deleted_flag) {
		if (payload.kind === 'delete') return null;
		throw Object.assign(new Error('This message was deleted: the edit was not sent'), { permanent: true });
	}
	const revisionBase = {
		message_id: payload.messageId,
		dialog_hash: payload.dialogHash,
		sender_hash: ctx.authorHash,
		sign_hash: base.sign_hash as string,
		owner_timestamp: base.owner_timestamp as number,
	};
	const ownerTimestamp = nextOwnerTimestamp(Number(base.owner_timestamp));
	const revision = payload.kind === 'edit'
		? await buildNoteEditRow(ctx, revisionBase, { parts: payload.parts ?? [], refs: payload.observedTails, ownerTimestamp }, dialogRowCrypto)
		: await buildNoteRetractionRow(ctx, revisionBase, { refs: payload.observedTails, ownerTimestamp }, dialogRowCrypto);
	assertSessionUnchanged(token, 'materializeNoteRevision:afterEncrypt');
	const fileIds = payload.kind === 'edit' ? fileIdsOf(payload.parts) : [];
	const readyRow: ReadyRowIntent = {
		kind: 'ready-row', relation: 'dialog_messages', mutationType: 'update', signer: NOTES_SIGNER,
		...(fileIds.length ? { fileIds } : {}),
		row: unsignedRow(revision),
	};
	requireNoteRow(ctx, readyRow);
	return readyRow;
}

async function materializeNewMessage(
	payload: MessageIntentPayload,
	token: SessionToken
): Promise<ReadyRowIntent> {
	if (payload.noteId !== undefined) return materializeNoteMessage(payload, token);
	await ensureOwnDialogKeyPublished(payload.peerHash, payload.dialogHash, payload.ownerHash, token);
	assertSessionUnchanged(token, 'materializeMessageIntent:afterKeyPublish');
	const myKey = await ownSenderMsgKey(payload.peerHash);
	assertSessionUnchanged(token, 'materializeMessageIntent:afterKeyDerive');
	const message = await buildMessageRow(myKey, {
		messageId: payload.messageId,
		dialogHash: payload.dialogHash,
		senderHash: payload.ownerHash,
		parts: payload.parts,
		refs: payload.observedTails,
		ownerTimestamp: payload.ownerTimestamp,
	}, dialogRowCrypto);
	assertSessionUnchanged(token, 'materializeMessageIntent:afterEncrypt');
	const fileIds = fileIdsOf(payload.parts);
	return {
		kind: 'ready-row',
		relation: 'dialog_messages',
		mutationType: 'insert',
		...(fileIds.length ? { fileIds } : {}),
		row: unsignedRow(message),
	};
}
