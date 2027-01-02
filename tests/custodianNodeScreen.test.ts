// @vitest-environment jsdom
// The custodian node's screen over the real store, outbox and signing, against
// a server that checks vouches and endorsements for itself.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { effectScope, nextTick, ref } from 'vue';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import * as harness from './helpers/twoClients';
import { makeTestIdentity } from './helpers/signedFixtures';
import type { Client } from './helpers/twoClients';
import { DEVICE_ID, DIRECT, KEYS_SCOPE, MESSAGES_SCOPE, NODE_ID, bot, custodianServer, via } from './helpers/custodianServer';

vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('@/lib/data/turnCredentials', () => ({ prefetchRelay: async () => {}, relayIceServers: async () => [], clearRelayCredentials: () => {} }));

let node: ReturnType<typeof custodianServer>;
let owner: Client;
let page: VueWrapper | null = null;
const swal = { fire: vi.fn(async (_opts: Record<string, unknown>) => ({ isConfirmed: true })) };

const at = (name: string) => page!.find(`[data-test="custodian-${name}"]`);
const text = (name: string) => at(name).text();
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 20 });
const urls = () => page!.findAll('[data-test="custodian-url"]');
const pick = (url: string) => urls().find((row) => row.text().includes(url))!.find('input').trigger('change');
const addAddress = async (typed: string) => {
	await page!.find('#custodian_address').setValue(typed);
	await page!.find('form').trigger('submit');
};

const boxes = () => urls().map((row) => row.find('input').element as HTMLInputElement);
/** Runs `work` with timers that `pass` moves on. */
const onFakeTime = async (work: (pass: (ms: number) => Promise<unknown>) => Promise<void>) => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
	try {
		await work((ms) => vi.advanceTimersByTimeAsync(ms));
	} finally {
		vi.useRealTimers();
	}
};

const openPage = async () => {
	const { default: Page } = await import('@/views/account/Page_Account_Custodian.vue');
	page = mount(Page, { global: { provide: { $swal: swal }, stubs: { FullContentBlock: { template: '<div><slot name="content" /></div>' } } } });
	await flushPromises();
	await until(() => expect(at('problem').exists() || at('state').exists()).toBe(true));
};

beforeEach(async () => {
	harness.server.reset();
	harness.net.mode = 'online';
	node = custodianServer();
	harness.server.route = (url: string, init?: RequestInit) => node.route(url, init);
	owner = harness.newClient('owner');
	await harness.register(owner);
	node.owner = { hash: owner.hash, signPkey: String(harness.server.table('user_cards').get(owner.hash)!.sign_pkey) };
	swal.fire.mockClear();
});

afterEach(() => {
	page?.unmount();
	page = null;
	harness.stopAll();
});

const endorsed = async (chosen = [DIRECT]) => {
	await openPage();
	for (const url of chosen) await pick(url);
	await at('endorse').trigger('click');
	await until(() => expect(text('state')).toBe('Running'));
};

