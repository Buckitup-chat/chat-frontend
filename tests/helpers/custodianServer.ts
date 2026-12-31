// A server with a custodian node, as its owner's client meets it (chat repo:
// Chat.Recovery.Node, Custodian.Endorsement): the vouches it stores, the
// draft, the endorsement it checks for itself, and its node's state.
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { verifyRow } from '@buckitup/pq-client/rows';
import { toBase64, toBytes } from '@buckitup/pq-client/signature';
import { makeTestIdentity, signRow, type TestIdentity } from './signedFixtures';

export const DEVICE_ID = 'Server_test_node';
export const KEYS_SCOPE = `device.${DEVICE_ID}.storage.write.dialog_keys`;
export const MESSAGES_SCOPE = `device.${DEVICE_ID}.storage.write.dialog_messages`;
export const CONTRACT = '0x45907bd5636ccece1819fcd6433dec71c78f3bb3';

export const nodeKey = new Uint8Array(33).fill(7);
nodeKey[0] = 2;
export const NODE_ID = `n_${Buffer.from(sha3_256(nodeKey)).toString('hex').slice(0, 32)}`;
export const DIRECT = 'https://home.example/recovery/node';
export const via = (host: string, id = NODE_ID) => `https://${host}/recovery/via/${id}`;

export interface VouchRow { kind: string; issuer_hash: string; subject_hash: string; owner_timestamp: number; deleted_flag: boolean; sign_b64: string }
export interface Posted { operator: string; urls: string[]; issued_at: number; operator_sig: string }

export const bot: TestIdentity = makeTestIdentity(91, 'KeyWitnessBot');
const unpadded = (b64: string) => b64.replace(/=+$/, '');
const keyOf = (r: Pick<VouchRow, 'kind' | 'issuer_hash' | 'subject_hash'>) => `${r.kind}|${r.issuer_hash}|${r.subject_hash}`;
const covers = (wide: string, scope: string) => scope === wide || scope.startsWith(`${wide}.`);

