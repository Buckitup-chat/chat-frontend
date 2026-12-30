// The node plane, protocol v3 (chat repo: pq_recovery_services § Nodes, "The
// wire forms of v3"): a node's key-derived id, its signed descriptor, the
// signed deposit and release requests, a deposit encrypted to the node and a
// release to the requester, the holding check, and the way from one URL of a
// node to the next (pq_recovery_node_gateway § The client). The node, the SDK and this client produce the same
// bytes; the golden vectors in tests/recoveryNodeClient.test.ts come from the
// SDK.
import * as secp from '@noble/secp256k1';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { sha3_256 } from '@noble/hashes/sha3';
import { sha512 } from '@noble/hashes/sha512';
import { bytesToHex, concatBytes, hexToBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils';
import { toBytes } from '@buckitup/pq-client/signature';
import type { VerifiedCard } from '@buckitup/pq-client/verifyCard';
import { nodeShareDigest } from 'backitup-secret-recovery-sdk/lib/constants/messages';
import type { Deployment } from './deployments';
import { addressOf, personalSignHex } from './evmSign';
import { MAX_NODE_URLS, NodeSetError, parseNodeUrl, reachesNode, type NodeRef } from './nodeSet';

export type { NodeRef };

const strip0x = (hex: string) => (hex.startsWith('0x') ? hex.slice(2) : hex);

/** `n_` + lowercase hex of the first 16 bytes of SHA3-256 of the 33-byte compressed node key. */
export const nodeIdOf = (compressedPublicKey: string | Uint8Array): string => {
	const key = typeof compressedPublicKey === 'string' ? hexToBytes(strip0x(compressedPublicKey)) : compressedPublicKey;
	if (key.length !== 33) throw new Error('a node id is derived from the 33-byte compressed public key');
	return 'n_' + bytesToHex(sha3_256(key).slice(0, 16));
};

/* ------------------------------ descriptor ------------------------------ */

export interface NodeDescriptor {
	id: string;
	/** Where the node is reached, itself or through gateways, in its operator's order of preference. */
	urls: string[];
	/** CAIP-2, e.g. `eip155:11155111`. */
	chain: string;
	/** Lowercase. */
	contract: string;
	/** The operator's `user_hash`. */
	operator: string;
	/** Unix seconds. */
	issued_at: number;
	node_pubkey: string;
	node_sig: string;
	/** ML-DSA-87 by the operator over the signed bytes, padded base64; null until endorsed. */
	operator_sig: string | null;
}

/** The bytes the node and its operator both sign. */
export const descriptorBytes = (d: Pick<NodeDescriptor, 'id' | 'urls' | 'chain' | 'contract' | 'operator' | 'issued_at'>): Uint8Array =>
	utf8ToBytes(['buckitup/recovery-node/v1', d.id, d.urls.join(' '), d.chain, d.contract.toLowerCase(), d.operator, String(d.issued_at)].join('\n'));

export type DescriptorVerdict =
	| { ok: true; descriptor: NodeDescriptor }
	| {
			ok: false;
			reason: 'malformed' | 'wrong_node' | 'wrong_deployment' | 'bad_node_sig' | 'not_endorsed' | 'operator_unknown' | 'bad_operator_sig';
	  };

const isDescriptor = (d: unknown): d is NodeDescriptor => {
	if (!d || typeof d !== 'object') return false;
	const o = d as Record<string, unknown>;
	return (
		['id', 'chain', 'contract', 'operator', 'node_pubkey', 'node_sig'].every((k) => typeof o[k] === 'string') &&
		Array.isArray(o.urls) &&
		o.urls.length > 0 &&
		o.urls.length <= MAX_NODE_URLS &&
		o.urls.every((u) => typeof u === 'string') &&
		Number.isSafeInteger(o.issued_at) &&
		(o.operator_sig === null || typeof o.operator_sig === 'string')
	);
};

/** True when `node_pubkey` hashes to `id` and signs the descriptor bytes: `r || s`, 64 bytes, low-s. */
const signedByNode = (d: NodeDescriptor, bytes: Uint8Array): boolean => {
	try {
		const pub = hexToBytes(strip0x(d.node_pubkey));
		if (nodeIdOf(pub) !== d.id) return false;
		const sig = hexToBytes(strip0x(d.node_sig));
		// noble refuses a high s by default, so a malleated twin does not verify.
		return sig.length === 64 && secp.verify(sig, sha3_256(bytes), pub);
	} catch {
		return false;
	}
};

type NodeDeployment = Pick<Deployment, 'chainId' | 'secretRecovery'>;

/** What the node itself vouches for: that it serves this deployment, at URLs a set may name. */
const nodeRefusal = (d: NodeDescriptor, deployment: NodeDeployment): 'malformed' | 'wrong_deployment' | 'bad_node_sig' | null => {
	if (d.chain !== `eip155:${deployment.chainId}` || d.contract !== deployment.secretRecovery.toLowerCase()) return 'wrong_deployment';
	if (!signedByNode(d, descriptorBytes(d))) return 'bad_node_sig';
	return d.urls.every((url) => isStableNodeUrl(url) && reachesNode(url, d.id)) ? null : 'malformed';
};

/**
 * Checks a descriptor fetched from `url` against the deployment a secret
 * lives on. `operatorCard` is the verified card of `descriptor.operator`, if
 * the client has it; without it the endorsement cannot be checked, and the
 * node is not offered.
 */
export const verifyDescriptor = (
	descriptor: unknown,
	expected: { url: string; deployment: NodeDeployment },
	operatorCard: VerifiedCard | null | undefined,
): DescriptorVerdict => {
	if (!isDescriptor(descriptor)) return { ok: false, reason: 'malformed' };
	const d = descriptor;
	// Any node can serve another's descriptor: it is public and signed.
	if (!d.urls.includes(expected.url)) return { ok: false, reason: 'wrong_node' };
	const refused = nodeRefusal(d, expected.deployment);
	if (refused) return { ok: false, reason: refused };
	const bytes = descriptorBytes(d);
	if (!d.operator_sig) return { ok: false, reason: 'not_endorsed' };
	if (!operatorCard || operatorCard.userHash !== d.operator || operatorCard.deletedFlag) return { ok: false, reason: 'operator_unknown' };
	let endorsed = false;
	try {
		endorsed = ml_dsa87.verify(toBytes(d.operator_sig), bytes, toBytes(operatorCard.signPkeyB64));
	} catch {
		// a malformed signature or key endorses nothing
	}
	return endorsed ? { ok: true, descriptor: d } : { ok: false, reason: 'bad_operator_sig' };
};

/** Of two verified descriptors of one node, the one in force: the newer `issued_at`. */
export const newerDescriptor = (a: NodeDescriptor, b: NodeDescriptor): NodeDescriptor => (b.issued_at > a.issued_at ? b : a);

/**
 * A URL a node can be offered under: https, a name rather than a bare IP,
 * and not `.local` — the set travels with the shares and has to resolve for
 * years, from anywhere.
 */
/** Names that resolve only on some network: special-use (RFC 6761, 6762, 8375) and the usual private ones. */
const PRIVATE_SUFFIXES = ['localhost', 'local', 'home.arpa', 'internal', 'lan', 'intranet', 'corp', 'home', 'private'];

/** A host only some network reaches: a bare IP, a single label, or a private or special-use name. */
export const isPrivateHost = (hostname: string): boolean => {
	if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.startsWith('[')) return true;
	const name = hostname.replace(/\.$/, '');
	return !name.includes('.') || PRIVATE_SUFFIXES.some((suffix) => name === suffix || name.endsWith('.' + suffix));
};

