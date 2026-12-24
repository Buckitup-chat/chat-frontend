// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import * as secp from '@noble/secp256k1';
import { sha3_512 } from '@noble/hashes/sha3';
import { bytesToHex } from '@noble/hashes/utils';
import { signFields, deriveSignHash, toBase64 } from '@buckitup/pq-client/signature';
import { encodeContent } from '@buckitup/pq-client/content';
import { resetCardRegistry } from '@/lib/data/cardRegistry';
import { _setStoreForTests } from '@/lib/data/localStore';
import { startLeaderElection, stopLeaderElection } from '@/lib/data/outbox';
import { _setIntentStorageForTests } from '@/lib/data/intents';
import { _setStorageForTests as setOutboxStorage } from '@/lib/data/outbox';
import { _setAcceptedSnapshotStorageForTests, recordAccepted } from '@/lib/data/acceptedSnapshot';
import { _setOwnObservedTailsStorageForTests } from '@/lib/data/ownObservedTails';
import { _setProjectionStorageForTests } from '@/lib/data/messageProjections';
import type { MockInstance } from 'vitest';
import type { SignableValue } from '@buckitup/pq-client/signature';
import type { UserCardRow } from '@buckitup/pq-client/types';

type ShapeRow = Record<string, SignableValue> & { message_id: string; sign_hash: string };
type CapturedMutation = { modified: ShapeRow };

const makeMemStringStore = () => {
	const map = new Map();
	return {
		async get(k: string) { return map.get(k) ?? null; },
		async set(k: string, v: string) { map.set(k, v); },
		async delete(k: string) { map.delete(k); },
		async keys() { return [...map.keys()]; },
		async clear() { map.clear(); },
	};
};

const makeCollection = (rows: Record<string, unknown> = {}) => {
	const subs = new Set<() => void>();
	return {
		rows: new Map(Object.entries(rows)),
		async preload() {},
		get(key: string) { return this.rows.get(key); },
		get toArray() { return [...this.rows.values()]; },
		subscribeChanges(cb: () => void) { subs.add(cb); return { unsubscribe: () => subs.delete(cb) }; },
		notify() { for (const cb of subs) cb(); },
	};
};

type Collection = ReturnType<typeof makeCollection>;
let collections: {
	cards: Collection;
	dialog: { keys: Collection; messages: Collection; versions: Collection; reactions: Collection; receipts: Collection };
};
const HOLDER = vi.hoisted(() => ({ user: null as { currentUserHash: string; contacts: unknown[]; getUserByHash: () => null } | null, vault: {}, peer: '' }));
const CAPTURE = vi.hoisted(() => ({ mutations: [] as CapturedMutation[], gate: null as Promise<unknown> | null }));

