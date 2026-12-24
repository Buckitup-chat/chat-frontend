// @vitest-environment jsdom
// The Notes screens (Menu_Notes.vue, Page_Chat.vue in note mode) over the real
// app: the list, its search, a new note, a note opened as a chat with
// yourself — text only, written by the notes identity, with none of a
// contact's actions — renaming and deleting it, an unnamed (recovered) note
// read and deleted, and this account's own note identities kept out of the
// people it can chat with.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { fromBase64 } from '@buckitup/pq-client/signature';
import { deriveRootSlotUuid } from '@buckitup/pq-client/slotId';
import { accountNotes } from '@buckitup/pq-client/notes';
import { noteDialogContext } from '@buckitup/pq-client/noteDialog';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import { installChunkEndpoint } from './helpers/chunkEndpoint';

const { server, net, register, stopAll, newClient } = harness;

const nav = vi.hoisted(() => ({
	route: { name: 'notes', params: {} as Record<string, string>, query: {} as Record<string, string> },
	pushed: [] as unknown[],
	replaced: [] as unknown[],
}));

vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('vue-router', () => ({
	useRoute: () => nav.route,
	useRouter: () => ({ push: async (to: unknown) => { nav.pushed.push(to); }, replace: async (to: unknown) => { nav.replaced.push(to); } }),
}));

const OWNER = 'u_' + 'e'.repeat(128);
let deviceAdmin: string | null = OWNER;
const waitFor = (check: () => unknown, timeout = 20_000) => vi.waitFor(check, { timeout, interval: 100 });

/** What the screens ask through $swal, and the answer each gets. */
let swalAnswer: (opts: Record<string, unknown>) => { isConfirmed?: boolean; value?: unknown } = () => ({});
const swalCalls: Record<string, unknown>[] = [];
const swal = { fire: async (opts: Record<string, unknown>) => { swalCalls.push(opts); return swalAnswer(opts); } };

const mounted: VueWrapper[] = [];
const mountScreen = async (component: unknown) => {
	const wrapper = mount(component as never, {
		global: {
			provide: { $swal: swal, $route: nav.route, $router: { push: async (to: unknown) => { nav.pushed.push(to); } } },
			stubs: { Avatar: true, TransferPanel: true, FileStateModal: true, EditHistoryModal: true, CheckpointDiffModal: true },
		},
	});
	mounted.push(wrapper);
	await flushPromises();
	return wrapper;
};
const notesList = async () => mountScreen((await import('@/views/menu/views/Menu_Notes.vue')).default);
const chatScreen = async () => mountScreen((await import('@/views/chats/Page_Chat.vue')).default);

const notesStore = async () => {
	const store = (await import('@/store/notes.store')).useNotesStore();
	await waitFor(() => expect(store.state.kind).toBe('listed'));
	return store;
};
const notesOf = async () => {
	const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
	const keys = await EncryptionManagerPQ.getInstance().exportVaultKeys();
	return { keys, notes: accountNotes({ signSkey: fromBase64(keys.sign_skey), cryptSkey: fromBase64(keys.crypt_skey) }) };
};
const rowTitles = (w: VueWrapper, selector: string) => w.findAll(selector).map((r) => r.find('._name').text());
const bubbles = (w: VueWrapper) => w.findAll('.message-wrapper');

const draftInput = (w: VueWrapper) => w.find('.chat-footer input[type="text"]').element as HTMLInputElement;
const openNote = (noteId: string) => {
	nav.route.name = 'note';
	nav.route.params = { noteId };
};

// jsdom's File reads no bytes back: arrayBuffer is the browser's.
const fileOf = (name: string, type: string, text: string) => {
	const bytes = new TextEncoder().encode(text);
	return Object.assign(new File([bytes], name, { type, lastModified: 1_700_000_000_000 }), { arrayBuffer: async () => bytes.buffer });
};
const blobText = (blob: Blob) => new Promise<string>((resolve) => {
	const reader = new FileReader();
	reader.onload = () => resolve(String(reader.result));
	reader.readAsText(blob);
});
/** The rows of a note's dialog on the server. */
const noteRows = (dialogHash: string) => [...server.table('dialog_messages').values()].filter((r) => r.dialog_hash === dialogHash);

/** The notes list loses every entry, as another device's write would: each note is found unnamed. */
const loseNotesList = async () => {
	const { keys } = await notesOf();
	const { _getStorageJsonCodecForTests } = await import('@/lib/data/storageIntent');
	const { putStorageRow } = await import('@/lib/data/userStorage');
	const codec = _getStorageJsonCodecForTests()!;
	const rowOf = (uuid: string) => server.table('user_storage').get(`${A.hash}|${uuid}`) as { value_b64?: string } | undefined;
	const root = await codec.decrypt(rowOf(deriveRootSlotUuid(fromBase64(keys.crypt_skey)))!.value_b64!);
	const uuid = (root.slots as Record<string, string>).notes;
	const { valueB64 } = await codec.encrypt({ notes: {} });
	await putStorageRow({ userHash: A.hash, uuid, valueB64, hashB64: null, signSkey: fromBase64(keys.sign_skey) });
};

