// @vitest-environment jsdom
// The master's keyring kept in its own device vault (task-subaccounts-client.md
// § Added accounts): a copy encrypted with the vault, reconciled with the
// keyring the server holds at every master sign-in, opened when the server
// cannot be read or its row does not verify, and written back only where the
// server is proven to hold nothing of an entry and no tombstone of its detach.
// Alice's laptop and phone share the account; Bob is the added account.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
// While set, a write to the server fails in transit, as with a dropped connection.
let writesDown = false;

type Entry = { label: string; card: { user_hash: string }; keys: Record<string, string>; persona?: { index: number; version?: 2 } };
type Record_ = { entries?: Record<string, Entry | null>; detached?: Record<string, { detached_at: number } | null>; persona_migration?: Record<string, string> };
type Copy = { owner: string; record: Record_ };
type Manager = {
	masterUserHash: string | null;
	loadSlotJson(name: string, opts?: { strict?: boolean }): Promise<Record_ | null>;
	saveSlotJson(name: string, patch: unknown): Promise<{ status: string }>;
	keyringCopySettled(): Promise<{ state: string; restored?: number }>;
	listKeyring(): Promise<{ state: string; accounts: { userHash: string }[] }>;
	detachKeyringAccount(userHash: string): Promise<unknown>;
	createPersona(name: string): Promise<{ userHash: string }>;
};
const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance() as unknown as Manager;
const keyringStore = async () => (await import('@/store/keyring.store')).useKeyringStore();
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const backupOf = async (client: Client) => copy(await client.app.store.exportBackup()) as BackupContents;

/** What `client`'s vault for `userHash` holds as its keyring copy, read as the vault stores it. */
const vaultCopy = async (client: Client, userHash = client.hash): Promise<Copy | null> => {
	const card = ((client.vault.raw.get('pq-vaults-registry') ?? []) as Array<{ user_hash: string; vaultId: string }>).find((c) => c.user_hash === userHash);
	const vault = card ? client.vault.vaults.get(card.vaultId) : undefined;
	const text = vault ? await vault.get('keyring_copy') : undefined;
	return typeof text === 'string' ? JSON.parse(text) as Copy : null;
};
const vaultOf = (client: Client, userHash = client.hash) => {
	const card = ((client.vault.raw.get('pq-vaults-registry') ?? []) as Array<{ user_hash: string; vaultId: string }>).find((c) => c.user_hash === userHash)!;
	return client.vault.vaults.get(card.vaultId)!;
};
const keyringRecord = async () => ((await (await em()).loadSlotJson(KEYRING_SLOT, { strict: true })) ?? {}) as Record_;
const liveEntries = (record: Record_) => Object.entries(record.entries ?? {}).filter(([, e]) => e).map(([h]) => h).sort();
const storageRows = (userHash: string) => [...server.table('user_storage')].filter(([, r]) => r.user_hash === userHash);

beforeEach(() => {
	server.reset();
	net.mode = 'online';
	writesDown = false;
	server.route = async (url) => {
		if (writesDown && url.endsWith('/ingest_each')) throw new TypeError('Failed to fetch');
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: { user_hash: OWNER } });
		const storage = /\/shapes\?table=user_storage&where=([^&]+)/.exec(url)?.[1];
		if (storage) {
			const uuid = /uuid='([^']+)'/.exec(decodeURIComponent(storage))?.[1];
			const rows = [...server.table('user_storage').values()].filter((r) => r.uuid === uuid);
			return Response.json([...rows.map((r) => ({ key: `${r.user_hash}|${r.uuid}`, value: r, headers: { operation: 'insert' } })), { headers: { control: 'up-to-date' } }]);
		}
		const where = /\/shapes\?table=user_cards&where=([^&]+)/.exec(url)?.[1];
		if (!where) return undefined;
		const hash = /user_hash='([^']+)'/.exec(decodeURIComponent(where))?.[1];
		const row = hash ? server.table('user_cards').get(hash) : undefined;
		return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
	};
});
afterEach(() => stopAll());

/** The sign-in of `client`'s master after a reload, and what it reconciled. */
const signIn = async (client: Client) => {
	await startApp(client);
	await client.app.store.login(client.hash);
	return (await em()).keyringCopySettled();
};

/** `client`'s storage rows as JSON, by key. */
const rowsOf = (userHash: string) => new Map(storageRows(userHash).map(([k, r]) => [k, JSON.stringify(r)]));
/** Keys of rows that `action` made: the keyring's, when it is the first write to the slot. */
const rowsMadeBy = async (userHash: string, action: () => Promise<unknown>) => {
	const before = rowsOf(userHash);
	await action();
	return [...rowsOf(userHash).keys()].filter((k) => !before.has(k));
};

/**
 * Bob on his own device; Alice registered on her laptop and restored on her
 * phone; Bob added to Alice's keyring from the phone. The laptop, which wrote
 * no keyring row of its own, then signs in: its vault takes the copy.
 */
const world = async () => {
	const B = newClient('Bob');
	await register(B);
	const backupB = await backupOf(B);
	const A = newClient('Alice');
	await register(A);
	const backupA = await backupOf(A);
	const phone = newClient('Alice phone');
	await startApp(phone);
	await phone.app.store.importBackup(copy(backupA), { lock: 'legacy' } as never);
	phone.hash = A.hash;
	const made = await rowsMadeBy(A.hash, async () => (await keyringStore()).addFromBackup(copy(backupB)));
	expect(made).toHaveLength(1);
	const keyringRow = made[0];
	expect(await signIn(A)).toMatchObject({ state: 'complete' });
	return { A, B, backupA, backupB, phone, keyringRow };
};