vi.mock('vue-router', () => ({
	useRoute: () => ({ params: { get address() { return HOLDER.peer; } }, query: {} }),
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/store/userPQ.store', async () => {
	const { reactive } = await import('vue');
	HOLDER.user = reactive({
		currentUserHash: '', contacts: [], getUserByHash: () => null,
	});
	return { userPQStore: () => HOLDER.user };
});
vi.mock('@/lib/data/collections', () => ({
	getUserCardsCollection: () => collections.cards,
	getDialogCollections: () => collections.dialog,
	withDialogCollections: async (h: string, read: (dialog: typeof collections.dialog) => unknown) => read(collections.dialog),
}));
vi.mock('@/lib/data/ingest', async (importOriginal) => ({
	...await importOriginal<typeof import('@/lib/data/ingest')>(),
	sendMutationsAndAwaitShape: async (mutations: CapturedMutation[]) => {
		CAPTURE.mutations.push(mutations[0]);
		if (CAPTURE.gate) await CAPTURE.gate;
		return {
			outboxId: `ob_${CAPTURE.mutations.length}`,
			phase: 'accepted',
			acceptance: Promise.resolve({ kind: 'accepted' }),
		};
	},
}));
vi.mock('@/libs/EncryptionManagerPQ', () => ({
	EncryptionManagerPQ: { getInstance: () => ({ exportVaultKeys: async () => HOLDER.vault }) },
}));

const PageChat = (await import('@/views/chats/Page_Chat.vue')).default;
const { useDialogsStore } = await import('@/store/dialogs.store');
const { deriveSenderMsgKey, wrapSenderMsgKey, encryptContent, newMessageId } = await import('@buckitup/pq-client/dialogs');

const makeIdentity = (seed: number) => {
	const sign = ml_dsa87.keygen(new Uint8Array(32).fill(seed));
	const kem = ml_kem1024.keygen(new Uint8Array(64).fill(seed));
	const contactSk = new Uint8Array(32).fill(seed);
	const contactPk = secp.getPublicKey(contactSk, true);
	const userHash = 'u_' + bytesToHex(sha3_512(sign.publicKey));
	const card = {
		user_hash: userHash, sign_pkey: toBase64(sign.publicKey), crypt_pkey: toBase64(kem.publicKey),
		crypt_cert: toBase64(ml_dsa87.sign(kem.publicKey, sign.secretKey)),
		contact_pkey: toBase64(contactPk), contact_cert: toBase64(ml_dsa87.sign(contactPk, sign.secretKey)),
		name: `sender-${seed}`, deleted_flag: false, owner_timestamp: 1_700_000_000,
	} as UserCardRow;
	card.sign_b64 = signFields(card as never, sign.secretKey);
	return { sign, kem, contactSk, userHash, card,
		vault: { sign_skey: toBase64(sign.secretKey), crypt_skey: toBase64(kem.secretKey), evm_skey: bytesToHex(contactSk) } };
};

const waitUntil = async (predicate: () => boolean, timeoutMs = 15_000) => {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error('waitUntil: condition never became true');
		await new Promise((r) => setTimeout(r, 50));
	}
};

let seq = 0;
// One millisecond apart, so the ids sort in the order the test creates them.
const nextMessageId = () => newMessageId(0x0199a1b2c3d4 + seq++);

