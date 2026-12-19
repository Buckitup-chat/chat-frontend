// @vitest-environment jsdom
// The master's keyring in its encrypted backup file (task-subaccounts-client.md
// § Added accounts): the file export carries `keyring: { entries, taken_at }`
// unless the person opts out — the master's own entries only, persona lineage
// kept, no tombstones and nothing of nested keyrings — and a restore of the
// file merges the entries that check out under the restored owner's keys into
// its keyring: entries on the server stay, a detach recorded after the
// snapshot stays, and an interrupted merge is safe to run again.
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
const downloads = vi.hoisted(() => [] as string[]);
vi.mock('@/utils/downloadFile', () => ({ default: (body: string) => { downloads.push(body); } }));
vi.mock('vue-router', () => ({ useRoute: () => ({ params: {}, query: {} }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const OWNER = 'u_' + 'e'.repeat(128);
const KEYRING_SLOT = 'keyring';
// While set, a write to the server fails in transit, as with a dropped connection.
let writesDown = false;
// While set, card writes fail, as with a dropped connection.
let cardsDown = false;
// While set, reads of storage rows fail, as with a dropped connection.
let storageReadsDown = false;

type Entry = { label: string; card: { user_hash: string }; keys: Record<string, string>; persona?: { index: number; version?: 2 } };
type Record_ = { entries?: Record<string, Entry | null>; detached?: Record<string, { detached_at: number } | null>; persona_migration?: Record<string, string> };
type Snapshot = { entries: Record<string, Entry>; taken_at: number };
type Merge = { state: string; restored?: string[]; kept?: string[]; skipped?: { userHash: string; reason: string }[] };
type Manager = {
	masterUserHash: string | null;
	loadSlotJson(name: string, opts?: { strict?: boolean }): Promise<Record_ | null>;
	saveSlotJson(name: string, patch: unknown): Promise<{ status: string }>;
	keyringCopySettled(): Promise<{ state: string; restored?: number }>;
	keyringSnapshotSettled(): Promise<Merge>;
	listKeyring(): Promise<{ state: string; accounts: { userHash: string }[] }>;
	detachKeyringAccount(userHash: string): Promise<unknown>;
	createPersona(name: string): Promise<{ userHash: string }>;
};
const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance() as unknown as Manager;
const keyringStore = async () => (await import('@/store/keyring.store')).useKeyringStore();
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const backupOf = async (client: Client) => copy(await client.app.store.exportBackup()) as BackupContents;
const keyringRecord = async () => ((await (await em()).loadSlotJson(KEYRING_SLOT, { strict: true })) ?? {}) as Record_;
const liveEntries = (record: Record_) => Object.entries(record.entries ?? {}).filter(([, e]) => e).map(([h]) => h).sort();
const storageRows = (userHash: string) => [...server.table('user_storage')].filter(([, r]) => r.user_hash === userHash);

beforeEach(() => {
	server.reset();
	net.mode = 'online';
	writesDown = false;
	storageReadsDown = false;
	cardsDown = false;
	server.route = async (url, init) => {
		if (writesDown && url.endsWith('/ingest_each')) throw new TypeError('Failed to fetch');
		if (cardsDown && url.endsWith('/ingest_each') && String(init?.body ?? '').includes('user_cards')) throw new TypeError('Failed to fetch');
		if (storageReadsDown && url.includes('table=user_storage')) throw new TypeError('Failed to fetch');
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



const PASSWORD = 'Snapshot-Pass1!';
const now = () => Math.floor(Date.now() / 1000);
const em_ = async () => (await em()) as unknown as Manager & { createPersona(name: string): Promise<{ userHash: string }> };

/** The file the backup-file flow writes for the active account, decrypted. */
const exportFile = async ({ includeKeyring = true, protect = true, saveWithoutKeyring = undefined as ((e: Error) => Promise<boolean>) | undefined, expectSaved = true } = {}) => {
	const { useLocalBackupExport } = await import('@/composables/useLocalBackupExport');
	const { decryptBackupFile } = await import('@/lib/backupCrypto');
	const flow = useLocalBackupExport({ saveWithoutKeyring } as never) as unknown as {
		protect: { value: boolean }; password: { value: string }; includeKeyring?: { value: boolean }; exportToFile(): Promise<boolean>;
	};
	flow.protect.value = protect;
	await Promise.resolve();
	if (protect) flow.password.value = PASSWORD;
	if (flow.includeKeyring) flow.includeKeyring.value = includeKeyring;
	const before = downloads.length;
	expect(await flow.exportToFile()).toBe(expectSaved);
	expect(downloads.length).toBe(before + (expectSaved ? 1 : 0));
	if (!expectSaved) return null as never;
	const body = downloads.at(-1)!;
	return JSON.parse(protect ? await decryptBackupFile(body, PASSWORD) : body) as BackupContents & { keyring?: Snapshot };
};

/** A clean device restoring `file` as the file flow does; resolves with what the merge settled on. */
const restoreOn = async (name: string, file: BackupContents & { keyring?: Snapshot }) => {
	const device = newClient(name);
	await startApp(device);
	await device.app.store.importBackup(copy(file), { lock: 'legacy', ...(file.keyring ? { keyringSnapshot: copy(file.keyring) } : {}) } as never);
	device.hash = file.identity.user_hash;
	return { device, merge: await (await em()).keyringSnapshotSettled() };
};

/**
 * Bob and Dave on their own devices, Bob with Carol in his own keyring;
 * Alice with Bob added, a v2 persona, and Dave added and then detached.
 */
const world = async () => {
	const C = newClient('Carol');
	await register(C);
	const backupC = await backupOf(C);
	const D = newClient('Dave');
	await register(D);
	const backupD = await backupOf(D);
	const B = newClient('Bob');
	await register(B);
	await (await keyringStore()).addFromBackup(copy(backupC));
	const backupB = await backupOf(B);
	const A = newClient('Alice');
	await register(A);
	const backupA = await backupOf(A);
	const rowsBefore = new Set(storageRows(A.hash).map(([k]) => k));
	await (await keyringStore()).addFromBackup(copy(backupB));
	const made = storageRows(A.hash).map(([k]) => k).filter((k) => !rowsBefore.has(k));
	expect(made).toHaveLength(1);
	keyringRows.set(A.hash, made[0]);
	const persona = await (await em_()).createPersona('Work');
	await (await keyringStore()).addFromBackup(copy(backupD));
	await (await em()).detachKeyringAccount(D.hash);
	return { A, B, C, D, backupA, backupB, backupC, backupD, persona: persona.userHash };
};
// The keyring row of each master: the row its first keyring write made.
const keyringRows = new Map<string, string>();
const keyringRowOf = async (userHash: string) => keyringRows.get(userHash)!;

describe('the backup file\'s keyring snapshot', () => {
	it('is in the encrypted file by default: the master\'s own entries with their lineage, no tombstones, nothing nested', async () => {
		const { A, B, C, D, persona } = await world();
		const before = now();
		const file = await exportFile();
		expect(file.identity.user_hash).toBe(A.hash);
		const plain = await A.app.store.exportBackup();
		expect(file.identity).toEqual(plain.identity);
		expect(file.keys).toEqual(plain.keys);
		// Device Link, passkey and guardian recovery take exportBackup's object: no snapshot there
		expect((plain as Record<string, unknown>).keyring).toBeUndefined();
		const snapshot = file.keyring!;
		expect(Object.keys(snapshot).sort()).toEqual(['entries', 'taken_at']);
		expect(snapshot.taken_at).toBeGreaterThanOrEqual(before);
		expect(Object.keys(snapshot.entries).sort()).toEqual([B.hash, persona].sort());
		expect(snapshot.entries[persona].persona).toMatchObject({ version: 2 });
		expect(snapshot.entries[B.hash].keys).toMatchObject({ sign_skey: expect.any(String) });
		expect(JSON.stringify(snapshot)).not.toContain(C.hash);
		expect(JSON.stringify(snapshot)).not.toContain(D.hash);
	});

	it('is left out when the person saves without it, and of a file without a password', async () => {
		await world();
		expect((await exportFile({ includeKeyring: false })).keyring).toBeUndefined();
		expect((await exportFile({ protect: false })).keyring).toBeUndefined();
	});
});

describe('a backup file whose settings change while the keyring is read', () => {
	type Flow = { protect: { value: boolean }; password: { value: string }; includeKeyring: { value: boolean }; exportToFile(): Promise<boolean> };
	/** The file flow of the active account, protected with PASSWORD, keyring included: not started yet. */
	const protectedFlow = async () => {
		const { useLocalBackupExport } = await import('@/composables/useLocalBackupExport');
		const flow = useLocalBackupExport() as unknown as Flow;
		flow.protect.value = true;
		await nextTick();
		flow.password.value = PASSWORD;
		flow.includeKeyring.value = true;
		await nextTick();
		return flow;
	};
	/** Holds the master's keyring read for a file at its start: `reached` once it is asked, `release()` lets it run. */
	const holdKeyringRead = async () => {
		const manager = (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance() as unknown as { keyringSnapshot(): Promise<unknown> };
		const read = manager.keyringSnapshot.bind(manager);
		let reach!: () => void;
		let release!: () => void;
		const reached = new Promise<void>((resolve) => { reach = resolve; });
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const spy = vi.spyOn(manager, 'keyringSnapshot').mockImplementation(async () => {
			reach();
			await gate;
			return read();
		});
		return { reached, release, restore: () => spy.mockRestore() };
	};
	/** Whether `body` is a file anyone can read, holding a keyring. */
	const plaintextKeyring = (body: string) => {
		try {
			return 'keyring' in (JSON.parse(body) as object);
		} catch {
			return false;
		}
	};
	const nextTick = async () => (await import('vue')).nextTick();

	it.each([
		['password protection is turned off', (flow: Flow) => { flow.protect.value = false; }],
		['the password is changed', (flow: Flow) => { flow.password.value = 'Another-Pass2!'; }],
	])('cancels, downloading nothing, when %s', async (_, change) => {
		await world();
		const flow = await protectedFlow();
		const hold = await holdKeyringRead();
		const before = downloads.length;
		const running = flow.exportToFile();
		await hold.reached;
		change(flow);
		await nextTick();
		hold.release();
		expect(await running).toBe(false);
		hold.restore();
		expect(downloads.length).toBe(before);
		expect(downloads.some(plaintextKeyring)).toBe(false);

		// an export that keeps its settings still carries the keyring, encrypted
		const file = await exportFile();
		expect(file.keyring?.entries).toBeDefined();
		expect(plaintextKeyring(downloads.at(-1)!)).toBe(false);
		expect(downloads.some(plaintextKeyring)).toBe(false);
	});

	it('cancels, downloading nothing, when the active identity changes', async () => {
		const { A, B } = await world();
		const flow = await protectedFlow();
		const hold = await holdKeyringRead();
		const before = downloads.length;
		const running = flow.exportToFile();
		await hold.reached;
		await A.app.store.activateKeyringAccount(B.hash);
		expect(A.app.store.currentUserHash).toBe(B.hash);
		hold.release();
		expect(await running).toBe(false);
		hold.restore();
		expect(downloads.length).toBe(before);
	});
});

describe('restoring a backup file', () => {
	it('of an older file without a snapshot restores the account and leaves its keyring alone', async () => {
		const { A, backupA } = await world();
		const before = JSON.stringify(storageRows(A.hash));
		const { merge } = await restoreOn('Alice again', backupA);
		expect(merge).toMatchObject({ state: 'none' });
		expect(JSON.stringify(storageRows(A.hash))).toBe(before);
	});

	it('writes the snapshot back on a clean device when the server lost the keyring', async () => {
		const { A, B, persona } = await world();
		const file = await exportFile();
		const keyringRow = await keyringRowOf(A.hash);
		server.table('user_storage').delete(keyringRow);
		expect(server.table('user_storage').has(keyringRow)).toBe(false);
		const { device, merge } = await restoreOn('Alice new', file);
		expect(merge).toMatchObject({ state: 'merged', kept: [], skipped: [] });
		expect([...merge.restored!].sort()).toEqual([B.hash, persona].sort());
		const record = await keyringRecord();
		expect(liveEntries(record)).toEqual([B.hash, persona].sort());
		expect(record.entries![persona]!.persona).toEqual(file.keyring!.entries[persona].persona);
		await device.app.store.activateKeyringAccount(B.hash);
		expect(device.app.store.currentUserHash).toBe(B.hash);
	});

	it('keeps entries the server has, newer ones included, and a detach recorded after the snapshot', async () => {
		const { A, B, D, backupD, persona } = await world();
		const file = await exportFile();
		await new Promise((r) => setTimeout(r, 1100));
		// after the snapshot: Dave added again, Bob detached
		await (await keyringStore()).addFromBackup(copy(backupD));
		await (await em()).detachKeyringAccount(B.hash);
		const before = await keyringRecord();
		const { merge } = await restoreOn('Alice new', file);
		expect(merge.state).toBe('merged');
		expect(merge.restored).toEqual([]);
		expect([...merge.kept!].sort()).toEqual([persona].sort());
		expect(merge.skipped).toEqual([{ userHash: B.hash, reason: 'detached' }]);
		const after = await keyringRecord();
		expect(liveEntries(after)).toEqual([D.hash, persona].sort());
		expect(after.detached?.[B.hash]).toEqual(before.detached?.[B.hash]);
		void A;
	});

	it.each([
		['an hour before the snapshot (re-added since): restored', -3600, true],
		['a second before the snapshot (re-added since): restored', -1, true],
		['at the snapshot\'s second: kept detached', 0, false],
		['a minute after the snapshot: kept detached', 60, false],
	])('with Bob detached %s', async (_, offset, restored) => {
		const { A, B } = await world();
		const file = await exportFile();
		const at = file.keyring!.taken_at + offset;
		await (await em()).saveSlotJson(KEYRING_SLOT, { $keyed: ['entries', 'detached'], entries: { [B.hash]: null }, detached: { [B.hash]: { detached_at: at } } });
		const { merge } = await restoreOn('Alice new', file);
		expect(merge.state).toBe('merged');
		expect(merge.restored!.includes(B.hash)).toBe(restored);
		const record = await keyringRecord();
		expect(liveEntries(record).includes(B.hash)).toBe(restored);
		// the tombstone is left as it was either way
		expect(record.detached?.[B.hash]).toEqual({ detached_at: at });
		void A;
	});

	it('merges the entries that check out under the restored owner and reports the rest', async () => {
		const { A, B, C, backupB, backupD, D, persona } = await world();
		await (await keyringStore()).addFromBackup(copy(backupD));
		const file = await exportFile();
		// Alice's snapshot in Bob's file: Alice's persona does not derive under Bob's keys,
		// and Bob's own entry is not one of his added accounts
		const forBob = { ...copy(backupB), keyring: copy(file.keyring!) };
		const { merge } = await restoreOn('Bob new', forBob);
		expect(merge.state).toBe('merged');
		expect(merge.restored).toEqual([D.hash]);
		expect(merge.skipped!.map((s) => [s.userHash, s.reason]).sort()).toEqual([[B.hash, 'invalid'], [persona, 'invalid']].sort());
		// Bob's own keyring: Carol, as before, and Dave
		expect(liveEntries(await keyringRecord())).toEqual([C.hash, D.hash].sort());
		void A;
	});

	it('skips an entry whose keys do not check out', async () => {
		const { A, B, backupC, persona } = await world();
		const file = await exportFile();
		server.table('user_storage').delete(await keyringRowOf(A.hash));
		file.keyring!.entries[B.hash] = { ...file.keyring!.entries[B.hash], keys: { ...file.keyring!.entries[B.hash].keys, sign_skey: (backupC.keys as Record<string, string>).sign_skey } };
		const { merge } = await restoreOn('Alice new', file);
		expect(merge.restored).toEqual([persona]);
		expect(merge.skipped).toEqual([{ userHash: B.hash, reason: 'invalid', detail: expect.any(String) }]);
	});
});

describe('a device whose keyring view is stale', () => {
	it('exports only what the verified server keyring holds, so its file cannot bring back an account detached elsewhere', async () => {
		const { A, B, persona } = await world();
		const keyringRow = await keyringRowOf(A.hash);
		// Alice's second device, restored from a file, detaches Bob
		await restoreOn('Alice second', await exportFile());
		await (await em()).detachKeyringAccount(B.hash);
		const good = server.table('user_storage').get(keyringRow)!;
		const tombstone = (await keyringRecord()).detached?.[B.hash];
		expect(tombstone).toBeTruthy();
		// her first device signs in while the server's keyring does not verify: its own copy still lists Bob
		unverifiable(keyringRow);
		await startApp(A);
		await A.app.store.login(A.hash);
		expect((await (await em()).listKeyring()).accounts.map((a) => a.userHash)).toContain(B.hash);
		// no snapshot from that copy: the person is offered the file without it, and may decline
		const offers: Error[] = [];
		await exportFile({ saveWithoutKeyring: async (e) => { offers.push(e); return false; }, expectSaved: false });
		const without = await exportFile({ saveWithoutKeyring: async (e) => { offers.push(e); return true; } });
		expect(offers.map((e) => e.name)).toEqual(['KeyringRefusedError', 'KeyringRefusedError']);
		expect(without.keyring).toBeUndefined();
		expect(without.identity.user_hash).toBe(A.hash);
		// once the row verifies, the snapshot is the server's keyring: Bob is not in it
		server.table('user_storage').set(keyringRow, good);
		const file = await exportFile();
		expect(Object.keys(file.keyring!.entries)).toEqual([persona]);
		// and restoring that file leaves Bob detached, his tombstone as it was
		const { merge } = await restoreOn('Alice third', file);
		expect(merge).toMatchObject({ state: 'merged', restored: [], kept: [persona], skipped: [] });
		const record = await keyringRecord();
		expect(liveEntries(record)).toEqual([persona]);
		expect(record.detached?.[B.hash]).toEqual(tombstone);
	});
});

describe('a restore whose card cannot be published yet', () => {
	it('keeps the snapshot in the account\'s vault, and merges it once after the app restarts and the account signs in', async () => {
		const { A, B, persona } = await world();
		const file = await exportFile();
		const keyringRow = await keyringRowOf(A.hash);
		const uuid = server.table('user_storage').get(keyringRow)!.uuid;
		server.table('user_storage').delete(keyringRow);
		const postsBefore = server.posts.length;
		const keyringWrites = () => server.posts.slice(postsBefore).filter((p) => p.relation === 'user_storage' && (p.row as { uuid?: string }).uuid === uuid && p.result?.status === 'ok').length;
		// the server lost Alice's card too, and the import's card does not go out: the restore ends card-deferred, with no session
		const cardKey = [...server.table('user_cards')].find(([, r]) => r.user_hash === A.hash)![0];
		server.table('user_cards').delete(cardKey);
		cardsDown = true;
		const device = newClient('Alice new');
		await startApp(device);
		const result = await device.app.store.importBackup(copy(file), { lock: 'legacy', keyringSnapshot: copy(file.keyring) } as never);
		expect(result).toMatchObject({ status: 'card-deferred' });
		device.hash = A.hash;
		// the app restarts and the sign-in is deferred again: still nothing merged
		await startApp(device);
		await expect(device.app.store.login(A.hash)).rejects.toThrow();
		expect(server.table('user_storage').has(keyringRow)).toBe(false);
		// it restarts once more, the card goes out, and the sign-in merges what the import kept
		cardsDown = false;
		await startApp(device);
		// the stored card write waits out its backoff: sign in once it is due (as userCardBootstrap.test.ts does)
		const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000);
		try {
			await device.app.store.login(A.hash);
		} finally {
			clock.mockRestore();
		}
		const merge = await (await em()).keyringSnapshotSettled();
		expect(merge.state).toBe('merged');
		expect([...merge.restored!].sort()).toEqual([B.hash, persona].sort());
		expect(liveEntries(await keyringRecord())).toEqual([B.hash, persona].sort());
		expect(keyringWrites()).toBe(1);
		// later sign-ins have nothing left to merge, and write nothing
		expect(await signInMerge(device)).toMatchObject({ state: 'none' });
		await new Promise((r) => setTimeout(r, 500));
		expect(keyringWrites()).toBe(1);
	});
});

describe('a snapshot merge stopped part way, then run again', () => {
	it('waits while the server\'s keyring does not verify, writes nothing over it, and merges at the next sign-in', async () => {
		const { A, B, persona } = await world();
		const file = await exportFile();
		const keyringRow = await keyringRowOf(A.hash);
		const bad = unverifiable(keyringRow);
		const { device, merge } = await restoreOn('Alice new', file);
		expect(merge).toMatchObject({ state: 'unavailable' });
		// an unverified keyring is not an empty one: nothing was written over it
		expect(server.table('user_storage').get(keyringRow)).toBe(bad);
		// the server then loses the row: the next sign-in writes the snapshot back
		server.table('user_storage').delete(keyringRow);
		expect(await signInMerge(device)).toMatchObject({ state: 'merged' });
		expect(liveEntries(await keyringRecord())).toEqual([B.hash, persona].sort());
	});

	it('sends a merge cut off in transit once, at the next sign-in, and writes nothing more after', async () => {
		const { A, B, persona } = await world();
		const file = await exportFile();
		const keyringRow = await keyringRowOf(A.hash);
		const uuid = server.table('user_storage').get(keyringRow)!.uuid;
		server.table('user_storage').delete(keyringRow);
		const postsBefore = server.posts.length;
		const keyringWrites = () => server.posts.slice(postsBefore).filter((p) => p.relation === 'user_storage' && (p.row as { uuid?: string }).uuid === uuid && p.result?.status === 'ok').length;
		writesDown = true;
		const { device, merge } = await restoreOn('Alice new', file);
		expect(merge).toMatchObject({ state: 'pending' });
		expect(server.table('user_storage').has(keyringRow)).toBe(false);
		writesDown = false;
		// at the next sign-in the queued write goes out; the merge does not send it again
		const second = await signInMerge(device);
		expect(['merged', 'pending']).toContain(second.state);
		expect(second.restored ?? []).toEqual([]);
		await vi.waitFor(async () => expect(liveEntries(await keyringRecord())).toEqual([B.hash, persona].sort()), { timeout: 30_000, interval: 100 });
		// the merge reached the server as one write, however many runs saw it waiting
		expect(keyringWrites()).toBe(1);
		// the row can show on the server before this device's outbox is done with the write (accepted,
		// then reconciled, then resolved); a merge run meanwhile still finds it queued and waits again
		await vi.waitFor(async () => expect((await device.app.outbox.pendingEntries(device.hash))
			.filter((e) => JSON.stringify(e.mutations).includes(uuid as string))).toEqual([]), { timeout: 30_000, interval: 100 });
		// a later sign-in finds every entry on the server, clears what it kept, and writes nothing
		const rows = JSON.stringify(storageRows(A.hash));
		const third = await signInMerge(device);
		expect(third.restored ?? []).toEqual([]);
		expect(await signInMerge(device)).toMatchObject({ state: 'none' });
		await new Promise((r) => setTimeout(r, 500));
		expect(JSON.stringify(storageRows(A.hash))).toBe(rows);
		expect(keyringWrites()).toBe(1);
	});

	it('does not undo a detach that lands between the attempts', async () => {
		const { A, B, persona } = await world();
		const file = await exportFile();
		const keyringRow = await keyringRowOf(A.hash);
		const good = server.table('user_storage').get(keyringRow)!;
		unverifiable(keyringRow);
		const { device, merge } = await restoreOn('Alice new', file);
		expect(merge).toMatchObject({ state: 'unavailable' });
		server.table('user_storage').set(keyringRow, good);
		// the row reads again, and Alice's first device detaches Bob before this one signs in again
		await startApp(A);
		await A.app.store.login(A.hash);
		await (await em()).detachKeyringAccount(B.hash);
		const tombstone = (await keyringRecord()).detached?.[B.hash];
		expect(tombstone).toBeTruthy();
		const merge2 = await signInMerge(device);
		expect(merge2).toMatchObject({ state: 'merged', restored: [], kept: [persona] });
		expect(merge2.skipped).toEqual([{ userHash: B.hash, reason: 'detached' }]);
		const record = await keyringRecord();
		expect(liveEntries(record)).toEqual([persona]);
		expect(record.detached?.[B.hash]).toEqual(tombstone);
		// and once more: nothing left to merge, nothing written
		const rows = JSON.stringify(storageRows(A.hash));
		expect(await signInMerge(device)).toMatchObject({ state: 'none' });
		expect(JSON.stringify(storageRows(A.hash))).toBe(rows);
	});
});

/** Breaks the signature of the storage row `key` on the server; returns the broken row. */
const unverifiable = (key: string) => {
	const row = server.table('user_storage').get(key)!;
	const sign = row.sign_b64 as string;
	const bad = { ...row, sign_b64: (sign[0] === 'A' ? 'B' : 'A') + sign.slice(1) };
	server.table('user_storage').set(key, bad);
	return bad;
};

/** `device`'s master signing in again; what the snapshot merge then settled on. */
const signInMerge = async (device: Client) => {
	await startApp(device);
	await device.app.store.login(device.hash);
	return (await em()).keyringSnapshotSettled();
};
