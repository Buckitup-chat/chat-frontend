import { mergeLiveWithCached } from './readCache';
import { readCachedCards } from './userCardsCache';
import { createShapeLink, whenLive } from './shapeLink';
import { verifyUserCard, type CardVerdict } from '@buckitup/pq-client/verifyCard';
import { SIGNABLE } from '@buckitup/pq-client/schema.generated';
import type { UserCardRow } from '@buckitup/pq-client/types';

export const userCardsShapeLink = createShapeLink();
const link = userCardsShapeLink;

export const userCardsFetch = link.fetchClient;
export const reportUserCardsStreamError = link.report;
export const onUserCardsStreamError = link.onStreamError;
export const whenUserCardsLive = whenLive;

/** The live rows with the cached ones the live set has not replaced; unverified (cardVerdict). */
export async function userCardsWithCache(liveRows: UserCardRow[]): Promise<UserCardRow[]> {
	const cached = await readCachedCards();
	const merged = mergeLiveWithCached('user_cards', liveRows as unknown as Record<string, unknown>[], cached as unknown as Record<string, unknown>[], (r) => String(r.user_hash));
	return merged as unknown as UserCardRow[];
}

// A card's verdict, kept for as long as the row carries the same values.
// ML-DSA checks cost milliseconds each, and the directory holds hundreds of
// cards: verifying them all at once froze the page for seconds, and a reload
// repeated it twice (the cached rows, then the same rows live, as new
// objects). So a card is checked when it is used — looked up, or shown — and
// once per content. The values are a snapshot (a row changed in place is a
// new content); two contents per card cover a cached row beside its live one.
type Entry = { values: unknown[]; verdict: CardVerdict };
const verdicts = new Map<string, Entry[]>();
const CONTENTS_PER_CARD = 2;

// The signed values and the signature; fields a view adds to its copy (an
// alias, a highlighted name) do not matter.
const CARD_FIELDS = [...Object.keys(SIGNABLE.user_cards), 'sign_b64'] as (keyof UserCardRow)[];
const valuesOf = (row: UserCardRow): unknown[] => CARD_FIELDS.map((k) => row[k]);

// `adopt`: the row is a synced one, not a view's copy — keep its values in
// place of equal ones, so the older strings are freed and later comparisons
// are by reference.
const knownVerdict = (row: UserCardRow, adopt = false): CardVerdict | undefined => {
	const entry = verdicts.get(row.user_hash)?.find((e) => CARD_FIELDS.every((k, i) => e.values[i] === row[k]));
	if (entry && adopt) entry.values = valuesOf(row);
	return entry?.verdict;
};

/** verifyUserCard, once per content of a card. Pass synced rows, not a view's copies. */
export function cardVerification(row: UserCardRow): CardVerdict {
	const known = knownVerdict(row, true);
	if (known) return known;
	let verdict: CardVerdict;
	try {
		verdict = verifyUserCard(row);
	} catch {
		verdict = { status: 'invalid', reason: 'missing_fields' };
	}
	const entries = verdicts.get(row.user_hash) ?? [];
	verdicts.set(row.user_hash, [{ values: valuesOf(row), verdict }, ...entries].slice(0, CONTENTS_PER_CARD));
	return verdict;
}

/** true / false once this content is checked; undefined before. Costs no crypto. */
export function cardVerdict(row: UserCardRow | null | undefined): boolean | undefined {
	if (!row || typeof row !== 'object') return false;
	const known = knownVerdict(row);
	return known && known.status === 'verified';
}

/** Verifies the card now, unless this content already was. Pass synced rows. */
export function checkCard(row: UserCardRow | null | undefined): boolean {
	if (!row || typeof row !== 'object') return false;
	return cardVerification(row).status === 'verified';
}

/** Test seam. */
export function resetCardVerdicts(): void {
	verdicts.clear();
}