describe('message projection lifecycle: local → SERVER_ACCEPTED → verified canonical (main-tanstack-proposal-v3.md §445-463, §657-711)', () => {
	let pinia: ReturnType<typeof createPinia>, store: ReturnType<typeof useDialogsStore>, me: ReturnType<typeof makeIdentity>, peer: ReturnType<typeof makeIdentity>, dialogHash: string, senderKey: ReturnType<typeof deriveSenderMsgKey>, admitSpy: MockInstance<ReturnType<typeof useDialogsStore>['admitMessageRow']>;

	beforeEach(async () => {
		pinia = createPinia();
		setActivePinia(pinia);
		resetCardRegistry();
		_setStoreForTests(makeMemStringStore());
		_setIntentStorageForTests(makeMemStringStore());
		setOutboxStorage(makeMemStringStore());
		_setAcceptedSnapshotStorageForTests(makeMemStringStore());
		_setProjectionStorageForTests((() => { const m = new Map(); return { get: async (k) => m.get(k) ?? null, set: async (k, v) => { m.set(k, v); }, delete: async (k) => { m.delete(k); }, keys: async () => [...m.keys()], clear: async () => { m.clear(); } }; })());
		_setOwnObservedTailsStorageForTests(makeMemStringStore());
		me = makeIdentity(20);
		peer = makeIdentity(21);
		HOLDER.peer = peer.userHash;
		HOLDER.user!.currentUserHash = me.userHash;
		HOLDER.vault = me.vault;
		CAPTURE.mutations = [];
		CAPTURE.gate = null;
		collections = {
			cards: makeCollection({ [me.userHash]: me.card, [peer.userHash]: peer.card }),
			dialog: { keys: makeCollection(), messages: makeCollection(), versions: makeCollection(), reactions: makeCollection(), receipts: makeCollection() },
		};
		stopLeaderElection(); // no test starts with a leftover "active session" from a previous one
		startLeaderElection(me.userHash, () => {});
		store = useDialogsStore();
		dialogHash = store.getDialogHash(peer.userHash)!;
		senderKey = deriveSenderMsgKey(me.sign.secretKey, me.kem.secretKey, peer.userHash);
		const wrapped = await wrapSenderMsgKey(senderKey, peer.kem.publicKey);
		const keyFields = {
			dialog_hash: dialogHash, sender_hash: me.userHash, peer_hash: peer.userHash,
			peer_kem_wrap_key_b64: wrapped.peer_kem_wrap_key_b64, peer_wrapped_msg_key_b64: wrapped.peer_wrapped_msg_key_b64,
			deleted_flag: false, owner_timestamp: 1_700_000_000,
		};
		collections.dialog.keys.rows.set(`${dialogHash}|${me.userHash}`, { ...keyFields, sign_b64: signFields(keyFields as never, me.sign.secretKey) });
		admitSpy = vi.spyOn(store, 'admitMessageRow');
	});

	afterEach(() => {
		stopLeaderElection();
	});

	const waitForVerdictWhere = async (predicate: (row: ShapeRow) => boolean, timeoutMs = 4000) => {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const callIndex = admitSpy.mock.calls.findIndex(([row]) => predicate(row));
			if (callIndex !== -1) return await admitSpy.mock.results[callIndex].value;
			if (Date.now() > deadline) throw new Error('waitForVerdictWhere: admitMessageRow was never called for a matching row');
			await new Promise((r) => setTimeout(r, 20));
		}
	};
	const waitForVerdict = (signHash: string, timeoutMs?: number) => waitForVerdictWhere((row) => row.sign_hash === signHash, timeoutMs);

	const mountChat = () => mount(PageChat, {
		global: {
			plugins: [pinia],
			provide: { $swal: { fire: async () => ({}) } },
			stubs: { Avatar: true, TransferPanel: true, FileStateModal: true, EditHistoryModal: true, CheckpointDiffModal: true },
		},
	});

	const signedRow = async (messageId: string, text: string, refs: Record<string, string>, tweak: Record<string, SignableValue> = {}) => {
		const fields = {
			message_id: messageId, dialog_hash: dialogHash, sender_hash: me.userHash,
			content_b64: await encryptContent(senderKey, encodeContent([{ kind: 'text', text }])),
			deleted_flag: false,
			refs_map_b64: await encryptContent(senderKey, JSON.stringify(refs)),
			parent_sign_hash: null, owner_timestamp: 1_700_000_500, ...tweak,
		};
		const sign_b64 = signFields(fields, me.sign.secretKey);
		return { ...fields, sign_b64, sign_hash: deriveSignHash('dms_', sign_b64) };
	};

	const deliverShape = (row: ShapeRow) => {
		collections.dialog.messages.rows.set(row.message_id, row);
		collections.dialog.messages.notify();
	};

	it('local projection survives SERVER_ACCEPTED with no visible gap, then a verified shape echo — and only a verified one — replaces it with the canonical row', async () => {
		let releaseAccept!: (value?: unknown) => void;
		CAPTURE.gate = new Promise((r) => { releaseAccept = r; });

		const wrapper = mountChat();
		try {
			await wrapper.find('input[type="text"]').setValue('boundary one two three');
			await wrapper.find('form').trigger('submit');

			await waitUntil(() => wrapper.text().includes('boundary one two three'));
			expect(wrapper.find('.sync-status.synced').exists()).toBe(false);
			expect(wrapper.findAll('.message-bubble')).toHaveLength(1);

			releaseAccept();
			await waitUntil(() => wrapper.find('.sync-status.synced').exists());
			expect(wrapper.text()).toContain('boundary one two three');
			expect(wrapper.findAll('.message-bubble')).toHaveLength(1);
			expect(collections.dialog.messages.rows.size).toBe(0);

			const dispatched = CAPTURE.mutations.at(-1)!.modified;
			const unresolvedParent = { [nextMessageId()]: 'dms_' + 'f'.repeat(128) };
			const waitingRefsB64 = await encryptContent(senderKey, JSON.stringify(unresolvedParent));
			const waitingFields = { ...dispatched, refs_map_b64: waitingRefsB64 };
			const waitingRow = { ...waitingFields, sign_b64: signFields(waitingFields, me.sign.secretKey) };
			waitingRow.sign_hash = deriveSignHash('dms_', waitingRow.sign_b64);
			deliverShape(waitingRow);
			expect((await waitForVerdict(waitingRow.sign_hash)).status).toBe('waiting');
			await new Promise((r) => setTimeout(r, 400));
			expect(wrapper.text()).toContain('boundary one two three');
			expect(wrapper.findAll('.message-bubble')).toHaveLength(1);
			expect(wrapper.find('.msg-unplaced-note').exists()).toBe(false);
			expect(store.isMessageAdmitted(dialogHash, dispatched.message_id, waitingRow.sign_hash)).toBe(false);

			deliverShape(dispatched);
			await waitUntil(() => store.isMessageAdmitted(dialogHash, dispatched.message_id, dispatched.sign_hash));
			await waitUntil(() => !wrapper.find('.message-pending').exists());
			expect(wrapper.text()).toContain('boundary one two three');
			expect(wrapper.findAll('.message-bubble')).toHaveLength(1);
		} finally {
			wrapper.unmount();
		}
	});

	it('rolls back to the pre-fix bug on a local revert: an unverified/waiting echo alone would have cleared the projection', async () => {
		const parentId = nextMessageId();
		const messageId = nextMessageId();
		const optId = store.addOptimisticMessageWithId(dialogHash, messageId, 'still just typed', 1_700_000_100 as never);
		store.updateOptimisticStatus(optId, 'synced');

		const wrapper = mountChat();
		try {
			await waitUntil(() => wrapper.text().includes('still just typed'));

			const missingParent = { [parentId]: 'dms_' + '1'.repeat(128) };
			const row = await signedRow(messageId, 'wrong text from a waiting echo', missingParent);
			deliverShape(row);
			expect((await waitForVerdict(row.sign_hash)).status).toBe('waiting');
			await new Promise((r) => setTimeout(r, 400));

			expect(store.isMessageAdmitted(dialogHash, messageId, row.sign_hash)).toBe(false);
			expect(wrapper.text()).toContain('still just typed');
			expect(wrapper.text()).not.toContain('wrong text from a waiting echo');
			expect(wrapper.findAll('.message-bubble')).toHaveLength(1);
		} finally {
			wrapper.unmount();
		}
	});

	it('a shape row with a bad signature cannot retire the projection', async () => {
		const messageId = nextMessageId();
		const optId = store.addOptimisticMessageWithId(dialogHash, messageId, 'authentic draft', 1_700_000_100 as never);
		store.updateOptimisticStatus(optId, 'synced');

		const wrapper = mountChat();
		try {
			await waitUntil(() => wrapper.text().includes('authentic draft'));

			const honest = await signedRow(messageId, 'authentic draft', {});
			const forged = { ...honest, content_b64: await encryptContent(senderKey, encodeContent([{ kind: 'text', text: 'forged by tampering' }])) };
			deliverShape(forged);
			await new Promise((r) => setTimeout(r, 400));

			expect(store.isMessageAdmitted(dialogHash, messageId, forged.sign_hash)).toBe(false);
			expect(wrapper.text()).toContain('authentic draft');
			expect(wrapper.text()).not.toContain('forged by tampering');
			expect(wrapper.findAll('.message-bubble')).toHaveLength(1);
		} finally {
			wrapper.unmount();
		}
	});

	it('a shape row whose sign_hash does not derive from its own signature (wrong revision identity) cannot retire the projection', async () => {
		const messageId = nextMessageId();
		const optId = store.addOptimisticMessageWithId(dialogHash, messageId, 'still local', 1_700_000_100 as never);
		store.updateOptimisticStatus(optId, 'synced');

		const wrapper = mountChat();
		try {
			await waitUntil(() => wrapper.text().includes('still local'));

			const honest = await signedRow(messageId, 'still local', {});
			const lyingRevision = { ...honest, sign_hash: 'dms_' + '7'.repeat(128) };
			deliverShape(lyingRevision);
			await new Promise((r) => setTimeout(r, 400));

			expect(store.isMessageAdmitted(dialogHash, messageId, honest.sign_hash)).toBe(false);
			expect(store.isMessageAdmitted(dialogHash, messageId, lyingRevision.sign_hash)).toBe(false);
			expect(wrapper.text()).toContain('still local');
			expect(wrapper.findAll('.message-bubble')).toHaveLength(1);
		} finally {
			wrapper.unmount();
		}
	});

	it('an older, unrelated verified message does not retire a different, newer local projection', async () => {
		const olderId = nextMessageId();
		const olderRow = await signedRow(olderId, 'older already-verified message', {}, { owner_timestamp: 1_700_000_000 });
		deliverShape(olderRow);

		const wrapper = mountChat();
		try {
			await waitUntil(() => store.isMessageAdmitted(dialogHash, olderId, olderRow.sign_hash));
			await waitUntil(() => wrapper.text().includes('older already-verified message'));

			let releaseAccept!: (value?: unknown) => void;
			CAPTURE.gate = new Promise((r) => { releaseAccept = r; });
			await wrapper.find('input[type="text"]').setValue('newer still-pending message');
			await wrapper.find('form').trigger('submit');
			await waitUntil(() => wrapper.text().includes('newer still-pending message'));
			expect(wrapper.text()).toContain('older already-verified message');
			expect(wrapper.findAll('.message-bubble')).toHaveLength(2);

			releaseAccept();
			// Both messages show accepted, so the send has settled: left running, it would land in the next test.
			await waitUntil(() => wrapper.findAll('.sync-status.synced').length === 2);
			expect(wrapper.text()).toContain('older already-verified message');
			expect(wrapper.text()).toContain('newer still-pending message');
			expect(wrapper.findAll('.message-bubble')).toHaveLength(2);
		} finally {
			wrapper.unmount();
		}
	});

	it('a waiting (causally unresolved) tombstone is not a canonical deletion — it only becomes one once its missing dependency admits it as verified', async () => {
		const messageId = nextMessageId();
		const optId = store.addOptimisticMessageWithId(dialogHash, messageId, 'still typed, not deleted yet', 1_700_000_100 as never);
		store.updateOptimisticStatus(optId, 'synced');
		const accepted = await signedRow(messageId, 'still typed, not deleted yet', {}, { owner_timestamp: 1_700_000_100 });
		await recordAccepted('dialog_messages', messageId, accepted, me.userHash);

		const wrapper = mountChat();
		try {
			await waitUntil(() => wrapper.text().includes('still typed, not deleted yet'));

			const missingParentId = nextMessageId();
			const parentRow = await signedRow(missingParentId, 'the original message', {}, { owner_timestamp: 1_700_000_050 });

			const unresolvedRef = { [parentRow.message_id]: parentRow.sign_hash };
			const tombstone = await signedRow(messageId, '', unresolvedRef, { deleted_flag: true, content_b64: '' });
			deliverShape(tombstone);

			const verdict = await waitForVerdict(tombstone.sign_hash);
			expect(verdict.status).toBe('waiting');
			expect(store.isMessageAdmitted(dialogHash, messageId, tombstone.sign_hash)).toBe(false);
			await nextTick();

			expect(wrapper.text()).not.toContain('Message deleted');
			expect(wrapper.text()).toContain('still typed, not deleted yet');
			expect(wrapper.findAll('.message-bubble')).toHaveLength(1);

			deliverShape(parentRow);

			await waitUntil(() => store.isMessageAdmitted(dialogHash, messageId, tombstone.sign_hash));
			await waitUntil(() => wrapper.text().includes('Message deleted'));
			expect(wrapper.text()).not.toContain('still typed, not deleted yet');
			expect(wrapper.findAll('.message-bubble')).toHaveLength(2);
		} finally {
			wrapper.unmount();
		}
	});

	it('a same-message_id, same-(empty)-content revision with a different signed identity is re-admitted from scratch — it never inherits the prior revision\'s verified-deletion state', async () => {
		const messageId = nextMessageId();

		const revisionA = await signedRow(messageId, '', {}, { deleted_flag: true, content_b64: '' });
		deliverShape(revisionA);

		const wrapper = mountChat();
		try {
			await waitUntil(() => store.isMessageAdmitted(dialogHash, messageId, revisionA.sign_hash));
			await waitUntil(() => wrapper.text().includes('Message deleted'));
			expect(wrapper.findAll('.message-bubble')).toHaveLength(1);

			const missingParentId = nextMessageId();
			const parentRow = await signedRow(
				missingParentId, 'the real original', { [messageId]: revisionA.sign_hash }, { owner_timestamp: 1_700_000_040 }
			);
			const unresolvedRef = { [parentRow.message_id]: parentRow.sign_hash };
			const revisionB = await signedRow(
				messageId, '', unresolvedRef, { deleted_flag: true, content_b64: '', owner_timestamp: 1_700_000_600 }
			);
			expect(revisionB.sign_hash).not.toBe(revisionA.sign_hash);
			expect(revisionB.content_b64).toBe(revisionA.content_b64);

			deliverShape(revisionB);

			const verdictB = await waitForVerdict(revisionB.sign_hash);
			expect(verdictB.status).toBe('waiting');
			await nextTick();

			expect(store.isMessageAdmitted(dialogHash, messageId, revisionA.sign_hash)).toBe(true);
			expect(store.isMessageAdmitted(dialogHash, messageId, revisionB.sign_hash)).toBe(false);

			expect(wrapper.text()).not.toContain('Message deleted');
			expect(wrapper.find('.msg-unplaced-note').exists()).toBe(true);
			expect(wrapper.findAll('.message-bubble')).toHaveLength(1);

			deliverShape(parentRow);
			await waitUntil(() => store.isMessageAdmitted(dialogHash, messageId, revisionB.sign_hash));
			await waitUntil(() => wrapper.text().includes('Message deleted'));
			expect(wrapper.find('.msg-unplaced-note').exists()).toBe(false);
			expect(wrapper.findAll('.message-bubble')).toHaveLength(2);
		} finally {
			wrapper.unmount();
		}
	});

	it('a row reusing a prior revision\'s exact claimed sign_hash but with a different signed field is re-verified and rejected, never served the prior revision\'s trusted state', async () => {
		const messageId = nextMessageId();

		const revisionA = await signedRow(messageId, 'the real message', {});
		deliverShape(revisionA);

		const wrapper = mountChat();
		try {
			await waitUntil(() => store.isMessageAdmitted(dialogHash, messageId, revisionA.sign_hash));
			await waitUntil(() => wrapper.text().includes('the real message'));
			const callsBeforeC = admitSpy.mock.calls.length;

			const revisionC = { ...revisionA, deleted_flag: true };
			expect(revisionC.sign_hash).toBe(revisionA.sign_hash);
			expect(revisionC.content_b64).toBe(revisionA.content_b64);

			deliverShape(revisionC);

			await waitForVerdictWhere((row) => row.message_id === messageId && row.deleted_flag === true);
			expect(admitSpy.mock.calls.length).toBeGreaterThan(callsBeforeC);
			await nextTick();

			expect(store.isMessageAdmitted(dialogHash, messageId, revisionC.sign_hash)).toBe(true);
			expect(store.isRowAdmitted(dialogHash, revisionC)).toBe(false);
			expect(store.isRowAdmitted(dialogHash, revisionA)).toBe(true);
			await waitUntil(() => wrapper.text().includes('Message failed verification'));
			expect(wrapper.text()).not.toContain('Message deleted');
		} finally {
			wrapper.unmount();
		}
	});
	// A peer's edit reaches the message shape and the versions shape
	// separately. History opened in between must reload when the version lands.
	it("an open edit history reloads when its message's archived version arrives", async () => {
		const row = await signedRow(nextMessageId(), "after the edit", {});
		deliverShape(row);
		const history = vi.spyOn(store, "getMessageHistory");
		history.mockResolvedValueOnce([]);
		const wrapper = mountChat();
		try {
			await waitUntil(() => wrapper.text().includes("after the edit"));
			wrapper.findComponent({ name: "ChatWindow" }).vm.$emit("showHistory", row.message_id);
			await waitUntil(() => wrapper.findComponent({ name: "EditHistoryModal" }).exists());
			expect(wrapper.findComponent({ name: "EditHistoryModal" }).props("history")).toEqual([]);

			history.mockResolvedValueOnce([{ signHash: "dms_old", ownerTimestamp: 1_700_000_400, deletedFlag: false, verified: true, text: "before the edit" }]);
			collections.dialog.versions.rows.set(`${row.message_id}|dms_old`, { message_id: row.message_id, sign_hash: "dms_old", dialog_hash: dialogHash });
			collections.dialog.versions.notify();

			await waitUntil(() => (wrapper.findComponent({ name: "EditHistoryModal" }).props("history") || []).length === 1);
			expect(history).toHaveBeenCalledTimes(2);
		} finally {
			wrapper.unmount();
		}
	});
	// A version can also land before the key that decrypts it: the open
	// history shows it as waiting and must reload once the key arrives.
	it("an open edit history reloads when a dialog key arrives", async () => {
		const row = await signedRow(nextMessageId(), "key comes later", {});
		deliverShape(row);
		const history = vi.spyOn(store, "getMessageHistory");
		history.mockResolvedValueOnce([{ signHash: "dms_old", ownerTimestamp: 1_700_000_400, deletedFlag: false, verified: true, text: "Waiting for keys…" }]);
		const wrapper = mountChat();
		try {
			await waitUntil(() => wrapper.text().includes("key comes later"));
			wrapper.findComponent({ name: "ChatWindow" }).vm.$emit("showHistory", row.message_id);
			await waitUntil(() => wrapper.findComponent({ name: "EditHistoryModal" }).exists());

			history.mockResolvedValueOnce([{ signHash: "dms_old", ownerTimestamp: 1_700_000_400, deletedFlag: false, verified: true, text: "before the edit" }]);
			collections.dialog.keys.rows.set(`${dialogHash}|peer_late`, { dialog_hash: dialogHash, sender_hash: "peer_late" });
			collections.dialog.keys.notify();

			await waitUntil(() => (wrapper.findComponent({ name: "EditHistoryModal" }).props("history") || [])[0]?.text === "before the edit");
		} finally {
			wrapper.unmount();
		}
	});
	// The edited message itself can land last: the open history then shows
	// the new revision as current, and loads its versions again.
	it("an open edit history follows its message's new revision", async () => {
		const row = await signedRow(nextMessageId(), "before the edit", {});
		deliverShape(row);
		const history = vi.spyOn(store, "getMessageHistory");
		history.mockResolvedValue([]);
		const wrapper = mountChat();
		try {
			await waitUntil(() => wrapper.text().includes("before the edit"));
			wrapper.findComponent({ name: "ChatWindow" }).vm.$emit("showHistory", row.message_id);
			await waitUntil(() => wrapper.findComponent({ name: "EditHistoryModal" }).exists());
			expect(wrapper.findComponent({ name: "EditHistoryModal" }).props("currentText")).toBe("before the edit");

			deliverShape(await signedRow(row.message_id, "after the edit", {}));
			await waitUntil(() => wrapper.findComponent({ name: "EditHistoryModal" }).props("currentText") === "after the edit");
			await waitUntil(() => history.mock.calls.length === 2);
		} finally {
			wrapper.unmount();
		}
	});
	it("a version that lands while the history is first loading is shown, not lost", async () => {
		const row = await signedRow(nextMessageId(), "edited meanwhile", {});
		deliverShape(row);
		const history = vi.spyOn(store, "getMessageHistory");
		history.mockImplementationOnce(async () => {
			collections.dialog.versions.rows.set(`${row.message_id}|dms_old`, { message_id: row.message_id, sign_hash: "dms_old", dialog_hash: dialogHash });
			collections.dialog.versions.notify();
			await new Promise((r) => setTimeout(r, 50));
			return [];
		});
		history.mockResolvedValueOnce([{ signHash: "dms_old", ownerTimestamp: 1_700_000_400, deletedFlag: false, verified: true, text: "before" }]);
		const wrapper = mountChat();
		try {
			await waitUntil(() => wrapper.text().includes("edited meanwhile"));
			wrapper.findComponent({ name: "ChatWindow" }).vm.$emit("showHistory", row.message_id);
			await waitUntil(() => (wrapper.findComponent({ name: "EditHistoryModal" }).exists() && (wrapper.findComponent({ name: "EditHistoryModal" }).props("history") || []).length === 1));
		} finally {
			wrapper.unmount();
		}
	});
});
