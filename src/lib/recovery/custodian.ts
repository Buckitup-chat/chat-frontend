// The owner's side of the custodian node on the connected server (chat repo:
// pq_recovery_services § The owner's endorsement, pq_recovery_node_gateway
// § The descriptor names several URLs): what the node offers to endorse, the
// URLs it may be endorsed with, the endorsement signed here, and how the node
// and its gateways answer.
//
// The server says what its node is; what gets signed is built here, from the
// draft and the URLs on the screen.
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { toBase64, toBytes } from '@buckitup/pq-client/signature';
import { userHashOf } from '@buckitup/pq-client/verifyCard';
import { NodeError, call, descriptorBytes, nodeIdOf, type NodeClientOptions } from './nodeClient';

/** The server's own witness: the account that alerts the owners of the shares its node keeps. */
export interface WitnessBot {
	userHash: string;
}

/** What the owner endorses, as the screen shows it. */
export interface EndorsementDraft {
	nodeId: string;
	/** CAIP-2. */
	chain: string;
	contract: string;
	deviceId: string;
	witness: WitnessBot;
	/** URLs the server suggests, those a node may be endorsed with. */
	candidates: string[];
	current: { operator: string; urls: string[]; issuedAt: number } | null;
}

/** A refusal by the server or its node, `reason` as it names it. */
export class CustodianError extends Error {
	constructor(readonly reason: string, readonly status: number) {
		super(`custodian: ${reason}`);
	}
}

/* --------------------------------- URLs --------------------------------- */

export const MAX_URLS = 16;

// Custodian.NodeUrl's rule: the canonical https form, a dotted name that is
// neither an IP address nor `.local`, a plain path.
const BASE = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+([a-z](?:[a-z0-9-]*[a-z0-9])?)(?::([1-9][0-9]{0,4}))?((?:\/[A-Za-z0-9._~-]+)*)$/;

export type UrlProblem = 'invalid_url' | 'foreign_gateway';

/** Why the node `nodeId` cannot be endorsed at `url`, or null when it can. */
export const urlProblem = (url: string, nodeId: string): UrlProblem | null => {
	const [, tld, port, path] = BASE.exec(url) ?? [];
	if (!tld || tld === 'local') return 'invalid_url';
	if (port && (port === '443' || Number(port) > 65535)) return 'invalid_url';
	const segments = path.split('/').filter(Boolean);
	if (segments.some((s) => s === '.' || s === '..')) return 'invalid_url';
	const vias = segments.filter((s, i) => s === 'recovery' && segments[i + 1] === 'via').length;
	const [recovery, via, id] = segments.slice(-3);
	if (vias === 1 && segments.length >= 3 && recovery === 'recovery' && via === 'via') return id === nodeId ? null : 'foreign_gateway';
	return vias === 0 && segments.slice(-2).join('/') === 'recovery/node' ? null : 'invalid_url';
};

export const isGatewayUrl = (url: string): boolean => /\/recovery\/via\/[^/]+$/.test(url);

/**
 * The node's URL the owner typed: its own, as it is, or one at a gateway, as
 * the gateway's address alone or the full URL. Another path under `recovery`
 * is a route of that server and leads to no node.
 */
export const nodeUrlOf = (typed: string, nodeId: string): { url: string } | { problem: UrlProblem } => {
	const text = typed.trim();
	let parsed: URL;
	try {
		parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
	} catch {
		return { problem: 'invalid_url' };
	}
	if (parsed.username || parsed.password || parsed.search || parsed.hash) return { problem: 'invalid_url' };
	const base = parsed.origin + parsed.pathname.replace(/\/+$/, '');
	const whole = isGatewayUrl(base) || base.endsWith('/recovery/node');
	if (!whole && parsed.pathname.split('/').includes('recovery')) return { problem: 'invalid_url' };
	const url = whole ? base : `${base}/recovery/via/${nodeId}`;
	const problem = urlProblem(url, nodeId);
	return problem ? { problem } : { url };
};

/* --------------------------------- draft --------------------------------- */

const isRecord = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const isText = (v: unknown, form: RegExp): v is string => typeof v === 'string' && form.test(v);
const isUrlList = (v: unknown): v is string[] => Array.isArray(v) && v.every((u) => typeof u === 'string');

/** The hash of the key the server names its witness by, or null when they do not belong together. */
const witnessOf = (bot: unknown): WitnessBot | null => {
	if (!isRecord(bot) || typeof bot.sign_pkey !== 'string') return null;
	try {
		return userHashOf(toBytes(bot.sign_pkey)) === bot.user_hash ? { userHash: bot.user_hash } : null;
	} catch {
		return null;
	}
};

const nodeKeyIsOf = (id: string, key: unknown): boolean => {
	try {
		return typeof key === 'string' && nodeIdOf(key) === id;
	} catch {
		return false;
	}
};

/**
 * A draft the owner can be shown, or null. Each field has its exact form: one
 * with a line break or a space in it would sign as other fields than it shows.
 */
