// Electric shape → TanStack DB collection registry.
//
// user_cards syncs as a whole-table shape — it is the public directory and
// every row is needed to verify anyone. Everything else is filtered to the
// scope that needs it: user_storage to the signed-in account, dialog tables
// to the dialog being viewed, both opened lazily. Collections
// with no subscribers stop syncing and free memory after `gcTime`.
import { createCollection } from '@tanstack/db';
import { electricCollectionOptions } from '@tanstack/electric-db-collection';
import { persistedCollectionOptions } from '@tanstack/browser-db-sqlite-persistence';
import { getPersistence } from './persistence';
import { alwaysActiveVisibility } from './visibility';
import { mirrorDialogTable } from './dialogCache';
import { userCardsFetch, userCardsShapeLink } from './userCardsLink';
import { mirrorUserCards } from './userCardsCache';
import { createShapeLink, registerShapeLink, type ShapeLink } from './shapeLink';
import { AccountMismatchError } from './keyCustody';
import type {
	UserCardRow,
	UserStorageRow,
	DialogKeyRow,
	DialogMessageRow,
	DialogMessageVersionRow,
	DialogMessageReactionRow,
	DialogMessageReceiptRow,
} from '@buckitup/pq-client/types';

import { electricUrl } from './shapeRead';
import { FetchError } from '@electric-sql/client';
import { bearerFor, handleShapeAuth401, whenSignedIn, notesBearerFor, notesReadSucceeded, openNotesSession, waitForNotesReadAccess, type NotesReadOwner } from './readSession';
import { isNoteDialog, isNoteDialogIdentity } from './noteDialogs';
import { isShapeBlocked, markShapeUnblocked, waitForUnblock } from './accessGate';

// Electric serializes Postgres bigint (int8) as string; timestamps fit in 2^53.
const parser = { int8: (v: string) => Number(v) };

const DIALOG_GC_MS = 60_000; // keep closed dialogs warm for quick back-navigation

// Validation, not sanitization: the dialog hash format is fixed by the
// protocol (chat docs: pq_dialogs.md §Identifiers). Anything else is a bug at
// the call site and must fail loudly, not be silently rewritten into a
// different (still wrong) shape filter.
const DIALOG_HASH_RE = /^di_[0-9a-f]{128}$/;
const assertDialogHash = (value: string): string => {
	if (!DIALOG_HASH_RE.test(value)) {
		throw new Error(`Invalid dialog_hash: ${JSON.stringify(value)}`);
	}
	return value;
};

const USER_HASH_RE = /^u_[0-9a-f]{128}$/;
const assertUserHash = (value: string): string => {
	if (!USER_HASH_RE.test(value)) {
		throw new Error(`Invalid user_hash: ${JSON.stringify(value)}`);
	}
	return value;
};

const shapeDefaults = { parser, runtimeVisibility: alwaysActiveVisibility };

// `notesOwner`: whose notes identity a read is, when it is a note's (null otherwise).
const gatedStream = (link: ShapeLink, table: string, fetchClient: typeof fetch = link.fetchClient, notesOwner: () => NotesReadOwner | null = () => null) => {
	let parkedOn: string | null = null;
	// A note read parked on a refused session or a missing card, until it reads again.
	let notesParked: NotesReadOwner | null = null;
	return {
		fetchClient: (async (input, init) => {
			const response = await fetchClient(input, init);
			if (response.ok && parkedOn) {
				markShapeUnblocked(parkedOn);
				parkedOn = null;
			}
			// Read again, with a session or with none needed (the server left
			// `trust`): the wait is over, and so is the status it raised.
			if (response.ok && notesParked) {
				notesReadSucceeded(notesParked);
				notesParked = null;
			}
			return response;
		}) as typeof fetch,
		onError: async (error: Error) => {
			// A note's dialog is read as the notes identity, never with the
			// account's session. Refused by the trust chain, it waits for the
			// account's vouch (notesAccess.ts); before the notes identity's
			// card is on the server, it waits for the card (ingest.ts). Either
			// way it tries again when woken. With no session to be had at all
			// (no account, another account's note), it is unavailable and stops.
			const owns = notesOwner();
			if (error instanceof FetchError && error.status === 401 && owns) {
				const json = error.json as { error?: string; shape?: string } | undefined;
				const opened = json?.error === 'read_session_required' && json.shape ? await openNotesSession(json.shape, table, owns) : 'unavailable';
				if (opened === 'opened') return {};
				link.report();
				if (opened === 'unavailable') return;
				notesParked = owns;
				await waitForNotesReadAccess(opened === 'no_card' ? 'card' : 'access');
				return {};
			}
			if (error instanceof FetchError && error.status === 401) {
				const json = error.json as { error?: string; shape?: string } | undefined;
				if (json?.error === 'read_session_required' && json.shape) {
					const ok = await handleShapeAuth401({ error: json.error, shape: json.shape }, table);
					if (ok) return {};
					if (!isShapeBlocked(json.shape)) {
						await whenSignedIn();
						return {};
					}
					parkedOn = json.shape;
					link.report();
					await waitForUnblock(json.shape);
					return {};
				}
			}
			link.report();
			return {};
		},
	};
};

