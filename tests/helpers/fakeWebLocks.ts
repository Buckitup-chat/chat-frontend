type LockCallback = (lock: { name: string } | null) => unknown;

export interface FakeLockManager {
	request(name: string, optionsOrCallback: unknown, maybeCallback?: LockCallback): Promise<unknown>;
	held(name: string): boolean;
}

export interface FakeLockOptions {
	/** A request still waiting after this many ms rejects instead of hanging the test: a lock asked for again by its own holder never comes. */
	waitLimitMs?: number;
	/** Called as each request is made, before it waits. */
	onRequest?: (name: string) => void;
}

export function makeFakeLockManager({ waitLimitMs, onRequest }: FakeLockOptions = {}): FakeLockManager {
	const tails = new Map<string, Promise<void>>();
	const holders = new Map<string, number>();
	const waitFor = (name: string, previous: Promise<void>) => {
		if (waitLimitMs === undefined) return previous;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const limit = new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`lock '${name}' waited ${waitLimitMs} ms — nested request?`)), waitLimitMs);
		});
		return Promise.race([previous, limit]).finally(() => clearTimeout(timer));
	};
	return {
		async request(name, optionsOrCallback, maybeCallback) {
			const hasOptions = typeof optionsOrCallback !== 'function';
			const options = (hasOptions ? optionsOrCallback : {}) as { ifAvailable?: boolean };
			const callback = (hasOptions ? maybeCallback : optionsOrCallback) as LockCallback;
			onRequest?.(name);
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
				await waitFor(name, previous);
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

/** A fake lock manager as `navigator.locks` until the returned restore is called. */
export function installFakeLocks(options: FakeLockOptions = {}): () => void {
	const before = Object.getOwnPropertyDescriptor(navigator, 'locks');
	Object.defineProperty(navigator, 'locks', { value: makeFakeLockManager(options), configurable: true });
	return () => {
		if (before) Object.defineProperty(navigator, 'locks', before);
		else delete (navigator as { locks?: unknown }).locks;
	};
}
