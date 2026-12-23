type LockCallback = (lock: { name: string } | null) => unknown;

export interface FakeLockManager {
	request(name: string, optionsOrCallback: unknown, maybeCallback?: LockCallback): Promise<unknown>;
	held(name: string): boolean;
	/** The waits that ran past `waitLimitMs`, as the errors they rejected with. */
	overruns: Error[];
}

export interface FakeLockOptions {
	/** A request still waiting after this many ms rejects instead of hanging the test: a lock asked for again by its own holder never comes. */
	waitLimitMs?: number;
	/** Called as each request is made, before it waits. */
	onRequest?: (name: string) => void;
}

// What the browser rejects an aborted lock request with: the signal's reason, or an AbortError.
const abortReason = (signal: AbortSignal) => signal.reason ?? new DOMException('The lock request was aborted', 'AbortError');

export function makeFakeLockManager({ waitLimitMs, onRequest }: FakeLockOptions = {}): FakeLockManager {
	const tails = new Map<string, Promise<void>>();
	const holders = new Map<string, number>();
	const overruns: Error[] = [];
	// The wait for the holders before: given up at `waitLimitMs`, or when `signal` aborts, as the browser does.
	const waitFor = (name: string, previous: Promise<void>, signal?: AbortSignal) => {
		const stops: Promise<never>[] = [];
		let timer: ReturnType<typeof setTimeout> | undefined;
		if (waitLimitMs !== undefined) {
			stops.push(new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					const overrun = new Error(`lock '${name}' waited ${waitLimitMs} ms — nested request?`);
					overruns.push(overrun);
					reject(overrun);
				}, waitLimitMs);
			}));
		}
		let onAbort: (() => void) | undefined;
		if (signal) {
			stops.push(new Promise<never>((_, reject) => {
				onAbort = () => reject(abortReason(signal));
				if (signal.aborted) onAbort();
				else signal.addEventListener('abort', onAbort, { once: true });
			}));
		}
		if (!stops.length) return previous;
		return Promise.race([previous, ...stops]).finally(() => {
			clearTimeout(timer);
			if (onAbort) signal?.removeEventListener('abort', onAbort);
		});
	};
	return {
		overruns,
		async request(name, optionsOrCallback, maybeCallback) {
			const hasOptions = typeof optionsOrCallback !== 'function';
			const options = (hasOptions ? optionsOrCallback : {}) as { ifAvailable?: boolean; signal?: AbortSignal };
			const callback = (hasOptions ? maybeCallback : optionsOrCallback) as LockCallback;
			onRequest?.(name);
			// Refused before it queues, the lock free or not.
			if (options.signal?.aborted) throw abortReason(options.signal);
			if (options.ifAvailable && tails.has(name)) return callback(null);
			const previous = tails.get(name) ?? Promise.resolve();
			let release!: () => void;
			const hold = new Promise<void>((resolve) => { release = resolve; });
			tails.set(name, hold);
			const done = () => {
				release();
				if (tails.get(name) === hold) tails.delete(name);
			};
			try {
				await waitFor(name, previous, options.signal);
			} catch (e) {
				// Given up: the requests queued behind this one wait for the holder still.
				void previous.then(done);
				throw e;
			}
			holders.set(name, (holders.get(name) ?? 0) + 1);
			try {
				return await callback({ name });
			} finally {
				holders.set(name, (holders.get(name) ?? 1) - 1);
				done();
			}
		},
		held: (name) => (holders.get(name) ?? 0) > 0,
	};
}

/**
 * A fake lock manager as `navigator.locks` until the returned restore is
 * called; restore throws the first wait that ran past `waitLimitMs`, so a
 * caller that recovers from the rejection still fails the test.
 */
export function installFakeLocks(options: FakeLockOptions = {}): () => void {
	const before = Object.getOwnPropertyDescriptor(navigator, 'locks');
	const manager = makeFakeLockManager(options);
	Object.defineProperty(navigator, 'locks', { value: manager, configurable: true });
	return () => {
		if (before) Object.defineProperty(navigator, 'locks', before);
		else delete (navigator as { locks?: unknown }).locks;
		if (manager.overruns.length) throw manager.overruns[0];
	};
}