const send = async (w: VueWrapper, text: string) => {
	await w.find('.chat-footer input[type="text"]').setValue(text);
	await w.find('.chat-footer form').trigger('submit');
};

let A: Client;
beforeEach(() => {
	server.reset();
	net.mode = 'online';
	nav.route.name = 'notes';
	nav.route.params = {};
	nav.route.query = {};
	nav.pushed.length = 0;
	nav.replaced.length = 0;
	deviceAdmin = OWNER;
	swalCalls.length = 0;
	swalAnswer = () => ({});
	server.route = (url) => {
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: deviceAdmin ? { user_hash: deviceAdmin } : null });
		const where = /\/shapes\?table=user_cards&where=([^&]+)/.exec(url)?.[1];
		if (!where) return undefined;
		const hash = /user_hash='([^']+)'/.exec(decodeURIComponent(where))?.[1];
		const row = hash ? server.table('user_cards').get(hash) : undefined;
		return Response.json([...(row ? [{ key: hash, value: row, headers: { operation: 'insert' } }] : []), { headers: { control: 'up-to-date' } }]);
	};
	A = newClient('Alice');
});
afterEach(() => {
	for (const w of mounted.splice(0)) w.unmount();
	stopAll();
});

describe('the notes list', () => {
	it('lists the notes, finds them by name, and opens a new one once named', async () => {
		await register(A);
		const store = await notesStore();
		await store.create('Groceries');
		await store.create('Ideas');
		const list = await notesList();
		await waitFor(() => expect(rowTitles(list, '._note').sort()).toEqual(['Groceries', 'Ideas']));

		await list.find('._search input').setValue('GROC');
		expect(rowTitles(list, '._note')).toEqual(['Groceries']);
		await list.find('._search input').setValue('nothing like it');
		expect(list.text()).toContain('No notes match your search');
		await list.find('._search input').setValue('');

		swalAnswer = (opts) => (opts.input === 'text' ? { isConfirmed: true, value: '  Trip  ' } : {});
		await list.find('button._new').trigger('click');
		await waitFor(() => expect(rowTitles(list, '._note').sort()).toEqual(['Groceries', 'Ideas', 'Trip']));
		const trip = store.notes.find((n) => n.name === 'Trip')!;
		await waitFor(() => expect(nav.pushed.at(-1)).toEqual({ name: 'note', params: { noteId: trip.id } }));
	}, 60_000);

	it('creates nothing when the person cancels the name', async () => {
		await register(A);
		const store = await notesStore();
		const list = await notesList();
		swalAnswer = () => ({ isConfirmed: false });
		await list.find('button._new').trigger('click');
		await flushPromises();
		expect(store.notes).toEqual([]);
		expect(nav.pushed).toEqual([]);
	}, 60_000);
});

describe('the notes entry', () => {
	it('a note\'s row opens the note', async () => {
		await register(A);
		const store = await notesStore();
		const { note } = await store.create('Groceries');
		const list = await notesList();
		await waitFor(() => expect(rowTitles(list, '._note')).toEqual(['Groceries']));
		await list.find('._note').trigger('click');
		await waitFor(() => expect(nav.pushed.at(-1)).toEqual({ name: 'note', params: { noteId: note.id } }));
	}, 60_000);

	it('the notes list leads back to Account', async () => {
		await register(A);
		await notesStore();
		const list = await notesList();
		await list.find('button._back').trigger('click');
		await waitFor(() => expect(nav.pushed.at(-1)).toEqual({ name: 'account_info' }));
	}, 60_000);
});

describe('the notes list, while this server has no owner', () => {
	it('says the notes are kept on this device', async () => {
		await register(A);
		await notesStore();
		const shown = await notesList();
		await flushPromises();
		expect(shown.find('._owner_wait').exists()).toBe(false);
		shown.unmount();

		// the notes identity's card waits for the server's first owner (derivedCard.ts)
		deviceAdmin = null;
		const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
		const em = EncryptionManagerPQ.getInstance();
		const { ensureDerivedCard } = await import('@/lib/notes/derivedCard');
		const { keys } = await notesOf();
		const handle = await ensureDerivedCard(em.derivedCard({ kind: 'notes' }), async () => fromBase64(keys.sign_skey));
		expect(typeof handle === 'string' ? handle : handle.held?.reason).toBe('awaiting_owner');

		const list = await notesList();
		await waitFor(() => expect(list.find('._owner_wait').text()).toContain('kept on this device until this server has an owner'));
	}, 60_000);
});

