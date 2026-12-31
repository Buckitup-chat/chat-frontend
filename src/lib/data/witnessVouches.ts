// The owner's vouches for the server's KeyWitnessBot, which its custodian node
// needs to run (chat repo: pq_recovery_services § The owner's endorsement):
// the two scopes the bot writes under on that device, and nothing wider.
//
// What counts is what the server counts (Chat.Data.VouchToken): a live row
// that covers the scope, unless a revocation of the same pair covers it. A
// wider live vouch serves as well; a wider revocation outlasts a narrow vouch.
import type { ContactAccessWrite, QueuedVouch, SignedVouchRow } from '@buckitup/pq-client/contactAccess';
import { signRow, wireBool } from '@buckitup/pq-client/rows';
import { storageScope, vouchRow } from '@buckitup/pq-client/vouch';
import { getVerifiedSignPkey } from './cardRegistry';
import { queuedVouchOf, sendVouch, type ContactVouchSession } from './contactVouches';
import { resolveSigningKey } from './keyCustody';
import { awaitEntryOutcome, discardEntry, pendingEntries, withAccountLock } from './outbox';
import { verifyReplicatedRow } from './rowVerification';
import { readShapeOnce } from './shapeRead';
import { nextOwnerTimestamp } from './time';
import { withBudget } from '../withBudget';

export const WITNESS_SHAPES = ['dialog_keys', 'dialog_messages'] as const;

export const witnessScopes = (deviceId: string): string[] => WITNESS_SHAPES.map((shape) => storageScope(deviceId, 'write', shape));

/** A row of the owner's for the bot. */
type Vouch = Pick<SignedVouchRow, 'kind' | 'owner_timestamp' | 'deleted_flag'>;

/** Whether a vouch of `wide` covers `scope`: `scope_narrower_or_eq(scope, wide)` on the server. */
const covers = (wide: string, scope: string): boolean => {
	const wanted = scope.split('.');
	const given = wide.split('.');
	return wanted.length >= given.length && given.every((segment, i) => segment === '*' || segment === wanted[i]);
};

const inForce = (vouches: readonly Vouch[], scope: string): boolean => {
	const revoked = vouches.filter((v) => v.deleted_flag);
	return !revoked.some((v) => covers(v.kind, scope))
		&& vouches.some((v) => !v.deleted_flag && covers(v.kind, scope) && !revoked.some((r) => covers(r.kind, v.kind)));
};

/** Scopes a narrow vouch cannot bring in force: a wider revocation covers them. */
const outlasted = (vouches: readonly Vouch[], scope: string): boolean =>
	vouches.some((v) => v.deleted_flag && v.kind !== scope && covers(v.kind, scope));

export class WitnessVouchError extends Error {
	/**
	 * - `unverified`: a row of the owner's does not verify here, so no newer one can follow it;
	 * - `wider_revocation`: the owner once revoked more than these scopes for the bot;
	 * - `waiting`: signed and stored on this device, the server has not taken it yet;
	 * - `rejected`: the server refused it;
	 * - `unsent`: it could not be stored for sending, so nothing was sent;
	 * - `session`: the account is no longer the open one.
	 */
	constructor(readonly reason: 'unverified' | 'wider_revocation' | 'waiting' | 'rejected' | 'unsent' | 'session', options?: ErrorOptions) {
		super(`witness vouch: ${reason}`, options);
	}
}

const readVouches = async (issuerHash: string, witnessHash: string): Promise<Vouch[]> => {
	const rows = await readShapeOnce<Record<string, unknown>>('vouch_tokens', `issuer_hash='${issuerHash}' AND subject_hash='${witnessHash}'`);
	const own = rows.filter((row) => row.issuer_hash === issuerHash && row.subject_hash === witnessHash);
	const checks = await Promise.all(own.map((row) => verifyReplicatedRow('vouch_tokens', row, getVerifiedSignPkey)));
	if (checks.some((check) => check.status !== 'verified')) throw new WitnessVouchError('unverified');
	return own.map((row) => ({ kind: String(row.kind), owner_timestamp: Number(row.owner_timestamp), deleted_flag: wireBool(row.deleted_flag) }));
};

/**
 * What the owner's own vouches let the bot write on `deviceId`: the `whole` of
 * its alerts, or `any` part of them, which is still to be withdrawn.
 */
export const readWitnessVouch = async (issuerHash: string, witnessHash: string, deviceId: string): Promise<{ whole: boolean; any: boolean }> => {
	const vouches = await readVouches(issuerHash, witnessHash);
	const scopes = witnessScopes(deviceId).map((scope) => inForce(vouches, scope));
	return { whole: scopes.every(Boolean), any: scopes.some(Boolean) };
};

/** How long a vouch may take to be accepted before the screen says it waits. */
const ACCEPT_MS = 15_000;

/** This device's vouches for the bot the shape may not show yet. */
const queuedVouches = async (issuerHash: string, witnessHash: string): Promise<QueuedVouch[]> =>
	(await pendingEntries(issuerHash)).map(queuedVouchOf).filter((queued): queued is QueuedVouch => queued?.subjectHash === witnessHash);

