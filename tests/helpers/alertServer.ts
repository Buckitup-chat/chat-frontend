// A chat server's recovery notifications, as an owner's client meets them
// (chat repo: ChatWeb.Recovery.NotificationsController, OwnerProof): each
// request is checked against the text the server itself expects.
import { verifyMessage } from 'ethers';

export interface Stored { id: string; kind: string; target: string; createdAt: string }

const refuse = (statusCode: number, message: string, reason?: string) => Response.json({ statusCode, error: 'Refused', message, ...(reason ? { reason } : {}) }, { status: statusCode });

export const alertServer = (host: string) => ({
	host,
	down: false,
	/** Whether it has the notification routes at all. */
	installed: true,
	subs: [] as Stored[],
	links: 0,
	linkTtlMs: 600_000,
	/** Rows of `GET /api/alerts`, null while the index catches up, or a refusal. */
	alerts: [] as Record<string, unknown>[] | [number, string] | null,
	refusal: null as [number, string, string?] | null,
	requests: [] as string[],
	/** The `auth` of the last `buckitup` subscription. */
	auth: null as unknown,

	add(kind: string, target: string): Stored {
		const sub = { id: `00000000-0000-4000-8000-${String(this.requests.length + this.subs.length).padStart(12, '0')}`, kind, target, createdAt: '2026-10-01T00:00:00Z' };
		this.subs.push(sub);
		return sub;
	},
	route(url: string, init?: RequestInit): Response | undefined {
		const u = new URL(url, 'http://localhost');
		if (u.host !== this.host || !u.pathname.startsWith('/recovery/api/')) return undefined;
		if (this.down) throw new TypeError('Failed to fetch');
		if (!this.installed) return new Response('Not found', { status: 404 });
		const method = init?.method ?? 'GET';
		const path = u.pathname.replace('/recovery/api', '');
		this.requests.push(`${method} ${path}`);
		const body = init?.body ? JSON.parse(init.body as string) : Object.fromEntries(u.searchParams);
		const signed = (first: string, ...lines: string[]) =>
			verifyMessage([first, `wallet: ${body.wallet}`, ...lines, `ts: ${body.ts}`].join('\n'), body.sig).toLowerCase() === body.wallet;
		const denied = refuse(401, 'bad signature');

		if (method === 'GET' && path === '/alerts') {
			if (!signed('Backitup notifications read')) return denied;
			if (!this.alerts) return refuse(503, 'The index is catching up');
			return typeof this.alerts[0] === 'number' ? refuse(...(this.alerts as [number, string])) : Response.json(this.alerts);
		}
		if (method === 'GET' && path === '/notifications/subscriptions') {
			if (!signed('Backitup notifications read')) return denied;
			return Response.json(this.subs.map(({ id, kind, createdAt }) => ({ id, kind, createdAt })));
		}
		if (this.refusal) return refuse(...this.refusal);
		if (method === 'POST' && path === '/notifications/subscriptions') {
			if (!signed('Backitup notifications subscribe', `channel: ${body.kind}`, `target: ${body.target}`)) return denied;
			if (body.kind === 'buckitup') this.auth = body.auth;
			const { id, kind } = this.add(body.kind, body.target);
			return Response.json({ id, kind, secret: kind === 'webhook' ? `whsec_once_${new URL(body.target).pathname.slice(1)}` : null }, { status: 201 });
		}
		if (method === 'POST' && path === '/notifications/telegram/link') {
			if (!signed('Backitup notifications link', 'channel: telegram')) return denied;
			this.links++;
			return Response.json({ url: `https://t.me/witness_bot?start=code${this.links}`, expiresAt: new Date(Date.now() + this.linkTtlMs).toISOString() }, { status: 201 });
		}
		const id = path.split('/').pop()!;
		if (method === 'DELETE') {
			if (!signed('Backitup notifications unsubscribe', `id: ${id}`)) return denied;
			this.subs = this.subs.filter((s) => s.id !== id);
			return Response.json({ deleted: true });
		}
		return new Response('Not found', { status: 404 });
	},
});
