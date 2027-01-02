// @vitest-environment jsdom
// The owner's backup is watched for live rounds, and the veto goes out the way
// the backup pays (plan § 7.4). The backup's secret is read from its slot once
// and kept; the chain is asked about the round first, and about the secret
// only while a round is live.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { mount } from '@vue/test-utils';
import { reactive, nextTick } from 'vue';
import { RoundState } from 'backitup-secret-recovery-sdk/lib/types';

const OWNER = 'u_' + 'a'.repeat(128);
const ID = '0x' + 'ab'.repeat(32);
const user = { currentUserHash: OWNER };
const H = vi.hoisted(() => ({ slotReads: 0, chain: { secretReads: 0, stateReads: 0 }, revoked: false, gate: null, relayerUrl: 'https://relay.example', recipient: '0x' + '00'.repeat(20) }));
let slot = null;
let chainState = RoundState.Voting;
const calls = [];
const backupStore = reactive({ run: null, reshare: null });

vi.mock('@/store/userPQ.store', () => ({ userPQStore: () => user }));
vi.mock('@/store/recoveryBackup.store', () => ({ BACKUP_SLOT: 'recovery_backup', NODES_SLOT: 'recovery_nodes', useRecoveryBackupStore: () => backupStore }));
vi.mock('@/libs/EncryptionManagerPQ', () => ({
	EncryptionManagerPQ: {
		getInstance: () => ({
			loadSlotJson: async (name) => (H.slotReads++, name === 'recovery_backup' ? slot : null),
			exportVaultKeys: async () => ({ evm_skey: '0c'.repeat(32) }),
		}),
	},
}));
vi.mock('@/lib/recovery/deployments', () => ({ maybeRecoveryDeployment: () => ({ chainId: 11155111, secretRecovery: '0x' + '45'.repeat(20), relayerUrl: H.relayerUrl }) }));
vi.mock('@/lib/recovery/chain', async (orig) => ({
	...(await orig()),
	RecoveryChain: class {
		readSecret = async () => (H.chain.secretReads++, { revoked: H.revoked, recoveryRound: 4n, executeAfter: 0n, recoveryWindow: 3600n, recoveryRecipient: H.recipient });
		// The state as the chain had it when asked, answered once the gate opens.
		roundState = async () => {
			H.chain.stateReads++;
			const state = chainState;
			if (H.gate) await H.gate;
			return state;
		};
	},
}));
vi.mock('@/lib/recovery/typedData', () => ({
	signBound: async (_chain, key, type, id) => {
		calls.push({ sign: type, id, key });
		return { body: { id, signer: '0x1', deadline: 1n, signature: '0xsig' } };
	},
}));
// The choice of gateway is gatewayOf's (tested on its own): here, what the store hands it.
vi.mock('@/lib/recovery/gateway', () => ({
	gatewayOf: (_c, fee, _key, fallback) => ({
		cancelRecovery: async (b) => (calls.push({ via: fee?.kind === 'self' ? 'self' : `relayer:${fee?.url || fallback}`, body: b }), (chainState = RoundState.None), { status: 'PROCESSED' }),
	}),
}));

const { useRecoveryRoundsStore } = await import('@/store/recoveryRounds.store');
const RecoveryAlertBanner = (await import('@/components/RecoveryAlertBanner.vue')).default;

let store;
beforeEach(() => {
	setActivePinia(createPinia());
	slot = { run: { secretId: ID, step: 'done', fee: { kind: 'relayer' } } };
	backupStore.run = null;
	backupStore.reshare = null;
	chainState = RoundState.Voting;
	H.revoked = false;
	H.gate = null;
	H.relayerUrl = 'https://relay.example';
	H.recipient = '0x' + '00'.repeat(20);
	H.slotReads = 0;
	H.chain.secretReads = 0;
	H.chain.stateReads = 0;
	calls.length = 0;
	localStorage.clear();
	// The servers' own alerts (recoveryAlertsScreen.test.ts): none answers here
	vi.stubGlobal('fetch', async () => Promise.reject(new TypeError('Failed to fetch')));
});
afterEach(() => store?.stopWatching());

const started = async () => {
	store = useRecoveryRoundsStore();
	await store.check();
	return store;
};

