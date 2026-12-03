import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FetchError, ShapeStream } from '@electric-sql/client';

const accountSigned = vi.hoisted(() => ({ count: 0 }));
vi.mock('@/libs/EncryptionManagerPQ', () => ({
	EncryptionManagerPQ: {
		getInstance: () => ({
			isAuth: true,
			currentUserHash: 'u_' + 'a'.repeat(128),
			notesUserHash: 'u_' + 'b'.repeat(128),
			signChallenge: async () => { accountSigned.count++; return new Uint8Array([1, 2, 3]); },
			setContactAccess: async () => 'retry',
		}),
	},
}));
// notesAccess.ts's view of the account's grant: the account itself cannot vouch.
vi.mock('@/lib/data/contactVouches', () => ({
	contactAccess: {
		snapshot: async () => ({
			issuerHash: 'u_' + 'a'.repeat(128), subjectHash: 'u_' + 'b'.repeat(128),
			identity: { deviceId: 'BK-001', adminHash: 'u_' + 'e'.repeat(128) },
			scopes: { read: 'absent', write: 'absent' }, requests: { pending: null, last: null }, mayGrant: false,
		}),
	},
}));

const captured: any[] = [];
vi.mock('@tanstack/electric-db-collection', () => ({
	electricCollectionOptions: (opts: any) => {
		captured.push(opts);
		return opts;
	},
	isControlMessage: () => false,
}));
vi.mock('@tanstack/db', () => ({ createCollection: (o: any) => o }));
vi.mock('@tanstack/browser-db-sqlite-persistence', () => ({ persistedCollectionOptions: (o: any) => o }));
vi.mock('../src/lib/data/persistence', () => ({ getPersistence: () => null }));

const DIALOG = 'di_' + 'c'.repeat(128);
const SERVER_TABLE_SHAPES: Record<string, string> = {
	user_cards: 'user_card',
	dialog_keys: 'dialog_keys',
	dialog_messages: 'dialog_messages',
	dialog_messages_versions: 'dialog_messages',
	dialog_message_reactions: 'dialog_message_reactions',
	dialog_message_receipts: 'dialog_message_receipts',
};

interface Recorded { url: string; authorization: string | null; shape?: string; userHash?: string }
let requests: Recorded[];
let readSessionReply: (shape: string, n: number, userHash: string) => Response;
/** The server's gate leaves reads open (`open` / `guarded`): any shape read answers with no session. */
let readsOpen = false;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const ok = (shape: string, n: number) => json(200, { token: `tok-${shape}-${n}`, shape, expires_in: 300 });

const installServer = () => {
	requests = [];
	let n = 0;
	const issued = new Map<string, string>();
	vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
		const url = String(input);
		const authorization = new Headers(init?.headers).get('authorization');
		const rec: Recorded = { url, authorization };
		requests.push(rec);
		if (url.includes('/challenge')) return json(200, { challenge_id: 'cid', challenge: 'ab'.repeat(32), expires_in: 60 });
		if (url.includes('/read_session')) {
			const { shape, user_hash } = JSON.parse(String(init?.body));
			rec.shape = shape;
			rec.userHash = user_hash;
			const res = readSessionReply(shape, ++n, user_hash);
			if (res.status === 200) issued.set(`tok-${shape}-${n}`, shape);
			return res;
		}
		const table = new URL(url, 'http://x').searchParams.get('table')!;
		const shape = SERVER_TABLE_SHAPES[table];
		if (readsOpen || issued.get(authorization?.replace(/^Bearer /, '') ?? '') === shape) return json(200, []);
		return json(401, { error: 'read_session_required', shape });
	});
};

const opens = () => requests.filter((r) => r.url.includes('/read_session'));
const optsFor = (table: string) => captured.find((o) => o.shapeOptions?.params?.table === table);

const errorFor = async (table: string, res?: Response) => {
	const url = `/api/shapes?table=${table}&offset=-1`;
	return FetchError.fromResponse(res ?? await fetch(url), url);
};