// Wrap an Electric collection config with the shared SQLite persistence when
// it is available (initPersistence() ran and OPFS exists). Electric stores its
// shape cursor in the persisted metadata, so a wrapped collection warm-starts
// from disk and resumes the stream from the stored offset instead of
// re-fetching the shape. Without persistence the config passes through
// untouched — same in-memory behaviour as before.
//
// Bump SCHEMA_VERSION when a row type changes shape; mismatched local data is
// then dropped and re-synced from the server (the server is always the source
// of truth — local SQLite is only a cache plus outbox).
//
// 2: signature payloads became length-framed; rows (and outbox entries)
//    signed under the old payload no longer verify and the server wiped them.
const SCHEMA_VERSION = 2;

// The wrapped config's generics survive at runtime; typing the passthrough
// exactly would just duplicate the library's own overloads.
const persisted = <C extends { id?: string }>(config: C): C => {
	const persistence = getPersistence();
	if (!persistence) return config;
	return persistedCollectionOptions({
		...(config as C & Parameters<typeof persistedCollectionOptions>[0]),
		persistence,
		schemaVersion: SCHEMA_VERSION,
	}) as unknown as C;
};

// ---------- global collections ----------

let userCards: ReturnType<typeof buildUserCards> | null = null;
const buildUserCards = () =>
	createCollection(
		persisted(electricCollectionOptions<UserCardRow>({
			id: 'user_cards',
			shapeOptions: {
				// /shapes is the sanctioned endpoint going forward (backend team,
				// 2026-07-31); the legacy guarded /user_card proxy needs a special
				// offset dance and is being phased out.
				url: electricUrl('/shapes'),
				params: { table: 'user_cards' },
				...shapeDefaults,
				headers: { Authorization: () => bearerFor('user_cards') },
				...gatedStream(userCardsShapeLink, 'user_cards', userCardsFetch),
			},
			getKey: (r) => r.user_hash,
		}))
	);

export function getUserCardsCollection() {
	if (!userCards) {
		userCards = buildUserCards();
		registerShapeLink(userCards, userCardsShapeLink);
		mirrorUserCards(userCards);
	}
	return userCards;
}

// Scoped to one account. user_storage reads are public, so an unfiltered
// shape streams every account's rows to every client — bandwidth we do not
// need and metadata we should not hold. Every caller here addresses its own
// user_hash, so the filter costs nothing. This makes the collection lazy
// (built after login) the way the dialog collections already are.
let userStorage: ReturnType<typeof buildUserStorage> | null = null;
let userStorageOwner: string | null = null;

const buildUserStorage = (userHash: string) => {
	const link = createShapeLink();
	const coll = createCollection(
		persisted(electricCollectionOptions<UserStorageRow>({
			id: `us-${userHash.slice(0, 24)}`,
			shapeOptions: {
				url: electricUrl('/shapes'),
				params: { table: 'user_storage', where: `user_hash = '${assertUserHash(userHash)}'` },
				...shapeDefaults,
				headers: { Authorization: () => bearerFor('user_storage') },
				...gatedStream(link, 'user_storage'),
			},
			getKey: (r) => `${r.user_hash}|${r.uuid}`,
		}))
	);
	registerShapeLink(coll, link);
	return coll;
};

/**
 * Storage collection for the signed-in account.
 *
 * Requires the account: there is no meaningful account-less view of
 * user_storage, and falling back to an unfiltered shape would quietly restore
 * the network-wide sync this replaced.
 */
