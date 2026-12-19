// @vitest-environment jsdom
// An added account opened offline (task-subaccounts-client.md § Added
// accounts): the master's vault keeps, beside its keyring copy, the cards this
// server confirmed for its added accounts. When the live card check cannot be
// completed, a confirmed card — checked again, and its keys matched to the
// keyring entry — stands in for it; nothing is published or marked accepted,
// and the account's writes wait until the normal check passes on reconnect.
// A live answer that the card is missing, deleted or invalid ends that, and
// is remembered.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import type { BackupContents } from '@/lib/backupContents';

const { server, net, register, startApp, stopAll, newClient, goOnline } = harness;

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
type Manager = {
	masterUserHash: string | null;
	loadSlotJson(name: string, opts?: { strict?: boolean }): Promise<Record_ | null>;
	saveSlotJson(name: string, patch: unknown): Promise<{ status: string }>;
	keyringCopySettled(): Promise<{ state: string; restored?: number }>;
	identityCardSettled(): Promise<{ state: string; reason?: string }>;
	identityCardState(): { userHash: string | null; state: string; reason?: string };
	leftIdentities(): { userHash: string; pendingWrites: number | null }[];
	unsentWriteCount(): Promise<number>;
	listKeyring(): Promise<{ state: string; accounts: { userHash: string }[] }>;
	detachKeyringAccount(userHash: string): Promise<unknown>;
	createPersona(name: string): Promise<{ userHash: string }>;
};
const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance() as unknown as Manager;
const keyringStore = async () => (await import('@/store/keyring.store')).useKeyringStore();
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const backupOf = async (client: Client) => copy(await client.app.store.exportBackup()) as BackupContents;

const vaultOf = (client: Client, userHash = client.hash) => {
	const card = ((client.vault.raw.get('pq-vaults-registry') ?? []) as Array<{ user_hash: string; vaultId: string }>).find((c) => c.user_hash === userHash)!;
	return client.vault.vaults.get(card.vaultId)!;
};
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


type Proofs = {
	owner: string;
	cards?: Record<string, { origin: string; row: Record<string, unknown>; confirmed_at: number } | undefined>;
	refused?: Record<string, { origin: string; reason: string; at: number } | undefined>;
};
const proofsOf = async (client: Client): Promise<Proofs | null> => {
	const text = await vaultOf(client).get('keyring_cards');
	return typeof text === 'string' ? JSON.parse(text) as Proofs : null;
};
const setProofs = (client: Client, proofs: Proofs) => vaultOf(client).set('keyring_cards', JSON.stringify(proofs));
const here = () => new URL('/', location.origin).origin;
const b64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));

/**
 * A card signed by Bob's key, newer than the server's: deleted, or carrying
 * `others`' encryption and contact keys (a valid card, but not the keys of
 * Bob's keyring entry).
 */
const bobSigned = async (backupB: BackupContents, { deleted = false, others = null as BackupContents | null } = {}) => {
	const { signedUserCard } = await import('@buckitup/pq-client/identity');
	const id = backupB.identity as unknown as Record<string, string>;
	const keys = backupB.keys as unknown as Record<string, string>;
	const pkeys = (others?.identity ?? backupB.identity) as unknown as Record<string, string>;
	const live = server.table('user_cards').get(id.user_hash)!;
	return signedUserCard(
		{ signSkey: b64(keys.sign_skey), signPkey: b64(id.sign_pkey), cryptPkey: b64(pkeys.crypt_pkey), contactPkey: b64(pkeys.contact_pkey) },
		{ name: id.name, ownerTimestamp: Number(live.owner_timestamp) + 1, deleted },
	);
};
/** Bob's card reads fail as with no connection, the rest of the server answering. */
const cardReadsDown = (userHash: string) => {
	const route = server.route!;
	server.route = async (url, ...rest) => {
		if (url.includes('table=user_cards') && decodeURIComponent(url).includes(userHash)) throw new TypeError('Failed to fetch');
		return route(url, ...rest);
	};
	return () => { server.route = route; };
};
const cardPosts = (from: number, userHash: string) => server.posts.slice(from).filter((p) => p.relation === 'user_cards' && p.row.user_hash === userHash);
/** A write by the active identity Bob, queued while offline. */
const bobWrites = async () => (await em()).saveSlotJson(KEYRING_SLOT, {
	$keyed: ['entries'], entries: { ['u_' + 'f'.repeat(128)]: null },
});
const bobRows = (userHash: string) => storageRows(userHash).length;

