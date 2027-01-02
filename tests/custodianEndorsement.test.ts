// The owner's endorsement of a custodian node: the bytes it signs, the URLs
// it takes, and the draft it is built from.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { toBytes } from '@buckitup/pq-client/signature';
import {
	CustodianError, fetchDraft, fetchGatewayState, fetchNodeState, nodeUrlOf, parseDraft, postEndorsement, signEndorsement, urlProblem,
	type EndorsementDraft,
} from '@/lib/recovery/custodian';
import { makeTestIdentity } from './helpers/signedFixtures';
import { CONTRACT, DEVICE_ID, DIRECT, NODE_ID, bot, custodianServer, nodeKey, via } from './helpers/custodianServer';

const OTHER = `n_${'0'.repeat(32)}`;
const BASE = 'http://localhost/recovery/node';
const owner = makeTestIdentity(5);
const draft: EndorsementDraft = {
	nodeId: NODE_ID, chain: 'eip155:10', contract: CONTRACT, deviceId: DEVICE_ID, witness: { userHash: bot.userHash }, candidates: [], current: null,
};
const json = (body: unknown, status = 200) => Response.json(body, { status });
const answering = (...answers: Response[]) => vi.fn(async () => answers.length > 1 ? answers.shift()! : answers[0].clone()) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

afterEach(() => vi.useRealTimers());

describe('urlProblem', () => {
	it.each([
		DIRECT, 'https://home.example:4444/recovery/node', 'https://home.example/a/b/recovery/node',
		via('gw.example'), 'https://gw.example/chat/recovery/via/' + NODE_ID,
	])('takes %s', (url) => expect(urlProblem(url, NODE_ID)).toBeNull());

	it.each([
		'http://home.example/recovery/node', 'https://192.168.0.5/recovery/node', 'https://buckitup.local/recovery/node', 'https://localhost/recovery/node',
		'https://home.example:443/recovery/node', 'https://home.example:70000/recovery/node', 'https://Home.example/recovery/node',
		'https://home.example/recovery/node/', 'https://home.example/../recovery/node', 'https://home.example/recovery/node?a=1', 'https://home.example/other',
		'https://home.example/recovery/node\nhttps://x.example', `https://gw.example/recovery/via/${NODE_ID}/recovery/node`,
	])('refuses %s', (url) => expect(urlProblem(url, NODE_ID)).toBe('invalid_url'));

	it('refuses the path of another node', () => expect(urlProblem(via('gw.example', OTHER), NODE_ID)).toBe('foreign_gateway'));
});

describe('nodeUrlOf', () => {
	it.each([
		['gw.example', via('gw.example')], [' https://GW.example/ ', via('gw.example')], ['https://gw.example:443', via('gw.example')],
		['gw.example:4444', via('gw.example:4444')], ['https://gw.example/chat/', `https://gw.example/chat/recovery/via/${NODE_ID}`], [via('gw.example'), via('gw.example')],
		[DIRECT, DIRECT], [' https://HOME.example/recovery/node/ ', DIRECT], ['home.example/a/recovery/node', 'https://home.example/a/recovery/node'],
	])('reads %s', (typed, url) => expect(nodeUrlOf(typed, NODE_ID)).toEqual({ url }));

	it.each(['', '192.168.0.5', 'buckitup.local', 'http://gw.example', 'https://me:pw@gw.example', 'https://gw.example/?x=1', 'two words',
		'https://home.example/recovery', 'https://home.example/recovery/node/info', 'https://gw.example/recovery/via', `https://gw.example/recovery/via/${NODE_ID}/health`])('refuses %j', (typed) =>
		expect(nodeUrlOf(typed, NODE_ID)).toEqual({ problem: 'invalid_url' }));

	it('refuses the address of another node', () => expect(nodeUrlOf(via('gw.example', OTHER), NODE_ID)).toEqual({ problem: 'foreign_gateway' }));
});

describe('parseDraft', () => {
	const body = (changes = {}) => {
		const server = custodianServer();
		server.draftChanges = changes;
		return server.route(`${BASE}/endorsement/draft`)!.json();
	};

	it('reads what the server offers, without the URLs a node cannot be endorsed at', async () => {
		expect(parseDraft(await body({ url_candidates: ['http://10.0.0.1/recovery/node', DIRECT] }))).toEqual({ ...draft, candidates: [DIRECT] });
	});

	it.each([
		['an id its key does not give', { id: OTHER }],
		['another key', { node_pubkey: Buffer.from(nodeKey).fill(9, 1).toString('hex') }],
		['a bot whose hash is not of its key', { key_witness_bot: { user_hash: owner.userHash, sign_pkey: bot.signPkeyB64 } }],
		['no bot', { key_witness_bot: null }],
		['a chain that runs into the next line', { chain: `eip155:10\n${CONTRACT}` }],
		['a contract in another form', { contract: CONTRACT.toUpperCase() }],
		['a device id that widens the vouch', { device_id: '*' }],
		['a current endorsement without its URLs', { current: { operator: owner.userHash, issued_at: 1 } }],
	])('refuses %s', async (_name, changes) => expect(parseDraft(await body(changes))).toBeNull());
});

