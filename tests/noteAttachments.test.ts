// @vitest-environment jsdom
// Attachments in a note (pq_notes_to_self.proposed.md § A note is a dialog:
// "files … as in any dialog"): the transfer queue uploads a note's files as
// the notes identity — chunks signed by it, the manifest proven by it — and
// the message that carries them is the note's. Another device of the account
// opens them under the same checks as any file: the manifest and chunks must
// be the message author's. The fake server holds chunk PUTs and manifests to
// the backend's own checks (helpers/chunkEndpoint.ts).
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { accountNotes } from '@buckitup/pq-client/notes';
import { noteDialogContext } from '@buckitup/pq-client/noteDialog';
import { verifyRow } from '@buckitup/pq-client/rows';
import { fromBase64 } from '@buckitup/pq-client/signature';
import * as harness from './helpers/twoClients';
import type { Client } from './helpers/twoClients';
import { installChunkEndpoint, type ChunkEndpoint } from './helpers/chunkEndpoint';

const { server, net, register, stopAll, newClient, startApp, proofIsValid } = harness;

vi.mock('@lo-fi/local-vault', async () => (await import('./helpers/twoClients')).vaultModule);
vi.mock('@lo-fi/local-vault/adapter/idb', () => ({}));
vi.mock('@lo-fi/local-data-lock', () => ({ removeLocalAccount: async () => {} }));
vi.mock('vue-router', async () => {
	const { route } = await import('./helpers/twoClients');
	return {
		useRoute: () => ({ params: { get address() { return route.peer; } }, query: {} }),
		useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
	};
});
// jsdom decodes no pictures: a preview stands in for what a browser computes.
vi.mock('@/lib/data/imageMeta', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/lib/data/imageMeta')>()),
	buildImagePreview: async () => ({ widthAspect: 4, heightAspect: 3, thumbHashB64: 'AAAA' }),
	buildVideoPreview: async () => ({ widthAspect: 16, heightAspect: 9, thumbHashB64: 'AAAA', durationSeconds: 3 }),
}));

const NOTE_ID = '00112233445566778899aabbccddeeff';
const NOTE = { noteId: NOTE_ID };

const notesOf = async () => {
	const { EncryptionManagerPQ } = await import('@/libs/EncryptionManagerPQ');
	const keys = await EncryptionManagerPQ.getInstance().exportVaultKeys();
	return accountNotes({ signSkey: fromBase64(keys.sign_skey), cryptSkey: fromBase64(keys.crypt_skey) });
};
const noteOf = async () => noteDialogContext(await notesOf(), NOTE_ID);

const bytesOf = (text: string) => new TextEncoder().encode(text);
// jsdom's File reads no bytes back: arrayBuffer is the browser's.
const fileOf = (name: string, type: string, text: string) => Object.assign(
	new File([bytesOf(text)], name, { type, lastModified: 1_700_000_000_000 }),
	{ arrayBuffer: async () => bytesOf(text).buffer },
);

const transfersOf = async () => (await import('@/store/transfers.store')).useTransfersStore();

/** The note's messages on the server, decrypted by `client` as the notes identity. */
const noteMessages = async (client: Client) => {
	const ctx = await noteOf();
	client.app.$dialogs.getDialogIdentity(NOTE);
	const rows = [...server.table('dialog_messages').values()].filter((r) => r.dialog_hash === ctx.dialogHash);
	return Promise.all(rows.map((r) => client.app.$dialogs.decryptMessageRow(r)));
};

let A: Client;
let endpoint: ChunkEndpoint;
beforeEach(() => {
	server.reset();
	net.mode = 'online';
	endpoint = installChunkEndpoint(server);
	A = newClient('Alice');
});
afterEach(() => stopAll());