beforeEach(() => {
	captured.length = 0;
	vi.resetModules();
	readSessionReply = ok;
	readsOpen = false;
	installServer();
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('C. Electric collection behaviour', () => {
	it('C1 before any 401 the header resolver returns an empty Authorization', async () => {
		const { getUserCardsCollection, getDialogCollections } = await import('@/lib/data/collections');
		getUserCardsCollection();
		getDialogCollections(DIALOG);

		for (const table of Object.keys(SERVER_TABLE_SHAPES)) {
			const opts = optsFor(table);
			expect(opts, table).toBeTruthy();
			expect(typeof opts.shapeOptions.headers.Authorization).toBe('function');
			expect(opts.shapeOptions.headers.Authorization()).toBe('');
		}
		expect(requests).toEqual([]);
	});

	it('C2 onError opens the canonical shape and the header resolver returns its token (every dialog table)', async () => {
		const { getDialogCollections } = await import('@/lib/data/collections');
		getDialogCollections(DIALOG);

		for (const table of Object.keys(SERVER_TABLE_SHAPES).filter((t) => t.startsWith('dialog_'))) {
			const opts = optsFor(table);
			const retry = await opts.shapeOptions.onError(await errorFor(table));
			expect(retry, table).toEqual({});
			expect(opts.shapeOptions.headers.Authorization(), table)
				.toMatch(new RegExp(`^Bearer tok-${SERVER_TABLE_SHAPES[table]}-\\d+$`));
		}
		expect(opens().map((o) => o.shape)).toEqual([
			'dialog_keys', 'dialog_messages', 'dialog_messages', 'dialog_message_reactions', 'dialog_message_receipts',
		]);
	});

	it('C3 a real Electric ShapeStream retries after onError with the new Bearer token', async () => {
		const { getDialogCollections } = await import('@/lib/data/collections');
		getDialogCollections(DIALOG);
		const opts = optsFor('dialog_messages_versions');

		const backend = globalThis.fetch;
		const electricFetch: typeof fetch = async (input, init) => {
			const res = await backend(input as string, init);
			if (res.status !== 200) return res;
			return new Response(JSON.stringify([{ headers: { control: 'up-to-date' } }]), {
				status: 200,
				headers: {
					'content-type': 'application/json',
					'electric-handle': 'h-1',
					'electric-offset': '0_0',
					'electric-schema': '{}',
					'electric-up-to-date': '',
					'electric-cursor': '1',
				},
			});
		};

		const controller = new AbortController();
		const stream = new ShapeStream({
			url: 'http://api.test/api/shapes',
			params: opts.shapeOptions.params,
			headers: opts.shapeOptions.headers,
			onError: opts.shapeOptions.onError,
			fetchClient: electricFetch,
			signal: controller.signal,
		});
		const upToDate = new Promise<void>((resolve) => {
			stream.subscribe((msgs) => {
				if (msgs.some((m: any) => m.headers?.control === 'up-to-date')) resolve();
			});
		});
		await Promise.race([upToDate, new Promise((_, rej) => setTimeout(() => rej(new Error('stream never reached up-to-date')), 3000))]);
		controller.abort();

		const shapeReqs = requests.filter((r) => r.url.includes('table=dialog_messages_versions'));
		expect(shapeReqs[0].authorization ?? '').toBe('');
		expect(shapeReqs[1].authorization).toBe('Bearer tok-dialog_messages-1');
		expect(opens().map((o) => o.shape)).toEqual(['dialog_messages']);
	});

	it('C4 concurrent 401s from collections of one shape share one session open', async () => {
		const { getDialogCollections } = await import('@/lib/data/collections');
		getDialogCollections(DIALOG);
		const messages = optsFor('dialog_messages');
		const versions = optsFor('dialog_messages_versions');

		const [e1, e2] = [await errorFor('dialog_messages'), await errorFor('dialog_messages_versions')];
		const results = await Promise.all([messages.shapeOptions.onError(e1), versions.shapeOptions.onError(e2)]);

		expect(results).toEqual([{}, {}]);
		expect(opens()).toHaveLength(1);
		expect(requests.filter((r) => r.url.includes('/challenge'))).toHaveLength(1);
		expect(messages.shapeOptions.headers.Authorization()).toBe('Bearer tok-dialog_messages-1');
		expect(versions.shapeOptions.headers.Authorization()).toBe('Bearer tok-dialog_messages-1');
	});

	it.each([
		['HTTP 500', () => json(500, { error: 'boom' })],
		['HTTP 400', () => json(400, { message: 'bad where' })],
		['401 with another error', () => json(401, { error: 'unauthorized' })],
	])('C5 a non-session error (%s) takes the existing report path and opens nothing', async (_name, reply) => {
		const { getUserCardsCollection } = await import('@/lib/data/collections');
		const { userCardsShapeLink } = await import('@/lib/data/userCardsLink');
		getUserCardsCollection();
		const opts = optsFor('user_cards');
		expect(userCardsShapeLink.hasFailed()).toBe(false);

		const retry = await opts.shapeOptions.onError(await errorFor('user_cards', reply()));

		expect(retry).toEqual({});
		expect(userCardsShapeLink.hasFailed()).toBe(true);
		expect(opens()).toHaveLength(0);
		expect(requests.filter((r) => r.url.includes('/challenge'))).toHaveLength(0);
	});

	it('C6 a blocked shape waits for approval with bounded probing, then resumes with a token', async () => {
		vi.useFakeTimers();
		readSessionReply = () => json(403, { error: 'not_in_trust_chain', max_depth: 3 });
		const { getUserCardsCollection } = await import('@/lib/data/collections');
		const { isShapeBlocked, resetGate } = await import('@/lib/data/accessGate');
		getUserCardsCollection();
		const opts = optsFor('user_cards');

		let settled: unknown = 'pending';
		void opts.shapeOptions.onError(await errorFor('user_cards')).then((v: unknown) => { settled = v; });
		await vi.advanceTimersByTimeAsync(0);
		expect(isShapeBlocked('user_card')).toBe(true);
		expect(opens()).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(14_000);
		expect(opens()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(opens()).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(opens()).toHaveLength(3);
		await vi.advanceTimersByTimeAsync(59_000);
		expect(opens()).toHaveLength(3);
		expect(settled).toBe('pending'); // the stream is parked, not retrying

		readSessionReply = ok; // owner approves
		await vi.advanceTimersByTimeAsync(1_000);
		expect(opens()).toHaveLength(4);
		expect(isShapeBlocked('user_card')).toBe(false);
		expect(settled).toEqual({});
		expect(opts.shapeOptions.headers.Authorization()).toBe('Bearer tok-user_card-4');
		resetGate();
	});
});

describe('G. parked streams recover when the gate stops requiring a session', () => {
	let mode: 'trust' | 'open';
	let trusted: boolean;

	let serverSeq = 0;

	const installModalServer = () => {
		requests = [];
		let n = 0;
		const handle = `h-${++serverSeq}`;
		const issued = new Set<string>();
		vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
			const url = String(input);
			const authorization = new Headers(init?.headers).get('authorization');
			const rec: Recorded = { url, authorization };
			requests.push(rec);
			if (url.includes('/challenge')) return json(200, { challenge_id: 'cid', challenge: 'ab'.repeat(32), expires_in: 60 });
			if (url.includes('/read_session')) {
				const { shape } = JSON.parse(String(init?.body));
				rec.shape = shape;
				if (!trusted) return json(403, { error: 'not_in_trust_chain', max_depth: 3 });
				const token = `tok-${shape}-${++n}`;
				issued.add(token);
				return json(200, { token, shape, expires_in: 300 });
			}
			const params = new URL(url, 'http://x').searchParams;
			const shape = SERVER_TABLE_SHAPES[params.get('table')!];
			const gated = mode === 'trust';
			if (gated && !issued.has(authorization?.replace(/^Bearer /, '') ?? '')) {
				return json(401, { error: 'read_session_required', shape });
			}
			if (params.get('live') === 'true') {
				await new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
			}
			return json(200, [
				{ key: '"u1"', value: { user_hash: 'u1' }, headers: { operation: 'insert' } },
				{ headers: { control: 'up-to-date' } },
			], {
				'electric-handle': handle,
				'electric-offset': '0_0',
				'electric-schema': JSON.stringify({ user_hash: { type: 'text' } }),
				'electric-up-to-date': '',
				'electric-cursor': String(serverSeq),
			});
		});
	};

	const shapeReqs = () => requests.filter((r) => r.url.includes('table=user_cards'));
	const waitFor = async (cond: () => boolean, ms = 3000) => {
		const start = Date.now();
		while (!cond()) {
			if (Date.now() - start > ms) throw new Error('timed out waiting for condition');
			await new Promise((r) => setTimeout(r, 10));
		}
	};

	const startUserCardsStream = async () => {
		const { getUserCardsCollection } = await import('@/lib/data/collections');
		const gate = await import('@/lib/data/accessGate');
		getUserCardsCollection();
		const opts = optsFor('user_cards').shapeOptions;
		const controller = new AbortController();
		const rows: unknown[] = [];
		let upToDate = 0;
		const stream = new ShapeStream({
			url: 'http://api.test/api/shapes',
			params: opts.params,
			headers: opts.headers,
			onError: opts.onError,
			fetchClient: opts.fetchClient,
			signal: controller.signal,
		});
		stream.subscribe((msgs) => {
			for (const m of msgs as any[]) {
				if (m.headers?.control === 'up-to-date') upToDate++;
				else if (m.value) rows.push(m.value);
			}
		});
		return { gate, controller, rows, upToDate: () => upToDate };
	};

	beforeEach(() => {
		mode = 'trust';
		trusted = false;
		installModalServer();
	});

	it('G1 trust → open: "Check again" resumes the parked stream without a read-session token', async () => {
		const s = await startUserCardsStream();
		try {
			// Untrusted in trust mode: 401 → /read_session 403 → parked, banner on.
			await waitFor(() => s.gate.isShapeBlocked('user_card'));
			await new Promise((r) => setTimeout(r, 50));
			expect(s.gate.hasBlockedShapes()).toBe(true);
			expect(shapeReqs().map((r) => r.authorization ?? '')).toEqual(['']);
			expect(opens()).toHaveLength(1);

			mode = 'open'; // owner switches the device; /read_session still says 403

			s.gate.probeAllBlocked(); // what the banner's "Check again" calls
			await waitFor(() => s.upToDate() > 0).catch(() => {});

			expect(s.upToDate()).toBeGreaterThan(0);
			expect(s.rows).toEqual([{ user_hash: 'u1' }]);
			expect(s.gate.hasBlockedShapes()).toBe(false);
			expect(shapeReqs().every((r) => !r.authorization)).toBe(true);
			expect(opens().every((o) => o.shape === 'user_card')).toBe(true);
		} finally {
			s.controller.abort();
			s.gate.resetGate();
		}
	});

	it('G2 trusted later: "Check again" opens a session and the stream resumes with the token', async () => {
		const s = await startUserCardsStream();
		try {
			await waitFor(() => s.gate.isShapeBlocked('user_card'));
			trusted = true; // owner vouches; mode stays trust

			s.gate.probeAllBlocked();
			await waitFor(() => s.upToDate() > 0);

			expect(s.gate.hasBlockedShapes()).toBe(false);
			expect(s.rows).toEqual([{ user_hash: 'u1' }]);
			expect(shapeReqs().at(-1)?.authorization).toMatch(/^Bearer tok-user_card-\d+$/);
		} finally {
			s.controller.abort();
			s.gate.resetGate();
		}
	});

	it('G3 still untrusted in trust mode: repeated "Check again" stays blocked with bounded requests and no loop', async () => {
		const s = await startUserCardsStream();
		try {
			await waitFor(() => s.gate.isShapeBlocked('user_card'));
			await new Promise((r) => setTimeout(r, 50));
			for (let i = 0; i < 5; i++) s.gate.probeAllBlocked();
			await waitFor(() => shapeReqs().length === 2 && opens().length === 3, 5000);
			await new Promise((r) => setTimeout(r, 100));
			const afterBurst = requests.length;
			await new Promise((r) => setTimeout(r, 1500));

			expect(s.gate.hasBlockedShapes()).toBe(true);
			expect(s.upToDate()).toBe(0);
			expect(requests.length).toBe(afterBurst);
			expect(opens().length - 1).toBeLessThanOrEqual(2);
			expect(shapeReqs().length - 1).toBeLessThanOrEqual(1);
		} finally {
			s.controller.abort();
			s.gate.resetGate();
		}
	});
});

describe('N. a note\'s reads carry no credential of the account', () => {
	const NOTE_DIALOG = 'di_' + 'd'.repeat(128);
	const NOTES_IDENTITY = 'u_' + 'b'.repeat(128);
	const dialogOpts = (table: string, dialogHash: string) =>
		captured.find((o) => o.shapeOptions?.params?.table === table && o.shapeOptions.params.where === `dialog_hash = '${dialogHash}'`);

	it('N1 a note\'s dialog shapes send no bearer, while the account holds one for every dialog table', async () => {
		const { getDialogCollections } = await import('@/lib/data/collections');
		const { markNoteDialog } = await import('@/lib/data/noteDialogs');
		markNoteDialog(NOTE_DIALOG);
		getDialogCollections(DIALOG);
		getDialogCollections(NOTE_DIALOG);

		for (const table of Object.keys(SERVER_TABLE_SHAPES).filter((t) => t.startsWith('dialog_'))) {
			await dialogOpts(table, DIALOG).shapeOptions.onError(await errorFor(table));
			// the contact dialog reads with the account's session; the note never does
			expect(dialogOpts(table, DIALOG).shapeOptions.headers.Authorization(), table).toMatch(/^Bearer tok-/);
			expect(dialogOpts(table, NOTE_DIALOG).shapeOptions.headers.Authorization(), table).toBe('');
		}
	});

	it('N6 the notes identity\'s own keys are read with no bearer, and a refused read of them opens no session of the account', async () => {
		const ACCOUNT = 'u_' + 'a'.repeat(128);
		const { getNotesKeysCollection, getOutboundDialogKeysCollection } = await import('@/lib/data/collections');
		getOutboundDialogKeysCollection(ACCOUNT);
		getNotesKeysCollection(NOTES_IDENTITY);
		const keysOf = (sender: string) =>
			captured.find((o) => o.shapeOptions?.params?.table === 'dialog_keys' && o.shapeOptions.params.where === `sender_hash = '${sender}'`);

		// the account reads its own keys with its session ...
		await keysOf(ACCOUNT).shapeOptions.onError(await errorFor('dialog_keys'));
		expect(keysOf(ACCOUNT).shapeOptions.headers.Authorization()).toMatch(/^Bearer tok-/);
		// ... the notes identity's never carry it
		expect(keysOf(NOTES_IDENTITY).shapeOptions.headers.Authorization()).toBe('');
		const before = opens().length;
		expect(await keysOf(NOTES_IDENTITY).shapeOptions.onError(await errorFor('dialog_keys'))).toBeUndefined();
		expect(opens().length).toBe(before);
	});

	describe('with the account open: the notes identity\'s own sessions (trust)', () => {
		const ACCOUNT = 'u_' + 'a'.repeat(128);
		const OTHER_ACCOUNT = 'u_' + 'e'.repeat(128);
		const OTHER_NOTES = 'u_' + '9'.repeat(128);
		let notesKeyUses = 0;
		/** Signs in `account` (a new session), whose notes identity is `notesHash`. */
		const signInAs = async (account: string, notesHash: string, seed: number) => {
			const { makeTestIdentity } = await import('./helpers/signedFixtures');
			const notes = makeTestIdentity(seed);
			const outbox = await import('@/lib/data/outbox');
			outbox.stopLeaderElection(); // the previous session ends
			outbox._setActiveSessionForTests(account);
			const { holdSessionIdentities } = await import('@/lib/data/sessionIdentities');
			holdSessionIdentities(account, (signer) => {
				if (signer.kind !== 'notes') throw new Error('only the notes identity reads');
				return { userHash: notesHash, signingKey: async () => { notesKeyUses++; return notes.signSkey.slice(); } };
			});
		};
		beforeEach(async () => {
			notesKeyUses = 0;
			accountSigned.count = 0;
			await signInAs(ACCOUNT, NOTES_IDENTITY, 7);
		});

		it('N7 a note\'s dialog opens its sessions as the notes identity, and reads with that token, never the account\'s', async () => {
			const { getDialogCollections } = await import('@/lib/data/collections');
			const { markNoteDialog } = await import('@/lib/data/noteDialogs');
			markNoteDialog(NOTE_DIALOG, [NOTES_IDENTITY]);
			getDialogCollections(NOTE_DIALOG);

			for (const table of Object.keys(SERVER_TABLE_SHAPES).filter((t) => t.startsWith('dialog_'))) {
				expect(await dialogOpts(table, NOTE_DIALOG).shapeOptions.onError(await errorFor(table)), table).toEqual({});
				expect(dialogOpts(table, NOTE_DIALOG).shapeOptions.headers.Authorization(), table)
					.toMatch(new RegExp(`^Bearer tok-${SERVER_TABLE_SHAPES[table]}-\\d+$`));
			}
			expect(opens().length).toBeGreaterThan(0);
			expect(opens().every((o) => o.userHash === NOTES_IDENTITY)).toBe(true);
			expect(notesKeyUses).toBe(opens().length);
			expect(accountSigned.count).toBe(0);
			// the account's own reads hold none of those tokens
			const { bearerFor } = await import('@/lib/data/readSession');
			expect(bearerFor('dialog_messages')).toBe('');
		});

		it('N8 the notes identity\'s own keys read with its session', async () => {
			const { getNotesKeysCollection } = await import('@/lib/data/collections');
			getNotesKeysCollection(NOTES_IDENTITY);
			const keys = captured.find((o) => o.shapeOptions?.params?.where === `sender_hash = '${NOTES_IDENTITY}'`);
			expect(await keys.shapeOptions.onError(await errorFor('dialog_keys'))).toEqual({});
			expect(keys.shapeOptions.headers.Authorization()).toMatch(/^Bearer tok-dialog_keys-\d+$/);
			expect(opens().map((o) => o.userHash)).toEqual([NOTES_IDENTITY]);
		});

		it('N9 refused by the trust chain, a note\'s read reports it, waits for the account\'s vouch, then reads', async () => {
			let vouched = false;
			readSessionReply = (shape, n, userHash) => (userHash === NOTES_IDENTITY && !vouched
				? json(403, { error: 'not_in_trust_chain', max_depth: 7 }) : ok(shape, n));
			const refused: string[] = [];
			const { onNotesReadRefused, notesReadAccessChanged } = await import('@/lib/data/readSession');
			onNotesReadRefused((account) => refused.push(account));
			const { getDialogCollections } = await import('@/lib/data/collections');
			const { markNoteDialog } = await import('@/lib/data/noteDialogs');
			markNoteDialog(NOTE_DIALOG, [NOTES_IDENTITY]);
			getDialogCollections(NOTE_DIALOG);

			let settled: unknown = 'parked';
			const retry = dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.onError(await errorFor('dialog_messages'))
				.then((r: unknown) => { settled = r; });
			await vi.waitFor(() => expect(refused.length).toBe(1));
			expect(refused).toEqual([ACCOUNT]);
			await new Promise((r) => setTimeout(r, 50));
			expect(settled).toBe('parked');

			vouched = true;
			notesReadAccessChanged();
			await retry;
			expect(settled).toEqual({});
			expect(await dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.onError(await errorFor('dialog_messages'))).toEqual({});
			expect(dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.headers.Authorization()).toMatch(/^Bearer tok-dialog_messages-\d+$/);
			expect(opens().every((o) => o.userHash === NOTES_IDENTITY)).toBe(true);
		});

		it('N10 after an account switch, a note of the previous account carries none of the new one\'s tokens, and opens none', async () => {
			const { getDialogCollections } = await import('@/lib/data/collections');
			const { markNoteDialog } = await import('@/lib/data/noteDialogs');
			markNoteDialog(NOTE_DIALOG, [NOTES_IDENTITY]);
			getDialogCollections(NOTE_DIALOG);
			expect(await dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.onError(await errorFor('dialog_messages'))).toEqual({});
			expect(dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.headers.Authorization()).toMatch(/^Bearer tok-/);

			// another account signs in; its notes identity opens a session for its own note
			await signInAs(OTHER_ACCOUNT, OTHER_NOTES, 8);
			const OTHER_NOTE = 'di_' + 'e'.repeat(128);
			markNoteDialog(OTHER_NOTE, [OTHER_NOTES]);
			getDialogCollections(OTHER_NOTE);
			expect(await dialogOpts('dialog_messages', OTHER_NOTE).shapeOptions.onError(await errorFor('dialog_messages'))).toEqual({});
			expect(dialogOpts('dialog_messages', OTHER_NOTE).shapeOptions.headers.Authorization()).toMatch(/^Bearer tok-/);

			// the previous account's note, still live here, gets nothing of it and opens nothing
			const before = opens().length;
			expect(dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.headers.Authorization()).toBe('');
			expect(await dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.onError(await errorFor('dialog_messages'))).toBeUndefined();
			expect(opens().length).toBe(before);
			expect(opens().map((o) => o.userHash)).toEqual([NOTES_IDENTITY, OTHER_NOTES]);
		});

		it('N11 the same account signed in again gives out no token of its previous session, and opens its own', async () => {
			const { getDialogCollections } = await import('@/lib/data/collections');
			const { markNoteDialog } = await import('@/lib/data/noteDialogs');
			markNoteDialog(NOTE_DIALOG, [NOTES_IDENTITY]);
			getDialogCollections(NOTE_DIALOG);
			expect(await dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.onError(await errorFor('dialog_messages'))).toEqual({});
			const first = dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.headers.Authorization();
			expect(first).toMatch(/^Bearer tok-/);

			await signInAs(ACCOUNT, NOTES_IDENTITY, 7);
			expect(dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.headers.Authorization()).toBe('');
			expect(await dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.onError(await errorFor('dialog_messages'))).toEqual({});
			const second = dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.headers.Authorization();
			expect(second).toMatch(/^Bearer tok-/);
			expect(second).not.toBe(first);
		});

		it('N12 a session opened while the account switches keeps nothing, and signs nothing for the new one', async () => {
			let answer!: () => void;
			const answered = new Promise<void>((resolve) => { answer = resolve; });
			// the server answers the open only after the switch
			const backend = globalThis.fetch;
			vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
				if (String(input).includes('/read_session')) await answered;
				return backend(input, init);
			});
			const { getDialogCollections } = await import('@/lib/data/collections');
			const { markNoteDialog } = await import('@/lib/data/noteDialogs');
			markNoteDialog(NOTE_DIALOG, [NOTES_IDENTITY]);
			getDialogCollections(NOTE_DIALOG);
			const retry = dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.onError(await errorFor('dialog_messages'));
			await vi.waitFor(() => expect(notesKeyUses).toBe(1));

			await signInAs(OTHER_ACCOUNT, OTHER_NOTES, 8);
			answer();
			expect(await retry).toBeUndefined();
			expect(dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.headers.Authorization()).toBe('');
			const { notesBearerFor } = await import('@/lib/data/readSession');
			expect(notesBearerFor('dialog_messages', () => true)).toBe('');
			expect(notesKeyUses).toBe(1);
		});

		/** A read of the note's messages as Electric makes it: the stream's own fetch. */
		const readNote = (opts: { shapeOptions: { fetchClient: typeof fetch; url: string; headers: { Authorization: () => string } } }) => {
			const authorization = opts.shapeOptions.headers.Authorization();
			return opts.shapeOptions.fetchClient(`${opts.shapeOptions.url}?table=dialog_messages&offset=-1`, authorization ? { headers: { Authorization: authorization } } : {});
		};

		it('N13 before the notes identity\'s card is on the server, a note\'s read waits for it, then opens and reads', async () => {
			let cardOnServer = false;
			readSessionReply = (shape, n, userHash) => (userHash === NOTES_IDENTITY && !cardOnServer
				? json(401, { error: 'unknown_user' }) : ok(shape, n));
			const { getDialogCollections } = await import('@/lib/data/collections');
			const { markNoteDialog } = await import('@/lib/data/noteDialogs');
			markNoteDialog(NOTE_DIALOG, [NOTES_IDENTITY]);
			getDialogCollections(NOTE_DIALOG);
			const opts = dialogOpts('dialog_messages', NOTE_DIALOG);

			let settled: unknown = 'parked';
			const retry = opts.shapeOptions.onError(await errorFor('dialog_messages')).then((r: unknown) => { settled = r; });
			await vi.waitFor(() => expect(opens().length).toBe(1));
			await new Promise((r) => setTimeout(r, 50));
			expect(settled).toBe('parked');

			// the first note write put the card on the server (ingest.ts wakes the parked reads)
			cardOnServer = true;
			const { notesReadAccessChanged } = await import('@/lib/data/readSession');
			notesReadAccessChanged();
			await retry;
			expect(settled).toEqual({});
			expect(await opts.shapeOptions.onError(await errorFor('dialog_messages'))).toEqual({});
			expect((await readNote(opts)).status).toBe(200);
			expect(opts.shapeOptions.headers.Authorization()).toMatch(/^Bearer tok-dialog_messages-\d+$/);
			expect(opens().every((o) => o.userHash === NOTES_IDENTITY)).toBe(true);
		});

		it('N14 refused in trust, a note\'s read resumes by itself once the server leaves trust, with no session, and the access status clears', async () => {
			readSessionReply = (shape, n, userHash) => (userHash === NOTES_IDENTITY
				? json(403, { error: 'not_in_trust_chain', max_depth: 7 }) : ok(shape, n));
			const notesAccess = await import('@/lib/notes/notesAccess');
			notesAccess.startNotesAccess();
			try {
				const { getDialogCollections } = await import('@/lib/data/collections');
				const { markNoteDialog } = await import('@/lib/data/noteDialogs');
				markNoteDialog(NOTE_DIALOG, [NOTES_IDENTITY]);
				getDialogCollections(NOTE_DIALOG);
				const opts = dialogOpts('dialog_messages', NOTE_DIALOG);

				let settled: unknown = 'parked';
				const retry = opts.shapeOptions.onError(await errorFor('dialog_messages')).then((r: unknown) => { settled = r; });
				await vi.waitFor(() => expect(notesAccess.notesAccessState(ACCOUNT)).toBe('account_waits'));
				const opensWhileTrust = opens().length;

				// the owner switches the server to open; "Check again" (or the backoff) wakes the read
				readsOpen = true;
				notesAccess.retryNotesAccess();
				await vi.waitFor(() => expect(settled).toEqual({}));
				await retry;
				const answer = await readNote(opts);
				expect(answer.status).toBe(200);
				expect(requests.filter((r) => r.url.includes('table=dialog_messages')).at(-1)?.authorization ?? null).toBeNull();
				await vi.waitFor(() => expect(notesAccess.notesAccessState(ACCOUNT)).toBe('open'));
				expect(opens().length).toBe(opensWhileTrust);
			} finally {
				notesAccess.stopNotesAccess();
			}
		});
	});

	it('N2 a refused read of a note\'s dialog opens no session of the account: it stops, unavailable', async () => {
		const { getDialogCollections } = await import('@/lib/data/collections');
		const { markNoteDialog } = await import('@/lib/data/noteDialogs');
		markNoteDialog(NOTE_DIALOG);
		getDialogCollections(NOTE_DIALOG);

		for (const table of Object.keys(SERVER_TABLE_SHAPES).filter((t) => t.startsWith('dialog_'))) {
			const retry = await dialogOpts(table, NOTE_DIALOG).shapeOptions.onError(await errorFor(table));
			expect(retry, table).toBeUndefined();
		}
		expect(opens()).toEqual([]);
	});

	it('N4 a reload\'s replay confirms a note\'s row against its dialog with no bearer, before any note is opened', async () => {
		// a fresh module graph: what a reload leaves — no note opened, the account holding a token for every dialog table
		const { getDialogCollections } = await import('@/lib/data/collections');
		const { isNoteDialog } = await import('@/lib/data/noteDialogs');
		getDialogCollections(DIALOG);
		for (const table of Object.keys(SERVER_TABLE_SHAPES).filter((t) => t.startsWith('dialog_'))) {
			await dialogOpts(table, DIALOG).shapeOptions.onError(await errorFor(table));
		}
		expect(isNoteDialog(NOTE_DIALOG)).toBe(false);

		// the outbox replays a key row the notes identity signed; on a 409 the sender confirms it against the server
		const { derivedRowAppliedOnServer } = await import('@/lib/data/confirm');
		const row = { dialog_hash: NOTE_DIALOG, sender_hash: NOTES_IDENTITY, peer_hash: 'u_' + 'f'.repeat(128), deleted_flag: false, sign_b64: 'c2ln' };
		await derivedRowAppliedOnServer({ type: 'insert', syncMetadata: { relation: 'dialog_keys' }, modified: row });

		expect(isNoteDialog(NOTE_DIALOG)).toBe(true);
		expect(dialogOpts('dialog_keys', NOTE_DIALOG).shapeOptions.headers.Authorization()).toBe('');
		expect(dialogOpts('dialog_keys', DIALOG).shapeOptions.headers.Authorization()).toMatch(/^Bearer tok-/);
	}, 15_000);

	it('N5 a reload\'s replay reconciles a derived identity\'s rows as a note\'s, and an account\'s as its own', async () => {
		const { getDialogCollections } = await import('@/lib/data/collections');
		const { isNoteDialog } = await import('@/lib/data/noteDialogs');
		getDialogCollections(DIALOG);
		await dialogOpts('dialog_messages', DIALOG).shapeOptions.onError(await errorFor('dialog_messages'));
		const { reconcileAccepted } = await import('@/lib/data/coordinator');
		const message = (dialogHash: string, sender: string) => [{
			type: 'insert', syncMetadata: { relation: 'dialog_messages' },
			modified: { dialog_hash: dialogHash, sender_hash: sender, message_id: 'dmsg_x', sign_b64: 'c2ln', sign_hash: 'dms_' + '1'.repeat(128) },
		}];

		await reconcileAccepted(message(DIALOG, 'u_' + 'a'.repeat(128)), null, { recordAcceptedSnapshot: false });
		await reconcileAccepted(message(NOTE_DIALOG, NOTES_IDENTITY), null, { recordAcceptedSnapshot: false, derived: true });

		expect(isNoteDialog(DIALOG)).toBe(false);
		expect(isNoteDialog(NOTE_DIALOG)).toBe(true);
		getDialogCollections(NOTE_DIALOG);
		expect(dialogOpts('dialog_messages', NOTE_DIALOG).shapeOptions.headers.Authorization()).toBe('');
		expect(dialogOpts('dialog_messages', DIALOG).shapeOptions.headers.Authorization()).toMatch(/^Bearer tok-/);
	});

	it('N3 whether the server holds a derived identity\'s card is read with no bearer, even while the account holds one', async () => {
		const { getUserCardsCollection } = await import('@/lib/data/collections');
		getUserCardsCollection();
		await optsFor('user_cards').shapeOptions.onError(await errorFor('user_cards'));
		expect(optsFor('user_cards').shapeOptions.headers.Authorization()).toMatch(/^Bearer tok-/);
		const opened = opens().length;

		const { serverHoldsCard } = await import('@/lib/data/ingest');
		// refused without a session, it tells nothing: no
		await expect(serverHoldsCard(NOTES_IDENTITY)).resolves.toBe(false);
		const cardReads = requests.filter((r) => r.url.includes('table=user_cards') && r.url.includes(NOTES_IDENTITY));
		expect(cardReads.length).toBeGreaterThan(0);
		expect(cardReads.every((r) => !r.authorization)).toBe(true);
		expect(opens().length).toBe(opened);
	});
});
