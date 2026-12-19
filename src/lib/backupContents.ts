import { inspectBackupSigner, type BackupSignerFault } from '@buckitup/pq-client/accountBackup';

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

const signerFaultMessage = (fault: BackupSignerFault): string => {
	switch (fault.kind) {
		case 'missing':
			if (fault.field === 'sign_pkey') return 'The backup has no public signing key.';
			if (fault.field === 'meta_seed') return 'The backup has its recovery seed but no guardian seed.';
			return `The backup has no ${fault.field}.`;
		case 'unreadable': return 'The backup\'s signing keys are not readable.';
		case 'hash': return 'The backup\'s account does not match its public signing key.';
		case 'sign': return 'The backup\'s secret signing key belongs to another account.';
		case 'meta_seed': return 'The backup\'s guardian seed is malformed.';
		case 'account_seed': return 'The backup\'s recovery seed is malformed.';
		case 'account_seed_mismatch': return `The backup's recovery seed does not derive its ${fault.field} key.`;
	}
};

/** Every restore path's check, made before anything is written: the SDK's, recovery seed included. */
export const assertBackupConsistent = ({ identity, keys }: BackupContents): void => {
	const fault = inspectBackupSigner({ identity, keys });
	if (fault) throw new BackupMismatchError(signerFaultMessage(fault));
};
