// @vitest-environment jsdom
// The custodian node's screen over the real store, outbox and signing, against
// a server that checks vouches and endorsements for itself.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
const addGateway = async (typed: string) => {
	await page!.find('#custodian_gateway').setValue(typed);
	await page!.find('form').trigger('submit');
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
		await addGateway('two.example');
		await page!.find(`[aria-label="Move ${via('two.example')} up"]`).trigger('click');
		await at('endorse').trigger('click');
		await until(() => expect(node.current?.urls).toEqual([via('two.example'), DIRECT]));
	});

	it('posts a newer endorsement for other gateways, and does not vouch again', async () => {
		await endorsed();
		const first = node.current!;
		expect(at('endorse').attributes('disabled')).toBeDefined();
		await pick(DIRECT);
		await addGateway('two.example');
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
		await addGateway('192.168.0.5');
		expect(text('url-problem')).toContain('bare IP');
		expect(urls()).toHaveLength(2);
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
});

describe('gateways', () => {
	it('shows which of them the node is connected to', async () => {
		node.gateways = {
			'one.example': () => Response.json({ nodeId: NODE_ID }),
			'two.example': () => Response.json({ error: 'no_tunnel' }, { status: 503 }),
		};
		await openPage();
		await pick(via('one.example'));
		await addGateway('two.example');
		await at('endorse').trigger('click');
		await until(() => expect(page!.findAll('[data-test="custodian-gateway"]').map((row) => row.text())).toEqual(['one.exampleConnected', 'two.exampleNot connected']));
		expect(at('gateway-hint').exists()).toBe(true);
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