export function getUserStorageCollection(userHash?: string) {
	const owner = userHash ?? userStorageOwner;
	if (!owner) {
		throw new Error('user_storage collection requires a user_hash; is anyone signed in?');
	}
	if (userStorage && userStorageOwner !== owner) {
		throw new AccountMismatchError(`user_storage is open for another account; refusing ${owner}`);
	}
	if (!userStorage) {
		userStorage = buildUserStorage(owner);
		userStorageOwner = owner;
	}
	return userStorage;
}

/** Drops the per-account collection on logout. */
export function resetUserStorageCollection() {
	userStorage = null;
	userStorageOwner = null;
}

const peerGalleryRows = new Map<string, ReturnType<typeof buildPeerGalleryRow>>();

const buildPeerGalleryRow = (ownerHash: string, where: string) => {
	const link = createShapeLink();
	const coll = createCollection(
		electricCollectionOptions<UserStorageRow>({
			id: `us-gallery-${ownerHash.slice(0, 24)}`,
			shapeOptions: {
				url: electricUrl('/shapes'),
				params: { table: 'user_storage', where },
				...shapeDefaults,
				headers: { Authorization: () => bearerFor('user_storage') },
				...gatedStream(link, 'user_storage'),
			},
			getKey: (r) => `${r.user_hash}|${r.uuid}`,
			gcTime: DIALOG_GC_MS,
		}),
	);
	registerShapeLink(coll, link);
	return coll;
};

export function getPeerGalleryRowCollection(ownerHash: string, where: string) {
	const key = `${assertUserHash(ownerHash)}|${where}`;
	let coll = peerGalleryRows.get(key);
	if (!coll) {
		coll = buildPeerGalleryRow(ownerHash, where);
		peerGalleryRows.set(key, coll);
	}
	return coll;
}

export function readyPeerGalleryRowCollection(ownerHash: string, where: string) {
	const coll = peerGalleryRows.get(`${ownerHash}|${where}`);
	return coll?.isReady() ? coll : null;
}

// ---------- dialogs others opened with an account ----------

// The dialog_keys rows naming an account as peer: who opened a dialog with it
// (chat repo: pq_dialogs § Participation). A recovering device's temporary
// account follows them to find the guardians who wrote to it; one collection
// per account, kept live while followed, instead of a fresh read every pass.
const inboundKeys = new Map<string, ReturnType<typeof buildInboundKeys>>();

const buildInboundKeys = (userHash: string) => {
	const link = createShapeLink();
	const coll = createCollection(
		electricCollectionOptions<DialogKeyRow>({
			id: `dk-in-${userHash.slice(0, 24)}`,
			shapeOptions: {
				url: electricUrl('/shapes'),
				params: { table: 'dialog_keys', where: `peer_hash = '${assertUserHash(userHash)}'` },
				...shapeDefaults,
				headers: { Authorization: () => bearerFor('dialog_keys') },
				...gatedStream(link, 'dialog_keys'),
			},
			getKey: (r) => `${r.dialog_hash}|${r.sender_hash}`,
			gcTime: DIALOG_GC_MS,
		}),
	);
	registerShapeLink(coll, link);
	return coll;
};

export function getInboundDialogKeysCollection(userHash: string) {
	let coll = inboundKeys.get(userHash);
	if (!coll) {
		coll = buildInboundKeys(userHash);
		inboundKeys.set(userHash, coll);
	}
	return coll;
}

const outboundKeys = new Map<string, ReturnType<typeof buildOutboundKeys>>();

const buildOutboundKeys = (userHash: string) => {
	const link = createShapeLink();
	const coll = createCollection(
		electricCollectionOptions<DialogKeyRow>({
			id: `dk-out-${userHash.slice(0, 24)}`,
			shapeOptions: {
				url: electricUrl('/shapes'),
				params: { table: 'dialog_keys', where: `sender_hash = '${assertUserHash(userHash)}'` },
				...shapeDefaults,
				headers: { Authorization: () => bearerFor('dialog_keys') },
				...gatedStream(link, 'dialog_keys'),
			},
			getKey: (r) => `${r.dialog_hash}|${r.sender_hash}`,
			gcTime: DIALOG_GC_MS,
		}),
	);
	registerShapeLink(coll, link);
	return coll;
};

