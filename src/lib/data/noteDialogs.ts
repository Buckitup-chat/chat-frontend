// The dialogs of notes known on this device (pq_notes_to_self.proposed.md).
// Their shapes are read with no credential of the account: a read session is
// the account's, and sending it for a note's dialog would tell the server the
// two belong together. A hash is marked when a note's context is made
// (EncryptionManagerPQ.noteDialog), and from every durable record that
// names a derived signer (an outbox entry, a ready-row intent): a reload
// replays and reconciles those before any note is opened. It stays marked: a
// note's dialog never becomes anyone else's.
const noteDialogHashes = new Set<string>();

export function markNoteDialog(dialogHash: string): void {
	noteDialogHashes.add(dialogHash);
}

/**
 * Marks the dialogs of rows signed by an identity derived from the account
 * (`signer` from their outbox entry or intent). Only a note's rows have one,
 * and only a note's dialog rows carry a dialog_hash; a card carries none.
 */
export function markSignedRows(mutations: readonly unknown[], signer: unknown): void {
	if (!signer) return;
	for (const m of mutations) {
		const row = (m as { modified?: { dialog_hash?: unknown }; changes?: { dialog_hash?: unknown } } | null)?.modified
			?? (m as { changes?: { dialog_hash?: unknown } } | null)?.changes;
		if (typeof row?.dialog_hash === 'string') markNoteDialog(row.dialog_hash);
	}
}

export function isNoteDialog(dialogHash: string): boolean {
	return noteDialogHashes.has(dialogHash);
}
