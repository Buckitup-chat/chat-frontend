// Alert channels outside the app: subscriptions on a notification server,
// owned by the secret owner's wallet (backitup-recovery-backend
// docs/INTEGRATION.md § 9.5; a chat server answers the same under /recovery,
// chat repo pq_recovery_services § External channels). The owner is told when a recovery of their
// secret starts and when it reaches quorum — the veto path, so a backup is not
// finished without a channel or an explicit skip (plan § 7.2).
import { addressOf, personalSignHex } from './evmSign';

export type AlertKind = 'telegram' | 'webhook' | 'buckitup';

export interface Subscription {
	id: string;
	kind: AlertKind;
	createdAt: string;
}

export class AlertsError extends Error {
	constructor(
		readonly status: number,
		message: string,
		/** The server's code for the refusal, where it names one. */
		readonly reason: string | null = null,
	) {
		super(message);
	}
}

const walletOf = addressOf;

export const subscribeMessage = (wallet: string, channel: AlertKind, target: string, ts: number): string =>
	['Backitup notifications subscribe', `wallet: ${wallet.toLowerCase()}`, `channel: ${channel}`, `target: ${target}`, `ts: ${ts}`].join('\n');
const readMessage = (wallet: string, ts: number) => ['Backitup notifications read', `wallet: ${wallet.toLowerCase()}`, `ts: ${ts}`].join('\n');

const nowSec = () => Math.floor(Date.now() / 1000);
const TIMEOUT_MS = 20_000;

const call = async (url: string, init: Parameters<typeof fetch>[1] = {}, fetchImpl: typeof fetch = fetch) => {
	const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
	const text = await res.text();
	let body: any = null;
	try {
		body = JSON.parse(text);
	} catch {
		// not JSON
	}
	// `error` is only the status in words where `message` says what is wrong
	if (!res.ok) throw new AlertsError(res.status, [body?.message ?? body?.error ?? (text || `answered ${res.status}`)].flat().join('; '), body?.reason ?? null);
	return body;
};

/** `path` on the notification server at `base`. */
const endpoint = (base: string, path: string) => `${base.replace(/\/+$/, '')}/api/notifications${path}`;

/** A read of the wallet's own records at `url`, signed with the read message; `extra` joins the query. */
const signedGet = async (url: string, ownerKey: string, extra: Record<string, string> = {}, fetchImpl?: typeof fetch) => {
	const wallet = walletOf(ownerKey);
	const ts = nowSec();
	const sig = personalSignHex(ownerKey, readMessage(wallet, ts));
	const q = new URLSearchParams({ wallet, ts: String(ts), sig, ...extra });
	return call(`${url}?${q}`, {}, fetchImpl);
};

/** A list the server answered. Anything else — a page, for one — is no notification server, not one with nothing. */
const listed = (body: unknown): any[] => {
	if (!Array.isArray(body)) throw new AlertsError(404, 'There is no notification server at this address.');
	return body;
};

/** The wallet's subscriptions on the server at `base` — kinds only, never targets. */
export const listSubscriptions = async (base: string, ownerKey: string, fetchImpl?: typeof fetch): Promise<Subscription[]> =>
	listed(await signedGet(endpoint(base, '/subscriptions'), ownerKey, {}, fetchImpl));

/** The alerts of the live rounds on the wallet's secrets, as the chat server at `base` answers them: liveAlerts.ts checks each. */
export const readAlerts = async (base: string, ownerKey: string, fetchImpl?: typeof fetch): Promise<unknown[]> =>
	listed(await signedGet(`${base.replace(/\/+$/, '')}/api/alerts`, ownerKey, {}, fetchImpl));

const post = (url: string, body: unknown, fetchImpl?: typeof fetch) =>
	call(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, fetchImpl);

/** The body that subscribes the wallet to `target`, signed over that channel and target. */
const subscription = (ownerKey: string, kind: AlertKind, target: string) => {
	const wallet = walletOf(ownerKey);
	const ts = nowSec();
	return { wallet, kind, target, ts, sig: personalSignHex(ownerKey, subscribeMessage(wallet, kind, target, ts)) };
};

/**
 * Subscribes a webhook. Resolves to its signing secret, which the server shows
 * once: the receiving end checks each alert with it.
 */