describe('the master\'s keyring copy in its vault', () => {
	it('is written at sign-in from the server\'s keyring, for its owner, with every entry and its keys', async () => {
		const { A, B } = await world();
		const kept = await vaultCopy(A);
		expect(kept?.owner).toBe(A.hash);
		expect(liveEntries(kept!.record)).toEqual([B.hash]);
		expect(kept!.record.entries![B.hash]).toMatchObject({ card: { user_hash: B.hash } });
		expect(Object.keys(kept!.record.entries![B.hash]!.keys)).toEqual(expect.arrayContaining(['sign_skey', 'crypt_skey', 'evm_skey', 'contact_skey']));
	});

	it('lists Bob offline after a reload from the copy alone (opening him offline: keyringOfflineCard.test.ts)', async () => {
		const { A, B } = await world();
		net.mode = 'offline';
		expect(await signIn(A)).toMatchObject({ state: 'unavailable' });
		expect((await (await em()).listKeyring()).accounts.map((a) => a.userHash)).toEqual([B.hash]);
		expect((await vaultCopy(A))?.record.entries?.[B.hash]).toBeTruthy();
	});

	it('opens Bob from the copy while the server\'s keyring row does not verify, and writes nothing over it', async () => {
		const { A, B, keyringRow } = await world();
		const row = server.table('user_storage').get(keyringRow)!;
		const sign = row.sign_b64 as string;
		const bad = { ...row, sign_b64: (sign[0] === 'A' ? 'B' : 'A') + sign.slice(1) };
		server.table('user_storage').set(keyringRow, bad);
		expect(await signIn(A)).toMatchObject({ state: 'unavailable' });
		await A.app.store.activateKeyringAccount(B.hash);
		expect(A.app.store.currentUserHash).toBe(B.hash);
		expect(server.table('user_storage').get(keyringRow)).toBe(bad);
		expect((await vaultCopy(A))?.record.entries?.[B.hash]).toBeTruthy();
	});
});

describe('a keyring the server lost', () => {
	it('is written back from the copy, entries, persona lineage and migration markers as they were', async () => {
		const { A, B, backupA, keyringRow } = await world();
		const manager = await em();
		const persona = await manager.createPersona('Work');
		const before = await keyringRecord();
		expect(liveEntries(before)).toEqual([B.hash, persona.userHash].sort());
		await manager.saveSlotJson(KEYRING_SLOT, { $keyed: ['persona_migration'], persona_migration: { 7: 'u_' + '7'.repeat(128) } });
		const withMarker = await keyringRecord();
		expect(await signIn(A)).toMatchObject({ state: 'complete', restored: 0 });

		// the server loses the keyring row
		server.table('user_storage').delete(keyringRow);
		expect(await signIn(A)).toMatchObject({ state: 'complete', restored: 2 });

		// a clean device of Alice's reads it back from the server
		const fresh = newClient('Alice again');
		await startApp(fresh);
		await fresh.app.store.importBackup(copy(backupA), { lock: 'legacy' } as never);
		const record = await keyringRecord();
		expect(liveEntries(record)).toEqual(liveEntries(withMarker));
		expect(record.entries![persona.userHash]).toMatchObject({ persona: withMarker.entries![persona.userHash]!.persona });
		expect(record.persona_migration).toEqual(withMarker.persona_migration);
		await fresh.app.store.activateKeyringAccount(B.hash);
		expect(fresh.app.store.currentUserHash).toBe(B.hash);
	});
});

describe('a keyring the server lost with no live entry left in the copy', () => {
	it('keeps the detach of the only added account, as it was recorded, and neither a stale copy nor a stale snapshot brings it back', async () => {
		const { A, B, keyringRow } = await world();
		const stale = await vaultCopy(A);
		expect(liveEntries(stale!.record)).toEqual([B.hash]);
		await (await em()).detachKeyringAccount(B.hash);
		const detachedAt = (await keyringRecord()).detached?.[B.hash]?.detached_at;
		expect(detachedAt).toEqual(expect.any(Number));
		const kept = await vaultCopy(A);
		expect(kept?.record.detached?.[B.hash]).toEqual({ detached_at: detachedAt });
		expect(liveEntries(kept!.record)).toEqual([]);

		// the server loses the keyring row; the next sign-in finds nothing live to write back
		server.table('user_storage').delete(keyringRow);
		expect(await signIn(A)).toMatchObject({ state: 'complete', restored: 0 });
		expect((await vaultCopy(A))?.record.detached?.[B.hash]).toEqual({ detached_at: detachedAt });
		expect((await keyringRecord()).detached?.[B.hash]).toEqual({ detached_at: detachedAt });

		// a copy from before the detach does not bring Bob back
		await vaultOf(A).set('keyring_copy', JSON.stringify(stale));
		expect(await signIn(A)).toMatchObject({ state: 'complete', restored: 0 });
		expect(liveEntries(await keyringRecord())).toEqual([]);
		expect((await keyringRecord()).detached?.[B.hash]).toEqual({ detached_at: detachedAt });

		// nor does a backup file's snapshot taken before the detach
		await vaultOf(A).set('keyring_snapshot', JSON.stringify({ owner: A.hash, entries: { [B.hash]: stale!.record.entries![B.hash] }, taken_at: detachedAt! - 60 }));
		await signIn(A);
		const merge = await (await em() as unknown as { keyringSnapshotSettled(): Promise<{ state: string; skipped?: unknown[] }> }).keyringSnapshotSettled();
		expect(merge).toMatchObject({ state: 'merged', skipped: [{ userHash: B.hash, reason: 'detached' }] });
		expect(liveEntries(await keyringRecord())).toEqual([]);
		expect((await keyringRecord()).detached?.[B.hash]).toEqual({ detached_at: detachedAt });
		expect((await (await em()).listKeyring()).accounts).toEqual([]);
	});
});

