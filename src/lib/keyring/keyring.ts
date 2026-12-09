// The keyring (task-subaccounts-client.md § Added accounts: the keyring): a
// slot of the master's encrypted User Storage holding the full keys of the
// accounts added to it, one entry per account, keyed by user_hash. What makes
// an entry usable is decided here, once, for every source (a backup file,
// another account on this device) and again whenever it is read or opened.
import * as secp from '@noble/secp256k1';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { toBytes } from '@buckitup/pq-client/signature';
import { assertBackupConsistent } from '@/lib/backupContents';
import { decodeHexOrBase64 } from '@/libs/enigma';

export const KEYRING_SLOT = 'keyring';

/** The account's public card as the keyring keeps it: what activation publishes and shows. */
export interface AccountCard {
	user_hash: string;
	name: string;
	sign_pkey: string;
	crypt_pkey: string;
	crypt_cert: string;
	contact_pkey: string;
	contact_cert: string;
}

/** Exactly the keys of exportBackup; `meta_seed` only when the account has one. */
export interface AccountKeys {
	sign_skey: string;
	crypt_skey: string;
	evm_skey: string;
	contact_skey: string;
	meta_seed?: string;
}

export interface KeyringEntry {
	label: string;
	/** The account's own server; the app's when the source does not say. */
	server: string;
	card: AccountCard;
	keys: AccountKeys;
	added_at: number;
}

const CARD_KEY_FIELDS = ['sign_pkey', 'crypt_pkey', 'crypt_cert', 'contact_pkey', 'contact_cert'] as const;
const META_SEED = /^[0-9a-f]{64}$/i;

/** The card fields of an identity as a backup carries it, and nothing of this device's (vault, avatar, profile). */
export const cardOf = (identity: Record<string, unknown>): AccountCard => ({
	user_hash: String(identity.user_hash ?? ''),
	name: typeof identity.name === 'string' ? identity.name : '',
	...Object.fromEntries(CARD_KEY_FIELDS.map((field) => [field, String(identity[field] ?? '')])) as Omit<AccountCard, 'user_hash' | 'name'>,
});

export const keysOf = (keys: Record<string, unknown>): AccountKeys => ({
	sign_skey: String(keys.sign_skey ?? ''),
	crypt_skey: String(keys.crypt_skey ?? ''),
	evm_skey: String(keys.evm_skey ?? ''),
	contact_skey: String(keys.contact_skey ?? ''),
	...(typeof keys.meta_seed === 'string' && keys.meta_seed ? { meta_seed: keys.meta_seed } : {}),
});

/**
 * Whether an account's card and keys are one account's, whole: the card's
 * user_hash is its signing key's digest and the secret signing key signs for
 * it, its crypt and contact certificates are that key's signatures over its
 * KEM and contact keys, the secret KEM key opens what is sealed to its crypt_pkey, the contact
 * key is the one its card certifies, and the EVM key is a key. A missing
 * guardian seed (meta_seed) is allowed: such an account keeps no guardian keys
 * here, and none is ever made for it (`noGuardianKeys`).
 */
export type AccountCheck = { ok: true; noGuardianKeys: boolean } | { ok: false; reason: string };

export function checkAccount({ identity, keys }: { identity: Record<string, unknown>; keys: Record<string, unknown> }): AccountCheck {
	for (const field of CARD_KEY_FIELDS) {
		if (typeof identity[field] !== 'string' || !identity[field]) return { ok: false, reason: `Its card has no ${field}.` };
	}
	try {
		assertBackupConsistent({ identity: identity as { user_hash: string }, keys });
	} catch (e) {
		return { ok: false, reason: (e as Error).message };
	}
	// The card's certificates bind its KEM and contact keys to it: each is the
	// account's signature over that public key (SDK cardKeyFields; verifyUserCard
	// checks a published card the same way).
	for (const [keyField, certField, what] of CERTIFIED_KEYS) {
		if (!certifies(String(identity[certField]), String(identity[keyField]), String(identity.sign_pkey))) {
			return { ok: false, reason: `Its ${what} certificate is not its own signature over its ${what} key.` };
		}
	}
	if (!opensForCard(String(keys.crypt_skey), String(identity.crypt_pkey))) {
		return { ok: false, reason: 'The identity\'s encryption key does not match its card.' };
	}
	if (!contactKeyMatches(String(keys.contact_skey), String(identity.contact_pkey))) {
		return { ok: false, reason: 'Its contact key is not the one its card certifies.' };
	}
	if (!isPrivateKey(String(keys.evm_skey))) return { ok: false, reason: 'Its EVM key is not a key.' };
	const metaSeed = keys.meta_seed;
	if (metaSeed !== undefined && metaSeed !== null && metaSeed !== '' && !(typeof metaSeed === 'string' && META_SEED.test(metaSeed))) {
		return { ok: false, reason: 'Its guardian seed is malformed.' };
	}
	return { ok: true, noGuardianKeys: !(typeof metaSeed === 'string' && metaSeed) };
}

