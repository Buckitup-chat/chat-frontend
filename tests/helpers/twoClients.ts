import { IDBFactory } from 'fake-indexeddb';
import { vi, expect } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import type { Mock } from 'vitest';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { toBytes } from '@buckitup/pq-client/signature';
import { authorOf } from '@/lib/data/rowVerification';
import type {
	UserCardRow, UserStorageRow, DialogKeyRow, DialogMessageRow, DialogMessageVersionRow,
	DialogMessageReactionRow, DialogMessageReceiptRow, IngestRowResult,
} from '@buckitup/pq-client/types';

export type RowOf = {
	user_cards: UserCardRow;
	user_storage: UserStorageRow;
	dialog_keys: DialogKeyRow;
	dialog_messages: DialogMessageRow;
	dialog_messages_versions: DialogMessageVersionRow;
	dialog_message_reactions: DialogMessageReactionRow;
	dialog_message_receipts: DialogMessageReceiptRow;
};
export type Relation = keyof RowOf;
export type Row = RowOf[Relation];
export type ApplyResult = Omit<IngestRowResult, 'index'> & { permanent422?: boolean };
export type ServerPost = { relation: Relation; row: Row; result: ApplyResult };
/** One ingest request's proof of possession and the key the server checks it against: its rows' author's. */
export type ServerProof = { author: string; signature: string | null; signPkey: string | null };
type FetchArgs = Parameters<typeof fetch>;
export type RowListener = (relation: Relation, row: Row) => void;

export interface Server {
	tables: Map<Relation, Map<string, Row>>;
	posts: ServerPost[];
	proofs: ServerProof[];
	listeners: Set<RowListener>;
	held: Map<Relation, Set<string>>;
	/** Relations whose shapes show a copy taken at `freeze`, and never catch up until `thaw`. */
	frozen: Map<Relation, Map<string, Row>>;
	reject: ((relation: Relation, row: Row) => ApplyResult | null | undefined) | null;
	route: ((url: string, init?: FetchArgs[1]) => Promise<Response | undefined> | Response | undefined) | null;
	reset(): void;
	hold(relation: Relation): void;
	release(relation: Relation): void;
	// A persisted shape that is still connecting: its old rows are read, it is
	// neither live nor failed, and it catches up at `thaw`.
	/** `keep`: which rows the copy holds; all of them by default. */
	freeze(relation: Relation, keep?: (row: Row) => boolean): void;
	thaw(relation: Relation): void;
	isHidden(relation: Relation, row: Row): boolean;
	table<R extends Relation>(relation: R): Map<string, RowOf[R]>;
	apply(relation: Relation, type: string, row: Row): ApplyResult;
	fetch: Mock<(input: FetchArgs[0], init?: FetchArgs[1]) => Promise<Response>>;
}

export type NetMode = 'online' | 'offline' | 'offline-warm' | 'error-ready';

export type Vault = {
	id: string;
	get(k: string): Promise<unknown>;
	set(k: string, v: unknown): Promise<void>;
	clear(): Promise<void>;
	entries?(): Promise<Array<[string, unknown]>>;
	lock?(): void;
};
/**
 * A device's vault storage. `hold`, when set, runs before every raw write
 * or removal and may throw or never settle: a write stopped there, as a
 * closed tab or a crash stops it.
 */
export type VaultDisk = {
	vaults: Map<string, Vault>;
	raw: Map<string, unknown>;
	hold?: (op: 'set' | 'remove', key: string) => void | Promise<void>;
};

export type App = {
	store: ReturnType<typeof import('@/store/userPQ.store').userPQStore>;
	$dialogs: ReturnType<typeof import('@/store/dialogs.store').useDialogsStore>;
	outbox: typeof import('@/lib/data/outbox');
	wrapper: VueWrapper | null;
};
/** `passkey`: the device's authenticator (helpers/prfAuthenticator), for PRF-locked accounts. */
export type Client = { name: string; idb: IDBFactory; vault: VaultDisk; hash: string; app: App; passkey?: PrfPasskey };
type PrfPasskey = ReturnType<typeof import('./prfAuthenticator').prfAuthenticator>;

export type SwalCall = Record<string, unknown>;

export type ViewChange = { type: string; key: string; value: Row };
type ChangeListener = (changes: ViewChange[]) => void;
type UpToDateMatcher = { fn: (message: unknown) => boolean; resolve: (matched: boolean) => void };

