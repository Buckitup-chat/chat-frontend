// Identity check for idempotent retries.
//
// A unique-key conflict from the server only proves that SOME row with that
// key exists — not that it is the row we tried to write. Treating every
// "has already been taken" as success silently swallows lost updates (the
// third-party review, finding 3). The honest rule: a conflicting insert is a
// success only if the server row is byte-identical to ours, which we can
// verify by comparing signatures — a retry re-sends the same signed object.
import { getDialogCollections, getUserCardsCollection, getUserStorageCollection } from './collections';
import { toBytes } from '@buckitup/pq-client/signature';
import { wireBool } from '@buckitup/pq-client/rows';
import { markSignedRows } from './noteDialogs';
import type { DerivedSigner } from './sessionIdentities';
import { verifyUserCard } from '@buckitup/pq-client/verifyCard';
import type { UserCardRow } from '@buckitup/pq-client/types';

export interface MutationLike {
	type?: string;
	modified?: Record<string, unknown>;
	changes?: Record<string, unknown>;
	syncMetadata?: { relation?: string };
}

const rowOf = (m: MutationLike): Record<string, unknown> | null => m.modified ?? m.changes ?? null;

const lookup = async (relation: string, row: Record<string, unknown>): Promise<Record<string, unknown> | undefined> => {
	switch (relation) {
		case 'user_cards': {
			const coll = getUserCardsCollection();
			await coll.preload();
			return coll.get(String(row.user_hash)) as Record<string, unknown> | undefined;
		}
		case 'user_storage': {
			const coll = getUserStorageCollection(String(row.user_hash));
			await coll.preload();
			return coll.get(`${row.user_hash}|${row.uuid}`) as Record<string, unknown> | undefined;
		}
		case 'dialog_keys':
		case 'dialog_messages':
		case 'dialog_message_reactions':
		case 'dialog_message_receipts': {
			const dialogHash = String(row.dialog_hash || '');
			if (!dialogHash) return undefined;
			const colls = getDialogCollections(dialogHash);
			const byRelation = {
				dialog_keys: () => colls.keys.get(`${row.dialog_hash}|${row.sender_hash}`),
				dialog_messages: () => colls.messages.get(String(row.message_id)),
				dialog_message_reactions: () => colls.reactions.get(String(row.reaction_hash)),
				dialog_message_receipts: () => colls.receipts.get(String(row.receipt_hash)),
			} as const;
			const coll = {
				dialog_keys: colls.keys,
				dialog_messages: colls.messages,
				dialog_message_reactions: colls.reactions,
				dialog_message_receipts: colls.receipts,
			}[relation];
			await coll.preload();
			return byRelation[relation as keyof typeof byRelation]() as Record<string, unknown> | undefined;
		}
		default:
			return undefined;
	}
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Whether two signature values are the same signature.
 *
 * Never compare these as strings. The same bytes reach us in more than one
 * spelling — the shape endpoint returns binary columns as base64 without
 * padding while a signed payload is built with it, and a row that has been
 * through local persistence arrives as `\x`-hex or as bytes — so an identical
 * signature routinely fails a string comparison. toBytes normalizes all of
 * them; this is the same trimorphism the verification path already handles.
 */
const sameSignature = (a: string | Uint8Array | null | undefined, b: string | Uint8Array | null | undefined): boolean => {
	if (!a || !b) return false;
	try {
		const x = toBytes(a);
		const y = toBytes(b);
		return x.length === y.length && x.every((v, i) => v === y[i]);
	} catch (e) {
		// Unparseable on either side is "not confirmed", never "confirmed":
		// this result decides whether a durable entry may be dropped.
		console.warn('[data] signature comparison failed:', e);
		return false;
	}
};

/**
 * True iff the server already holds exactly the row this mutation carries
 * (same signature). Polls the live collection briefly: the conflicting row
 * arrives through the shape stream, which may lag the 422 by a moment.
 */
export async function mutationAppliedOnServer(mutation: MutationLike, opts: { attempts?: number; delayMs?: number } = {}): Promise<boolean> {
	return rowStandsOnServer(mutation, (remote, row) => sameSignature(remote.sign_b64 as string | Uint8Array | null | undefined, row.sign_b64 as string | Uint8Array | null | undefined), opts);
}

/**
 * As mutationAppliedOnServer, for a row signed by an identity derived from the
 * account (sessionIdentities.ts). Every device derives the same identity but
 * signs its own card, so for a card any valid one under the same user_hash —
 * the same key, the hash being its digest — is the one this device meant.
 * A note's dialog key likewise, when this one is a live key being inserted:
 * every device wraps the same sender_msg_key, derived from the note, so any
 * verified live row of the same author to the same peer carries what this one
 * would. Any other change of a key — its deletion above all — stands only as
 * the exact row. A persona's card counts the same way; whose it is, the
 * creation decides from the server's row (EncryptionManagerPQ.createPersona).
 */
export async function derivedRowAppliedOnServer(mutation: MutationLike, signer: DerivedSigner = { kind: 'notes' }): Promise<boolean> {
	// A note identity's dialog row is a note's: its dialog is read as a note's,
	// even on a reload's replay before any note is opened (noteDialogs.ts).
	markSignedRows([mutation], signer);
	const relation = mutation.syncMetadata?.relation;
	if (relation === 'user_cards') {
		return rowStandsOnServer(mutation, (remote) => verifyUserCard(remote as UserCardRow).status === 'verified');
	}
	if (relation === 'dialog_keys' && isLiveKeyInsert(mutation)) {
		return rowStandsOnServer(mutation, async (remote, row) => {
			if (remote.peer_hash !== row.peer_hash || wireBool(remote.deleted_flag)) return false;
			const [{ verifyReplicatedRow }, { getVerifiedSignPkey }] = await Promise.all([import('./rowVerification'), import('./cardRegistry')]);
			return (await verifyReplicatedRow('dialog_keys', remote, getVerifiedSignPkey)).status === 'verified';
		});
	}
	return mutationAppliedOnServer(mutation);
}

const isLiveKeyInsert = (mutation: MutationLike): boolean => {
	const row = rowOf(mutation);
	return mutation.type === 'insert' && !!row && !wireBool(row.deleted_flag);
};

async function rowStandsOnServer(
	mutation: MutationLike,
	matches: (remote: Record<string, unknown>, row: Record<string, unknown>) => boolean | Promise<boolean>,
	opts: { attempts?: number; delayMs?: number } = {},
): Promise<boolean> {
	const { attempts = 4, delayMs = 500 } = opts;
	const relation = mutation.syncMetadata?.relation;
	const row = rowOf(mutation);
	if (!relation || !row || !row.sign_b64) return false;

	for (let i = 0; i < attempts; i++) {
		try {
			const remote = await lookup(relation, row);
			if (remote) return await matches(remote, row);
		} catch (e) {
			console.warn('[data] confirm lookup failed:', e);
		}
		if (i < attempts - 1) await sleep(delayMs);
	}
	return false;
}
