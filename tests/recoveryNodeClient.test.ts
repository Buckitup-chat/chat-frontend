// The node plane, protocol v3. The pinned values are the SDK's
// (backitup-secret-recovery-sdk, feat/node-protocol-v3: nodeIdOf,
// signNodeDescriptor, encryptNodeRelease with a fixed ephemeral key and iv,
// buildNode*Message), so the node, the SDK and this client agree byte for byte.
import { describe, it, expect } from 'vitest';
import { SigningKey, computeAddress, verifyMessage } from 'ethers';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import * as secp from '@noble/secp256k1';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { sha3_256 } from '@noble/hashes/sha3';
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils';
import { toBase64 } from '@buckitup/pq-client/signature';
import type { VerifiedCard } from '@buckitup/pq-client/verifyCard';
import {
	NodeError,
	depositMessage,
	depositShare,
	fetchDescriptor,
	descriptorBytes,
	holdingOf,
	isStableNodeUrl,
	isPrivateHost,
	newerDescriptor,
	nodeIdOf,
	nodeIsUp,
	currentNode,
	withinBudget,
	openRelease,
	sealShare,
	releaseMessage,
	requestRelease,
	verifyDescriptor,
	type NodeDescriptor,
} from '@/lib/recovery/nodeClient';

secp.etc.hmacSha256Sync = (k, ...m) => hmac(sha256, k, concatBytes(...m));

const NODE_PRIV = '0x' + '07'.repeat(32);
const RECIPIENT_PRIV = '0x' + '09'.repeat(32);
const NODE_ID = 'n_538abbfafc74d6a13debe613540fba5f';
const NODE_PUB = '0x02989c0b76cb563971fdc9bef31ec06c3560f3249d6ee9e5d83c57625596e05f6f';
const NODE_SIG =
	'0xa38cbeeaa92ddf6dde62913e0cc1032a13c86a48de7413496792009f391103931bc8c96a765394a5b9ed5618a6a4271fe31120f5fee82d016d3ecf3db7fbf5d8';
const SHARE = '801ab3ff·ünï share';
const SHARE_ECIES =
	'0505050505050505050505050505050502531fe6068134503d2723133227c867ac8fa6c83c537e9a44c3c5bdbdcb1fe3377e25d69908a9ceb1900e7a98e282bf92df530e3b08d5733933b33099505212608b9dd07db6afab99303c54f391b9314d0e359c97ded2bba345b5da743e9b5e8c';
const SECRET_ID = '0x' + 'ab'.repeat(32);

const URL_ = 'https://node.example/recovery/node';
const deployment = { chainId: 11155111, secretRecovery: '0xD9FFD20F2DB9c774b9f0237c4837f52DCbD937a7' };
const operatorKeys = ml_dsa87.keygen(new Uint8Array(32).fill(1));
const operator: VerifiedCard = { userHash: 'u_' + 'a'.repeat(128), signPkeyB64: toBase64(operatorKeys.publicKey), name: 'op', deletedFlag: false };

const unsigned = {
	id: NODE_ID,
	urls: [URL_],
	chain: 'eip155:11155111',
	contract: '0xd9ffd20f2db9c774b9f0237c4837f52dcbd937a7',
	operator: operator.userHash,
	issued_at: 1791200000,
};
// Signed once: ML-DSA-87 signing is randomized and slow, and no case edits it.
const ENDORSED: NodeDescriptor = {
	...unsigned,
	node_pubkey: NODE_PUB,
	node_sig: NODE_SIG,
	operator_sig: toBase64(ml_dsa87.sign(descriptorBytes(unsigned), operatorKeys.secretKey)),
};
const verify = (d: unknown, { card = operator as VerifiedCard | null, url = URL_, dep = deployment } = {}) => verifyDescriptor(d, { url, deployment: dep }, card);

