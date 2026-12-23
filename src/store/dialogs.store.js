import { defineStore } from 'pinia';
import { ref, computed, watch } from 'vue';
import { userPQStore } from '@/store/userPQ.store';
import { getDialogCollections, withDialogCollections } from '@/lib/data/collections';
import { IngestError, DurabilityError } from '@/lib/data/ingest';
import { enqueueIntent, updateIntent, getIntent, intentsOf, resolveIntent, onIntentChange, markIntentAwaitingUnlock } from '@/lib/data/intents';
import { saveProjection, updateProjection, removeProjection, projectionsOf } from '@/lib/data/messageProjections';
import {
    signAndDispatchIntent, isUnsignedDialogIntent, IntentChangedError, withIntentSigningLock, withIntentEntityLock, handOverEarlierOfEntity,
    materializeOrSettle, isRefusedNoteIntent, refusalSettled,
} from '@/lib/data/intentRecovery';
import { noteIntentWaiting } from '@/lib/data/intentRetry';
import { signAndDispatchDurably } from '@/lib/data/storageIntent';
import {
    materializeMessageIntent, ensureOwnDialogKeyPublished, ownSenderMsgKey, trustedRowBase, noteMessageBase,
    pinActiveSession, assertSessionUnchanged, SessionFencedError,
} from '@/lib/data/messageIntent';
import { VaultLockedError } from '@/lib/data/keyCustody';
import { nextOwnerTimestamp } from '@/lib/data/time';
import { computeTails } from '@/lib/data/refs';
import { getAccepted, getAllAcceptedForRelation } from '@/lib/data/acceptedSnapshot';
import { recordOwnObservedTails, getOwnObservedTails, discardOwnObservedTails } from '@/lib/data/ownObservedTails';
import {
    quarantinedEntries, discardEntry, currentSessionToken, sameSessionToken, pendingEntries, awaitServerAccepted, onOutboxChange,
    awaitingApprovalIds,
} from '@/lib/data/outbox';
import { compareFeedOrder } from '@/lib/data/feedOrder';
import { serialized } from '@/lib/data/serialized';
import { loadPointer, savePointer, viewMoved, pointerDialogs, rememberPointerDialog } from '@/lib/data/checkpointAlerts';
import { hiddenMessageLabel } from '@/lib/data/hiddenMessages';
import { createDialogGate } from '@/lib/data/dialogGate';
import { verifyReplicatedRow } from '@/lib/data/rowVerification';
import { projectionReplacement, readAcceptedEvidence } from '@/lib/data/operationLifecycle';
import { decodeContent, contentToText, previewText, isWireMessageId, ContentDecodeError, fileRefsOf, withEditedText } from '@buckitup/pq-client/content';
import {
    CHECKPOINT_VERSION, REDUCER_VERSION, TREE_VERSION,
    deriveFrontierRoot, buildViewTree, diffViewTrees, classifyChanges,
} from '@buckitup/pq-client/checkpoint';
import { prepareUpload, uploadFile, fileAvailability } from '@/lib/data/fileTransfer';
import { openFile } from '@/lib/data/keptFiles';
import { chunkCountOf } from '@buckitup/pq-client/fileCrypto';
import { uploadDigest, reusableUpload, rememberUpload } from '@/lib/data/uploadReuse';
import { prepareNoteUpload } from '@/lib/notes/noteUploads';
import { buildImagePreview, buildVideoPreview, isImageMime, isVideoMime } from '@/lib/data/imageMeta';
import { openVideo } from '@/lib/data/videoStream';
import { getVerifiedSignPkey } from '@/lib/data/cardRegistry';
import { mergeLiveWithCached } from '@/lib/data/readCache';
import { readDialogRow, readDialogRows } from '@/lib/data/dialogCache';
import { settled } from '@/lib/data/shapeLink';
import { withBudget } from '@/lib/withBudget';
import {
    dialogHash as computeDialogHash,
    receiptHash as computeReceiptHash,
    deriveSenderMsgKey,
    unwrapSenderMsgKey,
    decryptContent,
} from '@buckitup/pq-client/dialogs';
import { EncryptionManagerPQ } from '@/libs/EncryptionManagerPQ';
import { contactDialogIdentity, noteDialogIdentity } from '@/lib/data/dialogIdentity';
import { isNoteIdentity } from '@/lib/data/noteDialogs';
import { noteTakesParts } from '@/lib/data/dialogCapabilities';
import { decodeHexOrBase64 } from '@/libs/enigma';

const safeBase64Decode = (str, fieldName) => {
    const result = decodeHexOrBase64(str);
    if (!result) throw new Error(`${fieldName} is empty`);
    return result;
};