describe('the first attachment in an empty named note', () => {
	it('is uploaded and sent by the notes identity, chunks before manifest before message, and opens on another device of the account', async () => {
		await register(A);
		const transfers = await transfersOf();
		await transfers.signedIn(A.hash);
		const doc = fileOf('plan.pdf', 'application/pdf', 'the plan, in full');
		const batchId = await transfers.enqueueBatch(NOTE, [doc], 'for later');

		const ctx = await noteOf();
		await vi.waitFor(async () => {
			const messages = await noteMessages(A);
			expect(messages.map((m) => m.text)).toHaveLength(1);
		}, { timeout: 30_000, interval: 200 });
		expect(batchId).toMatch(/^batch_/);

		// the uploader is the notes identity, everywhere: chunks signed by it, the manifest signed and proven by it
		const [manifest] = [...endpoint.manifests.values()];
		expect(manifest.uploader_hash).toBe(ctx.authorHash);
		expect(verifyRow('files', manifest, ctx.authorSignPkey())).toEqual({ status: 'ok' });
		expect(endpoint.manifestPosts.map((p) => [p.row.uploader_hash, p.proven, p.status])).toEqual([[ctx.authorHash, true, 'ok']]);
		expect(endpoint.chunkRows.size).toBeGreaterThan(0);
		expect([...endpoint.chunkRows.values()].every((r) => r.uploader_hash === ctx.authorHash)).toBe(true);
		expect(endpoint.puts.every((p) => p.endsWith(':200'))).toBe(true);
		expect(server.proofs.every(proofIsValid)).toBe(true);

		// the notes card before the first chunk; the manifest before the message
		const message = server.posts.findIndex((p) => p.relation === 'dialog_messages' && p.result.status === 'ok');
		expect(endpoint.manifestPosts[0].after).toBeLessThanOrEqual(message);
		expect(server.posts.slice(0, endpoint.manifestPosts[0].after).some((p) => p.relation === 'user_cards' && p.row.user_hash === ctx.authorHash)).toBe(true);

		const [opened] = await noteMessages(A);
		expect(opened).toMatchObject({ decrypted: true, isMine: true });
		const part = opened.parts.find((p: { kind: string }) => p.kind === 'file');
		expect(part).toMatchObject({ name: 'plan.pdf', mimeType: 'application/pdf', uploaderHash: ctx.authorHash });
		expect(opened.parts.find((p: { kind: string }) => p.kind === 'text')).toMatchObject({ text: 'for later' });

		// another device of the account: its own storage, the same keys
		const B = newClient('Alice, phone');
		B.vault = A.vault;
		B.hash = A.hash;
		await startApp(B);
		await B.app.store.login(A.hash);
		const [onPhone] = await noteMessages(B);
		const phonePart = onPhone.parts.find((p: { kind: string }) => p.kind === 'file');
		const bytes = await B.app.$dialogs.fetchFile(phonePart);
		expect(new TextDecoder().decode(bytes)).toBe('the plan, in full');
	}, 60_000);

	it('takes a photo, a video, an audio file and a document in one message under one caption', async () => {
		await register(A);
		const transfers = await transfersOf();
		await transfers.signedIn(A.hash);
		const files = [
			fileOf('beach.jpg', 'image/jpeg', 'jpeg bytes'),
			fileOf('clip.mp4', 'video/mp4', 'mp4 bytes'),
			fileOf('voice.mp3', 'audio/mpeg', 'mp3 bytes'),
			fileOf('notes.txt', 'text/plain', 'text bytes'),
		];
		await transfers.enqueueBatch(NOTE, files, 'trip');

		const ctx = await noteOf();
		let message: Awaited<ReturnType<typeof noteMessages>>[number] | undefined;
		await vi.waitFor(async () => {
			const messages = await noteMessages(A);
			expect(messages).toHaveLength(1);
			[message] = messages;
		}, { timeout: 30_000, interval: 200 });
		const attachments = message!.parts.filter((p: { kind: string }) => p.kind !== 'text');
		expect(attachments.map((p: { kind: string; name: string }) => [p.kind, p.name])).toEqual([
			['image', 'beach.jpg'], ['video', 'clip.mp4'], ['file', 'voice.mp3'], ['file', 'notes.txt'],
		]);
		expect(message!.parts.find((p: { kind: string }) => p.kind === 'text')).toMatchObject({ text: 'trip' });
		expect([...endpoint.manifests.values()].map((m) => m.uploader_hash)).toEqual(Array(4).fill(ctx.authorHash));
		expect(endpoint.manifestPosts.every((p) => p.proven && p.status === 'ok')).toBe(true);

		for (const [i, part] of attachments.entries()) {
			const bytes = await A.app.$dialogs.fetchFile(part);
			expect(new TextDecoder().decode(bytes)).toBe(['jpeg bytes', 'mp4 bytes', 'mp3 bytes', 'text bytes'][i]);
		}
	}, 60_000);
});