const base64Bytes = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

const CERTIFIED_KEYS = [
	['crypt_pkey', 'crypt_cert', 'crypt'],
	['contact_pkey', 'contact_cert', 'contact'],
] as const;

function certifies(cert: string, publicKey: string, signPkey: string): boolean {
	try {
		return ml_dsa87.verify(toBytes(cert), toBytes(publicKey), toBytes(signPkey));
	} catch {
		return false;
	}
}

function opensForCard(cryptSkeyB64: string, cryptPkey: string): boolean {
	let cryptSkey: Uint8Array | null = null;
	try {
		cryptSkey = base64Bytes(cryptSkeyB64);
		const publicKey = decodeHexOrBase64(cryptPkey);
		if (!publicKey) return false;
		const { cipherText, sharedSecret } = ml_kem1024.encapsulate(publicKey);
		const opened = ml_kem1024.decapsulate(cipherText, cryptSkey);
		return opened.length === sharedSecret.length && opened.every((byte, i) => byte === sharedSecret[i]);
	} catch {
		return false;
	} finally {
		cryptSkey?.fill(0);
	}
}

function contactKeyMatches(contactSkey: string, contactPkey: string): boolean {
	try {
		const derived = secp.getPublicKey(contactSkey, true);
		const certified = decodeHexOrBase64(contactPkey);
		if (!certified) return false;
		return derived.length === certified.length && derived.every((byte, i) => byte === certified[i]);
	} catch {
		return false;
	}
}

function isPrivateKey(hex: string): boolean {
	try {
		return secp.utils.isValidPrivateKey(hex);
	} catch {
		return false;
	}
}

/** A slot patch: each named entry replaces the stored one whole, the others stay. */
export const keyringPatch = (entries: Record<string, KeyringEntry>) => ({ $keyed: ['entries'], entries });

/** An entry as the switcher may hold it: no key. `damaged` says why it cannot be opened. */
export interface KeyringView {
	userHash: string;
	label: string;
	name: string;
	server: string;
	added_at: number;
	noGuardianKeys?: boolean;
	damaged?: string;
}

/**
 * Every entry of a decrypted keyring record, checked: usable entries with
 * their keys, and damaged ones with the reason, which are listed and never
 * opened. An entry stored under another account's hash is damaged too.
 */
export function readKeyring(record: unknown): { entries: Map<string, KeyringEntry>; views: KeyringView[] } {
	const map = (record as { entries?: unknown } | null)?.entries;
	const entries = new Map<string, KeyringEntry>();
	const views: KeyringView[] = [];
	if (!map || typeof map !== 'object' || Array.isArray(map)) return { entries, views };
	for (const [userHash, raw] of Object.entries(map as Record<string, unknown>)) {
		// A detached entry, as a copy not yet written back holds it: gone, not damaged.
		if (raw === null) continue;
		const e = (raw && typeof raw === 'object' ? raw : {}) as Partial<KeyringEntry>;
		const card = cardOf((e.card ?? {}) as Record<string, unknown>);
		const view: KeyringView = {
			userHash,
			label: typeof e.label === 'string' ? e.label : '',
			name: card.name,
			server: typeof e.server === 'string' ? e.server : '',
			added_at: typeof e.added_at === 'number' ? e.added_at : 0,
		};
		const check: AccountCheck = card.user_hash !== userHash
			? { ok: false, reason: 'It is stored under another account.' }
			: checkAccount({ identity: card as unknown as Record<string, unknown>, keys: (e.keys ?? {}) as Record<string, unknown> });
		if (!check.ok) {
			views.push({ ...view, damaged: check.reason });
			continue;
		}
		entries.set(userHash, { label: view.label, server: view.server, card, keys: keysOf((e.keys ?? {}) as unknown as Record<string, unknown>), added_at: view.added_at });
		views.push(check.noGuardianKeys ? { ...view, noGuardianKeys: true } : view);
	}
	return { entries, views };
}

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
