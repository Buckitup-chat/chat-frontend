// @vitest-environment jsdom
// The owner's alerts over the real store and signing, against servers that
// check each signature for themselves.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import { alertServer } from './helpers/alertServer';
import { chain } from './helpers/fakeChain';

vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('@/lib/data/turnCredentials', () => ({ prefetchRelay: async () => {}, relayIceServers: async () => [], clearRelayCredentials: () => {} }));
const CONTRACT = `0x${'45'.repeat(20)}`;
vi.mock('@/lib/recovery/deployments', async (orig) => ({ ...(await orig<object>()), maybeRecoveryDeployment: () => ({ chainId: 10, secretRecovery: CONTRACT }) }));

vi.mock('@/lib/recovery/chain', async (orig) => ({ ...(await orig<object>()), RecoveryChain: (await import('./helpers/fakeChain')).FakeChain }));

const SECRET = `0x${'ab'.repeat(32)}`;
const row = (over: Record<string, unknown> = {}) => ({
	eventId: `10:${CONTRACT}:${SECRET}:1:RECOVERY_STARTED`, chainId: 10, contract: CONTRACT, secretId: SECRET, round: 1, type: 'RECOVERY_STARTED', executeAfter: null, expiresAt: null, ...over,
});

let home: ReturnType<typeof alertServer>;
let second: ReturnType<typeof alertServer>;
let owner: Client;
let page: VueWrapper | null = null;
const swal = { fire: vi.fn(async (_opts: Record<string, unknown>) => ({ isConfirmed: true })) };

const at = (name: string) => page!.find(`[data-test="${name}"]`);
const all = (name: string) => page!.findAll(`[data-test="${name}"]`);
const card = (host: string) => page!.find(`[data-host="${host}"]`);
const inCard = (host: string, name: string) => card(host).find(`[data-test="${name}"]`);
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 20 });
const alertsStore = async () => (await import('@/store/recoveryAlerts.store')).useRecoveryAlertsStore();

const openScreen = async () => {
	const { default: Screen } = await import('@/components/recovery/alerts/AlertServers.vue');
	page = mount({ components: { Screen }, template: '<div><Screen /></div>' }, { global: { provide: { $swal: swal } } });
	await flushPromises();
};
const addServer = async (typed: string) => {
	await page!.find('#alert_server').setValue(typed);
	await page!.findAll('form').at(-1)!.trigger('submit');
};

beforeEach(async () => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	harness.server.reset();
	harness.net.mode = 'online';
	chain.reset();
	home = alertServer(location.host);
	second = alertServer('second.example');
	harness.server.route = (url: string, init?: RequestInit) => home.route(url, init) ?? second.route(url, init);
	owner = harness.newClient('owner');
	await harness.register(owner);
	swal.fire.mockClear();
});

afterEach(() => {
	page?.unmount();
	page = null;
	vi.useRealTimers();
	harness.stopAll();
	vi.restoreAllMocks();
});

