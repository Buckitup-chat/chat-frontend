// What the custodian screen says for the reasons a server, its node and a
// gateway give (chat repo: Custodian.Answer, Chat.Recovery.Node.Witness).
import type { AddProblem } from '@/composables/useCustodianNode';
import { MAX_URLS, type GatewayState } from '@/lib/recovery/custodian';

const PROBLEMS: Record<string, string> = {
	not_owner: 'Only the owner of this server can run its custodian node. This account does not own it.',
	no_owner: 'This server has no owner yet.',
	unsupported: 'This server has no custodian node.',
	disabled: 'This server is not set up to run a custodian node.',
	store_unusable: "The node's storage cannot be used by this version of the server.",
	store_unavailable: "The server's database does not answer. Try again in a moment.",
	unreachable: "The node's own process on the server does not answer.",
	no_answer: 'The server does not answer.',
	unexpected_answer: 'The server gave an answer this app does not understand.',
};

/** Why there is no node to show. */
export const problemText = (reason: string): string => PROBLEMS[reason] ?? `The node cannot be shown (${reason}).`;

const DOWN: Record<string, string> = {
	not_endorsed: 'Not endorsed yet. Pick its addresses below and endorse it.',
	witness_not_vouched: "You do not vouch for this server's KeyWitnessBot, so the node takes and releases no shares.",
	offline: 'The server is offline. The node starts once it is online.',
	starting: 'Starting…',
};

/** Why the node does not run. */
export const downText = (reason: string): string => DOWN[reason] ?? PROBLEMS[reason] ?? `Stopped (${reason}).`;

const FAILURES: Record<string, string> = {
	witness_not_vouched: 'The server does not see your vouch for the KeyWitnessBot yet. Try again in a moment.',
	bad_signature: 'The server refused the signature: its node is not the one shown here. Check again before you endorse.',
	issued_in_future: "This device's clock is more than a day ahead. Set it right and try again.",
	not_newer: 'The node got a newer endorsement meanwhile. Check the addresses and try again.',
	invalid_url: 'The server refused one of the addresses.',
	foreign_gateway: 'One of the addresses leads to another node.',
	vouch_unverified: 'One of your records about the KeyWitnessBot could not be verified, so it was not changed.',
	vouch_wider_revocation: 'You once revoked wider access for the KeyWitnessBot, and that still stands. Restore it on the contact page first.',
	vouch_waiting: 'Your vouch is saved on this device and waits for the server. Try again once it is sent.',
	vouch_rejected: 'The server refused the vouch for the KeyWitnessBot.',
	vouch_unsent: 'The vouch could not be stored on this device, so nothing was sent. Try again.',
	revoke_waiting: 'Your revocation is saved on this device and goes out once the server answers. Until then the node may keep running.',
	revoke_rejected: 'The server refused to withdraw your vouch for the KeyWitnessBot, so it may still stand.',
	revoke_unsent: 'The revocation could not be stored on this device, so nothing was sent. Try again.',
	vouch_session: 'Another account is open now. Nothing more was sent.',
	failed: 'It did not work. Try again.',
};

/** Why what the owner just did failed. */
export const failureText = (reason: string): string => FAILURES[reason] ?? PROBLEMS[reason] ?? `The server refused (${reason}).`;

export const URL_PROBLEMS: Record<AddProblem, string> = {
	invalid_url: "Type a gateway's address, such as https://gateway.example, or the node's own, which ends in /recovery/node. A bare IP or a .local name does not work.",
	foreign_gateway: 'This address leads to another node.',
	too_many: `A node has at most ${MAX_URLS} addresses. Take one off the list first.`,
};

/** A gateway's state, with the badge's tone. */
export const GATEWAY_STATES: Record<GatewayState, { label: string; tone: string }> = {
	connected: { label: 'Connected', tone: '_success' },
	no_tunnel: { label: 'Not connected', tone: '_warning' },
	no_answer: { label: 'Gateway does not answer', tone: '_danger' },
	not_a_gateway: { label: 'No gateway there', tone: '_danger' },
};