export const isStableNodeUrl = (url: string): boolean => {
	let host: string;
	try {
		host = parseNodeUrl(url).hostname;
	} catch (e) {
		if (e instanceof NodeSetError) return false;
		throw e;
	}
	return !isPrivateHost(host);
};

/* ------------------------------- messages ------------------------------- */

export interface DepositFields {
	nodeId: string;
	id: string;
	version: number;
	share: string;
	nonce: string;
	ts: number;
}

/** What an owner signs to deposit a node-half share at one node. */
export const depositMessage = (m: DepositFields): string =>
	[
		'Backitup node share deposit v3',
		`node: ${m.nodeId}`,
		`id: ${m.id.toLowerCase()}`,
		`version: ${m.version}`,
		`share: ${nodeShareDigest(m.share)}`,
		`nonce: ${m.nonce}`,
		`ts: ${m.ts}`,
	].join('\n');

export interface ReleaseFields {
	nodeId: string;
	id: string;
	recipient: string;
	nonce: string;
	ts: number;
}

/** What a recipient signs to ask one node for its node-half share. */
export const releaseMessage = (m: ReleaseFields): string =>
	[
		'Backitup node share request v3',
		`node: ${m.nodeId}`,
		`id: ${m.id.toLowerCase()}`,
		`recipient: ${m.recipient.toLowerCase()}`,
		`nonce: ${m.nonce}`,
		`ts: ${m.ts}`,
	].join('\n');

