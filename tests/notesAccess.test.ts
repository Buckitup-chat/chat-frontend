// @vitest-environment jsdom
// The notes identity on a gated server (notesAccess.ts; chat:
// pq_notes_to_self.proposed.md § Access modes). In `guarded` and `trust` the
// account vouches for its notes identity — asked for only once the server
// refuses it — and the held note writes then go. The fake server evaluates
// the vouch chain from verified vouch_tokens rows with a maximum depth, as
// chat's WriteGate does; it proves no deployment behaviour.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { verifyRow } from '@buckitup/pq-client/rows';
import * as harness from './helpers/twoClients';
import { makeTestIdentity, signRow } from './helpers/signedFixtures';
import type { ApplyResult, Client, Relation, Row, ServerPost } from './helpers/twoClients';

const { server, net, register, stopAll, newClient } = harness;

vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('vue-router', () => ({ useRoute: () => ({ params: {}, query: {} }), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const DEVICE_ID = 'Server_test_node';
const SCOPES = ['read', 'write'] as const;
const kindOf = (scope: 'read' | 'write') => `device.${DEVICE_ID}.storage.${scope}`;
const waitFor = (check: () => unknown, timeout = 30_000) => vi.waitFor(check, { timeout, interval: 100 });

type Vouch = { kind: string; issuer_hash: string; subject_hash: string; owner_timestamp: number; deleted_flag: boolean; sign_b64: string };
type Mutation = { type: string; syncMetadata: { relation: string }; modified?: Row; original?: Row; changes?: Row };

const owner = makeTestIdentity(31);
const vouches = new Map<string, Vouch>();
const vouchPosts: { row: Vouch; result: ApplyResult }[] = [];
/** Null: `open`. Otherwise writes of these shapes are gated by the vouch chain from the owner. */
let gated: boolean;
let maxDepth: number;
const keyOf = (v: Pick<Vouch, 'kind' | 'issuer_hash' | 'subject_hash'>) => `${v.kind}|${v.issuer_hash}|${v.subject_hash}`;
const WRITER: Record<string, string> = { dialog_keys: 'sender_hash', dialog_messages: 'sender_hash', user_storage: 'user_hash' };

const verified = (v: Vouch) => {
	const card = server.table('user_cards').get(v.issuer_hash) as { sign_pkey?: string } | undefined;
	try {
		return !!card?.sign_pkey && verifyRow('vouch_tokens', v as never, card.sign_pkey).status === 'ok';
	} catch {
		return false;
	}
};

/** Shortest live, verified chain of `storage.write` vouches from the owner, or null. */
const distanceTo = (subject: string): number | null => {
	if (subject === owner.userHash) return 0;
	const edges = [...vouches.values()].filter((v) => v.kind === kindOf('write') && !v.deleted_flag && verified(v));
	let frontier = [owner.userHash];
	const seen = new Set(frontier);
	for (let distance = 1; frontier.length; distance++) {
		const next = edges.filter((v) => frontier.includes(v.issuer_hash) && !seen.has(v.subject_hash)).map((v) => v.subject_hash);
		if (next.includes(subject)) return distance;
		for (const n of next) seen.add(n);
		frontier = next;
	}
	return null;
};
const writeAllowed = (writer: string) => {
	const d = distanceTo(writer);
	return d !== null && d <= maxDepth;
};

const ownerVouchesFor = (subject: string) => {
	for (const scope of SCOPES) {
		const row = signRow(owner, { kind: kindOf(scope), issuer_hash: owner.userHash, subject_hash: subject, owner_timestamp: 1_700_000_000, deleted_flag: false }) as unknown as Vouch;
		vouches.set(keyOf(row), row);
	}
};

const ingest = (init?: RequestInit) => {
	const { mutations } = JSON.parse(init!.body as string) as { mutations: Mutation[] };
	const results = mutations.map((m, index) => {
		const relation = m.syncMetadata.relation;
		const row = (m.modified ?? m.changes) as Row;
		if (relation === 'vouch_tokens') {
			const v = (m.modified ?? { ...vouches.get(keyOf(m.original as never)), ...m.changes }) as Vouch;
			const result: ApplyResult = !verified(v) ? { status: 'error', error: 'validation_failed', details: { sign_b64: ['invalid'] } }
				: m.type === 'insert' && vouches.has(keyOf(v)) ? { status: 'exists', conflicted: vouches.get(keyOf(v))!.sign_b64 !== v.sign_b64 }
					: { status: 'ok', txid: vouchPosts.length + 1 };
			if (result.status === 'ok') vouches.set(keyOf(v), v);
			vouchPosts.push({ row: v, result });
			return { index, ...result };
		}
		const field = WRITER[relation];
		const writer = String((m.modified ?? m.changes ?? m.original)?.[field ?? ''] ?? '');
		if (gated && field && !writeAllowed(writer)) {
			const refused: ApplyResult = { status: 'error', error: 'not_in_trust_chain', max_depth: maxDepth } as ApplyResult;
			(server.posts as ServerPost[]).push({ relation: relation as Relation, row, result: refused });
			return { index, ...refused };
		}
		return { index, ...server.apply(relation as Relation, m.type, row) };
	});
	const failed = results.filter((r) => r.status === 'error');
	const status = failed.length === 0 ? 200 : failed.every((r) => r.error === 'not_in_trust_chain') ? 403 : 422;
	return Response.json({ results }, { status });
};

const vouchShape = (url: URL) => {
	const where = url.searchParams.get('where') ?? '';
	const equals = [...where.matchAll(/(\w+)\s*=\s*'([^']*)'/g)].map(([, col, val]) => [col, val] as const);
	const rows = [...vouches.values()].filter((r) => equals.every(([col, val]) => String((r as Record<string, unknown>)[col]) === val));
	return Response.json([...rows.map((r) => ({
		headers: { operation: 'insert', relation: ['public', 'vouch_tokens'] },
		key: `"public"."vouch_tokens"/"${r.kind}"/"${r.issuer_hash}"/"${r.subject_hash}"`,
		value: { ...r, owner_timestamp: String(r.owner_timestamp), deleted_flag: String(r.deleted_flag), sign_b64: r.sign_b64.replace(/=+$/, '') },
	})), { headers: { control: 'up-to-date' } }]);
};

const backend = (url: string, init?: RequestInit) => {
	const u = new URL(url, 'http://localhost');
	if (u.pathname.endsWith('/device_identity')) return Response.json({ device_id: DEVICE_ID, admin: { user_hash: owner.userHash, sign_pkey: owner.signPkeyB64 }, sync_bot: null });
	if (u.pathname.endsWith('/shapes') && u.searchParams.get('table') === 'vouch_tokens') return vouchShape(u);
	if (u.pathname.endsWith('/shapes') && u.searchParams.get('table') === 'user_cards') {
		const hash = /user_hash\s*=\s*'([^']+)'/.exec(u.searchParams.get('where') ?? '')?.[1];
		const row = hash ? server.table('user_cards').get(hash) : undefined;
		return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
	}
	if (u.pathname.endsWith('/ingest_each')) return ingest(init);
	return undefined;
};

const mounted: VueWrapper[] = [];
/** The notes list's access notice, as the person reads it. */
const listNotice = async () => {
	const list = mount((await import('@/views/menu/views/Menu_Notes.vue')).default as never, {
		global: { provide: { $swal: { fire: vi.fn() }, $route: { params: {} }, $router: { push: vi.fn() } } },
	});
	mounted.push(list);
	await flushPromises();
	return list.find('._access');
};

const notesStore = async () => {
	const store = (await import('@/store/notes.store')).useNotesStore();
	await waitFor(() => expect(store.state.kind).toBe('listed'));
	return store;
};
const access = async (client: Client) => (await import('@/lib/notes/notesAccess')).notesAccessState(client.hash);
const notesHash = async () => (await import('@/libs/EncryptionManagerPQ')).EncryptionManagerPQ.getInstance().notesUserHash as string;
const vouchesBy = (issuer: string) => vouchPosts.filter((p) => p.row.issuer_hash === issuer);
const refusedNoteWrites = (author: string) => (server.posts as ServerPost[]).filter((p) => (p.row as { sender_hash?: string }).sender_hash === author && p.result.error === 'not_in_trust_chain');

/** A note made while the server is open, then its first message sent under the gate. */
const noteMessageUnderGate = async (client: Client) => {
	const store = await notesStore();
	const { note } = await store.create('Diary');
	gated = true;
	const messageId = (await client.app.$dialogs.sendMessage({ noteId: note.id } as never, 'first thought', () => {})) as unknown as string;
	return { messageId };
};

let A: Client;
beforeEach(() => {
	server.reset();
	server.route = backend;
	server.table('user_cards').set(owner.userHash, owner.card as never);
	vouches.clear();
	vouchPosts.length = 0;
	gated = false;
	maxDepth = 7;
	net.mode = 'online';
	A = newClient('Alice');
});
afterEach(() => {
	for (const w of mounted.splice(0)) w.unmount();
	stopAll();
});

describe('notes on an open server', () => {
	it('need nothing: no vouch is written, and the note\'s message goes as is', async () => {
		await register(A);
		const store = await notesStore();
		const { note } = await store.create('Diary');
		const messageId = (await A.app.$dialogs.sendMessage({ noteId: note.id } as never, 'open', () => {})) as unknown as string;
		await waitFor(() => expect(server.table('dialog_messages').get(messageId)).toBeTruthy());
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(vouchPosts).toEqual([]);
		expect(await access(A)).toBe('open');
	}, 60_000);
});

describe('note reads waiting for the notes identity\'s card', () => {
	it('are woken once the first note write puts the card on the server, and not before', async () => {
		await register(A);
		const store = await notesStore();
		const { note } = await store.create('Diary');
		const notes = await notesHash();
		expect(server.table('user_cards').has(notes)).toBe(false);
		const { waitForNotesReadAccess } = await import('@/lib/data/readSession');
		let woken = false;
		void waitForNotesReadAccess().then(() => { woken = true; });
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(woken).toBe(false);

		await A.app.$dialogs.sendMessage({ noteId: note.id } as never, 'the card goes first', () => {});
		await waitFor(() => expect(server.table('user_cards').has(notes)).toBe(true));
		await waitFor(() => expect(woken).toBe(true));
	}, 60_000);
});

describe('notes on a gated server', () => {
	it('the account vouches for its notes identity once the server refuses it, and the held message then goes', async () => {
		await register(A);
		ownerVouchesFor(A.hash);
		const { messageId } = await noteMessageUnderGate(A);
		const notes = await notesHash();

		await waitFor(() => expect(server.table('dialog_messages').get(messageId)).toBeTruthy());
		// refused first: the vouch is asked for on demand, never before
		expect(refusedNoteWrites(notes).length).toBeGreaterThan(0);
		const firstRefusal = (server.posts as ServerPost[]).indexOf(refusedNoteWrites(notes)[0]);
		expect(firstRefusal).toBeGreaterThanOrEqual(0);
		// the account's own vouch for the notes identity: read and write, nothing else signed
		expect(vouchesBy(A.hash).filter((p) => p.result.status === 'ok').map((p) => [p.row.kind, p.row.subject_hash, p.row.deleted_flag]).sort())
			.toEqual(SCOPES.map((s) => [kindOf(s), notes, false]).sort());
		expect(vouchPosts.every((p) => p.row.issuer_hash === A.hash && p.row.subject_hash === notes)).toBe(true);
		await waitFor(async () => expect(await access(A)).toBe('open'));
		expect((await listNotice()).exists()).toBe(false);
		const { pendingEntries } = A.app.outbox;
		await waitFor(async () => expect((await pendingEntries(A.hash)).filter((e: { approvalHeld?: unknown }) => e.approvalHeld)).toEqual([]));
	}, 90_000);

	it('while the account itself is not approved it says so and signs nothing; approved, the notes go', async () => {
		await register(A);
		const { messageId } = await noteMessageUnderGate(A);
		await waitFor(async () => expect(await access(A)).toBe('account_waits'));
		expect((await listNotice()).text()).toContain('until the server\'s owner approves your account');
		expect(vouchesBy(A.hash)).toEqual([]);
		expect(server.table('dialog_messages').get(messageId)).toBeUndefined();

		ownerVouchesFor(A.hash);
		(await import('@/lib/notes/notesAccess')).retryNotesAccess();
		await waitFor(() => expect(server.table('dialog_messages').get(messageId)).toBeTruthy());
		await waitFor(async () => expect(await access(A)).toBe('open'));
	}, 90_000);

	it('an account at the owner\'s maximum chain depth is told its notes cannot go there, and they stay held', async () => {
		await register(A);
		ownerVouchesFor(A.hash);
		maxDepth = 1; // the account at distance 1, its notes identity at 2
		const { messageId } = await noteMessageUnderGate(A);
		const notes = await notesHash();
		await waitFor(async () => expect(await access(A)).toBe('too_deep'));
		expect((await listNotice()).text()).toContain('does not take notes from your account');
		expect(vouchesBy(A.hash).filter((p) => p.result.status === 'ok').map((p) => p.row.subject_hash)).toEqual([notes, notes]);
		expect(server.table('dialog_messages').get(messageId)).toBeUndefined();
		const { pendingEntries, quarantinedEntries } = A.app.outbox;
		expect(await quarantinedEntries(A.hash)).toEqual([]);
		expect((await pendingEntries(A.hash)).some((e: { approvalHeld?: unknown }) => e.approvalHeld)).toBe(true);
	}, 90_000);
});
