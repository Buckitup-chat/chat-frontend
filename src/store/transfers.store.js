// The transfer queue (design board §2.1, screen 10).
//
// A first-class store, not page state: transfers outlive the dialog view
// that started them, every row has its own lifecycle, and the row states are
// exactly the board's five — waiting, active, paused, broken, sent.
//
// One worker drains the queue sequentially: the device's chunk lane is
// single-writer and answers concurrency with 429s, so parallel uploads only
// add retry traffic. Order is the list order, and the list is reorderable —
// the worker always takes the first waiting row.
//
// Pause is honest, not cosmetic: it aborts the running upload, and resume
// re-enters with the same file_id + enc_secret, so the transport's resume
// path re-sends only the chunks the device does not hold (§2.2 — a pause
// does not discard the upload).
//
// A batch is the message being composed (screen 02): its files become parts
// of ONE composed message, sent when the last live row lands. Cancelling a
// row removes that attachment and the rest still send; cancelling everything
// sends nothing.
//
// A batch outlives a reload (pq_files §4.1): until its message is stored for
// sending it is kept in a sealed record (pendingUploads.ts), and the next
// sign-in brings it back with its unfinished files paused, or stores the
// message if every file had landed. The browser keeps no file across a
// reload, so such a row resumes only from the same file picked again.
//
// A batch goes to one dialog, named explicitly: a contact's (`peerHash`) or a
// named note of the account (`noteId`). The queue and its records are the
// signed-in account's; a note's files are uploaded by the notes identity
// (dialogs.store uploadAttachment), and its message is the note's.

import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import { FileIdTakenError, prepareUpload } from '@/lib/data/fileTransfer';
import { CHUNK_SIZE, chunkCountOf } from '@buckitup/pq-client/fileCrypto';
import { uploadDigest } from '@/lib/data/uploadReuse';
import { forgetPendingBatch, pendingBatches, savePendingBatch } from '@/lib/data/pendingUploads';
import { hasMessageIntent } from '@/lib/data/intents';
import { serialized } from '@/lib/data/serialized';
import { useDialogsStore } from '@/store/dialogs.store';
import { userPQStore } from '@/store/userPQ.store';
import { isNoteIdentity } from '@/lib/data/noteDialogs';
import { isNoteId } from '@buckitup/pq-client/notes';
import { NotesCardHeldError } from '@/lib/notes/noteUploads';

let seq = 0;

/**
 * The dialog a batch goes to: `{ peerHash }` for a contact, `{ noteId }` for a
 * named note. An identity of the account's notes is no contact, and a
 * recovered note (`{ notePeer }`) takes no file: refused before anything is
 * stored or sent.
 */
const destinationOf = (target) => {
	if (typeof target === 'string' && target && !isNoteIdentity(target)) return { peerHash: target };
	if (target && typeof target === 'object' && isNoteId(target.noteId)) return { noteId: target.noteId };
	throw new Error('Files go to a contact\'s dialog or a named note');
};

/** The key the panel compares rows by: a contact's peer hash, or `note:<id>` (Page_Chat draftKey). */
const targetKeyOf = (destination) => destination.peerHash ?? `note:${destination.noteId}`;

/** What the dialog store takes: a contact's peer hash, or the note. */
const dialogTargetOf = (batch) => (batch.noteId ? { noteId: batch.noteId } : batch.peerHash);