/* ----------------------------- share ECIES ----------------------------- */

// eccrypto's ECIES as the SDK serializes it: iv(16) || compressed ephemeral
// key (33) || mac(32) || ciphertext, with Px kept at 32 bytes.

const asBuffer = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

/** What the MAC and the cipher are keyed with: SHA-512 of the shared secret's x, halved. */
const eciesKeys = (privateKey: Uint8Array, publicKey: Uint8Array) => {
	const hash = sha512(secp.getSharedSecret(privateKey, publicKey).slice(1, 33));
	return { cipher: asBuffer(hash.slice(0, 32)), mac: hash.slice(32) };
};

/** Encrypts `share` to a node's key: a gateway forwards the deposit and must not read it. */
export const sealShare = async (
	share: string,
	nodePublicKey: string,
	{ ephemeralKey = secp.utils.randomPrivateKey(), iv = randomBytes(16) }: { ephemeralKey?: Uint8Array; iv?: Uint8Array } = {},
): Promise<string> => {
	const keys = eciesKeys(ephemeralKey, hexToBytes(strip0x(nodePublicKey)));
	const key = await crypto.subtle.importKey('raw', keys.cipher, { name: 'AES-CBC' }, false, ['encrypt']);
	const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: asBuffer(iv) }, key, asBuffer(utf8ToBytes(share))));
	const mac = hmac(sha256, keys.mac, concatBytes(iv, secp.getPublicKey(ephemeralKey, false), ciphertext));
	return bytesToHex(concatBytes(iv, secp.getPublicKey(ephemeralKey, true), mac, ciphertext));
};

/** Opens a release with the requester's private key; throws if the MAC does not hold. */
export const openRelease = async (shareEcies: string, privateKeyHex: string): Promise<string> => {
	const blob = hexToBytes(strip0x(shareEcies));
	if (blob.length < 16 + 33 + 32 + 16) throw new Error('release too short');
	const iv = blob.slice(0, 16);
	const ephemeral = secp.ProjectivePoint.fromHex(blob.slice(16, 49));
	const mac = blob.slice(49, 81);
	const ciphertext = blob.slice(81);
	const keys = eciesKeys(hexToBytes(strip0x(privateKeyHex)), ephemeral.toRawBytes(true));
	const expected = hmac(sha256, keys.mac, concatBytes(iv, ephemeral.toRawBytes(false), ciphertext));
	let diff = 0;
	for (let i = 0; i < 32; i++) diff |= expected[i] ^ mac[i];
	if (diff !== 0) throw new Error('release MAC does not hold');
	const key = await crypto.subtle.importKey('raw', keys.cipher, { name: 'AES-CBC' }, false, ['decrypt']);
	return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: asBuffer(iv) }, key, asBuffer(ciphertext)));
};

/* --------------------------------- HTTP --------------------------------- */

/** A node answered, but not with what was asked; `status` 0 when it did not answer at all. */
export class NodeError extends Error {
	constructor(
		readonly url: string,
		readonly status: number,
		message: string,
	) {
		super(`node ${url}: ${message}`);
	}
}

