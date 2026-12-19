// The identities a session signs as besides its account.
//
// An account may write as identities derived from its own keys: its notes
// identity and the peers of its notes (chat: pq_notes_to_self.proposed.md),
// later the subaccounts of pq_subaccounts.proposed.md. The server checks every
// request's proof of possession against the author of its rows, so each write
// is proven by the identity that signed it, never by the account for another.
//
// Such a write is the account's record: it queues and replays in the account's
// outbox, which stores with it which derived identity signs it (a
// DerivedSigner, never a key). Whichever tab of the account sends it derives
// that identity's key from the account's keys then.
import { VaultLockedError } from './keyCustody';
import { isNoteId } from '@buckitup/pq-client/notes';
import { isPersonaIndex } from '@buckitup/pq-client/personas';

/**
 * Which identity derived from the account signs a write: its notes identity,
 * a note's peer, or one of its personas, whose card the account publishes
 * when it creates it (task-subaccounts-client.md § Personas).
 */
export type DerivedSigner = { kind: 'notes' } | { kind: 'note-peer'; noteId: string } | { kind: 'persona'; index: number; version?: 2 };

export const isDerivedSigner = (v: unknown): v is DerivedSigner => {
	if (!v || typeof v !== 'object') return false;
	const s = v as { kind?: unknown; noteId?: unknown; index?: unknown };
	if (s.kind === 'notes') return Object.keys(s).length === 1;
	// A persona v2 says so; one with no version, a write queued before v2 among them, is v1.
	if (s.kind === 'persona') {
		const { version } = s as { version?: unknown };
		return isPersonaIndex(s.index) && (version === undefined ? Object.keys(s).length === 2 : version === 2 && Object.keys(s).length === 3);
	}
	return s.kind === 'note-peer' && isNoteId(s.noteId) && Object.keys(s).length === 2;
};

/** Whether a signer is one of a note's identities, which the Notes rules apply to. */
export const isNoteSigner = (signer: { kind?: unknown } | null | undefined): boolean =>
	signer?.kind === 'notes' || signer?.kind === 'note-peer';

export interface ResolvedSigner {
	userHash: string;
	/** A fresh copy of the identity's signing key, which the caller wipes after use. */
	signingKey: () => Promise<Uint8Array>;
}

type Resolve = (signer: DerivedSigner) => ResolvedSigner;

let session: { account: string; resolve: Resolve } | null = null;

/** `account`'s session derives its identities with `resolve` until it ends. */
export function holdSessionIdentities(account: string, resolve: Resolve): void {
	session = { account, resolve };
}

export function releaseSessionIdentities(): void {
	session = null;
}

const locked = (account: string) => new VaultLockedError(`the keys of ${account} are not open on this device`);

/** The account whose session is open; VaultLockedError when none is. */
export function sessionAccount(): string {
	if (!session) throw new VaultLockedError('no account is open on this device');
	return session.account;
}

/** The identity `signer` names under `account`; VaultLockedError unless `account`'s session is open. */
export function derivedSigner(account: string, signer: DerivedSigner): ResolvedSigner {
	if (session?.account !== account) throw locked(account);
	return session.resolve(signer);
}