/**
 * Signs and sends the owner's row of `scope`, in place of any still `queued`:
 * those go only once their replacement is signed and the account still open.
 * Resolves to the outbox entry to wait for, or null when the server took it.
 */
const sendScope = async (
	session: ContactVouchSession,
	signSkey: Uint8Array,
	witnessHash: string,
	scope: string,
	granted: boolean,
	stored: Vouch | undefined,
	queued: readonly QueuedVouch[],
): Promise<string | null> => {
	const { issuerHash } = session;
	const key = { kind: scope, issuer_hash: issuerHash, subject_hash: witnessHash };
	const writeAfter = (after: number, exists: boolean): ContactAccessWrite => {
		const fields = vouchRow({ kind: scope, issuerHash, subjectHash: witnessHash }, { granted, ownerTimestamp: nextOwnerTimestamp(after) });
		const row = signRow('vouch_tokens', { ...fields }, signSkey) as unknown as SignedVouchRow;
		const { deleted_flag, owner_timestamp, sign_b64 } = row;
		return exists ? { type: 'update', key, changes: { deleted_flag, owner_timestamp, sign_b64 }, row } : { type: 'insert', row };
	};
	const send = async (write: ContactAccessWrite) => {
		if (!session.stillCurrent()) throw new WitnessVouchError('session');
		return sendVouch(write, session.signingKey);
	};

	const after = Math.max(stored?.owner_timestamp ?? 0, ...queued.map((q) => q.ownerTimestamp));
	const write = writeAfter(after, !!stored);
	if (!session.stillCurrent()) throw new WitnessVouchError('session');
	for (const { outboxId, settled } of queued) {
		if (!settled) await discardEntry(outboxId);
	}
	let sent = await send(write);
	if (sent.kind === 'conflict') {
		// The server holds a row this read did not show yet: one taken off the queue above, or another device's
		if (sent.outboxId) await discardEntry(sent.outboxId);
		const held = (await readVouches(issuerHash, witnessHash)).find((v) => v.kind === scope);
		sent = await send(writeAfter(Math.max(after, held?.owner_timestamp ?? 0), true));
	}
	if (sent.kind === 'accepted') return null;
	const cause = 'error' in sent ? sent.error : undefined;
	if (sent.kind === 'conflict' || sent.kind === 'rejected') throw new WitnessVouchError('rejected', { cause });
	if (!sent.outboxId) throw new WitnessVouchError('unsent', { cause });
	return sent.outboxId;
};

/** Waits until the server has taken the stored row `outboxId`. */
const awaitAccepted = async (outboxId: string, issuerHash: string): Promise<void> => {
	const outcome = await withBudget(awaitEntryOutcome(outboxId, issuerHash), ACCEPT_MS, 'vouch').catch(() => null);
	if (outcome?.kind === 'accepted') return;
	throw new WitnessVouchError(outcome ? 'rejected' : 'waiting');
};

/**
 * Every row is stored for sending before any is waited for, and one that fails
 * keeps no other from being sent: a revocation must reach all scopes. Throws
 * the first failure once all were tried.
 */
const setWitnessVouches = (session: ContactVouchSession, witnessHash: string, deviceId: string, granted: boolean): Promise<void> =>
	withAccountLock(`witness-vouches:${session.issuerHash}`, async () => {
		const vouches = await readVouches(session.issuerHash, witnessHash);
		const queued = await queuedVouches(session.issuerHash, witnessHash);
		const scopes = witnessScopes(deviceId).filter((scope) => inForce(vouches, scope) !== granted || queued.some((q) => q.kind === scope));
		if (granted && scopes.some((scope) => outlasted(vouches, scope))) throw new WitnessVouchError('wider_revocation');
		if (!scopes.length) return;
		const signSkey = await resolveSigningKey(session.signingKey);
		const sent: PromiseSettledResult<string | null>[] = [];
		for (const scope of scopes) {
			const row = sendScope(session, signSkey, witnessHash, scope, granted, vouches.find((v) => v.kind === scope), queued.filter((q) => q.kind === scope));
			sent.push(...await Promise.allSettled([row]));
		}
		const taken = await Promise.allSettled(sent.map(async (row) => {
			if (row.status === 'rejected') throw row.reason;
			if (row.value) await awaitAccepted(row.value, session.issuerHash);
		}));
		const failed = taken.find((row) => row.status === 'rejected');
		if (failed) throw failed.reason;
	});

/** Vouches for the bot where the owner does not already. Resolves once the server has accepted every row. */
export const vouchForWitness = (session: ContactVouchSession, witnessHash: string, deviceId: string): Promise<void> =>
	setWitnessVouches(session, witnessHash, deviceId, true);

/** Withdraws the bot's two scopes, under a wider vouch too. The node stops and releases no shares. */
export const revokeWitness = (session: ContactVouchSession, witnessHash: string, deviceId: string): Promise<void> =>
	setWitnessVouches(session, witnessHash, deviceId, false);
