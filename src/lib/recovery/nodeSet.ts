// The nodes that hold a version's node half, as the owner chose them
// (chat repo: pq_recovery_services § Choosing nodes). A recovering device
// knows nothing else, so the set rides with every share and is hashed into
// the split's root (pq_recovery_shares § Re-issuing): a guardian who rewrites
// it in a return fails the root check like one who rewrites a share.
import { sha3_512 } from '@noble/hashes/sha3';
import { concatBytes } from '@noble/hashes/utils';
import type { NodeSet } from '@buckitup/pq-client/content';

export type { NodeSet };

export class NodeSetError extends Error {}

const MAX_NODES = 16;
/** URLs one node may list: the backend's `@max_urls` (Custodian.Descriptor). */
export const MAX_NODE_URLS = 16;
/** An entry's length is hashed as a u16. */
const MAX_ENTRY_BYTES = 0xffff;
/** `n_` + 16 bytes of the node key's SHA3-256, lowercase hex. */
const NODE_ID = /^n_[0-9a-f]{32}$/;

const VIA = '/recovery/via/';
/** A gateway URL: the pair once, the node id last. */
const VIA_URL = /^(?:(?!\/recovery\/via\/).)*\/recovery\/via\/([^/]+)$/;

/** One node of a set: its id, and the URLs it is reached at, in its operator's order of preference. */
export interface NodeRef {
	id: string;
	urls: string[];
}

/** `<id>@<url_1> <url_2> …`; a URL contains no space. */
export const nodeEntry = (node: NodeRef): string => `${node.id}@${node.urls.join(' ')}`;

/** The id and URLs of one entry; throws NodeSetError unless all are well formed. */
export const parseNodeEntry = (entry: string): NodeRef => {
	if (new TextEncoder().encode(entry).length > MAX_ENTRY_BYTES) throw new NodeSetError('a node entry is longer than its length field holds');
	const at = entry.indexOf('@');
	const id = entry.slice(0, at);
	const urls = entry.slice(at + 1).split(' ');
	if (at < 0 || !NODE_ID.test(id)) throw new NodeSetError(`not a node id: ${entry}`);
	if (urls.length > MAX_NODE_URLS) throw new NodeSetError(`a node lists at most ${MAX_NODE_URLS} URLs`);
	urls.forEach(parseNodeUrl);
	return { id, urls };
};

/** A node's base URL, parsed; throws NodeSetError unless it is one a set may name and a client may call. */
export const parseNodeUrl = (url: string): URL => {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new NodeSetError(`not a URL: ${url}`);
	}
	// The string is hashed and fetched as it is, so it must already be the URL's
	// canonical serialization: no case, whitespace, backslash or encoding
	// variant of the same address, which builds would read differently.
	if (parsed.href !== url) throw new NodeSetError(`a node URL is in canonical form: ${url}`);
	if (parsed.protocol !== 'https:') throw new NodeSetError(`a node URL is https: ${url}`);
	if (parsed.username || parsed.password) throw new NodeSetError(`a node URL carries no credentials: ${url}`);
	// Routes are appended to it (`<url>/info`): a query or fragment, even an
	// empty one, would swallow them, and a trailing slash would double it.
	if (/[?#]/.test(url) || url.endsWith('/')) throw new NodeSetError(`a node URL has no query, fragment or trailing slash: ${url}`);
	// A server decodes the path and drops the root dot, so these would name a
	// gateway in a form the gateway rule does not recognise.
	if (url.includes('%') || parsed.hostname.endsWith('.')) throw new NodeSetError(`a node URL has no percent-encoding, and no dot after its host: ${url}`);
	if (url.includes(VIA) && !NODE_ID.test(viaIdOf(url) ?? '')) throw new NodeSetError(`a gateway URL ends in ${VIA}<node id>: ${url}`);
	return parsed;
};

/** The node id `url` names when it reaches the node through a gateway (`…/recovery/via/<id>`), else null. */
const viaIdOf = (url: string): string | null => VIA_URL.exec(url)?.[1] ?? null;

/** The host of the gateway `url` goes through, or null for a node's own URL. */
export const gatewayOf = (url: string): string | null => (viaIdOf(url) === null ? null : new URL(url).hostname);

/** Whether `url` reaches node `id`: at an address of its own, or at a gateway under its id. */
export const reachesNode = (url: string, id: string): boolean => [null, id].includes(viaIdOf(url));

/** Throws NodeSetError unless `set` obeys the wire rules (07 § recovery_share, node_set). */
export const checkNodeSet = (set: NodeSet): void => {
	const n = set.nodes.length;
	if (!Number.isInteger(set.threshold) || set.threshold < 2 || set.threshold > n || n > MAX_NODES) {
		throw new NodeSetError(`a node set has 2 ≤ threshold ≤ nodes ≤ ${MAX_NODES}`);
	}
	const ids = set.nodes.map((entry) => parseNodeEntry(entry).id);
	if (new Set(ids).size !== ids.length) throw new NodeSetError('a node appears twice in the set');
};

/** `SHA3-512(u8(threshold) || u8(n) || entry_1 || … || entry_n)`, each entry `u16be(len) || utf8`. */
export const nodeSetHash = (set: NodeSet): Uint8Array => {
	checkNodeSet(set);
	const entries = set.nodes.map((entry) => {
		const bytes = new TextEncoder().encode(entry);
		return concatBytes(Uint8Array.of(bytes.length >> 8, bytes.length & 0xff), bytes);
	});
	return sha3_512(concatBytes(Uint8Array.of(set.threshold, set.nodes.length), ...entries));
};
