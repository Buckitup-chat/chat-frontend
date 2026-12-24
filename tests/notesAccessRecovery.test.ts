// @vitest-environment jsdom
// Parked note reads (collections.ts, readSession.ts waitForNotesReadAccess)
// recover by themselves once access changes, however it changed: the
// account's vouch, the owner's own, or the server leaving `trust`. They try
// again on each notesAccess.ts pass — paced by its backoff, at once on
// reconnect and on "Check again" — and a read that opens ends the wait.
// Refusals never drive a loop. The SDK view (contactAccessView) is real; the
// account's grant state and its request are faked.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ContactAccessSnapshot } from '@buckitup/pq-client/contactAccess';

const ACCOUNT = 'u_' + 'a'.repeat(128);
const NOTES = 'u_' + 'b'.repeat(128);
const OWNER = 'u_' + 'e'.repeat(128);

const hooks = vi.hoisted(() => ({
	refused: null as ((account: string) => void) | null,
	opened: null as ((account: string) => void) | null,
}));
const grant = vi.hoisted(() => ({ mayGrant: true, granted: false, snapshots: 0, requests: 0 }));

vi.mock('@/lib/data/readSession', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/data/readSession')>()),
	onNotesReadRefused: (listener: ((account: string) => void) | null) => { hooks.refused = listener; },
	onNotesReadOpened: (listener: ((account: string) => void) | null) => { hooks.opened = listener; },
}));
vi.mock('@/lib/data/ingest', () => ({ onDerivedApprovalHolds: () => {} }));
vi.mock('@/lib/data/contactVouches', () => ({
	contactAccess: {
		snapshot: async (): Promise<ContactAccessSnapshot> => {
			grant.snapshots++;
			const state = grant.granted ? 'granted' : 'absent';
			return {
				issuerHash: ACCOUNT, subjectHash: NOTES,
				identity: { deviceId: 'BK-001', adminHash: OWNER },
				scopes: { read: state, write: state },
				requests: { pending: null, last: null },
				mayGrant: grant.mayGrant,
			};
		},
	},
}));
vi.mock('@/libs/EncryptionManagerPQ', () => ({
	EncryptionManagerPQ: {
		getInstance: () => ({
			currentUserHash: ACCOUNT,
			notesUserHash: NOTES,
			setContactAccess: async () => { grant.requests++; return 'retry'; },
		}),
	},
}));

const access = () => import('@/lib/notes/notesAccess');
const readSession = () => import('@/lib/data/readSession');

/** A note read parked on its refused session; resolves 'woken' when it may try again. */
const parkRead = async () => {
	const { waitForNotesReadAccess } = await readSession();
	let woken = false;
	void waitForNotesReadAccess().then(() => { woken = true; });
	return () => woken;
};

beforeEach(async () => {
	vi.useFakeTimers();
	Object.assign(grant, { mayGrant: true, granted: false, snapshots: 0, requests: 0 });
	(await access()).startNotesAccess();
});
afterEach(async () => {
	(await access()).stopNotesAccess();
	vi.useRealTimers();
});

