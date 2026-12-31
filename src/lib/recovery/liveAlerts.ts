// The alerts of live rounds as chat servers read them from the chain (chat
// repo: pq_recovery_services § In the app). Every server names an on-chain
// event the same, so an alert that several of them report is one alert here.
// Pure: the servers' answers come in, the rounds to warn about go out.
import type { Deployment } from './deployments';
import type { RoundAck, RoundAlert } from './rounds';

export type ServerAlertType = 'RECOVERY_STARTED' | 'QUORUM_REACHED';

export interface ServerAlert {
	/** `chainId:contract:secretId:round:type`, the same on every server. */
	eventId: string;
	secretId: string;
	round: number;
	type: ServerAlertType;
	/** Unix seconds; 0 before quorum. */
	executeAfter: number;
	expiresAt: number;
}

/** A round servers report, with the event that says most about it. */
export interface ServerRound extends RoundAlert {
	eventId: string;
}

const SECRET_ID = /^0x[0-9a-f]{64}$/;
const isTime = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

/**
 * The alert in a server's `row`, or null for one that is malformed or about
 * another deployment than this app's. The id is made here from the fields: a
 * server that names an event its own way adds no second alert.
 */
export const readAlert = (row: unknown, deployment: Pick<Deployment, 'chainId' | 'secretRecovery'>): ServerAlert | null => {
	if (!row || typeof row !== 'object') return null;
	const { chainId, contract, secretId: id, round, type, executeAfter, expiresAt } = row as Record<string, unknown>;
	const secretId = typeof id === 'string' ? id.toLowerCase() : '';
	const ours = deployment.secretRecovery.toLowerCase();
	if (chainId !== deployment.chainId || typeof contract !== 'string' || contract.toLowerCase() !== ours) return null;
	if (!SECRET_ID.test(secretId) || !Number.isSafeInteger(round) || (round as number) < 0) return null;
	if (type !== 'RECOVERY_STARTED' && type !== 'QUORUM_REACHED') return null;
	if (type === 'QUORUM_REACHED' && !(isTime(executeAfter) && isTime(expiresAt))) return null;
	return {
		eventId: `${chainId}:${ours}:${secretId}:${round}:${type}`,
		secretId,
		round: round as number,
		type,
		executeAfter: isTime(executeAfter) ? executeAfter : 0,
		expiresAt: isTime(expiresAt) ? expiresAt : 0,
	};
};

/** Every event once, whichever servers reported it. */
export const mergeAlerts = (answers: readonly (readonly ServerAlert[])[]): ServerAlert[] =>
	[...new Map(answers.flat().map((a) => [a.eventId, a])).values()];

/** Each secret's newest round in `alerts` that is not over at `now`, once. */
export const roundsOf = (alerts: readonly ServerAlert[], now: number): ServerRound[] => {
	const bySecret = new Map<string, ServerAlert>();
	for (const a of alerts) {
		const known = bySecret.get(a.secretId);
		if (!known || a.round > known.round || (a.round === known.round && a.type === 'QUORUM_REACHED')) bySecret.set(a.secretId, a);
	}
	return [...bySecret.values()].filter((a) => !a.expiresAt || a.expiresAt > now).map((a) => ({
		eventId: a.eventId,
		secretId: a.secretId,
		round: a.round,
		phase: a.type === 'RECOVERY_STARTED' ? 'voting' : now < a.executeAfter ? 'timelock' : 'window',
		executeAfter: a.executeAfter,
		expiresAt: a.expiresAt,
		recipient: null,
	}));
};

/** What this app's own reading of the chain says about the account's backup. */
export interface ChainView {
	/** The secret its last check got an answer about, or null when the chain did not answer. */
	answered: string | null;
	/** The live round it found, which stands while the chain does not answer. */
	alert: RoundAlert | null;
}

/**
 * Whether the chain already told this app about `round`, so a server's word
 * adds nothing: a round the chain says is over is over. While the chain does
 * not answer, only the round it last showed counts, and a quorum reached
 * since then is news.
 */
export const coveredByChain = (round: ServerRound, chain: ChainView): boolean => {
	if (chain.answered?.toLowerCase() === round.secretId) return true;
	const a = chain.alert;
	if (!a || a.secretId.toLowerCase() !== round.secretId || a.round < round.round) return false;
	return a.round > round.round || a.phase !== 'voting' || round.phase === 'voting';
};

/** Whether the owner said `round` is theirs: this very event, or the round as the chain showed it (rounds.ts, `acknowledged`; a round elects one device). */
export const seenByOwner = (round: ServerRound, seen: readonly string[], ack: Record<string, RoundAck | undefined>): boolean => {
	if (seen.includes(round.eventId)) return true;
	const a = Object.entries(ack).find(([id]) => id.toLowerCase() === round.secretId)?.[1];
	return a?.round === round.round && (round.phase === 'voting' || !!a.recipient);
};
