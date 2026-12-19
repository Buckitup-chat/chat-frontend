import { getUserCardsCollection } from './collections';
import { readAcceptedBase, freshestOf } from './acceptedSnapshot';
import { enqueueIntent, intentsOf } from './intents';
import { signAndDispatchIntent } from './intentRecovery';
import { DurabilityError, type DeliveryHandle } from './ingest';
import { pendingCardWrites, readCardClock, writeCardClock, withAccountLock, storedWriteState } from './outbox';
import { settled, isLiveNow } from './shapeLink';
import { assertNever } from './storedRead';
import type { ReadyRowIntent } from './intentRecovery';
import type { UserCardRow } from '@buckitup/pq-client/types';
import { verifyReplicatedRow } from './rowVerification';
import { nextOwnerTimestamp } from './time';
import { readShapeOnce } from './shapeRead';
import { wireBool } from '@buckitup/pq-client/schema';
import { toBase64, toBytes } from '@buckitup/pq-client/signature';

export interface UserCardFields {
	user_hash: string;
	name?: string | null;
	sign_pkey: string;
	contact_pkey: string;
	contact_cert: string;
	crypt_pkey: string;
	crypt_cert: string;
}

type CardMutation = { modified?: { owner_timestamp?: unknown }; changes?: { owner_timestamp?: unknown } };

const timestampOf = (value: unknown): number | null => {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? n : null;
};

export const BOOTSTRAP_CARD_PURPOSE = 'bootstrap-prerequisite' as const;

export type CardBlockReason =
	| 'accepted_locked'
	| 'accepted_corrupt'
	| 'accepted_unavailable'
	/** A card intent or outbox record of this account cannot be read. */
	| 'pending_unreadable'
	/** A bootstrap card's stored write cannot be read or is not this account's. */
	| 'bootstrap_unconfirmed'
	| 'clock_unreadable'
	/** The shape is not live: neither the card nor its absence is proven. */
	| 'shape_unavailable'
	/** The live shape has no card and nothing else proves one. */
	| 'card_unproven'
	/** The live shape has a card for this account that does not verify: neither a card nor its absence. */
	| 'card_unverified';

const BLOCK_MESSAGES: Record<CardBlockReason, string> = {
	accepted_locked: 'the locally accepted card cannot be read while the account is locked',
	accepted_corrupt: 'the locally accepted card is damaged or not this account\'s',
	accepted_unavailable: 'the locally accepted card cannot be read',
	pending_unreadable: 'a pending change to your profile card cannot be read',
	bootstrap_unconfirmed: 'the stored first publication of your profile card cannot be read',
	clock_unreadable: 'the card timestamp record cannot be read',
	shape_unavailable: 'the server\'s copy of your profile card cannot be checked right now',
	card_unproven: 'the server has no profile card for this account',
	card_unverified: 'the server\'s copy of your profile card does not verify',
};

export class CardAuthoringBlockedError extends Error {
	constructor(readonly reason: CardBlockReason) {
		super(`Your profile card cannot be published now (${BLOCK_MESSAGES[reason]}) — nothing new is written until it can be.`);
		this.name = 'CardAuthoringBlockedError';
	}
}

async function pendingCardTimestamp(userHash: string): Promise<{ highest: number | null; inFlight: boolean }> {
	let highest: number | null = null;
	let inFlight = false;
	const consider = (value: unknown) => {
		const ts = timestampOf(value);
		if (ts !== null && (highest === null || ts > highest)) highest = ts;
	};
	const { entries, issues } = await intentsOf(userHash);
	if (issues.some((issue) => issue.owner === 'current')) throw new CardAuthoringBlockedError('pending_unreadable');
	for (const entry of entries) {
		if (entry.relation !== 'user_cards') continue;
		inFlight = true;
		consider((entry.intent as { row?: { owner_timestamp?: unknown } }).row?.owner_timestamp);
	}
	let outboxWrites: Awaited<ReturnType<typeof pendingCardWrites>>;
	try {
		outboxWrites = await pendingCardWrites(userHash);
	} catch {
		throw new CardAuthoringBlockedError('pending_unreadable');
	}
	for (const entry of outboxWrites) {
		if (entry.status !== 'quarantined') inFlight = true;
		for (const m of entry.mutations as CardMutation[]) consider((m.modified ?? m.changes)?.owner_timestamp);
	}
	return { highest, inFlight };
}

