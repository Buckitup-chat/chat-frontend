// The servers an owner's alert subscriptions live on (chat repo:
// pq_recovery_services § External channels). A subscription stays on the
// server where it was made and only that server sends it, so the app asks each
// server it knows: the one it syncs with, those behind the nodes the owner
// saved, and those the owner added.
import { isPrivateHost } from './nodeClient';
import { AlertsError } from './alerts';

export interface AlertServer {
	/** What the alert calls go under: `<origin>/recovery`. */
	base: string;
	host: string;
	/** The server this app syncs with. */
	home: boolean;
	/** Added by the owner for its alerts, and can be taken off the list. */
	added: boolean;
}

const baseOf = (origin: string) => `${origin}/recovery`;
const originOf = (url: string, page?: string): string | null => {
	try {
		return new URL(url, page).origin;
	} catch {
		return null;
	}
};

/** Every server once, this app's own first. */
export const knownServers = ({ apiBase, page, nodeUrls, added }: { apiBase: string; page: string; nodeUrls: readonly string[]; added: readonly string[] }): AlertServer[] => {
	const home = originOf(apiBase, page);
	const nodes = nodeUrls.map((url) => originOf(url));
	const origins = [...new Set([home, ...nodes, ...added])].filter((o): o is string => !!o);
	return origins.map((origin) => ({
		base: baseOf(origin),
		host: new URL(origin).host,
		home: origin === home,
		added: added.includes(origin) && origin !== home && !nodes.includes(origin),
	}));
};

/** The origin of the server the owner typed, or null for what cannot be one: alerts go to servers with a public https name. */
export const serverOriginOf = (typed: string): string | null => {
	const text = typed.trim();
	const origin = originOf(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
	return origin?.startsWith('https://') && !isPrivateHost(new URL(origin).hostname) ? origin : null;
};
export const alertBaseOf = baseOf;

/** Why a server's subscriptions are not known. */
export type ServerTrouble = 'no_answer' | 'not_a_server' | 'refused';

export const troubleOf = (error: unknown): ServerTrouble => {
	if (!(error instanceof AlertsError)) return 'no_answer';
	if (error.status === 404) return 'not_a_server';
	return error.status >= 500 ? 'no_answer' : 'refused';
};

/**
 * Whether a failed reading of a server's live rounds may pass by itself: it did
 * not answer, or cannot now. A server without notifications, or without
 * recovery contracts, has given its answer.
 */
export const mayPass = (error: unknown): boolean =>
	!(error instanceof AlertsError) || (error.status >= 500 && !/no recovery contracts/i.test(error.message));

/** Whether `error` says the server cannot tell yet which rounds are live. */
export const isCatchingUp = (error: unknown): boolean =>
	error instanceof AlertsError && error.status === 503 && /catching up|not indexed yet/i.test(error.message);
