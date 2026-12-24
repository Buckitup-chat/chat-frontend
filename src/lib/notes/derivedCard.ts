// Publishing the card of an identity derived from the account: the notes
// identity, or the peer of a note (pq_notes_to_self.proposed.md).
//
// A derived identity needs its card on the server before anything of it can
// be verified: its dialog rows name it, and the dialog_keys foreign key needs
// it. The card goes out through the account's outbox, proven by the derived
// identity itself (sessionIdentities.ts), and only when no valid card exists
// and none is in the queue yet: every device derives the same identity, and
// the first card stands.
// The sender holds it back from a device without an owner (ingest.ts): the
// delivery then reports it held, 'awaiting_owner', and it goes by itself once
// the device has one.
import { getVerifiedSignPkey } from '@/lib/data/cardRegistry';
import { sendMutationsAndAwaitShape, serverHoldsCard, type DeliveryHandle } from '@/lib/data/ingest';
import type { SigningKeySource } from '@/lib/data/keyCustody';
import { pendingCardWrites } from '@/lib/data/outbox';
import { sessionAccount, type DerivedSigner } from '@/lib/data/sessionIdentities';
import { nextOwnerTimestamp } from '@/lib/data/time';
import type { UserCardRow } from '@buckitup/pq-client/types';

export interface DerivedCard {
	signer: DerivedSigner;
	userHash: string;
	row: (ownerTimestamp: number) => UserCardRow;
}

/**
 * Makes sure a derived identity's card (EncryptionManagerPQ.derivedCard) is published:
 * - 'present': a valid one is known and the server holds it now (a card this
 *   tab or its cache saw before a node reset does not stand in for it);
 * - 'queued': one is already in the account's outbox, waiting to be sent or,
 *   refused, for the user's Retry or Discard (two calls at once may both
 *   queue one; the second meets the first on the server and settles as
 *   applied, derivedRowAppliedOnServer);
 * - otherwise the delivery of a fresh one.
 * Throws when a record of the account's queue does not read: it may hold the card.
 * `accountKey` is the account's signing key source, which the outbox needs to
 * run; the request itself is proven by the derived identity.
 */
export async function ensureDerivedCard(
	card: DerivedCard,
	accountKey: SigningKeySource,
	verifiedCard: (userHash: string) => Promise<string | null> = getVerifiedSignPkey,
): Promise<'present' | 'queued' | DeliveryHandle> {
	// A read that gets no answer counts as no: a queued card that meets the server's settles as applied.
	if (await verifiedCard(card.userHash) && await serverHoldsCard(card.userHash).catch(() => false)) return 'present';
	if ((await pendingCardWrites(sessionAccount(), card.userHash)).length) return 'queued';
	const modified = card.row(nextOwnerTimestamp());
	return sendMutationsAndAwaitShape([{ type: 'insert', syncMetadata: { relation: 'user_cards' }, modified }], accountKey, { signer: card.signer });
}
