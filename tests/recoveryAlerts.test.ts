// Alert subscriptions on the notification server, signed by the owner's
// wallet (backitup-recovery-backend INTEGRATION § 9.5).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { SigningKey, computeAddress, verifyMessage } from 'ethers';
import { AlertsError, subscribeMessage, subscribeAccount, subscribeWebhook, telegramLink, telegramReply, listSubscriptions, readAlerts, unsubscribe, alertHistory } from '@/lib/recovery/alerts';

const KEY = '0x' + '0c'.repeat(32);
const WALLET = computeAddress(new SigningKey(KEY).publicKey).toLowerCase();

describe('Telegram', () => {
	const NOW = 1_791_200_000;
	const botText = (over: Record<string, string> = {}) =>
		['Backitup notifications subscribe', `wallet: ${over.wallet ?? WALLET}`, `channel: ${over.channel ?? 'telegram'}`, `target: ${over.target ?? '123456789'}`, `ts: ${over.ts ?? NOW}`].join('\n');

	it('answers the bot with the address, a signature over its message, and its time', () => {
		const [wallet, sig, ts] = telegramReply(botText(), KEY, NOW + 10).split(' ');
		expect(wallet).toBe(WALLET);
		expect(ts).toBe(String(NOW));
		expect(verifyMessage(subscribeMessage(WALLET, 'telegram', '123456789', NOW), sig).toLowerCase()).toBe(WALLET);
	});

	it('signs nothing but this wallet’s fresh Telegram subscription', () => {
		for (const text of [botText({ wallet: '0x' + '1'.repeat(40) }), botText({ channel: 'webhook' }), 'Transfer 1 ETH to 0xabc', botText().replace('target: 123456789\n', '')]) {
			expect(() => telegramReply(text, KEY, NOW)).toThrow(AlertsError);
		}
		expect(() => telegramReply(botText(), KEY, NOW + 301)).toThrow(/expired/);
	});
});

describe('webhooks', () => {
	it('subscribe with a signed body and return the secret once', async () => {
		let sent: any;
		const fetchImpl = (async (url: string, init: any) => {
			sent = { url, body: JSON.parse(init.body) };
			return new Response(JSON.stringify({ id: 's1', kind: 'webhook', secret: 'sh' }), { status: 200 });
		}) as unknown as typeof fetch;
		expect(await subscribeWebhook('https://relay.example/', KEY, 'https://hook.example/x', fetchImpl)).toMatchObject({ id: 's1', secret: 'sh' });
		expect(sent.url).toBe('https://relay.example/api/notifications/subscriptions');
		const { wallet, kind, target, ts, sig } = sent.body;
		expect({ wallet, kind, target }).toEqual({ wallet: WALLET, kind: 'webhook', target: 'https://hook.example/x' });
		expect(verifyMessage(subscribeMessage(WALLET, 'webhook', target, ts), sig).toLowerCase()).toBe(WALLET);
	});

	it('report the server’s refusal', async () => {
		const fetchImpl = (async () => new Response(JSON.stringify({ error: 'private address' }), { status: 400 })) as unknown as typeof fetch;
		await expect(subscribeWebhook('https://relay.example', KEY, 'https://10.0.0.1/x', fetchImpl)).rejects.toMatchObject({ status: 400, message: 'private address' });
		await expect(listSubscriptions('https://relay.example', KEY, fetchImpl)).rejects.toBeInstanceOf(AlertsError);
	});
});

describe('the wallet’s own records', () => {
	const recording = (answer: unknown) => {
		const seen: { url: URL; method: string }[] = [];
		const fetchImpl = (async (url: string, init: any) => {
			seen.push({ url: new URL(url), method: init?.method ?? 'GET' });
			return new Response(answer === undefined ? '' : JSON.stringify(answer), { status: 200 });
		}) as unknown as typeof fetch;
		return { seen, fetchImpl };
	};
	const readSigned = (u: URL) => verifyMessage(['Backitup notifications read', `wallet: ${WALLET}`, `ts: ${u.searchParams.get('ts')}`].join('\n'), u.searchParams.get('sig')!).toLowerCase();

	it('lists subscriptions and the alert history with a signed read', async () => {
		const subs = recording([{ id: 's1', kind: 'telegram', createdAt: 'x' }]);
		expect(await listSubscriptions('https://relay.example/', KEY, subs.fetchImpl)).toEqual([{ id: 's1', kind: 'telegram', createdAt: 'x' }]);
		expect(subs.seen[0].url.pathname).toBe('/api/notifications/subscriptions');
		expect(subs.seen[0].url.searchParams.get('wallet')).toBe(WALLET);
		expect(readSigned(subs.seen[0].url)).toBe(WALLET);

		const hist = recording([{ kind: 'initiated' }]);
		expect(await alertHistory('https://relay.example', KEY, 20, hist.fetchImpl)).toEqual([{ kind: 'initiated' }]);
		expect(hist.seen[0].url.pathname).toBe('/api/notifications');
		expect(hist.seen[0].url.searchParams.get('limit')).toBe('20');
		expect(readSigned(hist.seen[0].url)).toBe(WALLET);
		expect(await alertHistory('https://relay.example', KEY, 20, recording(null).fetchImpl)).toEqual([]);
	});

	it('deletes a subscription with a signed unsubscribe naming it', async () => {
		const del = recording(undefined);
		await unsubscribe('https://relay.example', KEY, 's/1', del.fetchImpl);
		const { url, method } = del.seen[0];
		expect(method).toBe('DELETE');
		expect(url.pathname).toBe('/api/notifications/subscriptions/s%2F1');
		const message = ['Backitup notifications unsubscribe', `wallet: ${WALLET}`, 'id: s/1', `ts: ${url.searchParams.get('ts')}`].join('\n');
		expect(verifyMessage(message, url.searchParams.get('sig')!).toLowerCase()).toBe(WALLET);
	});
});