export const useTransfersStore = defineStore('transfers', () => {
	const items = ref([]);   // ordered; the worker takes the first 'waiting'
	const batches = ref(new Map()); // batchId -> { owner, kept (has a record), restored (from a record), peerHash | noteId, caption, status, parts }
	const collapsed = ref(false);

	const aborts = new Map();      // itemId -> AbortController
	const pauseRequested = new Set();

	const patch = (id, changes) => {
		items.value = items.value.map((it) => (it.id === id ? { ...it, ...changes } : it));
	};
	const patchBatch = (id, fn) => {
		const b = batches.value.get(id);
		if (!b) return;
		batches.value = new Map(batches.value).set(id, fn(b));
	};
	const byId = (id) => items.value.find((it) => it.id === id);

	// uploadAttachment and captureMessageIntent act as the account signed in
	// to the manager, which a sign-in with no sign-out first changes before
	// the queue hears of it (signedIn): a batch goes only as its own account.
	// Checked right before each call, which reads that account at once.
	const assertActsAsOwner = (batchId) => {
		if (batches.value.get(batchId)?.owner !== userPQStore().currentUserHash) {
			throw new Error('the batch belongs to another account than the one signed in');
		}
	};

	// A row of a batch; `blob` is null for one a reload brought back. `peerHash`
	// is a contact's, '' for a note's row; `target` names its dialog either way.
	const newRow = (batchId, destination, fields) => ({
		id: `tr_${++seq}`, batchId, peerHash: destination.peerHash ?? '', target: targetKeyOf(destination),
		status: 'waiting', done: 0, speed: 0, digest: null, part: null, reason: null, ...fields,
	});

	// ---------- queueing ----------

	// `target`: a contact's peer hash, or `{ noteId }` of a named note.
	const enqueueBatch = async (target, files, caption = '') => {
		const destination = destinationOf(target);
		const { v7 } = await import('uuid');
		// Unique beyond this page: it names the batch's record and lock.
		const batchId = `batch_${v7()}`;
		// Kept across a reload only if this tab holds it: another could restore it.
		const kept = !!owner && await hold(batchId);
		// parts live ON the batch, not derived from the row list: rows leave
		// the list on their own 3s after finishing, and a batch whose slowest
		// upload lands later than that must still send every finished part.
		batches.value = new Map(batches.value).set(batchId, { owner, kept, ...destination, caption, status: 'open', parts: [] });

		const newItems = [];
		for (const file of files) {
			newItems.push(newRow(batchId, destination, {
				order: newItems.length, // compose order, stable across reorder/removal
				name: file.name,
				size: file.size,
				mimeType: file.type,
				createdAt: Math.floor((file.lastModified || Date.now()) / 1000),
				blob: file,
				total: chunkCountOf(file.size),
				// Minted before the first PUT and kept for the row's whole
				// life (§4.1): pause/resume and retry must re-enter with the
				// same pair or the re-sent chunks join nothing.
				prepared: prepareUpload(v7()),
			}));
		}
		items.value = [...items.value, ...newItems];
		void syncRecord(batchId);
		drain();
		return batchId;
	};

	// ---------- the worker ----------

	let running = false;

	// `handed`: the bytes and digest of a file repick has just read and
	// checked, so a large file is not read twice. Taken only by an idle
	// worker, whose next row is that file; a busy one reads the file again.
	const drain = async (handed = null) => {
		if (running) return;
		running = true;
		try {
			for (;;) {
				const next = items.value.find((it) => it.status === 'waiting');
				if (!next) break;
				await runOne(next.id, handed?.id === next.id ? handed : null);
				handed = null;
			}
		} finally {
			running = false;
		}
	};

	const runOne = async (id, handed) => {
		const item = byId(id);
		if (!item || item.status !== 'waiting') return;

		const dialogs = useDialogsStore();
		const ctrl = new AbortController();
		aborts.set(id, ctrl);
		// Windowed speed: delta over the last progress tick, lightly smoothed.
		// An average since start would show a long stall as healthy speed.
		let lastTick = { t: Date.now(), done: byId(id).done };
		patch(id, { status: 'active', speed: 0 });

		let manifestAccepted = null;
		try {
			const bytes = handed?.bytes ?? new Uint8Array(await item.blob.arrayBuffer());
			// The record names these bytes before the first chunk PUT, and only
			// the same bytes may add chunks under this file_id: a file changed
			// since, or a record not written, stops the upload here.
			const digest = handed?.digest ?? await uploadDigest(bytes);
			if (item.digest && item.digest !== digest) throw new Error('the file changed since its upload began');
			patch(id, { digest });
			await writeRecord(item.batchId);
			assertActsAsOwner(item.batchId);
			const noteId = batches.value.get(item.batchId)?.noteId ?? null;
			const upload = (prepared, resuming) => dialogs.uploadAttachment({
				name: item.name,
				mimeType: item.mimeType,
				bytes,
				blob: item.blob,
				createdAt: item.createdAt,
				digest,
			}, {
				prepared,
				resuming,
				noteId,
				signal: ctrl.signal,
				onProgress: (p) => {
					const now = Date.now();
					const dt = (now - lastTick.t) / 1000;
					const instant = dt > 0 ? ((p.done - lastTick.done) * CHUNK_SIZE) / dt : 0;
					lastTick = { t: now, done: p.done };
					const prev = byId(id)?.speed || 0;
					patch(id, {
						done: p.done,
						total: p.total,
						speed: prev ? prev * 0.6 + instant * 0.4 : instant,
					});
					refreshRecord(item.batchId, now);
				},
				onAwaitingApproval: (accepted) => { manifestAccepted = accepted; },
			});
			let part;
			try {
				// No chunk goes out before a record with the digest is written, so a
				// row without one (fresh, or restored from such a record) sent nothing.
				part = await upload(item.prepared, !!item.digest);
			} catch (e) {
				if (!(e instanceof FileIdTakenError)) throw e;
				// Another uploader holds this file_id on the device: nothing more
				// can join it. A fresh pair, recorded before its first chunk, starts
				// the file over once; a second refusal fails the row.
				const { v7 } = await import('uuid');
				patch(id, { prepared: prepareUpload(v7()), done: 0 });
				await writeRecord(item.batchId);
				ctrl.signal.throwIfAborted();
				assertActsAsOwner(item.batchId);
				part = await upload(byId(id).prepared, false);
			}
			ctrl.signal.throwIfAborted();
			if (manifestAccepted) {
				patch(id, { status: 'awaiting_approval', part, speed: 0 });
				followManifest(id, item.name, manifestAccepted);
				addPart(item, part);
				await sendBatch(item.batchId);
				return;
			}
			patch(id, { status: 'done', part, speed: 0 });
			addPart(item, part);
			scheduleRemoval(id);
			await sendBatch(item.batchId);
		} catch (e) {
			if (pauseRequested.delete(id)) {
				patch(id, { status: 'paused', speed: 0 });
			} else if (ctrl.signal.aborted) {
				removeItem(id);
				// cancel() already ran its batch check, but at that moment
				// this row was still live — the decision has to re-run now
				// that the abort has settled
				await maybeSendBatch(item.batchId);
			} else {
				console.error('[transfers]', item.name, e);
				// A note's card held on the server is a wait, said as such; Retry asks again.
				patch(id, { status: 'error', speed: 0, reason: e instanceof NotesCardHeldError ? `Notes are kept on this device: ${e.reason}` : null });
			}
		} finally {
			aborts.delete(id);
		}
	};

	const sendBatch = async (batchId) => {
		try {
			await maybeSendBatch(batchId);
		} catch (e) {
			console.error('[transfers] the composed message could not be sent:', e);
			patchBatch(batchId, (b) => ({ ...b, status: 'error' }));
		}
	};

	// The finished file leaves the record's uploads and joins its parts.
	const addPart = (item, part) => {
		patchBatch(item.batchId, (b) => ({ ...b, parts: [...b.parts, { order: item.order, part }] }));
		void syncRecord(item.batchId);
	};

	const followManifest = (id, name, manifestAccepted) => {
		manifestAccepted
			.then(() => {
				if (byId(id)?.status !== 'awaiting_approval') return;
				patch(id, { status: 'done', speed: 0 });
				scheduleRemoval(id);
			}, (e) => {
				console.error('[transfers]', name, 'manifest refused:', e);
				if (byId(id)?.status === 'awaiting_approval') patch(id, { status: 'rejected', speed: 0 });
			})
			.catch((e) => console.error('[transfers]', name, 'could not record the manifest verdict:', e));
	};

	// ---------- batch completion ----------

	const SETTLED = new Set(['done', 'awaiting_approval', 'rejected']);
	const liveOf = (batchId) =>
		items.value.filter((it) => it.batchId === batchId && !SETTLED.has(it.status));

	// The message's id comes from its batch, so it is stored for sending once
	// however often that is tried: a page closed after storing it, before its
	// record went, leaves a record whose message the next try finds stored.
	const messageIdOf = (batchId) => `dmsg_${batchId.slice('batch_'.length)}`;

	const maybeSendBatch = async (batchId) => {
		const batch = batches.value.get(batchId);
		if (!batch || batch.status !== 'open') return;
		if (liveOf(batchId).length > 0) return;

		const parts = [...batch.parts].sort((a, b) => a.order - b.order).map((p) => p.part);
		if (!parts.length) {
			batches.value = new Map(batches.value).set(batchId, { ...batch, status: 'empty' });
			return;
		}
		if (batch.caption.trim()) parts.push({ kind: 'text', text: batch.caption.trim() });
		patchBatch(batchId, (b) => ({ ...b, status: 'capturing' }));
		const dialogs = useDialogsStore();
		const messageId = messageIdOf(batchId);
		let captured = null;
		try {
			// A restored batch's message may be stored by an earlier page already: the intent outbox carries it.
			if (!batch.restored || !(await hasMessageIntent(batch.owner, messageId))) {
				assertActsAsOwner(batchId);
				captured = await dialogs.captureMessageIntent(dialogTargetOf(batch), parts, messageId);
			}
		} catch (e) {
			console.error('[transfers] could not store the composed message for sending; its record keeps it for the next sign-in:', e);
			patchBatch(batchId, (b) => ({ ...b, status: 'unsent' }));
			return;
		}

		// Stored for sending: the intent outbox carries the message from here.
		patchBatch(batchId, (b) => ({ ...b, status: 'sending' }));
		void syncRecord(batchId);
		if (!captured) return;
		await dialogs.dispatchMessageIntent(captured.intentId, captured.payload, captured.token, (status) => {
			if (status === 'synced' || status === 'error' || status === 'awaiting_approval') {
				batches.value = new Map(batches.value).set(batchId, { ...batch, status });
			}
		});
	};

	// ---------- row actions (board: Start / Pause / Resume / ✕) ----------

	const pause = (id) => {
		const item = byId(id);
		if (!item) return;
		if (item.status === 'active') {
			pauseRequested.add(id);
			aborts.get(id)?.abort();
		} else if (item.status === 'waiting') {
			patch(id, { status: 'paused' });
		}
	};

	/** A row a reload brought back has no file until the same one is picked again (repick). */
	const needsFile = (it) => !it.blob;
	const startable = (it) => !needsFile(it) && (it.status === 'paused' || it.status === 'error');

	const start = (id) => {
		const item = byId(id);
		if (!item || !startable(item)) return;
		patch(id, { status: 'waiting', reason: null });
		drain();
	};

	const startAll = () => {
		items.value = items.value.map((it) => (startable(it) ? { ...it, status: 'waiting', reason: null } : it));
		drain();
	};

	const cancel = async (id) => {
		const item = byId(id);
		if (!item || item.status === 'awaiting_approval') return;
		if (item.status === 'rejected') {
			removeItem(id);
			return;
		}
		if (item.status === 'active') {
			aborts.get(id)?.abort(); // the batch decision re-runs when the abort settles
			return;
		}
		if (item.status === 'done') {
			patchBatch(item.batchId, (b) => ({ ...b, parts: b.parts.filter((p) => p.order !== item.order) }));
			void syncRecord(item.batchId);
		}
		removeItem(id);
		await maybeSendBatch(item.batchId);
	};

	const cancelAll = async () => {
		const batchIds = new Set(items.value.map((it) => it.batchId));
		const closed = new Map(batches.value);
		for (const b of batchIds) {
			const batch = closed.get(b);
			if (batch && batch.status === 'open') closed.set(b, { ...batch, status: 'cancelled' });
		}
		batches.value = closed;
		for (const it of [...items.value]) {
			if (it.status === 'active') aborts.get(it.id)?.abort();
			else if (!SETTLED.has(it.status) || it.status === 'rejected') removeItem(it.id);
		}
	};

	const removeItem = (id) => {
		const item = byId(id);
		items.value = items.value.filter((it) => it.id !== id);
		// A settled row is in the record as a part, if at all, not as an upload.
		if (item && !SETTLED.has(item.status)) void syncRecord(item.batchId);
	};

	/** Sent rows leave on their own after 3s (§2.1). */
	const scheduleRemoval = (id) => {
		setTimeout(() => {
			if (byId(id)?.status === 'done') removeItem(id);
		}, 3000);
	};

	// ---------- surviving a reload (pq_files §4.1) ----------

	let owner = null; // the signed-in account: the queue and its records are its
	const writes = new Map(); // batchId -> the tail of its record writes (serialized)
	const releases = new Map(); // batchId -> lets go of this tab's hold on it
	const savedAt = new Map(); // batchId -> when its record was last saved, or a save asked for

	// One tab drives a batch: the one that composed it, or the first to bring
	// it back after a reload. Without Web Locks every tab may.
	const hold = (batchId) => new Promise((held) => {
		const locks = globalThis.navigator?.locks;
		if (!locks) {
			held(true);
			return;
		}
		locks.request(`buckitup:transfers:${batchId}`, { ifAvailable: true }, (lock) => {
			held(!!lock);
			return lock ? new Promise((release) => releases.set(batchId, release)) : undefined;
		}).catch(() => held(false));
	});
	const letGo = (batchId) => {
		releases.get(batchId)?.();
		releases.delete(batchId);
	};

	const recordOf = (batchId, batch) => ({
		batchId,
		...(batch.noteId ? { noteId: batch.noteId } : { peerHash: batch.peerHash }),
		caption: batch.caption,
		parts: batch.parts,
		files: liveOf(batchId).map((it) => ({
			order: it.order,
			name: it.name,
			size: it.size,
			mimeType: it.mimeType,
			createdAt: it.createdAt,
			fileId: it.prepared.fileId,
			encSecretB64: it.prepared.encSecretB64,
			chunkSize: CHUNK_SIZE,
			chunkCount: it.total,
			digest: it.digest ?? undefined,
		})),
		updatedAt: Date.now(),
	});

	// A message not stored for sending yet: still uploading, being stored, or
	// not stored when that was tried.
	const UNSENT = new Set(['open', 'capturing', 'unsent']);

	/**
	 * Brings the batch's record in line with the queue: kept until its message
	 * is stored for sending, with a file still uploading or every file landed,
	 * and removed (and the batch let go) once it is stored or given up. A batch
	 * dropped from this tab keeps its record. One batch's writes run in order,
	 * each from the state at its turn.
	 */
	const writeRecord = (batchId) => {
		const { kept, owner: who } = batches.value.get(batchId) ?? {};
		if (!kept) return Promise.resolve();
		const write = async () => {
			const batch = batches.value.get(batchId);
			if (!batch) return;
			const record = recordOf(batchId, batch);
			if (UNSENT.has(batch.status) && (record.files.length || record.parts.length)) {
				await savePendingBatch(who, record);
				savedAt.set(batchId, record.updatedAt);
				return;
			}
			try {
				await forgetPendingBatch(who, batchId);
			} finally {
				letGo(batchId);
				savedAt.delete(batchId);
			}
		};
		return serialized(writes, batchId, write);
	};
	const syncRecord = (batchId) => writeRecord(batchId)
		.catch((e) => console.warn('[transfers] the record that resumes this upload after a reload was not updated:', e));

	// The server drops an uncommitted upload's chunks 48 hours after the last
	// one arrives (pq_files §8), and a record expires 48 hours after it was
	// last saved: while chunks arrive it is saved again every RECORD_REFRESH_MS.
	const RECORD_REFRESH_MS = 10 * 60 * 1000;
	const refreshRecord = (batchId, now) => {
		const last = savedAt.get(batchId);
		if (last === undefined || now - last < RECORD_REFRESH_MS) return;
		savedAt.set(batchId, now);
		void syncRecord(batchId);
	};

	const destinationOfRecord = (record) => (record.noteId ? { noteId: record.noteId } : { peerHash: record.peerHash });
	const restoredRow = (record, f) => newRow(record.batchId, destinationOfRecord(record), {
		order: f.order,
		name: f.name,
		size: f.size,
		mimeType: f.mimeType,
		createdAt: f.createdAt,
		blob: null,
		status: 'paused',
		total: f.chunkCount,
		prepared: { fileId: f.fileId, encSecretB64: f.encSecretB64 },
		digest: f.digest ?? null,
	});

	const restore = async (who) => {
		let records;
		try {
			records = await pendingBatches(who);
		} catch (e) {
			console.warn('[transfers] unfinished uploads were not read:', e);
			return;
		}
		for (const record of records) {
			if (batches.value.has(record.batchId) || !(await hold(record.batchId))) continue;
			if (owner !== who) {
				letGo(record.batchId);
				return;
			}
			batches.value = new Map(batches.value).set(record.batchId, {
				owner: who, kept: true, restored: true, ...destinationOfRecord(record), caption: record.caption, status: 'open', parts: record.parts,
			});
			items.value = [...items.value, ...record.files.map((f) => restoredRow(record, f))];
			// Every file had landed: only the message is left to store.
			if (!record.files.length) void sendBatch(record.batchId);
		}
	};

	/**
	 * Called on each sign-in and sign-out (App.vue). The queue is the
	 * signed-in account's: another account's rows stop and leave, their
	 * records kept for that account, and this account's open batches come
	 * back from their records, each unfinished file paused until picked again.
	 */
	const signedIn = async (next) => {
		if (next === owner) return;
		owner = next;
		const gone = new Set([...batches.value].filter(([, b]) => b.owner !== next).map(([batchId]) => batchId));
		if (gone.size) {
			batches.value = new Map([...batches.value].filter(([batchId]) => !gone.has(batchId)));
			for (const it of items.value) if (gone.has(it.batchId)) aborts.get(it.id)?.abort();
			items.value = items.value.filter((it) => !gone.has(it.batchId));
			for (const batchId of gone) letGo(batchId);
		}
		if (next) await restore(next);
	};

	/**
	 * Gives a restored row its file back. Only the same file is taken: the
	 * same size and, once a chunk may have gone out, the same bytes
	 * (uploadDigest); before that, the same name. Any other resolves false,
	 * and nothing is sent.
	 */
	const repick = async (id, file) => {
		const item = byId(id);
		if (!item || !needsFile(item) || file.size !== item.size) return false;
		let verified = null;
		if (item.digest) {
			const bytes = new Uint8Array(await file.arrayBuffer());
			const digest = await uploadDigest(bytes);
			if (digest !== item.digest) return false;
			verified = { id, bytes, digest };
		} else if (file.name !== item.name) {
			return false;
		}
		const now = byId(id);
		if (!now || !needsFile(now) || now.status !== 'paused') return false;
		patch(id, { blob: file, status: 'waiting' });
		drain(verified);
		return true;
	};

	// ---------- ordering (the drag handle) ----------

	/**
	 * Moves a row to a new position. The order IS the schedule: the worker
	 * always takes the first waiting row, so dragging a row up makes it next.
	 */
	const reorder = (fromIndex, toIndex) => {
		const list = [...items.value];
		if (fromIndex < 0 || fromIndex >= list.length) return;
		const [moved] = list.splice(fromIndex, 1);
		list.splice(Math.max(0, Math.min(toIndex, list.length)), 0, moved);
		items.value = list;
	};

	// ---------- header aggregates (screen 10) ----------

	const stats = computed(() => {
		const all = items.value;
		const doneChunks = all.reduce((n, it) => n + it.done, 0);
		const totalChunks = all.reduce((n, it) => n + it.total, 0);
		return {
			count: all.length,
			active: all.filter((it) => it.status === 'active').length,
			waiting: all.filter((it) => it.status === 'waiting').length,
			percent: totalChunks ? Math.round((doneChunks / totalChunks) * 100) : 0,
			doneChunks,
			totalChunks,
		};
	});

	/** Contacts with transfers still in flight — the chats list marks them (screen 11). */
	const transferPeers = computed(() => {
		const peers = new Set();
		for (const it of items.value) {
			if (it.status === 'done') continue;
			const batch = batches.value.get(it.batchId);
			if (batch?.peerHash) peers.add(batch.peerHash);
		}
		return peers;
	});

	const toggleCollapsed = () => { collapsed.value = !collapsed.value; };

	return {
		items, stats, collapsed, transferPeers,
		enqueueBatch, pause, start, startAll, cancel, cancelAll, reorder, toggleCollapsed, signedIn, repick, startable, needsFile,
	};
});