describe('subscriptions', () => {
	it('a webhook is added with its secret shown once, and removed; the warning follows', async () => {
		await openScreen();
		await until(() => expect(at('alerts-none').text()).toContain('Nobody will alert you while you are offline'));

		await inCard(home.host, 'alert-add-webhook').trigger('click');
		await card(home.host).find('input').setValue('https://hook.example/x');
		await card(home.host).find('form').trigger('submit');
		await until(() => expect(inCard(home.host, 'alert-sub').text()).toContain('Webhook'));
		expect(home.subs[0].target).toBe('https://hook.example/x');
		expect(inCard(home.host, 'alert-secret').html()).toContain('whsec_once');
		expect(at('alerts-none').exists()).toBe(false);
		expect(at('alerts-single').exists()).toBe(true);

		await inCard(home.host, 'alert-sub').find('button').trigger('click');
		await until(() => expect(at('alerts-none').exists()).toBe(true));
		// The app's dialogs have no confirm button unless they ask for one
		expect(swal.fire.mock.calls[0][0]).toMatchObject({ showConfirmButton: true, text: expect.stringContaining('your last one') });
		expect(inCard(home.host, 'alert-secret').exists()).toBe(false);
		expect(home.subs).toEqual([]);
	});

	const addWebhook = async (url: string) => {
		await inCard(home.host, 'alert-add-webhook').trigger('click');
		await card(home.host).find('input').setValue(url);
		await card(home.host).find('form').trigger('submit');
		await until(() => expect(card(home.host).text()).toContain(url));
	};
	const removeSub = async (target: string) => {
		const at = home.subs.findIndex((s) => s.target === target);
		await all('alert-sub')[at].find('button').trigger('click');
		await until(() => expect(home.subs.some((s) => s.target === target)).toBe(false));
		await flushPromises();
	};

	it('each webhook added keeps its own secret until that webhook is removed', async () => {
		home.add('webhook', 'https://old.example/old');
		await openScreen();
		await until(() => expect(all('alert-sub')).toHaveLength(1));
		await addWebhook('https://hook.example/one');
		await addWebhook('https://hook.example/two');
		expect(all('alert-secret').map((s) => s.text())).toEqual([expect.stringContaining('whsec_once_one'), expect.stringContaining('whsec_once_two')]);
		expect(all('alert-secret')[0].text()).toContain('https://hook.example/one');

		await removeSub('https://old.example/old');
		await until(() => expect(all('alert-sub')).toHaveLength(2));
		expect(all('alert-secret')).toHaveLength(2);
		await removeSub('https://hook.example/one');
		await until(() => expect(all('alert-secret')).toHaveLength(1));
		expect(all('alert-secret')[0].text()).toContain('whsec_once_two');
	});

	it('a Telegram chat the server had before is not the one that opens the link', async () => {
		home.add('telegram', '41');
		home.down = true;
		await openScreen();
		await until(() => expect(inCard(home.host, 'alert-trouble').exists()).toBe(true));
		await inCard(home.host, 'alert-add-telegram').trigger('click');
		await until(() => expect(inCard(home.host, 'alert-error').text()).toContain('did not answer'));
		home.down = false;
		expect(home.links).toBe(0);

		vi.useFakeTimers({ shouldAdvanceTime: true });
		await inCard(home.host, 'alert-add-telegram').trigger('click');
		await until(() => expect(inCard(home.host, 'alert-telegram').exists()).toBe(true));
		await vi.advanceTimersByTimeAsync(4_000);
		await flushPromises();
		expect(inCard(home.host, 'alert-telegram').find('a').exists()).toBe(true);
		home.add('telegram', '42');
		await vi.advanceTimersByTimeAsync(4_000);
		await until(() => expect(inCard(home.host, 'alert-telegram').exists()).toBe(false));
	});

	it('a BuckitUp message is signed by the wallet and proven by the account', async () => {
		await openScreen();
		await until(() => expect(inCard(home.host, 'alert-add-buckitup').exists()).toBe(true));
		await inCard(home.host, 'alert-add-buckitup').trigger('click');
		await until(() => expect(inCard(home.host, 'alert-sub').text()).toContain('BuckitUp message'));
		expect(home.subs[0]).toMatchObject({ kind: 'buckitup', target: owner.hash });
		const signPkey = String(harness.server.table('user_cards').get(owner.hash)!.sign_pkey);
		const auth = home.auth as { challenge_id: string; signature: string };
		expect(auth.challenge_id).toBe('id');
		expect(harness.proofIsValid({ author: owner.hash, signature: auth.signature, signPkey })).toBe(true);
		expect(inCard(home.host, 'alert-add-buckitup').exists()).toBe(false);
	});

	it('Telegram is added by the chat that opens the link', async () => {
		await openScreen();
		await until(() => expect(inCard(home.host, 'alert-add-telegram').exists()).toBe(true));
		vi.useFakeTimers({ shouldAdvanceTime: true });
		await inCard(home.host, 'alert-add-telegram').trigger('click');
		await until(() => expect(inCard(home.host, 'alert-telegram').find('a').attributes('href')).toBe('https://t.me/witness_bot?start=code1'));
		home.add('telegram', '42');
		await vi.advanceTimersByTimeAsync(4_000);
		await until(() => expect(inCard(home.host, 'alert-sub').text()).toContain('Telegram'));
		expect(inCard(home.host, 'alert-telegram').exists()).toBe(false);
	});

	it('waiting for Telegram ends when the link expires, and when the screen closes', async () => {
		home.linkTtlMs = 6_000;
		await openScreen();
		await until(() => expect(inCard(home.host, 'alert-add-telegram').exists()).toBe(true));
		vi.useFakeTimers({ shouldAdvanceTime: true });
		await inCard(home.host, 'alert-add-telegram').trigger('click');
		await until(() => expect(inCard(home.host, 'alert-telegram').exists()).toBe(true));
		await vi.advanceTimersByTimeAsync(4_000);
		await flushPromises();
		await vi.advanceTimersByTimeAsync(4_000);
		await until(() => expect(inCard(home.host, 'alert-telegram').text()).toContain('expired'));

		await inCard(home.host, 'alert-add-telegram').trigger('click');
		await until(() => expect(inCard(home.host, 'alert-telegram').find('a').exists()).toBe(true));
		page!.unmount();
		page = null;
		await vi.advanceTimersByTimeAsync(0);
		const asked = home.requests.length;
		await vi.advanceTimersByTimeAsync(120_000);
		expect(home.requests.length).toBe(asked);
	});

	it.each([
		[[409, 'a wallet holds at most 5 subscriptions; delete one first'], 'Remove one first'],
		[[409, 'a wallet holds at most 3 unused links'], 'too many Telegram links'],
		[[403, 'the owner has not vouched', 'witness_not_vouched'], 'has not vouched for it'],
		[[503, 'Telegram is not configured on this server'], 'has no Telegram bot'],
	] as const)('a refusal %j says what to do', async (refusal, words) => {
		await openScreen();
		await until(() => expect(inCard(home.host, 'alert-add-telegram').exists()).toBe(true));
		home.refusal = refusal as never;
		await inCard(home.host, 'alert-add-telegram').trigger('click');
		await until(() => expect(inCard(home.host, 'alert-error').text()).toContain(words));
	});
});