describe('watching the owner’s backup', () => {
	it('shows a live round, and nothing before the backup is registered or once it is revoked', async () => {
		slot = { run: { secretId: ID, step: 'submitted' } };
		const s = await started();
		expect(s.shown).toBeNull();
		slot = { run: { secretId: ID, step: 'done', fee: { kind: 'relayer' } } };
		await s.check({ fresh: true });
		expect(s.shown).toMatchObject({ secretId: ID, round: 4, phase: 'voting' });
		H.revoked = true;
		await s.check({ fresh: true });
		expect(s.shown).toBeNull();
	});

	it('reads the slot once, and the secret only while a round is live', async () => {
		chainState = RoundState.None;
		const s = await started();
		await s.check({ fresh: true });
		await s.check({ fresh: true });
		expect(H.slotReads).toBe(1);
		expect(H.chain.stateReads).toBe(3);
		expect(H.chain.secretReads).toBe(0);
		chainState = RoundState.TimeLock;
		await s.check({ fresh: true });
		expect(H.chain.secretReads).toBe(1);
		expect(H.slotReads).toBe(1);
	});

	it('reads the slot again when the backup changes here, and keeps watching the record during a reshare', async () => {
		const s = await started();
		expect(H.slotReads).toBe(1);
		slot = { run: { secretId: ID, step: 'done', fee: { kind: 'self' } }, reshare: { secretId: ID, step: 'submitted', reshareOf: { secretId: ID, version: 1 } } };
		backupStore.run = { secretId: ID, step: 'done', revokedAt: undefined, fee: { kind: 'self' } };
		await nextTick();
		await s.check();
		expect(H.slotReads).toBe(2);
		expect(s.shown).toMatchObject({ secretId: ID });
		await s.stop(s.shown);
		expect(calls.at(-1)).toMatchObject({ via: 'self' });
		backupStore.run = { secretId: ID, step: 'done', revokedAt: 9 };
		slot = { run: { secretId: ID, step: 'done', revokedAt: 9 } };
		await nextTick();
		await s.check();
		expect(s.shown).toBeNull();
	});

	it('reads the slot again only for a real change of the backup, not a record read again unchanged', async () => {
		backupStore.run = { secretId: ID, step: 'done', fee: { kind: 'relayer' } };
		const s = await started();
		await nextTick();
		await s.check();
		const reads = H.slotReads;
		backupStore.run = { secretId: ID, step: 'done', fee: { kind: 'relayer' } };
		await nextTick();
		await s.check();
		expect(H.slotReads).toBe(reads);
		backupStore.run = { secretId: ID, step: 'done', fee: { kind: 'relayer', url: 'https://mine.example' } };
		await nextTick();
		await s.check();
		expect(H.slotReads).toBe(reads + 1);
		backupStore.reshare = { step: 'prepared' };
		await nextTick();
		await s.check();
		expect(H.slotReads).toBe(reads + 2);
	});

	it('stops the round through the free service, without reading the slot again, and shows the round gone', async () => {
		const s = await started();
		await s.stop(s.shown);
		expect(calls).toEqual([
			{ sign: 'CancelRecovery', id: ID, key: '0x' + '0c'.repeat(32) },
			expect.objectContaining({ via: 'relayer:https://relay.example' }),
		]);
		expect(H.slotReads).toBe(1);
		expect(s.shown).toBeNull();
	});

	it('stops a round without a record of its secret through the free service, or from the owner’s address where there is none', async () => {
		const OTHER = '0x' + 'cd'.repeat(32);
		slot = { run: { secretId: ID, step: 'done', fee: { kind: 'relayer', url: 'https://mine.example' } } };
		const s = await started();
		await s.stop({ secretId: OTHER, round: 1 });
		// The record's own way to pay is for its own secret
		expect(calls.at(-1)).toMatchObject({ via: 'relayer:https://relay.example', body: { id: OTHER } });

		s.stopWatching();
		setActivePinia(createPinia());
		H.relayerUrl = null;
		const without = await started();
		await without.stop({ secretId: OTHER, round: 1 });
		expect(calls.at(-1)).toMatchObject({ via: 'self', body: { id: OTHER } });
		await without.stop({ secretId: ID, round: 1 });
		expect(calls.at(-1)).toMatchObject({ via: 'relayer:https://mine.example' });
	});

	it('after a stop, checks afresh even while an older check is still in flight', async () => {
		const s = await started();
		let release;
		H.gate = new Promise((r) => (release = r));
		const older = s.check({ fresh: true }); // asks while the round is live, answered late
		await Promise.resolve();
		const stopping = s.stop(s.shown); // the veto ends the round meanwhile
		await new Promise((r) => setTimeout(r, 0));
		H.gate = null;
		release();
		await Promise.all([older, stopping]);
		expect(s.shown).toBeNull();
	});

	it('shows a round acknowledged while voting again once it elects a device', async () => {
		const s = await started();
		s.acknowledge(s.shown);
		chainState = RoundState.TimeLock;
		H.recipient = '0x' + '22'.repeat(20);
		await s.check({ fresh: true });
		expect(s.shown).toMatchObject({ phase: 'timelock', recipient: H.recipient });
		s.acknowledge(s.shown);
		expect(s.shown).toBeNull();
	});

	it('hides a round the owner says is theirs, on this device, for that round only', async () => {
		const s = await started();
		s.acknowledge(s.shown);
		expect(s.shown).toBeNull();
		expect(JSON.parse(localStorage.getItem(`buckitup:recovery-ack:${OWNER}`))).toEqual({ [ID]: { round: 4, recipient: null } });
	});
});