describe('a parked note read', () => {
	it('tries again while the account cannot vouch: access given another way lets it open, and the wait ends', async () => {
		const { notesAccessState } = await access();
		grant.mayGrant = false; // the account itself is not approved: it cannot vouch
		let woken = await parkRead();
		hooks.refused!(ACCOUNT);
		await vi.advanceTimersByTimeAsync(0);
		expect(notesAccessState(ACCOUNT)).toBe('account_waits');
		expect(grant.requests).toBe(0);
		// woken after the pass, though no grant came of it
		expect(woken()).toBe(true);

		// parked again, refused again: no new pass until the backoff
		woken = await parkRead();
		hooks.refused!(ACCOUNT);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(woken()).toBe(false);
		expect(grant.snapshots).toBe(1);
		await vi.advanceTimersByTimeAsync(15_000);
		expect(woken()).toBe(true);
		expect(grant.snapshots).toBe(2);

		// the owner let the account read some other way: the read opens, and nothing is asked any more
		hooks.opened!(ACCOUNT);
		expect(notesAccessState(ACCOUNT)).toBe('open');
		await vi.advanceTimersByTimeAsync(600_000);
		expect(grant.snapshots).toBe(2);
	});

	it('never loops on refusals: a storm of them waits for the backoff', async () => {
		grant.mayGrant = false;
		for (let i = 0; i < 50; i++) {
			await parkRead();
			hooks.refused!(ACCOUNT);
			await vi.advanceTimersByTimeAsync(10);
		}
		expect(grant.snapshots).toBe(1);
	});

	it('tries again at once on reconnect and on "Check again"', async () => {
		const { retryNotesAccess } = await access();
		grant.mayGrant = false;
		await parkRead();
		hooks.refused!(ACCOUNT);
		await vi.advanceTimersByTimeAsync(0);

		let woken = await parkRead();
		window.dispatchEvent(new Event('online'));
		await vi.advanceTimersByTimeAsync(0);
		expect(woken()).toBe(true);
		expect(grant.snapshots).toBe(2);

		woken = await parkRead();
		retryNotesAccess();
		await vi.advanceTimersByTimeAsync(0);
		expect(woken()).toBe(true);
		expect(grant.snapshots).toBe(3);
	});

	it('refused again once the grant is confirmed is too deep, and stays so', async () => {
		const { notesAccessState } = await access();
		grant.granted = true;
		const woken = await parkRead();
		hooks.refused!(ACCOUNT);
		await vi.advanceTimersByTimeAsync(0);
		expect(woken()).toBe(true);
		expect(notesAccessState(ACCOUNT)).not.toBe('open');
		await parkRead();
		hooks.refused!(ACCOUNT);
		expect(notesAccessState(ACCOUNT)).toBe('too_deep');
		await vi.advanceTimersByTimeAsync(15_000);
		expect(notesAccessState(ACCOUNT)).toBe('too_deep');
	});

	it('wakes, to stop, when the session ends', async () => {
		const { stopNotesAccess } = await access();
		grant.mayGrant = false;
		await parkRead();
		hooks.refused!(ACCOUNT);
		await vi.advanceTimersByTimeAsync(0);
		const woken = await parkRead();
		stopNotesAccess();
		await vi.advanceTimersByTimeAsync(0);
		expect(woken()).toBe(true);
	});
});

describe('a note read waiting for the notes card', () => {
	beforeEach(async () => {
		const { holdSessionIdentities } = await import('@/lib/data/sessionIdentities');
		holdSessionIdentities(ACCOUNT, () => ({ userHash: NOTES, signingKey: async () => new Uint8Array(32) }));
	});
	afterEach(async () => {
		(await import('@/lib/data/sessionIdentities')).releaseSessionIdentities();
	});

	/** Parked as collections.ts parks a read whose session open met `unknown_user`. */
	const parkForCard = async () => {
		const { waitForNotesReadAccess } = await readSession();
		let woken = false;
		void waitForNotesReadAccess('card').then(() => { woken = true; });
		return () => woken;
	};

	it('tries again on the backoff, so a card another device published is found; it asks no vouch and shows nothing', async () => {
		const { notesAccessState } = await access();
		let woken = await parkForCard();
		// the card may not be there yet: never retried at once
		await vi.advanceTimersByTimeAsync(1_000);
		expect(woken()).toBe(false);
		await vi.advanceTimersByTimeAsync(14_000);
		expect(woken()).toBe(true);

		// still no card: parked again, the next try backs off
		woken = await parkForCard();
		await vi.advanceTimersByTimeAsync(15_000);
		expect(woken()).toBe(false);
		await vi.advanceTimersByTimeAsync(15_000);
		expect(woken()).toBe(true);
		expect([grant.snapshots, grant.requests]).toEqual([0, 0]);
		expect(notesAccessState(ACCOUNT)).toBe('open');

		// the other device's card is on the server now: the read opens, and the retries end
		hooks.opened!(ACCOUNT);
		const { waitForNotesReadAccess } = await readSession();
		let wokenLater = false;
		void waitForNotesReadAccess().then(() => { wokenLater = true; });
		await vi.advanceTimersByTimeAsync(600_000);
		expect(wokenLater).toBe(false);
		expect(notesAccessState(ACCOUNT)).toBe('open');
	});
});
