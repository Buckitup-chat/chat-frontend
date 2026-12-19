// A note's attachment as its uploader sees it (pq_notes_to_self.proposed.md:
// a note's files are "as in any dialog", written by the notes identity).
//
// The notes identity is the uploader: it signs the chunks and proves the
// manifest's ingest, never the account. The server checks each chunk's
// signature against the card it holds for the uploader, so the notes
// identity's card must stand on the server before the first chunk goes: in an
// empty note it is published here, on demand, as the first message would.
// The account still owns the local side — its outbox carries the manifest and
// its sealed stores keep the upload's record.
import type { NoteDialogContext } from '@buckitup/pq-client/noteDialog';
import { ensureDerivedCard, type DerivedCard } from './derivedCard';
import { checkNoteRow } from './noteWrites';
import { awaitServerAccepted, pendingCardWrites } from '@/lib/data/outbox';
import { derivedSigner, type DerivedSigner } from '@/lib/data/sessionIdentities';
import type { SigningKeySource } from '@/lib/data/keyCustody';

const NOTES_SIGNER: DerivedSigner = { kind: 'notes' };

/**
 * The notes identity's card has not reached the server, and it is held there:
 * the server has no owner yet, or waits for approval. Not a failure of the
 * file: the upload starts again once the card stands.
 */
export class NotesCardHeldError extends Error {
	constructor(readonly reason: string) {
		super(`The notes card has not reached the server: ${reason}`);
		this.name = 'NotesCardHeldError';
	}
}

/** A note refuses a file row (noteWrites.ts): another uploader, or a recovered note. */
export class NoteFileRefusedError extends Error {
	readonly permanent = true;
	constructor(readonly reason: string) {
		super(`A note does not take this file (${reason})`);
		this.name = 'NoteFileRefusedError';
	}
}

export interface NoteUpload {
	uploaderHash: string;
	signPkey: Uint8Array;
	/** A fresh copy of the notes identity's signing key; the caller wipes it. */
	signSkey: () => Promise<Uint8Array>;
	/** What uploadFile needs to send the manifest as the notes identity (fileTransfer.ts). */
	manifest: { signer: DerivedSigner; outboxKey: SigningKeySource; checkManifest: (row: Record<string, unknown>) => void };
}

interface Manager {
	noteDialog(noteId: string): NoteDialogContext;
	derivedCard(signer: DerivedSigner): DerivedCard;
}

const requireRow = (ctx: NoteDialogContext, relation: string, row: Record<string, unknown>) => {
	const check = checkNoteRow(ctx, relation, row);
	if (!check.ok) throw new NoteFileRefusedError(check.reason);
};

/** Waits until the notes identity's card stands on the server: present, or its delivery accepted. */
async function notesCardOnServer(card: DerivedCard, account: string, outboxKey: SigningKeySource, signal?: AbortSignal): Promise<void> {
	const ensured = await ensureDerivedCard(card, outboxKey);
	if (ensured === 'present') return;
	if (ensured !== 'queued') {
		if (ensured.phase === 'accepted') return;
		if (ensured.held) throw new NotesCardHeldError(ensured.held.message);
	}
	const [entry] = await pendingCardWrites(account, card.userHash);
	if (!entry) return; // settled since it was queued: the server has it, or the PUT says otherwise
	if (entry.ownerHeld || entry.approvalHeld) {
		throw new NotesCardHeldError(entry.ownerHeld ? 'it goes out once the server has an owner' : 'it waits for approval');
	}
	const outcome = await awaitServerAccepted(entry.id, account, { signal });
	signal?.throwIfAborted();
	if (outcome.kind !== 'accepted') {
		throw new NotesCardHeldError(outcome.kind === 'rejected' ? `the server refused it (${outcome.error})` : 'it was discarded');
	}
}

/**
 * Prepares an upload into the named note `noteId` of `account`: the notes
 * identity as uploader and signer, its card on the server. A recovered note
 * has no note id and takes no file.
 */
export async function prepareNoteUpload(
	em: Manager,
	account: string,
	noteId: string,
	outboxKey: SigningKeySource,
	signal?: AbortSignal,
): Promise<NoteUpload> {
	const ctx = em.noteDialog(noteId);
	const uploaderHash = ctx.authorHash;
	// The SDK's rule for every chunk this upload signs.
	requireRow(ctx, 'file_chunks', { uploader_hash: uploaderHash });
	await notesCardOnServer(em.derivedCard(NOTES_SIGNER), account, outboxKey, signal);
	signal?.throwIfAborted();
	const signer = derivedSigner(account, NOTES_SIGNER);
	if (signer.userHash !== uploaderHash) throw new Error('The notes identity changed while preparing the file');
	return {
		uploaderHash,
		signPkey: ctx.authorSignPkey(),
		signSkey: () => signer.signingKey(),
		manifest: {
			signer: NOTES_SIGNER,
			outboxKey,
			checkManifest: (row) => requireRow(ctx, 'files', row),
		},
	};
}