export interface NodeClientOptions {
	fetch?: typeof fetch;
	/**
	 * Unix seconds. A node refuses a ts ahead of its own clock and accepts one
	 * up to five minutes old, so the default trails ours by a minute: a phone
	 * running fast is the common skew.
	 */
	now?: () => number;
	signal?: AbortSignal;
	/** Per request; a node that takes the connection and never answers is down. Default 15 s. */
	timeoutMs?: number;
}

/** `signal`, or a timeout, whichever fires first. AbortSignal.any is too new for the Safari this app still serves. */
const withTimeout = (signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; done: () => void } => {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new DOMException(`no answer in ${ms} ms`, 'TimeoutError')), ms);
	const stop = (reason: unknown) => {
		clearTimeout(timer);
		controller.abort(reason);
	};
	if (signal?.aborted) stop(signal.reason);
	else signal?.addEventListener('abort', () => stop(signal.reason), { once: true });
	return { signal: controller.signal, done: () => clearTimeout(timer) };
};

/** One request to a node's route; throws NodeError when nothing answers. */
export const call = async (url: string, path: string, init: Parameters<typeof fetch>[1], opts: NodeClientOptions): Promise<{ status: number; body: any }> => {
	const limit = withTimeout(opts.signal, opts.timeoutMs ?? 15_000);
	let res: Response;
	try {
		res = await (opts.fetch ?? fetch)(url + path, { ...init, signal: limit.signal });
	} catch (e) {
		limit.done();
		// The caller's cancellation is theirs; anything else, the timeout included, is the node not answering.
		if (opts.signal?.aborted) throw e;
		throw new NodeError(url, 0, `does not answer: ${(e as Error).message}`);
	}
	let body: any = null;
	try {
		body = await res.json();
	} catch {
		// a body that is not JSON reads as no body
	} finally {
		limit.done();
	}
	return { status: res.status, body };
};

const post = (url: string, path: string, body: unknown, opts: NodeClientOptions) =>
	call(url, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, opts);

/** A refusal. A node's and a gateway's carry a JSON error; without one a proxy answered for a server that is not there. */
const failed = (url: string, r: { status: number; body: any }) =>
	typeof r.body?.error === 'string' ? new NodeError(url, r.status, r.body.error) : new NodeError(url, 0, `answered ${r.status}`);

const nowOf = (opts: NodeClientOptions) => (opts.now ?? (() => Math.floor(Date.now() / 1000) - 60))();
const newNonce = () => bytesToHex(randomBytes(16));

/** A node answers under the id it was asked by; another id is another node. */
const answeredAs = (node: NodeRef, url: string, r: { status: number; body: any }) => {
	if (r.body?.nodeId !== node.id) throw new NodeError(url, 0, `answered as ${r.body?.nodeId}, not ${node.id}`);
};

/** Says nothing of what was asked: nothing answered, or something else than the node, or a gateway without it or too busy for it. */
const notReached = (e: NodeError): boolean => [0, 429, 503, 504].includes(e.status);

/**
 * `ask` at the node's URLs in order, until one reaches it (pq_recovery_node_gateway
 * § The client). `ask` builds its request anew each time, nonce included: one
 * that did arrive, through a gateway too slow to say so, is not repeated. A
 * refusal moves on as well: nothing in it proves that it is the node's and not
 * the gateway's, so it is final only when no URL is left. Then the first
 * refusal is thrown, or, when no URL gave one, the last failure.
 */
const throughUrls = async <T>(node: NodeRef, ask: (url: string) => Promise<T>): Promise<T> => {
	let refusal: NodeError | null = null;
	let last: NodeError | null = null;
	for (const url of node.urls) {
		try {
			return await ask(url);
		} catch (e) {
			// The caller's cancellation, or a fault of our own: no other URL helps.
			if (!(e instanceof NodeError)) throw e;
			last = e;
			if (!notReached(e)) refusal ??= e;
		}
	}
	throw refusal ?? last;
};

/** The node's descriptor, unverified: `verifyDescriptor` decides what it is worth. */
export const fetchDescriptor = async (url: string, opts: NodeClientOptions = {}): Promise<unknown> => {
	const r = await call(url, '/info', {}, opts);
	if (r.status !== 200) throw failed(url, r);
	return r.body;
};