export function withCardLock<T>(userHash: string, fn: () => Promise<T>): Promise<T> {
	return withAccountLock(`user_cards:${userHash}`, fn);
}

type AuthoringDecision = Extract<CardDecision, { kind: 'author-bootstrap' | 'author-update' }>;

export async function storeCardIntentUnderLock(
	card: UserCardFields,
	decision: AuthoringDecision,
): Promise<{ intentId: string; readyRow: ReadyRowIntent }> {
	const userHash = card.user_hash;
	const bootstrap = decision.kind === 'author-bootstrap';
	await writeCardClock(userHash, decision.ownerTimestamp);
	const readyRow = {
		kind: 'ready-row' as const,
		relation: 'user_cards',
		mutationType: bootstrap ? 'insert' as const : 'update' as const,
		...(bootstrap ? { purpose: BOOTSTRAP_CARD_PURPOSE } : {}),
		row: {
			user_hash: userHash,
			name: card.name || 'User',
			sign_pkey: toBase64(toBytes(card.sign_pkey)),
			contact_pkey: toBase64(toBytes(card.contact_pkey)),
			contact_cert: toBase64(toBytes(card.contact_cert)),
			crypt_pkey: toBase64(toBytes(card.crypt_pkey)),
			crypt_cert: toBase64(toBytes(card.crypt_cert)),
			deleted_flag: false,
			owner_timestamp: decision.ownerTimestamp,
		},
	};
	const intentId = await enqueueIntent(readyRow, userHash, 'user_cards');
	if (intentId === null) throw new DurabilityError();
	return { intentId, readyRow };
}

export async function storeUserCardIntentUnderLock(card: UserCardFields): Promise<{ intentId: string; readyRow: ReadyRowIntent }> {
	const decision = await decideCardConstruction(card.user_hash, 'update');
	if (decision.kind === 'blocked') throw new CardAuthoringBlockedError(decision.reason);
	if (decision.kind !== 'author-update') throw new Error(`an ordinary card update cannot be decided as ${decision.kind}`);
	return storeCardIntentUnderLock(card, decision);
}

export function storeUserCardIntent(card: UserCardFields): Promise<{ intentId: string; readyRow: ReadyRowIntent }> {
	return withCardLock(card.user_hash, () => storeUserCardIntentUnderLock(card));
}

export async function publishUserCard(card: UserCardFields, signSkey: Uint8Array): Promise<DeliveryHandle> {
	const { intentId, readyRow } = await storeUserCardIntent(card);
	return signAndDispatchIntent(intentId, readyRow, signSkey);
}

export type PendingBootstrapCard =
	| { kind: 'intent'; intentId: string; intent: ReadyRowIntent }
	/** Stored in the outbox, not yet accepted by the server. */
	| { kind: 'stored'; intentId: string; outboxId: string };

export class BootstrapCardRejectedError extends Error {
	constructor(detail: string) {
		super(`Your profile card was refused (${detail}) — this account cannot be signed in on this device until it is published.`);
		this.name = 'BootstrapCardRejectedError';
	}
}

export type CardConstructionMode = 'register' | 'import' | 'sign-in' | 'update' | 'recover';

export type CardDecision =
	| { kind: 'proven' }
	/** A stored bootstrap card is unaccepted: that exact operation, not a new one. */
	| { kind: 'reuse-bootstrap'; operation: PendingBootstrapCard }
	| { kind: 'author-bootstrap'; ownerTimestamp: number }
	| { kind: 'author-update'; ownerTimestamp: number }
	/** Every stored bootstrap card was refused. */
	| { kind: 'rejected'; reason: string }
	| { kind: 'blocked'; reason: CardBlockReason };