export const parseDraft = (body: unknown): EndorsementDraft | null => {
	if (!isRecord(body)) return null;
	const { id, chain, contract, device_id: deviceId, current } = body;
	const witness = witnessOf(body.key_witness_bot);
	if (!isText(id, /^n_[0-9a-f]{32}$/) || !nodeKeyIsOf(id, body.node_pubkey) || !witness) return null;
	if (!isText(chain, /^eip155:[1-9][0-9]*$/) || !isText(contract, /^0x[0-9a-f]{40}$/) || !isText(deviceId, /^[^.\s*]+$/)) return null;
	const endorsed = isRecord(current) && typeof current.operator === 'string' && isUrlList(current.urls) && Number.isSafeInteger(current.issued_at);
	if (current && !endorsed) return null;
	return {
		nodeId: id,
		chain,
		contract,
		deviceId,
		witness,
		candidates: isUrlList(body.url_candidates) ? body.url_candidates.filter((url) => !urlProblem(url, id)) : [],
		current: endorsed ? { operator: current.operator, urls: current.urls, issuedAt: current.issued_at } : null,
	};
};

/** What a refusal's body names: `not_running` carries why beside it. */
const refusal = (r: { status: number; body: any }): CustodianError => {
	const named = r.body?.error === 'not_running' ? r.body.reason : r.body?.error;
	return new CustodianError(typeof named === 'string' ? named : r.status === 404 ? 'unsupported' : 'unexpected_answer', r.status);
};

/** The draft of the node at `base` (`<server>/recovery/node`). */
export const fetchDraft = async (base: string, opts: NodeClientOptions = {}): Promise<EndorsementDraft> => {
	const r = await call(base, '/endorsement/draft', {}, opts);
	if (r.status !== 200) throw refusal(r);
	const draft = parseDraft(r.body);
	// A server without these routes answers its web app's page
	if (!draft) throw new CustodianError(r.body === null ? 'unsupported' : 'unexpected_answer', r.status);
	return draft;
};

/* ------------------------------ endorsement ------------------------------ */

export interface Endorsement {
	operator: string;
	urls: string[];
	issued_at: number;
	operator_sig: string;
}

/** The owner's endorsement of `draft` at `urls`, in their order, newer than the one the node has. */
export const signEndorsement = (
	draft: EndorsementDraft,
	urls: readonly string[],
	operator: string,
	signSkey: Uint8Array,
	now: number = Math.floor(Date.now() / 1000),
): Endorsement => {
	if (!urls.length || urls.length > MAX_URLS || new Set(urls).size !== urls.length) throw new CustodianError('malformed', 0);
	const problem = urls.map((url) => urlProblem(url, draft.nodeId)).find(Boolean);
	if (problem) throw new CustodianError(problem, 0);
	const issuedAt = Math.max(now, (draft.current?.issuedAt ?? 0) + 1);
	const bytes = descriptorBytes({ id: draft.nodeId, urls: [...urls], chain: draft.chain, contract: draft.contract, operator, issued_at: issuedAt });
	return { operator, urls: [...urls], issued_at: issuedAt, operator_sig: toBase64(ml_dsa87.sign(bytes, signSkey)) };
};

const VOUCH_TRIES = 5;

/**
 * Posts `endorsement`. Vouches posted just before may take a moment to reach
 * where the server checks them, so `witness_not_vouched` is asked again about
 * every second; the refusal changed nothing, and the same endorsement stands.
 */
export const postEndorsement = async (
	base: string,
	endorsement: Endorsement,
	{ wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms)), ...opts }: NodeClientOptions & { wait?: (ms: number) => Promise<void> } = {},
): Promise<void> => {
	const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(endorsement) };
	for (let tries = 1; ; tries++) {
		const r = await call(base, '/endorsement', init, opts);
		if (r.status === 200 && r.body?.status === 'endorsed') return;
		const refused = refusal(r);
		if (refused.reason !== 'witness_not_vouched' || tries === VOUCH_TRIES) throw refused;
		await wait(1_000);
	}
};

/* --------------------------------- state --------------------------------- */

export type NodeState = { state: 'running'; urls: string[] } | { state: 'down'; reason: string };

/** Whether the server's node runs, at which URLs, and otherwise why not. */
export const fetchNodeState = async (base: string, opts: NodeClientOptions = {}): Promise<NodeState> => {
	const r = await call(base, '/info', {}, opts);
	if (r.status !== 200) return { state: 'down', reason: refusal(r).reason };
	if (typeof r.body?.reason === 'string') return { state: 'down', reason: r.body.reason };
	if (!isUrlList(r.body?.urls)) return { state: 'down', reason: 'unexpected_answer' };
	return { state: 'running', urls: r.body.urls };
};

/** Whether the node answers through a gateway: its tunnel is open, the gateway has none, or the gateway itself gives no answer. */
export type GatewayState = 'connected' | 'no_tunnel' | 'no_answer' | 'not_a_gateway';

export const fetchGatewayState = async (url: string, nodeId: string, opts: NodeClientOptions = {}): Promise<GatewayState> => {
	try {
		const { status, body } = await call(url, '/health', {}, opts);
		if (status === 200) return body?.nodeId === nodeId ? 'connected' : 'not_a_gateway';
		// `not_running` is the node's own answer, which came through the tunnel
		if (body?.error === 'not_running') return 'connected';
		if (body?.error === 'no_tunnel') return 'no_tunnel';
		return status === 404 ? 'not_a_gateway' : 'no_answer';
	} catch (e) {
		if (e instanceof NodeError) return 'no_answer';
		throw e;
	}
};
