// A checkpoint compared with the dialog as it is now, for showing: the
// dialog's feed (tap on a checkpoint marker) and the Checkpoints screen both
// ask the same three questions of the dialogs store in the same order.

import { hasCheckpointChanges, type FutureAdded } from './checkpointSummary';

/** The dialogs store's checkpoint calls this needs. */
export interface CheckpointComparer {
	verifyDialogCheckpoint(peerHash: string, part: CheckpointPart): Promise<{ status: string; missingEventIds?: string[] }>;
	compareDialogCheckpoint(peerHash: string, part: CheckpointPart, opts: { pointerMessageId: string }): Promise<{ verdict: string }>;
	describeCheckpointDiff(peerHash: string, part: CheckpointPart, opts: { pointerMessageId: string }): Promise<{
		status: string;
		changes?: Array<{ type: string; messageId: string; senderHash?: string | null }>;
		futureAdded?: FutureAdded;
	}>;
}

export interface CheckpointPart {
	createdAt: number;
	[key: string]: unknown;
}

export type CheckpointComparison =
	| {
		kind: 'diff';
		createdAt: number;
		changes: Array<{ type: string; messageId: string; senderHash?: string | null }>;
		futureAdded: FutureAdded;
	}
	| { kind: 'verdict'; createdAt: number; text: string };

/**
 * The commitments are checked and the roots compared first; only a valid
 * checkpoint whose view moved gets the detailed diff — attested history
 * message by message, the unbounded continuation as one marker. Anything
 * else is reported as the verdicts themselves.
 */
export const loadCheckpointComparison = async (
	dialogs: CheckpointComparer,
	peerHash: string,
	part: CheckpointPart,
	messageId: string,
): Promise<CheckpointComparison> => {
	const [verify, compare] = await Promise.all([
		dialogs.verifyDialogCheckpoint(peerHash, part),
		dialogs.compareDialogCheckpoint(peerHash, part, { pointerMessageId: messageId }),
	]);
	if (verify.status === 'valid' && compare.verdict === 'VIEW_CHANGED') {
		const diff = await dialogs.describeCheckpointDiff(peerHash, part, { pointerMessageId: messageId });
		if (diff.status === 'ok' && diff.changes && diff.futureAdded && hasCheckpointChanges(diff.changes, diff.futureAdded)) {
			return { kind: 'diff', createdAt: part.createdAt, changes: diff.changes, futureAdded: diff.futureAdded };
		}
	}
	const text = `Commitments: ${verify.status}` +
		(verify.status === 'incomplete_history' ? ` (${verify.missingEventIds?.length ?? 0} missing)` : '') +
		`\nAgainst current state: ${compare.verdict}`;
	return { kind: 'verdict', createdAt: part.createdAt, text };
};

type CheckpointDiff = Extract<CheckpointComparison, { kind: 'diff' }>;
type Authored<T> = T & { authorName: string };

/**
 * The diff with each row's author named, for showing: "Me" for this
 * account's own messages, the peer's name for the rest — the past changes
 * and the hidden messages after the checkpoint alike.
 */
export const withAuthors = (result: CheckpointDiff, me: string | null | undefined, peerName: string) => {
	const authored = <T extends { senderHash?: string | null }>(x: T): Authored<T> =>
		({ ...x, authorName: x.senderHash === me ? 'Me' : peerName });
	return {
		...result,
		changes: result.changes.map(authored),
		futureAdded: { ...result.futureAdded, hidden: result.futureAdded.hidden.map(authored) },
	};
};
