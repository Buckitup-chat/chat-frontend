import { describe, it, expect, beforeEach, vi } from 'vitest';

let rows;
let vaults;
let rawStore;
let upsertCalls;

const makeVault = (id) => {
	const data = new Map();
	return { id, async set(k, v) { data.set(k, v); }, async get(k) { return data.get(k); } };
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
	DurabilityError: class DurabilityError extends Error {},
	sendMutationsAndAwaitShape: async () => ({ outboxId: 'test-outbox-id', phase: 'accepted', result: { ok: true }, acceptance: Promise.resolve({ kind: 'accepted' }) }),
	drainPendingWrites: async () => {},
	stopDrainLoop: () => {},
	// EncryptionManagerPQ releases held writes as a session ends.
	holdWrites: () => {},
}));
vi.mock('@/lib/data/userStorage', () => ({
	getStorageRow: async (_userHash, uuid) =>
		rows.has(uuid) ? { uuid, value_b64: rows.get(uuid).valueB64, deleted_flag: rows.get(uuid).deletedFlag ?? false } : null,
	putStorageRow: async ({ uuid, valueB64, deletedFlag }) => {
		rows.set(uuid, { valueB64, deletedFlag: !!deletedFlag });
		upsertCalls.push({ uuid, valueB64, deletedFlag: !!deletedFlag });
		return { sync: Promise.resolve({ status: 'synced' }) };
	},
	// The real merge onto the stored value, as the materializer lands a patch.
	putStorageJsonPatch: async ({ uuid, jsonPatch, deletedFlag }) => {
		const { _getStorageJsonCodecForTests, mergeJsonPatch, stripPatchDirectives } = await import('@/lib/data/storageIntent');
		const codec = _getStorageJsonCodecForTests();
		const stored = rows.get(uuid)?.valueB64;
		const base = stored ? await codec.decrypt(stored).catch(() => null) : null;
		const { valueB64 } = await codec.encrypt(stripPatchDirectives(mergeJsonPatch(base, jsonPatch)));
		rows.set(uuid, { valueB64, deletedFlag: !!deletedFlag });
		upsertCalls.push({ uuid, valueB64, deletedFlag: !!deletedFlag });
		return { uuid, value_b64: valueB64 };
	},
	saveStorageJsonPatch: async ({ uuid, jsonPatch, deletedFlag }) => {
		if (pendingMissingBase) return 'awaiting-recovery';
		const valueB64 = JSON.stringify(jsonPatch);
		rows.set(uuid, { valueB64, deletedFlag: !!deletedFlag });
		upsertCalls.push({ uuid, valueB64, deletedFlag: !!deletedFlag });
		return 'synced';
	},
}));

const WINNER_UUID = 'uuid-from-the-device-that-won-the-race';
let resolvedUuid = null;
let pendingMissingBase = false;

vi.mock('@buckitup/pq-client/slots', () => ({
	createSlotResolver: () => ({
		getSlotUuid: async (name) => (name === 'contacts' ? resolvedUuid : null),
		requireSlotUuid: async (name) => {
			if (name === 'contacts' && resolvedUuid) return resolvedUuid;
			throw new Error(`user_storage slot "${name}" is missing from the root record`);
		},
		ensureSlotUuid: async (_name, { mint, writeRow }) => {
			if (pendingMissingBase) {
				await writeRow(resolvedUuid);
				return { uuid: resolvedUuid, created: false };
			}
			const mine = mint();
			await writeRow(mine);
			resolvedUuid = WINNER_UUID;
			return { uuid: WINNER_UUID, created: false, orphaned: mine };
		},
		reset: () => {},
	}),
}));

const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
const { _setIntentStorageForTests } = await import('@/lib/data/intents');
const { _setStorageForTests: setOutboxStorage } = await import('@/lib/data/outbox');
const { _setAcceptedSnapshotStorageForTests } = await import('@/lib/data/acceptedSnapshot');

const memoryStore = () => {
	const map = new Map();
	return {
		async get(k) { return map.get(k) ?? null; },
		async set(k, v) { map.set(k, v); },
		async delete(k) { map.delete(k); },
		async keys() { return [...map.keys()]; },
		async clear() { map.clear(); },
	};
};

beforeEach(() => {
	_setIntentStorageForTests(memoryStore());
	setOutboxStorage(memoryStore());
	_setAcceptedSnapshotStorageForTests(memoryStore());
});

const login = async () => {
	const em = new EncryptionManagerPQ();
	await em.createUserVault({ name: 'Tester', lock: 'legacy' });
	return em;
};

describe('slot creation race (§4.7): EncryptionManagerPQ acts on an orphaned slot', () => {
	beforeEach(() => {
		rows = new Map();
		vaults = new Map();
		upsertCalls = [];
		resolvedUuid = null;
		pendingMissingBase = false;
		const store = new Map();
		rawStore = {
			async get(k) { return store.get(k); },
			async set(k, v) { store.set(k, v); },
			async remove(k) { store.delete(k); },
		};
	});

	it('tombstones its own minted row once the map race is lost', async () => {
		const em = await login();
		upsertCalls = [];

		await em.patchContacts({ mine: { user_hash: 'mine' } });

		const mineUuid = upsertCalls[0].uuid;
		expect(mineUuid).not.toBe(WINNER_UUID);

		const tombstone = upsertCalls.find((c) => c.uuid === mineUuid && c.deletedFlag);
		expect(tombstone).toBeTruthy();
		expect(rows.get(mineUuid).deletedFlag).toBe(true);
	});

	it('resolves later reads through the winner, not its own mint', async () => {
		const em = await login();
		upsertCalls = [];
		await em.patchContacts({ mine: { user_hash: 'mine' } });

		expect(await em.loadContacts()).toEqual([{ user_hash: 'mine' }]);
		expect(rows.has(WINNER_UUID)).toBe(true);
	});
	it('an unreadable existing contacts slot queued for recovery is not a known-empty previous list', async () => {
		const em = await login();
		// The root names an existing slot, but this client has no readable row.
		// This matches saveStorageJsonPatch's documented awaiting-recovery outcome.
		resolvedUuid = WINNER_UUID;
		pendingMissingBase = true;
		const result = await em.saveContacts({ someone: { user_hash: 'someone', confirmed: true } });
		expect(result.status).toBe('awaiting-recovery');
		expect(result.prior).toEqual({ state: 'unknown' });
	});
});
