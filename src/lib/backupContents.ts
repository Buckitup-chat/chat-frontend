import { inspectBackupSigner } from '@buckitup/pq-client/accountBackup';

/** What a backup holds — the object exportBackup builds and every restore
 * path (file, shares, device link, passkey) hands to importBackup. */
export interface BackupContents {
	identity: { user_hash: string; name?: string; [key: string]: unknown };
	keys: Record<string, unknown>;
}

/** The one place that decides whether parsed data is an account backup. */
export const parseBackupContents = (data: unknown): BackupContents => {
	const d = data as Partial<BackupContents> | null;
	if (!d?.identity?.user_hash || !d.keys || typeof d.keys !== 'object') {
		throw new Error('not an account backup');
	}
	return d as BackupContents;
};

export class BackupMismatchError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = 'BackupMismatchError';
	}
}

export const assertBackupConsistent = ({ identity, keys }: BackupContents): void => {
	const fault = inspectBackupSigner({ identity, keys });
	if (!fault) return;
	const message = fault.kind === 'missing'
		? fault.field === 'sign_pkey' ? 'The backup has no public signing key.' : `The backup has no ${fault.field}.`
		: fault.kind === 'unreadable' ? 'The backup\'s signing keys are not readable.'
			: fault.kind === 'hash' ? 'The backup\'s account does not match its public signing key.'
				: 'The backup\'s secret signing key belongs to another account.';
	throw new BackupMismatchError(message);
};