describe('an added account opened offline from a card this server confirmed', () => {
	it('opens Bob after an offline reload though he was never opened on this device, publishing nothing', async () => {
		const { A, B } = await world();
		const proofs = await proofsOf(A);
		expect(proofs?.owner).toBe(A.hash);
		expect(proofs?.cards?.[B.hash]).toMatchObject({ origin: here(), row: { user_hash: B.hash } });

		net.mode = 'offline';
		expect(await signIn(A)).toMatchObject({ state: 'unavailable' });
		const posts = server.posts.length;
		await A.app.store.activateKeyringAccount(B.hash);
		expect(A.app.store.currentUserHash).toBe(B.hash);
		expect(server.posts.length).toBe(posts);
		const { readAcceptedBase } = await import('@/lib/data/acceptedSnapshot');
		expect((await readAcceptedBase('user_cards', B.hash, B.hash)).kind).toBe('missing');
	});

	it('refuses without a proof: an entry added from a backup while Bob\'s card could not be read', async () => {
		const B = newClient('Bob');
		await register(B);
		const backupB = await backupOf(B);
		const A = newClient('Alice');
		await register(A);
		const restore = cardReadsDown(B.hash);
		await (await keyringStore()).addFromBackup(copy(backupB));
		expect(await signIn(A)).toMatchObject({ state: 'complete' });
		expect((await proofsOf(A))?.cards?.[B.hash]).toBeUndefined();
		restore();
		net.mode = 'offline';
		expect(await signIn(A)).toMatchObject({ state: 'unavailable' });
		await expect(A.app.store.activateKeyringAccount(B.hash)).rejects.toMatchObject({ name: 'CardAuthoringBlockedError', reason: 'shape_unavailable' });
		expect(A.app.store.currentUserHash).toBe(A.hash);
	});

	type World = Awaited<ReturnType<typeof world>>;
	it.each([
		['confirmed by another server', (p: Proofs, w: World) => { p.cards![w.B.hash]!.origin = 'https://elsewhere.example'; }],
		['kept for another master', (p: Proofs) => { p.owner = 'u_' + '1'.repeat(128); }],
		['whose signature does not verify', (p: Proofs, w: World) => {
			const row = p.cards![w.B.hash]!.row;
			row.name = String(row.name) + '!';
		}],
		['signed by Bob but with other keys than his keyring entry', async (p: Proofs, w: World) => {
			p.cards![w.B.hash]!.row = { ...await bobSigned(w.backupB, { others: w.backupA }) } as Record<string, unknown>;
		}],
	])('refuses a cached card %s', async (_, alter) => {
		const w = await world();
		const { A, B } = w;
		const proofs = (await proofsOf(A))!;
		await alter(proofs, w);
		net.mode = 'offline';
		expect(await signIn(A)).toMatchObject({ state: 'unavailable' });
		await setProofs(A, proofs);
		await expect(A.app.store.activateKeyringAccount(B.hash)).rejects.toMatchObject({ name: 'CardAuthoringBlockedError', reason: 'shape_unavailable' });
		expect(A.app.store.currentUserHash).toBe(A.hash);
	});

	it('remembers a live answer that Bob\'s card is gone, and stops falling back until the server confirms it again', async () => {
		const { A, B } = await world();
		const card = server.table('user_cards').get(B.hash)!;
		server.table('user_cards').delete(B.hash);
		expect(await signIn(A)).toMatchObject({ state: 'complete' });
		const proofs = await proofsOf(A);
		expect(proofs?.cards?.[B.hash]).toBeUndefined();
		expect(proofs?.refused?.[B.hash]).toMatchObject({ origin: here(), reason: 'missing' });

		net.mode = 'offline';
		expect(await signIn(A)).toMatchObject({ state: 'unavailable' });
		await expect(A.app.store.activateKeyringAccount(B.hash)).rejects.toMatchObject({ reason: 'shape_unavailable' });

		net.mode = 'online';
		server.table('user_cards').set(B.hash, card);
		expect(await signIn(A)).toMatchObject({ state: 'complete' });
		const again = await proofsOf(A);
		expect(again?.refused?.[B.hash]).toBeUndefined();
		expect(again?.cards?.[B.hash]).toMatchObject({ origin: here() });
	});
});