const blocked = (reason: CardBlockReason) => ({ kind: 'blocked', reason }) as const;

type BootstrapOperations =
	| { kind: 'read'; accepted: boolean; pending: PendingBootstrapCard | null; rejected: string | null }
	| { kind: 'blocked'; reason: CardBlockReason };

async function readBootstrapOperations(userHash: string): Promise<BootstrapOperations> {
	let scan: Awaited<ReturnType<typeof intentsOf>>;
	try {
		scan = await intentsOf(userHash, { includeResolved: true });
	} catch {
		return blocked('pending_unreadable');
	}
	let accepted = false;
	let pending: PendingBootstrapCard | null = null;
	let rejected: string | null = null;
	let unconfirmed = false;
	for (const entry of scan.entries) {
		if (entry.relation !== 'user_cards' || (entry.intent as { purpose?: unknown }).purpose !== BOOTSTRAP_CARD_PURPOSE) continue;
		const intent = entry.intent as ReadyRowIntent & { resolved?: boolean; ref?: string | null };
		if (!intent.resolved) {
			pending = { kind: 'intent', intentId: entry.id, intent };
			continue;
		}
		const state = intent.ref ? await storedWriteState(intent.ref, userHash) : { kind: 'unconfirmed' as const };
		if (state.kind === 'accepted') accepted = true;
		else if (state.kind === 'unconfirmed') unconfirmed = true;
		else if (state.kind === 'rejected') rejected = state.reason;
		else pending = { kind: 'stored', intentId: entry.id, outboxId: intent.ref! };
	}
	if (accepted) return { kind: 'read', accepted: true, pending, rejected: null };
	if (scan.issues.some((issue) => issue.owner === 'current')) return blocked('pending_unreadable');
	if (unconfirmed) return blocked('bootstrap_unconfirmed');
	return { kind: 'read', accepted: false, pending, rejected };
}

async function readPendingCardWrites(userHash: string): Promise<Awaited<ReturnType<typeof pendingCardTimestamp>> | ReturnType<typeof blocked>> {
	try {
		return await pendingCardTimestamp(userHash);
	} catch {
		return blocked('pending_unreadable');
	}
}

async function nextCardTimestamp(userHash: string, known: number): Promise<number | ReturnType<typeof blocked>> {
	let clock: number;
	try {
		clock = await readCardClock(userHash);
	} catch {
		return blocked('clock_unreadable');
	}
	return nextOwnerTimestamp(Math.max(clock, known));
}

type ShapeCard = { kind: 'card'; row: UserCardRow } | { kind: 'none' } | { kind: 'unverified' };
async function shapeCardOf(row: UserCardRow | undefined): Promise<ShapeCard> {
	if (!row) return { kind: 'none' };
	const verification = await verifyReplicatedRow('user_cards', row as unknown as Record<string, unknown>, async () => null);
	return verification.status === 'verified' ? { kind: 'card', row } : { kind: 'unverified' };
}

/**
 * The freshest self-signed card of this account the device knows, or null: the
 * card the server last accepted from this device, or the card the live
 * user_cards shape holds — the two sources an update's timestamp is decided
 * from (decideCardConstruction), each verified. A deleted card is no card.
 */
export async function freshestOwnCard(userHash: string): Promise<UserCardRow | null> {
	let accepted: ShapeCard = { kind: 'none' };
	try {
		const read = await readAcceptedBase('user_cards', userHash, userHash);
		// What goes to a peer verifies, wherever it was kept.
		if (read.kind === 'present') accepted = await shapeCardOf(read.row);
	} catch (e) {
		console.warn('[userCardIntent] the accepted card cannot be read:', e);
	}
	const shapeCard = await liveShapeCard(userHash);
	const freshest = freshestOf(accepted.kind === 'card' ? accepted.row : null, shapeCard.kind === 'card' ? shapeCard.row : null);
	return freshest && !freshest.deleted_flag && freshest.sign_b64 ? freshest : null;
}

