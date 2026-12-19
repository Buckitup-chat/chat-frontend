// @vitest-environment jsdom
// The switcher's management of the master's added accounts and reach, on the
// fake server with the real stores (task-subaccounts-client.md § UI): a detach
// asked and cancelled, or turned into a backup export, writes nothing; one
// confirmed detaches through the keyring's detach and its tombstone; a persona
// reached through an added account is offered as the master once the set's
// read has verified its keys and lineage.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { defineComponent } from 'vue';
import { mount } from '@vue/test-utils';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import type { BackupContents } from '@/lib/backupContents';

const { server, net, register, startApp, stopAll, newClient } = harness;

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('vue-router', () => ({ useRoute: () => ({ params: {}, query: {} }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const OWNER = 'u_' + 'e'.repeat(128);
const KEYRING_SLOT = 'keyring';

const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance() as unknown as {
	loadSlotJson(name: string, opts?: { strict?: boolean }): Promise<Record<string, unknown> | null>;
};
const stores = async () => ({
	personas: (await import('@/store/personas.store')).usePersonasStore(),
	keyring: (await import('@/store/keyring.store')).useKeyringStore(),
	set: (await import('@/store/identitySet.store')).useIdentitySetStore(),
});
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const backupOf = async (client: Client) => copy(await client.app.store.exportBackup()) as BackupContents;
const keyringRecord = async () => ((await (await em()).loadSlotJson(KEYRING_SLOT, { strict: true })) ?? {}) as {
	entries?: Record<string, unknown>;
	detached?: Record<string, { detached_at: number }>;
};

const swal = { fire: vi.fn(async (_options: Record<string, unknown>) => ({}) as { isConfirmed?: boolean; isDenied?: boolean }) };
const mitt = { emit: vi.fn() };

/** The switcher as a screen holds it, with the real stores behind it. */
const switcher = async () => {
	const { useIdentitySwitcher } = await import('@/composables/useIdentitySwitcher');
	let held: ReturnType<typeof useIdentitySwitcher> | null = null;
	mount(defineComponent({ setup() { held = useIdentitySwitcher(); return () => null; } }), { global: { provide: { $swal: swal, $mitt: mitt } } });
	return held!;
};

beforeEach(() => {
	server.reset();
	net.mode = 'online';
	swal.fire.mockReset();
	mitt.emit.mockReset();
	server.route = (url) => {
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: { user_hash: OWNER } });
		const cards = /\/shapes\?table=user_cards&where=([^&]+)/.exec(url)?.[1];
		if (cards) {
			const hash = /user_hash='([^']+)'/.exec(decodeURIComponent(cards))?.[1];
			const row = hash ? server.table('user_cards').get(hash) : undefined;
			return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
		}
		const storage = /\/shapes\?table=user_storage&where=([^&]+)/.exec(url)?.[1];
		if (storage) {
			const uuid = /uuid='([^']+)'/.exec(decodeURIComponent(storage))?.[1];
			const rows = [...server.table('user_storage').values()].filter((r) => r.uuid === uuid);
			return Response.json([...rows.map((r) => ({ key: `${r.user_hash}|${r.uuid}`, value: r, headers: { operation: 'insert' } })), { headers: { control: 'up-to-date' } }]);
		}
		return undefined;
	};
});
afterEach(() => stopAll());

/** Bob, with a persona (v2, kept in his keyring); Alice, master on her device, who added Bob. */
const world = async () => {
	const B = newClient('Bob');
	await register(B);
	const bobAtWork = await (await stores()).personas.create('Bob at work');
	const backupB = await backupOf(B);
	const A = newClient('Alice');
	await register(A);
	await startApp(A);
	await A.app.store.login(A.hash);
	const { keyring, set } = await stores();
	await keyring.addFromBackup(copy(backupB));
	await keyring.load();
	await set.load();
	return { A, B, bobAtWork: bobAtWork.userHash };
};

describe('detaching an added account from the switcher', () => {
	it('writes nothing to the server when cancelled, or when the backup file is chosen instead', async () => {
		const { B } = await world();
		const s = await switcher();
		expect(s.manageable(B.hash)).toBe('account');
		const before = { posts: server.posts.length, record: JSON.stringify(await keyringRecord()) };

		swal.fire.mockImplementation(async () => ({ isConfirmed: false }));
		await s.detachAccount(B.hash);
		swal.fire.mockImplementation(async () => ({ isConfirmed: false, isDenied: true }));
		await s.detachAccount(B.hash);

		expect(server.posts.length).toBe(before.posts);
		expect(JSON.stringify(await keyringRecord())).toBe(before.record);
		expect((await stores()).keyring.accounts.map((a) => a.userHash)).toEqual([B.hash]);
		expect(mitt.emit.mock.calls).toEqual([['modal::open', { id: 'account_backup_local', exportOf: B.hash, name: 'Bob' }]]);
	});

	it('detaches on the explicit Detach, leaving the tombstone, and lists the account no more', async () => {
		const { B } = await world();
		const s = await switcher();
		swal.fire.mockImplementation(async () => ({ isConfirmed: true }));
		await s.detachAccount(B.hash);
		const record = await keyringRecord();
		expect(record.entries?.[B.hash] ?? null).toBeNull();
		expect(record.detached?.[B.hash]?.detached_at).toEqual(expect.any(Number));
		const { keyring, set } = await stores();
		expect(keyring.accounts).toEqual([]);
		expect(set.nodes.map((n) => n.userHash)).not.toContain(B.hash);
	});
});

describe('a persona reached through an added account', () => {
	it('is offered as the master on this device once the set\'s read verified its keys and lineage', async () => {
		const { A, bobAtWork } = await world();
		const { set } = await stores();
		expect(set.byHash(bobAtWork)).toMatchObject({ kind: 'persona', depth: 2, promotable: true });
		const s = await switcher();
		await A.app.store.activateSetIdentity(bobAtWork);
		expect(A.app.store.currentUserHash).toBe(bobAtWork);
		expect(s.canMakeMaster.value).toBe(true);
	});
});