type Globals = {
	net?: { mode: NetMode };
	server?: Server;
	reconnects?: Set<() => void>;
	vaultState?: { current: VaultDisk | null };
	route?: { peer: string };
	swal?: { calls: SwalCall[] };
	clients?: { active: Client | null };
};

export const PK: { [R in Relation]: (r: RowOf[R]) => string } = {
	user_cards: (r) => r.user_hash,
	user_storage: (r) => `${r.user_hash}|${r.uuid}`,
	dialog_keys: (r) => `${r.dialog_hash}|${r.sender_hash}`,
	dialog_messages: (r) => r.message_id,
	dialog_messages_versions: (r) => `${r.message_id}|${r.sign_hash}`,
	dialog_message_reactions: (r) => r.reaction_hash,
	dialog_message_receipts: (r) => r.receipt_hash,
};

const G = ((globalThis as { __twoClients?: Globals }).__twoClients ??= {});

export const net = (G.net ??= { mode: 'online' });

export const server = (G.server ??= {
	tables: new Map(),
	posts: [],
	proofs: [] as ServerProof[],
	listeners: new Set(),
	held: new Map(),
	frozen: new Map(),
	reject: null,
	route: null,
	reset() { this.tables = new Map(); this.posts = []; this.proofs = []; this.listeners = new Set(); this.held = new Map(); this.frozen = new Map(); this.reject = null; this.route = null; },
	hold(relation) { if (!this.held.has(relation)) this.held.set(relation, new Set()); },
	release(relation) {
		const keys = this.held.get(relation);
		this.held.delete(relation);
		for (const key of keys ?? []) {
			const row = this.table(relation).get(key);
			if (row) for (const l of this.listeners) l(relation, row);
		}
	},
	freeze(relation, keep = () => true) { this.frozen.set(relation, new Map([...this.table(relation)].filter(([, row]) => keep(row)))); },
	thaw(relation) {
		this.frozen.delete(relation);
		for (const r of [...reconnects]) r();
	},
	isHidden(relation, row) { return this.held.get(relation)?.has(PK[relation](row as never)) ?? false; },
	table(relation) {
		if (!this.tables.has(relation)) this.tables.set(relation, new Map());
		return this.tables.get(relation) as never;
	},
	apply(relation, type, row) {
		const table = this.table(relation);
		const key = PK[relation](row as never);
		const stored = table.get(key);
		let result: ApplyResult;
		const rejection = this.reject?.(relation, row);
		if (rejection) {
			result = rejection;
		} else if (type === 'insert' && stored) {
			result = { status: 'exists', conflicted: stored.sign_b64 !== row.sign_b64 };
		} else if (type === 'update' && stored && Number(row.owner_timestamp) <= Number(stored.owner_timestamp)) {
			result = { status: 'error', error: 'validation_failed', details: { owner_timestamp: ['timestamp not newer'] } };
		} else {
			const archived = relation === 'dialog_messages' && stored ? stored : null;
			if (archived) this.table('dialog_messages_versions').set(PK.dialog_messages_versions(archived as DialogMessageVersionRow), archived as DialogMessageVersionRow);
			table.set(key, row);
			result = { status: 'ok', txid: this.posts.length + 1 };
			if (archived) for (const l of this.listeners) l('dialog_messages_versions', archived);
		}
		this.posts.push({ relation, row, result });
		if (result.status === 'ok' && this.held.has(relation)) { this.held.get(relation)!.add(key); return result; }
		if (result.status === 'ok') for (const l of this.listeners) l(relation, row);
		return result;
	},
	fetch: vi.fn(async (input: FetchArgs[0], init?: FetchArgs[1]): Promise<Response> => {
		const url = String(input);
		if (net.mode === 'offline') throw new TypeError('Failed to fetch');
		const routed = await G.server?.route?.(url, init);
		if (routed) return routed;
		if (url.endsWith('/challenge')) return Response.json({ challenge: 'c', challenge_id: 'id' });
		if (!url.endsWith('/ingest_each')) throw new TypeError(`unexpected request ${url}`);
		const { auth, mutations } = JSON.parse(init!.body as string);
		server.proofs.push(proofOf(auth, mutations));
		const results: (ApplyResult & { index: number })[] = mutations.map((m: { syncMetadata: { relation: Relation }; type: string; modified?: Row; changes: Row }, index: number) => ({ index, ...server.apply(m.syncMetadata.relation, m.type, m.modified ?? m.changes) }));
		return Response.json({ results }, { status: results.some((r) => r.permanent422) ? 422 : 200 });
	}),
});

