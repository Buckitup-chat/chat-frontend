import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { toBase64 } from '@buckitup/pq-client/signature';
import { _resetTouchedForTests, markTouched, isTouched } from '@/lib/data/readCache';
import { _setDialogCacheStoreForTests, readDialogRows } from '@/lib/data/dialogCache';
import { memoryDialogCacheStore } from './helpers/mainDialogCache';
import { _setAcceptedSnapshotStorageForTests, recordAccepted, getAccepted } from '@/lib/data/acceptedSnapshot';
import { _setIntentStorageForTests } from '@/lib/data/intents';

let vaults;
let rawStore;
let dialogCache;

const makeVault = (id) => {
	const data = new Map();
	return {
		id,
		async set(k, v) { data.set(k, v); },
		async get(k) { return data.get(k); },
		async clear() { data.clear(); await rawStore.remove(`local-vault-${id}`); },
	};
};

const makeStorage = () => {
	const map = new Map();
	return {
		async get(k) { return map.get(k) ?? null; },
		async set(k, v) { map.set(k, v); },
		async delete(k) { map.delete(k); },
		async keys() { return [...map.keys()]; },
		async clear() { map.clear(); },
	};
};

vi.mock('@lo-fi/local-vault', () => ({
	connect: async ({ vaultID, addNewVault }) => {
		if (addNewVault) {
			const id = `vault-${vaults.size + 1}`;
			vaults.set(id, makeVault(id));
			await rawStore.set(`local-vault-${id}`, { accountID: `account-${id}`, data: 'sealed' });
			return vaults.get(id);
		}
		return vaults.get(vaultID);
	},
	rawStorage: () => rawStore,
}));
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('@/lib/data/collections', () => ({
	resetUserStorageCollection: () => {},
	getUserCardsCollection: () => ({ async preload() {}, get: () => undefined, get toArray() { return []; } }),
}));
vi.mock('@/lib/data/ingest', () => ({
	sendMutationsAndAwaitShape: async () => ({ txids: [] }),
	drainPendingWrites: () => {},
	stopDrainLoop: () => {},
	// EncryptionManagerPQ releases held writes as a session ends.
	holdWrites: () => {},
}));
vi.mock('@/lib/data/userStorage', () => ({
	getStorageRow: async () => null,
	putStorageRow: async () => ({ sync: Promise.resolve({ status: 'synced' }) }),
	putStorageJsonPatch: async () => ({ sync: Promise.resolve({ status: 'synced' }) }),
}));

const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');

const freshManager = () => {
	EncryptionManagerPQ.instance = null;
	return EncryptionManagerPQ.getInstance();
};

const ACCOUNT = 'u_' + 'a'.repeat(128);
const DIALOG = 'di_' + '1'.repeat(128);
// The vault must hold the key the card carries: sign-in checks that binding.
const SIGN = ml_dsa87.keygen(new Uint8Array(32).fill(1));
const signedInManager = async () => {
	const vault = makeVault('vault-a');
	await vault.set('sign_skey', SIGN.secretKey);
	await vault.set('crypt_skey', new Uint8Array(32).fill(2));
	vaults.set('vault-a', vault);
	await rawStore.set('local-vault-vault-a', { accountID: 'account-vault-a', data: 'sealed' });
	await rawStore.set('pq-vaults-registry', [{ user_hash: ACCOUNT, vaultId: 'vault-a', name: 'A', sign_pkey: toBase64(SIGN.publicKey) }]);
	await recordAccepted('user_cards', ACCOUNT, {
		user_hash: ACCOUNT, sign_pkey: 'c2lnbg==', contact_pkey: 'Y29udGFjdA==', contact_cert: 'Y2VydA==',
		crypt_pkey: 'Y3J5cHQ=', crypt_cert: 'Y2VydA==', name: 'A', deleted_flag: false, owner_timestamp: 1, sign_b64: 'c2ln',
	}, ACCOUNT);
	const em = freshManager();
	await em.login(ACCOUNT);
	return em;
};

beforeEach(() => {
	vaults = new Map();
	const store = new Map();
	rawStore = {
		async get(k) { return store.get(k); },
		async set(k, v) { store.set(k, v); },
		async remove(k) { store.delete(k); },
	};
	dialogCache = memoryDialogCacheStore();
	_setDialogCacheStoreForTests(dialogCache);
	_resetTouchedForTests();
	_setAcceptedSnapshotStorageForTests(makeStorage());
	_setIntentStorageForTests(makeStorage());
});

