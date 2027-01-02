// Alerts of live rounds from several servers beside this app's own reading of
// the chain: one warning per round, none for a round that is over.
import { describe, expect, it } from 'vitest';
import { coveredByChain, mergeAlerts, namedRound, newerThanChain, readAlert, readAnswer, roundsOf, seenByOwner, withinLimit, type ServerAlert, type ServerRound } from '@/lib/recovery/liveAlerts';
import { alertBaseOf, isCatchingUp, knownServers, mayPass, serverOriginOf, troubleOf } from '@/lib/recovery/alertServers';
import { AlertsError } from '@/lib/recovery/alerts';
import type { RoundAlert } from '@/lib/recovery/rounds';

const deployment = { chainId: 10, secretRecovery: '0x45907bD5636CCECE1819fCd6433DEC71C78F3BB3' };
const CONTRACT = deployment.secretRecovery.toLowerCase();
const ID = `0x${'ab'.repeat(32)}`;
const NOW = 1_800_000_000;
const row = (over: Record<string, unknown> = {}) => ({
	eventId: 'whatever the server says', chainId: 10, contract: CONTRACT, secretId: ID, round: 2, type: 'RECOVERY_STARTED', executeAfter: null, expiresAt: null, ...over,
});
const QUORUM = { type: 'QUORUM_REACHED', executeAfter: NOW + 100, expiresAt: NOW + 1000 };
const alert = (over: Record<string, unknown> = {}) => readAlert(row(over), deployment) as ServerAlert;
const round = (over: Record<string, unknown> = {}) => roundsOf([alert(over)], NOW)[0] as ServerRound;
const chainRound = (over: Partial<RoundAlert> = {}): RoundAlert => ({ secretId: ID, round: 2, phase: 'voting', executeAfter: 0, expiresAt: 0, recipient: null, ...over });

describe('a server’s row', () => {
	it('is named by what it is about, in the servers’ own form', () => {
		expect(alert({ contract: deployment.secretRecovery, secretId: ID.toUpperCase().replace('0X', '0x') }).eventId).toBe(`10:${CONTRACT}:${ID}:2:RECOVERY_STARTED`);
	});

	it.each([
		['another chain', { chainId: 1 }], ['another contract', { contract: `0x${'1'.repeat(40)}` }], ['no secret', { secretId: '0x12' }],
		['a round in words', { round: '2' }], ['an unknown event', { type: 'CANCELLED' }], ['a quorum without times', { type: 'QUORUM_REACHED' }],
	])('counts for nothing with %s', (_name, over) => {
		expect(readAlert(row(over), deployment)).toBeNull();
	});
	it('counts for nothing when it is no row', () => expect(readAlert(null, deployment)).toBeNull());
});

describe('rounds', () => {
	it('come once from any number of servers, by their latest event', () => {
		const answer = [alert(), alert(QUORUM)];
		const merged = mergeAlerts([answer, answer, [alert()]]);
		expect(merged).toHaveLength(2);
		expect(roundsOf(merged, NOW)).toEqual([expect.objectContaining({ round: 2, phase: 'timelock', eventId: `10:${CONTRACT}:${ID}:2:QUORUM_REACHED` })]);
	});

	it('are the secret’s newest, and gone once the window ends', () => {
		expect(roundsOf([alert(QUORUM), alert({ round: 3 })], NOW).map((r) => [r.round, r.phase])).toEqual([[3, 'voting']]);
		expect(roundsOf([alert(QUORUM)], NOW + 100)[0].phase).toBe('window');
		expect(roundsOf([alert(QUORUM)], NOW + 1000)).toEqual([]);
	});
});

describe('one faulty server', () => {
	it('does not hide a live round with a newer one that is over', () => {
		const over = alert({ ...QUORUM, round: 3, expiresAt: NOW - 1 });
		expect(roundsOf([over, alert()], NOW).map((r) => [r.round, r.phase])).toEqual([[2, 'voting']]);
	});

	it('does not end an event another one still has live, in either order', () => {
		const [dead, alive] = [alert({ ...QUORUM, expiresAt: NOW - 1 }), alert(QUORUM)];
		expect(mergeAlerts([[alive], [dead]])).toEqual([alive]);
		expect(mergeAlerts([[dead], [alive]])).toEqual([alive]);
		const ended = alert({ expiresAt: NOW - 1 });
		expect(mergeAlerts([[alert()], [ended]])).toEqual([alert()]);
		expect(mergeAlerts([[ended], [alert()]])).toEqual([alert()]);
	});

	it('has only its first secrets looked at, the watched one always', () => {
		const ids = ['1', '2', '3', '4'].map((n) => `0x${n.repeat(64)}`);
		const rows = ids.map((secretId) => alert({ secretId }));
		expect(withinLimit(rows, 2, null).map((a) => a.secretId)).toEqual(ids.slice(0, 2));
		expect(withinLimit(rows, 2, ids[3]).map((a) => a.secretId)).toEqual([ids[0], ids[1], ids[3]]);
	});
});