/**
 * `node` as it is reached now (pq_recovery_node_gateway § "node_set carries the
 * URLs"): those a set committed to are hints, and the descriptor any of them
 * serves, signed by the key the id commits to, names the current ones. All are
 * asked at once, and the first descriptor that verifies is taken: a URL that
 * hangs holds up nothing. The URL that answered comes first, then the
 * descriptor's, then the committed. Without a descriptor, `node` as it was.
 */
export const currentNode = async (node: NodeRef, deployment: NodeDeployment, opts: NodeClientOptions = {}): Promise<NodeRef> => {
	const asked = node.urls.map(async (url) => {
		const d = await fetchDescriptor(url, opts);
		if (!isDescriptor(d) || d.id !== node.id || nodeRefusal(d, deployment)) throw new NodeError(url, 0, `serves no descriptor of ${node.id}`);
		return { id: node.id, urls: [...new Set([url, ...d.urls, ...node.urls])] };
	});
	try {
		return await Promise.any(asked);
	} catch (e) {
		const cancelled = (e as AggregateError).errors.find((reason) => !(reason instanceof NodeError));
		if (cancelled) throw cancelled;
		return node;
	}
};

/** How long one node may take over everything asked of it, however many URLs it lists. */
const NODE_BUDGET_MS = 45_000;

/**
 * `ask` with a total time for the node: when it runs out, the node fails as
 * one that does not answer. The caller's own cancellation stays theirs.
 */
export const withinBudget = async <T>(
	node: NodeRef,
	ask: (opts: { signal: AbortSignal }) => Promise<T>,
	{ signal, budgetMs = NODE_BUDGET_MS }: { signal?: AbortSignal; budgetMs?: number } = {},
): Promise<T> => {
	const limit = withTimeout(signal, budgetMs);
	try {
		return await ask({ signal: limit.signal });
	} catch (e) {
		if (e instanceof NodeError || signal?.aborted || !limit.signal.aborted) throw e;
		throw new NodeError(node.urls[0], 0, `no URL of ${node.id} gave an answer in ${budgetMs} ms`);
	} finally {
		limit.done();
	}
};

/** The key of the node at `url`, which must be `node`'s: the id is its hash. */
const nodeKeyAt = async (url: string, node: NodeRef, opts: NodeClientOptions): Promise<string> => {
	const r = await call(url, '/info', {}, opts);
	const key = r.status === 200 ? r.body?.node_pubkey : null;
	let id: string | null = null;
	try {
		id = typeof key === 'string' ? nodeIdOf(key) : null;
	} catch {
		// not a key, so not a node
	}
	if (id !== node.id) throw new NodeError(url, 0, `is ${id ?? 'no node'}, not ${node.id}`);
	return key;
};

/**
 * Which node answers at `url`: the id its health check reports, or null when
 * what answers is not a node (a 200 from a web app's fallback page is not).
 */
const nodeAt = async (url: string, opts: NodeClientOptions): Promise<string | null> => {
	const r = await call(url, '/health', {}, opts);
	return r.status === 200 && typeof r.body?.nodeId === 'string' ? r.body.nodeId : null;
};

/** True when `node` itself answers its health check at any of its URLs. */
export const nodeIsUp = async (node: NodeRef, opts: NodeClientOptions = {}): Promise<boolean> => {
	try {
		return await throughUrls(node, async (url) => {
			if ((await nodeAt(url, opts)) !== node.id) throw new NodeError(url, 0, `is not ${node.id}`);
			return true;
		});
	} catch (e) {
		if (e instanceof NodeError) return false;
		throw e;
	}
};

/**
 * Deposits `share` for secret `id` at `version`, signed by the owner's EVM
 * key. Returns whether the node staged it as a claim (the secret is not on
 * chain yet) rather than holding it.
 */