// The server proves a request against the author of its rows (chat:
// ingest_pop.ex): the card's own key for a card, the stored card's otherwise.
// Recorded here, verified only by a test that asks (proofIsValid).
function proofOf(auth: { signature?: string } | undefined, mutations: { syncMetadata: { relation: Relation }; type: string; modified?: Row; changes?: Row }[]): ServerProof {
	const first = mutations[0];
	const row = (first?.modified ?? first?.changes ?? {}) as Record<string, unknown>;
	const author = (first && authorOf(first.syncMetadata.relation, row)) ?? '';
	const card = first?.syncMetadata.relation === 'user_cards' ? row : server.table('user_cards').get(author) as Record<string, unknown> | undefined;
	return { author, signature: auth?.signature ?? null, signPkey: card?.sign_pkey ? String(card.sign_pkey) : null };
}

/** Whether the request's proof verifies under its author's key, as the server checks it. */
export const proofIsValid = (p: ServerProof): boolean => {
	try {
		return !!p.signature && !!p.signPkey && ml_dsa87.verify(toBytes(p.signature), new TextEncoder().encode('c'), toBytes(p.signPkey));
	} catch {
		return false;
	}
};

const reconnects = (G.reconnects ??= new Set());
export const goOnline = () => {
	net.mode = 'online';
	for (const r of [...reconnects]) r();
};

const view = (relation: Relation, scope: (r: Row) => boolean = () => true, report: () => void = () => {}) => {
	const listeners = new Set<ChangeListener>();
	const matchers = new Set<UpToDateMatcher>();
	const preloads = new Set<() => void>();
	let started = false;
	// Once a view has caught up, a frozen copy is a shape that falls behind,
	// not one still connecting: it is loaded, and stays live.
	let caughtUp = false;
	const start = () => {
		if (started) return;
		started = true;
		if (net.mode !== 'online') report();
	};
	const tableNow = () => server.frozen.get(relation) ?? server.table(relation);
	const connecting = () => server.frozen.has(relation);
	const rowsNow = () => [...tableNow().values()].filter((r) => scope(r) && !server.isHidden(relation, r));
	const hasRows = () => net.mode === 'online' || net.mode === 'offline-warm';
	const upToDate = () => {
		caughtUp = true;
		for (const m of [...matchers]) if (m.fn({ headers: { control: 'up-to-date' } })) { matchers.delete(m); m.resolve(true); }
		for (const p of [...preloads]) { preloads.delete(p); p(); }
	};
	server.listeners.add((rel, row) => {
		if (net.mode === 'online' && !connecting() && rel === relation && scope(row)) for (const cb of listeners) cb([{ type: 'insert', key: PK[relation](row as never), value: row }]);
	});
	reconnects.add(() => {
		for (const cb of listeners) cb(rowsNow().map((value) => ({ type: 'insert', key: PK[relation](value as never), value })));
		upToDate();
	});
	return {
		preload(): Promise<void> {
			start();
			if (net.mode === 'online' && (!connecting() || caughtUp)) {
				caughtUp = true;
				return Promise.resolve();
			}
			if (net.mode === 'error-ready') return Promise.resolve();
			return new Promise((resolve) => preloads.add(resolve));
		},
		get(key: string) {
			if (!hasRows()) return undefined;
			const row = tableNow().get(key);
			return row && scope(row) && !server.isHidden(relation, row) ? row : undefined;
		},
		get toArray() { return hasRows() ? rowsNow() : []; },
		subscribeChanges(cb: ChangeListener, opts?: { includeInitialState?: boolean }) {
			listeners.add(cb);
			start();
			if (opts?.includeInitialState && hasRows()) cb(this.toArray.map((value) => ({ type: 'insert', key: PK[relation](value as never), value })));
			return { unsubscribe: () => listeners.delete(cb) };
		},
		utils: {
			awaitMatch(fn: (message: unknown) => boolean, _timeout?: number): Promise<boolean> {
				if (net.mode === 'online' && !connecting() && fn({ headers: { control: 'up-to-date' } })) return Promise.resolve(true);
				return new Promise((resolve) => matchers.add({ fn, resolve }));
			},
		},
	};
};

