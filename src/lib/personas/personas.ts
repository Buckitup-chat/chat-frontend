// Application card read for the SDK's reusable persona rules.
import { readShapeOnce } from '@/lib/data/shapeRead';
import { cardVerification } from '@/lib/data/userCardsLink';
import type { UserCardRow } from '@buckitup/pq-client/types';

export {
	PERSONAS_SLOT, personasPatch, personaEntriesOf as entriesOf,
	lowestFreePersonaIndex as lowestFreeIndex, scanPersonaCards, scanPersonaCardsByVersion,
	RECOVERY_STOP_AFTER, PersonaReadUnavailableError,
} from '@buckitup/pq-client/personas';
export type {
	PersonaEntry, PersonaEntries, PersonaCardRead as CardRead,
	PersonaRecoveryScan as RecoveryScan,
} from '@buckitup/pq-client/personas';

const CARD_READ_TIMEOUT_MS = 20_000;

export async function readServerCard(userHash: string): Promise<import('@buckitup/pq-client/personas').PersonaCardRead> {
	let rows: UserCardRow[];
	try {
		rows = await readShapeOnce<UserCardRow>('user_cards', `user_hash='${userHash}'`, AbortSignal.timeout(CARD_READ_TIMEOUT_MS));
	} catch (error) {
		return { kind: 'unavailable', error };
	}
	const row = rows.find((r) => r.user_hash === userHash);
	if (!row) return { kind: 'absent' };
	return { kind: 'found', row, verified: cardVerification(row).status === 'verified' };
}
