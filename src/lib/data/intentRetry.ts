// Pacing of intent recovery for one signed-in account.
//
// An intent the recovery pass cannot finish now (a dialog key unreadable while
// offline, a storage base not yet proven) stays stored and "waits for
// recovery". Login, the browser's 'online' event and the tab becoming visible
// start a pass, but none of them proves the server is reachable: 'online' can
// fire while DNS or the server still fail, and a tab that stays in front never
// becomes visible again. So, as the outbox does for its writes (ADR §5), a
// pass that leaves intents waiting schedules the next one itself, with growing
// pauses; and after an intent was left waiting outside a pass (the send path
// failed), the first answer from the server starts one at once.

import { RETRY_BASE_MS, RETRY_NETWORK_MAX_MS } from './retryPacing';

export interface RecoveryPassResult {
	/** Intents the pass left stored for a later attempt. */
	waiting: number;
}

export interface RecoveryScheduler {
	/** Run a pass now, or right after the one in flight. */
	trigger(): void;
	/**
	 * An intent was just left for recovery: retry it after a pause. Left
	 * outside a pass, the next server answer also retries it at once.
	 */
	intentWaiting(opts?: { duringPass?: boolean }): void;
	/** The server answered a request: if an intent was left waiting since, run a pass now. */
	serverAnswered(): void;
	/** The account signed out: no more passes. */
	stop(): void;
}

type WaitingHandler = (userHash: string, opts: { duringPass: boolean }) => void;

const waitingListeners = new Set<WaitingHandler>();

// Every tab of the account runs its own scheduler, so a tab that left an
// intent tells the others too (intents are shared storage).
const waitingChannel: BroadcastChannel | null =
	typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('buckitup-intent-waiting') : null;

const deliverWaiting = (userHash: string, duringPass = false) => {
	for (const handler of waitingListeners) {
		try {
			handler(userHash, { duringPass });
		} catch (e) {
			console.warn('[intents] onIntentWaiting subscriber threw:', e);
		}
	}
};

waitingChannel?.addEventListener('message', (ev: MessageEvent<{ userHash?: string }>) => {
	if (typeof ev.data?.userHash === 'string') deliverWaiting(ev.data.userHash);
});

// Recovery passes running in this tab, per account. The helpers that report a
// waiting intent serve both the send path and the pass; what a pass leaves it
// counts itself, so a report from inside one neither reaches the other tabs
// nor waits for a server answer.
const passesRunning = new Map<string, number>();

export async function asRecoveryPass<T>(userHash: string, run: () => Promise<T>): Promise<T> {
	passesRunning.set(userHash, (passesRunning.get(userHash) ?? 0) + 1);
	try {
		return await run();
	} finally {
		const left = (passesRunning.get(userHash) ?? 1) - 1;
		if (left > 0) passesRunning.set(userHash, left);
		else passesRunning.delete(userHash);
	}
}

/** Report that an intent of this account was left stored for recovery. */
export function noteIntentWaiting(userHash: string): void {
	if (passesRunning.has(userHash)) {
		deliverWaiting(userHash, true);
		return;
	}
	deliverWaiting(userHash);
	waitingChannel?.postMessage({ userHash });
}

export function onIntentWaiting(handler: WaitingHandler): () => void {
	waitingListeners.add(handler);
	return () => waitingListeners.delete(handler);
}

const answeredListeners = new Set<() => void>();

/** A write got an answer from the server below 500: the connection is proven. */
export function notifyServerAnswered(): void {
	for (const handler of answeredListeners) {
		try {
			handler();
		} catch (e) {
			console.warn('[intents] onServerAnswered subscriber threw:', e);
		}
	}
}

export function onServerAnswered(handler: () => void): () => void {
	answeredListeners.add(handler);
	return () => answeredListeners.delete(handler);
}

export function createRecoveryScheduler(
	run: () => Promise<RecoveryPassResult | void>,
	opts: { baseMs?: number; maxMs?: number } = {},
): RecoveryScheduler {
	// The outbox's pacing for writes that wait on the connection: what an
	// intent waits for is mostly the connection too.
	const baseMs = opts.baseMs ?? RETRY_BASE_MS;
	const maxMs = opts.maxMs ?? RETRY_NETWORK_MAX_MS;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let failures = 0;
	let running = false;
	let rerun = false;
	let notedDuringPass = false;
	let stopped = false;
	// Set when an intent is left waiting outside a pass: the next server answer
	// then runs a pass at once, once. An intent a pass keeps leaving waits for
	// something an answer does not bring; the timer and its growing pause have it.
	let answerArmed = false;

	const clearTimer = () => {
		if (timer) clearTimeout(timer);
		timer = null;
	};

	const schedule = () => {
		clearTimer();
		const delay = Math.min(baseMs * 2 ** failures, maxMs) + Math.floor(Math.random() * 1_000);
		failures++;
		timer = setTimeout(() => {
			timer = null;
			void pass();
		}, delay);
	};

	const pass = async (): Promise<void> => {
		if (stopped) return;
		if (running) {
			rerun = true;
			return;
		}
		running = true;
		notedDuringPass = false;
		clearTimer();
		let result: RecoveryPassResult | void;
		try {
			result = await run();
		} catch (e) {
			console.warn('[intents] recovery pass failed, will retry:', e);
			result = { waiting: 1 };
		} finally {
			running = false;
		}
		if (stopped) return;
		const waiting = (result?.waiting ?? 0) > 0 || notedDuringPass;
		if (rerun) {
			rerun = false;
			void pass();
			return;
		}
		if (waiting) schedule();
		else failures = 0;
	};

	return {
		trigger: () => void pass(),
		intentWaiting: ({ duringPass = false } = {}) => {
			if (stopped) return;
			if (!duringPass) answerArmed = true;
			if (running) notedDuringPass = true;
			else if (!timer) schedule();
		},
		serverAnswered: () => {
			if (!answerArmed || stopped) return;
			answerArmed = false;
			failures = 0;
			void pass();
		},
		stop: () => {
			stopped = true;
			clearTimer();
		},
	};
}
