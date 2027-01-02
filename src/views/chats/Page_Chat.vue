<template>
    <div class="h-100 w-100">
        <ChatWindow ref="chatWindowRef" :title="chatName" :avatarUrl="avatarUrl" :avatarHash="avatarHash" :messages="displayMessages"
            :showAuthorName="false" :my-hash="selfHash" :peer-hash="peerHash" :reactions="displayReactions"
            :capabilities="capabilities" :avatar-icon="isNote ? 'notes' : ''" :draft-key="draftKey" :acting-as="actingAs"
            :peer-status="peerStatus" :peer-short-id="peerShortId" :server-alerts="serverAlerts" :adding-contact="!!addingContact"
            @open-profile="openPeerProfile" @add-contact="addPeerToContacts" @confirm-handshake="openHandshake"
            :version-counts="versionCountByMsgId"
            :downloads="downloadsByKey" :images="imagesByKey"
            :availability="availabilityByKey" :videos="videosByKey" :audios="audiosByKey" :refused="refusedFiles"
            :kept="keptFiles.kept.value" :keeping="keptFiles.keeping.value" :kept-by-message="keptFiles.keptByMessage.value"
            @show-history="handleShowHistory" @delete-message="handleDeleteMessage" @switch-identity="openSwitcher"
            @send-file="handleSendFile" @download-file="handleDownloadFile" @show-file-state="handleShowFileState" @discard-message="(id) => $dialogs.discardFailedItem(id)"
            @show-image="handleShowImage" @play-video="handlePlayVideo" @play-audio="handlePlayAudio"
            :avatar-src="$avatars.photoUrl" @show-avatar="openGallery"
            :checkpoint-signing="checkpointSigning"
            @create-checkpoint="handleCreateCheckpoint" @checkpoint-info="handleCheckpointInfo"
            :invites="inviteViewsByMsgId" :can-invite="peerConfirmed" :inviting="inviting"
            @invite-guardian="guardianInvites.inviteGuardian" @answer-invite="guardianInvites.answerInvite"
            :shares="shareViewsByMsgId" :giving-back="givingBack" @give-back-share="recoveryShares.giveBack"
            @sendMessage="handleSendMessage"
            @toggleReaction="handleToggleReaction" @editMessage="handleEditMessage"
            @acknowledgeMessage="handleAcknowledge">
            <template #above-input><TransferPanel v-if="capabilities.attachments" :current-peer="peerHash || draftKey" /></template>
            <template #header-actions>
                <template v-if="isNote">
                    <!-- The header's own pill buttons (ChatWindow's guardian invitation). -->
                    <button v-if="capabilities.write" type="button" class="note-action btn btn-light btn-sm rounded-pill me-2" title="Rename"
                        aria-label="Rename note" :disabled="!!deletion" @click="handleRenameNote"><i class="_icon_edit_pen"></i></button>
                    <button type="button" class="note-action btn btn-light btn-sm rounded-pill me-2" title="Delete note" aria-label="Delete note"
                        :disabled="!!deletion && deletion.kind !== 'failed'" @click="handleDeleteNote"><i class="_icon_delete"></i></button>
                </template>
            </template>
        </ChatWindow>
        <CheckpointDiffModal v-if="checkpointDiff" :created-at="checkpointDiff.createdAt"
            :changes="checkpointDiff.changes" :future-added="checkpointDiff.futureAdded"
            @close="checkpointDiff = null" @jump="handleCheckpointJump" />
        <EditHistoryModal v-if="historyMsg && history"
            :current-text="historyMsg.text"
            :current-sign-hash="historyMsg._raw?.sign_hash || ''"
            :current-time="historyMsg.timestamp"
            :history="history"
            :reactions-by-version="historyReactions"
            @close="historyFor = null" />
        <FileStateModal v-if="fileState" :part="fileState.part"
            :availability="availabilityByKey[fileKey(fileState.part)] || null"
            :refused="!!refusedFiles[fileKey(fileState.part)]"
            :log="backfillLog(fileKey(fileState.part))"
            :from="fileState.msg?.isMine ? 'me' : chatName"
            :sent-at="fileState.msg?.timestamp || ''"
            :checking="fileStateChecking"
            :kept="!!keptFiles.kept.value[fileKey(fileState.part)]"
            :keeping="keptFiles.keeping.value[fileKey(fileState.part)] || null"
            :keep-error="keptFiles.errors.value[fileKey(fileState.part)] || ''"
            :message-deleted="!!fileState.msg?._deleted"
            @close="fileState = null" @refresh="handleFileStateAction" @keep="handleKeepFile" />
        <GalleryViewer v-if="viewer.index.value !== null && viewer.frames.value.length" :frames="viewer.frames.value"
            :index="viewer.index.value" count-join="of" @update:index="viewer.show" @close="viewer.close" />
    </div>
</template>

<script setup>
import { ref, computed, watch, inject, nextTick, onBeforeUnmount } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import ChatWindow from '@/components/chat/ChatWindow.vue';
import { useActingAs } from '@/composables/useIdentitySwitcher';
import { useAddContact } from '@/composables/useAddContact';
import { useServerWitness } from '@/composables/useServerWitness';
import { userPQStore } from '@/store/userPQ.store';
import { useDialogsStore } from '@/store/dialogs.store';
import { useTransfersStore } from '@/store/transfers.store';
import TransferPanel from '@/components/chat/TransferPanel.vue';
import { getDialogCollections } from '@/lib/data/collections';
import { useCollectionRows } from '@/lib/data/useCollection';
import { getCachedMedia, putCachedMedia } from '@/lib/data/mediaCache';
import { useAudioPlayback } from '@/composables/useAudioPlayback';
import { compareFeedOrder } from '@/lib/data/feedOrder';
import { recordAvailability, backfillLog } from '@/lib/data/availabilityLog';
import { isRefusedFile } from '@/lib/data/fileIntegrity';
import { isDeletedFile } from '@/lib/data/fileTransfer';
import { useKeptFiles, askKeepNearQuota } from '@/composables/useKeptFiles';
import { fileKey } from '@/lib/data/fileKey';
import FileStateModal from '@/components/chat/FileStateModal.vue';
import EditHistoryModal from '@/components/chat/EditHistoryModal.vue';
import CheckpointDiffModal from '@/components/chat/CheckpointDiffModal.vue';
import { loadCheckpointComparison, withAuthors } from '@/lib/data/checkpointComparison';
import { shortDayTime } from '@/lib/shortDate';
import { getUserCardsCollection } from '@/lib/data/collections';
import { reconcileOptimisticReactions } from '@/lib/data/reactionReconcile';
import { claimPendingEdit, submitPendingEdit, failPendingEdit, awaitPendingEditUnlock, reconcilePendingEditsWithVerifiedRows } from '@/lib/data/pendingEditTracker';
import { presentedRowFingerprint } from '@buckitup/pq-client/verifyDialogRow';
import { v7 as uuidv7 } from 'uuid';
import GalleryViewer from '@/components/GalleryViewer.vue';
import { useAvatarsStore } from '@/store/avatars.store';
import { usePeerGallery } from '@/composables/usePeerGallery';
import { useGuardianInvites } from '@/composables/useGuardianInvites';
import { useRecoveryShares } from '@/composables/useRecoveryShares';
import { useNotesStore } from '@/store/notes.store';
import { CONTACT_DIALOG, noteDialog } from '@/lib/data/dialogCapabilities';
import { promptNoteName, confirmNoteDeletion } from '@/lib/notes/notePrompts';
const { actingAs, openSwitcher } = useActingAs();

