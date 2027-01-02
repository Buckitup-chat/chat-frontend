// @vitest-environment jsdom
// Live rounds as the servers report them, beside the chain: the real stores
// and slots, servers that check each signature, and a chain a test sets.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { RoundState } from 'backitup-secret-recovery-sdk/lib/types';
import * as harness from './helpers/twoClients';
import { alertServer } from './helpers/alertServer';
import { chain, type FakeSecret } from './helpers/fakeChain';

vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('@/lib/data/turnCredentials', () => ({ prefetchRelay: async () => {}, relayIceServers: async () => [], clearRelayCredentials: () => {} }));
const CONTRACT = `0x${'45'.repeat(20)}`;
vi.mock('@/lib/recovery/deployments', async (orig) => ({ ...(await orig<object>()), maybeRecoveryDeployment: () => ({ chainId: 10, secretRecovery: CONTRACT, relayerUrl: null }) }));
vi.mock('@/lib/recovery/chain', async (orig) => ({ ...(await orig<object>()), RecoveryChain: (await import('./helpers/fakeChain')).FakeChain }));
const relayer = vi.hoisted(() => ({ onCancel: () => {} }));
vi.mock('@/lib/recovery/typedData', async (orig) => ({ ...(await orig<object>()), signBound: async () => ({ body: {} }) }));
vi.mock('@/lib/recovery/gateway', async (orig) => ({ ...(await orig<object>()), gatewayOf: () => ({ cancelRecovery: async () => (relayer.onCancel(), { status: 'PROCESSING' }) }) }));

/** The secret of this device's backup, and one it does not know. */
const WATCHED = `0x${'ab'.repeat(32)}`;
const OTHER = `0x${'cd'.repeat(32)}`;
const QUORUM = { type: 'QUORUM_REACHED', executeAfter: 4_000_000_000, expiresAt: 4_000_003_600 };
const row = (secretId = OTHER, over: Record<string, unknown> = {}) => ({ chainId: 10, contract: CONTRACT, secretId, round: 1, type: 'RECOVERY_STARTED', executeAfter: null, expiresAt: null, ...over });

let home: ReturnType<typeof alertServer>;
let second: ReturnType<typeof alertServer>;
let wallet: string;

const manager = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance();
const alertsStore = async () => (await import('@/store/recoveryAlerts.store')).useRecoveryAlertsStore();
const roundsStore = async () => (await import('@/store/recoveryRounds.store')).useRecoveryRoundsStore();
const until = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 20 });
const shown = async () => (await alertsStore()).banners.map((b: { secretId: string; phase: string }) => [b.secretId, b.phase]);
const poll = async () => {
	await (await alertsStore()).poll({ fresh: true });
	await flushPromises();
};
const asks = () => home.requests.filter((r) => r === 'GET /alerts').length;
const onChain = (id: string, over: Partial<FakeSecret> = {}) => {
	chain.silent = false;
	chain.secrets.set(id, { owner: wallet, round: 1, state: RoundState.Voting, ...over });
};
const watch = async () => {
	await (await manager()).patchSlotJson('recovery_backup', { run: { secretId: WATCHED, step: 'done', fee: { kind: 'self' } } });
	await (await roundsStore()).check({ fresh: true });
};
/** Polls with both servers on the list. */
const withSecond = async () => {
	const store = await alertsStore();
	expect(await store.addServer('second.example')).toBeNull();
	await poll();
	return store;
};

beforeEach(async () => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	localStorage.clear();
	harness.server.reset();
	harness.net.mode = 'online';
	chain.reset();
	relayer.onCancel = () => {};
	home = alertServer(location.host);
	second = alertServer('second.example');
	harness.server.route = (url: string, init?: RequestInit) => home.route(url, init) ?? second.route(url, init);
	await harness.register(harness.newClient('owner'));
	const { addressOf, ownerKeyOf } = await import('@/lib/recovery/evmSign');
	wallet = addressOf(await ownerKeyOf((await manager()) as never));
});

afterEach(() => {
	vi.useRealTimers();
	harness.stopAll();
	vi.restoreAllMocks();
});

