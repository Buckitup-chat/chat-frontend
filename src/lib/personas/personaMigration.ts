// The move of an account's v1 personas from its legacy `personas` slot into
// its own keyring, as entries holding their full keys (task-subaccounts-
// client.md § Personas). The manager reads and writes; this module decides.
import { matchPublishedCard } from '@buckitup/pq-client/accountBackup';
import { readPersonaMigration, type KeyringEntry } from '@buckitup/pq-client/keyring';
import type { Persona, PersonaEntry, PersonaV2, PersonaVersion } from '@buckitup/pq-client/personas';
import type { UserCardRow } from '@buckitup/pq-client/types';
import { cardOf, keysOf, readKeyring, serverOrigin } from '@/lib/keyring/keyring';

/** What the keyring record says of persona `index` (user_hash `userHash`) before it is moved. */
export type PersonaPlace =
	/** Recorded as moved: never moved again, whatever its entry is now. */
	| 'recorded'
	/** Its entry is there, with this index: moved, not recorded yet. */
	| 'moved'
	/** Its entry holds it as an added account, or is damaged: kept as it is, and recorded. */
	| 'kept'
	/** No entry: to be moved. A removed entry leaves none, so removing a moved persona records its index (detachKeyringAccount). */
	| 'missing';

/** The persona indexes recorded as moved, the keyring's entries, and every user_hash its record names, a damaged entry's too. */
export function keyringRecordOf(record: unknown) {
	const raw = record && typeof record === 'object' ? (record as { entries?: unknown }).entries : undefined;
	const named = new Set(raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.keys(raw) : []);
	return { migrated: readPersonaMigration(record), entries: readKeyring(record).entries, named };
}

export function placeOf(record: ReturnType<typeof keyringRecordOf>, index: number, userHash: string): PersonaPlace {
	if (record.migrated.has(index)) return 'recorded';
	if (!record.named.has(userHash)) return 'missing';
	const persona = record.entries.get(userHash)?.persona;
	return persona?.index === index && !persona.version ? 'moved' : 'kept';
}

/**
 * Persona `index`'s keyring entry: its keys (a v2 persona's seed among them),
 * the card the server publishes for it, and the slot entry's name, time and
 * hidden state, under its lineage. Null unless that card is verified, live,
 * and carries exactly these keys.
 */
export function personaKeyringEntry(
	persona: Persona | PersonaV2,
	index: number,
	listed: PersonaEntry,
	card: { row: UserCardRow; verified: boolean },
	version: PersonaVersion = 1,
): KeyringEntry | null {
	const match = matchPublishedCard(persona, card);
	if (!match.ok) return null;
	const { identity, keys } = match;
	return {
		label: listed.name || identity.name,
		server: serverOrigin(''),
		card: cardOf(identity),
		keys: keysOf(keys),
		added_at: listed.created_at,
		persona: { index, ...(version === 2 ? { version: 2 as const } : {}), ...(listed.hidden ? { hidden: true as const } : {}) },
	};
}