describe('back online after opening Bob offline', () => {
	// Bob opened offline; then the server answers again, all but Bob's card, so
	// the reconnect check cannot complete yet; Bob writes meanwhile.
	const offlineBob = async () => {
		const w = await world();
		net.mode = 'offline';
		await signIn(w.A);
		await w.A.app.store.activateKeyringAccount(w.B.hash);
		const cardReadsUp = cardReadsDown(w.B.hash);
		const rowsBefore = bobRows(w.B.hash);
		goOnline();
		window.dispatchEvent(new Event('online'));
		const posts = server.posts.length;
		const saved = await bobWrites();
		expect(saved.status).toBe('queued');
		expect(await (await em()).unsentWriteCount()).toBeGreaterThan(0);
		await new Promise((r) => setTimeout(r, 1500));
		// the server answers, but Bob's card cannot be read: nothing of Bob's is sent
		expect(server.posts.slice(posts).filter((p) => p.row.user_hash === w.B.hash)).toEqual([]);
		expect(bobRows(w.B.hash)).toBe(rowsBefore);
		return { ...w, cardReadsUp, posts, rowsBefore };
	};

	it('holds Bob\'s queued writes until the card check passes, then sends them', async () => {
		const { A, B, cardReadsUp, posts, rowsBefore } = await offlineBob();
		cardReadsUp();
		window.dispatchEvent(new Event('online'));
		expect(await (await em()).identityCardSettled()).toMatchObject({ state: 'confirmed' });
		await vi.waitFor(() => expect(bobRows(B.hash)).toBeGreaterThan(rowsBefore), { timeout: 30_000, interval: 50 });
		expect(cardPosts(posts, B.hash)).toEqual([]);
		expect(A.app.store.currentUserHash).toBe(B.hash);
	});

	it('stops them when the card was deleted meanwhile, keeps them on the device, and falls back no more', async () => {
		const { A, B, backupB, cardReadsUp, posts, rowsBefore } = await offlineBob();
		server.table('user_cards').set(B.hash, await bobSigned(backupB, { deleted: true }));
		cardReadsUp();
		window.dispatchEvent(new Event('online'));
		expect(await (await em()).identityCardSettled()).toMatchObject({ state: 'refused', reason: 'deleted' });
		await new Promise((r) => setTimeout(r, 1500));
		expect(server.posts.slice(posts).filter((p) => p.row.user_hash === B.hash)).toEqual([]);
		expect(bobRows(B.hash)).toBe(rowsBefore);
		expect(await (await em()).unsentWriteCount()).toBeGreaterThan(0);
		expect((await proofsOf(A))?.refused?.[B.hash]).toMatchObject({ reason: 'deleted' });

		await A.app.store.returnToMaster();
		net.mode = 'offline';
		await expect(A.app.store.activateKeyringAccount(B.hash)).rejects.toMatchObject({ reason: 'shape_unavailable' });
	});
});

/** Everything the server holds of `userHash`'s, and of the master's keyring rows, as JSON. */
const serverState = (userHash: string, master: string) => JSON.stringify({
	card: server.table('user_cards').get(userHash) ?? null,
	rows: storageRows(userHash),
	master: storageRows(master),
});

