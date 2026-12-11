// App-facing keyring errors and server labels; SDK owns the slot format and validation.
import { backupAccountCardOf, backupAccountKeysOf, inspectAccountBackup, type BackupAccountCard, type BackupAccountKeys } from '@buckitup/pq-client/accountBackup';
import { KEYRING_SLOT, keyringPatch, readKeyring as readSdkKeyring, type KeyringEntry, type KeyringView, type KeyringDamage } from '@buckitup/pq-client/keyring';

export { KEYRING_SLOT, keyringPatch };
export type { KeyringEntry, KeyringView };
export type AccountCard = BackupAccountCard;
export type AccountKeys = BackupAccountKeys;
export const cardOf = backupAccountCardOf;
export const keysOf = backupAccountKeysOf;

export type AccountCheck = { ok: true; noGuardianKeys: boolean } | { ok: false; reason: string };

const faultReason = (fault: KeyringDamage): string => {
	switch (fault.kind) {
		case 'stored-under-other-account': return 'It is stored under another account.';
		case 'missing': return fault.field.endsWith('_skey') ? `The backup has no ${fault.field}.` : `Its card has no ${fault.field}.`;
		case 'hash': return 'The backup\'s account does not match its public signing key.';
		case 'keypair':
			return fault.field === 'sign' ? 'The backup\'s secret signing key belongs to another account.'
				: fault.field === 'crypt' ? 'The identity\'s encryption key does not match its card.'
					: 'Its contact key is not the one its card certifies.';
		case 'certificate': return `Its ${fault.field} certificate is not its own signature over its ${fault.field} key.`;
		case 'evm': return 'Its EVM key is not a key.';
		case 'meta_seed': return 'Its guardian seed is malformed.';
	}
};

export function checkAccount({ identity, keys }: { identity: Record<string, unknown>; keys: Record<string, unknown> }): AccountCheck {
	const verdict = inspectAccountBackup({ identity, keys });
	return verdict.ok ? { ok: true, noGuardianKeys: verdict.noGuardianKeys } : { ok: false, reason: faultReason(verdict.fault) };
}

export const readKeyring = (record: unknown): { entries: Map<string, KeyringEntry>; views: KeyringView[] } =>
	readSdkKeyring(record, faultReason);

export class KeyringRefusedError extends Error {
	constructor(readonly code: 'master' | 'duplicate' | 'damaged' | 'unavailable', message: string) {
		super(message);
		this.name = 'KeyringRefusedError';
	}
}

declare const API_URL: string | undefined;

/** The origin of the server this build talks to. */
export const appServer = (): string => {
	const base = typeof API_URL === 'string' && API_URL ? API_URL : '';
	try {
		return new URL(base || '/', typeof location !== 'undefined' ? location.origin : 'http://localhost').origin;
	} catch {
		return typeof location !== 'undefined' ? location.origin : '';
	}
};

/** An origin from what a person typed or a source carried; the app's when it is empty. Throws when it is not an http(s) address. */
export const serverOrigin = (value: string | null | undefined): string => {
	const text = (value ?? '').trim();
	if (!text) return appServer();
	const url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`);
	if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('A server address starts with https://');
	return url.origin;
};

/** "from <its server> · on <this server>" when an account lives elsewhere; nothing when it lives here. */
export const serverLine = (server: string | null | undefined, here = appServer()): string | null => {
	const host = (origin: string) => {
		try {
			return new URL(origin).host;
		} catch {
			return origin;
		}
	};
	return server && server !== here ? `from ${host(server)} · on ${host(here)}` : null;
};