const $route = useRoute();
const $router = useRouter();
const $swal = inject('$swal');
const $mitt = inject('$mitt', null);
const $userPQ = userPQStore();
const $dialogs = useDialogsStore();
const $transfers = useTransfersStore();
const $avatars = useAvatarsStore();
// The notes list, for a note's name and its deletion; a contact's chat never loads it.
let notesStore = null;
const $notes = () => (notesStore ??= useNotesStore());

// A note of the account (route `note`) or a recovered one (`note_unnamed`)
// opens in this same screen: its writer is the notes identity, never the
// account, and what only a contact's dialog takes — receipts, reactions,
// checkpoints, guardians, the peer's photos — is not offered. A named note
// adds files; a recovered one opens the files it has and adds none.
const noteTarget = computed(() => {
    if ($route.name === 'note') return { noteId: String($route.params.noteId) };
    if ($route.name === 'note_unnamed') return { notePeer: String($route.params.peerHash) };
    return null;
});
const isNote = computed(() => !!noteTarget.value);
const isRecovered = computed(() => $route.name === 'note_unnamed');
// What this dialog offers (dialogCapabilities.ts): the one place a note differs from a contact's dialog in the window.
const capabilities = computed(() => (isNote.value ? noteDialog(isRecovered.value) : CONTACT_DIALOG));
const noteIdentity = computed(() => {
    if (!noteTarget.value || !$userPQ.currentUserHash) return null;
    try {
        return $dialogs.getDialogIdentity(noteTarget.value);
    } catch (e) {
        console.warn('[chat] the note is not open in this session:', e);
        return null;
    }
});
// What the dialog store takes: a contact's peer hash, or the note.
const dialogTarget = computed(() => noteTarget.value ?? $route.params.address);
// A contact's peer hash; a note has none.
const peerHash = computed(() => (isNote.value ? '' : $route.params.address));
const dialogHash = computed(() => (isNote.value ? noteIdentity.value?.dialogHash ?? null : $dialogs.getDialogHash(peerHash.value)));
// Who "me" is here: the notes identity in a note, the account otherwise.
const selfHash = computed(() => (isNote.value ? noteIdentity.value?.selfHash ?? '' : $userPQ.currentUserHash));
const deletionKey = computed(() => (noteTarget.value ? ('notePeer' in noteTarget.value ? `peer:${noteTarget.value.notePeer}` : noteTarget.value.noteId) : ''));
const deletion = computed(() => (deletionKey.value ? $notes().deletions[deletionKey.value] ?? null : null));
// Each note keeps its own unsent text: every note is written by the same notes identity.
const draftKey = computed(() => (deletionKey.value ? `note:${deletionKey.value}` : ''));

// A note belongs to the account it was opened under: when the account
// changes, the note's route means nothing to the new one — back to its notes.
watch(() => $userPQ.currentUserHash, (now, before) => {
    if (isNote.value && before && now !== before) void $router.replace({ name: 'notes' });
});

const chatName = computed(() => {
    if (noteTarget.value) {
        if ('notePeer' in noteTarget.value) return 'Unnamed note';
        const id = noteTarget.value.noteId;
        return $notes().notes.find((n) => n.id === id)?.name ?? 'Note';
    }
    const address = peerHash.value;
    if (!address) return 'User';

    const contact = $userPQ.contacts.find((e) => e.user_hash === address) || $userPQ.getUserByHash(address);
    if (contact && contact.name) {
        return contact.name;
    }

    return address;
});


const avatarHash = computed(() => peerHash.value || '');

// Who the peer is to this account, from the stored contact alone: met in person (the QR handshake
// set `confirmed`), saved without it, or not a contact. A note has no peer and keeps its header.
const peerContact = computed(() => (peerHash.value ? $userPQ.contacts.find((e) => e.user_hash === peerHash.value) ?? null : null));
const peerStatus = computed(() => {
    if (isNote.value || !peerHash.value) return null;
    if (!peerContact.value) return 'stranger';
    return peerContact.value.confirmed === true ? 'confirmed' : 'contact';
});
const peerShortId = computed(() => (peerHash.value ? peerHash.value.slice(2, 7) : ''));

// The server's own recovery alerts, by the hash it names its bot with and never by the card's name.
const serverWitness = useServerWitness();
const serverAlerts = computed(() => !!peerHash.value && peerHash.value === serverWitness.value);

const { adding: addingContact, addContact } = useAddContact();
const addPeerToContacts = () => addContact(peerHash.value, chatName.value === peerHash.value ? '' : chatName.value);
// Adding someone does not confirm them: the handshake is its own step, in person.
const openHandshake = () => $mitt?.emit('modal::open', { id: 'add_contact_handshake' });
// The profile, marked as opened from this dialog: its Back returns here.
const openPeerProfile = () => {
    if (peerHash.value) $router.push({ name: 'contact', params: { address: peerHash.value }, query: { from: 'chat' } });
};

const handleRenameNote = async () => {
    const target = noteTarget.value;
    if (!target || !('noteId' in target)) return;
    const name = await promptNoteName($swal, { title: 'Rename note', confirm: 'Rename', value: chatName.value });
    if (name === null || name === chatName.value) return;
    try {
        await $notes().rename(target.noteId, name);
    } catch (e) {
        $swal.fire({ icon: 'error', title: 'Note not renamed', text: String(e?.message || e) });
    }
};

// Deleting a note goes on by itself, across reloads, until the note is gone
// (notes.store deleteNote); the list shows how far it is.
const handleDeleteNote = async () => {
    const target = noteTarget.value;
    if (!target || !(await confirmNoteDeletion($swal, chatName.value))) return;
    try {
        if ('notePeer' in target) await $notes().deleteRecovered(target.notePeer);
        else await $notes().deleteNote(target.noteId);
        await $router.push({ name: 'notes' });
    } catch (e) {
        $swal.fire({ icon: 'error', title: 'Note not deleted', text: String(e?.message || e) });
    }
};

// Electric shape → TanStack DB collections for this dialog (lazy, per-dialog)
const dialogCollections = computed(() => (dialogHash.value ? getDialogCollections(dialogHash.value) : null));

// Live rows for messages (deleted rows are filtered in the decrypt pipeline).
// The readCache option is the offline-reload fallback (main-tanstack-
// proposal-v3.md, "IndexedDB read cache"): when SQLite/OPFS is unavailable
// and preload genuinely fails, previously mirrored rows of this exact dialog
// fill the gap until the shape catches up — a live row always wins per key,
// so a working persistence sees no change in behavior. getRowKey mirrors
// collections.ts's own getKey for this table.
const { rows: rawMessages } = useCollectionRows(
    computed(() => dialogCollections.value?.messages ?? null),
    { readCache: { table: 'dialog_messages', dialogHash: () => dialogHash.value, getRowKey: (r) => r.message_id } }
);

// Sender keys stream in independently of the messages they unlock: the peer
// creates its dialog_keys row at the same moment it sends its first message,
// so a message can arrive before the key that decrypts it.
const { rows: rawKeys } = useCollectionRows(
    computed(() => dialogCollections.value?.keys ?? null),
    { readCache: { table: 'dialog_keys', dialogHash: () => dialogHash.value, getRowKey: (r) => `${r.dialog_hash}|${r.sender_hash}` } }
);

