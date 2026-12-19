// What a backup file's keyring snapshot did on restore, in words for the
// person (useRestoreAccount). `merge` is EncryptionManagerPQ.keyringSnapshotSettled().
type Merge = {
	state: string;
	restored?: string[];
	kept?: string[];
	skipped?: { userHash: string; reason: string; detail?: string }[];
};
type Snapshot = { entries?: Record<string, { label?: string; card?: { name?: string } } | null> } | null | undefined;

const REASONS: Record<string, string> = {
	invalid: 'it does not check out for this account',
	detached: 'it was detached after the file was saved',
	recorded: 'that persona was already moved to another entry',
};

/** Whether a backup file's `keyring` has the snapshot's shape; its entries are checked when merged. */
export function isKeyringSnapshot(value: unknown): value is { entries: Record<string, unknown>; taken_at: number } {
	if (!value || typeof value !== 'object') return false;
	const { entries, taken_at: takenAt } = value as { entries?: unknown; taken_at?: unknown };
	return !!entries && typeof entries === 'object' && !Array.isArray(entries) && Number.isSafeInteger(takenAt);
}

/** What the restore says of a file whose `keyring` is not readable. */
export const UNREADABLE_SNAPSHOT_TEXT = 'The added accounts in the file could not be read, so none were restored from it. The account itself was restored.';

/** The message for `merge`, or null when the file had no snapshot. */
export function snapshotResultText(merge: Merge, snapshot: Snapshot): string | null {
	const nameOf = (userHash: string) => {
		const entry = snapshot?.entries?.[userHash];
		return entry?.label || entry?.card?.name || `${userHash.slice(0, 10)}…`;
	};
	switch (merge.state) {
		case 'none':
		case 'error':
			return merge.state === 'error' ? 'The added accounts in the file could not be merged. They are kept on this device and tried again at your next sign-in.' : null;
		case 'unavailable':
			return 'The added accounts in the file are not merged yet: your account\'s list on the server could not be read. They are kept on this device and merged at your next sign-in.';
		default: {
			const lines = [`Added accounts restored from the file: ${merge.restored?.length ?? 0}.`];
			if (merge.kept?.length) lines.push(`Already on the server, kept as they are: ${merge.kept.length}.`);
			for (const skip of merge.skipped ?? []) {
				lines.push(`Not restored: ${nameOf(skip.userHash)} — ${REASONS[skip.reason] ?? skip.reason}${skip.detail ? ` (${skip.detail})` : ''}.`);
			}
			if (merge.state === 'pending') lines.push('They are saved on this device and sent to the server when the connection is back.');
			return lines.join('\n');
		}
	}
}