export function getOutboundDialogKeysCollection(userHash: string) {
	let coll = outboundKeys.get(userHash);
	if (!coll) {
		coll = buildOutboundKeys(userHash);
		outboundKeys.set(userHash, coll);
	}
	return coll;
}

// ---------- the dialogs of the account's notes ----------

// The notes identity's own dialog_keys rows: one per note it ever wrote in,
// named or not (SDK noteDialogDirectory finds the recovered ones among them).
// Read with no credential of the account, as a note's dialog is
// (noteDialogs.ts): with the notes identity's read session where one is
// needed, never the account's, which would tie the two.
const notesKeys = new Map<string, ReturnType<typeof buildNotesKeys>>();

const buildNotesKeys = (notesHash: string) => {
	const link = createShapeLink();
	const ownsKeys: NotesReadOwner = (identity) => identity === notesHash;
	const coll = createCollection(
		electricCollectionOptions<DialogKeyRow>({
			id: `dk-notes-${notesHash.slice(0, 24)}`,
			shapeOptions: {
				url: electricUrl('/shapes'),
				params: { table: 'dialog_keys', where: `sender_hash = '${assertUserHash(notesHash)}'` },
				...shapeDefaults,
				headers: { Authorization: () => notesBearerFor('dialog_keys', ownsKeys) },
				...gatedStream(link, 'dialog_keys', link.fetchClient, () => ownsKeys),
			},
			getKey: (r) => `${r.dialog_hash}|${r.sender_hash}`,
			gcTime: DIALOG_GC_MS,
		}),
	);
	registerShapeLink(coll, link);
	return coll;
};

/** The dialog_keys rows of the notes identity `notesHash`, read with no credential of the account (the notes identity's session in `trust`). */
export function getNotesKeysCollection(notesHash: string) {
	let coll = notesKeys.get(notesHash);
	if (!coll) {
		coll = buildNotesKeys(notesHash);
		notesKeys.set(notesHash, coll);
	}
	return coll;
}

// ---------- per-dialog collections ----------

export interface DialogCollections {
	keys: ReturnType<typeof buildDialogCollections>['keys'];
	messages: ReturnType<typeof buildDialogCollections>['messages'];
	versions: ReturnType<typeof buildDialogCollections>['versions'];
	reactions: ReturnType<typeof buildDialogCollections>['reactions'];
	receipts: ReturnType<typeof buildDialogCollections>['receipts'];
}

// A note's dialog is read with no credential of the account: the notes identity's session in `trust` (noteDialogs.ts).
const dialogShape = (table: string, dialogHash: string, link: ShapeLink) => {
	// Read only by the notes identity of this note, as marked (noteDialogs.ts).
	const ownsNote: NotesReadOwner = (identity) => isNoteDialogIdentity(dialogHash, identity);
	return {
		url: electricUrl('/shapes'),
		params: { table, where: `dialog_hash = '${assertDialogHash(dialogHash)}'` },
		...shapeDefaults,
		headers: { Authorization: () => (isNoteDialog(dialogHash) ? notesBearerFor(table, ownsNote) : bearerFor(table)) },
		...gatedStream(link, table, link.fetchClient, () => (isNoteDialog(dialogHash) ? ownsNote : null)),
	};
};

