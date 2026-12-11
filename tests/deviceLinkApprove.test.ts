// @vitest-environment jsdom
// The device that has the account shows the code without its middle pair and
// sends only after the person types that pair from the new device.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils';
import {
	createOffer, encodeInvite, openOffer, verifyCommand, signCommand, encodeBytes, decodeBytes, unsealPayload,
	type LinkOffer, type LinkSession,
} from '@buckitup/pq-client/deviceLink';
import { splitSas } from '@/lib/deviceLink/sas';

(globalThis as { API_URL?: string }).API_URL = 'http://relay.test';

type Handler = (data: unknown, from: string) => void;
/** One room the screen joined: what it sent there, and whether it closed it. */
type RoomRecord = { url: string; sent: unknown[]; closed: boolean; onMessage: Handler | null };
// `sent` and `onMessage` follow the room joined last; `rooms` keeps each one apart.
const room = vi.hoisted(() => ({
	sent: [] as unknown[], urls: [] as string[], onMessage: null as null | ((data: unknown, from: string) => void),
	rooms: [] as RoomRecord[],
}));

vi.mock('@/lib/deviceLink/room', () => ({
	// which relay a code makes the screen join
	roomSocketUrl: (base: string) => `ws-for:${base}`,
	joinRoom: async (url: string) => {
		room.urls.push(url);
		const record: RoomRecord = { url, sent: [], closed: false, onMessage: null };
		room.rooms.push(record);
		return {
			send: (data: unknown) => { room.sent.push(data); record.sent.push(data); },
			onMessage: (h: Handler) => { room.onMessage = h; record.onMessage = h; },
			onJoin: () => {},
			onLeave: () => {},
			onClose: () => {},
			close: () => { record.closed = true; },
		};
	},
}));
// The account the screen sends, and the accounts the master's keyring holds (where each lives).
// `exportHeld`: when set, the next export waits on it instead of answering at once.
const accounts = vi.hoisted(() => ({
	active: 'u_alice', keyring: [] as { userHash: string; server: string }[],
	exportHeld: null as null | Promise<unknown>,
}));
vi.mock('@/store/userPQ.store', () => ({
	userPQStore: () => ({
		currentUser: { name: 'Alice', user_hash: accounts.active },
		exportBackup: async () => {
			const held = accounts.exportHeld;
			if (held) {
				accounts.exportHeld = null;
				return held;
			}
			return { version: 1, identity: { user_hash: accounts.active }, keys: {} };
		},
	}),
}));
vi.mock('@/store/keyring.store', () => ({
	useKeyringStore: () => ({ byHash: (hash: string) => accounts.keyring.find((a) => a.userHash === hash) ?? null }),
}));
vi.mock('qr-scanner', () => ({ default: class {} }));

const { default: Approve } = await import('@/components/modal/views/Modal_Link_Approve.vue');

enableAutoUnmount(afterEach);
afterEach(() => {
	room.sent.length = 0;
	room.urls.length = 0;
	room.onMessage = null;
	room.rooms.length = 0;
	accounts.active = 'u_alice';
	accounts.keyring = [];
	accounts.exportHeld = null;
});

/** Mount the screen, paste the new device's code and play the new device's offer. */
const reachConfirm = async (w = mount(Approve, { global: { provide: { $mitt: { emit: () => {} } } } }), origin?: string) => {
	const offer: LinkOffer = { ...createOffer(), ...(origin ? { origin } : {}) };
	room.sent.length = 0;
	await w.find('input').setValue(encodeInvite(offer));
	await w.findAll('button').find((b) => b.text() === 'Continue')!.trigger('click');
	await flushPromises();
	room.onMessage!({ kind: 'offer', kemPublicKey: encodeBytes(offer.kemPublicKey) }, 'new');
	await flushPromises();
	const accept = room.sent[0] as { kind: string; cipherText: string };
	expect(accept.kind).toBe('accept');
	const peer: LinkSession = openOffer(offer, decodeBytes(accept.cipherText));
	return { w, peer, middle: splitSas(peer.sas).middle };
};

const type = async (w: ReturnType<typeof mount>, digits: string) => {
	await w.find('[data-test="link-sas-digits"]').setValue(digits);
	await w.findAll('button').find((b) => b.text() === 'The codes match — send')!.trigger('click');
	await flushPromises();
};

const commands = (peer: LinkSession) =>
	room.sent.map((m) => verifyCommand(peer, m as never)).filter(Boolean).map((c) => (c as { kind: string }).kind);

const otherPair = (middle: string) => String((Number(middle) + 1) % 100).padStart(2, '0');

describe('device link: the sending device', () => {
	it('shows the code without its middle pair', async () => {
		const { w, peer } = await reachConfirm();
		const { head, tail } = splitSas(peer.sas);
		expect(w.find('[data-test="link-sas"]').text().replace(/\s/g, '')).toBe(head + tail);
	});

	it('sends the account once the middle digits are typed', async () => {
		const { w, peer, middle } = await reachConfirm();
		await type(w, middle);
		// Sealing runs in WebCrypto, past what flushPromises waits for.
		await vi.waitFor(() => expect(commands(peer)).toEqual(['backup']));
	});

	it('sends nothing for a wrong pair and lets the person retry', async () => {
		const { w, peer, middle } = await reachConfirm();
		await type(w, otherPair(middle));
		expect(commands(peer)).toEqual([]);
		expect(w.text()).toContain('These are not the middle digits');
		await type(w, middle);
		await vi.waitFor(() => expect(commands(peer)).toEqual(['backup']));
	});

	it('aborts the link on the third wrong pair', async () => {
		const { w, peer, middle } = await reachConfirm();
		for (let i = 0; i < 3; i++) await type(w, otherPair(middle));
		expect(commands(peer)).toEqual(['abort']);
		expect(w.text()).toContain('Nothing was sent');
	});

	it('gives the next link all its attempts after Start over', async () => {
		const first = await reachConfirm();
		for (let i = 0; i < 3; i++) await type(first.w, otherPair(first.middle));
		await first.w.findAll('button').find((b) => b.text() === 'Start over')!.trigger('click');
		const { w, peer, middle } = await reachConfirm(first.w);
		expect(w.text()).not.toContain('These are not the middle digits');
		await type(w, otherPair(middle));
		expect(commands(peer)).toEqual([]);
		await type(w, middle);
		await vi.waitFor(() => expect(commands(peer)).toEqual(['backup']));
	});
});