describe('several servers', () => {
	it('one that does not answer is not one with nothing', async () => {
		home.down = true;
		await openScreen();
		await until(() => expect(inCard(home.host, 'alert-trouble').text()).toContain('does not answer'));
		expect(at('alerts-none').exists()).toBe(false);
		expect(at('alerts-unknown').exists()).toBe(true);
		expect(inCard(home.host, 'alert-none').exists()).toBe(false);
	});

	it('one without notifications sends nothing', async () => {
		home.installed = false;
		await openScreen();
		await until(() => expect(at('alerts-none').exists()).toBe(true));
		expect(inCard(home.host, 'alert-add-webhook').exists()).toBe(false);
	});

	it('another is added once it answers, kept for the account, and offers no BuckitUp message', async () => {
		second.add('webhook', 'https://hook.example/x');
		await openScreen();
		await addServer('192.168.1.1');
		await until(() => expect(at('alert-server-problem').text()).toContain('server address such as'));
		second.down = true;
		await addServer('second.example');
		await until(() => expect(at('alert-server-problem').text()).toContain('does not answer'));
		second.down = false;
		await addServer('second.example');
		await until(() => expect(inCard('second.example', 'alert-sub').exists()).toBe(true));
		expect(inCard('second.example', 'alert-add-buckitup').exists()).toBe(false);
		expect(inCard('second.example', 'alert-forget').exists()).toBe(false);

		page!.unmount();
		await openScreen();
		await until(() => expect(inCard('second.example', 'alert-sub').exists()).toBe(true));
		await expect((await alertsStore()).addAccount('https://second.example/recovery')).rejects.toThrow(/syncs with/);
	});
});

describe('live rounds', () => {
	it('are asked for on opening the app, and shown over it', async () => {
		home.alerts = [row()];
		const { default: Banner } = await import('@/components/RecoveryAlertBanner.vue');
		page = mount(Banner, { global: { provide: { $swal: swal } } });
		await until(() => expect(page!.text()).toContain('Someone started recovering your account'));
		await page!.findAll('button')[1].trigger('click');
		await flushPromises();
		expect(page!.text()).toBe('');
	});

	const both = async () => {
		await openScreen();
		await addServer('second.example');
		await until(() => expect(card('second.example').exists()).toBe(true));
		await (await alertsStore()).poll();
		await flushPromises();
	};

	it('are shown once with the event’s ID when two servers report them', async () => {
		home.alerts = [row()];
		second.alerts = [row(), row({ type: 'QUORUM_REACHED', executeAfter: 4_000_000_000, expiresAt: 4_000_100_000 })];
		await both();
		await until(() => expect(all('alert-round')).toHaveLength(1));
		expect(all('alert-round')[0].text()).toContain(`10:${CONTRACT}:${SECRET}:1:QUORUM_REACHED`);
		expect((await alertsStore()).banners).toHaveLength(1);
	});

	it('are gone once the servers no longer report them', async () => {
		home.alerts = [row()];
		await both();
		await until(() => expect(all('alert-round')).toHaveLength(1));
		home.alerts = [];
		await (await alertsStore()).poll();
		await flushPromises();
		expect(all('alert-round')).toHaveLength(0);
		expect(at('alerts-reading').text()).toBe('No one is recovering your account.');
	});

	it('stay while no server answers, and are not said to be none while the servers catch up', async () => {
		home.alerts = null;
		await openScreen();
		await until(() => expect(at('alerts-reading').text()).toContain('still reading the network'));
		home.alerts = [row()];
		const store = await alertsStore();
		await store.poll();
		home.down = true;
		await store.poll();
		await flushPromises();
		expect(all('alert-round')).toHaveLength(1);
	});

	it('the owner knows of are not shown over the app again, on this device', async () => {
		home.alerts = [row()];
		await openScreen();
		const store = await alertsStore();
		await until(() => expect(store.banners).toHaveLength(1));
		store.acknowledge(store.banners[0]);
		expect(store.banners).toHaveLength(0);
		expect(store.live).toHaveLength(1);
	});
});