const buildDialogCollections = (dialogHash: string) => {
	const suffix = dialogHash.slice(0, 24);
	const links = {
		keys: createShapeLink(), messages: createShapeLink(), versions: createShapeLink(),
		reactions: createShapeLink(), receipts: createShapeLink(),
	};
	const colls = {
		keys: createCollection(
			persisted(electricCollectionOptions<DialogKeyRow>({
				id: `dk-${suffix}`,
				shapeOptions: dialogShape('dialog_keys', dialogHash, links.keys),
				getKey: (r) => `${r.dialog_hash}|${r.sender_hash}`,
				gcTime: DIALOG_GC_MS,
			}))
		),
		messages: createCollection(
			persisted(electricCollectionOptions<DialogMessageRow>({
				id: `dm-${suffix}`,
				shapeOptions: dialogShape('dialog_messages', dialogHash, links.messages),
				getKey: (r) => r.message_id,
				gcTime: DIALOG_GC_MS,
			}))
		),
		versions: createCollection(
			persisted(electricCollectionOptions<DialogMessageVersionRow>({
				id: `dmv-${suffix}`,
				shapeOptions: dialogShape('dialog_messages_versions', dialogHash, links.versions),
				getKey: (r) => `${r.message_id}|${r.sign_hash}`,
				gcTime: DIALOG_GC_MS,
			}))
		),
		reactions: createCollection(
			persisted(electricCollectionOptions<DialogMessageReactionRow>({
				id: `dmr-${suffix}`,
				shapeOptions: dialogShape('dialog_message_reactions', dialogHash, links.reactions),
				getKey: (r) => r.reaction_hash,
				gcTime: DIALOG_GC_MS,
			}))
		),
		receipts: createCollection(
			persisted(electricCollectionOptions<DialogMessageReceiptRow>({
				id: `dmc-${suffix}`,
				shapeOptions: dialogShape('dialog_message_receipts', dialogHash, links.receipts),
				getKey: (r) => r.receipt_hash,
				gcTime: DIALOG_GC_MS,
			}))
		),
	};
	for (const k of Object.keys(links) as Array<keyof typeof links>) registerShapeLink(colls[k], links[k]);
	return colls;
};

const DIALOG_TABLES: Record<keyof DialogCollections, string> = {
	keys: 'dialog_keys',
	messages: 'dialog_messages',
	versions: 'dialog_messages_versions',
	reactions: 'dialog_message_reactions',
	receipts: 'dialog_message_receipts',
};

const mirrorDialogCollections = (entry: DialogCollections): (() => void) => {
	const unsubs = (Object.keys(DIALOG_TABLES) as Array<keyof DialogCollections>)
		.map((k) => mirrorDialogTable(entry[k], DIALOG_TABLES[k] as Parameters<typeof mirrorDialogTable>[1]));
	return () => unsubs.forEach((u) => u());
};

// LRU: the collections themselves stop syncing once unused (gcTime), but the
// registry would otherwise keep a strong reference to every dialog bundle
// visited in the session. Keep the current dialog plus a small warm set for
// quick back-navigation, and drop the rest.
const MAX_WARM_DIALOGS = 8;
const dialogRegistry = new Map<string, DialogCollections>();
const dialogUnmirror = new Map<string, () => void>();

export function getDialogCollections(dialogHash: string): DialogCollections {
	const existing = dialogRegistry.get(dialogHash);
	if (existing) {
		// refresh recency: re-insert moves the key to the end of Map order
		dialogRegistry.delete(dialogHash);
		dialogRegistry.set(dialogHash, existing);
		return existing;
	}

	const entry = buildDialogCollections(dialogHash);
	dialogRegistry.set(dialogHash, entry);
	dialogUnmirror.set(dialogHash, mirrorDialogCollections(entry));

	while (dialogRegistry.size > MAX_WARM_DIALOGS) {
		const oldest = dialogRegistry.keys().next().value as string | undefined;
		if (oldest === undefined) break;
		dialogRegistry.delete(oldest);
		dialogUnmirror.get(oldest)?.();
		dialogUnmirror.delete(oldest);
	}
	return entry;
}

/**
 * Reads a dialog without joining the warm set.
 *
 * A background sweep over many dialogs must not touch the LRU: inserting one
 * entry per dialog evicts the dialog the user is actually in, and an evicted
 * entry is rebuilt as a *new* collection while the open view still holds the
 * old one — which then stops syncing. So a dialog already warm is reused as
 * is, and anything else is built outside the registry and torn down when the
 * reader is done.
 */
export async function withDialogCollections<T>(
	dialogHash: string,
	read: (colls: DialogCollections) => Promise<T>,
): Promise<T> {
	const warm = dialogRegistry.get(dialogHash);
	if (warm) return read(warm);

	const transient = buildDialogCollections(dialogHash);
	try {
		return await read(transient);
	} finally {
		await Promise.allSettled(Object.values(transient).map((c) => c.cleanup?.()));
	}
}

/** Whether a dialog is already in the warm set — a caller that only needs to
 * read a dialog can release it afterwards without evicting one the user is
 * actually in. */
export function isDialogWarm(dialogHash: string): boolean {
	return dialogRegistry.has(dialogHash);
}

/** Test/inspection helper. */
export function _dialogRegistrySize(): number {
	return dialogRegistry.size;
}