describe('a detach seen by a device holding an older copy', () => {
	it('is not undone: the tombstone keeps Bob detached, and the stale copy forgets him', async () => {
		const { A, B, phone } = await world();
		// the phone detaches Bob while the laptop is away
		await startApp(phone);
		await phone.app.store.login(A.hash);
		await (await em()).detachKeyringAccount(B.hash);
		const onPhone = await keyringRecord();
		expect(onPhone.detached?.[B.hash]?.detached_at).toEqual(expect.any(Number));
		expect(liveEntries(onPhone)).toEqual([]);

		// the laptop comes back with Bob in its copy
		expect((await vaultCopy(A))?.record.entries?.[B.hash]).toBeTruthy();
		expect(await signIn(A)).toMatchObject({ state: 'complete', restored: 0 });
		expect(liveEntries(await keyringRecord())).toEqual([]);
		expect((await (await em()).listKeyring()).accounts).toEqual([]);
		expect((await vaultCopy(A))?.record.entries?.[B.hash] ?? null).toBeNull();
	});

	it('is not undone by the laptop\'s own unrelated edit, still queued on a view holding Bob: neither listed nor opened offline, and not written back by a sign-in', async () => {
		const { A, B, phone } = await world();
		// the laptop, its clock a day ahead, makes an unrelated keyring edit the server does not take yet:
		// its own row of the keyring, still holding Bob, is now the newest it knows
		await signIn(A);
		writesDown = true;
		const elsewhere = 'u_' + '7'.repeat(128);
		vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 86_400_000 });
		try {
			expect(await (await em()).saveSlotJson(KEYRING_SLOT, { $keyed: ['persona_migration'], persona_migration: { 7: elsewhere } })).toMatchObject({ status: 'queued' });
		} finally {
			vi.useRealTimers();
		}
		expect(liveEntries(await keyringRecord())).toEqual([B.hash]);

		// the phone, which sees the server, detaches Bob
		writesDown = false;
		await startApp(phone);
		await phone.app.store.login(A.hash);
		await (await em()).detachKeyringAccount(B.hash);
		const detachedAt = (await keyringRecord()).detached?.[B.hash]?.detached_at;
		expect(detachedAt).toEqual(expect.any(Number));

		// the laptop signs in, its edit still waiting: the sign-in reads the server's verified tombstone
		writesDown = true;
		await signIn(A);
		expect((await vaultCopy(A))?.record.detached?.[B.hash]).toEqual({ detached_at: detachedAt });
		expect((await vaultCopy(A))?.record.entries?.[B.hash] ?? null).toBeNull();

		// offline again: Bob is neither listed nor opened from the copy
		net.mode = 'offline';
		expect(await signIn(A)).toMatchObject({ state: 'unavailable' });
		expect((await (await em()).listKeyring()).accounts).toEqual([]);
		await expect(A.app.store.activateKeyringAccount(B.hash)).rejects.toMatchObject({ name: 'KeyringRefusedError' });
		expect(A.app.store.currentUserHash).toBe(A.hash);
		expect((await vaultCopy(A))?.record.detached?.[B.hash]).toEqual({ detached_at: detachedAt });

		// back online, the edit still waiting: the sign-in writes nothing of Bob back, and the copy keeps the detach.
		// (Once the edit itself is delivered, its row — made whole on the laptop's older view, and newer than the
		// phone's — replaces the server's: the slot's last-write-wins rule, outside the copy; not checked here.)
		net.mode = 'online';
		await signIn(A);
		const held = JSON.parse((await vaultOf(A).get('keyring_copy')) as string) as Copy & { queued?: unknown[] };
		expect(JSON.stringify(held.queued ?? [])).not.toContain(B.hash);
		expect(held.record.entries?.[B.hash] ?? null).toBeNull();
		expect(held.record.detached?.[B.hash]).toEqual({ detached_at: detachedAt });
		expect(held.record.persona_migration?.[7]).toBe(elsewhere);
		// what the server holds, as the phone reads it
		await startApp(phone);
		await phone.app.store.login(A.hash);
		const server = await keyringRecord();
		expect(liveEntries(server)).toEqual([]);
		expect(server.detached?.[B.hash]).toEqual({ detached_at: detachedAt });
	});

	it('still lets Bob be added again on purpose, whatever the clocks said of the detach', async () => {
		const { A, B, backupB, phone } = await world();
		await startApp(phone);
		await phone.app.store.login(A.hash);
		// a detach by a device whose clock ran a day ahead
		await (await em()).saveSlotJson(KEYRING_SLOT, {
			$keyed: ['entries', 'detached'], entries: { [B.hash]: null }, detached: { [B.hash]: { detached_at: Math.floor(Date.now() / 1000) + 86_400 } },
		});
		await (await keyringStore()).addFromBackup(copy(backupB));
		const readded = await keyringRecord();
		expect(liveEntries(readded)).toEqual([B.hash]);
		expect(readded.detached?.[B.hash] ?? null).toBeNull();

		expect(await signIn(A)).toMatchObject({ state: 'complete' });
		expect((await (await em()).listKeyring()).accounts.map((a) => a.userHash)).toEqual([B.hash]);
		expect((await vaultCopy(A))?.record.entries?.[B.hash]).toBeTruthy();
	});
});