describe('unnamed notes that cannot be checked', () => {
	it('are said to be unavailable, not shown as none', async () => {
		await register(A);
		// a reload with the notes identity's keys never live
		server.freeze('dialog_keys', () => false);
		await harness.startApp(A);
		await A.app.store.login(A.hash);
		const store = await notesStore();
		await waitFor(() => expect(store.recoveredState).toMatchObject({ kind: 'unavailable' }), 20_000);
		const list = await notesList();
		expect(list.find('._unnamed_unavailable').text()).toContain('cannot be checked right now');
		expect(list.findAll('._unnamed').length).toBe(0);
		// a search is about the named notes: the notice steps aside
		await list.find('._search input').setValue('x');
		expect(list.find('._unnamed_unavailable').exists()).toBe(false);
	}, 90_000);
});

describe('a note opened', () => {
	it('is a chat with yourself: written by the notes identity, with none of a contact\'s actions, and no receipt', async () => {
		await register(A);
		const store = await notesStore();
		const { note } = await store.create('Diary');
		nav.route.name = 'note';
		nav.route.params = { noteId: note.id };
		// the screen asks for no receipt at all in a note, not merely one the engine refuses
		const receipts = vi.spyOn(A.app.$dialogs, 'sendDeliveredReceipt');
		const reads = vi.spyOn(A.app.$dialogs, 'sendReadReceipt');
		const chat = await chatScreen();
		await waitFor(() => expect(chat.find('.chat-header').text()).toContain('Diary'));

		// no checkpoint, guardian, photo or file actions; a notes tile, rename and delete instead
		expect(chat.find('.checkpoint-btn').exists()).toBe(false);
		expect(chat.find('.attach-btn').exists()).toBe(true);
		expect(chat.find('.avatar').exists()).toBe(false);
		expect(chat.find('.note-tile').exists()).toBe(true);
		expect(chat.findAll('.note-action').length).toBe(2);

		await send(chat, 'first thought');
		const { notes } = await notesOf();
		const ctx = noteDialogContext(notes, note.id);
		await waitFor(() => expect([...server.table('dialog_messages').values()].map((r) => [r.sender_hash, r.dialog_hash])).toEqual([[ctx.authorHash, ctx.dialogHash]]));
		expect(ctx.authorHash).not.toBe(A.hash);
		await waitFor(() => expect(bubbles(chat).length).toBe(1));
		// a message read from the server alone (no optimistic copy) is mine too: its author is the notes identity
		await A.app.$dialogs.sendMessage({ noteId: note.id } as never, 'second thought', () => {});
		await waitFor(() => expect(bubbles(chat).length).toBe(2));
		await waitFor(() => expect(bubbles(chat).map((b) => b.classes().includes('justify-content-end'))).toEqual([true, true]));

		// its message takes a reply, as any message does, but no reaction (the server refuses a reaction to one's own message)
		await chat.find('.message-bubble').trigger('contextmenu');
		await flushPromises();
		expect(chat.find('.context-menu').exists()).toBe(true);
		expect(chat.findAll('.context-menu-emoji').length).toBe(0);
		expect(chat.find('.context-menu').text()).toContain('Reply');
		expect(chat.find('.context-menu').text()).toContain('Copy text');
		expect(chat.find('.context-menu').text()).not.toContain('Confirm read');

		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(server.posts.filter((p) => p.relation === 'dialog_message_receipts' || p.relation === 'dialog_message_reactions')).toEqual([]);
		expect([receipts.mock.calls.length, reads.mock.calls.length]).toEqual([0, 0]);
	}, 60_000);

	it('takes a reply through the chat\'s quote: the reply quotes the note\'s own message', async () => {
		await register(A);
		const store = await notesStore();
		const { note } = await store.create('Plans');
		openNote(note.id);
		const chat = await chatScreen();
		await waitFor(() => expect(chat.find('.chat-header').text()).toContain('Plans'));
		await send(chat, 'the plan');
		const { notes } = await notesOf();
		const ctx = noteDialogContext(notes, note.id);
		await waitFor(() => expect([...server.table('dialog_messages').values()].filter((r) => r.sender_hash === ctx.authorHash)).toHaveLength(1));
		const original = [...server.table('dialog_messages').values()][0] as { message_id: string };
		await waitFor(() => expect(bubbles(chat).length).toBe(1));

		// Reply is offered once the message's signed revision is known, as in any chat
		const replyAction = async () => {
			await chat.find('.message-bubble').trigger('contextmenu');
			await flushPromises();
			return chat.findAll('.context-menu-action').find((b) => b.text().includes('Reply'));
		};
		await waitFor(async () => expect(await replyAction()).toBeTruthy());
		await (await replyAction())!.trigger('click');
		expect(chat.find('.reply-preview').exists()).toBe(true);
		await send(chat, 'agreed');

		await waitFor(() => expect([...server.table('dialog_messages').values()].filter((r) => r.sender_hash === ctx.authorHash)).toHaveLength(2));
		const row = [...server.table('dialog_messages').values()].find((r) => r.message_id !== original.message_id)!;
		const decrypted = await A.app.$dialogs.decryptMessageRow(row as never);
		expect(decrypted.parts.map((p: { kind: string }) => p.kind)).toEqual(['quote', 'text']);
		expect(decrypted.parts[0]).toMatchObject({ messageId: original.message_id, authorHash: ctx.authorHash });
	}, 60_000);

	it('is renamed and deleted from its header', async () => {
		await register(A);
		const store = await notesStore();
		const { note } = await store.create('Draft');
		nav.route.name = 'note';
		nav.route.params = { noteId: note.id };
		const chat = await chatScreen();
		await waitFor(() => expect(chat.find('.chat-header').text()).toContain('Draft'));

		swalAnswer = (opts) => (opts.input === 'text' ? { isConfirmed: true, value: 'Final' } : {});
		await chat.find('.note-action[aria-label="Rename note"]').trigger('click');
		await waitFor(() => expect(chat.find('.chat-header').text()).toContain('Final'));
		expect(swalCalls.at(-1)).toMatchObject({ inputValue: 'Draft' });

		swalAnswer = (opts) => ({ isConfirmed: opts.icon === 'warning' });
		await chat.find('.note-action[aria-label="Delete note"]').trigger('click');
		await waitFor(() => expect(nav.pushed.at(-1)).toEqual({ name: 'notes' }));
		await waitFor(() => expect(store.notes.map((n) => n.id)).not.toContain(note.id));
	}, 60_000);

	it('an unnamed note is read, not written to, and can be deleted', async () => {
		await register(A);
		const store = await notesStore();
		const { note } = await store.create('Lost');
		const messageId = (await A.app.$dialogs.sendMessage({ noteId: note.id } as never, 'still here', () => {})) as unknown as string;
		await waitFor(() => expect(server.table('dialog_messages').get(messageId)).toBeTruthy());
		// the list loses its entry (another device): the note is found unnamed
		const { keys, notes } = await notesOf();
		const { _getStorageJsonCodecForTests } = await import('@/lib/data/storageIntent');
		const { putStorageRow } = await import('@/lib/data/userStorage');
		const codec = _getStorageJsonCodecForTests()!;
		const rowOf = (uuid: string) => server.table('user_storage').get(`${A.hash}|${uuid}`) as { value_b64?: string } | undefined;
		const root = await codec.decrypt(rowOf(deriveRootSlotUuid(fromBase64(keys.crypt_skey)))!.value_b64!);
		const uuid = (root.slots as Record<string, string>).notes;
		const { valueB64 } = await codec.encrypt({ notes: {} });
		await putStorageRow({ userHash: A.hash, uuid, valueB64, hashB64: null, signSkey: fromBase64(keys.sign_skey) });
		const ctx = noteDialogContext(notes, note.id);
		await waitFor(() => expect(store.recovered.map((n) => n.peerHash)).toEqual([ctx.peerHash]));

		const list = await notesList();
		await waitFor(() => expect(rowTitles(list, '._unnamed')).toEqual(['Unnamed note']));

		nav.route.name = 'note_unnamed';
		nav.route.params = { peerHash: ctx.peerHash };
		const chat = await chatScreen();
		await waitFor(() => expect(chat.find('.chat-header').text()).toContain('Unnamed note'));
		await waitFor(() => expect(chat.text()).toContain('still here'));
		expect(chat.find('.chat-footer').exists()).toBe(false);
		expect(chat.find('.note-action[aria-label="Rename note"]').exists()).toBe(false);

		swalAnswer = (opts) => ({ isConfirmed: opts.icon === 'warning' });
		await chat.find('.note-action[aria-label="Delete note"]').trigger('click');
		await waitFor(() => expect(server.table('dialog_keys').get(`${ctx.dialogHash}|${ctx.authorHash}`)?.deleted_flag).toBe(true), 30_000);
		expect(server.table('dialog_messages').get(messageId)?.deleted_flag).toBe(true);
	}, 90_000);
});