/**
 * The account's card in the user_cards shape, verified — only while the
 * shape is live: a stale or failed shape proves neither the card nor its
 * absence. The lookup an ordinary card update dates itself from, and that
 * freshestOwnCard sends.
 */
async function liveShapeCard(userHash: string): Promise<ShapeCard> {
	const cards = getUserCardsCollection();
	return shapeCardOf(isLiveNow(cards) ? cards.get(userHash) as UserCardRow | undefined : undefined);
}

const SERVER_CARD_READ_TIMEOUT_MS = 20_000;

async function serverCard(userHash: string): Promise<ShapeCard | null> {
	let rows: UserCardRow[];
	try {
		rows = await readShapeOnce<UserCardRow>('user_cards', `user_hash='${userHash}'`, AbortSignal.timeout(SERVER_CARD_READ_TIMEOUT_MS));
	} catch (e) {
		console.warn('[userCardIntent] the server\'s card could not be read:', e);
		return null;
	}
	const row = rows.find((r) => r.user_hash === userHash && !wireBool(r.deleted_flag));
	return shapeCardOf(row && {
		...row,
		deleted_flag: false,
		owner_timestamp: row.owner_timestamp === null || row.owner_timestamp === undefined ? null : Number(row.owner_timestamp),
	});
}

export type ServerCardVerdict =
	| { kind: 'card'; row: UserCardRow }
	| { kind: 'missing' }
	| { kind: 'deleted' }
	| { kind: 'invalid' }
	| { kind: 'unavailable' };

/**
 * The server's card for `userHash`, read live: a verified card, a verified
 * deleted card, a card that does not verify, none — or 'unavailable' when the
 * read did not complete (no connection, a timeout, a failed request), which
 * says nothing about the card.
 */
export async function readServerCardVerdict(userHash: string): Promise<ServerCardVerdict> {
	let rows: UserCardRow[];
	try {
		rows = await readShapeOnce<UserCardRow>('user_cards', `user_hash='${userHash}'`, AbortSignal.timeout(SERVER_CARD_READ_TIMEOUT_MS));
	} catch (e) {
		console.warn('[userCardIntent] the server\'s card could not be read:', e);
		return { kind: 'unavailable' };
	}
	const row = rows.find((r) => r.user_hash === userHash);
	if (!row) return { kind: 'missing' };
	const deleted = wireBool(row.deleted_flag);
	const read = {
		...row,
		deleted_flag: deleted,
		owner_timestamp: row.owner_timestamp === null || row.owner_timestamp === undefined ? null : Number(row.owner_timestamp),
	} as UserCardRow;
	if ((await shapeCardOf(read)).kind !== 'card') return { kind: 'invalid' };
	return deleted ? { kind: 'deleted' } : { kind: 'card', row: read };
}

export async function acceptedCardTimestamp(userHash: string): Promise<number | null> {
	const accepted = await readAcceptedBase('user_cards', userHash, userHash);
	return accepted.kind === 'present' ? timestampOf(accepted.row.owner_timestamp) : null;
}

