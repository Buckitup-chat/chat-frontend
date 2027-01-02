import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import type { ContactVouchSession } from '@/lib/data/contactVouches';
import { readDeviceIdentity } from '@/lib/data/deviceOwner';
import { resolveSigningKey } from '@/lib/data/keyCustody';
import { WitnessVouchError, readWitnessVouch, revokeWitness, vouchForWitness } from '@/lib/data/witnessVouches';
import {
	CustodianError, MAX_URLS, fetchDraft, fetchGatewayState, fetchNodeState, isGatewayUrl, nodeUrlOf, postEndorsement, signEndorsement,
	type EndorsementDraft, type GatewayState, type NodeState, type UrlProblem,
} from '@/lib/recovery/custodian';
import { NodeError } from '@/lib/recovery/nodeClient';

export type CustodianAction = 'endorse' | 'vouch' | 'revoke';
/** Why an address the owner typed was not added. */
export type AddProblem = UrlProblem | 'too_many';

/** Down reasons that end by themselves shortly after an endorsement and a vouch. */
const SETTLING = ['starting', 'not_endorsed', 'witness_not_vouched'];
/** The server starts, stops and moves its node a moment after it takes a vouch or an endorsement. */
const SETTLE_POLL_MS = 2_000;
const SETTLE_POLLS = 15;

/** What went wrong with the row itself reads differently for a revocation. */
const ROW_FAILURES = ['waiting', 'rejected', 'unsent'];

const reasonOf = (error: unknown, action?: CustodianAction): string => {
	if (error instanceof CustodianError) return error.reason;
	if (error instanceof WitnessVouchError) return `${action === 'revoke' && ROW_FAILURES.includes(error.reason) ? 'revoke' : 'vouch'}_${error.reason}`;
	return error instanceof NodeError ? 'no_answer' : 'failed';
};

/**
 * The custodian node of the server at `base` (`<server>/recovery/node`), for
 * the account `userHash`: what it is, the URLs the owner puts on its
 * endorsement, and the vouch it runs under. `sessionOf` opens the account's
 * signing session, null once another account is open.
 */