/** `owner` is the account the server belongs to; its key checks what it signs. */
export const custodianServer = () => ({
	owner: null as { hash: string; signPkey: string } | null,
	vouches: new Map<string, VouchRow>(),
	/** Every request that changes something, in the order the server took them. */
	log: [] as string[],
	endorsements: [] as Posted[],
	current: null as Posted | null,
	draftChanges: {} as Record<string, unknown>,
	noNode: null as string | null,
	ingestDown: false,
	/** The draft gives no answer. */
	draftDown: false,
	/** Endorsements refused with `witness_not_vouched` while the vouches are on their way to the check. */
	vouchLag: 0,
	/** State reads the node still answers as running after its vouch is gone. */
	stopLag: 0,
	/** Health answers by gateway host. */
	gateways: {} as Record<string, () => Response>,

	store(author: TestIdentity, row: Omit<VouchRow, 'sign_b64'>) {
		this.vouches.set(keyOf(row), signRow(author, row as never) as unknown as VouchRow);
	},
	vouched(): boolean {
		const own = [...this.vouches.values()].filter((v) => v.issuer_hash === this.owner?.hash && v.subject_hash === bot.userHash);
		return [KEYS_SCOPE, MESSAGES_SCOPE].every((scope) => own.some((v) => !v.deleted_flag && covers(v.kind, scope))
			&& !own.some((v) => v.deleted_flag && covers(v.kind, scope)));
	},
	reason(): string | null {
		return !this.current ? 'not_endorsed' : this.vouched() || this.stopLag-- > 0 ? null : 'witness_not_vouched';
	},
	endorse(e: Posted): Response {
		const refuse = (status: number, error: string) => Response.json({ error }, { status });
		if (e.operator !== this.owner?.hash) return refuse(403, 'not_owner');
		if (this.current && e.issued_at <= this.current.issued_at) return refuse(409, 'not_newer');
		// Written out here, so that a client that signs other bytes fails
		const signed = `buckitup/recovery-node/v1\n${NODE_ID}\n${e.urls.join(' ')}\neip155:10\n${CONTRACT}\n${e.operator}\n${e.issued_at}`;
		if (!ml_dsa87.verify(toBytes(e.operator_sig), new TextEncoder().encode(signed), toBytes(this.owner.signPkey))) return refuse(403, 'bad_signature');
		if (this.vouchLag > 0 || !this.vouched()) {
			this.vouchLag--;
			return refuse(403, 'witness_not_vouched');
		}
		this.current = e;
		this.endorsements.push(e);
		this.log.push('endorse');
		return Response.json({ status: 'endorsed' });
	},
	ingest(mutations: { type: string; modified?: VouchRow; original?: VouchRow; changes?: Partial<VouchRow> }[]): Response {
		if (this.ingestDown) return new Response('unavailable', { status: 503 });
		const results = mutations.map((m, index) => {
			const row = m.type === 'insert' ? m.modified! : { ...this.vouches.get(keyOf(m.original!))!, ...m.changes };
			const stored = this.vouches.get(keyOf(row));
			if (verifyRow('vouch_tokens', row as never, this.owner!.signPkey).status !== 'ok') return { index, status: 'error', error: 'validation_failed', details: { sign_b64: ['invalid signature'] } };
			if (m.type === 'insert' && stored) return { index, status: 'exists', conflicted: true };
			if (stored && row.owner_timestamp <= stored.owner_timestamp) return { index, status: 'error', error: 'validation_failed', details: { owner_timestamp: ['timestamp not newer'] } };
			this.vouches.set(keyOf(row), row);
			this.log.push(`${row.deleted_flag ? 'revoke' : 'vouch'} ${row.kind.split('.').pop()}`);
			return { index, status: 'ok' };
		});
		return Response.json({ results }, { status: results.some((r) => r.status === 'error') ? 422 : 200 });
	},
	route(url: string, init?: RequestInit): Response | undefined {
		const u = new URL(url, 'http://localhost');
		if (u.pathname.endsWith('/device_identity')) {
			return Response.json({ device_id: DEVICE_ID, admin: this.owner && { user_hash: this.owner.hash, sign_pkey: this.owner.signPkey }, sync_bot: null });
		}
		if (u.pathname.endsWith('/shapes') && u.searchParams.get('table') === 'vouch_tokens') {
			const wanted = [...(u.searchParams.get('where') ?? '').matchAll(/(\w+)='([^']*)'/g)].map(([, column, value]) => [column, value] as const);
			const rows = [...this.vouches.values()].filter((r) => wanted.every(([column, value]) => String(r[column as keyof VouchRow]) === value));
			return Response.json([
				...rows.map((r) => ({
					headers: { operation: 'insert' },
					key: keyOf(r),
					value: { ...r, owner_timestamp: String(r.owner_timestamp), deleted_flag: String(r.deleted_flag), sign_b64: unpadded(r.sign_b64) },
				})),
				{ headers: { control: 'up-to-date' } },
			]);
		}
		if (u.pathname.endsWith('/ingest_each')) {
			const { mutations } = JSON.parse(init!.body as string);
			return mutations.every((m: any) => m.syncMetadata.relation === 'vouch_tokens') ? this.ingest(mutations) : undefined;
		}
		const gateway = this.gateways[u.host];
		if (gateway && u.pathname.includes('/recovery/via/')) return gateway();
		if (!u.pathname.startsWith('/recovery/node/')) return undefined;
		if (this.noNode) return Response.json({ error: 'not_running', reason: this.noNode }, { status: 503 });
		if (u.pathname.endsWith('/endorsement/draft')) {
			if (this.draftDown) return new Response('unavailable', { status: 502 });
			return Response.json({
				id: NODE_ID, chain: 'eip155:10', contract: CONTRACT, node_pubkey: Buffer.from(nodeKey).toString('hex'), device_id: DEVICE_ID,
				current: this.current && { operator: this.current.operator, urls: this.current.urls, issued_at: this.current.issued_at },
				url_candidates: [DIRECT, via('one.example')],
				key_witness_bot: { user_hash: bot.userHash, sign_pkey: unpadded(toBase64(toBytes(bot.signPkeyB64))) },
				...this.draftChanges,
			});
		}
		if (u.pathname.endsWith('/endorsement')) return this.endorse(JSON.parse(init!.body as string));
		const reason = this.reason();
		if (u.pathname.endsWith('/info')) {
			if (reason === 'not_endorsed') return Response.json({ id: NODE_ID, reason, operator_sig: null });
			return reason ? Response.json({ error: 'not_running', reason }, { status: 503 }) : Response.json({ id: NODE_ID, urls: this.current!.urls });
		}
		return undefined;
	},
});
