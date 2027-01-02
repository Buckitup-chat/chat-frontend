// The nodes this client knows, checked (chat repo: pq_recovery_services
// § Choosing nodes): the server it syncs with, and any address the owner typed
// in. Each is asked for its descriptor, which must verify — the node key, the
// URL it was fetched from, the deployment, the operator's endorsement under
// their verified card — and for its health, at any of its URLs.
import { fetchDescriptor, isPrivateHost, isStableNodeUrl, newerDescriptor, nodeIsUp, verifyDescriptor, type DescriptorVerdict } from './nodeClient';
import type { KnownNode } from './nodeChoice';
import type { Deployment } from './deployments';
import type { VerifiedCard } from '@buckitup/pq-client/verifyCard';

export type NodeCheck =
	| { state: 'ready'; node: KnownNode }
	| { state: 'refused'; reason: 'private_address' | 'not_https' | 'unreachable' | Exclude<DescriptorVerdict, { ok: true }>['reason'] };

export interface DirectoryDeps {
	deployment: Pick<Deployment, 'chainId' | 'secretRecovery'>;
	/** The operator's verified card, or null when their card does not verify here. */
	operatorCard: (userHash: string) => Promise<VerifiedCard | null>;
	fetch?: typeof fetch;
}

/** Whether `url`, whatever its scheme, names a host only a home or office network reaches. */
const isPrivateAddress = (url: string): boolean => {
	try {
		return isPrivateHost(new URL(url).hostname);
	} catch {
		return false;
	}
};

/** Checks the node at `url`, as the Add-node screen does field by field. */
export const checkNode = async (url: string, deps: DirectoryDeps): Promise<NodeCheck> => {
	if (!isStableNodeUrl(url)) return { state: 'refused', reason: isPrivateAddress(url) ? 'private_address' : 'not_https' };
	let descriptor: unknown;
	try {
		descriptor = await fetchDescriptor(url, { fetch: deps.fetch });
	} catch {
		return { state: 'refused', reason: 'unreachable' };
	}
	const operator = (descriptor as { operator?: unknown })?.operator;
	const card = typeof operator === 'string' ? await deps.operatorCard(operator) : null;
	const verdict = verifyDescriptor(descriptor, { url, deployment: deps.deployment }, card);
	if (!verdict.ok) return { state: 'refused', reason: verdict.reason };
	const online = await nodeIsUp(verdict.descriptor, { fetch: deps.fetch });
	return { state: 'ready', node: { descriptor: verdict.descriptor, online } };
};

/**
 * Every address checked; those that verify, as known nodes: one that several
 * addresses reach once, by its newest descriptor. An address of such a node
 * that does not answer is not refused: the node is listed.
 */
export const knownNodes = async (urls: readonly string[], deps: DirectoryDeps): Promise<{ nodes: KnownNode[]; refused: Record<string, NodeCheck> }> => {
	const checks = await Promise.all([...new Set(urls)].map(async (url) => [url, await checkNode(url, deps)] as const));
	const nodes = new Map<string, KnownNode>();
	const refused: Record<string, NodeCheck> = {};
	for (const [url, check] of checks) {
		if (check.state === 'refused') {
			refused[url] = check;
			continue;
		}
		const { descriptor, online } = check.node;
		const known = nodes.get(descriptor.id);
		nodes.set(descriptor.id, known ? { descriptor: newerDescriptor(known.descriptor, descriptor), online: known.online || online } : check.node);
	}
	for (const url of [...nodes.values()].flatMap((n) => n.descriptor.urls)) {
		const check = refused[url];
		if (check?.state === 'refused' && check.reason === 'unreachable') delete refused[url];
	}
	return { nodes: [...nodes.values()], refused };
};

/** The node path on the server this client syncs with, as node_set would list it. */
export const syncedServerNode = (apiBase: string, origin: string): string | null => {
	try {
		const u = new URL(apiBase, origin);
		return `${u.origin}/recovery/node`;
	} catch {
		return null;
	}
};