describe('a secret this device does not watch', () => {
	it.each([
		['is not on the chain', () => (chain.silent = false)],
		['belongs to another wallet', () => onChain(OTHER, { owner: `0x${'12'.repeat(20)}` })],
		['is revoked', () => onChain(OTHER, { revoked: true })],
		['has no live round', () => onChain(OTHER, { state: RoundState.None })],
	])('shows nothing when it %s', async (_name, set) => {
		set();
		home.alerts = [row()];
		await poll();
		const store = await alertsStore();
		expect(store.reading).toBe('answered');
		expect([store.banners, store.live]).toEqual([[], []]);
	});

	it('shows its round as the chain has it, and not before the chain has told', async () => {
		onChain(OTHER, { state: RoundState.TimeLock, recipient: `0x${'34'.repeat(20)}` });
		let open = () => {};
		chain.gate = new Promise((resolve) => (open = resolve));
		home.alerts = [row()];
		const polled = poll();
		await until(() => expect(chain.asked).toContain(OTHER));
		await flushPromises();
		expect(await shown()).toEqual([]);
		chain.gate = null;
		open();
		await polled;
		expect(await shown()).toEqual([[OTHER, 'timelock']]);
	});

	it('is believed while the chain is silent', async () => {
		home.alerts = [row()];
		await poll();
		expect(await shown()).toEqual([[OTHER, 'voting']]);
	});

	it('is checked for the first 20 secrets of a server only', async () => {
		const ids = Array.from({ length: 21 }, (_x, i) => `0x${String(i + 10).repeat(32)}`);
		home.alerts = ids.map((id) => row(id));
		await poll();
		expect(new Set(chain.asked)).toEqual(new Set(ids.slice(0, 20)));
		expect(await shown()).toHaveLength(20);
	});
});

describe('the secret this device watches', () => {
	it('is listed when only the chain has its round, also once the owner knows of it', async () => {
		onChain(WATCHED);
		await watch();
		home.alerts = [];
		const { default: Screen } = await import('@/components/recovery/alerts/AlertServers.vue');
		const page = mount({ components: { Screen }, template: '<div><Screen /></div>' }, { global: { provide: { $swal: {} } } });
		await poll();
		const store = await alertsStore();
		expect(store.reading).toBe('answered');
		expect(page.find('[data-test="alert-round"]').text()).toContain(`10:${CONTRACT}:${WATCHED}:1:RECOVERY_STARTED`);
		expect(page.text()).not.toContain('No one is recovering your account.');
		store.acknowledge(store.banners[0]);
		expect([store.banners.length, store.live.length]).toEqual([0, 1]);
		page.unmount();
	});

	it('is read again on the chain when a server knows of a newer round', async () => {
		onChain(WATCHED, { state: RoundState.None });
		await watch();
		home.alerts = [row(WATCHED)];
		await poll();
		// The chain's word stands: the server is behind, or wrong
		expect(await shown()).toEqual([]);
		onChain(WATCHED);
		await poll();
		expect(await shown()).toEqual([[WATCHED, 'voting']]);
	});

	it('stays hidden after "It’s me" on a server’s word, until the chain shows which device it elected', async () => {
		onChain(WATCHED);
		await watch();
		chain.silent = true;
		await (await roundsStore()).check({ fresh: true });
		home.alerts = [row(WATCHED, QUORUM)];
		await poll();
		expect(await shown()).toEqual([[WATCHED, 'timelock']]);
		const store = await alertsStore();
		store.acknowledge(store.banners[0]);
		expect(await shown()).toEqual([]);
		// The chain's older view of the round is left alone
		home.alerts = [];
		await poll();
		expect(await shown()).toEqual([]);

		onChain(WATCHED, { state: RoundState.TimeLock, recipient: `0x${'34'.repeat(20)}` });
		await (await roundsStore()).check({ fresh: true });
		expect(store.banners).toEqual([expect.objectContaining({ secretId: WATCHED, recipient: `0x${'34'.repeat(20)}` })]);
	});
});