describe('signEndorsement', () => {
	it('signs the bytes chat checks', () => {
		const urls = [DIRECT, via('gw.example')];
		const e = signEndorsement(draft, urls, owner.userHash, owner.signSkey, 1_790_000_000);
		// The layout of Custodian.Descriptor.signed_bytes/1
		const bytes = ['buckitup/recovery-node/v1', NODE_ID, `${DIRECT} ${via('gw.example')}`, 'eip155:10', CONTRACT, owner.userHash, '1790000000'].join('\n');
		expect(e).toMatchObject({ operator: owner.userHash, urls, issued_at: 1_790_000_000 });
		expect(ml_dsa87.verify(toBytes(e.operator_sig), new TextEncoder().encode(bytes), toBytes(owner.signPkeyB64))).toBe(true);
	});

	it('is newer than the endorsement the node has, on a clock that is behind too', () => {
		const current = { operator: owner.userHash, urls: [DIRECT], issuedAt: 2_000 };
		expect(signEndorsement({ ...draft, current }, [DIRECT], owner.userHash, owner.signSkey, 1_000).issued_at).toBe(2_001);
	});

	it.each([
		['no URL', [], 'malformed'], ['a URL twice', [DIRECT, DIRECT], 'malformed'],
		['too many', Array.from({ length: 17 }, (_, i) => via(`g${i}.example`)), 'malformed'], ['the URL of another node', [via('gw.example', OTHER)], 'foreign_gateway'],
	])('does not sign %s', (_name, urls, reason) =>
		expect(() => signEndorsement(draft, urls, owner.userHash, owner.signSkey)).toThrow(expect.objectContaining({ reason })));
});

describe('postEndorsement', () => {
	const endorsement = { operator: owner.userHash, urls: [DIRECT], issued_at: 1, operator_sig: 'x' };
	const wait = vi.fn(async () => {});

	it('asks again while the vouches are on their way to the check', async () => {
		const fetchImpl = answering(json({ error: 'witness_not_vouched' }, 403), json({ error: 'witness_not_vouched' }, 403), json({ status: 'endorsed' }));
		await postEndorsement(BASE, endorsement, { fetch: fetchImpl, wait });
		expect(fetchImpl).toHaveBeenCalledTimes(3);
	});

	it('gives up on a vouch the server does not count', async () => {
		const fetchImpl = answering(json({ error: 'witness_not_vouched' }, 403));
		await expect(postEndorsement(BASE, endorsement, { fetch: fetchImpl, wait })).rejects.toMatchObject({ reason: 'witness_not_vouched' });
		expect(fetchImpl).toHaveBeenCalledTimes(5);
	});

	it.each([['bad_signature', 403], ['not_newer', 409], ['issued_in_future', 422]])('reports %s at once', async (error, status) => {
		const fetchImpl = answering(json({ error }, status));
		await expect(postEndorsement(BASE, endorsement, { fetch: fetchImpl, wait })).rejects.toEqual(new CustodianError(error, status));
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});
});

describe('what the server and its gateways answer', () => {
	it('names why there is no draft', async () => {
		await expect(fetchDraft(BASE, { fetch: answering(json({ error: 'not_running', reason: 'disabled' }, 503)) })).rejects.toMatchObject({ reason: 'disabled' });
		await expect(fetchDraft(BASE, { fetch: answering(json({}, 404)) })).rejects.toMatchObject({ reason: 'unsupported' });
		await expect(fetchDraft(BASE, { fetch: answering(new Response('<!doctype html>')) })).rejects.toMatchObject({ reason: 'unsupported' });
	});

	it('tells a running node from one that is down', async () => {
		const state = (body: unknown, status = 200) => fetchNodeState(BASE, { fetch: answering(json(body, status)) });
		expect(await state({ urls: [DIRECT] })).toEqual({ state: 'running', urls: [DIRECT] });
		expect(await state({ reason: 'not_endorsed' })).toEqual({ state: 'down', reason: 'not_endorsed' });
		expect(await state({ error: 'not_running', reason: 'witness_not_vouched' }, 503)).toEqual({ state: 'down', reason: 'witness_not_vouched' });
	});

	it('tells an open tunnel from a gateway without one', async () => {
		const state = (answer: Response) => fetchGatewayState(via('gw.example'), NODE_ID, { fetch: answering(answer) });
		expect(await state(json({ nodeId: NODE_ID }))).toBe('connected');
		expect(await state(json({ error: 'not_running', reason: 'starting' }, 503))).toBe('connected');
		expect(await state(json({ nodeId: OTHER }))).toBe('not_a_gateway');
		expect(await state(json({ error: 'no_tunnel' }, 503))).toBe('no_tunnel');
		expect(await state(json({ error: 'timeout' }, 504))).toBe('no_answer');
		expect(await state(json({ error: 'not_found' }, 404))).toBe('not_a_gateway');
		const down = vi.fn(async () => { throw new TypeError('Failed to fetch'); }) as unknown as typeof fetch;
		expect(await fetchGatewayState(via('gw.example'), NODE_ID, { fetch: down })).toBe('no_answer');
	});
});