it('a round one server says reached quorum is not voting once its window ends', () => {
	expect(roundsOf(readAnswer([row(), row(QUORUM), null], deployment), NOW + 1000)).toEqual([]);
});

describe('beside the chain', () => {
	it('the chain’s round has the id the servers give it', () => {
		expect(namedRound(chainRound({ secretId: ID.toUpperCase().replace('0X', '0x') }), deployment).eventId).toBe(round().eventId);
		expect(namedRound(chainRound({ phase: 'window' }), deployment).eventId).toBe(round(QUORUM).eventId);
	});

	it('a round it did not show, and a quorum since then, are newer than it', () => {
		expect(newerThanChain(round(), null)).toBe(true);
		expect(newerThanChain(round({ round: 3 }), chainRound())).toBe(true);
		expect(newerThanChain(round(QUORUM), chainRound())).toBe(true);
		expect(newerThanChain(round(), chainRound())).toBe(false);
		expect(newerThanChain(round({ round: 1 }), chainRound())).toBe(false);
	});

	it('a server adds nothing about a secret the chain answered about', () => {
		expect(coveredByChain(round(), { answered: ID, alert: null })).toBe(true);
		expect(coveredByChain(round(), { answered: `0x${'cd'.repeat(32)}`, alert: null })).toBe(false);
	});

	it('while the chain is silent, a round it did not show is news, and so is a quorum since then', () => {
		expect(coveredByChain(round(), { answered: null, alert: null })).toBe(false);
		expect(coveredByChain(round(), { answered: null, alert: chainRound() })).toBe(true);
		expect(coveredByChain(round(QUORUM), { answered: null, alert: chainRound() })).toBe(false);
		expect(coveredByChain(round(QUORUM), { answered: null, alert: chainRound({ phase: 'timelock' }) })).toBe(true);
		expect(coveredByChain(round({ round: 3 }), { answered: null, alert: chainRound({ phase: 'window' }) })).toBe(false);
	});

	it('a round the owner knew while voting is shown again once it elects a device', () => {
		const ack = { [ID]: { round: 2, recipient: null } };
		expect(seenByOwner(round(), [], ack)).toBe(true);
		expect(seenByOwner(round(QUORUM), [], ack)).toBe(false);
		expect(seenByOwner(round(QUORUM), [], { [ID]: { round: 2, recipient: '0x1' } })).toBe(true);
		expect(seenByOwner(round(), [round().eventId], {})).toBe(true);
		expect(seenByOwner(round(QUORUM), [round().eventId], {})).toBe(false);
	});
});

describe('the servers', () => {
	it('are each listed once: the one synced with, those of the nodes, and the added', () => {
		const list = knownServers({
			apiBase: '/api', page: 'https://home.example/app/', added: ['https://more.example', 'https://node.example'],
			nodeUrls: ['https://home.example/recovery/node', 'https://node.example/recovery/node', `https://gw.example/recovery/via/n_${'0'.repeat(32)}`, 'nonsense'],
		});
		expect(list.map((s) => [s.host, s.home, s.added])).toEqual([['home.example', true, false], ['node.example', false, false], ['gw.example', false, false], ['more.example', false, true]]);
		expect(list[0].base).toBe(alertBaseOf('https://home.example'));
	});

	it('are typed as a public https name', () => {
		expect(serverOriginOf(' chat.example/some/path ')).toBe('https://chat.example');
		for (const typed of ['http://chat.example', '192.168.0.5', 'https://pi.local', 'localhost:4000', '', 'ftp://chat.example']) expect(serverOriginOf(typed), typed).toBeNull();
	});

	it('that do not answer are told from those that send nothing', () => {
		expect(troubleOf(new TypeError('Failed to fetch'))).toBe('no_answer');
		expect(troubleOf(new AlertsError(502, ''))).toBe('no_answer');
		expect(troubleOf(new AlertsError(404, ''))).toBe('not_a_server');
		expect(troubleOf(new AlertsError(401, 'stale proof'))).toBe('refused');
		expect(isCatchingUp(new AlertsError(503, 'The index is catching up'))).toBe(true);
		expect(isCatchingUp(new AlertsError(503, 'No recovery contracts configured'))).toBe(false);
	});

	it('are asked again only after a failure that can pass', () => {
		for (const e of [new TypeError('Failed to fetch'), new AlertsError(502, ''), new AlertsError(503, 'Not indexed yet'), new AlertsError(503, 'The index is catching up')]) expect(mayPass(e), e.message).toBe(true);
		for (const e of [new AlertsError(404, ''), new AlertsError(503, 'No recovery contracts configured')]) expect(mayPass(e), e.message).toBe(false);
	});
});