describe('the servers asked', () => {
	it('keep what one said while it does not answer, until it answers or is taken off the list', async () => {
		const store = await withSecond();
		second.alerts = [row()];
		await poll();
		second.down = true;
		await poll();
		expect(await shown()).toEqual([[OTHER, 'voting']]);
		second.down = false;
		second.alerts = [];
		await poll();
		expect(await shown()).toEqual([]);

		second.alerts = [row()];
		await poll();
		expect(await shown()).toHaveLength(1);
		await store.forgetServer('https://second.example/recovery');
		await flushPromises();
		expect(await shown()).toEqual([]);
	});

	it('are added and taken off one by one beside another device’s', async () => {
		const store = await alertsStore();
		await poll();
		const em = await manager();
		const added = async () => Object.keys((await em.loadSlotJson('recovery_alert_servers'))?.servers ?? {}).sort();
		// Another device writes after this one has read the slot
		await em.patchSlotJson('recovery_alert_servers', { $keyed: ['servers'], servers: { 'https://phone.example': {} } });
		expect(await store.addServer('second.example')).toBeNull();
		expect(await added()).toEqual(['https://phone.example', 'https://second.example']);
		expect(store.servers.map((s: { host: string }) => s.host)).toEqual([location.host, 'phone.example', 'second.example']);
		await store.forgetServer('https://second.example/recovery');
		expect(await added()).toEqual(['https://phone.example']);
	});

	it('are read from the slot again at each reading, and kept when it cannot be read', async () => {
		const em = await manager();
		await em.patchSlotJson('recovery_alert_servers', { $keyed: ['servers'], servers: { 'https://second.example': {} } });
		second.alerts = [row()];
		const slots = vi.spyOn(em, 'loadSlotJson').mockResolvedValue(null);
		const store = await alertsStore();
		await poll();
		expect(store.servers).toHaveLength(1);
		slots.mockRestore();
		await poll();
		expect(await shown()).toEqual([[OTHER, 'voting']]);
		vi.spyOn(em, 'loadSlotJson').mockResolvedValue(null);
		await poll();
		expect(store.servers).toHaveLength(2);
		expect(await shown()).toHaveLength(1);
	});

	it('are asked again after an answer that can change, without a backup on this device', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		home.alerts = [503, 'Not indexed yet'];
		await poll();
		expect((await alertsStore()).reading).toBe('catching_up');
		home.alerts = [row()];
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		vi.useRealTimers();
		await until(async () => expect(await shown()).toHaveLength(1));
	});

	it.each([[404, 'Not found'], [503, 'No recovery contracts configured']] as [number, string][])('are not asked again after a settled %d', async (status, message) => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		home.alerts = [status, message];
		await poll();
		const before = asks();
		expect(before).toBeGreaterThan(0);
		await vi.advanceTimersByTimeAsync(11 * 60_000);
		vi.useRealTimers();
		// A reading begun by then reads the slots before it asks
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(asks()).toBe(before);
	});
});

describe('"Stop it"', () => {
	it('hides the round once the chain says it is over, though the server still reports it', async () => {
		onChain(OTHER);
		home.alerts = [row()];
		await poll();
		relayer.onCancel = () => onChain(OTHER, { state: RoundState.None });
		const store = await alertsStore();
		await store.stop(store.banners[0]);
		expect(await shown()).toEqual([]);
	});

	it('leaves the round shown while the cancel is not on the chain yet', async () => {
		onChain(OTHER);
		home.alerts = [row()];
		await poll();
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const store = await alertsStore();
		await store.stop(store.banners[0]);
		expect(await shown()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(15_000);
		expect(await shown()).toHaveLength(1);
		onChain(OTHER, { state: RoundState.None });
		await vi.advanceTimersByTimeAsync(15_000);
		vi.useRealTimers();
		await until(async () => expect(await shown()).toEqual([]));
	});

	it('is followed by a reading that began after it', async () => {
		onChain(OTHER);
		home.alerts = [row()];
		await poll();
		const store = await alertsStore();
		let open = () => {};
		chain.gate = new Promise((resolve) => (open = resolve));
		const checked = chain.asked.length;
		const older = store.poll();
		await until(() => expect(chain.asked.length).toBeGreaterThan(checked));
		chain.gate = null;
		const before = asks();
		relayer.onCancel = () => onChain(OTHER, { state: RoundState.None });
		const stopped = store.stop(store.banners[0]);
		await new Promise((resolve) => setTimeout(resolve, 200));
		open();
		await Promise.all([older, stopped]);
		expect(asks()).toBe(before + 1);
		expect(await shown()).toEqual([]);
	});
});