export const DIALOG_TABLE = {
	keys: 'dialog_keys', messages: 'dialog_messages', versions: 'dialog_messages_versions',
	reactions: 'dialog_message_reactions', receipts: 'dialog_message_receipts',
} as const;
type DialogTableKey = keyof typeof DIALOG_TABLE;

export type View = ReturnType<typeof view>;
export type DialogViews = Record<DialogTableKey, View>;

export const createCollectionsModule = async () => {
	const { mirrorDialogTable } = await import('@/lib/data/dialogCache');
	const { mirrorUserCards } = await import('@/lib/data/userCardsCache');
	const { createShapeLink, registerShapeLink } = await import('@/lib/data/shapeLink');
	const userCardsLink = await import('@/lib/data/userCardsLink');
	const cards = view('user_cards', () => true, () => userCardsLink.reportUserCardsStreamError());
	registerShapeLink(cards, userCardsLink.userCardsShapeLink);
	mirrorUserCards(cards);
	const storage = new Map<string, View>();
	const dialogs = new Map<string, DialogViews>();
	const notesKeys = new Map<string, View>();
	const dialogFor = (dialogHash: string) => {
		if (!dialogs.has(dialogHash)) {
			const inDialog = (r: Row) => r.dialog_hash === dialogHash;
			const colls = {} as DialogViews;
			for (const [k, t] of Object.entries(DIALOG_TABLE) as [DialogTableKey, (typeof DIALOG_TABLE)[DialogTableKey]][]) {
				const link = createShapeLink();
				colls[k] = view(t, inDialog, () => link.report());
				registerShapeLink(colls[k], link);
			}
			for (const [k, t] of Object.entries(DIALOG_TABLE) as [DialogTableKey, (typeof DIALOG_TABLE)[DialogTableKey]][]) mirrorDialogTable(colls[k], t);
			dialogs.set(dialogHash, colls);
		}
		return dialogs.get(dialogHash)!;
	};
	return {
		getUserCardsCollection: () => cards,
		getUserStorageCollection: (userHash: string) => {
			if (!storage.has(userHash)) storage.set(userHash, view('user_storage', (r) => r.user_hash === userHash));
			return storage.get(userHash);
		},
		resetUserStorageCollection: () => {},
		getNotesKeysCollection: (notesHash: string) => {
			if (!notesKeys.has(notesHash)) {
				const link = createShapeLink();
				const coll = view('dialog_keys', (r) => r.sender_hash === notesHash, () => link.report());
				registerShapeLink(coll, link);
				notesKeys.set(notesHash, coll);
			}
			return notesKeys.get(notesHash)!;
		},
		getDialogCollections: dialogFor,
		withDialogCollections: async <T>(dialogHash: string, read: (colls: DialogViews) => T) => read(dialogFor(dialogHash)),
		isDialogWarm: () => true,
	};
};

export const vaultState = (G.vaultState ??= { current: null });
const memoryVault = (id: string): Vault => {
	const data = new Map<string, unknown>();
	return {
		id,
		async get(k) { return data.get(k); },
		async set(k, v) { data.set(k, v); },
		async clear() { data.clear(); },
		async entries() { return [...data]; },
		lock() {},
	};
};

export const vaultModule = {
	// A PRF vault (`useLockKey`) is made on first use of its id and refuses
	// another key afterwards, as local-vault's decryption does.
	connect: async ({ vaultID, addNewVault, keyOptions }: { vaultID: string; addNewVault?: boolean; keyOptions?: { useLockKey?: { privateKey: Uint8Array } } }) => {
		const disk = vaultState.current!;
		if (addNewVault) {
			const id = `vault-${disk.vaults.size + 1}`;
			disk.vaults.set(id, memoryVault(id));
			disk.raw.set(`local-vault-${id}`, { accountID: `account-${id}`, data: 'sealed' });
			return disk.vaults.get(id);
		}
		const lockKey = keyOptions?.useLockKey;
		if (lockKey) {
			const key = Array.from(lockKey.privateKey).join(',');
			const row = disk.raw.get(`local-vault-${vaultID}`) as { key?: string } | undefined;
			if (!row || !disk.vaults.has(vaultID)) {
				disk.vaults.set(vaultID, memoryVault(vaultID));
				disk.raw.set(`local-vault-${vaultID}`, { data: 'sealed', key });
			} else if (row.key !== key) {
				throw new Error('decryption failed');
			}
		}
		return disk.vaults.get(vaultID);
	},
	rawStorage: () => ({
		async get(k: string) { return vaultState.current!.raw.get(k); },
		async set(k: string, v: unknown) {
			const disk = vaultState.current!;
			await disk.hold?.('set', k);
			disk.raw.set(k, v);
		},
		async remove(k: string) {
			const disk = vaultState.current!;
			await disk.hold?.('remove', k);
			disk.raw.delete(k);
			if (k.startsWith('local-vault-')) disk.vaults.delete(k.slice('local-vault-'.length));
		},
		async keys() { return [...vaultState.current!.raw.keys()]; },
	}),
};

