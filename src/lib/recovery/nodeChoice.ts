// Which nodes may hold a secret's node half, and the set the client suggests
// (chat repo: pq_recovery_services § Choosing nodes). Pure: the client hands
// in the nodes it knows, already checked by nodeClient.verifyDescriptor, and
// gets back what can be offered, why the rest cannot, and the default set.
import type { NodeDescriptor } from './nodeClient';
import { gatewayOf } from './nodeSet';
import { MAX_DEFAULT_NODES, MIN_NODE_OPERATORS, majority } from './backupPlan';

/**
 * The accounts BuckitUp runs its nodes under: one operator, under the same
 * rules as anyone's (§ Choosing nodes, "An operator is an account or a set of
 * accounts"). Every other account is its own operator until sets are
 * published (that section's open question).
 */
export const BUCKITUP_OPERATOR_ACCOUNTS: readonly string[] = [];
export const BUCKITUP = 'buckitup';

/** The operator a node counts toward: BuckitUp for its accounts, the account itself otherwise. */
export const operatorOf = (operatorUserHash: string, buckitup: readonly string[] = BUCKITUP_OPERATOR_ACCOUNTS): string =>
	buckitup.includes(operatorUserHash) ? BUCKITUP : operatorUserHash;

/** A node the client knows: its verified descriptor, and whether it answered its health check recently. */
export interface KnownNode {
	descriptor: NodeDescriptor;
	online: boolean;
}

export type NodeRefusal = 'offline' | 'guardian_operator';

/**
 * Why `node` cannot hold this secret's node half, or null. A node whose
 * descriptor did not verify never gets here. One run by a guardian — any
 * account of its operator among them — would put both halves with one party.
 */
export const refusalOf = (node: KnownNode, guardians: readonly string[], buckitup: readonly string[] = BUCKITUP_OPERATOR_ACCOUNTS): NodeRefusal | null => {
	if (!node.online) return 'offline';
	if (guardianRunning(node, guardians, buckitup)) return 'guardian_operator';
	return null;
};

/** The guardian whose operator runs `node` — the same account, or one of BuckitUp's — or null; online or not. */
export const guardianRunning = (node: KnownNode, guardians: readonly string[], buckitup: readonly string[] = BUCKITUP_OPERATOR_ACCOUNTS): string | null => {
	const op = operatorOf(node.descriptor.operator, buckitup);
	return guardians.find((g) => operatorOf(g, buckitup) === op) ?? null;
};

/** An operator holding `threshold` or more of the set's nodes, which could open the node half alone. */
export const dominantOperator = (nodes: readonly KnownNode[], threshold: number, buckitup: readonly string[] = BUCKITUP_OPERATOR_ACCOUNTS): string | null => {
	const count = new Map<string, number>();
	for (const n of nodes) {
		const op = operatorOf(n.descriptor.operator, buckitup);
		count.set(op, (count.get(op) ?? 0) + 1);
	}
	for (const [op, c] of count) if (c >= threshold) return op;
	return null;
};

/** The hosts `node` is reached at, its own and its gateways'. */
const hostsOf = (node: KnownNode): string[] => [...new Set(node.descriptor.urls.map((url) => new URL(url).hostname))];

/** The hosts that are a gateway for any of `nodes`. */
const gatewaysAmong = (nodes: readonly KnownNode[]): string[] => [
	...new Set(nodes.flatMap((n) => n.descriptor.urls.map(gatewayOf)).filter((host) => host !== null)),
];

/**
 * The gateways that alone cut the node threshold (pq_recovery_node_gateway
 * § Choosing gateways): without one, fewer than `threshold` nodes are
 * reachable. `only` are the nodes lost with it, all of whose URLs are on its
 * host: a node running on the gateway's own server too. Each gateway host
 * counts as an operator of its own until the client knows whose it is.
 */
export const gatewayCuts = (nodes: readonly KnownNode[], threshold: number): { gateway: string; only: string[]; reachable: number }[] => {
	return gatewaysAmong(nodes)
		.map((gateway) => {
			const only = nodes.filter((n) => hostsOf(n).every((host) => host === gateway)).map((n) => n.descriptor.id);
			return { gateway, only, reachable: nodes.length - only.length };
		})
		.filter(({ only, reachable }) => only.length > 0 && reachable < threshold);
};

export type SetProblem =
	| { kind: 'too_few_operators'; have: number; need: number }
	| { kind: 'dominant_operator'; operator: string }
	| { kind: 'gateway_cut'; gateway: string; only: string[]; reachable: number; need: number }
	| { kind: 'refused_node'; nodeId: string; reason: NodeRefusal; guardian: string | null }
	| { kind: 'threshold'; threshold: number; nodes: number };