export async function decideCardConstruction(
	userHash: string,
	mode: CardConstructionMode,
	{ acceptedAfter = null }: { acceptedAfter?: number | null } = {},
): Promise<CardDecision> {
	const accepted = await readAcceptedBase('user_cards', userHash, userHash);
	switch (accepted.kind) {
		case 'locked': return blocked('accepted_locked');
		case 'corrupt': return blocked('accepted_corrupt');
		case 'unavailable': return blocked('accepted_unavailable');
		case 'present':
		case 'missing': break;
		default: return assertNever(accepted);
	}
	if (mode === 'recover') {
		const acceptedTs = accepted.kind === 'present' ? timestampOf(accepted.row.owner_timestamp) : null;
		if (acceptedTs !== null && acceptedTs > (acceptedAfter ?? 0)) return { kind: 'proven' };
		const ops = await readBootstrapOperations(userHash);
		if (ops.kind === 'blocked') return ops;
		if (ops.pending) return { kind: 'reuse-bootstrap', operation: ops.pending };
		const pending = await readPendingCardWrites(userHash);
		if ('kind' in pending) return pending;
		const ownerTimestamp = await nextCardTimestamp(userHash, Math.max(acceptedTs ?? 0, pending.highest ?? 0));
		return typeof ownerTimestamp === 'number' ? { kind: 'author-bootstrap', ownerTimestamp } : ownerTimestamp;
	}

	const cards = getUserCardsCollection();

	if (mode === 'update') {
		let shapeCard = await liveShapeCard(userHash);
		const pending = await readPendingCardWrites(userHash);
		if ('kind' in pending) return pending;
		if (accepted.kind === 'missing' && !pending.inFlight && shapeCard.kind !== 'card') {
			const shape = await settled(cards as unknown as Parameters<typeof settled>[0]);
			if (shape.state === 'live') shapeCard = await shapeCardOf(cards.get(userHash) as UserCardRow | undefined);
			if (shapeCard.kind !== 'card') {
				const ops = await readBootstrapOperations(userHash);
				if (ops.kind === 'blocked') return ops;
				if (!ops.accepted && !ops.pending) {
					if (shapeCard.kind === 'unverified') return blocked('card_unverified');
					return blocked(shape.state === 'live' ? 'card_unproven' : 'shape_unavailable');
				}
			}
		}
		const known = Math.max(
			timestampOf(accepted.kind === 'present' ? accepted.row.owner_timestamp : null) ?? 0,
			timestampOf(shapeCard.kind === 'card' ? shapeCard.row.owner_timestamp : null) ?? 0,
			pending.highest ?? 0,
		);
		const ownerTimestamp = await nextCardTimestamp(userHash, known);
		return typeof ownerTimestamp === 'number' ? { kind: 'author-update', ownerTimestamp } : ownerTimestamp;
	}

	if (accepted.kind === 'present') return { kind: 'proven' };
	const shape = mode === 'register' ? null : await settled(cards as unknown as Parameters<typeof settled>[0]);
	const live = shape?.state === 'live';
	const shapeCard = live ? await shapeCardOf(cards.get(userHash) as UserCardRow | undefined) : { kind: 'none' as const };
	if (shapeCard.kind === 'card') return { kind: 'proven' };

	const ops = await readBootstrapOperations(userHash);
	if (ops.kind === 'blocked') return ops;
	if (ops.accepted) return { kind: 'proven' };
	if (ops.pending) return { kind: 'reuse-bootstrap', operation: ops.pending };
	if (ops.rejected !== null) return { kind: 'rejected', reason: ops.rejected };

	if (shapeCard.kind === 'unverified') return blocked('card_unverified');
	if (mode === 'sign-in' && !live) return blocked('shape_unavailable');
	if (mode === 'import' && !live) return blocked('shape_unavailable');
	const pending = await readPendingCardWrites(userHash);
	if ('kind' in pending) return pending;
	if (mode === 'sign-in' && pending.inFlight) return blocked('card_unproven');
	if (mode !== 'register') {
		const onServer = await serverCard(userHash);
		if (!onServer) return blocked('shape_unavailable');
		if (onServer.kind === 'card') return { kind: 'proven' };
		if (onServer.kind === 'unverified') return blocked('card_unverified');
	}
	const ownerTimestamp = await nextCardTimestamp(userHash, pending.highest ?? 0);
	return typeof ownerTimestamp === 'number' ? { kind: 'author-bootstrap', ownerTimestamp } : ownerTimestamp;
}