// Author cards are a verification dependency, not just display data: a
// message from a first-time sender parks in the gate until their card
// arrives and verifies, so a cards tick must re-run the gate and the
// decrypt pass for anything still unverified.
const { rows: rawCards } = useCollectionRows(computed(() => getUserCardsCollection()));
watch(() => rawCards.value, async () => {
    await $dialogs.retryCardAdmissions();
    if (rawMessages.value?.length) scheduleDecrypt(rawMessages.value);
});

const decryptedMessages = ref([]);
const messageCache = new Map();
let decryptTimer = null;

// Async decryption started for dialog A must never write into dialog B:
// clearTimeout cannot cancel promises already in flight, so every async
// continuation checks the generation it was started under.
let dialogGeneration = 0;

watch(dialogHash, () => {
    dialogGeneration++;
    messageCache.clear();
    decryptedMessages.value = [];
    reactionsByMsgId.value = {};
});

const rebuildDecryptedMessages = (newRows) => {
    const out = [];
    for (const row of newRows) {
        // §3.2: deletion is a signed revision, not a disappearance — but it
        // is still a revision, and only messageCache (populated below by
        // scheduleDecrypt, past admitMessageRow) knows whether THIS row's
        // signature actually verified. Reading row.deleted_flag directly
        // here would render "Message deleted" for a forged tombstone before
        // — or even without ever — checking it against the gate; a row not
        // yet processed (or one that failed verification and belongs to a
        // still-live message) must not display as an authentic deletion.
        const entry = messageCache.get(row.message_id);
        if (entry) out.push(entry);
    }
    decryptedMessages.value = out;
};

const scheduleDecrypt = (newRows) => {
    if (decryptTimer) clearTimeout(decryptTimer);
    const generation = dialogGeneration;
    decryptTimer = setTimeout(async () => {
        if (generation !== dialogGeneration) return;

        // A delivered receipt of this pass is bound to the dialog the pass
        // started in, read now: the route can move on while a row is being
        // verified, and every computed here then names the next dialog. It
        // goes only for that dialog's own rows, and only while this page is
        // still mounted on it.
        const receiptTarget = capabilities.value.receipts && peerHash.value && dialogHash.value
            ? { peerHash: peerHash.value, dialogHash: dialogHash.value, me: $userPQ.currentUserHash }
            : null;
        const sendDeliveredReceipt = (row) => {
            if (!receiptTarget || !pageAlive || generation !== dialogGeneration) return;
            if (dialogHash.value !== receiptTarget.dialogHash || row.dialog_hash !== receiptTarget.dialogHash) return;
            if (!row.sign_hash || row.sender_hash === receiptTarget.me) return;
            $dialogs.sendDeliveredReceipt(receiptTarget.peerHash, {
                messageId: row.message_id, messageSignHash: row.sign_hash,
            });
        };

        // Tombstones go through admission like any row: a deletion is a
        // signed tip revision that outgoing refs_map entries point at
        // (pq_dialogs.md §Tail calculation), so a gate that never sees the
        // tombstone parks everything sent after the deletion forever. Only
        // the decrypt/receipt work below is skipped for them.
        const pending = [];
        for (const row of newRows) {
            const cached = messageCache.get(row.message_id);
            // Undecrypted and unverified entries are retried: the key or the
            // author's card or a missing parent may have arrived since. A
            // changed fingerprint (not just content_b64 — see
            // presentedRowFingerprint's own comment) means this is not the
            // row the cached verdict was ever computed for, verified or not.
            if (!cached || !cached._decrypted || cached._verify !== 'verified'
                || cached._fingerprint !== presentedRowFingerprint(row)) pending.push(row);
        }

        if (pending.length > 0) {
            const name = chatName.value;
            // Admission is sequential and oldest-first: parents overwhelmingly
            // predate their children, so this order admits a chain in one
            // pass instead of parking every child behind a concurrent race.
            pending.sort((a, b) => a.owner_timestamp - b.owner_timestamp);
            const entries = [];
            for (const row of pending) {
                entries.push(await (async (row) => {
                // Gate first (chat docs: invariants/02, 04): the row proves its
                // signature and causal refs before its content is treated as a
                // message. Invalid rows render as a warning, never as content —
                // showing attacker-supplied text under a peer's name is the
                // exact failure the gate exists to stop.
                const verdict = await $dialogs.admitMessageRow(row);
                // §4.3 ✓✓: arrival is a fact, so the delivered receipt goes
                // out automatically once the row verifies — unlike "read",
                // which stays a deliberate act. A tombstone is a revision
                // like any other and gets its own receipt: the sender learns
                // the deletion reached the peer, not just the server.
                if (verdict.status === 'verified') sendDeliveredReceipt(row);
                const date = new Date(row.owner_timestamp * 1000);
                const timestamp = `${date.getHours().toString().padStart(2, '0')}:${date.getMinutes().toString().padStart(2, '0')}`;
                const base = {
                    id: row.message_id,
                    isMine: row.sender_hash === selfHash.value,
                    timestamp,
                    _syncStatus: 'synced',
                    _fingerprint: presentedRowFingerprint(row),
                    _verify: verdict.status,
                    _dagVerified: verdict.status === 'verified' ? verdict.dagVerified : false,
                    _raw: row
                };
                if (verdict.status === 'invalid') {
                    return [row.message_id, {
                        ...base,
                        text: 'Message failed verification',
                        authorName: base.isMine ? 'Me' : name,
                        _decrypted: false,
                        _verifyReason: verdict.reason,
                        _verifyTerminal: verdict.terminal === true,
                    }];
                }
                if (row.deleted_flag && verdict.status === 'verified') {
                    return [row.message_id, {
                        ...base,
                        text: '',
                        authorName: base.isMine ? 'Me' : name,
                        _decrypted: true,
                        _deleted: true,
                    }];
                }
                if (row.deleted_flag) {
                    // Still 'waiting' on a causal dependency: not yet a
                    // canonical deletion, so it must not retire an existing
                    // optimistic projection or hide whatever legitimate state
                    // this message otherwise has — the same rule a waiting
                    // non-tombstone revision already gets below. Once the
                    // missing dependency arrives, the reconcile pass further
                    // down (or this row's own reprocessing) promotes it.
                    return [row.message_id, {
                        ...base,
                        text: '',
                        authorName: base.isMine ? 'Me' : name,
                        _decrypted: true,
                    }];
                }
                const decrypted = await $dialogs.decryptMessageRow(row);
                return [row.message_id, {
                    ...base,
                    text: decrypted.text,
                    parts: decrypted.parts || [],
                    authorName: decrypted.isMine ? 'Me' : name,
                    _decrypted: decrypted.decrypted === true,
                    _awaitingKey: decrypted.awaitingKey === true,
                }];
                })(row));
            }
            // Apply only if the user is still looking at the same dialog
            if (generation !== dialogGeneration) return;
            for (const [id, entry] of entries) messageCache.set(id, entry);
        }

        // Reconcile stale 'waiting' snapshots: a batch admits concurrently
        // with the gate's own cascade, so a child can be drained to verified
        // inside the gate after its UI entry was already written as waiting.
        for (const entry of messageCache.values()) {
            if (entry._verify === 'waiting' && $dialogs.blockedByOf(entry._raw?.dialog_hash, entry._raw)) {
                entry._verify = 'blocked';
                continue;
            }
            if (entry._verify === 'waiting' && entry._raw?.sign_hash
                && $dialogs.isRowAdmitted(entry._raw.dialog_hash, entry._raw)) {
                entry._verify = 'verified';
                entry._dagVerified = true;
                if (entry._raw.deleted_flag) entry._deleted = true;
                // The receipt goes out here or never: this row verified
                // inside the gate rather than at its own admission, and
                // once it is marked verified the pending filter above
                // excludes it from every later pass.
                sendDeliveredReceipt(entry._raw);
            }
        }

        rebuildDecryptedMessages(newRows);
        refreshVerifiedVersions();
    }, 200);
};

