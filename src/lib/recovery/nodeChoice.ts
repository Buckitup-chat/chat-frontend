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

/** The gateways `node` is reached through, or none when it has an address of its own. */
const gatewaysOf = (node: KnownNode): string[] => {
	const gateways = node.descriptor.urls.map(gatewayOf);
	return gateways.includes(null) ? [] : [...new Set(gateways as string[])];
};

/**
 * The gateways that alone cut the node threshold (pq_recovery_node_gateway
 * § Choosing gateways): without one, fewer than `threshold` nodes are
 * reachable. `only` are the nodes it alone carries. Each gateway host counts
 * as an operator of its own until the client knows whose it is.
 */
export const gatewayCuts = (nodes: readonly KnownNode[], threshold: number): { gateway: string; only: string[]; reachable: number }[] => {
	const carriedAlone = new Map<string, string[]>();
	for (const n of nodes) {
		const [gateway, ...others] = gatewaysOf(n);
		if (gateway && !others.length) carriedAlone.set(gateway, [...(carriedAlone.get(gateway) ?? []), n.descriptor.id]);
	}
	return [...carriedAlone]
		.map(([gateway, only]) => ({ gateway, only, reachable: nodes.length - only.length }))
		.filter(({ reachable }) => reachable < threshold);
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

/**
 * The suggested set: the nodes that can be offered for these guardians, one
 * per operator — so no operator dominates by construction and BuckitUp gives
 * at most one — up to five, the threshold a majority. Nodes whose gateways
 * the set does not lean on yet come first, then the newest descriptor among
 * one operator's nodes; a smaller set is suggested when the larger would let
 * one gateway cut the threshold. Short of three operators, it says how many
 * more the owner has to add.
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
	const picked: KnownNode[] = [];
	const used = new Set<string>();
	/** How much of what reaches `n` the picked nodes already lean on: 0 for an address of its own. */
	const shared = (n: KnownNode) => {
		const gateways = gatewaysOf(n);
		return gateways.length ? gateways.filter((g) => used.has(g)).length / gateways.length : 0;
	};
	const better = (a: KnownNode, b: KnownNode) => shared(a) - shared(b) || b.descriptor.issued_at - a.descriptor.issued_at;
	while (picked.length < MAX_DEFAULT_NODES && operators.length) {
		const best = operators.map((op) => offered.filter((n) => operator(n) === op).sort(better)[0]);
		// The first of the least shared; BuckitUp's stays first, nothing being shared yet.
		const next = best.reduce((a, b) => (shared(b) < shared(a) ? b : a));
		operators.splice(best.indexOf(next), 1);
		picked.push(next);
		gatewaysOf(next).forEach((g) => used.add(g));
	}
	const sizes = Array.from({ length: Math.max(0, picked.length - MIN_NODE_OPERATORS + 1) }, (_, i) => picked.length - i);
	const size = sizes.find((n) => !gatewayCuts(picked.slice(0, n), majority(n)).length) ?? picked.length;
	const nodes = picked.slice(0, size);
	return { nodes, threshold: majority(nodes.length), missingOperators: Math.max(0, MIN_NODE_OPERATORS - nodes.length) };
};