// The bytes a chat server checks (chat repo: Chat.Recovery.OwnerProof), written
// out with the signatures its own code recovers this wallet from. A change here
// is a change of the protocol.
describe('the signed texts, byte for byte', () => {
	const TS = 1_791_200_000;
	const SERVER = 'https://chat.example/recovery';
	const ACCOUNT = `u_${'ab'.repeat(64)}`;
	const ID = '0c4d6f0e-1111-4222-8333-444455556666';
	const LINK = { url: 'https://t.me/a_bot?start=code', expiresAt: '2026-10-05T12:10:00Z' };
	afterEach(() => void vi.useRealTimers());

	const cases: [string, (f: typeof fetch) => Promise<unknown>, unknown, string, string][] = [
		['reading alerts', (f) => readAlerts(SERVER, KEY, f), [], 'GET /recovery/api/alerts',
			'0x62df408edb5ec8fbb82965c6f570cea44af2ea071dae6d614f3eb5a298e0fc8038107288db9a4a034e800602e346b9e2fa48ecf0272dbe62d6e4938f519c00cc1c'],
		['listing', (f) => listSubscriptions(SERVER, KEY, f), [], 'GET /recovery/api/notifications/subscriptions',
			'0x62df408edb5ec8fbb82965c6f570cea44af2ea071dae6d614f3eb5a298e0fc8038107288db9a4a034e800602e346b9e2fa48ecf0272dbe62d6e4938f519c00cc1c'],
		['a webhook', (f) => subscribeWebhook(SERVER, KEY, 'https://hook.example/x', f), {}, 'POST /recovery/api/notifications/subscriptions',
			'0x24b2ae5c029c46d3cb1e01d203f8f87e86a824a390cfd4700bf345fbe4d62d1640be1d7264d8172d94258b4342950309f4d8e165daee4589884b903c8f4f0bc81c'],
		['an account', (f) => subscribeAccount(SERVER, KEY, ACCOUNT, { challenge_id: 'c', signature: 's' }, f), {}, 'POST /recovery/api/notifications/subscriptions',
			'0x41ef854756a7058ce18569782032c5514d73deeff645edc0060147c5460c4b451c5f130a9d17995fe87fd4f2c72724fb13fdb0b76fd25d83878f09b333019e881c'],
		['removing', (f) => unsubscribe(SERVER, KEY, ID, f), {}, `DELETE /recovery/api/notifications/subscriptions/${ID}`,
			'0xecb762b1c295dc14cd4443e18c1700ef4aaf270b8574da0e072c61eda029100122c14e3b22b93bbd34b5d45dc84f4244b0a8881239dc8773bc6074c88d9bef201b'],
		['a Telegram link', (f) => telegramLink(SERVER, KEY, f), LINK, 'POST /recovery/api/notifications/telegram/link',
			'0x8321c1424390246bace46ab832a05e8606f5d84a5be40218e0ddb3f184ff9b886557f9519040b9edc877c1a7da4c158aa6e321adeeffbe22f5973f610488dacc1b'],
	];

	it.each(cases)('%s', async (_name, ask, answer, request, signature) => {
		vi.useFakeTimers({ toFake: ['Date'], now: TS * 1000 });
		let seen: any;
		await ask((async (url: string, init: any = {}) => {
			const u = new URL(url);
			const fields = init.body ? JSON.parse(init.body) : Object.fromEntries(u.searchParams);
			seen = { request: `${init.method ?? 'GET'} ${u.pathname}`, wallet: fields.wallet, ts: Number(fields.ts), sig: fields.sig };
			return Response.json(answer);
		}) as unknown as typeof fetch);
		expect(seen).toEqual({ request, wallet: '0x63467b02a7382408a845a5eb85b5238b8a4dd0ed', ts: TS, sig: signature });
	});
});

describe('a chat server’s answers', () => {
	const answering = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as unknown as typeof fetch;

	it('say why in words, not as the status', async () => {
		const refusal = { statusCode: 403, error: 'Forbidden', message: 'the owner has not vouched', reason: 'witness_not_vouched' };
		await expect(subscribeAccount('https://chat.example/recovery', KEY, 'u_1', { challenge_id: 'c', signature: 's' }, answering(refusal, 403)))
			.rejects.toMatchObject({ status: 403, message: 'the owner has not vouched', reason: 'witness_not_vouched' });
	});

	it('are no empty list when they are no list', async () => {
		const page = (async () => new Response('<html></html>')) as unknown as typeof fetch;
		await expect(listSubscriptions('https://chat.example/recovery', KEY, page)).rejects.toMatchObject({ status: 404 });
	});

	it('lead to Telegram and nowhere else', async () => {
		await expect(telegramLink('https://chat.example/recovery', KEY, answering({ url: 'https://evil.example/x', expiresAt: '2026-10-05T12:10:00Z' }, 201))).rejects.toThrow(/no Telegram link/);
	});
});