describe('the node id and descriptor', () => {
	it('derive as the SDK derives them', () => {
		expect(nodeIdOf(new SigningKey(NODE_PRIV).compressedPublicKey)).toBe(NODE_ID);
		expect(new TextDecoder().decode(descriptorBytes(unsigned))).toBe(
			`buckitup/recovery-node/v1\n${NODE_ID}\n${URL_}\neip155:11155111\n0xd9ffd20f2db9c774b9f0237c4837f52dcbd937a7\n${operator.userHash}\n1791200000`,
		);
		expect(() => nodeIdOf(new SigningKey(NODE_PRIV).publicKey)).toThrow(/compressed/);
	});

	it('verifies when the node signed it, for this deployment and URL, endorsed by its operator', () => {
		expect(verify(ENDORSED)).toEqual({ ok: true, descriptor: ENDORSED });
	});

	it('is refused for every field the node did not sign', () => {
		const d = ENDORSED;
		expect(verify({ ...d, issued_at: d.issued_at + 1 })).toMatchObject({ reason: 'bad_node_sig' });
		expect(verify({ ...d, operator: 'u_' + 'b'.repeat(128) })).toMatchObject({ reason: 'bad_node_sig' });
		expect(verify({ ...d, id: 'n_' + '0'.repeat(32) })).toMatchObject({ reason: 'bad_node_sig' });
		const other = new SigningKey('0x' + '08'.repeat(32));
		expect(verify({ ...d, node_pubkey: other.compressedPublicKey })).toMatchObject({ reason: 'bad_node_sig' });
	});

	it('refuses the malleated twin of the node signature', () => {
		const sig = hexToBytes(NODE_SIG.slice(2));
		const s = BigInt('0x' + bytesToHex(sig.slice(32)));
		const highS = (secp.CURVE.n - s).toString(16).padStart(64, '0');
		const twin = '0x' + bytesToHex(sig.slice(0, 32)) + highS;
		expect(verify({ ...ENDORSED, node_sig: twin })).toMatchObject({ reason: 'bad_node_sig' });
	});

	it('is refused when another node serves it, or it names another deployment', () => {
		expect(verify(ENDORSED, { url: 'https://other.example/recovery/node' })).toMatchObject({ reason: 'wrong_node' });
		expect(verify(ENDORSED, { dep: { ...deployment, chainId: 10 } })).toMatchObject({
			reason: 'wrong_deployment',
		});
	});

	it('is not offered without an endorsement its operator’s verified card checks', () => {
		expect(verify({ ...ENDORSED, operator_sig: null })).toMatchObject({ reason: 'not_endorsed' });
		expect(verify(ENDORSED, { card: null })).toMatchObject({ reason: 'operator_unknown' });
		expect(verify(ENDORSED, { card: { ...operator, userHash: 'u_' + 'c'.repeat(128) } })).toMatchObject({ reason: 'operator_unknown' });
		expect(verify(ENDORSED, { card: { ...operator, deletedFlag: true } })).toMatchObject({ reason: 'operator_unknown' });
		const stranger = ml_dsa87.keygen(new Uint8Array(32).fill(2));
		expect(verify({ ...ENDORSED, operator_sig: toBase64(ml_dsa87.sign(descriptorBytes(unsigned), stranger.secretKey)) })).toMatchObject({
			reason: 'bad_operator_sig',
		});
		expect(verify({ ...ENDORSED, operator_sig: 'not base64!' })).toMatchObject({ reason: 'bad_operator_sig' });
		expect(verify({ ...ENDORSED, issued_at: '1791200000' })).toMatchObject({ reason: 'malformed' });
	});

	it('is replaced by a newer issue', () => {
		const a = ENDORSED;
		const b = { ...a, issued_at: a.issued_at + 1 };
		expect(newerDescriptor(a, b)).toBe(b);
		expect(newerDescriptor(b, a)).toBe(b);
	});

	it('is offered only under a stable https name', () => {
		expect(isStableNodeUrl(URL_)).toBe(true);
		for (const url of [
			'http://node.example/recovery/node',
			'https://192.168.25.1/recovery/node',
			'https://[::1]/recovery/node',
			'https://buckitup.local/recovery/node',
			'https://localhost/recovery/node',
			'https://NODE.example/recovery/node',
			'https://u:p@node.example/recovery/node',
			'https://node.example/recovery/node?x=1',
			'https://node.example/recovery/node#f',
			'https://node.example/recovery/node/',
			'https://node.example/recovery/node#',
			'https://node.example/recovery/node?',
			'https://svc.internal/recovery/node',
			'https://box.lan/recovery/node',
			'https://nas.home.arpa/recovery/node',
			'https://node.localhost/recovery/node',
			'not a url',
		]) {
			expect(isStableNodeUrl(url), url).toBe(false);
		}
	});
});