describe('an update stopped part way, then tried again', () => {
	it('a detach whose copy update never finished: the next sign-in brings the copy in line, and Bob stays detached', async () => {
		const { A, B } = await world();
		await startApp(A);
		await A.app.store.login(A.hash);
		await (await em()).keyringCopySettled();
		const vault = vaultOf(A);
		const set = vault.set.bind(vault);
		let reached = false;
		vault.set = async (key: string, value: unknown) => {
			if (key === 'keyring_copy') { reached = true; return new Promise<void>(() => {}); }
			return set(key, value);
		};
		void (await em()).detachKeyringAccount(B.hash);
		await vi.waitFor(() => expect(reached).toBe(true), { timeout: 60_000, interval: 20 });
		vault.set = set;
		// the server holds the detach; the copy still holds Bob
		expect((await vaultCopy(A))?.record.entries?.[B.hash]).toBeTruthy();

		expect(await signIn(A)).toMatchObject({ state: 'complete', restored: 0 });
		expect(liveEntries(await keyringRecord())).toEqual([]);
		expect((await vaultCopy(A))?.record.entries?.[B.hash] ?? null).toBeNull();
	});

	it('an add still queued when the device reloads offline: listed from the copy, and on the server once back online', async () => {
		const { A, B } = await world();
		const C = newClient('Carol');
		await register(C);
		const backupC = await backupOf(C);
		await signIn(A);
		writesDown = true;
		// reported done while the write waits in the outbox
		expect(await (await keyringStore()).addFromBackup(copy(backupC))).toMatchObject({ userHash: C.hash, slot: 'queued' });
		expect(liveEntries((await vaultCopy(A))!.record)).toEqual([B.hash, C.hash].sort());

		net.mode = 'offline';
		expect(await signIn(A)).toMatchObject({ state: 'unavailable' });
		expect((await (await em()).listKeyring()).accounts.map((a) => a.userHash).sort()).toEqual([B.hash, C.hash].sort());

		net.mode = 'online';
		writesDown = false;
		await signIn(A);
		const outbox = A.app.outbox as unknown as { pendingEntries(userHash: string): Promise<unknown[]> };
		await vi.waitFor(async () => expect(await outbox.pendingEntries(A.hash)).toEqual([]), { timeout: 30_000, interval: 100 });
		expect(await signIn(A)).toMatchObject({ state: 'complete', restored: 0 });
		expect(liveEntries(await keyringRecord())).toEqual([B.hash, C.hash].sort());
		expect(liveEntries((await vaultCopy(A))!.record)).toEqual([B.hash, C.hash].sort());
	});

	it('an add the server then refuses for good: dropped from the copy, and no sign-in writes it back', async () => {
		const { A, B, phone } = await world();
		const C = newClient('Carol');
		await register(C);
		const backupC = await backupOf(C);
		await signIn(A);
		writesDown = true;
		expect(await (await keyringStore()).addFromBackup(copy(backupC))).toMatchObject({ userHash: C.hash, slot: 'queued' });
		expect(liveEntries((await vaultCopy(A))!.record)).toEqual([B.hash, C.hash].sort());

		// delivered, and refused for good
		server.reject = (relation, row) => (relation === 'user_storage' && row.user_hash === A.hash
			? { status: 'error', error: 'validation_failed', details: { value_b64: ['is invalid'] }, permanent422: true } as never
			: null);
		writesDown = false;
		window.dispatchEvent(new Event('online'));
		const outbox = A.app.outbox as unknown as { pendingEntries(userHash: string): Promise<unknown[]> };
		await vi.waitFor(async () => expect(await outbox.pendingEntries(A.hash)).toEqual([]), { timeout: 30_000, interval: 100 });

		// the refused write stays where it failed, with the server's verdict
		const quarantined = await (A.app.outbox as unknown as { quarantinedEntries(u: string): Promise<Array<{ lastError: string | null }>> }).quarantinedEntries(A.hash);
		expect(quarantined).toHaveLength(1);
		expect(quarantined[0].lastError).toEqual(expect.stringContaining('ingest rejected'));

		// online, the laptop lists and opens Bob, and nothing of Carol
		type Store = {
			currentUserHash: string | null;
			activateKeyringAccount(u: string): Promise<unknown>;
			activateSetIdentity(u: string): Promise<unknown>;
			returnToMaster(): Promise<unknown>;
		};
		const onlyBobOpens = async () => {
			// each sign-in starts the app anew
			const store = A.app.store as unknown as Store;
			const manager = (await em()) as Manager & { listSet(): Promise<{ nodes: { userHash: string }[] }> };
			expect((await manager.listKeyring()).accounts.map((a) => a.userHash)).toEqual([B.hash]);
			expect((await manager.listSet()).nodes.map((n) => n.userHash)).not.toContain(C.hash);
			await expect(store.activateKeyringAccount(C.hash)).rejects.toThrow();
			expect(store.currentUserHash).toBe(A.hash);
			await expect(store.activateSetIdentity(C.hash)).rejects.toThrow();
			expect(store.currentUserHash).toBe(A.hash);
			await store.activateKeyringAccount(B.hash);
			expect(store.currentUserHash).toBe(B.hash);
			await store.returnToMaster();
			expect(store.currentUserHash).toBe(A.hash);
		};
		await onlyBobOpens();

		// the next sign-ins write nothing of Carol back, whether the server still refuses or takes writes again
		expect(await signIn(A)).toMatchObject({ state: 'complete', restored: 0 });
		expect(await outbox.pendingEntries(A.hash)).toEqual([]);
		expect(liveEntries((await vaultCopy(A))!.record)).toEqual([B.hash]);
		await onlyBobOpens();
		server.reject = null;
		expect(await signIn(A)).toMatchObject({ state: 'complete', restored: 0 });
		expect(await outbox.pendingEntries(A.hash)).toEqual([]);
		expect(liveEntries((await vaultCopy(A))!.record)).toEqual([B.hash]);
		await onlyBobOpens();

		// what the server holds, as the phone reads it
		await startApp(phone);
		await phone.app.store.login(A.hash);
		expect(liveEntries(await keyringRecord())).toEqual([B.hash]);
	});

	it('a detach still queued when the device reloads offline: gone from the copy with its tombstone, and on the server as it was recorded', async () => {
		const { A, B } = await world();
		await signIn(A);
		writesDown = true;
		expect(await (await em()).detachKeyringAccount(B.hash)).toMatchObject({ slot: 'queued' });
		const detachedAt = (await keyringRecord()).detached?.[B.hash]?.detached_at;
		expect(detachedAt).toEqual(expect.any(Number));
		const kept = await vaultCopy(A);
		expect(liveEntries(kept!.record)).toEqual([]);
		expect(kept!.record.detached?.[B.hash]).toEqual({ detached_at: detachedAt });

		net.mode = 'offline';
		expect(await signIn(A)).toMatchObject({ state: 'unavailable' });
		expect((await (await em()).listKeyring()).accounts).toEqual([]);

		// back online, with the detach not delivered yet at sign-in: the copy keeps it
		net.mode = 'online';
		await signIn(A);
		expect((await vaultCopy(A))?.record.detached?.[B.hash]).toEqual({ detached_at: detachedAt });
		writesDown = false;
		const outbox = A.app.outbox as unknown as { pendingEntries(userHash: string): Promise<unknown[]> };
		await vi.waitFor(async () => expect(await outbox.pendingEntries(A.hash)).toEqual([]), { timeout: 30_000, interval: 100 });
		expect(await signIn(A)).toMatchObject({ state: 'complete', restored: 0 });
		const record = await keyringRecord();
		expect(liveEntries(record)).toEqual([]);
		expect(record.detached?.[B.hash]).toEqual({ detached_at: detachedAt });
		expect((await (await em()).listKeyring()).accounts).toEqual([]);
		expect((await vaultCopy(A))?.record.detached?.[B.hash]).toEqual({ detached_at: detachedAt });
	});

	it('a write-back cut off in transit: the copy keeps Bob, and the next sign-in gets him onto the server', async () => {
		const { A, B, backupA, keyringRow } = await world();
		server.table('user_storage').delete(keyringRow);
		writesDown = true;
		expect(await signIn(A)).toMatchObject({ state: 'pending' });
		expect(server.table('user_storage').has(keyringRow)).toBe(false);
		expect((await vaultCopy(A))?.record.entries?.[B.hash]).toBeTruthy();

		// the write waits in the outbox; the next sign-in sends it (and plans the same insert again, which changes nothing)
		writesDown = false;
		expect(['pending', 'complete']).toContain((await signIn(A)).state);
		await vi.waitFor(async () => expect(server.table('user_storage').has(keyringRow)).toBe(true), { timeout: 30_000, interval: 50 });
		const fresh = newClient('Alice again');
		await startApp(fresh);
		await fresh.app.store.importBackup(copy(backupA), { lock: 'legacy' } as never);
		expect(liveEntries(await keyringRecord())).toEqual([B.hash]);
	});
});

