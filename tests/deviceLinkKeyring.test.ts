// @vitest-environment jsdom
// Adding an account by device link (task-subaccounts-client.md § Adding an
// account, 2; § Device link across servers). The receiving screen runs in
// keyring mode with the real stores on the fake server; the test plays the
// sending app with the SDK's own handshake over a relay that records who
// joined where. The account goes through the keyring's checked path, and the
// sender hears `done` only once the entry is saved on this device.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import {
	parseInvite, acceptOffer, sealPayload, signCommand, verifyCommand, encodeBytes, decodeBytes, type LinkSession,
} from '@buckitup/pq-client/deviceLink';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import type { BackupContents } from '@/lib/backupContents';

const { server, net, register, startApp, stopAll, newClient } = harness;

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
// The build constant naming this app's server (vite.config.js); a localhost one an invite may name.
(globalThis as { API_URL?: string }).API_URL = 'http://localhost:3000';

type Handlers = { onMessage?: (data: unknown, from: string) => void; onJoin?: () => void; onClose?: () => void };
/** One room the screen joined: what was sent in it, and whether it was closed. */
type JoinedRoom = { url: string; roomId: string; sent: unknown[]; closed: boolean; handlers: Handlers };
const relay = vi.hoisted(() => ({
	joins: [] as { url: string; roomId: string }[],
	rooms: [] as JoinedRoom[],
	sent: [] as unknown[],
	handlers: {} as Handlers,
	closed: 0,
}));
vi.mock('@/lib/deviceLink/room', () => ({
	roomSocketUrl: (base: string) => `ws-for:${base}`,
	joinRoom: async (url: string, roomId: string) => {
		relay.joins.push({ url, roomId });
		const h: Handlers = {};
		const joined: JoinedRoom = { url, roomId, sent: [], closed: false, handlers: h };
		relay.rooms.push(joined);
		relay.handlers = h;
		return {
			send: (data: unknown) => { relay.sent.push(data); joined.sent.push(data); },
			onMessage: (f: Handlers['onMessage']) => (h.onMessage = f),
			onJoin: (f: Handlers['onJoin']) => (h.onJoin = f),
			onLeave: () => {},
			onClose: (f: Handlers['onClose']) => (h.onClose = f),
			close: () => { relay.closed++; joined.closed = true; },
		};
	},
}));
// Opening a sealed payload, held when a test arms it; the SDK's own runs once released.
type UnsealHold = { reached: boolean; release: () => void; wait: Promise<void> };
const unsealGate = vi.hoisted(() => ({ hold: null as UnsealHold | null }));
vi.mock('@buckitup/pq-client/deviceLink', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@buckitup/pq-client/deviceLink')>();
	return {
		...actual,
		unsealPayload: async (key: Uint8Array, sealed: string) => {
			const hold = unsealGate.hold;
			// the key is read now, as the real one does before its first await
			const copyOfKey = key.slice();
			if (hold) {
				unsealGate.hold = null;
				hold.reached = true;
				await hold.wait;
			}
			return actual.unsealPayload(copyOfKey, sealed);
		},
	};
});
const holdUnseal = (): UnsealHold => {
	let release!: () => void;
	const wait = new Promise<void>((resolve) => { release = resolve; });
	const hold: UnsealHold = { reached: false, release, wait };
	unsealGate.hold = hold;
	return hold;
};
const clipboard = vi.hoisted(() => ({ text: '' }));
vi.mock('@/utils/copyToClipboard', () => ({ default: (text: string) => { clipboard.text = text; } }));
vi.mock('qrcode', () => ({ default: { toCanvas: () => {} } }));
vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('vue-router', () => ({ useRoute: () => ({ params: {}, query: {} }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const OWNER = 'u_' + 'e'.repeat(128);
const FAR = 'https://partner.example';

const em = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance();
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const keyringAccounts = async () => (await (await em()).listKeyring()).accounts as { userHash: string; server: string; damaged?: string }[];

const backupOf = async (name: string): Promise<{ client: Client; backup: BackupContents }> => {
	const client = newClient(name);
	await register(client);
	return { client, backup: copy(await client.app.store.exportBackup()) as BackupContents };
};

let A: Client;
let B: Client;
let backupB: BackupContents;

beforeEach(async () => {
	server.reset();
	net.mode = 'online';
	server.route = (url) => {
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: { user_hash: OWNER } });
		// a one-shot read of storage rows by address, as the set walk reads another account's slots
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
	({ client: B, backup: backupB } = await backupOf('Bob'));
	A = newClient('Alice');
	await register(A);
	relay.joins = [];
	relay.rooms = [];
	relay.sent = [];
	relay.handlers = {};
	relay.closed = 0;
	unsealGate.hold = null;
	clipboard.text = '';
});
afterEach(() => stopAll());

type Screen = { w: VueWrapper; svc: { $swal: { fire: ReturnType<typeof vi.fn> }; $mitt: { emit: ReturnType<typeof vi.fn> } } };

/** The receiving screen in keyring mode, as Add account → Show a code opens it. */
const openReceiver = async (mode: 'keyring' | null = 'keyring'): Promise<Screen> => {
	const { default: Modal_Link_Device } = await import('@/components/modal/views/Modal_Link_Device.vue');
	const svc = { $swal: { fire: vi.fn(async () => ({})) }, $mitt: { emit: vi.fn() }, $router: { replace: vi.fn() } };
	const w = mount(Modal_Link_Device, { props: { inputData: mode ? { id: 'keyring_link_device', mode } : {} }, global: { provide: svc } });
	await flushPromises();
	return { w, svc };
};

/** The code the screen shows, as its Copy button gives it. */
const shownCode = async ({ w }: Screen) => {
	await vi.waitFor(() => expect(w.findAll('button').some((b) => b.text().startsWith('Copy code'))).toBe(true));
	await w.findAll('button').find((b) => b.text().startsWith('Copy code'))!.trigger('click');
	return clipboard.text;
};

/** The sending app: reads the code, answers the offer, and the person confirms the codes on the receiver. */
const connect = async (screen: Screen): Promise<LinkSession> => {
	const invite = parseInvite(await shownCode(screen));
	const offer = await vi.waitFor(() => {
		// the offer of the room the screen is in now
		const sent = relay.rooms.at(-1)?.sent.find((m) => (m as { kind?: string }).kind === 'offer') as { kemPublicKey: string } | undefined;
		expect(sent).toBeDefined();
		return sent!;
	});
	const session = acceptOffer(invite, decodeBytes(offer.kemPublicKey));
	relay.handlers.onMessage!({ kind: 'accept', cipherText: encodeBytes(session.cipherText) }, 'sender');
	await flushPromises();
	await screen.w.findAll('button').find((b) => b.text() === 'The codes match')!.trigger('click');
	return session;
};

/** The sender's sealed backup: what Modal_Link_Approve sends, `server` included. */
const sendBackup = async (session: LinkSession, payload: unknown) => {
	const sealed = await sealPayload(session.key, typeof payload === 'string' ? payload : JSON.stringify(payload));
	relay.handlers.onMessage!(signCommand(session, { kind: 'backup', sealed }), 'sender');
	await flushPromises();
};

const addOnReceiver = async ({ w }: Screen) => {
	await vi.waitFor(() => expect(w.find('[data-test="link-keyring-add"]').exists()).toBe(true));
	await w.get('[data-test="link-keyring-add"]').trigger('click');
};

/** What the receiver said to the sender, verified as the sender verifies it. */
const commands = (session: LinkSession) => relay.sent
	.map((m) => verifyCommand(session, m))
	.filter((c): c is NonNullable<typeof c> => !!c)
	.map((c) => c.kind);

describe('adding an account by device link', () => {
	it('shows a code naming this app\'s relay, and adds the account with its own server, through the keyring', async () => {
		const screen = await openReceiver();
		const code = await shownCode(screen);
		expect(code).toMatch(/@http:\/\/localhost:3000$/);
		// the receiver is on its own relay
		expect(relay.joins).toHaveLength(1);
		const session = await connect(screen);
		await sendBackup(session, { ...copy(backupB), server: FAR });
		await addOnReceiver(screen);

		await vi.waitFor(() => expect(commands(session)).toEqual(['done']), { timeout: 30_000, interval: 50 });
		expect(await keyringAccounts()).toEqual([expect.objectContaining({ userHash: B.hash, server: FAR })]);
		// the room is gone and the screen closed
		expect(relay.closed).toBeGreaterThan(0);
		expect(screen.svc.$mitt.emit).toHaveBeenCalledWith('modal::close');
		// nothing asked for a passkey: the session stays the master's
		expect(A.app.store.currentUserHash).toBe(A.hash);
	});

	it('takes an account a sender sends without a server as one of this server', async () => {
		const screen = await openReceiver();
		const session = await connect(screen);
		await sendBackup(session, copy(backupB));
		await addOnReceiver(screen);
		await vi.waitFor(() => expect(commands(session)).toEqual(['done']), { timeout: 30_000, interval: 50 });
		expect((await keyringAccounts())[0].server).toBe('http://localhost:3000');
	});

	it('acknowledges only once the entry is saved on this device', async () => {
		const screen = await openReceiver();
		const session = await connect(screen);
		await sendBackup(session, { ...copy(backupB), server: FAR });
		// the keyring write waits on the account record, whose shape is still connecting
		server.freeze('user_storage');
		await addOnReceiver(screen);
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(commands(session)).toEqual([]);
		expect(relay.closed).toBe(0);

		server.thaw('user_storage');
		await vi.waitFor(() => expect(commands(session)).toEqual(['done']), { timeout: 30_000, interval: 50 });
		// by the time the sender hears done, the entry is there
		expect((await keyringAccounts()).map((a) => a.userHash)).toEqual([B.hash]);
	});

	it.each([
		['an account already added', async () => { await (await import('@/store/keyring.store')).useKeyringStore().addFromBackup(copy(backupB)); return copy(backupB); }, /already added/],
		['keys that are not the card\'s', async () => ({ identity: copy(backupB).identity, keys: { ...copy(backupB).keys, crypt_skey: copy(backupB).keys.sign_skey } }), /cannot be added/],
		['a payload that is no backup', async () => '{"hello":1}', /incomplete/],
		['a server that is not one', async () => ({ ...copy(backupB), server: 'javascript:alert(1)' }), /server/],
		['the master itself', async () => copy(await A.app.store.exportBackup()), /cannot be added to itself/],
		['an account the master reaches through another one', async () => {
			// Bob holds Carol; Alice holds Bob
			const { backup: backupC } = await backupOf('Carol');
			const keyring = async () => (await import('@/store/keyring.store')).useKeyringStore();
			await startApp(B);
			await B.app.store.login(B.hash);
			await (await keyring()).addFromBackup(copy(backupC));
			await startApp(A);
			await A.app.store.login(A.hash);
			await (await keyring()).addFromBackup(copy(backupB));
			return copy(backupC);
		}, /already in your set/],
	])('refuses %s: the sender hears abort, nothing is added, the room is closed', async (_, payloadOf, reason) => {
		const payload = await payloadOf();
		const before = (await keyringAccounts()).length;
		const screen = await openReceiver();
		const session = await connect(screen);
		await sendBackup(session, payload);
		await addOnReceiver(screen);
		await vi.waitFor(() => expect(commands(session)).toEqual(['abort']), { timeout: 30_000, interval: 50 });
		expect(screen.w.text()).toMatch(reason);
		expect(await keyringAccounts()).toHaveLength(before);
		expect(relay.closed).toBeGreaterThan(0);
		expect(screen.svc.$mitt.emit).not.toHaveBeenCalledWith('modal::close');
	});

	it.each([
		['the sender stops the link', (session: LinkSession) => relay.handlers.onMessage!(signCommand(session, { kind: 'abort' }), 'sender'), /stopped the link/],
		['the connection drops', () => relay.handlers.onClose!(), /connection dropped/],
	])('adds nothing when %s before the account is received, and closes the room', async (_, interrupt, reason) => {
		const screen = await openReceiver();
		const session = await connect(screen);
		interrupt(session);
		await flushPromises();
		expect(screen.w.text()).toMatch(reason);
		expect(relay.closed).toBeGreaterThan(0);
		// a backup that arrives after the end is heard by nothing
		await sendBackup(session, copy(backupB)).catch(() => {});
		expect(screen.w.find('[data-test="link-keyring-add"]').exists()).toBe(false);
		expect(await keyringAccounts()).toEqual([]);
		expect(commands(session)).toEqual([]);
	});

	it('writes nothing for a transfer that finishes after the master signed in again', async () => {
		const screen = await openReceiver();
		const session = await connect(screen);
		await sendBackup(session, copy(backupB));
		await A.app.store.logout();
		await A.app.store.login(A.hash);
		await addOnReceiver(screen);
		await vi.waitFor(() => expect(commands(session)).toEqual(['abort']), { timeout: 30_000, interval: 50 });
		expect(await keyringAccounts()).toEqual([]);
	});

	it('does not open while another identity is active: the keyring is the master\'s', async () => {
		const keyring = (await import('@/store/keyring.store')).useKeyringStore();
		await keyring.addFromBackup(copy(backupB));
		await keyring.activate(keyring.accounts[0]);
		const screen = await openReceiver();
		expect(screen.w.text()).toMatch(/account your passkey opens/);
		expect(relay.joins).toEqual([]);
	});
});

describe('a transfer that ends while its account is being opened', () => {
	it('comes to nothing: not saved, not acknowledged, the new room untouched; the next transfer goes through', async () => {
		const { client: C, backup: backupC } = await backupOf('Carol');
		await startApp(A);
		await A.app.store.login(A.hash);

		// the first transfer: Bob's account arrives, and opening it is held
		const screen = await openReceiver();
		const oldSession = await connect(screen);
		await sendBackup(oldSession, copy(backupB));
		const opening = holdUnseal();
		await addOnReceiver(screen);
		await vi.waitFor(() => expect(opening.reached).toBe(true), { timeout: 15_000, interval: 50 });

		// the connection drops, and the person starts again
		const oldRoom = relay.rooms[0];
		oldRoom.handlers.onClose!();
		await flushPromises();
		expect(screen.w.text()).toMatch(/connection dropped/);
		await screen.w.findAll('button').find((b) => b.text() === 'Try again')!.trigger('click');
		await flushPromises();
		expect(relay.rooms).toHaveLength(2);
		const newRoom = relay.rooms[1];
		const newSession = await connect(screen);

		// the first transfer's opening finishes now: its result belongs to nothing
		opening.release();
		await new Promise((resolve) => setTimeout(resolve, 500));
		await flushPromises();
		expect(await keyringAccounts()).toEqual([]);
		const said = (session: LinkSession, room: JoinedRoom) => room.sent.map((m) => verifyCommand(session, m)).filter(Boolean).map((c) => c!.kind);
		expect(said(newSession, newRoom)).toEqual([]);
		expect(said(oldSession, newRoom)).toEqual([]);
		expect(newRoom.closed).toBe(false);
		expect(screen.w.findAll('button').some((b) => b.text() === 'The codes match')).toBe(false);

		// the new transfer goes through as any does
		await sendBackup(newSession, { ...copy(backupC), server: FAR });
		await addOnReceiver(screen);
		await vi.waitFor(() => expect(said(newSession, newRoom)).toEqual(['done']), { timeout: 30_000, interval: 50 });
		expect((await keyringAccounts()).map((a) => a.userHash)).toEqual([C.hash]);
	});
});

describe('the code of an ordinary device link', () => {
	it('names no server, as before', async () => {
		const screen = await openReceiver(null);
		const code = await shownCode(screen);
		expect(code).not.toContain('@');
		expect(parseInvite(code).origin).toBeUndefined();
	});
});