const refreshVerifiedVersions = () => {
    const rows = rawVersions.value || [];
    const keys = new Set(verifiedVersionKeys.value);
    let changed = false;
    for (const row of rows) {
        const key = `${row.message_id}|${row.sign_hash}`;
        if (!keys.has(key) && $dialogs.isRowAdmitted(row.dialog_hash, row)) { keys.add(key); changed = true; }
    }
    if (changed) verifiedVersionKeys.value = keys;
};

watch(() => rawMessages.value, (newRows, _, onCleanup) => {
    if (!newRows) return;

    // Rows from the shape stream are server-confirmed by definition
    for (const row of newRows) {
        const cached = messageCache.get(row.message_id);
        if (cached) {
            cached._syncStatus = 'synced';
        }
    }
    rebuildDecryptedMessages(newRows);

    scheduleDecrypt(newRows);
    onCleanup(() => { if (decryptTimer) { clearTimeout(decryptTimer); decryptTimer = null; } });
}, { immediate: true });


// §3.1: archived revisions per message. The count rides on the "edited"
// label; the decrypted list loads on demand when the user opens it.
const { rows: rawVersions } = useCollectionRows(
    computed(() => dialogCollections.value?.versions ?? null),
    { readCache: { table: 'dialog_messages_versions', dialogHash: () => dialogHash.value, getRowKey: (r) => `${r.message_id}|${r.sign_hash}` } }
);
const verifiedVersionKeys = ref(new Set());
const versionCountByMsgId = computed(() => {
    const out = {};
    for (const v of rawVersions.value || []) {
        if (!verifiedVersionKeys.value.has(`${v.message_id}|${v.sign_hash}`)) continue;
        out[v.message_id] = (out[v.message_id] || 0) + 1;
    }
    return out;
});

// Archived revisions are known revisions. An edit moves the old revision
// into the versions table and gives the tip a new sign_hash — refs that
// pinned the pre-edit revision would otherwise wait forever for a row that
// no longer exists among the tips. Feeding versions through the gate lets
// those refs resolve and drains whatever was parked on them; the decrypt
// pass then reconciles any entry still marked waiting.
watch(() => rawVersions.value, async (rows) => {
    if (!rows?.length) { verifiedVersionKeys.value = new Set(); return; }
    const keys = new Set();
    for (const row of rows) {
        try {
            const verdict = await $dialogs.admitMessageRow(row);
            if (verdict.status === 'verified') keys.add(`${row.message_id}|${row.sign_hash}`);
        }
        catch (e) { console.warn('Version admission failed:', row.message_id, e); }
    }
    verifiedVersionKeys.value = keys;
    if (rawMessages.value?.length) scheduleDecrypt(rawMessages.value);
}, { immediate: true });

// Screen 06: the edit history opens as its own view, differences highlighted
// inside the text, reactions pinned to the exact version they were made on.
const historyFor = ref(null); // the message whose history is open
const historyMsg = computed(() => historyFor.value && decryptedMessages.value.find((m) => m.id === historyFor.value));
const history = ref(null);

