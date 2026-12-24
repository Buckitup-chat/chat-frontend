// The chunk endpoint and the file relations of chat, on top of the two-client
// server (twoClients.ts), held to what the backend checks:
// - PUT /file_chunk/:id/:i (FileChunkController.create): a file whose manifest
//   is another uploader's is refused (403), a deleted one too (410); the
//   chunk row's signature verifies under the card the server holds for
//   `x-uploader-hash`, so an uploader with no card there is refused (401);
//   the body hashes and measures as the headers say (422); a stored index is
//   never replaced (409).
// - a `files` ingest (Validation.file_allowed, file_validate,
//   file_pre_apply_insert): the request is proven by the uploader's card, the
//   manifest's signature verifies under it, and every chunk it lists is
//   stored, in order, under the signature it lists.
// - GET /file_chunk/:id/:i and one-shot reads of `files`, `file_chunks` and
//   `user_cards`, binary columns as unpadded base64 as Electric serves them.
// - trust mode, when `gated` (ElectricReadGate): a read of `files`,
//   `file_chunks` or a chunk carries a Bearer token of a session for its shape
//   (`file`, `file_chunk`), else 401 read_session_required; POST /read_session
//   opens one for a user whose card the server holds, on a proof by that card.
// Each read records its Authorization header, and each session the user it was
// opened for, for a test of whose session a read carried.
import { sha3_512 } from '@noble/hashes/sha3';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { chunkDataHash } from '@buckitup/pq-client/fileCrypto';
import { verifyRow } from '@buckitup/pq-client/rows';
import { fromBase64, toBase64, toBytes } from '@buckitup/pq-client/signature';
import type { Server } from './twoClients';

type Row = Record<string, unknown>;
type Init = Parameters<typeof fetch>[1];

export interface ManifestPost {
	row: Row;
	/** Whether the request's proof verified under the uploader's card. */
	proven: boolean;
	status: 'ok' | 'error';
	/** How many ingest rows the server had taken before this one (server.posts). */
	after: number;
}

export interface ChunkEndpoint {
	/** file_id → the stored manifest. */
	manifests: Map<string, Row>;
	manifestPosts: ManifestPost[];
	/** `${fileId}:${index}` → the stored encrypted bytes. */
	bytes: Map<string, Uint8Array>;
	/** `${fileId}:${index}` → the stored chunk row. */
	chunkRows: Map<string, Row>;
	/** Every PUT as `${fileId}:${index}:${status}`. */
	puts: string[];
	/** Every read as `${what}|${authorization}`. */
	reads: string[];
	/** The owner the device reports (device_identity); null for none. */
	admin: string | null;
	/** Trust mode: file reads need a read session for their shape. */
	gated: boolean;
	/** Bearer token → the session it names: whose, and for which shape. */
	sessions: Map<string, { userHash: string; shape: string }>;
}

const unpadded = (b64: string) => b64.replace(/=+$/, '');
const onWire = (row: Row): Row => Object.fromEntries(Object.entries(row).map(([k, v]) => {
	if (k === 'sign_b64' && typeof v === 'string') return [k, unpadded(v)];
	if (k === 'chunk_sign_hashes' && Array.isArray(v)) return [k, v.map((el) => unpadded(String(el)))];
	if (typeof v === 'boolean') return [k, v ? 't' : 'f'];
	if (typeof v === 'number') return [k, String(v)];
	return [k, v];
}));
const shape = (rows: Row[], key: (r: Row) => string) => Response.json([
	...rows.map((value) => ({ key: key(value), value: onWire(value), headers: { operation: 'insert' } })),
	{ headers: { control: 'up-to-date' } },
]);

const headerOf = (init: Init, name: string): string | null => new Headers(init?.headers).get(name);

const ERRORS: Record<number, string> = { 401: 'invalid signature', 403: 'uploader mismatch', 409: 'chunk exists', 410: 'file deleted', 422: 'body hash mismatch' };