describe('a write-back whose repair could not be stored on this device', () => {
	it('leaves the copy as it was, the live entry and the tombstone with its detached_at, and the next sign-in writes both back', async () => {
		const { A, B, backupA, keyringRow } = await world();
		// Carol added, then detached: the copy holds Bob live and Carol's tombstone
		const C = newClient('Carol');
		await register(C);
		const backupC = await backupOf(C);
		await signIn(A);
		await (await keyringStore()).addFromBackup(copy(backupC));
		await (await em()).detachKeyringAccount(C.hash);
		const before = await vaultCopy(A);
		const detachedAt = before?.record.detached?.[C.hash]?.detached_at;
		expect(liveEntries(before!.record)).toEqual([B.hash]);
		expect(detachedAt).toEqual(expect.any(Number));

		// the server loses the keyring row, and this device's intent store refuses every write during the next sign-in
		server.table('user_storage').delete(keyringRow);
		const put = IDBObjectStore.prototype.put;
		const refuse = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
			if (this.transaction.db.name === 'buckitup-intents') throw new DOMException('the disk is full', 'QuotaExceededError');
			return put.apply(this, args);
		});
		try {
			expect(await signIn(A)).not.toMatchObject({ state: 'complete' });
		} finally {
			refuse.mockRestore();
		}
		expect(server.table('user_storage').has(keyringRow)).toBe(false);

		// the copy survives the restart as it was
		const after = await vaultCopy(A);
		expect(liveEntries(after!.record)).toEqual([B.hash]);
		expect(after!.record.detached?.[C.hash]).toEqual({ detached_at: detachedAt });

		// the next sign-in writes both back, as a clean device of Alice's reads and verifies them
		expect(['pending', 'complete']).toContain((await signIn(A)).state);
		await vi.waitFor(async () => expect(server.table('user_storage').has(keyringRow)).toBe(true), { timeout: 30_000, interval: 50 });
		const fresh = newClient('Alice again');
		await startApp(fresh);
		await fresh.app.store.importBackup(copy(backupA), { lock: 'legacy' } as never);
		const onServer = await keyringRecord();
		expect(liveEntries(onServer)).toEqual([B.hash]);
		expect(onServer.detached?.[C.hash]).toEqual({ detached_at: detachedAt });
	});
});