export const subscribeWebhook = async (base: string, ownerKey: string, target: string, fetchImpl?: typeof fetch): Promise<{ id: string; secret: string }> =>
	post(endpoint(base, '/subscriptions'), subscription(ownerKey, 'webhook', target), fetchImpl);

/** An account's proof to its server, as a write carries it (the SDK's `transport.prove`). */
export interface AccountProof {
	challenge_id: string;
	signature: string;
}

/** Subscribes the account `userHash` to messages from the server's KeyWitnessBot: the wallet signs the subscription, the account proves itself. */
export const subscribeAccount = async (base: string, ownerKey: string, userHash: string, auth: AccountProof, fetchImpl?: typeof fetch): Promise<{ id: string }> =>
	post(endpoint(base, '/subscriptions'), { ...subscription(ownerKey, 'buckitup', userHash), auth }, fetchImpl);

const linkMessage = (wallet: string, ts: number) => ['Backitup notifications link', `wallet: ${wallet.toLowerCase()}`, 'channel: telegram', `ts: ${ts}`].join('\n');

export interface TelegramLink {
	url: string;
	/** Unix milliseconds. */
	expiresAt: number;
}

/** A one-time link to the server's bot: the chat that opens it and presses Start gets the wallet's alerts. */
export const telegramLink = async (base: string, ownerKey: string, fetchImpl?: typeof fetch): Promise<TelegramLink> => {
	const wallet = walletOf(ownerKey);
	const ts = nowSec();
	const body = await post(endpoint(base, '/telegram/link'), { wallet, ts, sig: personalSignHex(ownerKey, linkMessage(wallet, ts)) }, fetchImpl);
	const expiresAt = Date.parse(body?.expiresAt);
	if (typeof body?.url !== 'string' || !body.url.startsWith('https://t.me/') || Number.isNaN(expiresAt)) throw new AlertsError(0, 'The server gave no Telegram link.');
	return { url: body.url, expiresAt };
};

/**
 * Telegram is enrolled only from the bot's chat: the owner sends it their
 * wallet address, the bot answers with the subscribe message for that chat,
 * and the owner sends back `<address> <signature> <ts>`. This checks the
 * bot's text is a subscription of this wallet to Telegram, fresh, and returns
 * the line to send; anything else is refused rather than signed.
 */
export const telegramReply = (botText: string, ownerKey: string, now = nowSec()): string => {
	const wallet = walletOf(ownerKey);
	const lines = botText.trim().split(/\r?\n/).map((l) => l.trim());
	const field = (name: string) => lines.find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
	const ts = Number(field('ts'));
	const target = field('target');
	if (lines[0] !== 'Backitup notifications subscribe' || field('wallet') !== wallet || field('channel') !== 'telegram' || !target || !Number.isSafeInteger(ts)) {
		throw new AlertsError(0, 'This is not the message the bot sends for this wallet.');
	}
	if (now - ts > 300 || ts - now > 60) throw new AlertsError(0, 'The bot\'s message has expired; ask it again.');
	const message = subscribeMessage(wallet, 'telegram', target, ts);
	return `${wallet} ${personalSignHex(ownerKey, message)} ${ts}`;
};

const unsubscribeMessage = (wallet: string, id: string, ts: number) =>
	['Backitup notifications unsubscribe', `wallet: ${wallet.toLowerCase()}`, `id: ${id}`, `ts: ${ts}`].join('\n');

/** Deletes subscription `id` of the wallet. */
export const unsubscribe = async (base: string, ownerKey: string, id: string, fetchImpl?: typeof fetch): Promise<void> => {
	const wallet = walletOf(ownerKey);
	const ts = nowSec();
	const sig = personalSignHex(ownerKey, unsubscribeMessage(wallet, id, ts));
	const q = new URLSearchParams({ wallet, ts: String(ts), sig });
	await call(`${endpoint(base, `/subscriptions/${encodeURIComponent(id)}`)}?${q}`, { method: 'DELETE' }, fetchImpl);
};

/** The wallet's alert history, newest first as the server keeps it. */
export const alertHistory = async (base: string, ownerKey: string, limit = 50, fetchImpl?: typeof fetch): Promise<unknown[]> =>
	(await signedGet(endpoint(base, ''), ownerKey, { limit: String(limit) }, fetchImpl)) ?? [];

/** The wallet address the bot is sent first. */
export const alertWallet = walletOf;