describe('attachments in a note', () => {
	it('are offered in a named note: a file dropped or pasted there is queued for the note by its id', async () => {
		await register(A);
		const store = await notesStore();
		const { note } = await store.create('Plans');
		openNote(note.id);
		const { useTransfersStore } = await import('@/store/transfers.store');
		const enqueue = vi.spyOn(useTransfersStore(), 'enqueueBatch').mockResolvedValue('batch_test');
		const chat = await chatScreen();
		await waitFor(() => expect(chat.find('.chat-header').text()).toContain('Plans'));
		expect(chat.find('.attach-btn').exists()).toBe(true);

		const file = new File(['plan'], 'plan.txt', { type: 'text/plain' });
		await chat.find('.chat-window').trigger('drop', { dataTransfer: { types: ['Files'], files: [file], items: [{ kind: 'file' }] } });
		await flushPromises();
		await waitFor(() => expect(enqueue).toHaveBeenCalled());
		expect(enqueue.mock.calls.every(([target]) => JSON.stringify(target) === JSON.stringify({ noteId: note.id }))).toBe(true);
	}, 60_000);

	it('a file pasted into a named note is uploaded and sent to that note, and no other', async () => {
		const endpoint = installChunkEndpoint(server);
		await register(A);
		const store = await notesStore();
		const { note: other } = await store.create('Other');
		const { note } = await store.create('Plans');
		const { useTransfersStore } = await import('@/store/transfers.store');
		await useTransfersStore().signedIn(A.hash);
		openNote(note.id);
		const chat = await chatScreen();
		await waitFor(() => expect(chat.find('.chat-header').text()).toContain('Plans'));

		const file = fileOf('pasted.txt', 'text/plain', 'pasted into the note');
		await chat.find('.chat-footer input[type="text"]').trigger('paste', { clipboardData: { files: [file], types: ['Files'] } });
		const { notes } = await notesOf();
		const ctx = noteDialogContext(notes, note.id);
		await waitFor(() => expect(noteRows(ctx.dialogHash)).toHaveLength(1), 30_000);
		expect(noteRows(noteDialogContext(notes, other.id).dialogHash)).toEqual([]);
		expect(endpoint.manifestPosts.map((p) => [p.row.uploader_hash, p.status])).toEqual([[ctx.authorHash, 'ok']]);
		const opened = await A.app.$dialogs.decryptMessageRow(noteRows(ctx.dialogHash)[0]);
		expect(opened.parts.find((p: { kind: string }) => p.kind === 'file')).toMatchObject({ name: 'pasted.txt', uploaderHash: ctx.authorHash });
	}, 60_000);

	it('an unnamed note opens the file it already carries, and offers no composer and no upload', async () => {
		const endpoint = installChunkEndpoint(server);
		await register(A);
		const store = await notesStore();
		const { note } = await store.create('Lost');
		const { useTransfersStore } = await import('@/store/transfers.store');
		const transfers = useTransfersStore();
		await transfers.signedIn(A.hash);
		await transfers.enqueueBatch({ noteId: note.id }, [fileOf('kept.pdf', 'application/pdf', 'kept before the list was lost')], 'kept');
		const { notes } = await notesOf();
		const ctx = noteDialogContext(notes, note.id);
		await waitFor(() => expect(noteRows(ctx.dialogHash)).toHaveLength(1), 30_000);

		await loseNotesList();
		await waitFor(() => expect(store.recovered.map((n) => n.peerHash)).toEqual([ctx.peerHash]));
		nav.route.name = 'note_unnamed';
		nav.route.params = { peerHash: ctx.peerHash };
		const enqueue = vi.spyOn(transfers, 'enqueueBatch');
		const chat = await chatScreen();
		await waitFor(() => expect(chat.find('.chat-header').text()).toContain('Unnamed note'));
		await waitFor(() => expect(chat.find('.msg-file-name').exists()).toBe(true));
		expect(chat.find('.msg-file-name').text()).toBe('kept.pdf');
		expect(chat.find('.chat-footer').exists()).toBe(false);
		expect(chat.find('.attach-btn').exists()).toBe(false);
		await chat.find('.chat-window').trigger('drop', { dataTransfer: { types: ['Files'], files: [fileOf('new.txt', 'text/plain', 'x')], items: [{ kind: 'file' }] } });

		// open it from the server, not from what the upload left on this device: verified
		// against the notes identity's manifest, decrypted to the bytes that were uploaded
		await (await import('@/lib/data/chunkCache')).clearChunkCache();
		const readsBefore = endpoint.reads.length;
		const saved: Blob[] = [];
		const urls = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
		URL.createObjectURL = (blob: Blob) => { saved.push(blob); return 'blob:kept'; };
		URL.revokeObjectURL = () => {};
		try {
			await chat.find('button.msg-file-action[title="Download and decrypt"]').trigger('click');
			await waitFor(() => expect(saved).toHaveLength(1), 20_000);
			expect(await blobText(saved[0])).toBe('kept before the list was lost');
			expect(endpoint.reads.slice(readsBefore).filter((r) => r.startsWith('file_chunk:')).length).toBeGreaterThan(0);
		} finally {
			URL.createObjectURL = urls.create;
			URL.revokeObjectURL = urls.revoke;
		}
		expect(enqueue).not.toHaveBeenCalled();
		expect(endpoint.manifestPosts).toHaveLength(1);
	}, 90_000);

	it('the transfer queue takes a note by its id alone, never by one of its identities', async () => {
		await register(A);
		const store = await notesStore();
		const { note } = await store.create('Plans');
		const { notes } = await notesOf();
		const ctx = noteDialogContext(notes, note.id);
		const { useTransfersStore } = await import('@/store/transfers.store');
		const transfers = useTransfersStore();
		const file = new File(['plan'], 'plan.txt', { type: 'text/plain' });
		await expect(transfers.enqueueBatch('', [file])).rejects.toThrow(/contact's dialog or a named note/);
		// the note's identities are known here once the note is opened (noteDialogs.ts)
		A.app.$dialogs.getDialogIdentity({ noteId: note.id } as never);
		await expect(transfers.enqueueBatch(ctx.peerHash, [file])).rejects.toThrow(/contact's dialog or a named note/);
		await expect(transfers.enqueueBatch({ noteId: 'not-a-note-id' }, [file])).rejects.toThrow(/contact's dialog or a named note/);
		expect(transfers.items?.length ?? 0).toBe(0);
		expect(server.posts.filter((p) => String(p.relation) === 'files')).toEqual([]);
	}, 60_000);

	it('a note message carrying a file, from another client, is shown as the note\'s file', async () => {
		await register(A);
		const store = await notesStore();
		const { note } = await store.create('Plans');
		await A.app.$dialogs.sendMessage({ noteId: note.id } as never, 'first', () => {});
		const { notes } = await notesOf();
		const ctx = noteDialogContext(notes, note.id);
		await waitFor(() => expect(server.table('dialog_keys').get(`${ctx.dialogHash}|${ctx.authorHash}`)).toBeTruthy());

		// what a client writing note attachments would put on the server
		const { buildNoteMessageRow } = await import('@buckitup/pq-client/noteDialog');
		const { signRow } = await import('@buckitup/pq-client/rows');
		const part = { kind: 'file', name: 'scan.pdf', size: 4, mimeType: 'application/pdf', createdAt: 1_700_000_000, fileId: 'file_' + '1'.repeat(32), encSecretB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' };
		const row = await buildNoteMessageRow(ctx, { parts: [part] as never, refs: {}, ownerTimestamp: Math.floor(Date.now() / 1000) + 5 });
		server.apply('dialog_messages', 'insert', signRow('dialog_messages', row as never, notes.identity.signSkey) as never);

		openNote(note.id);
		const chat = await chatScreen();
		await waitFor(() => expect(chat.findAll('.msg-file').length).toBe(1));
		expect(chat.find('.msg-file').text()).toContain('scan.pdf');
		expect(chat.text()).not.toContain('not supported');
	}, 60_000);
});

describe('a note\'s unsent text', () => {
	it('is kept for that note alone, across leaving and coming back', async () => {
		await register(A);
		const store = await notesStore();
		const { note: first } = await store.create('First');
		const { note: second } = await store.create('Second');

		openNote(first.id);
		let chat = await chatScreen();
		await waitFor(() => expect(chat.find('.chat-header').text()).toContain('First'));
		const { notes } = await notesOf();
		const self = noteDialogContext(notes, first.id).authorHash;
		const { loadDraft } = await import('@/lib/data/drafts');
		// typed once the note's stored draft is read: the debounced save keeps it under this note
		await new Promise((resolve) => setTimeout(resolve, 500));
		await chat.find('.chat-footer input[type="text"]').setValue('half a thought');
		await waitFor(() => expect(loadDraft(self, `note:${first.id}`)).resolves.toMatchObject({ text: 'half a thought' }));
		chat.unmount();
		await flushPromises();

		openNote(second.id);
		chat = await chatScreen();
		await waitFor(() => expect(chat.find('.chat-header').text()).toContain('Second'));
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(draftInput(chat).value).toBe('');
		chat.unmount();
		await flushPromises();

		openNote(first.id);
		chat = await chatScreen();
		await waitFor(() => expect(draftInput(chat).value).toBe('half a thought'));
	}, 60_000);
});

describe('switching the account', () => {
	it('leaves an open note for the new account\'s notes', async () => {
		await register(A);
		const store = await notesStore();
		const { note } = await store.create('Mine');
		openNote(note.id);
		const chat = await chatScreen();
		await waitFor(() => expect(chat.find('.chat-header').text()).toContain('Mine'));
		expect(nav.replaced).toEqual([]);

		const { userPQStore } = await import('@/store/userPQ.store');
		const $userPQ = userPQStore() as unknown as { currentUserHash: string | null };
		const before = $userPQ.currentUserHash;
		$userPQ.currentUserHash = 'u_' + 'f'.repeat(128);
		try {
			await waitFor(() => expect(nav.replaced).toEqual([{ name: 'notes' }]));
		} finally {
			$userPQ.currentUserHash = before;
		}
	}, 60_000);
});

describe('the people to chat with', () => {
	it('leave out this account\'s own note identities', async () => {
		await register(A);
		const store = await notesStore();
		const { note } = await store.create('Private');
		await A.app.$dialogs.sendMessage({ noteId: note.id } as never, 'publishes the note cards', () => {});
		const { notes } = await notesOf();
		const ctx = noteDialogContext(notes, note.id);
		await waitFor(() => expect([ctx.authorHash, ctx.peerHash].every((h) => server.table('user_cards').has(h))).toBe(true));

		const users = await mountScreen((await import('@/views/users/Users_List.vue')).default);
		const { userPQStore } = await import('@/store/userPQ.store');
		const listed = userPQStore().allNetworkUsers.map((u: { user_hash: string }) => u.user_hash);
		expect(listed).toEqual(expect.arrayContaining([ctx.authorHash, ctx.peerHash]));
		for (const identity of [ctx.authorHash, ctx.peerHash]) {
			expect(users.find(`[data-user-hash="${identity}"]`).exists()).toBe(false);
		}
	}, 60_000);

	it('leave out a deleted note\'s peer after a reload too: never listed, never a contact, never recovered', async () => {
		await register(A);
		const store = await notesStore();
		const { note } = await store.create('Gone');
		await A.app.$dialogs.sendMessage({ noteId: note.id } as never, 'publishes the note cards', () => {});
		const { notes } = await notesOf();
		const ctx = noteDialogContext(notes, note.id);
		await waitFor(() => expect([ctx.authorHash, ctx.peerHash].every((h) => server.table('user_cards').has(h))).toBe(true));
		await store.deleteNote(note.id);
		await waitFor(() => expect(store.deletions).toEqual({}));
		await waitFor(() => expect(server.table('dialog_keys').get(`${ctx.dialogHash}|${ctx.authorHash}`)?.deleted_flag).toBe(true));
		expect(store.notes.map((n) => n.id)).not.toContain(note.id);

		// a reload: nothing of this session's knowledge of the note is left
		await harness.startApp(A);
		await A.app.store.login(A.hash);
		const reloaded = await notesStore();
		await waitFor(() => expect(reloaded.recoveredState.kind).toBe('listed'));
		// a finished deletion is no recovered note
		expect(reloaded.recovered.map((n) => n.peerHash)).not.toContain(ctx.peerHash);
		// its peer is known as the account's own identity, from the notes identity's verified (deleted) key row
		const { isNoteIdentity } = await import('@/lib/data/noteDialogs');
		await waitFor(() => expect(isNoteIdentity(ctx.peerHash)).toBe(true));

		const users = await mountScreen((await import('@/views/users/Users_List.vue')).default);
		const { userPQStore } = await import('@/store/userPQ.store');
		await waitFor(() => expect(userPQStore().allNetworkUsers.map((u: { user_hash: string }) => u.user_hash)).toContain(ctx.peerHash));
		await flushPromises();
		expect(users.find(`[data-user-hash="${ctx.peerHash}"]`).exists()).toBe(false);

		const posts = server.posts.length;
		await expect(A.app.$dialogs.sendMessage(ctx.peerHash as never, 'to a deleted note as a contact', () => {})).rejects.toThrow(/not a contact/);
		expect(server.posts.slice(posts)).toEqual([]);
	}, 90_000);

	it('take only key rows the notes identity verifiably signed: a forged one hides no contact', async () => {
		const B = newClient('Bob');
		await register(B);
		await register(A);
		const store = await notesStore();
		await store.create('Real');
		const { notes } = await notesOf();
		// a row naming Bob as a peer of the notes identity, in their very dialog, but not signed by it
		const { dialogHash } = await import('@buckitup/pq-client/dialogs');
		const forged = {
			dialog_hash: dialogHash(notes.identity.userHash, B.hash), sender_hash: notes.identity.userHash, peer_hash: B.hash,
			peer_kem_wrap_key_b64: 'AAAA', peer_wrapped_msg_key_b64: 'AAAA', deleted_flag: true, owner_timestamp: 1_900_000_000, sign_b64: 'AAAA',
		};
		server.table('dialog_keys').set(`${forged.dialog_hash}|${forged.sender_hash}`, forged as never);
		await harness.startApp(A);
		await A.app.store.login(A.hash);
		const reloaded = await notesStore();
		await waitFor(() => expect(reloaded.recoveredState.kind).toBe('listed'));
		const { isNoteIdentity } = await import('@/lib/data/noteDialogs');
		expect(isNoteIdentity(notes.identity.userHash)).toBe(true);
		expect(isNoteIdentity(B.hash)).toBe(false);
	}, 90_000);
});

describe('a delivered receipt across a switch from a note to a contact\'s chat', () => {
	/** Receipts anywhere on their way out — queued in the outbox, refused there, or posted — that name `messageId`. */
	const receiptsFor = async (messageId: string) => {
		const { pendingEntries, quarantinedEntries } = A.app.outbox;
		type ReceiptMutation = { modified?: { message_id?: string }; changes?: { message_id?: string } };
		const entries = [...await pendingEntries(A.hash), ...await quarantinedEntries(A.hash)]
			.filter((e) => e.relation === 'dialog_message_receipts')
			.flatMap((e) => (e.mutations as ReceiptMutation[]).map((m) => (m.modified ?? m.changes)?.message_id));
		const posted = server.posts.filter((p) => String(p.relation) === 'dialog_message_receipts').map((p) => (p.row as { message_id?: string }).message_id);
		return [...entries, ...posted].filter((id) => id === messageId);
	};

	/**
	 * A's note with one message by the notes identity, and Bob, a contact
	 * whose message to A waits in their dialog. The route is reactive, as the
	 * app's is: a page reads the route that is current, not the one it opened on.
	 */
	const noteAndContact = async () => {
		const B = newClient('Bob');
		await register(B);
		await register(A);
		const fromBob = await (async () => {
			await harness.startApp(B);
			await B.app.store.login(B.hash);
			const id = (await B.app.$dialogs.sendMessage(A.hash, 'hello A', () => {})) as unknown as string;
			await waitFor(() => expect(server.table('dialog_messages').has(id)).toBe(true));
			await harness.startApp(A);
			await A.app.store.login(A.hash);
			return id;
		})();
		const store = await notesStore();
		const { note } = await store.create('Diary');
		const noteMessage = (await A.app.$dialogs.sendMessage({ noteId: note.id } as never, 'a line of mine', () => {})) as unknown as string;
		await waitFor(() => expect(server.table('dialog_messages').has(noteMessage)).toBe(true));
		const { reactive } = await import('vue');
		nav.route = reactive({ name: 'note', params: { noteId: note.id } as Record<string, string>, query: {} as Record<string, string> });
		return { B, note, noteMessage, fromBob };
	};

	/** Leaves the note for Bob's chat as the app does: the route moves, and the note's page is replaced by a new one. */
	const switchTo = async (noteChat: VueWrapper, B: Client) => {
		nav.route.name = 'chat';
		nav.route.params = { address: B.hash };
		noteChat.unmount();
		mounted.splice(mounted.indexOf(noteChat), 1);
		return chatScreen();
	};

	it('a note\'s message verified after the switch sends no receipt, and the contact\'s still gets one', async () => {
		const { B, noteMessage, fromBob } = await noteAndContact();
		const $dialogs = A.app.$dialogs;
		let release!: () => void;
		const paused = new Promise<void>((resolve) => { release = resolve; });
		let reached = false;
		const admit = $dialogs.admitMessageRow.bind($dialogs);
		vi.spyOn($dialogs, 'admitMessageRow').mockImplementation(async (row: { message_id: string }, ...rest: unknown[]) => {
			if (row.message_id === noteMessage) {
				reached = true;
				await paused;
			}
			return (admit as (...a: unknown[]) => unknown)(row, ...rest);
		});

		const noteChat = await chatScreen();
		await waitFor(() => expect(reached).toBe(true));
		await switchTo(noteChat, B);
		release();

		// the contact's chat sends its own receipt, as any chat does
		await waitFor(async () => expect(server.posts.some((p) => String(p.relation) === 'dialog_message_receipts' && (p.row as { message_id?: string }).message_id === fromBob)).toBe(true));
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(await receiptsFor(noteMessage)).toEqual([]);
	}, 90_000);

	it('a note\'s message the gate admits later, during the switch, sends no receipt either', async () => {
		const { B, note, noteMessage } = await noteAndContact();
		const $dialogs = A.app.$dialogs;
		// the note's message waits on the gate at first; a second one's verification is paused
		let admittedLater = false;
		const isAdmitted = $dialogs.isRowAdmitted.bind($dialogs) as (dialogHash: string, row: unknown) => boolean;
		vi.spyOn($dialogs, 'isRowAdmitted').mockImplementation(((dialogHash: string, row: { message_id?: string }) =>
			(row?.message_id === noteMessage ? admittedLater : isAdmitted(dialogHash, row))) as never);
		let release!: () => void;
		const paused = new Promise<void>((resolve) => { release = resolve; });
		let second = '';
		let reached = false;
		const admit = $dialogs.admitMessageRow.bind($dialogs);
		vi.spyOn($dialogs, 'admitMessageRow').mockImplementation(async (row: { message_id: string }, ...rest: unknown[]) => {
			if (row.message_id === noteMessage) return { status: 'waiting' };
			if (row.message_id === second) {
				reached = true;
				await paused;
			}
			return (admit as (...a: unknown[]) => unknown)(row, ...rest);
		});

		const noteChat = await chatScreen();
		await waitFor(() => expect(noteChat.findAll('.message-wrapper').length).toBe(1));
		second = (await $dialogs.sendMessage({ noteId: note.id } as never, 'and another', () => {})) as unknown as string;
		await waitFor(() => expect(reached).toBe(true));
		await switchTo(noteChat, B);
		admittedLater = true;
		release();

		await new Promise((resolve) => setTimeout(resolve, 1_500));
		expect(await receiptsFor(noteMessage)).toEqual([]);
		expect(await receiptsFor(second)).toEqual([]);
	}, 90_000);
});
