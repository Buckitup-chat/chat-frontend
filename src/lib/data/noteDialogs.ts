// The dialogs of notes known on this device (pq_notes_to_self.proposed.md).
// Their shapes are read with no credential of the account, and in `trust`
// with the notes identity's read session (readSession.ts): the account's
// session sent for a note's dialog would tell the server the two belong
// together. A hash is marked when a note's context is made
// (EncryptionManagerPQ.noteDialog), and from every durable record that
// names a derived signer (an outbox entry, a ready-row intent): a reload
// replays and reconciles those before any note is opened. It stays marked: a
// note's dialog never becomes anyone else's.
import { isNoteSigner } from './sessionIdentities';

const noteDialogHashes = new Set<string>();
// The identities of notes known on this device: the notes identity and the
// note peers. Both parties of a note's dialog are derived from the account,
// which never signs a row into a dialog with one of them, as a contact or
// otherwise (contactPeer in dialogs.store.js, the account's sends in
// ingest.ts). Marked with their dialogs; they stay marked.
const noteIdentityHashes = new Set<string>();

const identityListeners = new Set<() => void>();

/** Told each time an identity of a note becomes known here (a list of people hides them). */
export function onNoteIdentitiesChange(listener: () => void): () => void {
	identityListeners.add(listener);
	return () => { identityListeners.delete(listener); };
}

export function markNoteIdentity(userHash: string): void {
	if (noteIdentityHashes.has(userHash)) return;
	noteIdentityHashes.add(userHash);
	for (const listener of identityListeners) listener();
}

// The identities of each note's dialog as marked: its notes identity is the
// one whose read sessions read it (readSession.ts), and no other's.
const noteDialogIdentities = new Map<string, Set<string>>();

export function markNoteDialog(dialogHash: string, identities: readonly string[] = []): void {
	noteDialogHashes.add(dialogHash);
	let known = noteDialogIdentities.get(dialogHash);
	if (!known) noteDialogIdentities.set(dialogHash, known = new Set());
	for (const hash of identities) {
		known.add(hash);
		markNoteIdentity(hash);
	}
}

/** Whether `userHash` was marked an identity of the note's dialog `dialogHash`. */
export function isNoteDialogIdentity(dialogHash: string, userHash: string): boolean {
	return noteDialogIdentities.get(dialogHash)?.has(userHash) ?? false;
}

export function isNoteIdentity(userHash: string): boolean {
	return noteIdentityHashes.has(userHash);
}

// What each identity of a note writes: the notes identity its card, the
// note's dialog key, its messages and the manifests of its attachments; a
// note peer only its card. Chunks go over the chunk endpoint, not ingest.
const NOTE_SIGNER_RELATIONS: Record<string, readonly string[]> = {
	notes: ['user_cards', 'dialog_keys', 'dialog_messages', 'files'],
	'note-peer': ['user_cards'],
};
// A persona's only write from its account's session is its card, at creation
// or rename; once active it writes as itself, through no derived signer.
const PERSONA_SIGNER_RELATIONS: readonly string[] = ['user_cards'];

type NoteMutation = { modified?: SignedRow; changes?: SignedRow; syncMetadata?: { relation?: unknown } } | null;

/**
 * Why these rows may not be sent, or null: an account-signed row in a note's
 * dialog or to an identity of a note, or a row a note's identity does not
 * write (a reaction, a receipt). Checked on every send, a replay's included.
 */
export function noteWriteRefusal(mutations: readonly unknown[], signer: { kind?: unknown } | null | undefined): string | null {
	for (const m of mutations as NoteMutation[]) {
		const row = m?.modified ?? m?.changes;
		const relation = String(m?.syncMetadata?.relation ?? '');
		if (!signer) {
			if (accountRowInNote(row)) return 'the account does not sign rows into a note\'s dialog';
			continue;
		}
		if (signer.kind === 'persona') {
			if (!PERSONA_SIGNER_RELATIONS.includes(relation)) return `a persona writes no ${relation} from its account's session`;
			continue;
		}
		if (!NOTE_SIGNER_RELATIONS[String(signer.kind)]?.includes(relation)) return `a note's ${String(signer.kind)} identity writes no ${relation}`;
	}
	return null;
}

/** Whether an account-signed row would land in a note's dialog, or open a dialog with an identity of a note. */
export function accountRowInNote(row: { dialog_hash?: unknown; peer_hash?: unknown } | null | undefined): boolean {
	return (typeof row?.dialog_hash === 'string' && isNoteDialog(row.dialog_hash))
		|| (typeof row?.peer_hash === 'string' && isNoteIdentity(row.peer_hash));
}

type SignedRow = { dialog_hash?: unknown; user_hash?: unknown; peer_hash?: unknown; sender_hash?: unknown; uploader_hash?: unknown };

/**
 * Marks the dialogs and identities of rows signed by an identity derived from
 * the account (`signer` from their outbox entry or intent). Only a note's rows
 * have one: a card names its identity, a dialog row its note's dialog and the
 * note's identities in it.
 */
export function markSignedRows(mutations: readonly unknown[], signer: unknown): void {
	// A persona is a contact like any account, never a note's identity.
	if (!isNoteSigner(signer as { kind?: unknown } | null)) return;
	for (const m of mutations) {
		const row = (m as { modified?: SignedRow; changes?: SignedRow } | null)?.modified
			?? (m as { changes?: SignedRow } | null)?.changes;
		const identities = [row?.user_hash, row?.peer_hash, row?.sender_hash, row?.uploader_hash].filter((h): h is string => typeof h === 'string');
		if (typeof row?.dialog_hash === 'string') markNoteDialog(row.dialog_hash, identities);
		else for (const hash of identities) markNoteIdentity(hash);
	}
}

export function isNoteDialog(dialogHash: string): boolean {
	return noteDialogHashes.has(dialogHash);
}