describe('EncryptionManagerPQ.logout(): per-account disk caches (§8.4)', () => {
	it('logging out the active account wipes its account-scoped read-cache but leaves the durable accepted-snapshot base intact', async () => {
		await recordAccepted('dialog_messages', 'dmsg_1', { message_id: 'dmsg_1', owner_timestamp: 1 });

		const em = await signedInManager();
		await dialogCache.seed('dialog_messages', { message_id: 'dmsg_1', dialog_hash: DIALOG });
		await em.logout();

		expect(await getAccepted('dialog_messages', 'dmsg_1')).not.toBeNull();
		expect(await readDialogRows('dialog_messages', DIALOG)).toEqual([]);
	});

	it('keeps the public user_cards directory: same rows for every account, and the offline users list after a reload', async () => {
		markTouched('user_cards', 'u_' + '2'.repeat(128));
		markTouched('dialog_messages', 'dmsg_2');

		const em = await signedInManager();
		await em.logout();

		expect(isTouched('user_cards', 'u_' + '2'.repeat(128))).toBe(true);
		expect(isTouched('dialog_messages', 'dmsg_2')).toBe(false);
	});

	it('a logout with no active account (cold reload → sign-in) erases nothing', async () => {
		await dialogCache.seed('dialog_messages', { message_id: 'dmsg_1', dialog_hash: DIALOG });

		const em = freshManager();
		expect(em.isAuth).toBeFalsy();
		await em.logout();

		expect(await readDialogRows('dialog_messages', DIALOG)).toHaveLength(1);
	});
});

describe('EncryptionManagerPQ.deleteUserVault(): the account\'s photo records', () => {
	it('removes the contacts\' thumbnails and the grant record it kept, and no other account\'s', async () => {
		const { useMemoryAvatarStore } = await import('./helpers/avatarLocalStore');
		const { putThumb, getThumb, markGranted, loadGranted } = await import('@/lib/avatars/localStore');
		useMemoryAvatarStore();
		const OTHER = 'u_' + 'e'.repeat(128);
		const PEER = 'u_' + 'c'.repeat(128);
		await putThumb(ACCOUNT, PEER, { avatarId: '1'.repeat(32), thumb: 'a' });
		await markGranted(ACCOUNT, PEER, '0b7e3a52-9c1d-4f6e-8a2b-3c4d5e6f7a8b');
		await putThumb(OTHER, PEER, { avatarId: '1'.repeat(32), thumb: 'b' });

		const em = await signedInManager();
		await em.deleteUserVault(ACCOUNT);

		expect(await getThumb(ACCOUNT, PEER)).toBeNull();
		expect(await loadGranted(ACCOUNT)).toEqual({});
		expect((await getThumb(OTHER, PEER))?.thumb).toBe('b');
	});
});

describe('EncryptionManagerPQ.deleteUserVault(): the files the account kept on this device', () => {
	it('drops its sealed index and its pins, and no other account\'s', async () => {
		const { IDBFactory, IDBKeyRange } = await import('fake-indexeddb');
		const saved = { indexedDB: globalThis.indexedDB, IDBKeyRange: globalThis.IDBKeyRange };
		globalThis.indexedDB = new IDBFactory();
		globalThis.IDBKeyRange = IDBKeyRange;
		const { pinChunk, pinnedBytesOf, __resetChunkCacheForTests } = await import('@/lib/data/chunkCache');
		const { _setKeptFilesStoreForTests } = await import('@/lib/data/keptFiles');
		__resetChunkCacheForTests();
		try {
			const OTHER = 'u_' + 'e'.repeat(128);
			const index = makeStorage();
			_setKeptFilesStoreForTests(index);
			await index.set(`${ACCOUNT}|kept`, 'sealed');
			await index.set(`${OTHER}|kept`, 'sealed');
			const H = 'fd_' + '01'.repeat(64);
			await pinChunk('f_' + '1'.repeat(32), 0, H, ACCOUNT, new Uint8Array(10));
			await pinChunk('f_' + '1'.repeat(32), 0, H, OTHER, new Uint8Array(10));

			const em = await signedInManager();
			await em.deleteUserVault(ACCOUNT);

			expect(await index.keys()).toEqual([`${OTHER}|kept`]);
			expect(await pinnedBytesOf(ACCOUNT)).toBe(0);
			expect(await pinnedBytesOf(OTHER)).toBe(10);
		} finally {
			globalThis.indexedDB = saved.indexedDB;
			globalThis.IDBKeyRange = saved.IDBKeyRange;
			__resetChunkCacheForTests();
		}
	});
});