const fmtClock = (unixSec) => {
    const d = new Date(unixSec * 1000);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

// A peer's edit reaches the message, versions and keys shapes separately, so
// a history can open before what it should show has arrived. It loads again
// whenever the message's current revision, its archived versions or the
// dialog's keys change while it is open, and only the latest load is shown.
const versionsOf = (messageId) => (rawVersions.value || [])
    .filter((v) => v.message_id === messageId).map((v) => v.sign_hash).join(',');
watch(
    [historyFor, () => historyMsg.value?._raw?.sign_hash, () => historyFor.value && versionsOf(historyFor.value), rawKeys],
    async ([messageId], [openBefore], onCleanup) => {
        if (messageId !== openBefore) history.value = null;
        if (!messageId) return;
        let stale = false;
        onCleanup(() => { stale = true; });
        const loaded = (await $dialogs.getMessageHistory(dialogHash.value, messageId))
            .map((v) => ({ ...v, time: v.ownerTimestamp ? fmtClock(v.ownerTimestamp) : '' }));
        if (!stale) history.value = loaded;
    },
);
const handleShowHistory = (messageId) => { historyFor.value = messageId; };
watch(dialogHash, () => { historyFor.value = null; });

// Reactions belong to the exact version: group verified ones by the
// message_sign_hash they were made against, historical revisions included.
const historyReactions = computed(() => {
    const byVersion = {};
    const messageId = historyFor.value;
    if (!messageId) return byVersion;
    for (const r of rawAllReactions.value || []) {
        if (r.message_id !== messageId || r.deleted_flag) continue;
        if (!verifiedReactionKeys.value.has(`${r.reaction_hash}|${r.owner_timestamp}`)) continue;
        // the emoji itself is encrypted; the aggregated view already decrypts
        // current-revision ones — for history the count is what matters
        (byVersion[r.message_sign_hash] ??= []).push('•');
    }
    return byVersion;
});

// Reactions (deleted rows filtered below — the shape carries the full table slice)
const { rows: rawAllReactions } = useCollectionRows(
    computed(() => dialogCollections.value?.reactions ?? null),
    { readCache: { table: 'dialog_message_reactions', dialogHash: () => dialogHash.value, getRowKey: (r) => r.reaction_hash } }
);

// A reaction belongs to a specific message revision. Editing a message
// produces a new revision, and reactions made on the previous one are NOT
// carried over to it — reacting again moves the row to the new revision.
// Messages are versioned; reactions are not.
const currentSignHashOf = (messageId) =>
    (rawMessages.value || []).find((m) => m.message_id === messageId)?.sign_hash;

// Signature admission is async; the verified key set is refreshed per sync
// tick and the computed below filters on it, so a forged reaction never
// renders even transiently.
const verifiedReactionKeys = ref(new Set());
watch(() => rawAllReactions.value, async (rows) => {
    if (!rows) return;
    const keys = new Set();
    for (const r of rows) {
        if (r.deleted_flag) continue;
        if (await $dialogs.admitReactionRow(r)) keys.add(`${r.reaction_hash}|${r.owner_timestamp}`);
    }
    verifiedReactionKeys.value = keys;
}, { immediate: true });

const rawReactions = computed(() =>
    rawAllReactions.value.filter(
        (r) => !r.deleted_flag
            && verifiedReactionKeys.value.has(`${r.reaction_hash}|${r.owner_timestamp}`)
            && r.message_sign_hash === currentSignHashOf(r.message_id)
    )
);

// Read receipts. Plaintext by design (the server answers unread counts without
// keys), append-only, and bound to one message revision — an edited message
// needs its own acknowledgement.
const { rows: rawReceipts } = useCollectionRows(
    computed(() => dialogCollections.value?.receipts ?? null),
    { readCache: { table: 'dialog_message_receipts', dialogHash: () => dialogHash.value, getRowKey: (r) => r.receipt_hash } }
);

// message_id -> { mine: bool, peers: [user_hash] } for the displayed revision
// Same admission as reactions: a read receipt is a signed claim by a peer,
// and an unverified one must not flip a message to "read".
const verifiedReceiptKeys = ref(new Set());
watch(() => rawReceipts.value, async (rows) => {
    if (!rows) return;
    const keys = new Set();
    for (const r of rows) {
        if (await $dialogs.admitReceiptRow(r)) keys.add(`${r.receipt_hash}|${r.owner_timestamp}`);
    }
    verifiedReceiptKeys.value = keys;
}, { immediate: true });

const receiptsByMsgId = computed(() => {
    const me = $userPQ.currentUserHash;
    const out = {};
    for (const r of rawReceipts.value || []) {
        if (!verifiedReceiptKeys.value.has(`${r.receipt_hash}|${r.owner_timestamp}`)) continue;
        if (r.message_sign_hash !== currentSignHashOf(r.message_id)) continue;
        const entry = out[r.message_id] || (out[r.message_id] = { mine: false, peers: [], deliveredPeers: [] });
        if (r.type === 'delivered') {
            if (r.peer_hash !== me && !entry.deliveredPeers.includes(r.peer_hash)) entry.deliveredPeers.push(r.peer_hash);
            continue;
        }
        if (r.type !== 'read') continue;
        if (r.peer_hash === me) entry.mine = true;
        else if (!entry.peers.includes(r.peer_hash)) entry.peers.push(r.peer_hash);
    }
    return out;
});

// Deliberate act, never automatic: sending is driven by a button, not by the
// message appearing on screen. A receipt cannot be withdrawn (the table has no
// deleted_flag), so it must not be produced as a side effect of scrolling.
const pendingReceipts = ref(new Set());

const handleAcknowledge = async (messageId) => {
    if (!peerHash.value || !dialogHash.value) return;
    if (pendingReceipts.value.has(messageId)) return;

    const message = decryptedMessages.value.find((m) => m.id === messageId);
    const messageSignHash = message?._raw?.sign_hash;
    if (!messageSignHash) {
        console.warn('[chat] receipt skipped: message not synced yet', messageId);
        return;
    }

    pendingReceipts.value = new Set(pendingReceipts.value).add(messageId);
    try {
        await $dialogs.sendReadReceipt(peerHash.value, { messageId, messageSignHash });
    } catch (e) {
        console.error('Failed to send read receipt:', e);
        $swal.fire({
            icon: 'error',
            title: 'Confirmation not sent',
            text: e?.message || 'Could not publish the read receipt. Please try again.',
        });
    } finally {
        const next = new Set(pendingReceipts.value);
        next.delete(messageId);
        pendingReceipts.value = next;
    }
};

const reactionsByMsgId = ref({});
let reactionTimer = null;

const aggregateReactions = (newRows) => {
    if (reactionTimer) clearTimeout(reactionTimer);
    const generation = dialogGeneration;
    reactionTimer = setTimeout(async () => {
        if (generation !== dialogGeneration) return;
        if (!newRows) {
            reactionsByMsgId.value = {};
            return;
        }

        const aggregated = {};
        const dialogHashVal = dialogHash.value;
        if (!dialogHashVal) return;

        await Promise.all(newRows.map(async (row) => {
            const decrypted = await $dialogs.decryptReactionRow(dialogHashVal, row);
            if (!decrypted.decrypted || !decrypted.emoji) return;

            const emoji = decrypted.emoji;
            const msgId = row.message_id;

            if (!aggregated[msgId]) aggregated[msgId] = {};
            if (!aggregated[msgId][emoji]) {
                aggregated[msgId][emoji] = { count: 0, hasMine: false };
            }

            aggregated[msgId][emoji].count++;
            if (row.reactor_hash === $userPQ.currentUserHash) {
                aggregated[msgId][emoji].hasMine = true;
            }
        }));

        // The user may have switched dialogs while we were decrypting
        if (generation !== dialogGeneration) return;
        reactionsByMsgId.value = aggregated;

        // Reconcile optimistic reactions against server rows INCLUDING
        // tombstones, matched by the deterministic reaction_hash: an
        // un-react confirms as a tombstone, which carries no emoji and
        // never appears in the active aggregate.
        // The confirmed state must also match the revision the intent targeted:
        // a row still pointing at the previous revision has not yet absorbed
        // this click, even though it is live (§3.5 — see reactionReconcile.ts
        // for the echo-race invariant this dual guard proves).
        const confirmed = reconcileOptimisticReactions(
            $dialogs.optimisticItems.values(), rawAllReactions.value, dialogHashVal, currentSignHashOf
        );
        if (confirmed.length) {
            const rows = new Map((rawAllReactions.value || []).map((r) => [r.reaction_hash, r]));
            await $dialogs.retireReactionProjections(confirmed, (hash) => rows.get(hash) ?? null);
        }
    }, 200);
};

watch(() => rawReactions.value, (newRows, _, onCleanup) => {
    aggregateReactions(newRows);
    onCleanup(() => { if (reactionTimer) { clearTimeout(reactionTimer); reactionTimer = null; } });
}, { immediate: true });

// A sender key arriving after the messages it unlocks: re-run decryption for
// everything still waiting, otherwise those messages stay on
// "Waiting for keys..." until the page is reloaded. This is the common case
// for the peer's first message — their key row and message land together.
watch(() => rawKeys.value, () => {
    scheduleDecrypt(rawMessages.value || []);
    aggregateReactions(rawReactions.value || []);
});

// Merge optimistic messages with server rows
const displayMessages = computed(() => {
    const activeOptimisticIds = new Set();
    const activeOptimistic = [];
    for (const item of $dialogs.optimisticItems.values()) {
        if (item.type !== 'message' || item.dialogHash !== dialogHash.value) continue;
        // A placeholder stands until retireProjections replaces it with
        // verified canonical state; meanwhile it shadows the shape row.
        activeOptimisticIds.add(item.id);
        activeOptimistic.push({
            id: item.id,
            text: item.text,
            authorName: item.authorName,
            isMine: item.isMine,
            timestamp: item.timestamp,
            _syncStatus: item.status,
            _optimistic: true,
            ownerTimestamp: item.ownerTimestamp,
        });
    }

    // Overlay in-flight / failed edits: show the attempted text and mark its
    // state, so a rejected versioned edit is not indistinguishable from an
    // accepted one. A row still shadowed by an active optimistic placeholder
    // above is skipped here — otherwise a still-unverified echo would render
    // side by side with the placeholder that already represents it.
    const withEdits = decryptedMessages.value
        .filter((m) => !activeOptimisticIds.has(m.id))
        .map((m) => {
        const pending = pendingEdits.value.get(m.id);
        const base = pending ? { ...m, text: pending.text, _editStatus: pending.status } : { ...m };
        const receipt = receiptsByMsgId.value[m.id];
        base._acknowledgedByMe = !!receipt?.mine;
        base._acknowledgedByPeers = receipt?.peers?.length || 0;
        base._deliveredToPeers = receipt?.deliveredPeers?.length || 0;
        base._acknowledgePending = pendingReceipts.value.has(m.id);
        return base;
    });

    // Ordered by AUTHORING time (the UUIDv7 inside message_id), not by
    // owner_timestamp: that is the revision counter, an edit must raise it,
    // and sorting by it teleported edited messages to the end of the feed.
    return [...activeOptimistic, ...withEdits].sort((a, b) =>
        compareFeedOrder(a.id, a._raw?.owner_timestamp || a.ownerTimestamp || 0, b.id, b._raw?.owner_timestamp || b.ownerTimestamp || 0));
});

watch(dialogHash, (hash) => { if (hash) void $dialogs.ensureProjectionsHydrated(); }, { immediate: true });

watch([() => decryptedMessages.value, () => $dialogs.acceptanceRevision], ([entries]) => {
    if (!dialogHash.value) return;
    const canonical = new Map(entries.filter((m) => m._verify === 'verified' && m._raw?.sign_hash).map((m) => [m.id, m._raw]));
    if (canonical.size) void $dialogs.retireProjections(dialogHash.value, canonical);
});

// An acceptance recorded after the reaction's echo: decide those reactions again.
watch(() => $dialogs.acceptanceRevision, () => aggregateReactions(rawReactions.value || []));

// Merge optimistic reactions with aggregated reactions
const displayReactions = computed(() => {
    const merged = {};
    for (const [msgId, emojis] of Object.entries(reactionsByMsgId.value)) {
        merged[msgId] = {};
        for (const [emoji, data] of Object.entries(emojis)) {
            merged[msgId][emoji] = { ...data, status: 'synced' };
        }
    }

    for (const item of $dialogs.optimisticItems.values()) {
        if (item.type !== 'reaction' || item.dialogHash !== dialogHash.value) continue;
        if (!merged[item.messageId]) merged[item.messageId] = {};
        const existing = merged[item.messageId][item.emoji];

        if (item.desiredActive) {
            if (existing) {
                if (!existing.hasMine) {
                    existing.count++;
                    existing.hasMine = true;
                }
                existing.status = item.status;
            } else {
                merged[item.messageId][item.emoji] = { count: 1, hasMine: true, status: item.status };
            }
        } else if (existing && existing.hasMine) {
            // Optimistic removal: my reaction disappears before the tombstone
            // returns through the shape stream
            existing.count = Math.max(0, existing.count - 1);
            existing.hasMine = false;
            existing.status = item.status;
            if (existing.count === 0) {
                delete merged[item.messageId][item.emoji];
                if (Object.keys(merged[item.messageId]).length === 0) delete merged[item.messageId];
            }
        }
    }

    return merged;
});

const handleToggleReaction = async (messageId, emoji) => {
    if (!peerHash.value || !dialogHash.value) return;

    // React to the exact revision the user is looking at. A message that has
    // not round-tripped yet has no sign_hash — reacting to it would produce a
    // signed mutation with an invalid empty target.
    const message = decryptedMessages.value.find((m) => m.id === messageId);
    const messageSignHash = message?._raw?.sign_hash;
    if (!messageSignHash) {
        console.warn('[chat] reaction skipped: message not synced yet', messageId);
        return;
    }

    try {
        // The toggle inverts what the user sees (optimistic state included);
        // the store keeps the desired end state durably — see toggleReaction.
        const active = !!displayReactions.value?.[messageId]?.[emoji]?.hasMine;
        await $dialogs.toggleReaction(peerHash.value, { messageId, messageSignHash, emoji, active });
    } catch (e) {
        console.error("Failed to toggle reaction:", e);
    }
};

// ---------- profile photos (pq_avatars) ----------

const { avatarUrl, viewer, openGallery } = usePeerGallery({ peerHash, messages: decryptedMessages });

// ---------- §2.3 downloads ----------

// One batch = one composed message (screen 02); the queue store owns the
// rest — per-row pause/resume/cancel, ordering, and sending the message when
// the last live row lands.
// A note's files go to the note itself (`{ noteId }`), uploaded by the notes identity.
const handleSendFile = (files, caption) => {
    if (!capabilities.value.addAttachments) return; // ChatWindow offers none
    $transfers.enqueueBatch(isNote.value ? noteTarget.value : peerHash.value, files, caption).catch((e) => {
        console.error('Failed to enqueue transfers:', e);
    });
};

// Files whose manifest or chunks contradict their sender's signatures
// (docs/invariants.md §6a), by fileKey. One record for every way a file is
// shown — row, picture, video, the state screen — and no handler starts on
// one again: another attempt gets the same bytes and the same answer. The
// media maps below (*ByKey) are keyed by fileKey too.
const refusedFiles = ref({});
const refuseOn = (e, key) => {
    if (!isRefusedFile(e)) return false;
    refusedFiles.value = { ...refusedFiles.value, [key]: true };
    return true;
};

// §1.3: images fetch themselves — the picture IS the message, so waiting for
// a tap would leave the bubble showing a blur nobody asked to resolve.
// Decrypted bytes live in the module-level media cache: chunks are immutable,
// so re-entering the dialog reuses the picture instead of re-downloading it.
const imagesByKey = ref({});

const fetchImage = async (part) => {
    const id = fileKey(part);
    if (refusedFiles.value[id] || imagesByKey.value[id]?.url || imagesByKey.value[id]?.status === 'downloading') return;

    const cached = getCachedMedia(id);
    if (cached) {
        imagesByKey.value = { ...imagesByKey.value, [id]: { status: 'done', url: cached } };
        return;
    }

    imagesByKey.value = { ...imagesByKey.value, [id]: { status: 'downloading', done: 0, total: 0 } };
    try {
        const bytes = await $dialogs.fetchFile(part, {
            onProgress: (p) => {
                const cur = imagesByKey.value[id];
                if (cur?.status === 'downloading') {
                    imagesByKey.value = { ...imagesByKey.value, [id]: { status: 'downloading', done: p.done, total: p.total } };
                }
            },
        });
        const url = putCachedMedia(id, bytes, part.mimeType || 'image/*');
        imagesByKey.value = { ...imagesByKey.value, [id]: { status: 'done', url } };
    } catch (e) {
        console.error('Image download failed:', e);
        imagesByKey.value = { ...imagesByKey.value, [id]: refuseOn(e, id) ? {} : { status: 'error' } };
    }
};

// Kick off fetches for images that appeared in the rendered list. A note's
// are read as the notes identity's files (fileReadAuth.ts).
watch(() => decryptedMessages.value, (msgs) => {
    if (!capabilities.value.attachments) return;
    for (const m of msgs || []) {
        for (const p of m.parts || []) {
            if (p.kind === 'image') fetchImage(p);
        }
    }
});

// The carousel lives in ChatWindow; the page only has to make sure the
// frame the user opened is actually being fetched (a failed one retries).
const handleShowImage = (part) => fetchImage(part);

// Per-dialog view state resets; the media cache underneath persists, so a
// return to this dialog repopulates instantly from it.
watch(dialogHash, () => {
    imagesByKey.value = {};
});

// §2.4: how much of each attachment this node can serve. Checked once per
// attachment when it first appears — the answer only changes as chunks
// arrive, and a download attempt refreshes it.
const availabilityByKey = ref({});
const availabilityAsked = new Set();

const checkAvailability = async (part) => {
    const key = fileKey(part);
    try {
        const a = await $dialogs.getFileAvailability(part);
        availabilityByKey.value = { ...availabilityByKey.value, [key]: a };
        // Screen 05, backfill progress: what this client has observed, when.
        if (!a.unknown) recordAvailability(key, a.present, a.total);
    } catch (e) {
        console.warn('Availability check failed for', part.fileId, e);
        refuseOn(e, key);
    }
};

// ---------- screen 05: file state ----------

const fileState = ref(null); // { part, msg }
const fileStateChecking = ref(false);

const handleShowFileState = (part, msg) => {
    fileState.value = { part, msg };
    checkAvailability(part);
};

// One button, two honest meanings: complete → download; partial → re-poll
// the counts now (the closest a client can get to "prioritize this"). A kept
// file is complete on this device whatever the node holds.
const handleFileStateAction = async () => {
    const st = fileState.value;
    const key = st && fileKey(st.part);
    if (!st || refusedFiles.value[key]) return;
    const a = availabilityByKey.value[key];
    if (keptFiles.kept.value[key] || (a && !a.unknown && a.present >= a.total)) {
        fileState.value = null;
        await handleDownloadFile(st.part);
        return;
    }
    fileStateChecking.value = true;
    try { await checkAvailability(st.part); }
    finally { fileStateChecking.value = false; }
};

// Keep on this device (keptFiles.ts): the account's kept files, the switch in
// the file state screen, and a failure said out loud — a keep that did not
// fit is not a cache miss to swallow.
const keptFiles = useKeptFiles({
    owner: () => $userPQ.currentUserHash,
    onError: (message) => $swal.fire({ icon: 'error', title: 'File not kept', text: message }),
    confirmNearQuota: askKeepNearQuota($swal, () => $router.push({ name: 'account_storage' })),
});

const handleKeepFile = async (on) => {
    const st = fileState.value;
    if (!st) return;
    const key = fileKey(st.part);
    // The only copy left: letting it go cannot be undone from here.
    const onlyCopy = !!st.msg?._deleted || !!availabilityByKey.value[key]?.deleted;
    if (!on && onlyCopy && !window.confirm('Only this device has this file. Remove it from this device?')) return;
    await keptFiles.setKept(st.part, st.msg?.id || '', on, peerHash.value);
};

watch(() => decryptedMessages.value, (msgs) => {
    if (!capabilities.value.attachments) return; // nor looked up
    for (const m of msgs || []) {
        for (const p of m.parts || []) {
            const key = fileKey(p);
            if ((p.kind === 'file' || p.kind === 'image') && !availabilityAsked.has(key)) {
                availabilityAsked.add(key);
                checkAvailability(p);
            }
        }
    }
});

watch(dialogHash, () => {
    availabilityByKey.value = {};
    availabilityAsked.clear();
});

// §1.4: a video opens on demand — streaming through the Service Worker when
// it is available, or as a downloaded blob when it is not.
const videosByKey = ref({});
const videoSources = new Map();

const handlePlayVideo = async (part) => {
    const id = fileKey(part);
    if (refusedFiles.value[id] || videosByKey.value[id]?.url) return;
    videosByKey.value = { ...videosByKey.value, [id]: { status: 'opening' } };
    try {
        const source = await $dialogs.openVideoSource(part, {
            onProgress: (p) => {
                const cur = videosByKey.value[id] || {};
                videosByKey.value = {
                    ...videosByKey.value,
                    [id]: { ...cur, status: cur.url ? cur.status : 'opening', done: p.done, total: p.total },
                };
            },
            // §1.4, playback starts from the first chunk: the prefix becomes a
            // playable src immediately; the full file replaces it when done.
            onPartial: (url) => {
                videosByKey.value = {
                    ...videosByKey.value,
                    [id]: { ...videosByKey.value[id], status: 'ready', url, partial: true },
                };
            },
            // A chunk that failed while streaming ends this playback and its
            // session: refused for good, or a failure the user may retry.
            onFailed: (e) => {
                videoSources.get(id)?.release();
                videoSources.delete(id);
                videosByKey.value = { ...videosByKey.value, [id]: refuseOn(e, id) ? {} : { status: 'error' } };
            },
        });
        videoSources.set(id, source);
        videosByKey.value = {
            ...videosByKey.value,
            [id]: { status: 'ready', url: source.url, streaming: source.streaming, partial: false },
        };
    } catch (e) {
        console.error('Video open failed:', e);
        videosByKey.value = { ...videosByKey.value, [id]: refuseOn(e, id) ? {} : { status: 'error' } };
    }
};

const { audios: audiosByKey, load: handlePlayAudio } = useAudioPlayback(
    // A refusal joins the record every other view of a file reads.
    (part, opts) => $dialogs.fetchFile(part, opts).catch((e) => { refuseOn(e, fileKey(part)); throw e; }),
    () => [dialogHash.value, $userPQ.currentUserHash],
);

// Video state survives dialog switches on purpose: streaming sessions are a
// map entry in the worker, downloaded videos live in the media cache — both
// cheap to keep, and re-entering the chat replays without re-fetching.

const downloadsByKey = ref({});

const handleDownloadFile = async (filePart) => {
    const key = fileKey(filePart);
    if (refusedFiles.value[key]) return;
    downloadsByKey.value = { ...downloadsByKey.value, [key]: { status: 'downloading', done: 0, total: 0 } };
    try {
        const bytes = await $dialogs.fetchFile(filePart, {
            onProgress: (p) => {
                downloadsByKey.value = { ...downloadsByKey.value, [key]: { status: 'downloading', done: p.done, total: p.total } };
            },
        });
        // Decrypted client-side; hand the plaintext to the browser's save flow.
        const blob = new Blob([bytes], { type: filePart.mimeType || 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filePart.name || 'file';
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        downloadsByKey.value = { ...downloadsByKey.value, [key]: { status: 'done' } };
    } catch (e) {
        console.error('Download failed:', e);
        // Deleted by its uploader: a state of the file, not a failure to retry;
        // the manifest re-read below says so.
        downloadsByKey.value = { ...downloadsByKey.value, [key]: refuseOn(e, key) || isDeletedFile(e) ? {} : { status: 'error' } };
        // A failure usually means chunks are still travelling — re-read the
        // counts so the row can say how far along it is instead of just "failed".
        checkAvailability(filePart);
    }
};

const handleDeleteMessage = async (messageId) => {
    try {
        await $dialogs.deleteMessage(dialogTarget.value, messageId);
    } catch (e) {
        console.error('Failed to delete message:', e);
    }
};

// ---------- signed DAG checkpoint ----------

// Signing awaits the server round trip; the button stays disabled meanwhile
// so a slow link cannot queue N carriers from N impatient taps.
const checkpointSigning = ref(false);
let pageAlive = true;
onBeforeUnmount(() => { pageAlive = false; });

const handleCreateCheckpoint = async () => {
    if (checkpointSigning.value) return;
    checkpointSigning.value = true;
    try {
        await $dialogs.createDialogCheckpoint(peerHash.value);
        if (!pageAlive) return; // no minutes-late toast on another screen
        $swal.fire({ icon: 'success', title: 'Checkpoint signed', timer: 2500, showConfirmButton: false });
    } catch (e) {
        if (!pageAlive) return;
        // A transient failure left the signed carrier durable in the outbox:
        // it WILL be retried and the marker appears when a connection
        // returns. Telling the user it failed outright would be the inverse
        // of the old false "signed" — both misreport the outbox contract.
        if (e?.message === 'CHECKPOINT_AWAITING_APPROVAL') {
            $swal.fire({
                icon: 'info', title: 'Checkpoint waits for approval',
                text: 'The signed checkpoint is stored on this device and is sent once the device owner approves your account.',
            });
            return;
        }
        const queued = e?.cause && e.cause.name === 'IngestError' && !e.cause.permanent;
        if (queued) {
            $swal.fire({
                icon: 'info', title: 'Checkpoint queued',
                text: 'No connection right now — the signed checkpoint is stored and will be sent when the network returns.',
            });
            return;
        }
        const details = e?.details
            ? ` (${e.details.waiting || 0} waiting, ${e.details.unadmitted?.length || 0} unverified)`
            : '';
        $swal.fire({ icon: 'error', title: 'Cannot checkpoint yet', text: `${e.message}${details}` });
    } finally {
        checkpointSigning.value = false;
    }
};

// Guardian invitations (pq_recovery_shares § Inviting).
const guardianInvites = useGuardianInvites({
    peerHash, dialogHash, messages: decryptedMessages,
    peerName: chatName, swal: $swal, isAlive: () => pageAlive,
});
const { views: inviteViewsByMsgId, peerConfirmed, inviting } = guardianInvites;

// Backup pieces (pq_recovery_shares § Holding): kept when the dialog opens.
const recoveryShares = useRecoveryShares({
    peerHash, messages: decryptedMessages,
    peerName: chatName, swal: $swal, isAlive: () => pageAlive,
});
const { views: shareViewsByMsgId, givingBack } = recoveryShares;

watch(dialogHash, (dh) => {
    if (!dh || !peerHash.value) return;
    // warn, not swallow: this visit is the index's only bootstrap path, and
    // a silent failure here means a silently dead alert dot
    $dialogs.refreshCheckpointAlert(peerHash.value)
        .catch((e) => console.warn('[chat] checkpoint alert refresh failed:', e));
}, { immediate: true });

const chatWindowRef = ref(null);
const checkpointDiff = ref(null); // { createdAt, changes, futureAdded } → CheckpointDiffModal

const handleCheckpointInfo = async ({ part, messageId }) => {
    try {
        const result = await loadCheckpointComparison($dialogs, peerHash.value, part, messageId);
        if (result.kind === 'diff') {
            checkpointDiff.value = withAuthors(result, $userPQ.currentUserHash, chatName.value);
            return;
        }
        $swal.fire({ title: `Checkpoint · ${shortDayTime(part.createdAt)}`, text: result.text });
    } catch (e) {
        $swal.fire({ icon: 'error', title: 'Checkpoint check failed', text: String(e.message || e) });
    }
};

// Arriving from the alert dot (?checkpoint=<messageId>): open THAT
// checkpoint's comparison once the messages are decoded, then drop the query
// so a reload does not reopen it. Waiting on decryptedMessages is the point —
// the dot is tapped before this dialog has any content in memory.
//
// The alert fired for a specific checkpoint of this user's; resolving "the
// newest checkpoint in the feed" instead would let the peer swap the
// comparison base by signing their own checkpoint on top (their carrier is
// newer, so the alert's diff would silently vanish behind it).
const checkpointPartOf = (msg) => (msg?.parts || []).find((x) => x.kind === 'checkpoint');

const resolveCheckpointMessage = (wanted) => {
    if (typeof wanted === 'string' && wanted.startsWith('dmsg_')) {
        const msg = decryptedMessages.value.find((m) => m.id === wanted);
        const part = checkpointPartOf(msg);
        return part ? { part, messageId: msg.id } : null;
    }
    // Legacy '?checkpoint=1' (a reloaded old URL): newest checkpoint this
    // user signed, in feed order — never the peer's.
    let best = null;
    for (const msg of decryptedMessages.value) {
        if (!msg.isMine) continue;
        const part = checkpointPartOf(msg);
        if (!part) continue;
        if (!best || compareFeedOrder(msg.id, part.createdAt, best.messageId, best.part.createdAt) > 0) {
            best = { part, messageId: msg.id };
        }
    }
    return best;
};

// One shot per arrival: decryptedMessages is reassigned on every rebuild and
// the un-awaited router.replace leaves a window where the query is still set —
// without the guard a rebuild in that window would run the comparison twice.
let checkpointOpening = false;
watch([() => $route.query.checkpoint, decryptedMessages], async ([wanted]) => {
    if (!wanted || checkpointOpening) return;
    const found = resolveCheckpointMessage(wanted);
    if (!found) return;
    checkpointOpening = true;
    try {
        await $router.replace({ name: 'chat', params: { address: peerHash.value } });
        await handleCheckpointInfo(found);
    } finally {
        checkpointOpening = false;
    }
}, { immediate: true });

const handleCheckpointJump = async (messageId) => {
    checkpointDiff.value = null;
    await nextTick();
    chatWindowRef.value?.jumpToMessage(messageId);
};

const handleSendMessage = (text, replyTo = null) => {
    if (!text.trim() || !dialogTarget.value || !dialogHash.value || !capabilities.value.write) return;
    const dialogHashVal = dialogHash.value;
    const nowSec = Math.floor(Date.now() / 1000);
    const messageId = "dmsg_" + uuidv7();

    // A reply is a composed message: the quote part carries a snapshot of the
    // cited content, so it stays readable whatever happens to the original.
    const content = replyTo
        ? [{
            kind: 'quote',
            authorHash: replyTo.authorHash,
            messageId: replyTo.messageId,
            signHash: replyTo.signHash,
            snapshot: replyTo.snapshot,
        }, { kind: 'text', text: text.trim() }]
        : text.trim();

    (async () => {
        let captured;
        try {
            captured = await $dialogs.captureMessageIntent(dialogTarget.value, content, messageId, nowSec);
        } catch (e) {
            console.error("Failed to store message:", e);
            $swal.fire({ icon: 'error', title: 'Could not send', text: String(e.message || e) });
            return;
        }
        const optimisticId = $dialogs.addOptimisticMessageWithId(dialogHashVal, captured.payload.messageId, text.trim(), nowSec);
        await $dialogs.dispatchMessageIntent(captured.intentId, captured.payload, captured.token, (status) => {
            $dialogs.updateOptimisticStatus(optimisticId, status);
        });
    })();
};

// A versioned edit can legitimately fail (stale base tip, node unreachable),
const pendingEdits = ref(new Map()); // message_id -> { text, status, token, targetSignHash, targetOwnerTimestamp, error? }

const handleEditMessage = async (messageId, newText) => {
    if (!dialogTarget.value || !newText.trim() || !capabilities.value.write) return;
    const text = newText.trim();
    const edited = decryptedMessages.value.find((m) => m.id === messageId);
    const myToken = claimPendingEdit(pendingEdits.value, messageId, text, edited?._raw?.sign_hash ?? null);
    pendingEdits.value = new Map(pendingEdits.value);
    try {
        const { status, signHash, ownerTimestamp } = await $dialogs.editMessage(dialogTarget.value, messageId, text);
        if (status === 'awaiting_unlock') {
            // Stored; it goes out after the unlock. Shown as waiting, not as failed.
            if (awaitPendingEditUnlock(pendingEdits.value, messageId, myToken)) pendingEdits.value = new Map(pendingEdits.value);
            return;
        }
        if (submitPendingEdit(pendingEdits.value, messageId, myToken, signHash, ownerTimestamp, { awaitingApproval: status === 'awaiting_approval' })) {
            pendingEdits.value = new Map(pendingEdits.value);
            reconcilePendingEdits();
        }
    } catch (e) {
        console.error("Failed to edit message:", e);
        if (failPendingEdit(pendingEdits.value, messageId, myToken, e)) {
            pendingEdits.value = new Map(pendingEdits.value);
            $swal.fire({
                icon: 'error',
                title: 'Edit not saved',
                text: 'The edited message could not be sent. The original text is still what others see.',
            });
        }
    }
};

const reconcilePendingEdits = () => {
    if (pendingEdits.value.size === 0) return;
    const verifiedRevisions = decryptedMessages.value
        .filter((m) => m._verify === 'verified')
        .map((m) => ({ id: m.id, signHash: m._raw?.sign_hash }));
    const cleared = reconcilePendingEditsWithVerifiedRows(pendingEdits.value, verifiedRevisions);
    if (cleared.length) pendingEdits.value = new Map(pendingEdits.value);
};
watch(decryptedMessages, reconcilePendingEdits);
</script>