export const useDialogsStore = defineStore('dialogs', () => {
    const $userPQ = userPQStore();

    // Cache of derived / unwrapped keys to avoid repeated computation
    const senderMsgKeys = ref({}); // { [dialogHash_authorHash]: Uint8Array }

    // Optimistic (in-flight) items shown in UI before DB round-trip
    const optimisticItems = ref(new Map()); // id -> { type, dialogHash, status, ... }
    let optimisticCounter = 0;
    let lastProjectionCreatedAt = 0;

    // --- dialog writes ---
    // Every write is a durable intent, signed once into an immutable snapshot
    // and sent by the account's sender (intentRecovery → outbox).

    const getSignSkeyBytes = async () => {
        const em = EncryptionManagerPQ.getInstance();
        const keys = await em.exportVaultKeys();
        return safeBase64Decode(keys.sign_skey, 'sign_skey');
    };


    // --- causal refs (refs_map) ---
    // Decrypted refs of a specific revision never change; cache by
    // (message_id, sign_hash). An edit produces a new sign_hash → new entry.
    const decryptedRefsCache = new Map();
    // Whether the feed hides a message row: its label (hiddenMessages.ts) or
    // 'shown', by the same (message_id, sign_hash); see hiddenLabelOf.
    const hiddenLabelCache = new Map();

    // --- session fencing of reads ---
    // A key, and content decrypted with one, belongs to the session it was
    // read in (the outbox session token, sessionGuard.ts). An async read pins
    // the token when it starts and gives nothing out, nor caches anything, if
    // the session changed meanwhile. The caches of keys and decrypted content
    // belong to one session and are emptied the moment another reads them,
    // without waiting for the account watcher below. Signed out, the token is
    // null: reads then share that one null session.
    const sameReadSession = (a, b) => (a === null && b === null) || sameSessionToken(a, b);
    const readSessionEnded = (pinned) => !sameReadSession(pinned, currentSessionToken());
    let cachesSession = null;
    /** The key cache of `session`, emptied with every session-scoped cache when it is not the one they hold. */
    const sessionCaches = (session) => {
        if (!sameReadSession(cachesSession, session)) {
            senderMsgKeys.value = {};
            for (const key of Object.keys(peerKeyRowSigns)) delete peerKeyRowSigns[key];
            decryptedRefsCache.clear();
            hiddenLabelCache.clear();
            firstRevisions.clear();
            noteIdentities.clear();
            for (const key of Object.keys(pendingKeys)) delete pendingKeys[key];
            cachesSession = session;
        }
        return senderMsgKeys.value;
    };

    // Returns null for "unknown" (key not here yet / undecryptable blob) —
    // never cached, so the refs are retried once the key arrives. Caching a
    // failure as {} used to be permanent: the cache key is the immutable
    // revision, while messages DO recover on key arrival, so the two states
    // diverged forever and every later send shipped inflated tails.
    const decryptRefsOf = async (row, colls = null) => {
        const session = currentSessionToken();
        sessionCaches(session);
        const cacheKey = `${row.message_id}|${row.sign_hash}`;
        if (decryptedRefsCache.has(cacheKey)) return decryptedRefsCache.get(cacheKey);

        // Genesis and refs-less revisions legitimately have no map
        if (!row.refs_map_b64) {
            decryptedRefsCache.set(cacheKey, {});
            return {};
        }

        const key = await getSenderMsgKey(row.dialog_hash, row.sender_hash, colls);
        if (!key) return null;

        try {
            const json = await decryptContent(key, row.refs_map_b64);
            if (readSessionEnded(session)) return null;
            const refs = json ? JSON.parse(json) : {};
            decryptedRefsCache.set(cacheKey, refs);
            return refs;
        } catch (e) {
            console.warn('[dialogs] refs decrypt failed for', row.message_id, e);
            return null;
        }
    };

    // ---------- receive verification gate ----------
    //
    // A replicated row is not a message until it verifies (lib/data/dialogGate):
    // author card resolves, signature holds, causal refs admit. One gate per
    // dialog; verdicts feed the render path, which shows unverified rows as
    // such instead of trusting whatever Electric delivered.

    const dialogGates = new Map(); // dialogHash -> gate

    // The gate distinguishes "no key yet" (normal right after joining) from
    // "key present but the blob will not decrypt" (only reachable through a
    // sender bug, since the signature covers the ciphertext).
    // A read whose session ended meanwhile is no verdict on the blob: it is
    // `no_key`, asked again, never the `error` that refuses the row for good.
    const decryptRefsVerdict = async (row, colls = null) => {
        const session = currentSessionToken();
        const key = await getSenderMsgKey(row.dialog_hash, row.sender_hash, colls);
        if (!key) return 'no_key';
        const refs = await decryptRefsOf(row, colls);
        if (readSessionEnded(session)) return 'no_key';
        return refs === null ? 'error' : refs;
    };

    const gateFor = (dialogHash) => {
        let gate = dialogGates.get(dialogHash);
        if (!gate) {
            gate = createDialogGate({
                resolveSignPkey: (userHash) => getVerifiedSignPkey(userHash),
                decryptRefs: decryptRefsVerdict,
            });
            dialogGates.set(dialogHash, gate);
        }
        return gate;
    };

    /**
     * Gate verdict for a replicated message row. See dialogGate for shapes.
     * `colls`: the dialog collections to read keys through (a transient scan
     * bundle); otherwise the registered ones.
     */
    const admitMessageRow = (row, colls = null) => gateFor(row.dialog_hash).admit(row, colls);

    // Reactions and receipts are signed rows too (invariants/02): a forged
    // reaction under a peer's name is the same attack as a forged message.
    // Verdicts are cached by (PK, owner_timestamp) — a re-signed update gets
    // a fresh check, an unchanged row does not re-run ML-DSA on every render.
    const sideRowVerdicts = new Map();

    const admitSideRow = async (row, relation, pkField) => {
        const cacheKey = `${row[pkField]}|${row.owner_timestamp}`;
        const cached = sideRowVerdicts.get(cacheKey);
        if (cached !== undefined) return cached;

        const verification = await verifyReplicatedRow(relation, row, getVerifiedSignPkey);
        if (verification.status === 'unavailable') return false; // card not here yet — retried, not cached

        const ok = verification.status === 'verified';
        sideRowVerdicts.set(cacheKey, ok);
        return ok;
    };

    /** True only for a reaction whose signature verifies against its reactor. */
    const admitReactionRow = (row) => admitSideRow(row, 'dialog_message_reactions', 'reaction_hash');

    /** True only for a receipt whose signature verifies against its peer. */
    const admitReceiptRow = (row) => admitSideRow(row, 'dialog_message_receipts', 'receipt_hash');

    /** True when the gate has admitted ANY presentation for this (message_id,
     * sign_hash) reference — a DAG-reference / "does a revision with this
     * identity exist at all" question. Not exact-row-aware: two different
     * presentations can share a reference (one reusing another's spent
     * sign_hash/sign_b64 over changed fields), so this alone must never
     * promote a *specific* cached UI entry — see isRowAdmitted below. */
    const isMessageAdmitted = (dialogHash, messageId, signHash) =>
        dialogGates.get(dialogHash)?.isAdmitted(messageId, signHash) ?? false;

    const blockedByOf = (dialogHash, row) =>
        (row?.sign_hash && dialogGates.get(dialogHash)?.getBlockedBy(row.message_id, row.sign_hash)) || null;

    const isRevisionTerminal = (dialogHash, messageId, signHash) =>
        dialogGates.get(dialogHash)?.isTerminal(messageId, signHash) ?? false;

    const isRowAdmitted = (dialogHash, row) =>
        dialogGates.get(dialogHash)?.isRowAdmitted(row) ?? false;

    /**
     * A dialog's signed rows in feed order, run through the gate oldest
     * first — parents before their children, as the feed admits — and those
     * the gate admitted. Null when `alive` turns false once the rows are
     * read: nothing is admitted for an account no longer signed in.
     */
    const admittedRowsOf = async (dialogHash, colls, alive = () => true) => {
        await colls.messages.preload().catch(() => { });
        if (!alive()) return null;
        const rows = colls.messages.toArray
            .filter((r) => r.sign_hash)
            .sort((a, b) => compareFeedOrder(a.message_id, a.owner_timestamp, b.message_id, b.owner_timestamp));
        for (const row of rows) await admitMessageRow(row, colls);
        return { rows, admitted: rows.filter((r) => isRowAdmitted(dialogHash, r)) };
    };

    /** Re-checks rows parked on absent author cards; call when user_cards sync. */
    const retryCardAdmissions = async () => {
        for (const gate of dialogGates.values()) await gate.retryAwaitingCards();
    };

    const ownSentMessageIds = new Map(); // dialogHash -> Set(messageId)
    const trackOwnSentMessage = (dialogHash, messageId) => {
        const set = ownSentMessageIds.get(dialogHash) ?? new Set();
        set.add(messageId);
        ownSentMessageIds.set(dialogHash, set);
    };


    // `selfHash`: the author of this side's rows, whose recorded tails are its own.
    const verifiedRefsOf = async (row, selfHash) => {
        if (!row.refs_map_b64) return {};
        if (row.sender_hash === selfHash) {
            const own = await getOwnObservedTails(row.message_id);
            if (own) return own;
        }
        const cacheKey = `${row.message_id}|${row.sign_hash}`;
        return decryptedRefsCache.has(cacheKey) ? decryptedRefsCache.get(cacheKey) : null;
    };

    // `selfHash` is the author of this side's rows: the account, or the notes identity in a note.
    const captureObservedTails = async (dialogHash, ownerHash, selfHash = ownerHash) => {
        const colls = getDialogCollections(dialogHash);
        const resident = colls.messages.toArray.filter((r) => r.sign_hash);
        // A note cites the very rows the gate admitted (isRowAdmitted), not any
        // presentation sharing an admitted revision's reference.
        const inNote = selfHash !== ownerHash;
        const admittedHere = (r) => (inNote ? isRowAdmitted(dialogHash, r) : isMessageAdmitted(dialogHash, r.message_id, r.sign_hash));
        const loaded = resident.filter(admittedHere);

        const knownIds = new Set(loaded.map((r) => r.message_id));
        const accepted = await getAllAcceptedForRelation('dialog_messages');
        const extra = accepted.filter((r) =>
            r.dialog_hash === dialogHash && r.sender_hash === selfHash &&
            r.sign_hash && !knownIds.has(r.message_id) &&
            !isRevisionTerminal(dialogHash, r.message_id, r.sign_hash)
        );
        for (const r of extra) knownIds.add(r.message_id);

        // A note's rows written on another device of the account, already here
        // but not yet through the receive gate (its chat not open): cited once
        // the gate admits them, as every cited revision must be — a signature
        // alone does not settle a row whose parents are missing. Only what is
        // here now: a send never waits for the shape, as a contact's does not.
        const extraOwn = [];
        if (inNote) {
            for (const r of colls.messages.toArray) {
                if (r.sender_hash !== selfHash || !r.sign_hash || knownIds.has(r.message_id)) continue;
                if (isRevisionTerminal(dialogHash, r.message_id, r.sign_hash)) continue;
                if ((await admitMessageRow(r, colls)).status !== 'verified') continue;
                if (!admittedHere(r)) continue;
                knownIds.add(r.message_id);
                extraOwn.push(r);
            }
        }


        const pending = await pendingEntries(ownerHash);
        const extraPending = [];
        for (const entry of pending) {
            if (entry.relation !== 'dialog_messages') continue;
            for (const mutation of entry.mutations) {
                const row = mutation?.modified ?? mutation?.changes ?? null;
                if (!row || row.dialog_hash !== dialogHash || row.sender_hash !== selfHash) continue;
                if (!row.sign_hash || knownIds.has(row.message_id)) continue;
                if (isRevisionTerminal(dialogHash, row.message_id, row.sign_hash)) continue;
                knownIds.add(row.message_id);
                extraPending.push(row);
            }
        }

        const withRefs = await Promise.all(
            [...loaded, ...extra, ...extraOwn, ...extraPending].map(async (r) => ({
                message_id: r.message_id,
                sign_hash: r.sign_hash,
                refs: await verifiedRefsOf(r, selfHash),
            }))
        );
        return computeTails(withRefs);
    };

    const formatTimestamp = (ts) => {
        const d = new Date(ts * 1000);
        return `${d.getHours().toString().padStart(2, '0')}:${d.getMinutes().toString().padStart(2, '0')}`;
    };

    const addOptimisticMessage = (dialogHash, text) => {
        const id = `opt_msg_${++optimisticCounter}_${Date.now()}`;
        return addOptimisticMessageWithId(dialogHash, id, text);
    };

    const addOptimisticMessageWithId = (dialogHash, id, text, ownerTimestamp = null) => {
        const nowSec = ownerTimestamp || Math.floor(Date.now() / 1000);
        optimisticItems.value.set(id, {
            type: 'message',
            id,
            dialogHash,
            text,
            authorName: 'Me',
            isMine: true,
            timestamp: formatTimestamp(nowSec),
            ownerTimestamp: nowSec,
            status: 'sending',
        });
        return id;
    };

    // Optimistic reaction records the DESIRED end state and the deterministic
    // reaction_hash. Reconciliation matches server rows (including tombstones)
    // by hash — an un-react confirms as a tombstone, which carries no emoji,
    // so matching by emoji alone could never confirm removals.
    // One optimistic item per reaction (dialog|message|emoji): the latest toggle
    // replaces it. Its reaction_hash needs the key, so it is filled in at signing.
    const addOptimisticReaction = (dialogHash, messageId, emoji, logicalKey, desiredActive) => {
        for (const [staleId, item] of optimisticItems.value) {
            if (item.type === 'reaction' && item.logicalKey === logicalKey) {
                optimisticItems.value.delete(staleId);
            }
        }
        const id = `opt_react_${++optimisticCounter}_${Date.now()}`;
        optimisticItems.value.set(id, {
            type: 'reaction',
            id,
            dialogHash,
            messageId,
            emoji,
            logicalKey,
            reactionHash: null,
            desiredActive,
            status: 'sending',
        });
        return id;
    };

    const updateOptimisticStatus = (id, status) => {
        const item = optimisticItems.value.get(id);
        if (item) item.status = status;
    };

    const sessionProjections = new Map();

    const setProjectionSignHash = (owner, messageId, signHash) => {
        const item = optimisticItems.value.get(messageId);
        if (item) item.signHash = signHash;
        const tracked = sessionProjections.get(messageId);
        if (tracked) tracked.signHash = signHash;
        updateProjection(owner, messageId, { signHash }).catch((e) =>
            console.error('[dialogs] could not record the signed revision on the projection of', messageId, e));
    };

    const messageIdOfRow = (m) => (m?.modified ?? m?.changes)?.message_id;

    // A note's message keeps no accepted snapshot: its author is the notes
    // identity, not the account. Its row on the shape is the evidence it was
    // delivered: that message, in the projection's dialog, by the notes
    // identity of the account signed in now, verified under its key. A note
    // identity merely known on this device (another account's) never is.
    const deliveredNoteRevision = async (row, { messageId, dialogHash }) => {
        let notesHash = null;
        try {
            notesHash = EncryptionManagerPQ.getInstance().notesUserHash;
        } catch {
            return null;
        }
        if (!row || !notesHash || row.sender_hash !== notesHash || row.message_id !== messageId || row.dialog_hash !== dialogHash) return null;
        const verdict = await verifyReplicatedRow('dialog_messages', row, getVerifiedSignPkey).catch(() => null);
        return verdict?.status === 'verified' ? row : null;
    };

    // `projections`: { id, dialogHash } of each, the dialog it was written in.
    const lifecycleOfProjections = async (owner, projections) => {
        const ids = projections.map((p) => p.id);
        const dialogOf = new Map(projections.map((p) => [p.id, p.dialogHash]));
        const want = new Set(ids);
        const out = new Map();
        const [pending, quarantined, intents] = await Promise.all([
            pendingEntries(owner), quarantinedEntries(owner), intentsOf(owner),
        ]);
        const awaitingApproval = awaitingApprovalIds(pending);
        for (const e of pending) {
            if (e.relation !== 'dialog_messages') continue;
            for (const m of e.mutations || []) {
                const id = messageIdOfRow(m);
                if (!want.has(id)) continue;
                const accepted = e.status === 'server_accepted_pending_reconcile' || !!e.reconciledAt;
                const status = accepted ? 'synced' : awaitingApproval.has(e.id) ? 'awaiting_approval' : 'queued';
                out.set(id, { status, signHash: (m.modified ?? m.changes)?.sign_hash ?? null });
            }
        }
        for (const e of quarantined) {
            if (e.relation !== 'dialog_messages') continue;
            for (const m of e.mutations || []) {
                const id = messageIdOfRow(m);
                if (want.has(id)) out.set(id, { status: 'error', signHash: (m.modified ?? m.changes)?.sign_hash ?? null });
            }
        }
        for (const i of intents.entries) {
            if (i.relation !== 'dialog_messages') continue;
            const id = i.intent?.messageId ?? i.intent?.row?.message_id;
            if (!want.has(id) || out.has(id)) continue;
            const signed = i.intent?.signedMutation;
            out.set(id, { status: signed ? 'queued' : 'awaiting_recovery', signHash: (signed?.modified ?? signed?.changes)?.sign_hash ?? null });
        }
        for (const id of want) {
            if (out.has(id)) continue;
            const accepted = await getAccepted('dialog_messages', id, owner);
            if (accepted?.sign_hash) {
                out.set(id, { status: 'synced', signHash: accepted.sign_hash });
                continue;
            }
            const noteRow = owner === $userPQ.currentUserHash && dialogOf.get(id)
                ? await deliveredNoteRevision(await readDialogRow('dialog_messages', id).catch(() => null), { messageId: id, dialogHash: dialogOf.get(id) })
                : null;
            if (noteRow) out.set(id, { status: 'synced', signHash: noteRow.sign_hash ?? null });
        }
        return out;
    };

    const refreshProjectionStatuses = async (owner) => {
        const hydrated = [...optimisticItems.value.values()].filter((i) => i.type === 'message' && i.hydrated);
        if (!hydrated.length) return;
        const lifecycle = await lifecycleOfProjections(owner, hydrated.map((i) => ({ id: i.id, dialogHash: i.dialogHash })));
        if ($userPQ.currentUserHash !== owner) return;
        for (const item of hydrated) {
            const state = lifecycle.get(item.id);
            if (!state) continue;
            item.status = state.status;
            if (state.signHash) item.signHash = state.signHash;
        }
    };

    const hydration = { owner: null, done: false, attempt: 0, timer: null, running: null };
    const HYDRATION_RETRY_MS = [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000, 30000];

    const scheduleHydrationRetry = (owner) => {
        if (hydration.timer || hydration.owner !== owner) return;
        const delay = HYDRATION_RETRY_MS[hydration.attempt];
        if (delay === undefined) {
            console.error('[dialogs] message projections could not be restored after repeated attempts');
            return;
        }
        hydration.attempt++;
        hydration.timer = setTimeout(() => {
            hydration.timer = null;
            void hydrateProjections(owner);
        }, delay);
    };

    const hydrateProjections = (owner) => {
        if (!owner || $userPQ.currentUserHash !== owner) return Promise.resolve();
        if (hydration.owner === owner && hydration.running) return hydration.running;
        hydration.owner = owner;
        hydration.running = (async () => {
            let unresolved = 0;
            try {
                const { projections } = await projectionsOf(owner);
                if ($userPQ.currentUserHash !== owner) return;
                const pending = projections.filter((p) => !optimisticItems.value.has(p.messageId));
                const lifecycle = pending.length ? await lifecycleOfProjections(owner, pending.map((p) => ({ id: p.messageId, dialogHash: p.dialogHash }))) : new Map();
                if ($userPQ.currentUserHash !== owner) return;
                for (const p of pending) {
                    const state = lifecycle.get(p.messageId);
                    if (!state) { unresolved++; continue; }
                    sessionProjections.set(p.messageId, { dialogHash: p.dialogHash, signHash: state.signHash ?? p.signHash ?? null });
                    optimisticItems.value.set(p.messageId, {
                        type: 'message', id: p.messageId, dialogHash: p.dialogHash, text: p.text,
                        authorName: 'Me', isMine: true, timestamp: formatTimestamp(p.ownerTimestamp),
                        ownerTimestamp: p.ownerTimestamp, status: state.status,
                        signHash: state.signHash ?? p.signHash ?? null, hydrated: true,
                    });
                }
                hydration.done = unresolved === 0;
                if (hydration.done) hydration.attempt = 0;
            } catch (e) {
                console.warn('[dialogs] message projections not restorable yet — retrying:', e?.message ?? e);
                hydration.done = false;
            } finally {
                hydration.running = null;
            }
            if (!hydration.done) scheduleHydrationRetry(owner);
        })();
        return hydration.running;
    };

    const ensureProjectionsHydrated = () => {
        const owner = $userPQ.currentUserHash;
        if (!owner || (hydration.owner === owner && hydration.done)) return Promise.resolve();
        return hydrateProjections(owner);
    };

    const retireProjections = async (dialogHash, canonicalRows) => {
        const owner = $userPQ.currentUserHash;
        if (!owner) return;
        const candidates = new Map(sessionProjections);
        for (const item of optimisticItems.value.values()) {
            if (item.type === 'message') candidates.set(item.id, { dialogHash: item.dialogHash });
        }
        for (const [id, p] of candidates) {
            if (p.dialogHash !== dialogHash) continue;
            const row = canonicalRows.get(id);
            if (!row) continue;
            const decision = owner === $userPQ.currentUserHash && await deliveredNoteRevision(row, { messageId: id, dialogHash }) ? { replace: true }
                : await projectionReplacement('dialog_messages', id, owner, row, getVerifiedSignPkey).catch((e) => {
                    console.warn('[dialogs] projection kept — its lifecycle could not be read:', id, e?.message ?? e);
                    return { replace: false };
                });
            if (!decision.replace || $userPQ.currentUserHash !== owner) continue;
            optimisticItems.value.delete(id);
            if (!sessionProjections.has(id)) continue;
            sessionProjections.delete(id);
            removeProjection(id).catch((e) =>
                console.error('[dialogs] retired projection not removed from disk (retired again after the next reload):', id, e));
        }
    };

    const retireReactionProjections = async (ids, rowOfReaction) => {
        const owner = $userPQ.currentUserHash;
        if (!owner) return;
        for (const id of ids) {
            const item = optimisticItems.value.get(id);
            if (item?.type !== 'reaction') continue;
            const decision = await projectionReplacement(
                'dialog_message_reactions', item.reactionHash, owner, rowOfReaction(item.reactionHash), getVerifiedSignPkey
            ).catch(() => ({ replace: false }));
            if (decision.replace && $userPQ.currentUserHash === owner && optimisticItems.value.get(id) === item) {
                optimisticItems.value.delete(id);
            }
        }
    };

    let projectionRefresh = null;
    const scheduleProjectionRefresh = (changedOwner) => {
        const owner = $userPQ.currentUserHash;
        if (!owner || changedOwner !== owner || projectionRefresh) return;
        projectionRefresh = Promise.resolve()
            .then(() => (hydration.done ? null : hydrateProjections(owner)))
            .then(() => refreshProjectionStatuses(owner))
            .catch((e) => console.warn('[dialogs] projection status refresh failed:', e))
            .finally(() => { projectionRefresh = null; });
    };
    const acceptanceRevision = ref(0);
    onOutboxChange((changedOwner) => {
        if (changedOwner === $userPQ.currentUserHash) acceptanceRevision.value++;
        scheduleProjectionRefresh(changedOwner);
    });
    onIntentChange(scheduleProjectionRefresh);

    const removeOptimisticItem = (id) => {
        optimisticItems.value.delete(id);
    };

    const discardQuarantinedFor = async (relation, matchField, matchValue) => {
        const userHash = $userPQ.currentUserHash;
        if (!userHash) return;
        for (const entry of await quarantinedEntries(userHash)) {
            if (entry.relation !== relation) continue;
            const row = entry.mutations[0]?.modified ?? entry.mutations[0]?.changes;
            if (row?.[matchField] === matchValue) await discardEntry(entry.id);
        }
    };

    const discardMessageLifecycle = async (messageId) => {
        await removeProjection(messageId);
        sessionProjections.delete(messageId);
        await discardQuarantinedFor('dialog_messages', 'message_id', messageId);
        const owner = $userPQ.currentUserHash;
        if (!owner) return;
        for (const i of (await intentsOf(owner)).entries) {
            if (i.relation !== 'dialog_messages') continue;
            if ((i.intent?.messageId ?? i.intent?.row?.message_id) === messageId) await resolveIntent(i.id, { outcome: 'discarded' });
        }
    };

    const discardReactionLifecycle = async (item) => {
        const owner = $userPQ.currentUserHash;
        if (owner) {
            for (const entry of (await intentsOf(owner)).entries) {
                const intent = entry.intent;
                if (intent?.kind !== 'reaction' || `${intent.dialogHash}|${intent.messageId}|${intent.emoji}` !== item.logicalKey) continue;
                await withIntentSigningLock(entry.id, async () => {
                    const fresh = await getIntent(entry.id);
                    if (fresh && isUnsignedDialogIntent(fresh.intent)) await resolveIntent(entry.id, { outcome: 'discarded' });
                });
            }
        }
        if (item.reactionHash) await discardQuarantinedFor('dialog_message_reactions', 'reaction_hash', item.reactionHash);
    };

    const discardFailedItem = (id) => {
        const item = optimisticItems.value.get(id);
        removeOptimisticItem(id);
        if (!item) return;
        const cleanup = item.type === 'message'
            ? discardMessageLifecycle(id)
            : item.type === 'reaction'
                ? discardReactionLifecycle(item)
                : null;
        cleanup?.catch((e) => console.warn('[dialogs] could not discard quarantined entry for', id, e));
    };

    // The note dialogs of this session, by dialog hash (dialogIdentity.ts). A
    // dialog not here is a contact dialog of the signed-in account, as every
    // dialog was before notes. One of the session-scoped caches (sessionCaches),
    // so a note's identity never outlives the session its context was made in.
    const noteIdentities = new Map();

    /**
     * Who "me" is in a dialog: `peerHash` names a contact dialog, `{ noteId }`
     * a note of the signed-in account. Null while signed out. A note's identity
     * is remembered for the session: rows of its dialog decrypt and count as
     * own under the notes identity from then on.
     */
    const getDialogIdentity = (target) => {
        const owner = $userPQ.currentUserHash;
        if (!owner) return null;
        if (typeof target === 'string') return contactDialogIdentity(owner, target);
        const em = EncryptionManagerPQ.getInstance();
        // `{ notePeer }`: a recovered note, known by its peer alone (noteDialogDirectory).
        const ctx = target.notePeer !== undefined ? em.recoveredNoteDialog(target.notePeer) : em.noteDialog(target.noteId);
        const identity = noteDialogIdentity(owner, ctx);
        sessionCaches(currentSessionToken());
        noteIdentities.set(identity.dialogHash, identity);
        return identity;
    };

    /** What an intent records of the note it is for: its id, or a recovered note's peer. */
    const noteRefOf = (note) => (!note ? {} : note.noteId !== null ? { noteId: note.noteId } : { notePeer: note.peerHash });

    /** The author of this side's rows in `dialogHash`: the notes identity in a note known to this session, the account otherwise. */
    const selfHashOf = (dialogHash) => {
        sessionCaches(currentSessionToken());
        return noteIdentities.get(dialogHash)?.selfHash ?? $userPQ.currentUserHash;
    };

    // A contact of the account: neither a note (`{ noteId }`) nor an identity
    // of the account's notes (noteDialogs.ts). What only a contact's dialog
    // takes — reactions, receipts, checkpoints, the account's dialog key,
    // gallery grants and reads — is refused or skipped for anything else,
    // whoever asks; a note's message and its revisions take `{ noteId }`.
    const isContact = (target) => typeof target === 'string' && !isNoteIdentity(target);
    const contactPeer = (target, what) => {
        if (isContact(target)) return target;
        throw Object.assign(new Error(typeof target === 'string'
            ? `This is an identity of the account's notes, not a contact: it takes no ${what}`
            : `A note takes no ${what}`), { permanent: true });
    };

    const getDialogHash = (target) => {
        if (!$userPQ.currentUserHash) return null;
        if (typeof target !== 'string') return getDialogIdentity(target).dialogHash;
        return computeDialogHash($userPQ.currentUserHash, target);
    };

    // In-flight guard for dialog-key creation. Keyed by the PK of the row
    // being created, (dialog_hash, sender_hash): dialog_hash alone identifies
    // the DIALOG, which holds two key rows — one per direction — and is the
    // same value for both participants, so it does not identify "my" row.
    // Without this, two rapid first messages both see the row missing and both
    // publish a key: the sender_msg_key is deterministic, but its wrapping is
    // not (ML-KEM encapsulation and the GCM nonce are random), so the loser is
    // NOT an idempotent retry and fails permanently on the PK conflict.
    const pendingDialogInit = new Map();

    const initDialogKeys = async (peerHash) => {
        const dialogHash = getDialogHash(contactPeer(peerHash, 'dialog key of the account'));
        if (!dialogHash) throw new Error("Not logged in");

        // Capture once: reading the store repeatedly could straddle an account
        // switch and desync the guard key from the row being written.
        const myHash = $userPQ.currentUserHash;
        const initKey = `${dialogHash}|${myHash}`;

        const inFlight = pendingDialogInit.get(initKey);
        if (inFlight) return inFlight;

        const promise = initDialogKeysUnguarded(peerHash, dialogHash, myHash);
        pendingDialogInit.set(initKey, promise);
        try {
            return await promise;
        } finally {
            if (pendingDialogInit.get(initKey) === promise) {
                pendingDialogInit.delete(initKey);
            }
        }
    };

    /**
     * Get or initialize keys for a dialog with a peer.
     * Always call through initDialogKeys — never directly.
     */
    const initDialogKeysUnguarded = async (peerHash, dialogHash, myHash) => {
        const cacheKey = `${dialogHash}_${myHash}`;

        if (sessionCaches(currentSessionToken())[cacheKey]) return dialogHash;

        const token = pinActiveSession(myHash, 'initDialogKeys:start');
        await ensureOwnDialogKeyPublished(peerHash, dialogHash, myHash, token);
        const key = await ownSenderMsgKey(peerHash);
        assertSessionUnchanged(token, 'initDialogKeys:beforeCache');
        sessionCaches(token)[cacheKey] = key;
        return dialogHash;
    };

    /**
     * Get a senderMsgKey (either ours or peer's)
     */
    const pendingKeys = {};

    const peerKeyRowSigns = {};

    const peerKeyRowChanged = (dialogHash, authorHash, colls, cacheKey) => {
        if (!(cacheKey in peerKeyRowSigns)) return false;
        try {
            const live = (colls ?? getDialogCollections(dialogHash)).keys.get(`${dialogHash}|${authorHash}`);
            return !!live?.sign_b64 && live.sign_b64 !== peerKeyRowSigns[cacheKey];
        } catch {
            return false;
        }
    };

    // A key read in one session is kept and given out only while that session
    // is current: a read still running when it ends returns null and caches
    // nothing, and a later session never joins it (pendingKeys by session).
    const getSenderMsgKey = async (dialogHash, authorHash, colls = null) => {
        const session = currentSessionToken();
        const cache = sessionCaches(session);
        const cacheKey = `${dialogHash}_${authorHash}`;
        if (cache[cacheKey] && peerKeyRowChanged(dialogHash, authorHash, colls, cacheKey)) {
            delete cache[cacheKey];
            delete peerKeyRowSigns[cacheKey];
        }
        if (cache[cacheKey]) return cache[cacheKey];
        const pending = pendingKeys[cacheKey];
        if (pending && sameReadSession(pending.session, session)) return pending.promise;

        // Read once, at the start: the account and the note this read is for.
        const me = $userPQ.currentUserHash;
        const note = noteIdentities.get(dialogHash);
        const keep = (key, keyRowSign = null) => {
            if (readSessionEnded(session)) return null;
            sessionCaches(session)[cacheKey] = key;
            if (keyRowSign) peerKeyRowSigns[cacheKey] = keyRowSign;
            return key;
        };

        const promise = (async () => {
            const dialogColls = colls ?? getDialogCollections(dialogHash);
            const rowKey = `${dialogHash}|${authorHash}`;
            // A note's key is derived here; its row only says the key stands.
            // While the note's shape is not live, the row this device saw
            // accepted says so without waiting for it (messageIntent.ts does
            // the same before a send).
            if (note && authorHash === note.selfHash && !(await liveNow(dialogColls.keys))) {
                const accepted = await readAcceptedEvidence('dialog_keys', rowKey, me, note.selfHash).catch(() => null);
                if (accepted?.kind === 'present' && !accepted.row.deleted_flag && accepted.row.peer_hash === note.peerHash) {
                    return keep(await note.ownSenderMsgKey());
                }
            }
            let liveRow;
            let preloadFailed = false;
            try {
                const keysState = await settled(dialogColls.keys);
                if (keysState.state === 'failed') throw keysState.error;
                liveRow = dialogColls.keys.get(rowKey);
            } catch {
                preloadFailed = true;
                try {
                    liveRow = dialogColls.keys.get(rowKey);
                } catch {
                    liveRow = undefined;
                }
            }
            const keyRow = liveRow ?? (preloadFailed ? await readDialogRow('dialog_keys', rowKey) : null);
            if (!keyRow || keyRow.dialog_hash !== dialogHash || keyRow.sender_hash !== authorHash) return null;
            if ((await verifyReplicatedRow('dialog_keys', keyRow, getVerifiedSignPkey)).status !== 'verified') return null;
            if (keyRow.deleted_flag) return null;

            // A note's rows are all the notes identity's, under the key its
            // session's context derives; the note peer writes nothing.
            if (note) {
                if (authorHash !== note.selfHash || keyRow.peer_hash !== note.peerHash) return null;
                return keep(await note.ownSenderMsgKey());
            }

            // Is it our own key?
            if (authorHash === me) {
                const em = EncryptionManagerPQ.getInstance();
                const keys = await em.exportVaultKeys();
                const signSkey = safeBase64Decode(keys.sign_skey, 'sign_skey');
                const kemSkey = safeBase64Decode(keys.crypt_skey, 'crypt_skey');

                return keep(deriveSenderMsgKey(signSkey, kemSkey, keyRow.peer_hash));
            }

            // It's a peer's key, we need to decap and unwrap — only one wrapped for us
            if (keyRow.peer_hash !== me) return null;
            const em = EncryptionManagerPQ.getInstance();
            const keys = await em.exportVaultKeys();
            const cryptSkey = safeBase64Decode(keys.crypt_skey, 'crypt_skey');

            const unwrapped = await unwrapSenderMsgKey(
                cryptSkey,
                keyRow.peer_kem_wrap_key_b64,
                keyRow.peer_wrapped_msg_key_b64
            );

            return keep(unwrapped, keyRow.sign_b64);
        })();

        const entry = { session, promise };
        pendingKeys[cacheKey] = entry;
        promise.finally(() => { if (pendingKeys[cacheKey] === entry) delete pendingKeys[cacheKey]; }).catch(() => {});
        const key = await promise;
        return readSessionEnded(session) ? null : key;
    };

    // `target` is a contact's peerHash, or `{ noteId }` for a note of the
    // account: its message is the notes identity's — text, quotes of its own
    // messages, and files the notes identity uploaded (dialogCapabilities.ts).
     const captureMessageIntent = async (target, content, messageId = null, ownerTimestamp = null, kind = 'message') => {
        const parts = typeof content === 'string' ? [{ kind: 'text', text: content }] : content;
        const ownerHash = $userPQ.currentUserHash;
        const note = typeof target === 'string' || !ownerHash ? null : getDialogIdentity(target);
        if (!note) contactPeer(target, 'message from the account');
        if (note && note.noteId === null) throw Object.assign(new Error('A recovered note takes no new message: it can only be read or deleted'), { permanent: true });
        if (note && kind !== 'message') throw new Error(`A note takes messages only, not ${kind}`);
        if (note && !noteTakesParts(parts)) throw new Error('A note takes text, replies and files only');
        const peerHash = note ? note.peerHash : target;
        const dialogHash = note ? note.dialogHash : getDialogHash(target);
        if (!dialogHash) throw new Error('Not logged in');

        const projectionCreatedAt = kind === 'message'
            ? (lastProjectionCreatedAt = Math.max(Date.now(), lastProjectionCreatedAt + 1))
            : null;
        if (!messageId) {
            const { v7 } = await import('uuid');
            messageId = "dmsg_" + v7();
        }

        const token = pinActiveSession(ownerHash, 'captureMessageIntent:start');
        const nowSec = ownerTimestamp || nextOwnerTimestamp();

        const observedTails = await captureObservedTails(dialogHash, ownerHash, note?.selfHash);
        assertSessionUnchanged(token, 'captureMessageIntent:beforeCommit');

        await recordOwnObservedTails(messageId, observedTails, ownerHash);

        const notStored = () => new Error('This action could not be stored for sending. Nothing was sent — try again.');
        if (kind === 'message') {
            try {
                await saveProjection({
                    messageId, owner: ownerHash, relation: 'dialog_messages', dialogHash, peerHash,
                    ownerTimestamp: nowSec, createdAt: projectionCreatedAt, text: contentToText(parts), signHash: null,
                });
            } catch (e) {
                console.error('[dialogs] message projection not durable — the send is refused:', e);
                await discardOwnObservedTails(messageId, ownerHash);
                throw notStored();
            }
            sessionProjections.set(messageId, { dialogHash, signHash: null });
        }

        const payload = {
            kind, relation: 'dialog_messages', peerHash, dialogHash, messageId, ownerHash, ownerTimestamp: nowSec, parts, observedTails,
            ...noteRefOf(note),
        };
        const intentId = await enqueueIntent(payload, ownerHash, 'dialog_messages');
        if (intentId === null) {
            await discardOwnObservedTails(messageId, ownerHash);
            if (kind === 'message') {
                sessionProjections.delete(messageId);
                await removeProjection(messageId).catch((e) => console.error('[dialogs] orphan projection left behind (never shown):', messageId, e));
            }
            throw notStored();
        }
        trackOwnSentMessage(dialogHash, messageId);
        try {
            // The hook serves contact dialogs (gallery grants); a note has no contact.
            if (!note) ownSendHook?.(peerHash, parts, ownerHash);
        } catch (e) {
            console.warn('[dialogs] own-send hook failed:', e);
        }
        return { intentId, payload, token };
    };

    // Told of every message this account stores for sending, after it is
    // durable, as (peerHash, parts, ownerHash) — the avatars store sends its
    // gallery grant into a dialog from here. One hook; setting it replaces it.
    let ownSendHook = null;
    const onOwnSend = (hook) => { ownSendHook = hook; };

    const followPeerMessages = (peerHash, onChange) => {
        if (!isContact(peerHash)) return () => { };
        const dialogHash = getDialogHash(peerHash);
        if (!dialogHash || peerHash === $userPQ.currentUserHash) return () => { };
        const sub = getDialogCollections(dialogHash).messages.subscribeChanges((changes) => { if (changes.length) onChange(); });
        return () => sub.unsubscribe();
    };

    const intentAwaitsRecovery = async (intentId, ownerHash) => {
        const entry = await getIntent(intentId).catch(() => null);
        return !!entry && entry.userHash === ownerHash && entry.intent?.resolved !== true;
    };

    const dispatchMessageIntent = async (intentId, payload, token, onStatus) => {
        const reportOutcome = (acceptance) => acceptance.then((outcome) => {
            try {
                assertSessionUnchanged(token, 'dispatchMessageIntent:acceptanceCallback');
            } catch {
                return;
            }
            if (outcome.kind === 'accepted') onStatus?.('synced');
            else onStatus?.('error', outcome.kind === 'rejected' ? outcome.error : 'discarded before delivery');
        });
        let durableOutboxId = null;
        try {
            assertSessionUnchanged(token, 'dispatchMessageIntent:start');
            onStatus?.('syncing');
            const { dispatchPromise } = await withIntentEntityLock(payload, async () => {
                const readyRow = await materializeOrSettle(intentId, payload, token, materializeMessageIntent);
                assertSessionUnchanged(token, 'dispatchMessageIntent:beforeSigning');
                const signSkey = await getSignSkeyBytes().catch((e) => {
                    throw new VaultLockedError(String(e?.message ?? e));
                });
                assertSessionUnchanged(token, 'dispatchMessageIntent:afterSignSkey');
                const { durable, dispatchPromise } = signAndDispatchDurably((onLinked) => signAndDispatchIntent(intentId, readyRow, signSkey, {
                    token,
                    onLinked,
                    onDurable: (outboxId) => { durableOutboxId = outboxId; },
                    onSigned: (mutation) => {
                        const signHash = (mutation?.modified ?? mutation?.changes)?.sign_hash;
                        if (signHash) setProjectionSignHash(payload.ownerHash, payload.messageId, signHash);
                    },
                }));
                await durable;
                return { dispatchPromise };
            });
            const handle = await dispatchPromise;
            if (handle.phase === 'accepted') {
                try {
                    assertSessionUnchanged(token, 'dispatchMessageIntent:beforeAcceptedCallback');
                } catch {
                    return;
                }
                onStatus?.('synced');
            } else {
                if (handle.held?.reason === 'awaiting_approval') onStatus?.('awaiting_approval');
                reportOutcome(handle.outboxId ? awaitServerAccepted(handle.outboxId, payload.ownerHash) : handle.acceptance);
            }
        } catch (e) {
            if (e instanceof VaultLockedError) {
                console.warn('[dialogs] dispatchMessageIntent awaiting unlock:', e.message);
                onStatus?.('awaiting_unlock', e);
                return;
            }
            if (e instanceof SessionFencedError) {
                console.warn('[dialogs] dispatchMessageIntent aborted (session fenced):', e.message);
                onStatus?.('error', e);
                return;
            }
            if (durableOutboxId && !(e instanceof IngestError && e.permanent)) {
                console.warn('[dialogs] dispatchMessageIntent queued for retry:', e);
                onStatus?.('queued', e);
                reportOutcome(awaitServerAccepted(durableOutboxId, payload.ownerHash));
                return;
            }
            const permanent = e?.permanent === true || e instanceof DurabilityError;
            // A note's message refused for good is an error once it is settled;
            // until then it stays stored, and the next recovery settles it.
            const refusedUnsettled = isRefusedNoteIntent(payload, e) && !refusalSettled(e);
            if (!durableOutboxId && (!permanent || refusedUnsettled) && await intentAwaitsRecovery(intentId, payload.ownerHash)) {
                console.warn('[dialogs] dispatchMessageIntent left for recovery:', e);
                noteIntentWaiting(payload.ownerHash);
                onStatus?.('awaiting_recovery', e);
                return;
            }
            console.error('[dialogs] dispatchMessageIntent failed:', e);
            onStatus?.('error', e);
        }
    };

    // `target`: a contact's peerHash, or `{ noteId }` (captureMessageIntent).
    const sendMessage = async (target, content, onStatus, messageId = null, ownerTimestamp = null, kind = 'message') => {
        const { intentId, payload, token } = await captureMessageIntent(target, content, messageId, ownerTimestamp, kind);
        dispatchMessageIntent(intentId, payload, token, onStatus);
        return payload.messageId;
    };

    const writeChains = new Map();
    const chainRuns = new Map();
    const captureLocks = new Map();
    const signedOf = new Map();

    const lastIntentOf = async (owner, belongs) => {
        const { entries } = await intentsOf(owner);
        return entries.filter((e) => belongs(e.intent)).at(-1) ?? null;
    };

    /**
     * Folds `change` into a stored intent nobody has started signing, under
     * the intent's signing lock. 'signed' when it is past that point.
     */
    const updateUnsignedIntent = (intentId, change) => withIntentSigningLock(intentId, async () => {
        const fresh = await getIntent(intentId);
        if (!fresh || !isUnsignedDialogIntent(fresh.intent)) return 'signed';
        return (await updateIntent(intentId, change(fresh.intent))) ? 'updated' : 'failed';
    });

    /** Builds, signs and hands over one stored dialog intent; null when there was nothing to write. */
    const dispatchDialogIntent = async (intentId, token, onSigned) => {
        for (let attempt = 0; ; attempt++) {
            assertSessionUnchanged(token, 'dispatchDialogIntent:start');
            const entry = await getIntent(intentId);
            if (!entry) throw new Error(`intent ${intentId} not found — nothing to sign or replay`);
            const stored = entry.intent;
            const unsigned = isUnsignedDialogIntent(stored);
            try {
                const dispatching = await withIntentEntityLock(stored, async () => {
                    const signSkey = await getSignSkeyBytes().catch((e) => { throw new VaultLockedError(String(e?.message ?? e)); });
                    await handOverEarlierOfEntity(intentId, stored, token, signSkey, materializeMessageIntent);
                    const readyRow = unsigned ? await materializeOrSettle(intentId, stored, token, materializeMessageIntent) : stored;
                    if (readyRow === null) {
                        await resolveIntent(intentId, { outcome: 'noop' });
                        return null;
                    }
                    const { durable, dispatchPromise } = signAndDispatchDurably((onLinked) =>
                        signAndDispatchIntent(intentId, readyRow, signSkey, { token, onSigned, onLinked, builtFrom: unsigned ? stored : undefined }));
                    await durable;
                    return { dispatchPromise };
                });
                return dispatching ? await dispatching.dispatchPromise : null;
            } catch (e) {
                if (e instanceof IntentChangedError && attempt < 5) continue; // a later action changed it: build that
                // Under the intent's lock: a toggle folded in meanwhile is not overwritten.
                if (e instanceof VaultLockedError) {
                    await withIntentSigningLock(intentId, () => markIntentAwaitingUnlock(intentId, token.userHash)).catch(() => false);
                }
                throw e;
            }
        }
    };

    /** Runs an intent's dispatch in its chain, once; resolves after its acceptance. */
    // `onHeld(handle)`: the write is stored and held for the device owner's
    // approval. The chain still waits for its acceptance — the next write of
    // this chain builds on it — but the caller can say so now.
    // `onQueued(handle)`: the write is in the outbox, not yet accepted.
    const runOnChain = (chainKey, intentId, token, onSigned, onHeld, onQueued) => {
        const running = chainRuns.get(intentId);
        if (running) return running;
        const run = serialized(writeChains, chainKey, async () => {
            const handle = await dispatchDialogIntent(intentId, token, (mutation) => {
                const row = mutation?.changes ?? mutation?.modified;
                signedOf.set(intentId, { signHash: row?.sign_hash ?? null, ownerTimestamp: row?.owner_timestamp ?? null });
                onSigned?.(row);
            });
            if (handle?.held?.reason === 'awaiting_approval') onHeld?.(handle);
            if (handle && handle.phase !== 'accepted') onQueued?.(handle);
            if (handle) await handle.acceptance;
            return handle;
        });
        chainRuns.set(intentId, run);
        const forget = () => { if (chainRuns.get(intentId) === run) chainRuns.delete(intentId); };
        run.then(forget, forget);
        return run;
    };

    // The action is stored: a locked vault only defers it to the unlock, whose
    // recovery finishes it — not a failure, and nothing to do again.
    const awaitsUnlock = (run) => run.then(() => false, (e) => {
        if (e instanceof VaultLockedError) return true;
        throw e;
    });

    // Whether a stored revision is still on its way after `error`: its intent
    // awaits recovery, or its outbox entry waits for the next attempt.
    const durablyQueued = async (intentId, owner, error) => {
        if (error?.permanent === true || error instanceof SessionFencedError || error instanceof DurabilityError) return false;
        if (error instanceof IngestError && error.permanent) return false;
        const entry = await getIntent(intentId).catch(() => null);
        if (!entry || entry.userHash !== owner) return false;
        if (entry.intent?.resolved !== true) return true;
        if (entry.intent.outcome !== 'durably-dispatched' || !entry.intent.ref) return false;
        return (await pendingEntries(owner).catch(() => [])).some((e) => e.id === entry.intent.ref);
    };

    // `queuedOutcome` (a note's revision): 'queued' once the revision is stored
    // and waits to go — behind an earlier write of its message, offline, or
    // after a failed attempt it is retried from — rather than settling with
    // its delivery; a failure that leaves nothing to send rejects.
    const revisionOutcome = (chainKey, intentId, token, { queuedOutcome = false } = {}) => new Promise((resolve, reject) => {
        if (queuedOutcome && writeChains.has(chainKey)) resolve('queued');
        const run = runOnChain(chainKey, intentId, token, undefined, () => resolve('awaiting_approval'),
            queuedOutcome ? () => resolve('queued') : undefined);
        awaitsUnlock(run).then((locked) => resolve(locked ? 'awaiting_unlock' : 'dispatched'), async (e) => {
            if (queuedOutcome && await durablyQueued(intentId, token.userHash, e)) resolve('queued');
            // refused, but still stored: reported refused once recovery settles it
            else if (queuedOutcome && e?.permanent === true && !refusalSettled(e) && await intentAwaitsRecovery(intentId, token.userHash)) resolve('awaiting_recovery');
            else reject(e);
        });
    });

    const messageChainOf = (messageId) => (intent) =>
        ((intent?.kind === 'edit' || intent?.kind === 'delete') && intent.messageId === messageId)
        || (intent?.kind === 'ready-row' && intent.relation === 'dialog_messages' && intent.row?.message_id === messageId);

    /**
     * This side's own message, as far as it is known here without any key:
     * the account's, or in a note (`note`) the notes identity's, of that note
     * exactly, from what is known here without waiting for the note's shape.
     */
    const ownMessageBase = async (dialogHash, messageId, myHash, token, step, note = null) => {
        const current = note
            ? await noteMessageBase({ dialogHash, authorHash: note.selfHash }, messageId, myHash)
            : await trustedRowBase('dialog_messages', messageId, myHash, dialogHash);
        assertSessionUnchanged(token, `${step}:afterBase`);
        if (!current) throw new Error('Message not found');
        if (current.sender_hash !== (note ? note.selfHash : myHash)) throw new Error(`Cannot ${step === 'editMessage' ? 'edit' : 'delete'}: not owner`);
        return current;
    };

    // The dialog a revision is for: a contact's peerHash, or `{ noteId }` for a
    // note of the account, whose messages are the notes identity's.
    const revisionTarget = (target) => {
        const myHash = $userPQ.currentUserHash;
        const note = typeof target === 'string' || !myHash ? null : getDialogIdentity(target);
        if (!note) contactPeer(target, 'revision from the account');
        return {
            myHash,
            note,
            peerHash: note ? note.peerHash : target,
            dialogHash: note ? note.dialogHash : getDialogHash(target),
            selfHash: note ? note.selfHash : myHash,
        };
    };

    const currentPartsOf = async (row, token) => {
        const decrypted = await decryptMessageRow(row);
        assertSessionUnchanged(token, 'editMessage:afterContent');
        if (!decrypted.decrypted) throw new Error('This message cannot be edited: its current content could not be read.');
        return decrypted.parts;
    };

    /**
     * Edit a message (owner only). Stored first — the new content and the
     * refs observed now; an edit not yet signed takes a newer one's content.
     */
    // `target`: a contact's peerHash, or `{ noteId }` (revisionTarget). A
    // note's edit resolves `queued` once stored when it cannot go now, and
    // rejects only when nothing is left to send.
    const editMessage = async (target, messageId, newText) => {
        const { myHash, note, peerHash, dialogHash, selfHash } = revisionTarget(target);
        const token = pinActiveSession(myHash, 'editMessage:start');
        carriesMemo.delete(`${myHash}|${dialogHash}`);
        const current = await ownMessageBase(dialogHash, messageId, myHash, token, 'editMessage', note);
        if (note && note.noteId === null) throw Object.assign(new Error('A recovered note takes no edit: it can only be read or deleted'), { permanent: true });
        if (note && current.deleted_flag) throw new Error('This message was deleted: it takes no edit');
        // The new text in the message's current content, its quote kept. A
        // note's content not readable here yet (its key still queued) cannot
        // be kept: the edit is the new text alone.
        const parts = typeof newText !== 'string' ? newText
            : note ? await currentPartsOf(current, token).then((current) => withEditedText(current, newText), () => [{ kind: 'text', text: newText }])
            : withEditedText(await currentPartsOf(current, token), newText);
        if (note && !noteTakesParts(parts)) throw new Error('A note takes text, replies and files only');
        const chainKey = `msg:${messageId}`;

        const intentId = await serialized(captureLocks, chainKey, async () => {
            const observedTails = await captureObservedTails(dialogHash, myHash, selfHash);
            assertSessionUnchanged(token, 'editMessage:beforeCommit');
            const last = await lastIntentOf(myHash, messageChainOf(messageId));
            // A retraction stored and not yet built is not in any row yet.
            if (note && last?.intent?.kind === 'delete') throw new Error('This message was deleted: it takes no edit');
            if (last?.intent?.kind === 'edit' && isUnsignedDialogIntent(last.intent)) {
                // The pending edit keeps its own refs; only its content is the newer one.
                const outcome = await updateUnsignedIntent(last.id, (intent) => ({ ...intent, parts }));
                if (outcome === 'updated') return last.id;
                if (outcome === 'failed') throw new Error('This edit could not be stored for sending. Nothing was sent — try again.');
            }
            const id = await enqueueIntent(
                { kind: 'edit', relation: 'dialog_messages', peerHash, dialogHash, messageId, ownerHash: myHash, parts, observedTails, ...noteRefOf(note) },
                myHash,
                'dialog_messages'
            );
            if (id === null) throw new Error('This action could not be stored for sending. Nothing was sent — try again.');
            return id;
        });

        const outcome = await revisionOutcome(chainKey, intentId, token, { queuedOutcome: !!note });
        if (outcome === 'awaiting_unlock') {
            return { messageId, status: 'awaiting_unlock', signHash: null, ownerTimestamp: null };
        }
        const signed = signedOf.get(intentId);
        return { messageId, status: outcome, signHash: signed?.signHash ?? null, ownerTimestamp: signed?.ownerTimestamp ?? null };
    };

    // ---------- file transport (§1.5, §2.1–2.3) ----------

    /**
     * Uploads one attachment and returns its content part.
     *
     * An image or video announces its shape (aspect ratio + ThumbHash) so
     * the receiver lays it out before downloading; anything that will not
     * decode travels as a plain file rather than claiming a preview it does
     * not have. Previews are computed here, from the plaintext — the device
     * never sees it, so nowhere else can compute them.
     */
    // `noteId`: a file of that named note, uploaded by the notes identity
    // (noteUploads.ts) — it signs the chunks and proves the manifest. The
    // account owns the local side: the outbox, the reuse record, the cache.
    // Fenced to the session it started in: an account or persona change
    // stops it before anything more is sent under other keys.
    const uploadAttachment = async (fileMeta, { onProgress, signal, prepared: preparedIn, resuming = false, onAwaitingApproval, noteId = null } = {}) => {
        const { name, mimeType, bytes, createdAt, blob } = fileMeta;
        const owner = $userPQ.currentUserHash;
        const token = pinActiveSession(owner, 'uploadAttachment:start');
        const note = noteId === null ? null
            : await prepareNoteUpload(EncryptionManagerPQ.getInstance(), owner, noteId, getSignSkeyBytes, signal);
        assertSessionUnchanged(token, 'uploadAttachment:afterPrepare');
        const uploaderHash = note ? note.uploaderHash : owner;
        const signSkey = note ? await note.signSkey() : await getSignSkeyBytes();
        const signPkey = note ? note.signPkey : (await EncryptionManagerPQ.getInstance().exportVaultKeys()).sign_pkey;

        // The transfer queue hashes the bytes already, to name them in its record.
        const digest = fileMeta.digest ?? await uploadDigest(bytes);
        const existing = await reusableUpload(owner, digest, fileAvailability, uploaderHash).catch((e) => {
            console.warn('[dialogs] upload reuse unavailable:', e);
            return null;
        });
        if ($userPQ.currentUserHash !== owner) throw new Error('The account changed while preparing the file');
        assertSessionUnchanged(token, 'uploadAttachment:beforeUpload');

        // The transfer queue mints the pair up front and keeps it for the row's
        // life, so pause/resume re-enter with the same file_id + enc_secret: a
        // fresh secret would make re-sent chunks undecryptable next to the ones
        // already stored (§4.1). A direct call mints its own.
        const prepared = preparedIn ?? prepareUpload((await import('uuid')).v7());
        let up = existing;
        if (up) {
            signal?.throwIfAborted();
            const total = chunkCountOf(bytes.length);
            onProgress?.({ fileId: up.fileId, done: total, total });
        } else {
            try {
                up = await uploadFile({
                    bytes, uploaderHash, signSkey, signPkey, ...prepared, resuming, onProgress, signal,
                    ...(note ? { note: note.manifest } : {}),
                });
            } finally {
                // A derived key is a copy made for this upload (sessionIdentities.ts).
                if (note) signSkey.fill(0);
            }
            const save = () => rememberUpload(owner, digest, up, uploaderHash).catch((e) =>
                console.warn('[dialogs] uploaded file reference not saved for reuse:', e));
            if (up.manifestAwaitingApproval) void up.manifestAwaitingApproval.then(save, () => {});
            else await save();
        }

        signal?.throwIfAborted();
        assertSessionUnchanged(token, 'uploadAttachment:afterUpload');
        const common = {
            name,
            size: bytes.length,
            mimeType: mimeType || 'application/octet-stream',
            createdAt: createdAt || Math.floor(Date.now() / 1000),
            fileId: up.fileId,
            encSecretB64: up.encSecretB64,
        };
        const video = blob && isVideoMime(mimeType);
        const preview = blob && (isImageMime(mimeType) || video)
            ? await (video ? buildVideoPreview(blob) : buildImagePreview(blob)).catch(() => null)
            : null;
        const part = preview
            ? { kind: video ? 'video' : 'image', ...preview, ...common }
            : { kind: 'file', ...common };
        if (up.manifestAwaitingApproval) {
            if (onAwaitingApproval) onAwaitingApproval(up.manifestAwaitingApproval);
            else await up.manifestAwaitingApproval;
        }
        signal?.throwIfAborted();
        return part;
    };

    /** Playable source for a video part; streams when a worker is available. */
    const openVideoSource = (part, opts) => openVideo(part, { ...opts, owner: $userPQ.currentUserHash });

    /** How much of an attachment this node can serve (§2.4). */
    const getFileAvailability = (part) => fileAvailability(part.fileId, part.uploaderHash);

    /**
     * Decrypts an attachment: from the copy kept on this device when the
     * account keeps it (keptFiles.ts), downloaded otherwise; progress in
     * chunks (§2.3).
     */
    const fetchFile = (filePart, { onProgress, signal } = {}) =>
        openFile($userPQ.currentUserHash, filePart, { onProgress, signal });

    /**
     * Deletes own message (§3.2): a new revision with deleted_flag and no
     * content. Stored first with the refs observed now; built in the
     * message's chain, so after an edit still on its way it is that edit's
     * successor, never a sibling of the same parent.
     */
    // `target`: a contact's peerHash, or `{ noteId }`: a note's message is
    // retracted as the notes identity, with the statuses of a note's edit.
    const deleteMessage = async (target, messageId) => {
        const { myHash, note, peerHash, dialogHash, selfHash } = revisionTarget(target);
        const token = pinActiveSession(myHash, 'deleteMessage:start');
        carriesMemo.delete(`${myHash}|${dialogHash}`);
        await ownMessageBase(dialogHash, messageId, myHash, token, 'deleteMessage', note);
        const chainKey = `msg:${messageId}`;
        const intentId = await serialized(captureLocks, chainKey, async () => {
            const observedTails = await captureObservedTails(dialogHash, myHash, selfHash);
            assertSessionUnchanged(token, 'deleteMessage:beforeCommit');
            const id = await enqueueIntent(
                { kind: 'delete', relation: 'dialog_messages', peerHash, dialogHash, messageId, ownerHash: myHash, observedTails, ...noteRefOf(note) },
                myHash,
                'dialog_messages'
            );
            if (id === null) throw new Error('This action could not be stored for sending. Nothing was sent — try again.');
            return id;
        });
        return { messageId, status: await revisionOutcome(chainKey, intentId, token, { queuedOutcome: !!note }) };
    };

    // ---------- this account's side of a dialog (pq_avatars delivery) ----------

    // A cold shape's first sync can stall; a background read gives up on it
    // and is asked again later rather than holding its caller.
    const BACKGROUND_READ_MS = 10_000;
    /** Whether `coll` is live now, without waiting for it. */
    const liveNow = async (coll) => {
        let timer;
        const state = await Promise.race([
            settled(coll),
            new Promise((resolve) => { timer = setTimeout(() => resolve({ state: 'failed' }), 0); }),
        ]).finally(() => clearTimeout(timer));
        return state.state === 'live';
    };

    const liveWithinBudget = async (coll) => {
        let timer;
        const state = await Promise.race([
            settled(coll),
            new Promise((resolve) => { timer = setTimeout(() => resolve({ state: 'failed' }), BACKGROUND_READ_MS); }),
        ]).finally(() => clearTimeout(timer));
        return state.state === 'live';
    };

    /** Runs `read(colls, { dialogHash, me })` over a dialog without joining the warm set; null when signed out. */
    const readLiveDialog = (peerHash, read) => {
        const me = $userPQ.currentUserHash;
        const dialogHash = getDialogHash(peerHash);
        if (!me || !dialogHash) return Promise.resolve(null);
        return withDialogCollections(dialogHash, (colls) => read(colls, { dialogHash, me }));
    };

    const carriesGrant = (parts, grant) => (parts || []).some((p) => p.kind === 'avatar_gallery_access'
        && p.galleryUuid === grant.galleryUuid && p.galleryKeyB64 === grant.galleryKeyB64);

    // "carries" once confirmed stays true until this account edits or deletes one
    // of its messages there, which may have taken the grant out — so every
    // later send into the dialog answers without reading it. By (owner,
    // dialog): another account's answer is never this one's.
    const carriesMemo = new Map();
    watch(() => $userPQ.currentUserHash, () => carriesMemo.clear());

    /**
     * What the dialog with a peer says about this account, in one read:
     * `ownKey` (asked for with requireOwnKey) — it has sent there; `carries` —
     * its messages carry the gallery grant `grant`, counting the ones still on
     * their way: an intent not sent yet, a row in the outbox; `confirmed` — one
     * the server took (accepted, or back through the shape). null
     * where a message could not be read. With requireOwnKey, `carries` is
     * read only when the key is there.
     */
    const ownDialogCarriesGrant = (peerHash, grant, { requireOwnKey = false } = {}) => {
        if (!isContact(peerHash)) return Promise.resolve(null);
        // A dialog's carrying a grant implies this account has sent there.
        const known = `${$userPQ.currentUserHash}|${getDialogHash(peerHash)}`;
        if (carriesMemo.get(known)?.has(grant.galleryUuid)) {
            return Promise.resolve({ ownKey: requireOwnKey ? true : undefined, carries: true, confirmed: true });
        }
        return readLiveDialog(peerHash, async (colls, { dialogHash, me }) => {
            const memoKey = `${me}|${dialogHash}`;
            let ownKey;
            if (requireOwnKey) {
                ownKey = sessionCaches(currentSessionToken())[`${dialogHash}_${me}`]
                    ? true
                    : (await liveWithinBudget(colls.keys)) ? !!colls.keys.get(`${dialogHash}|${me}`) : null;
                if (ownKey !== true) return { ownKey, carries: null, confirmed: false };
            }
            const own = (row) => row && row.dialog_hash === dialogHash && row.sender_hash === me && row.sign_hash;
            // What the server accepted, then the shape; the outbox apart.
            const confirmedRows = new Map();
            for (const row of await getAllAcceptedForRelation('dialog_messages')) if (own(row) && !confirmedRows.has(row.message_id)) confirmedRows.set(row.message_id, row);
            const live = await liveWithinBudget(colls.messages);
            if (live) for (const row of colls.messages.toArray) if (own(row) && !confirmedRows.has(row.message_id)) confirmedRows.set(row.message_id, row);
            const pendingRows = [];
            for (const entry of await pendingEntries(me)) {
                if (entry.relation !== 'dialog_messages') continue;
                for (const m of entry.mutations) {
                    const row = m?.modified ?? m?.changes;
                    if (own(row)) pendingRows.push(row);
                }
            }
            // Own messages decrypt under the key this account derives itself,
            // whether or not its key row has come back yet.
            const key = await ownSenderMsgKey(peerHash);
            let unread = !live;
            const carrying = async (rows) => {
                for (const row of rows) {
                    if (row.deleted_flag) continue;
                    try {
                        const json = await decryptContent(key, row.content_b64);
                        if (json && carriesGrant(decodeContent(json), grant)) return true;
                    } catch {
                        unread = true;
                    }
                }
                return false;
            };
            if (await carrying(confirmedRows.values())) {
                if (!carriesMemo.has(memoKey)) carriesMemo.set(memoKey, new Set());
                carriesMemo.get(memoKey).add(grant.galleryUuid);
                return { ownKey, carries: true, confirmed: true };
            }
            const { entries } = await intentsOf(me);
            const intended = entries.some((e) => e.intent?.kind === 'message' && e.intent.dialogHash === dialogHash && carriesGrant(e.intent.parts, grant));
            if (intended || await carrying(pendingRows)) return { ownKey, carries: true, confirmed: false };
            return { ownKey, carries: unread ? null : false, confirmed: false };
        });
    };

    /**
     * Decrypt a message row
     */
    const decryptMessageRow = async (row, colls = null) => {
        // Content decrypted for a session that has ended is not given out:
        // the row reads as waiting for its key, as it would in the next one.
        const session = currentSessionToken();
        const waiting = () => ({ ...row, decrypted: false, awaitingKey: true, text: "Waiting for keys..." });
        try {
            const key = await getSenderMsgKey(row.dialog_hash, row.sender_hash, colls);
            // Not a verdict: the key may still arrive.
            if (!key) return waiting();

            const jsonStr = await decryptContent(key, row.content_b64);
            if (readSessionEnded(session)) return waiting();
            // Deletion tombstones carry empty content by design (07: an empty
            // content_b64 is only valid alongside deleted_flag) — not a format error.
            // A file is its sender's: its manifest and chunks must be signed by
            // the author of this row (fileIntegrity.ts) — a profile photo's too.
            // The parts are fresh from the decoder, so they are stamped in place.
            const parts = jsonStr ? decodeContent(jsonStr) : [];
            for (const ref of parts.flatMap(fileRefsOf)) ref.uploaderHash = row.sender_hash;

            return {
                ...row,
                decrypted: true,
                parts,
                text: contentToText(parts),
                isMine: row.sender_hash === selfHashOf(row.dialog_hash)
            };
        } catch (e) {
            if (e instanceof SessionFencedError || readSessionEnded(session)) return waiting();
            const unsupported = e instanceof ContentDecodeError;
            if (!unsupported) console.error("Decrypt error", e);
            return {
                ...row,
                decrypted: false,
                parts: [],
                text: unsupported ? "Unsupported message format" : "Decryption failed",
            };
        }
    };

    /**
     * The original revisions of `messageIds` — the archived row each began
     * as, whose parent_sign_hash is null — decoded, by message id. Some
     * content counts as first sent, whatever later edits or a deletion made
     * of the row: a guardian's reply to an invitation (pq_recovery_shares
     * § Inviting). A message whose original is not here yet, or not yet
     * verifiable or decryptable, maps to null and can be asked again; one
     * whose original is forged maps to no parts. Settled answers are kept: an
     * original never changes. Cleared with the session.
     */
    const firstRevisions = new Map();
    const firstRevisionsOf = async (dialogHash, messageIds) => {
        const session = currentSessionToken();
        sessionCaches(session);
        const out = new Map();
        const wanted = new Set();
        for (const id of messageIds) {
            const known = firstRevisions.get(`${dialogHash}|${id}`);
            if (known) out.set(id, known);
            else wanted.add(id);
        }
        if (!wanted.size) return out;
        const colls = getDialogCollections(dialogHash);
        const versionsState = await settled(colls.versions);
        const live = colls.versions.toArray.filter((v) => wanted.has(v.message_id));
        const cached = versionsState.state === 'failed'
            ? (await readDialogRows('dialog_messages_versions', dialogHash)).filter((r) => wanted.has(r.message_id))
            : [];
        const originals = mergeLiveWithCached('dialog_messages_versions', live, cached, (r) => `${r.message_id}|${r.sign_hash}`)
            .filter((r) => !r.parent_sign_hash);
        for (const id of wanted) {
            out.set(id, null);
            const row = originals.find((r) => r.message_id === id);
            if (!row) continue;
            const verdict = await verifyReplicatedRow('dialog_messages_versions', row, getVerifiedSignPkey);
            let parts = null;
            if (verdict.status === 'invalid') parts = [];
            else if (verdict.status === 'verified') {
                const key = await getSenderMsgKey(row.dialog_hash, row.sender_hash);
                const json = key && row.content_b64 ? await decryptContent(key, row.content_b64).catch(() => null) : null;
                if (json) parts = decodeContent(json);
            }
            // Read for a session that has ended: nothing of it is kept or given out.
            if (readSessionEnded(session)) return new Map([...messageIds].map((messageId) => [messageId, null]));
            if (parts) {
                firstRevisions.set(`${dialogHash}|${id}`, parts);
                out.set(id, parts);
            }
        }
        return out;
    };

    /**
     * Version history of a message (§3.1): archived revisions from the
     * versions shape plus the current tip, newest first.
     *
     * Every revision is signature-checked before its content is shown as a
     * past version — history is cryptographic lineage, not a cache
     * (invariants/03_data_versioning.md), and a forged "old version" planted
     * in the feed would be the perfect place to put words in someone's mouth.
     * Unverifiable revisions surface as such rather than being dropped:
     * a gap in history is itself information.
     */
    const getMessageHistory = async (dialogHash, messageId) => {
        const session = currentSessionToken();
        const colls = getDialogCollections(dialogHash);
        let rows;
        try {
            const versionsState = await settled(colls.versions);
            if (versionsState.state === 'failed') throw versionsState.error;
            rows = colls.versions.toArray.filter((v) => v.message_id === messageId);
        } catch {
            const live = colls.versions.toArray.filter((v) => v.message_id === messageId);
            const cached = (await readDialogRows('dialog_messages_versions', dialogHash))
                .filter((r) => r.message_id === messageId);
            rows = mergeLiveWithCached('dialog_messages_versions', live, cached, (r) => `${r.message_id}|${r.sign_hash}`);
        }

        const out = [];
        for (const row of rows) {
            const verified = (await verifyReplicatedRow('dialog_messages_versions', row, getVerifiedSignPkey)).status === 'verified';
            let text = '';
            let decrypted = false;
            if (verified && row.content_b64) {
                try {
                    const key = await getSenderMsgKey(row.dialog_hash, row.sender_hash);
                    if (key) {
                        const json = await decryptContent(key, row.content_b64);
                        text = json ? contentToText(decodeContent(json)) : '';
                        decrypted = true;
                    }
                } catch { /* rendered as undecrypted below */ }
            }
            out.push({
                signHash: row.sign_hash,
                ownerTimestamp: row.owner_timestamp,
                deletedFlag: !!row.deleted_flag,
                verified,
                text: verified ? (decrypted ? text : 'Waiting for keys…') : 'Unverifiable revision',
            });
        }
        // Read for a session that has ended: no history is given out.
        if (readSessionEnded(session)) return [];
        // Newest first; the current tip is already on screen and is not repeated here.
        out.sort((a, b) => b.ownerTimestamp - a.ownerTimestamp);
        return out;
    };

    // ---------- checkpoint alerts on the dialogs list ----------
    //
    // A checkpoint marks a state the user confirmed; the dialogs list flags the
    // dialogs that have moved since. The flag is advisory — it is computed from
    // the rows as stored, without re-running the receive gate, because a dot is
    // a hint to look, not an assertion about authenticity. Opening the dialog
    // runs the verified comparison (compare/diffDialogCheckpoint) and that is
    // what the user is shown.
    //
    // The view root is the right signal: history that changed without changing
    // what is displayed (an edit reverted by another edit, a losing fork) is
    // not something to interrupt anyone about.

    /** peerHash -> { changed, createdAt } for dialogs holding a checkpoint. */
    const checkpointAlerts = ref(new Map());

    // Session caches are keyed by dialog/peer, not by account. Alerts,
    // derived sender keys and decrypted refs from account A must not leak
    // into account B's session — a peer present in both lists would show A's
    // alert dot until B's own sweep caught up.
    watch(() => $userPQ.currentUserHash, () => {
        checkpointAlerts.value = new Map();
        senderMsgKeys.value = {};
        noteIdentities.clear();
        for (const key of Object.keys(peerKeyRowSigns)) delete peerKeyRowSigns[key];
        decryptedRefsCache.clear();
        hiddenLabelCache.clear();
        firstRevisions.clear();
        dialogGates.clear();
        ownSentMessageIds.clear();
        optimisticItems.value = new Map();
        sessionProjections.clear();
        if (hydration.timer) clearTimeout(hydration.timer);
        Object.assign(hydration, { owner: null, done: false, attempt: 0, timer: null, running: null });
        if ($userPQ.currentUserHash) void hydrateProjections($userPQ.currentUserHash);
    });
    if ($userPQ.currentUserHash) void hydrateProjections($userPQ.currentUserHash);

    /** Peers whose latest checkpoint no longer matches the dialog. */
    const alertingPeers = computed(() => {
        const out = new Set();
        for (const [peer, alert] of checkpointAlerts.value) if (alert.changed) out.add(peer);
        return out;
    });

    // Finds the newest checkpoint this user signed, decoding only messages the
    // previous scan had not reached yet. Checkpoints are immutable, so a known
    // one never has to be found again; `scannedTo` keeps dialogs that never had
    // one from being decrypted end to end on every visit.
    // `isAdmitted(row)`: whether the dialog gate admitted this exact revision.
    // A checkpoint is read only from one; a raw, waiting, blocked or invalid
    // row is never decrypted for it and holds the watermark like an
    // undecrypted one, so it is looked at again once admitted.
    const findLatestCheckpoint = async (dialogHash, rows, pointer, colls = null, isAdmitted = () => false, me = $userPQ.currentUserHash) => {
        // Only rows past the watermark, and past the known checkpoint: the
        // pointer moves forward only, as an older checkpoint cannot replace it.
        const past = (r, id) => !id || compareFeedOrder(r.message_id, r.owner_timestamp, id, 0) > 0;
        const mine = rows
            .filter((r) => r.sender_hash === me && !r.deleted_flag && r.content_b64)
            .filter((r) => past(r, pointer.scannedTo) && past(r, pointer.checkpoint?.messageId))
            .sort((a, b) => compareFeedOrder(b.message_id, b.owner_timestamp, a.message_id, a.owner_timestamp));

        // The watermark advances only past rows that actually decrypted. A row
        // that failed (its dialog key has not arrived yet) must be rescanned,
        // and being past `scannedTo` is the only thing that brings a row back —
        // advancing past a failure would blind this dialog's alerts for good.
        let sawUndecrypted = false;
        let found = null;
        for (const row of mine) {
            if (!isAdmitted(row)) { sawUndecrypted = true; continue; }
            const decoded = await decryptMessageRow(row, colls);
            if (!decoded.decrypted) { sawUndecrypted = true; continue; }
            const part = (decoded.parts || []).find((x) => x.kind === 'checkpoint');
            if (!part) continue;
            // Roots from other checkpoint semantics are incomparable with
            // locally derived ones — adopting such a pointer lights a
            // "changed" dot that no state can ever put out (§32: unknown
            // versions are unverifiable, never unequal).
            if (part.version !== CHECKPOINT_VERSION || part.reducerVersion !== REDUCER_VERSION || part.treeVersion !== TREE_VERSION) continue;
            // newest first: the first decrypted hit wins; rows below it are
            // older and cannot beat it, so they never need decoding at all
            found = {
                messageId: row.message_id,
                viewRoot: part.viewRoot,
                frontierRoot: part.frontierRoot,
                createdAt: part.createdAt,
            };
            break;
        }
        // Every row in `mine` is past the old watermark, the first one most.
        const scannedTo = sawUndecrypted || !mine.length
            ? pointer.scannedTo
            : mine[0].message_id;
        return { checkpoint: found ?? pointer.checkpoint, scannedTo };
    };

    /**
     * Refreshes one dialog's alert. Returns null when the dialog holds no
     * checkpoint of this user's — nothing was confirmed, so nothing can differ.
     */
    const refreshCheckpointAlert = async (peerHash) => {
        if (!isContact(peerHash)) return null;
        const dialogHash = getDialogHash(peerHash);
        if (!dialogHash) return null;

        const me = $userPQ.currentUserHash;
        const stored = await loadPointer(me, dialogHash);

        // Both the read AND the decryption run inside the transient bundle:
        // decryptMessageRow's key lookup opens dialog collections too, and
        // letting it fall back to getDialogCollections would re-register the
        // dialog in the LRU through the back door — the exact effect
        // withDialogCollections exists to prevent.
        // Every await below may outlive the session: nothing is written for
        // `me` once another account is open.
        const stillMine = () => $userPQ.currentUserHash === me;
        const { rows, readable, pointer } = await withDialogCollections(dialogHash, async (colls) => {
            const read = await admittedRowsOf(dialogHash, colls, stillMine);
            if (!read) return { rows: [], readable: false, pointer: stored };
            const { rows: loaded, admitted } = read;
            const isAdmitted = (r) => isRowAdmitted(dialogHash, r);
            const found = await findLatestCheckpoint(dialogHash, loaded, stored, colls, isAdmitted, me);
            // A dialog that did not load reads as empty, and an empty dialog
            // differs from every checkpoint. The checkpoint's own message
            // missing is either that or a removal, and only a live shape
            // tells the two apart.
            const readable = !found.checkpoint
                || loaded.some((r) => r.message_id === found.checkpoint.messageId)
                || await liveWithinBudget(colls.messages);
            return { rows: admitted, readable, pointer: found };
        });
        if (!stillMine()) return null;
        if (pointer.scannedTo !== stored.scannedTo || pointer.checkpoint !== stored.checkpoint) {
            await savePointer(me, dialogHash, pointer);
        } else if (pointer.checkpoint) {
            // Unchanged pointer ≠ registered dialog: the index entry can be
            // lost independently (a failed write), and this visit is its
            // only way back — the sweep never looks at unindexed dialogs.
            await rememberPointerDialog(me, dialogHash);
        }
        if (!stillMine()) return null;
        if (!pointer.checkpoint) {
            checkpointAlerts.value.delete(peerHash);
            return null;
        }
        if (!readable) throw new Error('the dialog could not be read');

        const alert = {
            changed: viewMoved(rows, pointer.checkpoint.viewRoot, pointer.checkpoint.messageId),
            createdAt: pointer.checkpoint.createdAt,
            messageId: pointer.checkpoint.messageId,
        };
        // reassign: a Map mutation is not reactive on its own
        if (!stillMine()) return null;
        checkpointAlerts.value = new Map(checkpointAlerts.value).set(peerHash, alert);
        return alert;
    };

    /**
     * Scans dialogs for checkpoints whose state has moved (the dialogs list
     * calls this on open). Strictly sequential: each dialog's collections open
     * an Electric shape, and a parallel sweep would put one long-poll per
     * dialog on the wire at once. Dialogs not already warm are released again
     * so the scan does not evict the open dialog from the registry.
     */
    let scanInFlight = null;
    // One dialog must not wedge the sweep: a cold shape's preload can stall
    // (no first commit to resolve on), and a stuck refresh would hold
    // scanInFlight forever — every later tick returns the same dead promise
    // and no alert ever updates again. The budget bounds one dialog's cost;
    // the sweep moves on and the next tick tries that dialog afresh.
    const REFRESH_BUDGET_MS = 15_000;
    const scanCheckpointAlerts = async (peerHashes) => {
        if (scanInFlight) return scanInFlight;
        scanInFlight = (async () => {
            // The list hands over every replicated card — on a shared backend
            // that is hundreds of strangers. An alert is only possible where
            // this account has a checkpoint pointer, and those dialogs are
            // indexed; everything else is skipped without opening a shape.
            const peers = await checkpointPeers(peerHashes);
            // null = the index could not be read (locked storage, transient
            // failure). Skipping the tick keeps the 30s retry alive; treating
            // it as "empty" would silently disable every alert for the session.
            if (peers === null) return;
            for (const peerHash of peers) {
                try {
                    await withBudget(refreshCheckpointAlert(peerHash), REFRESH_BUDGET_MS, 'refresh');
                } catch (e) {
                    console.warn('[dialogs] checkpoint alert scan failed for', peerHash, e);
                }
            }
        })().finally(() => { scanInFlight = null; });
        return scanInFlight;
    };

    /**
     * Those of `peerHashes` whose dialog holds a checkpoint pointer on this
     * device — the dialogs an alert is possible in, for the Checkpoints
     * screen. Null when the pointer index could not be read: "could not
     * tell", not "none".
     */
    const checkpointPeers = async (peerHashes) => {
        const me = $userPQ.currentUserHash;
        const indexed = await pointerDialogs(me);
        if (indexed === null || $userPQ.currentUserHash !== me) return null;
        return peerHashes.filter((peerHash) => {
            if (!peerHash || peerHash === me || !isContact(peerHash)) return false;
            const dialogHash = getDialogHash(peerHash);
            return !!dialogHash && indexed.has(dialogHash);
        });
    };

    /**
     * The checkpoint part this user signed in the message `messageId` of the
     * dialog with `peerHash` — the part an alert's pointer names, for
     * comparing the dialog with it. Read from an admitted, decrypted row of
     * this user's own, like the scan that found it; null when there is none.
     */
    const readCheckpointPart = async (peerHash, messageId) => {
        const me = $userPQ.currentUserHash;
        const dialogHash = getDialogHash(peerHash);
        if (!dialogHash || !messageId) return null;
        const stillMine = () => $userPQ.currentUserHash === me;
        return withDialogCollections(dialogHash, async (colls) => {
            const read = await admittedRowsOf(dialogHash, colls, stillMine);
            const row = read?.admitted.find((r) => r.message_id === messageId);
            if (!row || row.sender_hash !== me || row.deleted_flag || !row.content_b64) return null;
            const decoded = await decryptMessageRow(row, colls);
            if (!decoded.decrypted || !stillMine()) return null;
            return (decoded.parts || []).find((p) => p.kind === 'checkpoint') ?? null;
        });
    };

    // ---------- a peer's parts, read in the background ----------

    /**
     * The parts of `kinds` in the live messages `peerHash` sent in their
     * dialog, oldest first: [{ messageId, senderHash, parts }], with
     * `delivered` — the ids among `deliveredOf` that the peer's verified
     * delivered receipt names. With `newestMatch`, only the newest message
     * with a part it accepts: rows are decrypted newest first and the read
     * stops there; with `after` too, the rows written before that message —
     * the share a report can only follow — are not decrypted. Read without joining the warm set, through the gate like
     * the feed (a row that does not verify is not read), within a time
     * budget: null when the dialog could not be read in time, or another
     * account is signed in by then. For screens that need a few facts from
     * dialogs that are not open — the owner's backup reads its guardians'
     * word on their pieces (pq_recovery_shares § Holding).
     */
    const PEER_READ_BUDGET_MS = 15_000;
    const readPeerParts = async (peerHash, kinds, { deliveredOf = [], newestMatch = null, after = null, requireComplete = false } = {}) => {
        const me = $userPQ.currentUserHash;
        if (!isContact(peerHash)) return null;
        const dialogHash = getDialogHash(peerHash);
        if (!dialogHash || !peerHash || peerHash === me) return null;
        const wanted = (p) => kinds.includes(p.kind) && (!newestMatch || newestMatch(p));
        const stillMine = () => $userPQ.currentUserHash === me;
        const read = withDialogCollections(dialogHash, async (colls) => {
            if (requireComplete && !(await liveWithinBudget(colls.messages))) return null;
            const gated = await admittedRowsOf(dialogHash, colls, stillMine);
            if (!gated) return null;
            if (requireComplete && gated.rows.some((row) => row.sender_hash === peerHash
                && !isRowAdmitted(dialogHash, row) && !isRevisionTerminal(dialogHash, row.message_id, row.sign_hash))) return null;
            const peerRows = gated.admitted.filter((row) => row.sender_hash === peerHash && !row.deleted_flag
                && (!after || compareFeedOrder(row.message_id, row.owner_timestamp, after, 0) >= 0));
            const messages = [];
            for (const row of newestMatch ? [...peerRows].reverse() : peerRows) {
                const decrypted = await decryptMessageRow(row, colls);
                if (requireComplete && decrypted.awaitingKey) return null;
                const parts = (decrypted.parts || []).filter(wanted);
                if (!parts.length) continue;
                messages.push({ messageId: row.message_id, senderHash: row.sender_hash, parts });
                if (newestMatch) break;
            }
            const delivered = new Set();
            if (deliveredOf.length) {
                await colls.receipts.preload().catch(() => { });
                for (const r of colls.receipts.toArray) {
                    if (r.peer_hash !== peerHash || r.type !== 'delivered' || !deliveredOf.includes(r.message_id)) continue;
                    if (await admitReceiptRow(r)) delivered.add(r.message_id);
                }
            }
            return { messages, delivered: [...delivered] };
        });
        try {
            const out = await withBudget(read, PEER_READ_BUDGET_MS, 'peer read');
            return stillMine() ? out : null;
        } catch (e) {
            console.warn('[dialogs] the peer\'s messages could not be read:', peerHash, e?.message || e);
            return null;
        }
    };

    // ---------- signed DAG checkpoint (@buckitup/pq-client/checkpoint) ----------
    //
    // A checkpoint attests "this device held this causally complete local
    // state and it materialized to this view". It rides an ordinary message
    // (content type "checkpoint"), so signing, transport, versioning and the
    // receive gate all apply unchanged and the server sees a normal row.

    const loadDialogRows = async (dialogHash) => {
        const colls = getDialogCollections(dialogHash);
        await colls.messages.preload().catch(() => { });
        await colls.versions.preload().catch(() => { });
        return {
            current: colls.messages.toArray.filter((r) => r.sign_hash),
            versions: colls.versions.toArray.filter((r) => r.sign_hash),
        };
    };

    // Reducer dialog-state-v1: the winning revision per message is the
    // server-materialized current row (edits archive their predecessor), so
    // the reduction is "gate-admitted current rows as they stand" — the same
    // selection the feed renders. Tombstones stay in the state as deleted:
    // a delete is a view change, not a disappearance.
    const computeDialogViewState = async (dialogHash) => {
        const { current } = await loadDialogRows(dialogHash);
        const state = {};
        const unadmitted = [];
        for (const row of current) {
            // message_id is signed but a peer signs whatever they like; the
            // server's Ecto type stops out-of-grammar ids from replicating,
            // and this is the client half: such a row is unadmitted, never a
            // trie key (buildViewTree throws on non-ASCII by design).
            if (!isWireMessageId(row.message_id)) {
                unadmitted.push(row.message_id);
                continue;
            }
            const verdict = await admitMessageRow(row);
            if (verdict.status === 'verified') {
                state[row.message_id] = { signHash: row.sign_hash, deleted: !!row.deleted_flag };
            } else {
                unadmitted.push(row.message_id);
            }
        }
        return { state, rows: current, unadmitted };
    };

    // The single tail rule (pq_dialogs.md §Tail calculation): every signed
    // revision is a candidate, deleted ones included — a tombstone is a
    // revision like any edit, so its pair enters the tail set and the fact
    // of deletion propagates causally.
    const computeDialogFrontier = async (rows) => {
        const candidates = rows.filter((r) => r.sign_hash);
        const withRefs = await Promise.all(candidates.map(async (r) => ({
            message_id: r.message_id,
            sign_hash: r.sign_hash,
            refs: await decryptRefsOf(r),
        })));
        return {
            frontier: computeTails(withRefs),
            undecryptableRefs: withRefs.filter((w) => w.refs === null).map((w) => w.message_id),
        };
    };

    /**
     * Creates and sends a checkpoint over the dialog's current state.
     * Fails (INCOMPLETE_CAUSAL_HISTORY) while anything is unadmitted or any
     * refs blob is still undecryptable: a checkpoint must not attest history
     * the device has not fully verified (spec §7 — head hashes alone can
     * reference data never seen locally).
     */
    const createDialogCheckpoint = async (peerHash) => {
        const ownerHash = $userPQ.currentUserHash;
        const dialogHash = getDialogHash(contactPeer(peerHash, 'checkpoints'));
        if (!dialogHash) throw new Error('Not logged in');
        const token = pinActiveSession(ownerHash, 'createDialogCheckpoint:start');
        const { state, rows, unadmitted } = await computeDialogViewState(dialogHash);
        const gate = gateFor(dialogHash);
        const waiting = gate.stats().pending;
        const { frontier, undecryptableRefs } = await computeDialogFrontier(rows);
        if (unadmitted.length || waiting || undecryptableRefs.length) {
            const err = new Error('INCOMPLETE_CAUSAL_HISTORY');
            err.details = { unadmitted, waiting, undecryptableRefs };
            throw err;
        }

        // The server's Ecto types make an out-of-grammar message_id
        // unreplicable, so this is a tripwire, not a reachable path: if the
        // grammars ever diverge, fail here — at signing, visibly — rather
        // than publish a checkpoint whose own decoder rejects it.
        const badFrontier = Object.keys(frontier).filter((mid) => !isWireMessageId(mid));
        if (badFrontier.length) {
            const err = new Error('INCOMPLETE_CAUSAL_HISTORY');
            err.details = { unadmitted: badFrontier, waiting: 0, undecryptableRefs: [] };
            throw err;
        }
        const part = {
            kind: 'checkpoint',
            version: CHECKPOINT_VERSION,
            reducerVersion: REDUCER_VERSION,
            treeVersion: TREE_VERSION,
            frontierRoot: deriveFrontierRoot(frontier),
            viewRoot: buildViewTree(state).root,
            frontier,
            createdAt: Math.floor(Date.now() / 1000),
        };
        // ADR §11: the alert is cleared and the pointer saved only once the
        // send settles — a checkpoint whose carrier never left the device must
        // not report "signed" while silencing the very alert it was meant to
        // re-arm. A transient failure stays durable in the outbox; if its
        // replay lands later, the next scan adopts the row as usual.
        let settle;
        const sent = new Promise((resolve, reject) => { settle = { resolve, reject }; });
        const messageId = await sendMessage(peerHash, [part], (status, cause) => {
            if (status === 'synced') settle.resolve();
            else if (status === 'awaiting_approval') settle.reject(new Error('CHECKPOINT_AWAITING_APPROVAL'));
            else if (status === 'error' || status === 'queued' || status === 'awaiting_recovery') settle.reject(new Error('CHECKPOINT_SEND_FAILED', { cause }));
        }, null, null, 'checkpoint');
        await sent;
        // Two independent fences on purpose: the session token catches a
        // relogin that reuses the same hash, the plain hash compare catches
        // an account switch even where session tokens are not wired (and
        // costs nothing where they are). A checkpoint's pointer written
        // under the new account's keys would be an unquenchable alert for a
        // carrier that account does not have.
        if (!sameSessionToken(token, currentSessionToken()) || $userPQ.currentUserHash !== ownerHash) {
            console.warn('[dialogs] checkpoint sent, but the active session changed before pointer/alert write — skipping it for the now-inactive session');
            return { messageId, part };
        }
        // The new checkpoint is the pointer now: the dialog matches what was just
        // confirmed, so its alert clears without waiting for the next scan.
        checkpointAlerts.value = new Map(checkpointAlerts.value).set(peerHash, { changed: false, createdAt: part.createdAt, messageId });
        await savePointer(ownerHash, dialogHash, {
            checkpoint: { messageId, viewRoot: part.viewRoot, frontierRoot: part.frontierRoot, createdAt: part.createdAt },
            scannedTo: messageId,
        }).catch(() => { });
        return { messageId, part };
    };

    /**
     * Protocol-level checks of a received checkpoint part. The carrying row's
     * ML-DSA signature and authorship were already enforced by the gate — an
     * unadmitted row never reaches this code — so this validates the inner
     * commitments (§19): versions, frontier_root consistency, and whether the
     * attested revisions are locally known.
     */
    const verifyDialogCheckpoint = async (peerHash, part) => {
        if (part.version !== CHECKPOINT_VERSION) {
            return { status: 'unsupported_version', component: 'checkpoint_version', version: String(part.version) };
        }
        // Unknown reducer/tree: the signature stands, the view is simply not
        // reproducible here — never INVALID (§32).
        if (part.reducerVersion !== REDUCER_VERSION) {
            return { status: 'unsupported_version', component: 'reducer_version', version: part.reducerVersion };
        }
        if (part.treeVersion !== TREE_VERSION) {
            return { status: 'unsupported_version', component: 'tree_version', version: part.treeVersion };
        }
        if (deriveFrontierRoot(part.frontier) !== part.frontierRoot) {
            return { status: 'invalid', reason: 'frontier_root does not match the frontier set' };
        }

        const dialogHash = getDialogHash(peerHash);
        const { current, versions } = await loadDialogRows(dialogHash);
        // Only gate-admitted rows count as known — sign_hash is a derived
        // column not covered by the signature (verifyDialogRow.ts), so a raw
        // read here would let a planted row with an invented sign_hash turn
        // incomplete_history into valid. Same admission rule as diff.
        const known = new Set();
        for (const row of [...current, ...versions]) {
            const verdict = await admitMessageRow(row);
            if (verdict.status === 'verified') known.add(row.sign_hash);
        }
        const missing = Object.entries(part.frontier)
            .filter(([, sh]) => !known.has(sh))
            .map(([mid, sh]) => `${mid}|${sh}`);
        if (missing.length) return { status: 'incomplete_history', missingEventIds: missing };
        return { status: 'valid' };
    };

    /**
     * O(1) comparison of the checkpoint against the current admitted state
     * (§20-21). view.equal is null when reducer/tree versions differ — roots
     * from different semantics are incomparable, not unequal.
     */
    const compareDialogCheckpoint = async (peerHash, part, { pointerMessageId } = {}) => {
        const dialogHash = getDialogHash(peerHash);
        const { state, rows } = await computeDialogViewState(dialogHash);
        // The message carrying the checkpoint replicates like any other row,
        // but it did not exist when the roots were computed — leaving it in
        // makes every checkpoint immediately disagree with itself, in both
        // the view (an extra leaf) and the frontier (it becomes the new tail).
        if (pointerMessageId) delete state[pointerMessageId];
        const scopedRows = pointerMessageId
            ? rows.filter((r) => r.message_id !== pointerMessageId)
            : rows;
        const { frontier } = await computeDialogFrontier(scopedRows);

        const historyEqual = deriveFrontierRoot(frontier) === part.frontierRoot;
        const versionEqual = part.version === CHECKPOINT_VERSION;
        const reducerVersionEqual = part.reducerVersion === REDUCER_VERSION;
        const treeVersionEqual = part.treeVersion === TREE_VERSION;
        const viewEqual = versionEqual && reducerVersionEqual && treeVersionEqual
            ? buildViewTree(state).root === part.viewRoot
            : null;

        const verdict =
            viewEqual === null ? 'VIEW_UNVERIFIABLE'
                : historyEqual && viewEqual ? 'EXACT_MATCH'
                    : !historyEqual && viewEqual ? 'HISTORY_CHANGED_VIEW_EQUAL'
                        : !historyEqual ? 'VIEW_CHANGED'
                            // same causally-closed history + same reducer MUST
                            // reproduce the same view (Invariant 3)
                            : 'INCONSISTENT_VIEW';

        return {
            verdict,
            history: { equal: historyEqual },
            view: { equal: viewEqual },
            reducerVersionEqual,
            treeVersionEqual,
        };
    };

    /**
     * Reconstructs the view as of the checkpoint's frontier and diffs it
     * against the current view (§22-24). The old state is rebuilt from the
     * causal closure: revisions reachable from the frontier through refs and
     * parent_sign_hash chains, taking the newest reachable revision per
     * message. Archived revisions come from dialog_messages_versions and are
     * gate-verified like everything else.
     */
    const diffDialogCheckpoint = async (peerHash, part) => {
        // Protocol guard, not a UI courtesy: every caller — present and
        // future — gets the honest verdict for foreign semantics instead of
        // a diff built from incomparable roots.
        if (part.version !== CHECKPOINT_VERSION || part.reducerVersion !== REDUCER_VERSION || part.treeVersion !== TREE_VERSION) {
            return { status: 'unsupported_version' };
        }
        const dialogHash = getDialogHash(peerHash);
        const { state: newState, rows } = await computeDialogViewState(dialogHash);
        const { current, versions } = await loadDialogRows(dialogHash);

        const bySignHash = new Map();
        for (const row of [...versions, ...current]) {
            const verdict = await admitMessageRow(row);
            if (verdict.status === 'verified') bySignHash.set(row.sign_hash, row);
        }

        const missing = [];
        const bestByMessage = new Map(); // message_id -> row (max owner_timestamp reachable)
        const visited = new Set();
        const queue = Object.entries(part.frontier).map(([mid, sh]) => ({ mid, sh }));
        while (queue.length) {
            const { mid, sh } = queue.pop();
            if (visited.has(sh)) continue;
            visited.add(sh);
            const row = bySignHash.get(sh);
            if (!row) { missing.push(`${mid}|${sh}`); continue; }
            const best = bestByMessage.get(row.message_id);
            if (!best || row.owner_timestamp > best.owner_timestamp) bestByMessage.set(row.message_id, row);
            if (row.parent_sign_hash) queue.push({ mid: row.message_id, sh: row.parent_sign_hash });
            const refs = await decryptRefsOf(row);
            if (refs) for (const [rmid, rsh] of Object.entries(refs)) queue.push({ mid: rmid, sh: rsh });
        }
        if (missing.length) return { status: 'incomplete_history', missingEventIds: missing };

        const oldState = {};
        for (const [mid, row] of bestByMessage) {
            oldState[mid] = { signHash: row.sign_hash, deleted: !!row.deleted_flag };
        }

        const diff = diffViewTrees(buildViewTree(oldState), buildViewTree(newState));
        const { frontier } = await computeDialogFrontier(rows);
        return {
            status: 'ok',
            currentFrontier: frontier,
            changes: classifyChanges(diff),
        };
    };

    // What a specific revision looked like — for showing the change itself,
    // not just naming it. Archived revisions come from the versions shape;
    // decryption follows the same path the feed uses.
    const revisionPreview = async (dialogHash, signHash) => {
        const { current, versions } = await loadDialogRows(dialogHash);
        const row = [...current, ...versions].find((r) => r.sign_hash === signHash);
        if (!row) return { text: 'Revision not synced', decrypted: false };
        // The version collection is keyed by (message_id, sign_hash) and
        // sign_hash is a derived column: a row whose column lies about its
        // signature would occupy the honest revision's slot. Same rule as
        // getMessageHistory — verify before showing anything as "what it said".
        if ((await verifyReplicatedRow('dialog_messages', row, getVerifiedSignPkey)).status !== 'verified') {
            return { text: 'Unverifiable revision', decrypted: false };
        }
        if (!row.content_b64) return { text: '', decrypted: true, deleted: !!row.deleted_flag };
        try {
            const key = await getSenderMsgKey(row.dialog_hash, row.sender_hash);
            if (!key) return { text: 'Waiting for keys…', decrypted: false };
            const json = await decryptContent(key, row.content_b64);
            return { text: json ? previewText(decodeContent(json)) : '', decrypted: true };
        } catch {
            return { text: 'Undecryptable content', decrypted: false };
        }
    };

    /**
     * The feed's label for a message row it shows no row for, else null
     * (hiddenMessages.ts), judged on the entry the feed builds from it
     * (Page_Chat): the gate's verdict as `_verify`, an invalid row with no
     * content, a deleted one as deleted, the parts decrypted. The checkpoint
     * comparison reaches here only with rows of its view state, which holds
     * the gate's verified rows alone. Kept once decrypted and verified —
     * a waiting verdict can still change.
     */
    const hiddenLabelOf = async (row) => {
        if (!row || row.deleted_flag || !row.content_b64) return null;
        sessionCaches(currentSessionToken());
        const cacheKey = `${row.message_id}|${row.sign_hash}`;
        const cached = hiddenLabelCache.get(cacheKey);
        if (cached !== undefined) return cached === 'shown' ? null : cached;
        const verdict = await admitMessageRow(row);
        if (verdict.status === 'invalid') return null;
        const decoded = await decryptMessageRow(row);
        if (!decoded.decrypted) return null;
        const label = hiddenMessageLabel({ parts: decoded.parts, _verify: verdict.status, isMine: decoded.isMine });
        if (verdict.status === 'verified') hiddenLabelCache.set(cacheKey, label ?? 'shown');
        return label;
    };

    /**
     * diffDialogCheckpoint hydrated for display: each change carries the
     * concrete before/after content (or attachment label) alongside the
     * revision hashes, plus the author for attribution.
     *
     * The pointer (the checkpoint's own position in the feed) splits the
     * result: behind it the checkpoint attested a bounded set, and any
     * revision of it — a late insert, an edit, a delete — is history changing
     * under the user's feet, detailed one by one. Ahead of it the dialog just
     * continues without limit, so new messages collapse into `futureAdded`
     * (a count and the first id to jump to), never a list — except the ones
     * the feed shows no row for (a gallery grant, a review list key, a
     * profile-photo update):
     * each is named in `futureAdded.hidden` ({ messageId, senderHash, label }),
     * as nothing in the feed would explain why the dialog moved. The first
     * message an account writes into a dialog brings its gallery grant
     * along, so a checkpoint signed in an empty dialog is followed by one.
     */
    const describeCheckpointDiff = async (peerHash, part, { pointerMessageId } = {}) => {
        const dialogHash = getDialogHash(peerHash);
        const diff = await diffDialogCheckpoint(peerHash, part);
        if (diff.status !== 'ok') return diff;

        const past = [];
        const futureAdds = [];
        for (const c of diff.changes) {
            if (c.messageId === pointerMessageId) continue; // the pointer itself
            if (c.type === 'MESSAGE_ADDED' && compareFeedOrder(c.messageId, part.createdAt, pointerMessageId, part.createdAt) > 0) {
                futureAdds.push(c);
            } else {
                past.push(c);
            }
        }
        futureAdds.sort((a, b) => compareFeedOrder(a.messageId, 0, b.messageId, 0));

        const msgColl = getDialogCollections(dialogHash).messages;
        const shownAfter = [];
        const hiddenAfter = [];
        for (const c of futureAdds) {
            const row = msgColl.get(c.messageId) || null;
            const label = await hiddenLabelOf(row);
            if (label) hiddenAfter.push({ messageId: c.messageId, senderHash: row.sender_hash, label });
            else shownAfter.push(c);
        }

        const changes = [];
        for (const c of past) {
            const currentRow = msgColl.get(c.messageId) || null;
            const entry = { ...c, senderHash: currentRow?.sender_hash ?? null };
            if (c.type === 'MESSAGE_ADDED') {
                entry.newText = currentRow ? (await revisionPreview(dialogHash, currentRow.sign_hash)).text : '';
            } else if (c.type === 'MESSAGE_EDITED') {
                entry.oldText = (await revisionPreview(dialogHash, c.oldVersion)).text;
                entry.newText = (await revisionPreview(dialogHash, c.newVersion)).text;
            } else if (c.type === 'MESSAGE_DELETED') {
                entry.oldText = (await revisionPreview(dialogHash, c.oldVersion)).text;
            } else if (c.type === 'MESSAGE_RESTORED') {
                entry.newText = (await revisionPreview(dialogHash, c.newVersion)).text;
            }
            // As the feed has the message now: a row it hides has nothing to jump to.
            entry.hidden = await hiddenLabelOf(currentRow);
            changes.push(entry);
        }
        return {
            ...diff,
            changes,
            futureAdded: { count: shownAfter.length, firstMessageId: shownAfter[0]?.messageId ?? null, hidden: hiddenAfter },
        };
    };

    /**
     * Toggle reaction. Owns its optimistic state: computes the deterministic
     * reaction_hash and desired end state, registers the optimistic item, and
     * syncs in the background. `messageSignHash` must be the sign_hash of the
     * message revision the user is looking at — reacting to an unsynced
     * revision is an error, not a signed mutation with an empty hash.
     */
    // A toggle is stored before any key is touched, as the desired end state
    // on the revision the user reacted to; `active` is the state the user
    // sees. Until that intent is signed, further toggles of the same reaction
    // flip it in place — one record, its final state, across a reload too.
    // Once signed, the next toggle is a revision of its own, built on it.
    const toggleReaction = async (peerHash, { messageId, messageSignHash, emoji, active }) => {
        contactPeer(peerHash, 'reactions');
        if (!messageSignHash) {
            throw new Error('Cannot react: message revision is not synced yet');
        }
        if (typeof active !== 'boolean') {
            throw new TypeError('toggleReaction: the displayed state of the reaction (active) is required');
        }
        const myHash = $userPQ.currentUserHash;
        const token = pinActiveSession(myHash, 'toggleReaction:start');
        const dialogHash = getDialogHash(peerHash);
        const logicalKey = `${dialogHash}|${messageId}|${emoji}`;
        const chainKey = `rx:${logicalKey}`;
        const isThisReaction = (intent) => intent?.kind === 'reaction'
            && intent.dialogHash === dialogHash && intent.messageId === messageId && intent.emoji === emoji;

        const { intentId, desiredActive } = await serialized(captureLocks, chainKey, async () => {
            const last = await lastIntentOf(myHash, isThisReaction);
            // Coalesced only onto the same target revision: a toggle on another
            // revision is another action.
            if (last && isUnsignedDialogIntent(last.intent) && last.intent.messageSignHash === messageSignHash) {
                let desired = null;
                const outcome = await updateUnsignedIntent(last.id, (intent) => {
                    desired = !intent.desiredActive;
                    return { ...intent, desiredActive: desired };
                });
                if (outcome === 'updated') return { intentId: last.id, desiredActive: desired };
                if (outcome === 'failed') throw new Error('This reaction could not be stored for sending. Nothing was sent — try again.');
            }
            assertSessionUnchanged(token, 'toggleReaction:beforeCommit');
            const desired = !active;
            const id = await enqueueIntent(
                { kind: 'reaction', relation: 'dialog_message_reactions', peerHash, dialogHash, messageId, messageSignHash, emoji, desiredActive: desired, ownerHash: myHash },
                myHash,
                'dialog_message_reactions'
            );
            if (id === null) throw new Error('This action could not be stored for sending. Nothing was sent — try again.');
            return { intentId: id, desiredActive: desired };
        });

        const optimisticId = addOptimisticReaction(dialogHash, messageId, emoji, logicalKey, desiredActive);
        updateOptimisticStatus(optimisticId, 'syncing');
        const run = runOnChain(chainKey, intentId, token, (row) => {
            for (const item of optimisticItems.value.values()) {
                if (item.type === 'reaction' && item.logicalKey === logicalKey) item.reactionHash = row?.reaction_hash ?? item.reactionHash;
            }
        }, () => updateOptimisticStatus(optimisticId, 'awaiting_approval'));
        run.then(
            (handle) => {
                if (!handle) {
                    removeOptimisticItem(optimisticId);
                    return;
                }
                handle.acceptance.then((outcome) => updateOptimisticStatus(optimisticId, outcome.kind === 'accepted' ? 'synced' : 'error'));
            },
            (e) => {
                if (e instanceof VaultLockedError) {
                    updateOptimisticStatus(optimisticId, 'awaiting_unlock');
                    return;
                }
                console.error('[dialogs] toggleReaction failed:', e);
                if (e?.permanent) removeOptimisticItem(optimisticId);
                else updateOptimisticStatus(optimisticId, 'error');
            }
        );
        return optimisticId;
    };

    /**
     * Publish a "read" receipt for a specific message revision.
     *
     * Deliberate, never automatic: the product requires the user to confirm
     * they have reviewed this version of the history by pressing a button, so
     * this is NOT called on render. Receipts are irreversible by design — the
     * table has no deleted_flag — which is exactly why the acknowledgement
     * must be an explicit act.
     *
     * Bound to message_sign_hash: an edited message is a new revision and
     * needs its own acknowledgement.
     */
    const receiptOps = new Map();

    const rowOfMutation = (m) => m?.modified ?? m?.changes ?? null;
    const isReceiptEntry = (receiptHash) => (entry) =>
        entry.relation === 'dialog_message_receipts'
        && (entry.mutations || []).some((m) => rowOfMutation(m)?.receipt_hash === receiptHash);

    const knownReceipt = async (receiptHash, myHash) => {
        if (await getAccepted('dialog_message_receipts', receiptHash, myHash)) return { kind: 'exists' };
        const cached = await readDialogRow('dialog_message_receipts', receiptHash);
        if (cached && cached.peer_hash === myHash && await admitReceiptRow(cached)) return { kind: 'exists' };
        const { entries: intents } = await intentsOf(myHash);
        const intent = intents.find((e) => e.relation === 'dialog_message_receipts' && e.intent?.row?.receipt_hash === receiptHash);
        if (intent) return { kind: 'intent', intent };
        if ((await pendingEntries(myHash)).some(isReceiptEntry(receiptHash))) return { kind: 'queued' };
        if ((await quarantinedEntries(myHash)).some(isReceiptEntry(receiptHash))) return { kind: 'rejected' };
        return null;
    };

    const sendReceipt = async (peerHash, { messageId, messageSignHash }, type) => {
        contactPeer(peerHash, 'receipts');
        if (!messageSignHash) {
            throw new Error('Cannot acknowledge: message revision is not synced yet');
        }
        const myHash = $userPQ.currentUserHash;
        const receiptHash = computeReceiptHash(messageId, messageSignHash, myHash, type);
        const opKey = `${myHash}|${receiptHash}`;
        const inFlight = receiptOps.get(opKey);
        if (inFlight) return inFlight;
        const op = sendReceiptOnce(peerHash, { messageId, messageSignHash }, type, myHash, receiptHash)
            .finally(() => { if (receiptOps.get(opKey) === op) receiptOps.delete(opKey); });
        receiptOps.set(opKey, op);
        return op;
    };

    const sendReceiptOnce = async (peerHash, { messageId, messageSignHash }, type, myHash, receiptHash) => {
        const token = pinActiveSession(myHash, 'sendReceipt:start');
        const dialogHash = getDialogHash(peerHash);

        const dialogColls = getDialogCollections(dialogHash);
        await dialogColls.receipts.preload().catch(() => {});
        // Already acknowledged: the deterministic hash makes this a no-op
        // rather than a duplicate insert the server would reject.
        if (dialogColls.receipts.get(receiptHash)) return receiptHash;

        const known = await knownReceipt(receiptHash, myHash);
        if (known?.kind === 'exists' || known?.kind === 'queued') return receiptHash;
        if (known?.kind === 'rejected') {
            throw new Error('This receipt was rejected earlier — retry or discard it in the failed-writes banner.');
        }
        assertSessionUnchanged(token, 'sendReceipt:beforeCommit');
        const intentId = known?.kind === 'intent'
            ? known.intent.id
            : await enqueueIntent({
                kind: 'receipt', relation: 'dialog_message_receipts', peerHash, dialogHash, ownerHash: myHash,
                row: {
                    receipt_hash: receiptHash,
                    dialog_hash: dialogHash,
                    message_id: messageId,
                    peer_hash: myHash,
                    type,
                    message_sign_hash: messageSignHash,
                    owner_timestamp: nextOwnerTimestamp(null),
                },
            }, myHash, 'dialog_message_receipts');
        if (intentId === null) throw new Error('This action could not be stored for sending. Nothing was sent — try again.');
        await dispatchDialogIntent(intentId, token);
        return receiptHash;
    };

    const sendReadReceipt = (peerHash, ref) => sendReceipt(peerHash, ref, 'read');

    /**
     * §4.3: "delivered" is a fact about arrival, so unlike "read" it goes out
     * automatically — the moment a verified message lands on this device.
     * The deterministic receipt hash makes repeats no-ops.
     */
    const sendDeliveredReceipt = (peerHash, ref) =>
        sendReceipt(peerHash, ref, 'delivered').catch((e) => {
            // Delivery acknowledgement is best-effort background traffic;
            // failing it must not surface as a user-facing error.
            console.warn('[dialogs] delivered receipt failed:', e?.message || e);
        });

    /** Revisions the current user has explicitly acknowledged. */
    const isRevisionAcknowledged = (dialogHash, messageId, messageSignHash) => {
        if (!messageSignHash) return false;
        const receiptHash = computeReceiptHash(
            messageId, messageSignHash, $userPQ.currentUserHash, 'read'
        );
        return !!getDialogCollections(dialogHash).receipts.get(receiptHash);
    };

    const decryptReactionRow = async (dialogHash, row) => {
        try {
            const key = await getSenderMsgKey(dialogHash, row.reactor_hash);
            if (!key) return { ...row, decrypted: false, emoji: '?' };

            const emoji = await decryptContent(key, row.type_b64);
            return { ...row, decrypted: true, emoji };
        } catch (e) {
            console.error("Decrypt reaction error", e);
            return { ...row, decrypted: false, emoji: '?' };
        }
    };

    return {
        getDialogHash,
        getDialogIdentity,
        selfHashOf,
        initDialogKeys,
        getSenderMsgKey,
        sendMessage,
        captureMessageIntent,
        onOwnSend,
        followPeerMessages,
        ownDialogCarriesGrant,
        dispatchMessageIntent,
        editMessage,
        decryptMessageRow,
        deleteMessage,
        uploadAttachment,
        fetchFile,
        getFileAvailability,
        openVideoSource,
        getMessageHistory,
        firstRevisionsOf,
        readPeerParts,
        createDialogCheckpoint,
        verifyDialogCheckpoint,
        compareDialogCheckpoint,
        diffDialogCheckpoint,
        describeCheckpointDiff,
        checkpointAlerts,
        alertingPeers,
        scanCheckpointAlerts,
        refreshCheckpointAlert,
        checkpointPeers,
        readCheckpointPart,
        admitMessageRow,
        isMessageAdmitted,
        blockedByOf,
        isRowAdmitted,
        admitReactionRow,
        admitReceiptRow,
        retryCardAdmissions,
        toggleReaction,
        sendReadReceipt,
        sendDeliveredReceipt,
        isRevisionAcknowledged,
        decryptReactionRow,
        optimisticItems,
        addOptimisticMessage,
        addOptimisticMessageWithId,
        addOptimisticReaction,
        updateOptimisticStatus,
        retireProjections,
        retireReactionProjections,
        acceptanceRevision,
        ensureProjectionsHydrated,
        removeOptimisticItem,
        discardFailedItem,
    };
});