describe('a keyring edit after the server lost the revision this device last had', () => {
	it('is written back by the sign-in\'s repair as an insert, never as an update of the revision the server no longer holds', async () => {
		const { A, B, backupA, keyringRow } = await world();
		await signIn(A);
		// this device writes the slot's latest revision itself, and the server takes it
		const elsewhere = 'u_' + '7'.repeat(128);
		expect(await (await em()).saveSlotJson(KEYRING_SLOT, { $keyed: ['persona_migration'], persona_migration: { 7: elsewhere } })).toMatchObject({ status: 'synced' });
		const vanished = server.table('user_storage').get(keyringRow)!.sign_hash as string;
		expect(vanished).toEqual(expect.any(String));
		const uuid = keyringRow.split('|')[1];

		// the server proves the slot absent; the next sign-in repairs it from the copy
		server.table('user_storage').delete(keyringRow);
		const afterLoss = server.posts.length;
		await signIn(A);

		const slotPosts = () => server.posts.slice(afterLoss).filter((p) => p.relation === 'user_storage' && p.row.uuid === uuid);
		await vi.waitFor(() => expect(slotPosts().filter((p) => p.result.status === 'ok')).toHaveLength(1), { timeout: 15_000, interval: 100 });
		expect(slotPosts().filter((p) => p.row.parent_sign_hash === vanished)).toEqual([]);
		expect(slotPosts().find((p) => p.result.status === 'ok')!.row.parent_sign_hash ?? null).toBeNull();

		// a clean device of Alice's reads and verifies the slot: Bob and the record as they were
		const fresh = newClient('Alice again');
		await startApp(fresh);
		await fresh.app.store.importBackup(copy(backupA), { lock: 'legacy' } as never);
		const onServer = await keyringRecord();
		expect(onServer.persona_migration?.[7]).toBe(elsewhere);
		expect(liveEntries(onServer)).toEqual([B.hash]);
	});
});