describe('a note\'s files on a server in trust mode', () => {
	/** The users the sessions a set of reads carried were opened for. */
	const sessionUsersOf = (reads: string[]) => [...new Set(reads.map((r) => endpoint.sessions.get(r.split('|')[1].replace(/^Bearer /, ''))?.userHash ?? 'none'))];

	it('are written and read under the notes identity\'s read sessions alone, on this device and another', async () => {
		endpoint.gated = true;
		await register(A);
		const transfers = await transfersOf();
		await transfers.signedIn(A.hash);
		await transfers.enqueueBatch(NOTE, [fileOf('plan.pdf', 'application/pdf', 'the plan, in full')], 'for later');
		const ctx = await noteOf();
		await vi.waitFor(async () => expect(await noteMessages(A)).toHaveLength(1), { timeout: 30_000, interval: 200 });

		const B = newClient('Alice, phone');
		B.vault = A.vault;
		B.hash = A.hash;
		await startApp(B);
		await B.app.store.login(A.hash);
		const readsBefore = endpoint.reads.length;
		const [onPhone] = await noteMessages(B);
		const part = onPhone.parts.find((p: { kind: string }) => p.kind === 'file');
		expect(new TextDecoder().decode(await B.app.$dialogs.fetchFile(part))).toBe('the plan, in full');

		const fileReads = endpoint.reads.filter((r) => /^(files|file_chunks|file_chunk:)/.test(r));
		const admitted = fileReads.filter((r) => endpoint.sessions.has(r.split('|')[1].replace(/^Bearer /, '')));
		expect(endpoint.reads.slice(readsBefore).some((r) => r.startsWith('file_chunk:'))).toBe(true);
		expect(admitted.length).toBeGreaterThan(0);
		expect(sessionUsersOf(admitted)).toEqual([ctx.authorHash]);
		expect([...endpoint.sessions.values()].filter((s) => s.shape === 'file' || s.shape === 'file_chunk').every((s) => s.userHash === ctx.authorHash)).toBe(true);
	}, 60_000);

	it('a note\'s video renews its worker\'s chunk token from the notes identity\'s session', async () => {
		endpoint.gated = true;
		await register(A);
		const transfers = await transfersOf();
		await transfers.signedIn(A.hash);
		await transfers.enqueueBatch(NOTE, [fileOf('clip.mp4', 'video/mp4', 'mp4 bytes')], '');
		const ctx = await noteOf();
		let message: Awaited<ReturnType<typeof noteMessages>>[number] | undefined;
		await vi.waitFor(async () => {
			[message] = await noteMessages(A);
			expect(message).toBeTruthy();
		}, { timeout: 30_000, interval: 200 });
		const video = message!.parts.find((p: { kind: string }) => p.kind === 'video');
		expect(video).toMatchObject({ uploaderHash: ctx.authorHash });

		// a worker controls the page; what the page posts it is recorded
		const posted: Record<string, unknown>[] = [];
		const listeners: ((e: { data: unknown }) => void)[] = [];
		const serviceWorker = {
			controller: { postMessage: (m: Record<string, unknown>) => posted.push(m) },
			ready: Promise.resolve({}),
			getRegistration: async () => ({}),
			addEventListener: (type: string, fn: (e: { data: unknown }) => void) => { if (type === 'message') listeners.push(fn); },
		};
		Object.defineProperty(navigator, 'serviceWorker', { value: serviceWorker, configurable: true });
		Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
		try {
			await (await import('@/lib/data/chunkCache')).clearChunkCache();
			const { openVideo } = await import('@/lib/data/videoStream');
			const source = await openVideo(video, { owner: A.hash });
			expect(source.streaming).toBe(true);
			const registration = posted.find((m) => m.type === 'register')!;
			const registered = endpoint.sessions.get(String(registration.token));
			expect(registered).toEqual({ userHash: ctx.authorHash, shape: 'file_chunk' });

			// the worker's token is refused: it asks the page for a fresh one
			const opened = endpoint.sessions.size;
			for (const fn of listeners) fn({ data: { type: 'need-token', sessionId: registration.sessionId } });
			await vi.waitFor(() => expect(posted.some((m) => m.type === 'token')).toBe(true), { timeout: 10_000 });
			const renewed = posted.find((m) => m.type === 'token')!;
			expect(endpoint.sessions.size).toBe(opened + 1);
			expect(endpoint.sessions.get(String(renewed.token))).toEqual({ userHash: ctx.authorHash, shape: 'file_chunk' });
			expect(renewed.token).not.toBe(registration.token);
			source.release();
		} finally {
			Reflect.deleteProperty(navigator, 'serviceWorker');
			Reflect.deleteProperty(window, 'isSecureContext');
		}
	}, 60_000);
});