export const route = (G.route ??= { peer: '' });
export const swal = (G.swal ??= { calls: [] });

export const newClient = (name: string): Client => ({ name, idb: new IDBFactory(), vault: { vaults: new Map(), raw: new Map() }, hash: null as never, app: null as never });

const clients = (G.clients ??= { active: null });
export const startApp = async (client: Client) => {
	clients.active?.app?.wrapper?.unmount();
	clients.active?.app?.outbox?._setLeaderForTests(false);
	clients.active?.app?.outbox?.stopDrainLoop();
	if (clients.active?.app?.outbox) clients.active.app.outbox.stopLeaderElection();
	globalThis.indexedDB = client.idb;
	vaultState.current = client.vault;
	if (client.passkey) Object.defineProperty(globalThis.navigator, 'credentials', { value: client.passkey.credentials, configurable: true });
	vi.stubGlobal('fetch', server.fetch);
	server.listeners = new Set();
	reconnects.clear();
	vi.resetModules();
	vi.doMock('@/lib/data/collections', () => createCollectionsModule());
	const outbox = await import('@/lib/data/outbox');
	outbox._setLeaderForTests(true);
	const { userPQStore } = await import('@/store/userPQ.store');
	setActivePinia(createPinia());
	const store = userPQStore();
	await store.initialize();
	const { useDialogsStore } = await import('@/store/dialogs.store');
	client.app = { store, $dialogs: useDialogsStore(), outbox, wrapper: null };
	clients.active = client;
	return client.app;
};
export const register = async (client: Client, { lock = 'legacy' }: { lock?: 'legacy' | 'prf' } = {}) => {
	const { store } = await startApp(client);
	await store.registerNewUser({ name: client.name, lock } as never);
	client.hash = store.currentUserHash as unknown as string;
	return client.app;
};
export const signIn = async (client: Client) => {
	await client.app.store.logout();
	await client.app.store.login(client.hash);
};
export const openChat = async (client: Client, peer: Client) => {
	route.peer = peer.hash;
	const PageChat = (await import('@/views/chats/Page_Chat.vue')).default;
	client.app.wrapper = mount(PageChat, {
		global: {
			provide: { $swal: { fire: async (opts: SwalCall) => { swal.calls.push(opts); return {}; } } },
			stubs: { Avatar: true, TransferPanel: true, FileStateModal: true, EditHistoryModal: true, CheckpointDiffModal: true },
		},
	});
	return client.app.wrapper;
};
export const closeChat = (client: Client) => { client.app?.wrapper?.unmount(); if (client.app) client.app.wrapper = null; };
export const stopAll = () => {
	clients.active?.app?.wrapper?.unmount();
	clients.active?.app?.outbox?._setLeaderForTests(false);
	clients.active?.app?.outbox?.stopDrainLoop();
	clients.active?.app?.outbox?.stopLeaderElection();
	clients.active = null;
	vi.unstubAllGlobals();
};

export const feedOf = (wrapper: VueWrapper) => wrapper.findAll('.message-bubble').map((b) => ({
	id: b.attributes('data-msg-id'),
	text: b.find('.message-text').text(),
	waiting: b.find('.msg-unplaced-note').exists(),
	blocked: b.find('.msg-blocked-note').exists(),
}));
export const expectVerifiedFeed = (wrapper: VueWrapper, texts: string[]) => {
	const feed = feedOf(wrapper);
	expect(feed.map((e) => e.text)).toEqual(texts);
	expect(feed.filter((e) => e.waiting || e.blocked)).toEqual([]);
	expect(wrapper.text()).not.toContain('Message failed verification');
};