describe('an edit queued offline on a view older than the server\'s keyring', () => {
	// The laptop's queued row is built on the revision before the phone's detach
	// and stamped later than it, as a later offline edit is. The harness cannot
	// keep a stale shape across the laptop's restart, so the row is queued first,
	// stamped by a clock running a day ahead, and the detach lands after it.
	it('delivered once back online: the server keeps the edit, and Bob detached as the phone recorded it', async () => {
		const { A, B, phone } = await world();
		await signIn(A);
		expect(liveEntries(await keyringRecord())).toEqual([B.hash]);

		// the laptop, its writes getting no answer, makes an unrelated keyring edit on its view, which holds Bob
		writesDown = true;
		const elsewhere = 'u_' + '7'.repeat(128);
		vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 86_400_000 });
		try {
			expect(await (await em()).saveSlotJson(KEYRING_SLOT, { $keyed: ['persona_migration'], persona_migration: { 7: elsewhere } })).toMatchObject({ status: 'queued' });
		} finally {
			vi.useRealTimers();
		}

		// the phone detaches Bob, and the server takes it
		writesDown = false;
		await startApp(phone);
		await phone.app.store.login(A.hash);
		await (await em()).detachKeyringAccount(B.hash);
		const detachedAt = (await keyringRecord()).detached?.[B.hash]?.detached_at;
		expect(detachedAt).toEqual(expect.any(Number));
		const keyringUuid = server.posts.filter((p) => p.relation === 'user_storage' && p.result.status === 'ok').at(-1)!.row.uuid;
		const afterDetach = server.posts.length;

		// the laptop comes back: the outbox delivers its edit, and the write settles on the server
		await signIn(A);
		// the browser says it is online: the edit's retry, scheduled by the clock it was made with, is due now
		window.dispatchEvent(new Event('online'));
		const outbox = A.app.outbox as unknown as { pendingEntries(userHash: string): Promise<unknown[]> };
		await vi.waitFor(async () => {
			expect(server.posts.slice(afterDetach).some((p) => p.relation === 'user_storage' && p.row.uuid === keyringUuid && p.result.status === 'ok')).toBe(true);
			expect(await outbox.pendingEntries(A.hash)).toEqual([]);
		}, { timeout: 30_000, interval: 100 });

		// the server's keyring, as the phone reads and verifies it
		await startApp(phone);
		await phone.app.store.login(A.hash);
		const onServer = await keyringRecord();
		expect(onServer.persona_migration?.[7]).toBe(elsewhere);
		expect(liveEntries(onServer)).toEqual([]);
		expect(onServer.detached?.[B.hash]).toEqual({ detached_at: detachedAt });
		expect((await (await em()).listKeyring()).accounts).toEqual([]);
	});

	it('one the server took though its answer was lost is not planned again over a newer revision: the phone\'s re-add stands', async () => {
		const { A, B, backupB, phone } = await world();
		await signIn(A);
		// the server takes the laptop's detach, and neither its answer nor the new revision reaches the laptop
		server.hold('user_storage');
		const route = server.route!;
		let loseAnswer = true;
		server.route = async (url, init) => {
			if (loseAnswer && url.endsWith('/ingest_each')) {
				server.route = null;
				try {
					await server.fetch(url, init);
				} finally {
					server.route = route;
				}
				loseAnswer = false;
				throw new TypeError('Failed to fetch');
			}
			return route(url, init);
		};
		await (await em()).detachKeyringAccount(B.hash);
		server.route = route;
		// and the laptop's retries get no answer either, until it is closed
		writesDown = true;
		const outbox = A.app.outbox as unknown as { pendingEntries(userHash: string): Promise<unknown[]> };
		expect((await outbox.pendingEntries(A.hash)).length).toBeGreaterThan(0);

		// the phone, seeing the detach, adds Bob again on purpose
		await new Promise((resolve) => setTimeout(resolve, 1_100));
		writesDown = false;
		await startApp(phone);
		server.release('user_storage');
		await phone.app.store.login(A.hash);
		expect(liveEntries(await keyringRecord())).toEqual([]);
		await (await keyringStore()).addFromBackup(copy(backupB));
		expect(liveEntries(await keyringRecord())).toEqual([B.hash]);
		const keyringUuid = server.posts.filter((p) => p.relation === 'user_storage' && p.result.status === 'ok').at(-1)!.row.uuid;
		const afterReadd = server.posts.length;

		// the laptop comes back with its detach still unanswered: it goes as it was signed, and the server
		// refuses it as older than the re-add; nothing of it is planned again over the re-add
		await signIn(A);
		window.dispatchEvent(new Event('online'));
		const laptopPosts = () => server.posts.slice(afterReadd).filter((p) => p.relation === 'user_storage' && p.row.uuid === keyringUuid);
		await vi.waitFor(async () => {
			expect(laptopPosts().length).toBeGreaterThan(0);
			expect(await outbox.pendingEntries(A.hash)).toEqual([]);
		}, { timeout: 30_000, interval: 100 });
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		expect(laptopPosts().filter((p) => p.result.status === 'ok')).toEqual([]);
		await startApp(phone);
		await phone.app.store.login(A.hash);
		const onServer = await keyringRecord();
		expect(liveEntries(onServer)).toEqual([B.hash]);
		expect(onServer.detached?.[B.hash] ?? null).toBeNull();
	});
});

describe('an edit queued on this device that never went out, and a detach at least as new', () => {
	it('is planned again on the detach when it goes: the server keeps the edit, and Bob detached as the phone recorded it', async () => {
		const { A, B, phone } = await world();
		await signIn(A);
		expect(liveEntries(await keyringRecord())).toEqual([B.hash]);
		type SignedRow = { sign_hash?: string; owner_timestamp?: number; uuid?: string };
		type Outbox = { pendingEntries(u: string): Promise<Array<{ id: string; mutations: Array<{ modified?: SignedRow; changes?: SignedRow }> }>>; quarantinedEntries(u: string): Promise<unknown[]>; _setLeaderForTests(v: boolean | null): void };
		const outboxOf = () => A.app.outbox as unknown as Outbox;

		// another tab is the account's sender, and is closed before it sends: the laptop's edit is signed and kept, never sent
		outboxOf()._setLeaderForTests(false);
		const elsewhere = 'u_' + '7'.repeat(128);
		await (await em()).saveSlotJson(KEYRING_SLOT, { $keyed: ['persona_migration'], persona_migration: { 7: elsewhere } });
		const [queued] = await outboxOf().pendingEntries(A.hash);
		const row = (queued.mutations[0].modified ?? queued.mutations[0].changes)!;
		expect(row.sign_hash).toEqual(expect.any(String));
		const ingestCalls = () => server.fetch.mock.calls.filter(([url, init]) => String(url).endsWith('/ingest_each') && String(init?.body ?? '').includes(row.sign_hash!));
		expect(ingestCalls()).toEqual([]);
		expect(server.posts.some((p) => p.row.sign_hash === row.sign_hash)).toBe(false);
		outboxOf()._setLeaderForTests(null);

		// the phone detaches Bob on the same revision, at the laptop's second or later, and the server takes it
		await startApp(phone);
		await phone.app.store.login(A.hash);
		await (await em()).detachKeyringAccount(B.hash);
		const detachedAt = (await keyringRecord()).detached?.[B.hash]?.detached_at;
		const detach = server.posts.filter((p) => p.relation === 'user_storage' && p.result.status === 'ok').at(-1)!.row;
		expect(detach.uuid).toBe(row.uuid);
		expect(Number(detach.owner_timestamp)).toBeGreaterThanOrEqual(Number(row.owner_timestamp));
		const afterDetach = server.posts.length;

		// the laptop comes back, and its own outbox sends the edit
		await signIn(A);
		await vi.waitFor(async () => {
			expect(await outboxOf().pendingEntries(A.hash)).toEqual([]);
			const settled = server.posts.slice(afterDetach).some((p) => p.row.uuid === row.uuid && p.result.status === 'ok')
				|| (await outboxOf().quarantinedEntries(A.hash)).length > 0;
			expect(settled).toBe(true);
		}, { timeout: 30_000, interval: 100 });

		// the server's keyring, as the phone reads and verifies it
		await startApp(phone);
		await phone.app.store.login(A.hash);
		const onServer = await keyringRecord();
		expect(onServer.persona_migration?.[7]).toBe(elsewhere);
		expect(liveEntries(onServer)).toEqual([]);
		expect(onServer.detached?.[B.hash]).toEqual({ detached_at: detachedAt });
	});
});

