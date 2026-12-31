// What the alert servers' screen says for a server's answers (chat repo:
// ChatWeb.Recovery.NotificationsController).
import { AlertsError } from '@/lib/recovery/alerts';
import type { ServerTrouble } from '@/lib/recovery/alertServers';

export const KIND_TEXT: Record<string, string> = {
	telegram: 'Telegram',
	webhook: 'Webhook',
	buckitup: 'BuckitUp message',
};

export const TROUBLE_TEXT: Record<ServerTrouble, string> = {
	no_answer: 'This server does not answer now, so what it sends is not known.',
	not_a_server: 'This server does not send recovery alerts.',
	refused: "This server refused to list your alerts. Check that this device's clock is right.",
};

export const ADD_SERVER_TEXT: Record<ServerTrouble | 'invalid' | 'known', string> = {
	invalid: 'Type a server address such as https://chat.example. A bare IP or a .local name does not work.',
	known: 'This server is on the list already.',
	no_answer: 'This server does not answer. Check the address and try again.',
	not_a_server: 'There is no server that sends recovery alerts at this address.',
	refused: TROUBLE_TEXT.refused,
};

/** Refusals told apart by the server's words: it gives most of them no code. */
const REFUSALS: [RegExp, string][] = [
	[/at most \d+ subscriptions/, 'This server already sends you as many alerts as it allows. Remove one first.'],
	[/unused links/, 'You have too many Telegram links nobody opened yet. Open one of them, or try again in ten minutes.'],
	[/already used/, 'Too fast. Try again in a moment.'],
	[/already subscribed/, 'This server already alerts you there.'],
	[/not enabled/, 'Alerts are switched off on this server.'],
	[/Telegram is not configured/, 'This server has no Telegram bot. Pick another way, or another server.'],
	[/^stale proof|in the future/, "This device's clock and the server's do not agree. Set the clock right and try again."],
	[/url must|public|private/i, 'The address must start with https:// and lead to a public host.'],
	[/unknown_user/, 'The server does not have your account yet. Try again once your profile is synced.'],
];

/** Why adding or removing an alert failed. */
export const failureText = (error: unknown): string => {
	if (!(error instanceof AlertsError)) return 'The server did not answer. Try again.';
	if (error.reason === 'witness_not_vouched') return "This server's alert bot may not write messages: its owner has not vouched for it. Pick another way, or ask the owner.";
	return REFUSALS.find(([words]) => words.test(error.message))?.[1] ?? `The server refused: ${error.message}`;
};