describe('device link: which relay, and which server', () => {
	it('joins this app\'s relay for a code that names no server, as before', async () => {
		await reachConfirm();
		expect(room.urls).toEqual(['ws-for:http://relay.test']);
	});

	it('joins the relay a code names: the app that showed it may be on another server', async () => {
		await reachConfirm(undefined, 'https://other.example');
		expect(room.urls).toEqual(['ws-for:https://other.example']);
	});

	it.each([
		['plain http', 'room.fp@http://evil.example'],
		['a path', 'room.fp@https://other.example/path'],
		['another scheme', 'room.fp@ftp://other.example'],
	])('refuses a code naming a server by %s, and joins nothing', async (_, code) => {
		const w = mount(Approve, { global: { provide: { $mitt: { emit: () => {} } } } });
		const realRoom = createOffer();
		await w.find('input').setValue(code.replace('room.fp', `${realRoom.room}.${realRoom.fingerprint}`));
		await w.findAll('button').find((b) => b.text() === 'Continue')!.trigger('click');
		await flushPromises();
		expect(w.text()).toContain('not an HTTPS address');
		expect(room.urls).toEqual([]);
	});

	it('seals the account\'s own server with it, apart from the relay it was sent through', async () => {
		const { w, peer, middle } = await reachConfirm(undefined, 'https://other.example');
		await type(w, middle);
		const backup = await vi.waitFor(() => {
			const sent = room.sent.map((m) => verifyCommand(peer, m as never)).find((c) => c?.kind === 'backup');
			expect(sent).toBeTruthy();
			return sent!;
		});
		const payload = JSON.parse(await unsealPayload(peer.key, backup.sealed!));
		expect(payload.server).toBe('http://relay.test');
		expect(payload.identity.user_hash).toBe('u_alice');
	});

	it('forwards an added account with the server it lives on, not the one it is open on, through the receiver\'s relay', async () => {
		// Bob lives on A; this app is B (relay.test), where Bob is an added account and the active identity
		accounts.active = 'u_bob';
		accounts.keyring = [{ userHash: 'u_bob', server: 'https://a.example' }];
		// the receiving app is C, and its code names C's relay
		const { w, peer, middle } = await reachConfirm(undefined, 'https://c.example');
		expect(room.urls).toEqual(['ws-for:https://c.example']);
		await type(w, middle);
		const backup = await vi.waitFor(() => {
			const sent = room.sent.map((m) => verifyCommand(peer, m as never)).find((c) => c?.kind === 'backup');
			expect(sent).toBeTruthy();
			return sent!;
		});
		const payload = JSON.parse(await unsealPayload(peer.key, backup.sealed!));
		expect(payload.identity.user_hash).toBe('u_bob');
		expect(payload.server).toBe('https://a.example');
	});
});

describe('device link: a send that ends after Start over', () => {
	it('leaves the new link alone when the old export fails late, and the new link still sends', async () => {
		// the first send's export is held until the test rejects it
		let rejectExport!: (e: Error) => void;
		accounts.exportHeld = new Promise((_, reject) => { rejectExport = reject; });
		const first = await reachConfirm();
		await type(first.w, first.middle);
		expect(first.w.text()).toContain('Sending');

		// the new device stops that link; the person starts over and links again
		room.rooms[0].onMessage!(signCommand(first.peer, { kind: 'abort' }), 'new');
		await flushPromises();
		expect(first.w.text()).toContain('stopped the link');
		expect(room.rooms[0].closed).toBe(true);
		await first.w.findAll('button').find((b) => b.text() === 'Start over')!.trigger('click');
		await flushPromises();
		const second = await reachConfirm(first.w);
		expect(room.rooms).toHaveLength(2);
		const secondRoom = room.rooms[1];
		const screenBefore = second.w.html();

		// the first send's export fails now
		rejectExport(new Error('the vault was locked meanwhile'));
		await flushPromises();
		await flushPromises();

		// nothing of it reached the second link: its room, its stage, its error
		expect(secondRoom.closed).toBe(false);
		expect(second.w.html()).toBe(screenBefore);
		expect(second.w.text()).not.toContain('could not be sent');
		const said = (peer: LinkSession, record: RoomRecord) => record.sent.map((m) => verifyCommand(peer, m as never)).filter(Boolean).map((c) => (c as { kind: string }).kind);
		expect(said(second.peer, secondRoom)).toEqual([]);
		expect(secondRoom.sent.every((m) => (m as { kind?: string }).kind !== 'abort')).toBe(true);

		// the second link sends as any does
		await type(second.w, second.middle);
		await vi.waitFor(() => expect(said(second.peer, secondRoom)).toEqual(['backup']));
		expect(secondRoom.closed).toBe(false);
	});
});
