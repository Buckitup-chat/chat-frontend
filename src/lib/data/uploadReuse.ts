import { accountSealedStore } from './accountSealedStore';

interface SavedUpload {
	fileId: string;
	encSecretB64: string;
}

const store = accountSealedStore('buckitup-upload-reuse');

export const _setUploadReuseStoreForTests = store.setForTests;

export const uploadDigest = async (bytes: Uint8Array): Promise<string> => {
	const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer));
	return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
};

// The record is the account's, sealed with its key; the uploader may be an
// identity of the account's notes, whose files are reused only by it.
const entryOf = (digest: string, owner: string, uploader: string) => (uploader === owner ? digest : `${uploader}/${digest}`);

/** An upload of these bytes by `uploader` (the account `owner` by default) that the device holds whole. */
export const reusableUpload = async (
	owner: string,
	digest: string,
	availability: (fileId: string, uploader: string) => Promise<{ unknown: boolean; deleted: boolean; present: number; total: number }>,
	uploader: string = owner,
): Promise<SavedUpload | null> => {
	const key = store.keyOf(owner, entryOf(digest, owner, uploader));
	const stored = await store.sealed(owner).get(key);
	if (!stored) return null;
	let saved: SavedUpload;
	try {
		saved = JSON.parse(stored) as SavedUpload;
		if (typeof saved.fileId !== 'string' || typeof saved.encSecretB64 !== 'string') throw new Error('invalid upload reference');
	} catch {
		await store.raw.delete(key);
		return null;
	}
	try {
		const available = await availability(saved.fileId, uploader);
		if (!available.unknown && !available.deleted && available.total > 0 && available.present === available.total) return saved;
		if (available.deleted) await store.raw.delete(key);
	} catch {
		await store.raw.delete(key);
	}
	return null;
};

export const rememberUpload = (owner: string, digest: string, upload: SavedUpload, uploader: string = owner): Promise<void> =>
	store.sealed(owner).set(store.keyOf(owner, entryOf(digest, owner, uploader)), JSON.stringify(upload));

export const forgetAccountUploads = (owner: string): Promise<void> => store.forgetAccount(owner);