describe('two keyring edits queued before either settles, the first refused for good', () => {
	it('the second still reaches the server, and nothing of the first comes back', async () => {
		const { A, B, phone } = await world();
		await signIn(A);
		type SignedRow = { sign_hash?: string };
		const outbox = A.app.outbox as unknown as { pendingEntries(u: string): Promise<Array<{ mutations: Array<{ modified?: SignedRow; changes?: SignedRow }> }>>; quarantinedEntries(u: string): Promise<unknown[]> };
		const refused = 'u_' + '5'.repeat(128);
		const kept = 'u_' + '6'.repeat(128);
		writesDown = true;
		await (await em()).saveSlotJson(KEYRING_SLOT, { $keyed: ['persona_migration'], persona_migration: { 5: refused } });
		await (await em()).saveSlotJson(KEYRING_SLOT, { $keyed: ['persona_migration'], persona_migration: { 6: kept } });
		const queued = await outbox.pendingEntries(A.hash);
		expect(queued).toHaveLength(2);
		const first = (queued[0].mutations[0].modified ?? queued[0].mutations[0].changes)!.sign_hash;

		// the server refuses the first for good; the second goes
		server.reject = (relation, row) => (relation === 'user_storage' && row.sign_hash === first
			? { status: 'error', error: 'validation_failed', details: { value_b64: ['is invalid'] }, permanent422: true } as never
			: null);
		writesDown = false;
		const afterQueued = server.posts.length;
		window.dispatchEvent(new Event('online'));
		// a re-planned write leaves the outbox before it goes again: waited for until the server takes one
		await vi.waitFor(async () => {
			expect(await outbox.quarantinedEntries(A.hash)).toHaveLength(1);
			expect(await outbox.pendingEntries(A.hash)).toEqual([]);
			expect(server.posts.slice(afterQueued).some((p) => p.relation === 'user_storage' && p.row.user_hash === A.hash && p.result.status === 'ok')).toBe(true);
		}, { timeout: 30_000, interval: 100 });
		server.reject = null;

		// the server's keyring, as the phone reads and verifies it
		await startApp(phone);
		await phone.app.store.login(A.hash);
		const onServer = await keyringRecord();
		expect(onServer.persona_migration?.[6]).toBe(kept);
		expect(onServer.persona_migration?.[5]).toBeUndefined();
		expect(liveEntries(onServer)).toEqual([B.hash]);
	});
});

describe('a master signed in offline from its copy, back online in the same session', () => {
	it('neither lists nor opens an account the server has detached since, once the server can be read', async () => {
		const { A, B, phone, keyringRow } = await world();
		const before = server.table('user_storage').get(keyringRow)!;
		// the phone detaches Bob, and the server takes it
		await startApp(phone);
		await phone.app.store.login(A.hash);
		await (await em()).detachKeyringAccount(B.hash);
		const detach = server.table('user_storage').get(keyringRow)!;
		expect(detach.sign_hash).not.toBe(before.sign_hash);

		// the laptop signs in offline, from its copy, the detach not reaching it yet
		server.table('user_storage').set(keyringRow, before);
		net.mode = 'offline';
		expect(await signIn(A)).toMatchObject({ state: 'unavailable' });
		expect((await (await em()).listKeyring()).accounts.map((a) => a.userHash)).toEqual([B.hash]);

		// in the same session, the connection comes back, and the server holds the phone's detach
		server.table('user_storage').set(keyringRow, detach);
		net.mode = 'online';
		window.dispatchEvent(new Event('online'));
		expect(liveEntries(await keyringRecord())).toEqual([]);

		// the laptop lists nothing of Bob, and opens him by neither path
		const store = A.app.store as unknown as { currentUserHash: string | null; activateKeyringAccount(u: string): Promise<unknown>; activateSetIdentity(u: string): Promise<unknown> };
		const manager = (await em()) as Manager & { listSet(): Promise<{ nodes: { userHash: string }[] }> };
		expect((await manager.listKeyring()).accounts.map((a) => a.userHash)).toEqual([]);
		expect((await manager.listSet()).nodes.map((n) => n.userHash)).not.toContain(B.hash);
		await expect(store.activateKeyringAccount(B.hash)).rejects.toThrow();
		expect(store.currentUserHash).toBe(A.hash);
		await expect(store.activateSetIdentity(B.hash)).rejects.toThrow();
		expect(store.currentUserHash).toBe(A.hash);
	});
});
