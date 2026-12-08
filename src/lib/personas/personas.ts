// Personas of an account (task-subaccounts-client.md § Personas): identities
// derived from its keys and an index, listed in its encrypted `personas`
// slot. This module holds what is decided about them from reads alone — which
// index is free, what a scan of the server's cards finds — with the reads
// passed in, so the decisions are the same whoever reads.
import { readShapeOnce } from '@/lib/data/shapeRead';
import { verifyUserCard } from '@buckitup/pq-client/verifyCard';
import { isPersonaIndex } from '@buckitup/pq-client/personas';
import { wireBool } from '@buckitup/pq-client/schema';
import type { UserCardRow } from '@buckitup/pq-client/types';

export const PERSONAS_SLOT = 'personas';

/** The slot's record: `{ personas: { "<index>": entry } }`, edited key by key (`$keyed`). */
export interface PersonaEntry {
	name: string;
	created_at: number;
	/** Hidden from the switcher; its index stays taken and it can be shown again. */
	hidden?: boolean;
}
export type PersonaEntries = Record<string, PersonaEntry>;

/** A slot patch: each named entry replaces the stored one whole, the others stay. */
export const personasPatch = (entries: PersonaEntries) => ({ $keyed: [PERSONAS_SLOT], personas: entries });

/** The entries of a decrypted slot record, keyed by index; anything malformed is left out. */
export const entriesOf = (record: unknown): Map<number, PersonaEntry> => {
	const map = (record as { personas?: unknown } | null)?.personas;
	const entries = new Map<number, PersonaEntry>();
	if (!map || typeof map !== 'object' || Array.isArray(map)) return entries;
	for (const [key, entry] of Object.entries(map as Record<string, unknown>)) {
		const index = Number(key);
		if (String(index) !== key || !isPersonaIndex(index)) continue;
		const e = entry as Partial<PersonaEntry> | null;
		if (!e || typeof e.name !== 'string' || typeof e.created_at !== 'number') continue;
		entries.set(index, { name: e.name, created_at: e.created_at, ...(e.hidden === true ? { hidden: true } : {}) });
	}
	return entries;
};

/**
 * The server's card of a derived identity, as one read can tell it:
 * `found` (with whether it verifies as its own), `absent` only when the
 * server answered with none, and `unavailable` when it did not answer or
 * refused: then nothing is known.
 */
export type CardRead =
	| { kind: 'found'; row: UserCardRow; verified: boolean }
	| { kind: 'absent' }
	| { kind: 'unavailable'; error: unknown };

const CARD_READ_TIMEOUT_MS = 20_000;

export async function readServerCard(userHash: string): Promise<CardRead> {
	let rows: UserCardRow[];
	try {
		rows = await readShapeOnce<UserCardRow>('user_cards', `user_hash='${userHash}'`, AbortSignal.timeout(CARD_READ_TIMEOUT_MS));
	} catch (error) {
		return { kind: 'unavailable', error };
	}
	const row = rows.find((r) => r.user_hash === userHash);
	if (!row) return { kind: 'absent' };
	return { kind: 'found', row, verified: verifyUserCard(row).status === 'verified' };
}

export class PersonaReadUnavailableError extends Error {
	constructor(what: string, cause?: unknown) {
		super(`Creating a persona needs the server: ${what} cannot be read now. Nothing was created.`, { cause });
		this.name = 'PersonaReadUnavailableError';
	}
}

/**
 * The lowest index free in both the slot and the server's cards: no entry,
 * and the server answered that it holds no card for the index's identity.
 * Any card counts as taken — a deleted or foreign one too. A read the server
 * does not answer stops the search: an index is never taken on a guess.
 */
export async function lowestFreeIndex(
	listed: ReadonlySet<number>,
	userHashOf: (index: number) => string,
	readCard: (userHash: string) => Promise<CardRead>,
	from = 0,
): Promise<number> {
	for (let index = from; ; index++) {
		if (!isPersonaIndex(index)) throw new RangeError('no persona index is left');
		if (listed.has(index)) continue;
		const card = await readCard(userHashOf(index));
		if (card.kind === 'unavailable') throw new PersonaReadUnavailableError(`the card of persona ${index}`, card.error);
		if (card.kind === 'absent') return index;
	}
}

/** Confirmed absences in a row after which a scan stops. */
export const RECOVERY_STOP_AFTER = 5;

export interface RecoveryScan {
	/** The personas whose cards verify, by index, with the name their card carries. */
	found: Map<number, string>;
	/** True when the scan ended on the absences; false when a read did not answer first. */
	complete: boolean;
}

/**
 * The personas of an account found from the server's cards alone, as for an
 * account whose slot is gone: indexes 0, 1, 2… until five in a row are
 * confirmed absent. A card that does not verify is not the account's persona
 * but is not an absence either. A read with no answer ends the scan
 * inconclusive: what lies after it is unknown.
 */
export async function scanPersonaCards(
	userHashOf: (index: number) => string,
	readCard: (userHash: string) => Promise<CardRead>,
): Promise<RecoveryScan> {
	const found = new Map<number, string>();
	let absentInARow = 0;
	for (let index = 0; absentInARow < RECOVERY_STOP_AFTER; index++) {
		if (!isPersonaIndex(index)) break;
		const card = await readCard(userHashOf(index));
		if (card.kind === 'unavailable') return { found, complete: false };
		if (card.kind === 'absent') {
			absentInARow++;
			continue;
		}
		absentInARow = 0;
		if (card.verified && !wireBool(card.row.deleted_flag)) found.set(index, typeof card.row.name === 'string' ? card.row.name : '');
	}
	return { found, complete: true };
}