describe('the signed requests', () => {
	it('are the SDK’s texts', () => {
		expect(depositMessage({ nodeId: NODE_ID, id: '0x' + 'AB'.repeat(32), version: 3, share: SHARE, nonce: 'n1', ts: 1791200000 })).toBe(
			`Backitup node share deposit v3\nnode: ${NODE_ID}\nid: ${SECRET_ID}\nversion: 3\nshare: f7f2359c2aea70e018c09c7a446de5c570e8ce7899a505ddd1e49a93ae11093c\nnonce: n1\nts: 1791200000`,
		);
		expect(releaseMessage({ nodeId: NODE_ID, id: '0x' + 'AB'.repeat(32), recipient: '0x' + 'CD'.repeat(20), nonce: 'n2', ts: 1791200001 })).toBe(
			`Backitup node share request v3\nnode: ${NODE_ID}\nid: ${SECRET_ID}\nrecipient: 0x${'cd'.repeat(20)}\nnonce: n2\nts: 1791200001`,
		);
	});
});

describe('a release', () => {
	it('opens what the SDK encrypts to the candidate key', async () => {
		expect(await openRelease(SHARE_ECIES, RECIPIENT_PRIV)).toBe(SHARE);
	});

	it('is what this client encrypts a deposit into, byte for byte', async () => {
		const fixed = { ephemeralKey: new Uint8Array(32).fill(3), iv: new Uint8Array(16).fill(5) };
		const recipient = new SigningKey(RECIPIENT_PRIV).compressedPublicKey;
		expect(await sealShare(SHARE, recipient, fixed)).toBe(SHARE_ECIES);
		expect(await sealShare(SHARE, recipient)).not.toBe(await sealShare(SHARE, recipient));
	});

	it('does not open under another key, or edited', async () => {
		await expect(openRelease(SHARE_ECIES, '0x' + '04'.repeat(32))).rejects.toThrow(/MAC/);
		const edited = SHARE_ECIES.slice(0, -2) + (SHARE_ECIES.endsWith('00') ? '01' : '00');
		await expect(openRelease(edited, RECIPIENT_PRIV)).rejects.toThrow(/MAC/);
		await expect(openRelease(SHARE_ECIES.slice(0, 100), RECIPIENT_PRIV)).rejects.toThrow(/short/);
	});
});

type Answer = { status: number; body?: unknown; text?: string };

/**
 * A fake node: records each request and answers what `answer` returns. Its
 * health check reports `healthId`, and its `/info` that node's descriptor,
 * unless `answer` handles them itself.
 */
const fakeNode = (answer: (path: string, body: any) => Answer | undefined, healthId: string | null = NODE_ID) => {
	const requests: { path: string; body: any }[] = [];
	const fetchImpl = (async (...[input, init]: Parameters<typeof fetch>) => {
		const path = String(input).slice(URL_.length);
		const body = init?.body ? JSON.parse(String(init.body)) : null;
		requests.push({ path, body });
		const own = { '/health': { nodeId: healthId }, '/info': healthId === NODE_ID ? ENDORSED : { ...ENDORSED, node_pubkey: OTHER_PUB } }[path];
		const a = answer(path, body) ?? (own && healthId ? { status: 200, body: own } : { status: 200, text: '<html></html>' });
		return new Response(a.text ?? JSON.stringify(a.body ?? {}), { status: a.status });
	}) as typeof fetch;
	return { requests, fetch: fetchImpl };
};
/** Answers `answer` everywhere but the health check and `/info`. */
const at = (answer: Answer) => (path: string) => (path === '/health' || path === '/info' ? undefined : answer);