describe('endorsing', () => {
	it('vouches for the bot, then endorses what the screen shows, and the node runs', async () => {
		await openPage();
		expect(text('down')).toContain('Not endorsed yet');
		expect(text('vouch-note')).toContain(DEVICE_ID);
		expect(text('facts')).toContain(NODE_ID);
		expect(at('endorse').attributes('disabled')).toBeDefined();

		await pick(via('one.example'));
		await pick(DIRECT);
		await at('endorse').trigger('click');
		await until(() => expect(text('state')).toBe('Running'));

		expect(node.log).toEqual(['vouch dialog_keys', 'vouch dialog_messages', 'endorse']);
		expect([...node.vouches.values()].map((v) => [v.kind, v.subject_hash, v.deleted_flag])).toEqual([[KEYS_SCOPE, bot.userHash, false], [MESSAGES_SCOPE, bot.userHash, false]]);
		expect(node.current!.urls).toEqual([via('one.example'), DIRECT]);
	});

	it('puts the addresses in the order the owner gives them', async () => {
		await openPage();
		await pick(DIRECT);
		await addAddress('two.example');
		await page!.find(`[aria-label="Move ${via('two.example')} up"]`).trigger('click');
		await at('endorse').trigger('click');
		await until(() => expect(node.current?.urls).toEqual([via('two.example'), DIRECT]));
	});

	it('posts a newer endorsement for other gateways, and does not vouch again', async () => {
		await endorsed();
		const first = node.current!;
		expect(at('endorse').attributes('disabled')).toBeDefined();
		await pick(DIRECT);
		await addAddress('two.example');
		await at('endorse').trigger('click');
		await until(() => expect(node.current!.urls).toEqual([via('two.example')]));
		expect(node.current!.issued_at).toBeGreaterThan(first.issued_at);
		expect(node.log).toEqual(['vouch dialog_keys', 'vouch dialog_messages', 'endorse', 'endorse']);
	});

	it('does not endorse before the server has the vouches', async () => {
		await openPage();
		await pick(DIRECT);
		node.ingestDown = true;
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
		try {
			await at('endorse').trigger('click');
			await vi.advanceTimersByTimeAsync(20_000);
			await until(() => expect(text('error')).toContain('waits for the server'));
		} finally {
			vi.useRealTimers();
		}
		expect(node.current).toBeNull();
	});

	it('refuses an address no other device could reach', async () => {
		await openPage();
		await addAddress('192.168.0.5');
		expect(text('url-problem')).toContain('bare IP');
		expect(urls()).toHaveLength(2);
	});

	it("takes the node's own address typed in full, and endorses it unchanged", async () => {
		await openPage();
		await addAddress('https://other.example/recovery/node');
		expect(urls()[0].text()).toContain('Direct');
		await at('endorse').trigger('click');
		await until(() => expect(node.current?.urls).toEqual(['https://other.example/recovery/node']));
	});

	it('takes no more than 16 addresses, and says so', async () => {
		await openPage();
		for (let i = 0; i < 16; i++) await addAddress(`g${i}.example`);
		expect(boxes().map((box) => box.disabled)).toEqual([...Array(16).fill(false), true, true]);

		await addAddress('late.example');
		expect(text('url-problem')).toContain('at most 16');
		expect((page!.find('#custodian_address').element as HTMLInputElement).value).toBe('late.example');
		expect(urls()).toHaveLength(18);

		await pick(via('g0.example'));
		expect(boxes().some((box) => box.disabled)).toBe(false);
		await page!.find('form').trigger('submit');
		expect(urls().filter((row) => row.text().includes('late.example'))).toHaveLength(1);
		expect(at('url-problem').exists()).toBe(false);
	});

	it('keeps the addresses and their order through a read that fails', async () => {
		await openPage();
		await pick(DIRECT);
		await addAddress('two.example');
		await page!.find(`[aria-label="Move ${via('two.example')} up"]`).trigger('click');
		const before = urls().map((row) => row.text());
		node.draftDown = true;
		await at('refresh').trigger('click');
		await until(() => expect(at('problem').exists()).toBe(true));
		node.draftDown = false;
		await at('problem').find('button').trigger('click');
		await until(() => expect(at('endorse').exists()).toBe(true));
		expect(urls().map((row) => row.text())).toEqual(before);
	});

	it('starts another account without the addresses of the one before', async () => {
		const { useCustodianNode } = await import('@/composables/useCustodianNode');
		const account = ref<string | null>(owner.hash);
		const scope = effectScope();
		const screen = scope.run(() => useCustodianNode('http://localhost/recovery/node', account, () => null))!;
		await until(() => expect(screen.draft.value).not.toBeNull());
		screen.addUrl('two.example');
		expect(screen.picked.value).toEqual([via('two.example')]);

		const other = makeTestIdentity(8);
		node.owner = { hash: other.userHash, signPkey: other.signPkeyB64 };
		account.value = other.userHash;
		await nextTick();
		expect(screen.draft.value).toBeNull();
		await until(() => expect(screen.draft.value).not.toBeNull());
		expect(screen.picked.value).toEqual([]);
		expect(screen.offered.value).not.toContain(via('two.example'));
		scope.stop();
	});
});