describe('opening a previously confirmed added account online', () => {
	type World = Awaited<ReturnType<typeof world>>;
	it.each([
		['missing', 'no card', async (w: World) => { server.table('user_cards').delete(w.B.hash); }],
		['deleted', 'a deleted card', async (w: World) => { server.table('user_cards').set(w.B.hash, await bobSigned(w.backupB, { deleted: true })); }],
		['invalid', 'a card of other keys', async (w: World) => { server.table('user_cards').set(w.B.hash, await bobSigned(w.backupB, { others: w.backupA })); }],
	])('is refused before anything opens or is written when the server now holds %s (%s)', async (reason, _, change) => {
		const w = await world();
		const { A, B } = w;
		expect((await proofsOf(A))?.cards?.[B.hash]).toBeTruthy();
		await change(w);
		const before = serverState(B.hash, A.hash);
		const posts = server.posts.length;
		await expect(A.app.store.activateKeyringAccount(B.hash)).rejects.toMatchObject({ name: 'KeyringRefusedError', code: 'card' });
		expect(A.app.store.currentUserHash).toBe(A.hash);
		await new Promise((r) => setTimeout(r, 1000));
		// zero writes: no card, no storage row, no keyring change, nothing posted for Bob
		expect(serverState(B.hash, A.hash)).toBe(before);
		expect(server.posts.slice(posts).filter((p) => p.row.user_hash === B.hash)).toEqual([]);
		const proofs = await proofsOf(A);
		expect(proofs?.cards?.[B.hash]).toBeUndefined();
		expect(proofs?.refused?.[B.hash]).toMatchObject({ origin: here(), reason });
		// and no offline fallback either, after an offline reload
		net.mode = 'offline';
		expect(await signIn(A)).toMatchObject({ state: 'unavailable' });
		await expect(A.app.store.activateKeyringAccount(B.hash)).rejects.toMatchObject({ reason: 'shape_unavailable' });
	});

	it('still refuses after a sign-in in between has recorded the card gone', async () => {
		const { A, B } = await world();
		server.table('user_cards').delete(B.hash);
		expect(await signIn(A)).toMatchObject({ state: 'complete' });
		expect((await proofsOf(A))?.cards?.[B.hash]).toBeUndefined();
		const posts = server.posts.length;
		await expect(A.app.store.activateKeyringAccount(B.hash)).rejects.toMatchObject({ name: 'KeyringRefusedError', code: 'card' });
		expect(server.posts.slice(posts).filter((p) => p.row.user_hash === B.hash)).toEqual([]);
		expect(server.table('user_cards').has(B.hash)).toBe(false);
	});

	it('refreshes the proof when the server confirms the card, and opens Bob', async () => {
		const { A, B } = await world();
		const first = (await proofsOf(A))!.cards![B.hash]!;
		await new Promise((r) => setTimeout(r, 1100));
		await A.app.store.activateKeyringAccount(B.hash);
		expect(A.app.store.currentUserHash).toBe(B.hash);
		const again = (await proofsOf(A))!.cards![B.hash]!;
		expect(again.confirmed_at).toBeGreaterThan(first.confirmed_at);
	});

	it('opens Bob when his card cannot be read just now, keeping the proof as it was', async () => {
		const { A, B } = await world();
		const kept = (await proofsOf(A))!.cards![B.hash];
		const up = cardReadsDown(B.hash);
		await A.app.store.activateKeyringAccount(B.hash);
		up();
		expect(A.app.store.currentUserHash).toBe(B.hash);
		const proofs = await proofsOf(A);
		expect(proofs?.cards?.[B.hash]).toEqual(kept);
		expect(proofs?.refused?.[B.hash]).toBeUndefined();
	});

	it('keeps the publish flow of an account that never had a card on this server', async () => {
		const B = newClient('Bob');
		await register(B);
		const backupB = await backupOf(B);
		server.table('user_cards').delete(B.hash);
		const A = newClient('Alice');
		await register(A);
		await (await keyringStore()).addFromBackup(copy(backupB));
		expect(await signIn(A)).toMatchObject({ state: 'complete' });
		expect((await proofsOf(A))?.cards?.[B.hash]).toBeUndefined();
		await A.app.store.activateKeyringAccount(B.hash);
		expect(A.app.store.currentUserHash).toBe(B.hash);
		await vi.waitFor(() => expect(server.table('user_cards').get(B.hash)).toMatchObject({ user_hash: B.hash }), { timeout: 30_000, interval: 50 });
	});
});