export const depositShare = async (
	node: NodeRef,
	deposit: { id: string; version: number; share: string },
	ownerPrivateKeyHex: string,
	opts: NodeClientOptions = {},
): Promise<{ staged: boolean }> => {
	const id = deposit.id.toLowerCase();
	const { version, share } = deposit;
	return throughUrls(node, async (url) => {
		// The share leaves only for the node chosen, and only that node can read it.
		const shareEcies = await sealShare(share, await nodeKeyAt(url, node, opts));
		const nonce = newNonce();
		const ts = nowOf(opts);
		// Signed over the plaintext's digest: the node checks it after decrypting.
		const sig = personalSignHex(ownerPrivateKeyHex, depositMessage({ nodeId: node.id, id, version, share, nonce, ts }));
		const r = await post(url, '/shares', { id, version, share_ecies: shareEcies, nonce, ts, sig }, opts);
		if (r.status !== 200) throw failed(url, r);
		answeredAs(node, url, r);
		return { staged: r.body.staged === true };
	});
};

/**
 * Asks a node for its share of secret `id`, signed by the candidate key the
 * contract elected, and opens the release with it. A 403 is the chain saying
 * not yet (`canDecrypt` is false); a 404, that the node holds nothing.
 */
export const requestRelease = async (
	node: NodeRef,
	id: string,
	candidatePrivateKeyHex: string,
	opts: NodeClientOptions = {},
): Promise<{ version: number; share: string }> => {
	const recipient = addressOf(candidatePrivateKeyHex);
	const secretId = id.toLowerCase();
	return throughUrls(node, async (url) => {
		// The body is what was signed, but the node id and the secret id, which the node and the path supply.
		const body = { recipient, nonce: newNonce(), ts: nowOf(opts) };
		const sig = personalSignHex(candidatePrivateKeyHex, releaseMessage({ nodeId: node.id, id: secretId, ...body }));
		const r = await post(url, `/shares/${secretId}/release`, { ...body, sig }, opts);
		if (r.status !== 200) throw failed(url, r);
		answeredAs(node, url, r);
		const { version, share_ecies: shareEcies } = r.body;
		if (!Number.isSafeInteger(version) || typeof shareEcies !== 'string') throw new NodeError(url, r.status, 'malformed release');
		try {
			return { version, share: await openRelease(shareEcies, candidatePrivateKeyHex) };
		} catch (e) {
			throw new NodeError(url, r.status, `release does not open: ${(e as Error).message}`);
		}
	});
};

/** What answers at a URL is a node, but not the one asked for. */
const ANOTHER_NODE = Symbol('another node');

/** What the node at `url` says it holds, as holdingOf reads it. */
const holdingAt = async (url: string, node: NodeRef, id: string, opts: NodeClientOptions): Promise<number | null | typeof ANOTHER_NODE> => {
	const answering = await nodeAt(url, opts);
	if (answering === null) throw new NodeError(url, 0, 'is not a node');
	if (answering !== node.id) return ANOTHER_NODE;
	const r = await call(url, `/shares/${id.toLowerCase()}`, {}, opts);
	// The node's own 404 carries its JSON error; a proxy's, for a node that is
	// not there, does not, and is no evidence the share is gone.
	if (r.status === 404 && typeof r.body?.error === 'string') return null;
	if (r.status !== 200 || !Number.isSafeInteger(r.body?.version)) throw failed(url, r);
	return r.body.version;
};

/**
 * The version `node` holds for secret `id`, or null when it holds none — a
 * node that is up but wiped counts as lost. One URL that shows it holds is
 * enough; it is lost when none does and one says so. Another node at a URL
 * says nothing about this one while a further URL does not answer; at every
 * URL it means lost: a node that loses its key loses its id with its shares.
 * Throws NodeError otherwise, as not knowing is not holding nothing. All URLs
 * are asked at once: a stopped gateway must not use up the time the others have.
 */
export const holdingOf = async (node: NodeRef, id: string, opts: NodeClientOptions = {}): Promise<number | null> => {
	const answers = await Promise.allSettled(node.urls.map((url) => holdingAt(url, node, id, opts)));
	const failures = answers.flatMap((a) => (a.status === 'rejected' ? [a.reason] : []));
	const cancelled = failures.find((e) => !(e instanceof NodeError));
	if (cancelled) throw cancelled;
	const said = answers.flatMap((a) => (a.status === 'fulfilled' ? [a.value] : []));
	const version = said.find((v) => typeof v === 'number');
	if (version !== undefined) return version;
	if (said.includes(null) || !failures.length) return null;
	throw failures[0];
};