/** Installs the endpoint as the server's route; `server.reset()` removes it. */
export const installChunkEndpoint = (server: Server, { admin = 'u_' + 'e'.repeat(128), gated = false }: { admin?: string | null; gated?: boolean } = {}): ChunkEndpoint => {
	const endpoint: ChunkEndpoint = { manifests: new Map(), manifestPosts: [], bytes: new Map(), chunkRows: new Map(), puts: [], reads: [], admin, gated, sessions: new Map() };
	const signHashOf = (row: Row) => toBase64(sha3_512(toBytes(String(row.sign_b64))));
	const cardKey = (hash: unknown) => (server.table('user_cards').get(String(hash)) as Row | undefined)?.sign_pkey as string | undefined;

	const acceptManifest = (type: string, row: Row, proven: boolean): 'ok' | 'error' => {
		const pkey = cardKey(row.uploader_hash);
		if (!proven || !pkey || verifyRow('files', row, pkey).status !== 'ok') return 'error';
		const stored = endpoint.manifests.get(String(row.file_id));
		if (type === 'insert' && stored) return stored.sign_b64 === row.sign_b64 ? 'ok' : 'error';
		if (row.deleted_flag !== true) {
			const listed = (row.chunk_sign_hashes as string[]) ?? [];
			const complete = listed.length === Number(row.chunk_count) && listed.every((hash, i) => {
				const chunk = endpoint.chunkRows.get(`${row.file_id}:${i}`);
				return !!chunk && chunk.uploader_hash === row.uploader_hash && signHashOf(chunk) === toBase64(fromBase64(hash));
			});
			if (!complete) return 'error';
		}
		endpoint.manifests.set(String(row.file_id), row);
		return 'ok';
	};

	const ingestFiles = (init: Init): Response => {
		const { auth, mutations } = JSON.parse(String(init!.body));
		const first = mutations[0]?.modified ?? mutations[0]?.changes ?? {};
		const pkey = cardKey(first.uploader_hash);
		let proven = false;
		try {
			proven = !!auth?.signature && !!pkey && ml_dsa87.verify(toBytes(auth.signature), new TextEncoder().encode('c'), toBytes(pkey));
		} catch { /* not proven */ }
		const results = mutations.map((m: { type: string; modified?: Row; changes?: Row }, index: number) => {
			const row = (m.modified ?? m.changes)!;
			const status = acceptManifest(m.type, row, proven);
			endpoint.manifestPosts.push({ row, proven, status, after: server.posts.length });
			return status === 'ok'
				? { index, status: 'ok', txid: 1_000_000 + endpoint.manifestPosts.length }
				: { index, status: 'error', error: 'validation_failed', details: { chunk_sign_hashes: ['refused'] } };
		});
		return Response.json({ results }, { status: results.some((r: { status: string }) => r.status !== 'ok') ? 422 : 200 });
	};

	const put = async (fileId: string, index: number, init: Init): Promise<number> => {
		const uploader = headerOf(init, 'x-uploader-hash') ?? '';
		const manifest = endpoint.manifests.get(fileId);
		if (manifest?.deleted_flag === true) return 410;
		if (manifest && manifest.uploader_hash !== uploader) return 403;
		const row: Row = {
			chunk_index: index,
			data_hash: headerOf(init, 'x-data-hash'),
			file_id: fileId,
			owner_timestamp: Number(headerOf(init, 'x-owner-timestamp')),
			size: Number(headerOf(init, 'x-size')),
			uploader_hash: uploader,
			sign_b64: headerOf(init, 'x-signature'),
		};
		const pkey = cardKey(uploader);
		if (!pkey || verifyRow('file_chunks', row, pkey).status !== 'ok') return 401;
		const body = new Uint8Array(await new Response(init!.body as ConstructorParameters<typeof Response>[0]).arrayBuffer());
		if (chunkDataHash(body) !== row.data_hash || body.length !== row.size) return 422;
		const key = `${fileId}:${index}`;
		if (endpoint.chunkRows.has(key)) return 409;
		endpoint.chunkRows.set(key, row);
		endpoint.bytes.set(key, body);
		return 200;
	};

	// Proven like an ingest: the signature over the challenge verifies under the user's card.
	const openSession = (init: Init): Response => {
		const { user_hash: userHash, shape, signature } = JSON.parse(String(init!.body));
		const pkey = cardKey(userHash);
		if (!pkey) return Response.json({ error: 'unknown_user' }, { status: 401 });
		let proven = false;
		try {
			proven = !!signature && ml_dsa87.verify(toBytes(signature), new TextEncoder().encode('c'), toBytes(pkey));
		} catch { /* not proven */ }
		if (!proven) return Response.json({ error: 'invalid_signature' }, { status: 401 });
		const token = `tok-${endpoint.sessions.size + 1}`;
		endpoint.sessions.set(token, { userHash, shape });
		return Response.json({ token, shape, expires_in: 300 });
	};
	const gate = (auth: string, shape: string): Response | null => {
		if (!endpoint.gated || endpoint.sessions.get(auth.replace(/^Bearer /, ''))?.shape === shape) return null;
		return Response.json({ error: 'read_session_required', shape }, { status: 401 });
	};

	server.route = async (url, init) => {
		const auth = headerOf(init, 'authorization') ?? '';
		if (url.endsWith('/device_identity')) return Response.json({ device_id: 'BK-001', admin: endpoint.admin ? { user_hash: endpoint.admin } : null });
		if (url.endsWith('/read_session') && init?.method === 'POST') return openSession(init);
		if (url.endsWith('/ingest_each') && JSON.parse(String(init?.body)).mutations?.[0]?.syncMetadata?.relation === 'files') return ingestFiles(init);
		const chunkPath = /\/file_chunk\/([^/?]+)\/(\d+)$/.exec(url);
		if (chunkPath && init?.method === 'PUT') {
			const [, fileId, index] = chunkPath;
			const status = await put(fileId, Number(index), init);
			endpoint.puts.push(`${fileId}:${index}:${status}`);
			return new Response(status === 200 ? '{"status":"ok"}' : JSON.stringify({ error: ERRORS[status] }), { status });
		}
		if (chunkPath) {
			endpoint.reads.push(`file_chunk:${chunkPath[1]}:${chunkPath[2]}|${auth}`);
			const refused = gate(auth, 'file_chunk');
			if (refused) return refused;
			const b = endpoint.bytes.get(`${chunkPath[1]}:${chunkPath[2]}`);
			return b ? new Response(b as unknown as ConstructorParameters<typeof Response>[0], { status: 200 }) : new Response(null, { status: 404 });
		}
		const table = /\/shapes\?table=(\w+)&/.exec(url)?.[1];
		if (!table) return undefined;
		const where = decodeURIComponent(/[?&]where=([^&]+)/.exec(url)?.[1] ?? '');
		endpoint.reads.push(`${table}|${auth}`);
		if (table === 'user_cards') {
			const hash = /user_hash='([^']+)'/.exec(where)?.[1];
			const row = hash ? server.table('user_cards').get(hash) : undefined;
			return shape(row ? [row as unknown as Row] : [], (r) => String(r.user_hash));
		}
		if (table === 'files' || table === 'file_chunks') {
			const refused = gate(auth, table === 'files' ? 'file' : 'file_chunk');
			if (refused) return refused;
		}
		const fileId = /file_id='([^']+)'/.exec(where)?.[1] ?? '';
		if (table === 'files') {
			const row = endpoint.manifests.get(fileId);
			return shape(row ? [row] : [], (r) => String(r.file_id));
		}
		if (table === 'file_chunks') {
			const rows = [...endpoint.chunkRows.entries()].filter(([k]) => k.startsWith(`${fileId}:`)).map(([, r]) => r);
			return shape(rows, (r) => `${r.file_id}|${r.chunk_index}`);
		}
		return undefined;
	};

	return endpoint;
};