describe('polling', () => {
	it('checks only while the app is shown, and not again on a return within half a minute', async () => {
		vi.useFakeTimers();
		const visibility = vi.spyOn(document, 'visibilityState', 'get');
		try {
			visibility.mockReturnValue('visible');
			store = useRecoveryRoundsStore();
			await vi.advanceTimersByTimeAsync(0);
			const first = H.chain.stateReads;
			document.dispatchEvent(new Event('visibilitychange'));
			await vi.advanceTimersByTimeAsync(0);
			expect(H.chain.stateReads).toBe(first);
			await vi.advanceTimersByTimeAsync(31_000);
			document.dispatchEvent(new Event('visibilitychange'));
			await vi.advanceTimersByTimeAsync(0);
			expect(H.chain.stateReads).toBe(first + 1);

			visibility.mockReturnValue('hidden');
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			expect(H.chain.stateReads).toBe(first + 1);
			visibility.mockReturnValue('visible');
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			expect(H.chain.stateReads).toBe(first + 2);
		} finally {
			visibility.mockRestore();
			vi.useRealTimers();
		}
	});
});

describe('the banner', () => {
	it('offers Stop it, and It’s me only after a second confirmation', async () => {
		const s = await started();
		const fire = vi.fn(async () => ({ isConfirmed: false }));
		const w = mount(RecoveryAlertBanner, { global: { provide: { $swal: { fire } } } });
		expect(w.text()).toContain('Someone started recovering your account');
		await w.findAll('button')[1].trigger('click');
		await Promise.resolve();
		// The app’s dialogs have no confirm button unless they ask for one
		expect(fire).toHaveBeenCalledWith(expect.objectContaining({ showConfirmButton: true }));
		expect(s.shown).not.toBeNull();
		await w.findAll('button')[0].trigger('click');
		await new Promise((r) => setTimeout(r, 0));
		expect(calls.some((c) => c.sign === 'CancelRecovery')).toBe(true);
		w.unmount();
	});

	it('never hides a round without the owner confirming it', async () => {
		const s = await started();
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const errors = [];
		const w = mount(RecoveryAlertBanner, { global: { config: { errorHandler: (e) => errors.push(e) } } });
		await w.findAll('button')[1].trigger('click');
		await new Promise((r) => setTimeout(r, 0));
		expect(s.shown).not.toBeNull();
		w.unmount();
	});

	it('ticks its countdown only while a round is shown', async () => {
		vi.useFakeTimers();
		try {
			chainState = RoundState.None;
			store = useRecoveryRoundsStore();
			await vi.advanceTimersByTimeAsync(0);
			const w = mount(RecoveryAlertBanner, { global: { provide: { $swal: { fire: vi.fn() } } } });
			await vi.advanceTimersByTimeAsync(0);
			const idle = vi.getTimerCount(); // the stores' polls, no countdown
			chainState = RoundState.Voting;
			await store.check({ fresh: true });
			await nextTick();
			expect(vi.getTimerCount()).toBe(idle + 1);
			chainState = RoundState.None;
			await store.check({ fresh: true });
			await nextTick();
			expect(vi.getTimerCount()).toBe(idle);
			w.unmount();
		} finally {
			vi.useRealTimers();
		}
	});
});