describe('the vouch', () => {
	it('starts a node that is down for want of it', async () => {
		await endorsed();
		await at('revoke').trigger('click');
		await until(() => expect(text('state')).toBe('Stopped'));
		expect(text('down')).toContain('You do not vouch');

		await at('vouch').trigger('click');
		await until(() => expect(text('state')).toBe('Running'));
		expect(node.endorsements).toHaveLength(1);
	});

	it('shows a node stopped that takes a moment to stop', async () => {
		await endorsed();
		node.stopLag = 1;
		await at('revoke').trigger('click');
		await until(() => expect(text('vouch-state')).toBe('Not vouched'));
		expect(text('state')).toBe('Running');
		await until(() => expect(text('state')).toBe('Stopped'));
	});

	it('warns before revoking, and keeps the vouch when the owner changes their mind', async () => {
		await endorsed();
		swal.fire.mockResolvedValueOnce({ isConfirmed: false });
		await at('revoke').trigger('click');
		await flushPromises();
		expect(swal.fire.mock.calls[0][0].text).toMatch(/node stops.*releases none, even to someone who is recovering/);
		expect(node.vouched()).toBe(true);
	});

	it('is signed only for the scope that lacks it', async () => {
		await endorsed();
		node.vouches.delete(`${KEYS_SCOPE}|${owner.hash}|${bot.userHash}`);
		node.log = [];
		await at('refresh').trigger('click');
		await until(() => expect(text('state')).toBe('Stopped'));
		await at('vouch').trigger('click');
		await until(() => expect(text('state')).toBe('Running'));
		expect(node.log).toEqual(['vouch dialog_keys']);
	});

	it('is withdrawn in both scopes once a server that was down answers', async () => {
		await endorsed();
		node.ingestDown = true;
		await onFakeTime(async (pass) => {
			await at('revoke').trigger('click');
			await pass(20_000);
			await until(() => expect(text('error')).toContain('goes out once the server answers'));
			expect(text('error')).toContain('may keep running');
			node.ingestDown = false;
			harness.goOnline();
			await pass(60_000);
			await until(() => expect([...node.vouches.values()].map((v) => v.deleted_flag)).toEqual([true, true]));
		});
	});

	it('can be withdrawn and completed while only one scope is in force', async () => {
		await endorsed();
		node.vouches.delete(`${KEYS_SCOPE}|${owner.hash}|${bot.userHash}`);
		node.log = [];
		await at('refresh').trigger('click');
		await until(() => expect(text('vouch-state')).toBe('Not vouched'));
		expect(at('vouch').exists()).toBe(true);
		await at('revoke').trigger('click');
		await until(() => expect(at('revoke').exists()).toBe(false));
		expect(node.log).toEqual(['revoke dialog_messages']);
	});

	it('leaves a queued revocation alone when nothing can be signed in its place', async () => {
		await endorsed();
		const { userPQStore } = await import('@/store/userPQ.store');
		const { revokeWitness, vouchForWitness } = await import('@/lib/data/witnessVouches');
		const { pendingEntries } = await import('@/lib/data/outbox');
		const session = userPQStore().custodianSession(owner.hash);
		const waiting = async () => (await pendingEntries(owner.hash)).map((entry) => entry.id);
		node.ingestDown = true;
		await onFakeTime(async (pass) => {
			const revoking = expect(revokeWitness(session, bot.userHash, DEVICE_ID)).rejects.toMatchObject({ reason: 'waiting' });
			await pass(20_000);
			await revoking;
			const queued = await waiting();
			expect(queued).toHaveLength(2);

			const noKey = { ...session, signingKey: async () => { throw new Error('the passkey was not given'); } };
			await expect(vouchForWitness(noKey, bot.userHash, DEVICE_ID)).rejects.toThrow('passkey');
			await expect(vouchForWitness({ ...session, stillCurrent: () => false }, bot.userHash, DEVICE_ID)).rejects.toMatchObject({ reason: 'session' });
			expect(await waiting()).toEqual(queued);
		});
	});
});

describe('gateways', () => {
	it('shows which of them the node is connected to', async () => {
		node.gateways = {
			'one.example': () => Response.json({ nodeId: NODE_ID }),
			'two.example': () => Response.json({ error: 'no_tunnel' }, { status: 503 }),
		};
		await openPage();
		await pick(via('one.example'));
		await addAddress('two.example');
		await at('endorse').trigger('click');
		await until(() => expect(page!.findAll('[data-test="custodian-gateway"]').map((row) => row.text())).toEqual(['one.exampleConnected', 'two.exampleNot connected']));
		expect(at('gateway-hint').exists()).toBe(true);
	});

	it('shows a tunnel that opens a moment after the endorsement, without being asked', async () => {
		let asked = 0;
		node.gateways = {
			'one.example': () => asked++ ? Response.json({ nodeId: NODE_ID }) : Response.json({ error: 'no_tunnel' }, { status: 503 }),
		};
		await openPage();
		await pick(via('one.example'));
		await at('endorse').trigger('click');
		await until(() => expect(text('gateway')).toContain('Not connected'));
		await until(() => expect(text('gateway')).toBe('one.exampleConnected'));
	});

	it('shows the state and the vouch while a gateway has not answered', async () => {
		await endorsed([via('one.example')]);
		page!.unmount();
		const route = harness.server.route!;
		harness.server.route = (url, init) => url.includes('/recovery/via/') ? new Promise<Response>(() => {}) : route(url, init);
		await openPage();
		await until(() => expect(text('state')).toBe('Running'));
		expect(text('vouch-state')).toBe('Vouched');
		expect(text('gateway')).toContain('Checking');
	});
});

describe('no node to endorse', () => {
	it('tells an account that does not own the server so', async () => {
		const other = makeTestIdentity(8);
		node.owner = { hash: other.userHash, signPkey: other.signPkeyB64 };
		await openPage();
		expect(text('problem')).toContain('Only the owner');
	});

	it('names why the server has none', async () => {
		node.noNode = 'disabled';
		await openPage();
		expect(text('problem')).toContain('not set up to run');
	});

	it('does not show a draft for another device than the server says it is', async () => {
		node.draftChanges = { device_id: 'another' };
		await openPage();
		expect(text('problem')).toContain('does not understand');
	});
});