describe('a refused reconnect in the account\'s sync status', () => {
	const offlineRefused = async () => {
		const w = await world();
		const card = server.table('user_cards').get(w.B.hash)!;
		net.mode = 'offline';
		await signIn(w.A);
		await w.A.app.store.activateKeyringAccount(w.B.hash);
		const rowsBefore = bobRows(w.B.hash);
		const cardReadsUp = cardReadsDown(w.B.hash);
		goOnline();
		window.dispatchEvent(new Event('online'));
		expect((await bobWrites()).status).toBe('queued');
		server.table('user_cards').set(w.B.hash, await bobSigned(w.backupB, { deleted: true }));
		cardReadsUp();
		window.dispatchEvent(new Event('online'));
		expect(await (await em()).identityCardSettled()).toMatchObject({ state: 'refused', reason: 'deleted' });
		return { ...w, card, rowsBefore };
	};
	const statusOf = async (userHash: string) => {
		const { useAccountSyncStatus } = await import('@/composables/useAccountSyncStatus');
		const SyncStatus = (await import('@/components/SyncStatus.vue')).default;
		const { mount } = await import('@vue/test-utils');
		const { effectScope, defineComponent, h } = await import('vue');
		const scope = effectScope();
		const state = scope.run(() => useAccountSyncStatus(() => userHash, () => true))!;
		const w = mount(defineComponent({ render: () => h(SyncStatus, { state: state.value }) }));
		return { state, text: () => w.find('.status-text').text(), stop: () => { w.unmount(); scope.stop(); } };
	};

	it('says why sending is paused and that the changes are kept on this device', async () => {
		const { B } = await offlineRefused();
		const status = await statusOf(B.hash);
		await vi.waitFor(() => expect(status.state.value).toBe('card_deleted'));
		expect(status.text()).toBe('Sending paused: this account\'s card was deleted on the server. Your changes are kept on this device.');
		status.stop();
	});

	it('sends the changes once a later check of the same session confirms the card, and clears the status', async () => {
		const { A, B, card, rowsBefore } = await offlineRefused();
		const status = await statusOf(B.hash);
		await vi.waitFor(() => expect(status.state.value).toBe('card_deleted'));
		server.table('user_cards').set(B.hash, card);
		window.dispatchEvent(new Event('online'));
		await vi.waitFor(async () => expect((await em()).identityCardState()).toMatchObject({ userHash: B.hash, state: 'confirmed' }), { timeout: 30_000, interval: 50 });
		await vi.waitFor(() => expect(bobRows(B.hash)).toBeGreaterThan(rowsBefore), { timeout: 30_000, interval: 50 });
		await vi.waitFor(() => expect(status.state.value).not.toMatch(/^card_/));
		expect(A.app.store.currentUserHash).toBe(B.hash);
		status.stop();
	});

	it('ends with the session: the status clears, a check from the next session releases nothing, and the changes stay on the device', async () => {
		const { A, B, card, rowsBefore } = await offlineRefused();
		const status = await statusOf(B.hash);
		await vi.waitFor(() => expect(status.state.value).toBe('card_deleted'));
		await A.app.store.returnToMaster();
		await vi.waitFor(() => expect(status.state.value).not.toMatch(/^card_/));
		expect((await em()).leftIdentities().find((l) => l.userHash === B.hash)?.pendingWrites).toBeGreaterThan(0);
		server.table('user_cards').set(B.hash, card);
		window.dispatchEvent(new Event('online'));
		await new Promise((r) => setTimeout(r, 1500));
		expect(bobRows(B.hash)).toBe(rowsBefore);
		// opened again online, the card confirmed: the kept changes go out
		await A.app.store.activateKeyringAccount(B.hash);
		await vi.waitFor(() => expect(bobRows(B.hash)).toBeGreaterThan(rowsBefore), { timeout: 30_000, interval: 50 });
		status.stop();
	});
});
