// The fake Web Locks manager the tests use behaves as the browser's does
// where the app relies on it: an aborted request is refused.
import { describe, it, expect } from 'vitest';
import { makeFakeLockManager } from './helpers/fakeWebLocks';

describe('the fake lock manager', () => {
	it('refuses a request whose signal is already aborted, the lock free, with the signal\'s reason', async () => {
		const locks = makeFakeLockManager();
		let ran = false;
		const reason = new Error('given up');
		await expect(locks.request('free', { signal: AbortSignal.abort(reason) }, () => { ran = true; })).rejects.toBe(reason);
		const plain = new AbortController();
		plain.abort();
		await expect(locks.request('free', { signal: plain.signal }, () => { ran = true; })).rejects.toMatchObject({ name: 'AbortError' });
		expect(ran).toBe(false);
		expect(locks.held('free')).toBe(false);
		await expect(locks.request('free', () => 'granted')).resolves.toBe('granted');
	});

	it('refuses a waiting request when its signal aborts, and grants the next one when the holder lets go', async () => {
		const locks = makeFakeLockManager();
		let release!: () => void;
		const holding = locks.request('busy', () => new Promise<void>((resolve) => { release = resolve; }));
		const waiting = new AbortController();
		const refused = locks.request('busy', { signal: waiting.signal }, () => 'never');
		const next = locks.request('busy', () => 'next');
		waiting.abort();
		await expect(refused).rejects.toMatchObject({ name: 'AbortError' });
		release();
		await holding;
		await expect(next).resolves.toBe('next');
	});
});