const node = { id: NODE_ID, urls: [URL_] };
const OTHER_PUB = new SigningKey('0x' + '08'.repeat(32)).compressedPublicKey;
const OTHER_ID = nodeIdOf(OTHER_PUB);
const OWNER_PRIV = '0x' + '0b'.repeat(32);
const down = (async () => {
	throw new TypeError('fetch failed');
}) as typeof fetch;

describe('the node client', () => {
	it('deposits a share signed by the owner, as the node rebuilds it', async () => {
		const n = fakeNode(at({ status: 200, body: { ok: true, nodeId: NODE_ID, staged: true } }));
		const out = await depositShare(node, { id: '0x' + 'AB'.repeat(32), version: 2, share: SHARE }, OWNER_PRIV, { fetch: n.fetch, now: () => 1791200000 });
		expect(out).toEqual({ staged: true });
		const { path, body } = n.requests[1];
		expect(path).toBe('/shares');
		expect(body).toMatchObject({ id: SECRET_ID, version: 2, ts: 1791200000 });
		// Encrypted to the node: a gateway forwards it without reading it.
		expect(JSON.stringify(body)).not.toContain(SHARE);
		const share = await openRelease(body.share_ecies, NODE_PRIV);
		expect(share).toBe(SHARE);
		const text = depositMessage({ nodeId: NODE_ID, id: body.id, version: body.version, share, nonce: body.nonce, ts: body.ts });
		expect(verifyMessage(text, body.sig)).toBe(computeAddress(new SigningKey(OWNER_PRIV).publicKey));
	});

	it('sends no share to a URL another node, or no node, now answers', async () => {
		for (const n of [fakeNode(at({ status: 200, body: { nodeId: OTHER_ID } }), OTHER_ID), fakeNode(at({ status: 200 }), null)]) {
			await expect(depositShare(node, { id: SECRET_ID, version: 1, share: SHARE }, OWNER_PRIV, { fetch: n.fetch })).rejects.toBeInstanceOf(NodeError);
			expect(n.requests.map((r) => r.path)).toEqual(['/info']);
		}
	});

	it('asks a release as the candidate and opens it', async () => {
		const n = fakeNode(() => ({ status: 200, body: { nodeId: NODE_ID, version: 4, share_ecies: SHARE_ECIES } }));
		expect(await requestRelease(node, SECRET_ID, RECIPIENT_PRIV, { fetch: n.fetch, now: () => 1791200000 })).toEqual({ version: 4, share: SHARE });
		const [{ path, body }] = n.requests;
		const candidate = computeAddress(new SigningKey(RECIPIENT_PRIV).publicKey);
		expect(path).toBe(`/shares/${SECRET_ID}/release`);
		expect(body.recipient).toBe(candidate.toLowerCase());
		const text = releaseMessage({ nodeId: NODE_ID, id: SECRET_ID, recipient: body.recipient, nonce: body.nonce, ts: body.ts });
		expect(verifyMessage(text, body.sig)).toBe(candidate);
	});

	it('refuses an answer from another node, and reports the node\u2019s own refusal', async () => {
		const other = fakeNode(() => ({ status: 200, body: { nodeId: OTHER_ID, version: 4, share_ecies: SHARE_ECIES } }));
		await expect(requestRelease(node, SECRET_ID, RECIPIENT_PRIV, { fetch: other.fetch })).rejects.toThrow(/answered as/);
		const notYet = fakeNode(() => ({ status: 403, body: { error: 'canDecrypt=false: not authorized yet' } }));
		await expect(requestRelease(node, SECRET_ID, RECIPIENT_PRIV, { fetch: notYet.fetch })).rejects.toMatchObject({ status: 403 });
		const garbled = fakeNode(() => ({ status: 200, body: { nodeId: NODE_ID, version: 4, share_ecies: SHARE_ECIES.replace(/.$/, '0') } }));
		await expect(requestRelease(node, SECRET_ID, RECIPIENT_PRIV, { fetch: garbled.fetch })).rejects.toThrow(/does not open/);
	});

	it('fetches a descriptor, and counts a node up only when it answers as itself', async () => {
		const up = fakeNode((path) => (path === '/info' ? { status: 200, body: ENDORSED } : undefined));
		expect(await fetchDescriptor(URL_, { fetch: up.fetch })).toEqual(ENDORSED);
		expect(await nodeIsUp(node, { fetch: up.fetch })).toBe(true);
		const unconfigured = fakeNode(() => ({ status: 503, body: { error: 'NODE_URL is not configured' } }));
		await expect(fetchDescriptor(URL_, { fetch: unconfigured.fetch })).rejects.toThrow(/NODE_URL is not configured/);
		expect(await nodeIsUp(node, { fetch: unconfigured.fetch })).toBe(false);
		// A web app's fallback page answers 200 to any path; another node answers as itself.
		expect(await nodeIsUp(node, { fetch: fakeNode(() => undefined, null).fetch })).toBe(false);
		expect(await nodeIsUp(node, { fetch: fakeNode(() => undefined, OTHER_ID).fetch })).toBe(false);
		expect(await nodeIsUp(node, { fetch: down })).toBe(false);
	});

	it('gives up on a node that takes the connection and never answers, but leaves a cancellation to the caller', async () => {
		const hangs = ((...[, init]: Parameters<typeof fetch>) =>
			new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof fetch;
		expect(await nodeIsUp(node, { fetch: hangs, timeoutMs: 20 })).toBe(false);
		const cancel = new AbortController();
		const pending = nodeIsUp(node, { fetch: hangs, signal: cancel.signal });
		cancel.abort(new Error('user left'));
		await expect(pending).rejects.toThrow('user left');
	});

	it('reads a holding, and tells a wiped or replaced node from one that is not there', async () => {
		const held = fakeNode(at({ status: 200, body: { version: 3 } }));
		expect(await holdingOf(node, SECRET_ID, { fetch: held.fetch })).toBe(3);
		expect(held.requests[1].path).toBe(`/shares/${SECRET_ID}`);
		const wiped = fakeNode(at({ status: 404, body: { error: 'no share for this id on this node' } }));
		expect(await holdingOf(node, SECRET_ID, { fetch: wiped.fetch })).toBeNull();
		// Re-keyed with its store kept: it says it holds, but can never release as the node the set names.
		const rekeyed = fakeNode(at({ status: 200, body: { version: 3 } }), OTHER_ID);
		expect(await holdingOf(node, SECRET_ID, { fetch: rekeyed.fetch })).toBeNull();
		const proxy = fakeNode(at({ status: 404, text: '<html>Not Found</html>' }));
		await expect(holdingOf(node, SECRET_ID, { fetch: proxy.fetch })).rejects.toBeInstanceOf(NodeError);
		await expect(holdingOf(node, SECRET_ID, { fetch: fakeNode(() => undefined, null).fetch })).rejects.toBeInstanceOf(NodeError);
		await expect(holdingOf(node, SECRET_ID, { fetch: down })).rejects.toMatchObject({ status: 0 });
	});
});

const VIA = ['gw1', 'gw2'].map((gw) => `https://${gw}.example/recovery/via/${NODE_ID}`);
const behindGateways = { id: NODE_ID, urls: VIA };
/** What each gateway answers instead of its node; the others reach it. */
type Gateways = Record<string, () => Response | Promise<Response>>;
const jsonOf = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/** The node behind several gateways: `node` answers each request that gets through. */
const through = (gateways: Gateways, node: (path: string, body: any) => Response) => {
	const requests: { gateway: string; path: string; body: any }[] = [];
	const fetchImpl = (async (...[input, init]: Parameters<typeof fetch>) => {
		const { hostname, pathname } = new URL(String(input));
		const gateway = hostname.split('.')[0];
		const path = pathname.replace(`/recovery/via/${NODE_ID}`, '');
		const body = init?.body ? JSON.parse(String(init.body)) : null;
		requests.push({ gateway, path, body });
		return gateways[gateway]?.() ?? node(path, body);
	}) as typeof fetch;
	return { requests, fetch: fetchImpl };
};
const stopped: [string, () => Response | Promise<Response>][] = [
	['no answer', () => Promise.reject(new TypeError('fetch failed'))],
	['503', () => jsonOf(503, { error: 'node offline' })],
	['504', () => jsonOf(504, { error: 'timeout' })],
	['a proxy whose server is down', () => new Response('<html>Bad Gateway</html>', { status: 502 })],
];
const holder = (path: string) => {
	if (path === '/health') return jsonOf(200, { nodeId: NODE_ID });
	if (path === '/info') return jsonOf(200, ENDORSED);
	if (path === '/shares') return jsonOf(200, { ok: true, nodeId: NODE_ID, staged: false });
	if (path.endsWith('/release')) return jsonOf(200, { nodeId: NODE_ID, version: 4, share_ecies: SHARE_ECIES });
	return jsonOf(200, { version: 3 });
};

describe('a node behind two gateways', () => {
	it.each(stopped)('is reached through the second when the first is stopped: %s', async (_name, down) => {
		const g = through({ gw1: down }, holder);
		const opts = { fetch: g.fetch };
		expect(await nodeIsUp(behindGateways, opts)).toBe(true);
		expect(await depositShare(behindGateways, { id: SECRET_ID, version: 1, share: SHARE }, OWNER_PRIV, opts)).toEqual({ staged: false });
		expect(await requestRelease(behindGateways, SECRET_ID, RECIPIENT_PRIV, opts)).toEqual({ version: 4, share: SHARE });
		expect(await holdingOf(behindGateways, SECRET_ID, opts)).toBe(3);
	});

	it('sends each retry as a new request, with a new nonce and its own signature', async () => {
		for (const [path, ask] of [
			['/shares', (o: { fetch: typeof fetch }) => depositShare(behindGateways, { id: SECRET_ID, version: 1, share: SHARE }, OWNER_PRIV, o)],
			[`/shares/${SECRET_ID}/release`, (o: { fetch: typeof fetch }) => requestRelease(behindGateways, SECRET_ID, RECIPIENT_PRIV, o)],
		] as const) {
			// The first gateway passes on the request but not the answer.
			let slow = true;
			const g = through({}, (p) => {
				if (p !== path || !slow) return holder(p);
				slow = false;
				return jsonOf(504, { error: 'timeout' });
			});
			await ask({ fetch: g.fetch });
			const sent = g.requests.filter((r) => r.path === path);
			expect(sent.map((r) => r.gateway)).toEqual(['gw1', 'gw2']);
			expect(sent[0].body.nonce).not.toBe(sent[1].body.nonce);
			expect(sent[0].body.sig).not.toBe(sent[1].body.sig);
		}
	});

	it.each<[string, () => Response]>([
		['a gateway that is switched off', () => jsonOf(404, { error: 'not_found' })],
		['a gateway with too many requests', () => jsonOf(429, { error: 'rate_limited' })],
		['another node', () => jsonOf(401, { error: 'recipient_mismatch' })],
		['a forged refusal', () => jsonOf(403, { error: 'not_allowed' })],
		['a release that does not open', () => jsonOf(200, { nodeId: NODE_ID, version: 4, share_ecies: SHARE_ECIES.replace(/.$/, '0') })],
		['a release without its fields', () => jsonOf(200, { nodeId: NODE_ID })],
	])('releases through the second when the first answers as %s', async (_name, first) => {
		const g = through({ gw1: first }, holder);
		expect(await requestRelease(behindGateways, SECRET_ID, RECIPIENT_PRIV, { fetch: g.fetch })).toEqual({ version: 4, share: SHARE });
		expect(g.requests.map((r) => r.gateway)).toEqual(['gw1', 'gw2']);
	});

	it('deposits through the second when the first says who it is but takes no more requests', async () => {
		let asked = 0;
		// /info gets through at gw1, the deposit after it does not.
		const g = through({ gw1: () => ((asked += 1) === 1 ? jsonOf(200, ENDORSED) : jsonOf(429, { error: 'rate_limited' })) }, holder);
		expect(await depositShare(behindGateways, { id: SECRET_ID, version: 1, share: SHARE }, OWNER_PRIV, { fetch: g.fetch })).toEqual({ staged: false });
		expect(g.requests.map((r) => `${r.gateway}${r.path}`)).toEqual(['gw1/info', 'gw1/shares', 'gw2/info', 'gw2/shares']);
	});

	it('reports the refusal when no URL succeeds, and that nothing answers when none refused', async () => {
		const refusing = through({ gw2: stopped[1][1] }, () => jsonOf(403, { error: 'canDecrypt=false' }));
		await expect(requestRelease(behindGateways, SECRET_ID, RECIPIENT_PRIV, { fetch: refusing.fetch })).rejects.toMatchObject({ status: 403 });
		expect(refusing.requests).toHaveLength(2);
		const none = through({ gw1: stopped[0][1], gw2: stopped[1][1] }, holder);
		await expect(requestRelease(behindGateways, SECRET_ID, RECIPIENT_PRIV, { fetch: none.fetch })).rejects.toMatchObject({ status: 503 });
	});

	it('ends the search at once when the caller cancels', async () => {
		const cancel = new AbortController();
		const g = through({ gw1: () => (cancel.abort(new Error('user left')), Promise.reject(cancel.signal.reason)) }, holder);
		await expect(requestRelease(behindGateways, SECRET_ID, RECIPIENT_PRIV, { fetch: g.fetch, signal: cancel.signal })).rejects.toThrow('user left');
		expect(g.requests).toHaveLength(1);
	});

	it('tells another node at a URL from this one having lost the share', async () => {
		const stranger = () => jsonOf(200, { nodeId: OTHER_ID });
		const lost = (path: string) => (path === '/health' ? holder(path) : jsonOf(404, { error: 'no share for this id on this node' }));
		// The node may still hold it behind the gateway that does not answer.
		const unknown = through({ gw1: stranger, gw2: stopped[1][1] }, holder);
		await expect(holdingOf(behindGateways, SECRET_ID, { fetch: unknown.fetch })).rejects.toBeInstanceOf(NodeError);
		expect(await holdingOf(behindGateways, SECRET_ID, { fetch: through({ gw1: stranger }, lost).fetch })).toBeNull();
		expect(await holdingOf(behindGateways, SECRET_ID, { fetch: through({ gw1: stranger, gw2: stranger }, holder).fetch })).toBeNull();
		expect(await holdingOf(behindGateways, SECRET_ID, { fetch: through({ gw1: stranger }, holder).fetch })).toBe(3);
	});

	it('holds when any gateway shows it, is lost when one says so, and is unknown when none answers', async () => {
		const lost = () => jsonOf(404, { error: 'no share for this id on this node' });
		const wiped = through({ gw1: stopped[0][1] }, (p) => (p === '/health' ? holder(p) : lost()));
		expect(await holdingOf(behindGateways, SECRET_ID, { fetch: wiped.fetch })).toBeNull();
		// The first URL is answered by another node; the second still reaches this one.
		const replaced = through({ gw1: () => jsonOf(200, { nodeId: OTHER_ID }) }, holder);
		expect(await holdingOf(behindGateways, SECRET_ID, { fetch: replaced.fetch })).toBe(3);
		const none = through({ gw1: stopped[0][1], gw2: stopped[1][1] }, holder);
		await expect(holdingOf(behindGateways, SECRET_ID, { fetch: none.fetch })).rejects.toBeInstanceOf(NodeError);
	});
});

describe('a node a recovering device finds', () => {
	const moved = { ...unsigned, urls: [`https://gw3.example/recovery/via/${NODE_ID}`], issued_at: unsigned.issued_at + 1 };
	const signedMove = { ...ENDORSED, ...moved, node_sig: '0x' + bytesToHex(secp.sign(sha3_256(descriptorBytes(moved)), hexToBytes(NODE_PRIV.slice(2))).toCompactRawBytes()) };

	it('is reached through the one committed URL still live, then at its newest URLs', async () => {
		const g = through({ gw1: stopped[0][1] }, (path) => (path === '/info' ? jsonOf(200, signedMove) : holder(path)));
		const now = await currentNode(behindGateways, deployment, { fetch: g.fetch });
		// The URL that answered first, then the descriptor's, then the committed.
		expect(now).toEqual({ id: NODE_ID, urls: [VIA[1], ...moved.urls, VIA[0]] });
		expect(await requestRelease(now, SECRET_ID, RECIPIENT_PRIV, { fetch: g.fetch })).toEqual({ version: 4, share: SHARE });
		expect(g.requests.at(-1)!.gateway).toBe('gw2');
		// Through the new URL once the committed ones are gone.
		const gone = through({ gw1: stopped[0][1], gw2: stopped[0][1] }, holder);
		expect(await requestRelease(now, SECRET_ID, RECIPIENT_PRIV, { fetch: gone.fetch })).toEqual({ version: 4, share: SHARE });
		expect(gone.requests.at(-1)!.gateway).toBe('gw3');
	});

	it('is found without waiting for a URL that hangs, and is asked first where it answered', async () => {
		const g = through({ gw1: () => new Promise<Response>(() => {}) }, holder);
		const now = await currentNode(behindGateways, deployment, { fetch: g.fetch });
		expect(now.urls[0]).toBe(VIA[1]);
		expect(await requestRelease(now, SECRET_ID, RECIPIENT_PRIV, { fetch: g.fetch })).toEqual({ version: 4, share: SHARE });
		expect(g.requests.filter((r) => r.path.endsWith('/release')).map((r) => r.gateway)).toEqual(['gw2']);
	});

	it('fails as not answering when its time runs out, but leaves a cancellation to the caller', async () => {
		const hangs = ((...[, init]: Parameters<typeof fetch>) =>
			new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))) as typeof fetch;
		const release = (opts: { signal: AbortSignal }) =>
			currentNode(behindGateways, deployment, { ...opts, fetch: hangs }).then((n) => requestRelease(n, SECRET_ID, RECIPIENT_PRIV, { ...opts, fetch: hangs }));
		await expect(withinBudget(behindGateways, release, { budgetMs: 20 })).rejects.toMatchObject({ status: 0 });
		const cancel = new AbortController();
		const pending = withinBudget(behindGateways, release, { signal: cancel.signal });
		cancel.abort(new Error('user left'));
		await expect(pending).rejects.toThrow('user left');
	});

	it('is not taken from a descriptor with more URLs than a node may list', async () => {
		const listing = (n: number) => {
			const fields = { ...unsigned, urls: [URL_, ...Array.from({ length: n - 1 }, (_, i) => `https://gw${i}.example/recovery/via/${NODE_ID}`)] };
			return { ...ENDORSED, ...fields, node_sig: '0x' + bytesToHex(secp.sign(sha3_256(descriptorBytes(fields)), hexToBytes(NODE_PRIV.slice(2))).toCompactRawBytes()) };
		};
		const serving = (d: unknown) => ({ fetch: fakeNode(() => ({ status: 200, body: d })).fetch });
		expect((await currentNode(node, deployment, serving(listing(16)))).urls).toHaveLength(16);
		expect(await currentNode(node, deployment, serving(listing(17)))).toEqual(node);
		expect(verifyDescriptor(listing(17), { url: URL_, deployment }, operator)).toEqual({ ok: false, reason: 'malformed' });
	});

	it('keeps to the committed URLs when no descriptor of that node verifies', async () => {
		const forged = { ...signedMove, urls: ['https://evil.example/recovery/node'] };
		for (const d of [forged, { ...signedMove, id: OTHER_ID }, { ...signedMove, contract: '0x' + '00'.repeat(20) }, null]) {
			const g = through({}, () => jsonOf(200, d));
			expect(await currentNode(behindGateways, deployment, { fetch: g.fetch })).toEqual(behindGateways);
		}
		const dead = through({ gw1: stopped[0][1], gw2: stopped[1][1] }, holder);
		expect(await currentNode(behindGateways, deployment, { fetch: dead.fetch })).toEqual(behindGateways);
	});
});

describe('a private host', () => {
	it('is a bare IP, a single label, or a name under a private suffix', () => {
		for (const h of ['192.168.1.24', '[::1]', 'localhost', 'nas', 'buckitup.local', 'box.lan', 'nas.home.arpa', 'svc.internal']) expect(isPrivateHost(h), h).toBe(true);
		for (const h of ['node.example.org', 'bu.gaia-home.net', 'node.example.org.']) expect(isPrivateHost(h), h).toBe(false);
	});
});