export function useCustodianNode(base: string | null, userHash: Ref<string | null>, sessionOf: (userHash: string) => ContactVouchSession | null) {
	/** null while it loads; `problem` says why there is nothing to show. */
	const draft = shallowRef<EndorsementDraft | null>(null);
	const problem = ref<string | null>(null);
	const node = shallowRef<NodeState | null>(null);
	/** Whether the owner vouches for the server's witness; null when it cannot be read. */
	const vouched = ref<boolean | null>(null);
	/** Whether any part of that vouch is in force, so there is something to revoke. */
	const revocable = ref(false);
	const gateways = ref<Record<string, GatewayState>>({});
	/** The URLs to endorse, in the owner's order. */
	const picked = ref<string[]>([]);
	const typed = ref<string[]>([]);
	const busy = ref<CustodianAction | null>(null);
	const error = ref<string | null>(null);

	/** The node and the account `picked` and `typed` belong to: they outlive a read that fails. */
	let picksOf: string | null = null;
	let generation = 0;
	let settle: ReturnType<typeof setTimeout> | null = null;
	const stopSettling = () => {
		if (settle) clearTimeout(settle);
		settle = null;
	};

	/** The endorsement in force when it is this account's. */
	const endorsed = computed(() => (draft.value?.current?.operator === userHash.value ? draft.value?.current ?? null : null));
	const offered = computed(() => {
		const d = draft.value;
		return d ? [...new Set([...(endorsed.value?.urls ?? []), ...d.candidates, ...typed.value])] : [];
	});

	const readGateways = async (d: EndorsementDraft, state: NodeState, stale: () => boolean) => {
		const urls = state.state === 'running' ? state.urls.filter(isGatewayUrl) : [];
		const states = await Promise.all(urls.map(async (url) => [url, await fetchGatewayState(url, d.nodeId)] as const));
		if (!stale()) gateways.value = Object.fromEntries(states);
	};

	/** What changes by itself: whether the node runs, the vouch and the gateways. The draft on the screen stays. */
	const readState = async (d: EndorsementDraft, owner: string, stale: () => boolean): Promise<NodeState | null> => {
		const [state, vouch] = await Promise.all([
			fetchNodeState(base!).catch((e): NodeState => ({ state: 'down', reason: reasonOf(e) })),
			readWitnessVouch(owner, d.witness.userHash, d.deviceId).catch((e) => {
				console.warn('[custodian] the witness vouch could not be read:', e);
				return null;
			}),
		]);
		if (stale()) return null;
		node.value = state;
		vouched.value = vouch?.whole ?? null;
		revocable.value = vouch?.any ?? false;
		// Waited for, so that `settled` sees the gateways of this read, and no older read ends after a newer one
		await readGateways(d, state, stale);
		return stale() ? null : state;
	};

	const refresh = async (): Promise<void> => {
		const mine = ++generation;
		const stale = () => mine !== generation;
		const owner = userHash.value;
		stopSettling();
		if (!owner || !base) {
			draft.value = null;
			problem.value = 'unsupported';
			return;
		}
		try {
			const device = await readDeviceIdentity();
			if (stale()) return;
			if (device.kind !== 'identity') throw new CustodianError(device.kind === 'no-answer' ? 'no_answer' : 'unexpected_answer', 0);
			if (device.identity.adminHash !== owner) throw new CustodianError(device.identity.adminHash ? 'not_owner' : 'no_owner', 0);
			const next = await fetchDraft(base);
			if (stale()) return;
			if (next.deviceId !== device.identity.deviceId) throw new CustodianError('unexpected_answer', 0);
			draft.value = next;
			problem.value = null;
			const subject = `${next.nodeId} ${owner}`;
			if (picksOf !== subject) {
				picksOf = subject;
				typed.value = [];
				picked.value = [...(endorsed.value?.urls ?? [])];
			}
			await readState(next, owner, stale);
		} catch (e) {
			if (stale()) return;
			draft.value = null;
			node.value = null;
			problem.value = reasonOf(e);
		}
	};

	/** Whether the node does what the vouch and the endorsement say, and its gateways reach it. */
	const settled = (): boolean => {
		const state = node.value;
		if (!state || vouched.value === null) return true;
		if (state.state === 'down') return !vouched.value || !SETTLING.includes(state.reason);
		if (!vouched.value) return false;
		if (!endorsed.value) return true;
		return state.urls.join(' ') === endorsed.value.urls.join(' ')
			&& state.urls.filter(isGatewayUrl).every((url) => gateways.value[url] === 'connected');
	};

	/** Reads the state until what was just done shows in it. */
	const settleState = (polls = SETTLE_POLLS) => {
		const d = draft.value;
		const owner = userHash.value;
		const mine = generation;
		stopSettling();
		if (!d || !owner || !polls || settled()) return;
		settle = setTimeout(async () => {
			const stale = () => mine !== generation;
			if (!stale() && await readState(d, owner, stale)) settleState(polls - 1);
		}, SETTLE_POLL_MS);
	};

	const act = async (action: CustodianAction, work: (d: EndorsementDraft, session: ContactVouchSession) => Promise<void>): Promise<boolean> => {
		// What the screen shows now is what gets signed, whatever is read meanwhile
		const d = draft.value;
		const owner = userHash.value;
		if (busy.value || !d || !owner) return false;
		busy.value = action;
		error.value = null;
		let done = false;
		try {
			const session = sessionOf(owner);
			if (!session) throw new WitnessVouchError('session');
			await work(d, session);
			done = true;
		} catch (e) {
			console.warn(`[custodian] ${action} failed:`, e);
			if (userHash.value === owner) error.value = reasonOf(e, action);
		} finally {
			busy.value = null;
		}
		if (userHash.value === owner) {
			await refresh();
			if (done) settleState();
		}
		return done;
	};

	/** Vouches for the witness where needed, then signs and posts the endorsement of the picked URLs. */
	const endorse = () => {
		const urls = [...picked.value];
		return act('endorse', async (d, session) => {
			await vouchForWitness(session, d.witness.userHash, d.deviceId);
			const signSkey = await resolveSigningKey(session.signingKey);
			if (!session.stillCurrent()) throw new WitnessVouchError('session');
			await postEndorsement(base!, signEndorsement(d, urls, session.issuerHash, signSkey));
		});
	};
	const vouch = () => act('vouch', (d, session) => vouchForWitness(session, d.witness.userHash, d.deviceId));
	const revoke = () => act('revoke', (d, session) => revokeWitness(session, d.witness.userHash, d.deviceId));

	const toggle = (url: string) => {
		if (picked.value.includes(url)) picked.value = picked.value.filter((u) => u !== url);
		else if (picked.value.length < MAX_URLS) picked.value = [...picked.value, url];
	};
	/** Moves a picked URL one place towards the first. */
	const raise = (url: string) => {
		const at = picked.value.indexOf(url);
		if (at < 1) return;
		const urls = [...picked.value];
		urls.splice(at - 1, 2, url, urls[at - 1]);
		picked.value = urls;
	};
	/** Adds the address the owner typed and picks it; returns what is wrong with it. */
	const addUrl = (text: string): AddProblem | null => {
		const d = draft.value;
		if (!d) return 'invalid_url';
		const read = nodeUrlOf(text, d.nodeId);
		if ('problem' in read) return read.problem;
		if (picked.value.length >= MAX_URLS && !picked.value.includes(read.url)) return 'too_many';
		if (!offered.value.includes(read.url)) typed.value = [...typed.value, read.url];
		if (!picked.value.includes(read.url)) toggle(read.url);
		return null;
	};

	const changed = computed(() => picked.value.join(' ') !== (endorsed.value?.urls ?? []).join(' '));

	watch(userHash, () => {
		draft.value = null;
		problem.value = null;
		node.value = null;
		vouched.value = null;
		revocable.value = false;
		gateways.value = {};
		error.value = null;
		void refresh();
	}, { immediate: true });

	onScopeDispose(() => {
		generation++;
		stopSettling();
	});

	return { draft, problem, node, vouched, revocable, gateways, endorsed, offered, picked, changed, busy, error, refresh, endorse, vouch, revoke, toggle, raise, addUrl };
}