/** Everything wrong with a chosen set of nodes and its threshold, for these guardians. */
export const setProblems = (nodes: readonly KnownNode[], threshold: number, guardians: readonly string[], buckitup: readonly string[] = BUCKITUP_OPERATOR_ACCOUNTS): SetProblem[] => {
	const out: SetProblem[] = [];
	for (const n of nodes) {
		const reason = refusalOf(n, guardians, buckitup);
		if (reason) out.push({ kind: 'refused_node', nodeId: n.descriptor.id, reason, guardian: guardianRunning(n, guardians, buckitup) });
	}
	const operators = new Set(nodes.map((n) => operatorOf(n.descriptor.operator, buckitup)));
	if (operators.size < MIN_NODE_OPERATORS) out.push({ kind: 'too_few_operators', have: operators.size, need: MIN_NODE_OPERATORS });
	// At least 2, and a spare: one node down must not stop a recovery (§ Choosing nodes).
	if (!Number.isInteger(threshold) || threshold < 2 || threshold >= nodes.length) out.push({ kind: 'threshold', threshold, nodes: nodes.length });
	const dominant = dominantOperator(nodes, threshold, buckitup);
	if (dominant) out.push({ kind: 'dominant_operator', operator: dominant });
	for (const cut of gatewayCuts(nodes, threshold)) out.push({ kind: 'gateway_cut', ...cut, need: threshold });
	return out;
};

/** The operators a suggestion is searched among, and the nodes looked at per size: a long list must not freeze the screen. */
const MAX_SEARCHED_OPERATORS = 12;
const MAX_SEARCH_STEPS = 5_000;

/**
 * The suggested set: the nodes that can be offered for these guardians, one
 * per operator — so no operator dominates by construction and BuckitUp gives
 * at most one — up to five, the threshold a majority. BuckitUp's node comes
 * first, then nodes that lean on no server the set leans on yet, then the
 * newest descriptor. The largest set no gateway cuts is taken, searched among
 * the operators and each one's nodes; when there is none, the set those
 * preferences alone give, so the owner is told which gateway is in the way.
 * Short of three operators, it says how many more the owner has to add.
 */
export const defaultNodeSet = (
	known: readonly KnownNode[],
	guardians: readonly string[],
	buckitup: readonly string[] = BUCKITUP_OPERATOR_ACCOUNTS,
): { nodes: KnownNode[]; threshold: number; missingOperators: number } => {
	const offered = known.filter((n) => !refusalOf(n, guardians, buckitup));
	const operator = (n: KnownNode) => operatorOf(n.descriptor.operator, buckitup);
	// BuckitUp's node first when there is one: it is the one most likely to stay up.
	const operators = [...new Set(offered.map(operator))].sort((a, b) => Number(b === BUCKITUP) - Number(a === BUCKITUP));
	const gateways = new Set(gatewaysAmong(offered));
	/** The hosts `n` goes down with: those of its own that are nobody's gateway, or, without one, all of them. */
	const leansOn = (n: KnownNode) => {
		const hosts = hostsOf(n);
		const own = hosts.filter((host) => !gateways.has(host));
		return own.length ? own : hosts;
	};
	/** `candidates` in the order to try them, after `picked`. */
	const ranked = (candidates: readonly KnownNode[], picked: readonly KnownNode[]): KnownNode[] => {
		const used = new Set(picked.flatMap(leansOn));
		const shared = (n: KnownNode) => leansOn(n).filter((host) => used.has(host)).length / leansOn(n).length;
		return candidates
			.map((n) => ({ n, shared: shared(n), at: operators.indexOf(operator(n)) }))
			.sort((a, b) => a.shared - b.shared || a.at - b.at || b.n.descriptor.issued_at - a.n.descriptor.issued_at)
			.map(({ n }) => n);
	};
	const others = (candidates: readonly KnownNode[], picked: KnownNode) => candidates.filter((n) => operator(n) !== operator(picked));

	const preferred: KnownNode[] = [];
	for (let left = offered; left.length && preferred.length < MAX_SEARCHED_OPERATORS; ) {
		const [best] = ranked(left, preferred);
		preferred.push(best);
		left = others(left, best);
	}

	const searched = new Set(preferred.map(operator));
	const largest = Math.min(MAX_DEFAULT_NODES, preferred.length);
	const uncut = (size: number): KnownNode[] | null => {
		let steps = 0;
		const extend = (picked: KnownNode[], candidates: KnownNode[]): KnownNode[] | null => {
			if (picked.length === size) return picked;
			let left = ranked(candidates, picked);
			while (new Set(left.map(operator)).size >= size - picked.length && steps < MAX_SEARCH_STEPS) {
				steps += 1;
				const [next, ...rest] = left;
				const set = [...picked, next];
				// More nodes behind one gateway than the whole set may lose: no way to complete it.
				const cut = gatewayCuts(set, majority(size) - (size - set.length)).length > 0;
				const found = cut ? null : extend(set, others(rest, next));
				if (found) return found;
				// Every set with `next` was tried.
				left = rest;
			}
			return null;
		};
		return extend([], offered.filter((n) => searched.has(operator(n))));
	};
	let nodes: KnownNode[] | null = null;
	for (let size = largest; size >= MIN_NODE_OPERATORS && !nodes; size -= 1) nodes = uncut(size);
	nodes ??= preferred.slice(0, MAX_DEFAULT_NODES);
	return { nodes, threshold: majority(nodes.length), missingOperators: Math.max(0, MIN_NODE_OPERATORS - nodes.length) };
};