describe('a note\'s upload interrupted by a page reload', () => {
	it('comes back paused for the same note, and the same file finishes it: one manifest, one message', async () => {
		await register(A);
		let transfers = await transfersOf();
		await transfers.signedIn(A.hash);
		// the page dies while its first chunk is on the wire: that request never answers
		const route = server.route!;
		let held = 0;
		server.route = (url, init) => {
			if (init?.method === 'PUT' && /\/file_chunk\//.test(url) && held++ === 0) return new Promise<Response>(() => {});
			return route(url, init);
		};
		const doc = fileOf('plan.pdf', 'application/pdf', 'the plan, in full');
		await transfers.enqueueBatch(NOTE, [doc], 'for later');
		await vi.waitFor(() => expect(held).toBe(1), { timeout: 10_000 });

		// the reload: a fresh app over the same storage, signed in again
		await startApp(A);
		await A.app.store.login(A.hash);
		transfers = await transfersOf();
		await transfers.signedIn(A.hash);
		await vi.waitFor(() => expect(transfers.items.length).toBe(1), { timeout: 5_000 });
		const [row] = transfers.items as { id: string; status: string; target: string }[];
		expect(row).toMatchObject({ status: 'paused', target: `note:${NOTE_ID}` });
		expect(endpoint.manifestPosts).toEqual([]);
		expect(await noteMessages(A)).toEqual([]);

		expect(await transfers.repick(row.id, doc)).toBe(true);
		await vi.waitFor(async () => expect(await noteMessages(A)).toHaveLength(1), { timeout: 30_000, interval: 200 });
		await new Promise((resolve) => setTimeout(resolve, 500));

		const ctx = await noteOf();
		expect(await noteMessages(A)).toHaveLength(1);
		expect(endpoint.manifestPosts.map((p) => [p.row.uploader_hash, p.status])).toEqual([[ctx.authorHash, 'ok']]);
		const [message] = await noteMessages(A);
		expect(message.parts.find((p: { kind: string }) => p.kind === 'text')).toMatchObject({ text: 'for later' });
		const part = message.parts.find((p: { kind: string }) => p.kind === 'file');
		expect(new TextDecoder().decode(await A.app.$dialogs.fetchFile(part))).toBe('the plan, in full');
	}, 60_000);
});

describe('a note\'s upload across a change of account', () => {
	it('sends nothing as or to another account, and resumes once for its own: one manifest, one message', async () => {
		await register(A);
		const transfers = await transfersOf();
		await transfers.signedIn(A.hash);
		const doc = fileOf('plan.pdf', 'application/pdf', 'the plan, in full');
		await transfers.enqueueBatch(NOTE, [doc], 'for later');
		// another account signs in before the upload lands
		await transfers.signedIn('u_other');
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		const ctx = await noteOf();
		expect(endpoint.manifestPosts).toEqual([]);
		expect(await noteMessages(A)).toEqual([]);
		expect(transfers.items.length).toBe(0);

		// back to the account: the batch comes back paused, and the same file resumes it
		await transfers.signedIn(A.hash);
		await vi.waitFor(() => expect(transfers.items.length).toBe(1), { timeout: 5_000 });
		const [row] = transfers.items as { id: string; status: string }[];
		if (row.status === 'paused') expect(await transfers.repick(row.id, doc)).toBe(true);
		else transfers.start(row.id);
		await vi.waitFor(async () => expect(await noteMessages(A)).toHaveLength(1), { timeout: 30_000, interval: 200 });
		await new Promise((resolve) => setTimeout(resolve, 500));

		expect(await noteMessages(A)).toHaveLength(1);
		expect(endpoint.manifestPosts.filter((p) => p.status === 'ok').map((p) => p.row.uploader_hash)).toEqual([ctx.authorHash]);
		const [message] = await noteMessages(A);
		const part = message.parts.find((p: { kind: string }) => p.kind === 'file');
		expect(new TextDecoder().decode(await A.app.$dialogs.fetchFile(part))).toBe('the plan, in full');
	}, 60_000);
});
