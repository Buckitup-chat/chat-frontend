# Task: notes to self in the client

**Sources:** `chat` `main`: `docs/pq/reqs/pq_notes_to_self.proposed.md` (the
contract; phases 1–3). SDK `@buckitup/pq-client` 1.4.0
([notes contract](https://github.com/Buckitup-chat/pq-library/blob/bb3a1f3b6e15f3516ab89cf5dad6094342e9c751/docs/notes.md)):
`notes` (`accountNotes`, note peers), `notesList` (the `notes` slot and its
keyed changes), `noteDialog` (note dialog contexts, row builders, write
rules, deletion plan), `derivedIdentity` (`DERIVED_CARD_NAMES`), `dialogs`
(`sender_msg_key` without `evm_skey`).
**Design:** "Notes and QR" (notes list, new note, rename, delete,
search, voice note; "Each note is a separate chat with yourself. It syncs to
your other devices.").
**Frontend base:** `chat-frontend` `main` at `b930cfe` (includes #130 and #151).
**After this task:** `docs/task-subaccounts-client.md` reuses its machinery.

## Where it stands

| Step | State |
|---|---|
| PR 1: session identities and per-signer outbox | Merged, #89 |
| Review follow-ups of PR 1 | Issue #107. Items 2, 4, 5 merged in #130: fresh owner/server-card checks before replay, quarantined-card queue checks, and distinct device-read failure outcomes. Item 1 merged in #151. Item 3 is decided, below |
| Note dialog contexts in the session | `EncryptionManagerPQ.noteDialog`, `recoveredNoteDialog`, bound to the session; `noteWrites.ts` `checkNoteRow` |
| PR 2: notes dialogs in `dialogs.store` | Reading, sending text, editing and retracting a message done |
| PR 3: the note list | Done: reading, creating, renaming and deleting notes; recovered (unnamed) notes found, read and deleted |
| PR 4: UI | Done: Notes in the Chats menu, list, search, new, rename, delete, unnamed notes, the owner notice, per-note drafts and the note chat |
| PR 5: access modes | Done: on-demand vouch in `guarded` and `trust`, per-signer approval holds, read sessions as the notes identity, the chain-depth outcome |
| PR 6: attachments and voice notes | Blocked on the SDK: 1.4.0 defines no note attachments. Done meanwhile: attachments refused in notes at every entry point, and a note's file never read |


## The session

`EncryptionManagerPQ.noteDialog(noteId)` gives the SDK's `NoteDialogContext`
for the open account; `recoveredNoteDialog(peerHash)` gives the one of a
dialog found through the notes identity's `dialog_keys` rows, with no note id.
A context belongs to the session it was made in: it pins the session token
(`sessionGuard.ts` `pinActiveSession`, the token the outbox fences intents
with) and checks it on every use, then opens the account's notes again; it
holds no key of its own. After logout or an account switch it throws
`SessionFencedError`, and it stays fenced when the same account signs in
again: that session makes its own contexts, of the same dialog. Making one
while no account is open throws `VaultLockedError`.

The rows a note takes are `src/lib/notes/noteWrites.ts` `checkNoteRow`: the
SDK's `checkNoteWrite`, with reactions refused (below).

## #107 items 1 and 3

1. **#107 item 1 — a derived card on a server with no owner.** The card is
   held, not failed: the outbox entry carries `ownerHeld`, the delivery
   reports `held` with reason `awaiting_owner`, and the rows depending on it
   wait with it. The retry schedule asks the server again at the network
   retry interval, and the card goes by itself once the device has an owner.
   The account's sync status is `awaiting_owner` ("Waits for the server's
   owner") when every unfinished write waits for it. Before each attempt the
   sender asks the server for its owner and whether it holds the card; neither
   is remembered or taken from a card cache, so a node reset is seen.
   `ensureDerivedCard` answers `present` only when the server holds the card
   now. A card the server already holds settles even without an owner: the
   insert meets the row (`exists`) and registers no owner. The notes UI shows
   the hold as "Notes are kept on this device until this server has an owner"
   (PR 4).
2. **#107 item 3 — an older build replaying a derived write with the account's
   key.** A build from before #89, holding the leader lock, ignores
   `entry.signer` and proves a notes row with the account's key: the server
   refuses it but has seen the two together. Decided (2026-11-27): left as is.
   The server is trusted with this link, as with the connection-level link the
   notes spec accepts; the outbox format does not change for it. Builds since
   #89 read an entry whose `signer` is not a derived signer they know as a
   corrupt record, and never send it.

## PR 2: notes dialogs in `dialogs.store`

### Who "me" is

`dialogs.store` `getDialogIdentity(target)` (`src/lib/data/dialogIdentity.ts`)
takes a contact's `peerHash` or `{ noteId }`. In a note "me" is the notes
identity: the dialog hash, the sender key, `isMine` (`selfHashOf`) and
decryption come from it, and rows by anyone else are not read as own. A
note's identity is registered for the session. Keys, decrypted content,
note registrations and pending key reads are session-scoped: the first read
of another session empties them, and a read that outlives its session gives
nothing out and caches nothing.

### Sending text

`sendMessage({ noteId }, text)` stores a durable message intent that records
the note id. Text only for now; a checkpoint is refused. Building it
(`messageIntent.ts`):

1. Unless the notes identity's key row is on the server (verified, live) or
   queued: the notes identity's card and the note peer's (`ensureDerivedCard`),
   then the key row (`buildNoteDialogKeyRow`), wrapped to the peer's
   `crypt_pkey`. The server takes a message only from a sender with a
   `dialog_keys` row in the dialog.
2. The message (`buildNoteMessageRow`), checked by `checkNoteRow`. Its refs
   cite the note's rows the receive gate admitted as presented
   (`isRowAdmitted`): a note's own rows keep no accepted snapshot.

Each row is a ready row naming its `signer`. `signAndDispatchIntent` signs it
with that identity's key, and its outbox entry carries the signer, so the
request is proven by the rows' author: live, on retry and after a reload. The
outbox orders them: a key after its author's and its peer's queued cards
(`coordinator.ts`), a message after its dialog's queued key. A write that
failed after it was stored still goes; what depends on it waits for it.

A key another device of the account published first: every device wraps the
same `sender_msg_key`, so `derivedRowAppliedOnServer` takes a verified live key
of the same author to the same peer as this device's live insert. Any other
change of a key stands only as the exact row.

### Editing and retracting a message

`editMessage({ noteId }, messageId, text)` and `deleteMessage({ noteId },
messageId)` store a durable revision intent that records the note id. An edit
is text only and is the new text, so it never reads the current content. The
revision (`messageIntent.ts` `materializeNoteRevision`) is
`buildNoteEditRow` or `buildNoteRetractionRow` over the message's base,
checked by `checkNoteRow` and signed by the notes identity through the
account's outbox, after any write of the message still queued.

**The base** (`noteMessageBase`) is the message as this device knows it. The
revision waits up to 5 seconds for the note's shape to go live and then takes
the latest verified revision. When the shape fails or stays behind, as it does
offline, it takes the freshest row known here: verified on the shape, or the
notes identity's own still in the outbox. It waits for the shape without a
bound only when no row is known. The base must be that message of that note by
the notes identity, checked when the revision is stored and again when it is
built: every note of the account has the same author, and a queued row is
found by its message id alone.

**Rules.** A retracted message takes no edit: refused when the edit is
stored, including after a retraction stored and not yet built. Retracting it
again sends nothing.

**What the call returns.** `dispatched` once the server took it;
`queued` once it is stored and waits to go: behind an earlier write of its
message, offline, or after a failed attempt the outbox retries;
`awaiting_approval` and `awaiting_unlock` as for a contact. It rejects only
when nothing is left to send.

**Refused for good.** A revision the client refuses when it is built (the
message was retracted meanwhile, or the row is not the note's) is settled as a
note's message is (Rules, below). Until it is, the call returns
`awaiting_recovery`.

### A message's bubble

A note's message keeps no accepted snapshot: its author is the notes
identity. Its row on the shape is the evidence it was delivered
(`dialogs.store` `deliveredNoteRevision`) when it is that message, in the
dialog the bubble was written in, by the notes identity of the account signed
in now, and verifies under its key. A note identity merely known on this
device, another account's, never confirms a bubble. The bubble is retired by
that row, and after a reload reads as delivered from the cached row. A message the server refuses reads as failed from its
quarantined entry, after a reload too, and is discarded with it. One the
client refuses for good leaves no bubble (Rules).

### Reads

A note's dialog is read with no credential of the account
(`src/lib/data/noteDialogs.ts`): its shapes send no read-session bearer, and a
401 marks it unavailable without opening a session of the account.
`serverHoldsCard` reads a derived card anonymously. A dialog is marked as a
note's when its context is made and from every durable record that names a
derived signer: an outbox entry when it is sent, confirmed or reconciled, and
a ready-row intent. A reload's replay therefore reads it as a note's before
any note is opened.

### Rules

The dialog engine enforces these whoever calls it; the UI does not have to.

- **No reactions in a note.** The server refuses a reaction to one's own
  message and one by a user with no `dialog_keys` row in the dialog
  (`Chat.Data.Dialog.Guards`, `chat` `main`). Every message of a note is the
  notes identity's, so the server refuses any reaction in a note. The SDK's
  `checkNoteWrite` allows them; the client's `checkNoteRow` refuses them,
  withdrawals included, before anything is signed or queued.
- **No receipts in a note, ever.** A receipt of the account in a note's dialog
  would tie the account to the note. `Page_Chat.vue` acknowledges every row
  whose `sender_hash` is not the current user (lines ~223 and ~307); the page
  must take "me" from `selfHashOf` before it shows a note (PR 4). The engine
  refuses such a receipt regardless (below).
- **Contact-only operations refuse a note.** `dialogs.store` `contactPeer`:
  `toggleReaction`, `sendReadReceipt`, `sendDeliveredReceipt`,
  `createDialogCheckpoint` and `initDialogKeys` refuse `{ noteId }` before
  anything is stored. A note's message is text only, never a checkpoint.
- **No contact side paths for a note.** `ownDialogCarriesGrant`,
  `readPeerParts`, `refreshCheckpointAlert` answer `null`, `checkpointPeers`
  and so `scanCheckpointAlerts` skip it, `followPeerMessages` follows nothing,
  and the own-send hook (gallery grants) does not run. A note's dialog opens
  no read session of the account (Reads).
- **A note's identities are no contacts.** The notes identity and every note
  peer are derived from the account (`noteDialogs.ts` `isNoteIdentity`). The
  notes identity is known from sign-in; a note peer once its note's context
  is made or a durable record of the note names it. As a contact `peerHash`
  they take no message, revision, reaction, receipt, checkpoint or account
  dialog key.
- **The send path holds the note rules, a replay's included.** `noteDialogs.ts`
  `noteWriteRefusal`: the account signs no row into a note's dialog and no
  dialog key to an identity of a note; the notes identity writes only its
  card, the note's dialog key and its messages, a note peer only its card.
  `ingest.ts` checks it before a write is stored
  (`sendMutationsAndAwaitShape`) and on every attempt to send an entry
  (`replaySend`): an entry stored by another build is refused for good, never
  sent. An account row that names a dialog or a peer is checked against every
  note the queue names, so a reload checks it before any note is opened. That
  read is of the whole queue: a queue that cannot be read whole is never taken
  for one with no notes in it. Nothing is sent, and the attempt fails and is
  retried; while the account is locked it is the non-attempt a locked signing
  key is.
- **Every note row passes `checkNoteRow`** before it is signed: the author
  must match the note, and receipts and reactions are refused.
- **A note's write refused for good is settled.** A message or revision the
  client refuses when it is built (the note was deleted, the message
  retracted, the row is not the note's) is settled as `refused`
  (`intentRecovery.ts` `materializeOrSettle`), and a refused message's
  bubble is dropped. Recovery does not build it again, and the later writes
  of its message are not held behind it. A refusal is settled only once the
  intent reads back resolved from storage. Until then it is reported as
  `awaiting_recovery` and stays stored, and the next recovery settles it.

## PR 3: the note list

`src/store/notes.store.ts` over the SDK's `notesList`: validation, parsing and
change plans come from the SDK. Slot `notes`:
`{ "notes": { "<note_id>": { "name": "…", "created_at": 0 } } }`. `note_id` is
16 random bytes, 32 lowercase hex (`newNoteCreation`).

### Reading

`EncryptionManagerPQ.readNotesSlot` reads the account record, then the slot it
names, each as this device can prove it: the server's latest verified
revision, or this device's own newer copy. `absent` only when that is proven:
the shape is live and holds no row (or a tombstone), and nothing of ours names
one. When the shape is not live (waited for at most
`NOTES_LIVE_WAIT_MS`) or its row does not verify, and this device holds no
copy, the read is `unavailable`, never an empty list. An account record that
is not a record, whose slot map is not a map, or that gives the notes slot an
address that is not canonical uuid text is `invalid`: refused, never read as
no slot, and no change is stored against it. `found` with whatever the slot
decrypts to, `undecryptable` otherwise.

The store parses it (`parseNotesSlot`): `listed` (valid notes, and the ids of
entries that are not valid metadata, which stay stored), `malformed`,
`unreadable` or `unavailable`. The list belongs to the account it was read for:
an account switch empties it and reads the next account's, and a read still
under way for an earlier session never holds up the next one's. The store
follows the account's `user_storage` collection and reads again on every
change, another device's included.

### Creating and renaming

`create(name)` and `rename(id, name)` normalize the name (`normalizeNoteName`)
and store the change itself (`src/lib/notes/notesOps.ts` `NoteOp`), never a
patch: a create keeps its request, and so its note id, across retries. The
changes of the slot wait in one storage intent, in order (`notesOps`), and are
shown at once from this device's copy (`projectNotesOpsValue`).

Each time the write is built (`storageIntent.ts` `materializeStorageIntent`),
the changes are planned in order (`planCreateNote`, `planRenameNote`) against
the slot's latest verified revision, or this account's own still on its way:

- only while the user-storage shape is live (waited for at most
  `NOTES_LIVE_WAIT_MS`): with no connection the change waits as its intent,
  and is planned when the connection is back (intent recovery runs on
  `online`);
- a rename of a note no longer in the list is dropped: it never brings back a
  note another device removed;
- when the slot already holds them all, nothing is written: the intent
  settles (`NothingToWriteError`) once that reads back, and this device's copy
  of the slot is dropped;
- nothing is written over a slot that is not a notes record or does not
  decrypt: the change waits, and the store refuses new ones while it shows
  such a slot.

**Before delivery.** The changes stay with the write from the intent to its
signed row (`ReadyRowIntent.notesOps`) and its outbox entry
(`OutboxEntry.notesOps`), across a reload. The server takes any revision with
a newer `owner_timestamp` and does not check `parent_sign_hash`, so a row
planned against an older revision would overwrite another device's change.
Before every attempt to send it — the first, a retry, after a reload —
`ingest.ts` `requireNotesRowCurrent` checks that its parent is the slot's
latest verified revision on the server, or that the server already holds the
row, verified: a matching `sign_hash` on a row that does not verify proves
nothing. While that cannot be read or verified, the attempt waits. Once another
revision is the latest, the slot's undelivered notes writes, signed or in
the outbox, go back to being their changes (`intentRecovery.ts`
`replanNotesWrites`), and recovery plans them again; a change that did land
settles with nothing written.

`replanNotesWrites` is crash-safe and idempotent:

1. It reads every outbox and intent record of the account, or plans nothing:
   one it cannot read stops it with nothing changed.
2. The changes go into the slot's waiting intent with the records they come
   from (`replaces`): in the order they were made, after the changes of
   records it already replaces (`replacedOpCount`), before any made since. The
   intent counts only once it reads back with them.
3. Only then is each record settled — an outbox entry discarded, a signed
   intent resolved — and read back so (`storageIntent.ts`
   `settleReplacedNotesWrites`).

A run that stops part way leaves the records listed: the next run settles them
without adding their changes again, and the intent is not built until every
record it replaces is settled (`materializeStorageIntent`), so none of them is
delivered beside it.

A slot the account record names takes a change with or without a connection.
The slot itself is made with the first note, which needs the account record
proven: while it cannot be read the change is refused, with nothing stored.

What a call returns: `synced`, `queued`, `awaiting-approval` or
`awaiting-recovery`, as `saveStorageJsonPatch`; it throws only when the change
could not be stored.

### Deleting a note

`deleteNote(id)` deletes a note in the order the SDK's `planNoteDeletion`
gives (`src/lib/notes/noteDeletion.ts`): every message retracted, then the
notes identity's `dialog_keys` row marked deleted, then the list entry
removed. Each phase starts only once the previous one shows on the server.

**Progress.** The deletion is recorded on this device first: the account's
notes being deleted, in its encrypted local store, read back before it
counts. Every change to those records is read, made and written under one
lock across this device's tabs, so two deletions never write over each
other's progress. Each step plans again from the server's state, so a deletion
interrupted anywhere — a reload, a lost connection, another device's change
— resumes where it is. The store takes every deletion a step further whenever
something it waits for may have changed: the account's storage or outbox, a
deleted note's dialog, `online`, a sign-in.

**A session's step.** A run of the deletions pins the session it starts in,
and every step is fenced to it: checked after each wait, and right before
each write and each record it keeps. The writes themselves (`deleteMessage`,
`storeNoteDialogKeyDeletion`, `saveNotesOps`) pin that same session. A step
still under way after a logout or an account switch writes nothing, for
anyone.

**A step** (`stepNoteDeletion`):

1. Writes nothing while a write of the note is on its way: a message, a
   revision or the key in the outbox or as an intent, or a notes-list change
   naming the note. Every record of the account is read, or the step waits. A
   write of the note the server refused stops the deletion as `failed`.
2. Reads the evidence: the note's messages and key from its dialog's shapes,
   only while they are live (waited for at most 5 seconds); the list entry
   from the notes slot as the server holds it, live and verified
   (`readNotesSlot({ serverOnly: true })`), never this device's own unsent
   copy of the list. Anything less is `blocked`, and the step waits.
3. Tells a shape that has not caught up from a newer revision. Its
   retractions and key deletion count as done on the server's answer, before
   the shape shows them, so the deletion records the revision each was built
   over: a message's base `sign_hash`, and the deleted key's `owner_timestamp`
   (a key row has no `sign_hash`). While the shape still shows that very
   revision live — the same message revision, a key no newer — it is behind,
   and the step waits instead of writing that phase again. Any newer live
   revision, such as another device's edit over the retraction or a key it
   published again, superseded the write: the step does not wait, and
   `planNoteDeletion` verifies it and plans that phase again over it.
4. Writes the planned phase through the existing durable paths:
   - each message's retraction is a note revision intent (`deleteMessage`);
   - the key is a ready-row intent signed by the notes identity
     (`messageIntent.ts` `storeNoteDialogKeyDeletion`);
   - the entry is a `remove` notes-list change (`notesOps.ts`,
     `planRemoveNote`), planned like the others against the latest slot.

   It records what it wrote only once it is stored.

What another device writes meanwhile is taken in: a new message of the note is
retracted before the key, and a rename does not keep the entry. Once the key
is deleted, the note takes no new message (`ensureNoteDialogKey`). A note
being deleted takes no rename.

### Recovered notes

A note's dialog outlives its list entry: one whose entry is gone — another
device's list, a restore, a deletion stopped before its key — is still the
notes identity's. The store lists these as `recovered` (unnamed), from the
SDK's `noteDialogDirectory`: the notes identity's own `dialog_keys` rows,
each verified against its key, less the notes the list names and the keys
already deleted. A row that does not verify is left out. The list names a
note by every entry under a valid note id, its metadata malformed or not: such
an entry is still the list's note, never a recovered one. A key that is not a
note id (`isNoteId`) names no dialog and is left out, for discovery, for
registering the list's notes and for a recovered note's deletion evidence
alike, rather than fail the whole read.

- **Discovery** (`notes.store.ts` `recoveredOf`, `EncryptionManagerPQ.noteDirectory`):
  the notes identity's rows come from their own shape
  (`collections.ts` `getNotesKeysCollection`), read with no credential of the
  account, as a note's dialog is. They count only while that shape is live
  (waited for at most 5 seconds) and the list is proven; anything less is
  `unavailable`, never "none". The store reads them again when they change.
  The list's own notes are registered as notes (`noteDirectory` with no key
  rows) every time the list is read, whether or not those keys can be read:
  their dialogs are read with no credential of the account, and none of their
  identities is taken for a contact.
- **Reading:** `dialogs.store` takes `{ notePeer }` as a note
  (`recoveredNoteDialog`): its rows are the notes identity's and decrypt as
  such. A recovered note has no note id, so it takes no new message and no
  edit: it is read or deleted.
- **Deleting** (`deleteRecovered(peerHash)`): as `deleteNote`, recorded by
  its peer (`peer:<peer_hash>`), with no list entry to remove: its messages
  are retracted (revision intents naming `notePeer`), then its key is marked
  deleted. It is then recovered no more. That it has no entry is evidence like
  any other: read from the notes slot as the server holds it, live and
  verified — `listed` when an entry of the server's list is that dialog's
  note, `unknown` while the server's list is not proven, and the deletion
  waits. This device's own copy of the list never counts.

## PR 4: UI

Built from the app's own components, with the Chats and Contacts screens as
the reference for spacing, rows, icons, search, buttons and headers: no
separate design system.

- **Navigation.** Notes live inside Chats: a "Notes" row pinned at the top
  of the chats list, a row like the people's (`UserList.vue` slot `pinned`,
  shown while nothing is searched), opens the notes list, which leads back to
  Chats; the rail keeps Chats marked while the notes are open (`Menu_.vue`).
  The menu shell follows the notes list from sign-in, so a note's identities
  are known and a deletion goes on wherever the person is. When the account
  changes while a note is open, the page goes to the new account's notes.
- **The list** (`src/views/menu/views/Menu_Notes.vue`): laid out as the
  chats and contacts lists — sync status, search, rows of `Account_Item_PQ`
  with the notes icon in the picture's place (its `icon` prop), and a
  full-width "New note" button below them, as "Add new contact"; searched by
  name. "New note" asks for a name (`notePrompts.ts`,
  checked by `normalizeNoteName`) and opens the note. A note being deleted says
  so, or why it is not. Notes the list does not name are listed apart as
  "Unnamed notes"; while they cannot be checked, the section says so. A list
  that cannot be read or reached says so; it is never shown as empty.
- **No owner yet** (#107 item 1): while the account's sync status is
  `awaiting_owner`, the list says "Notes are kept on this device until this
  server has an owner".
- **A note** opens in `Page_Chat`: `/note/:noteId`, and
  `/note/unnamed/:peerHash` for an unnamed one. "Me" is the notes identity
  (`selfHashOf`): its messages are the person's own. `ChatWindow` `noteMode`
  offers text only — no reactions, quotes, read or delivered receipts, files,
  checkpoints, guardian invitations or peer photos — and the page sends no
  receipt. The header shows the note's icon where a contact's picture would
  be, and renames and deletes the note with the header's own pill buttons. An unnamed note is
  `readOnly`: read and deleted, never written to. Unsent text is kept per
  note: `ChatWindow` `draftKey` (`note:<note id>`, `note:peer:<peer hash>`)
  names the draft, under the notes identity, in the app's draft store.
- **People.** `UserList` leaves out this account's own note identities
  (`noteDialogs.ts` `isNoteIdentity`, followed as they become known).

## PR 5: access modes (spec phase 3)

On an `open` server nothing changes: no vouch is written. In `guarded` and
`trust` the account vouches for its notes identity, and only once the server
refuses it (`src/lib/notes/notesAccess.ts`).

- **Approval holds per signer.** An outbox approval hold belongs to the
  identity that writes and the shape (`outbox.ts` `approvalScopeOf`): the
  account's scope is the shape name, the notes identity's `notes:<shape>`. A
  refused note write holds the notes identity's writes of that shape, never
  the account's, and the reverse. The gate banner ("Waiting for approval by
  the device owner") shows the account's holds only; the notes identity's go
  to `notesAccess.ts` (`ingest.ts` `onDerivedApprovalHolds`).
- **On-demand vouch.** On a held note write, or a refused read session of the
  notes identity, `notesAccess.ts` reads the grant through the SDK's
  `contactAccess` (`contactAccessView`) and, when none is confirmed or
  pending, calls `EncryptionManagerPQ.setContactAccess(account, notesHash,
  true)`: the account's `storage.read` and `storage.write` vouches for the
  notes identity, durable as any contact-access request. Once verified rows
  confirm the grant, one held write of each scope is sent again
  (`ingest.ts` `HeldWriteProbe`) and the rest follow; parked reads reopen.
  While anything waits it asks again on a backoff (15 s doubling to 5 min),
  and at once on "Check again".
- **States** (`NotesAccessState`), shown in the notes list:
  `authorizing` (the vouch is on its way), `account_waits` (the account
  itself is not approved, so it cannot vouch: `cannot-grant`,
  `grant-not-in-effect`, `skipped:not-vouched`; nothing is signed),
  `no_owner`, `device_unavailable`, and `too_deep`. A confirmed grant is
  the client's preflight only: admission is the server's answer.
- **Chain depth.** The notes identity is one step further from the owner than
  the account. A note write the server still refuses after the grant is
  confirmed, or a refused read session after it, is `too_deep`: the list says
  the server does not take notes from this account, and the writes stay held,
  neither failed nor dropped.
- **Read sessions as the notes identity.** A note's dialog shapes and the notes
  identity's own `dialog_keys` send the notes identity's token, never the
  account's (`readSession.ts` `notesBearerFor`, `openNotesSession`). A
  `401 read_session_required` opens one, proven with the notes identity's
  key; no card is written to read. Refused (`403 not_in_trust_chain`), the
  stream reports and parks (`waitForNotesReadAccess`). Before the notes
  identity's card is on the server (`401 unknown_user`) it parks too, and the
  card's acceptance wakes it: in the tab that sent the card through its
  sender (`ingest.ts`), in every other tab of the account through the
  outbox's change notification, once a notes card it saw queued is queued no
  more (`notesAccess.ts`). A card another device of the account published
  passes through no outbox here: such a read also tries again on the
  `notesAccess.ts` backoff (15 s doubling to 5 min) until it opens. Waiting
  for the card asks for no vouch, shows no access status and writes no card. With no
  session to be had (no account open, another account's note), it is
  unavailable and stops.
- **Read-session isolation.** The notes identity's sessions are pinned to the
  account session that opened them (`sessionGuard.ts`): after logout, an
  account switch or the same account signing in again they give out no token,
  sign nothing and keep no token from an open still in flight. A token goes
  only to a read of that notes identity's own shapes: the notes keys of its
  hash, or a note's dialog it was marked an identity of
  (`noteDialogs.ts` `isNoteDialogIdentity`). A note of another account still
  live on the device sends no bearer and opens nothing.
- **Recovery of parked reads.** Access can change in other ways than this
  vouch: the owner's own vouch, or the server leaving `trust`. So parked note
  reads try again after every `notesAccess.ts` pass while a read waits:
  paced by the same backoff, and at once on reconnect and on "Check again". A
  refusal never starts a pass while one runs or is scheduled, so refusals do
  not drive a loop. A parked stream that reads again ends the wait and clears
  the access status, whether it read with a session or with none needed (the
  server left `trust`) (`readSession.ts` `notesReadSucceeded`). When the
  session ends, parked reads wake and stop.

## PR 6: attachments and voice notes

### Blocker: SDK attachment support for notes

The chat spec gives a note files as in any dialog, with the notes identity as
the uploader (`pq_notes_to_self.proposed.md` § A note is a dialog). SDK 1.4.0
does not define them yet
([notes contract, Integration limitations](https://github.com/Buckitup-chat/pq-library/blob/bb3a1f3b6e15f3516ab89cf5dad6094342e9c751/docs/notes.md)):

1. `checkNoteWrite` (`@buckitup/pq-client/noteDialog`) refuses a `files`
   manifest as `not_a_note_relation`. A `files` row carries no dialog hash,
   so the SDK has to define how a note owns a file: a manifest of the notes
   identity (`uploader_hash` = the note's author), signed by it, which a
   recovered note takes only as a deletion. Chunks need no SDK change:
   `uploadFileChunks` already takes any uploader and its key.
2. `planNoteDeletion` and `NoteDeletionState` carry no files: deleting a note
   would leave the notes identity's manifests and chunks on the server. Either
   that is accepted, as for a contact's dialog (the app writes no file
   tombstones), or the plan gains the note's files and a manifest deletion row.

The frontend writes neither until the SDK does; a second rule kept in the app
would be a second contract. No backend change is needed: `file` and
`file_chunk` writes are gated by their uploader, which the notes identity's
vouch already covers (PR 5).

Once the SDK defines them, the frontend part is: uploads signed by the notes
identity, the manifest queued as its write (`signer: { kind: 'notes' }`),
its approval hold scoped to it, chunk reads in `trust` with its read session
(`readSession.ts`), and the note's attach, drop and paste enabled.

### Voice notes

Voice notes depend on note attachments: a recording is an audio file sent as
an attachment. The app records no audio yet (it plays audio files), so voice
notes also need a recorder in the chat input. SDK 1.4.0 has no `voice`
content kind: a voice note is a `file` part with an audio type, with no
duration or waveform, unless the SDK adds one.

### Until then

- No entry point offers a file in a note: `ChatWindow` shows no attach
  button and takes no drop or paste in `noteMode`, `Page_Chat` sends none,
  and the transfer queue refuses a batch with no peer or a note identity as
  its peer before anything is stored or uploaded (`transfers.store.js`).
- A note's file is never read: `fileIntegrity.ts` `readVerifiedFile` refuses
  a file uploaded by an identity of a note (`NoteAttachmentUnsupportedError`)
  before any request, since a read would go out with the account's read
  session and tie the account to the note. `Page_Chat` asks no availability
  and fetches no image in a note.
- A note message carrying a file, image or video part (written by another
  client) shows the part's name with "Attachments in notes are not supported
  yet", in the file row style, with no download or state action.

## Acceptance

- [ ] Nothing the account signs lands in a note dialog: no receipts, reactions
      or PoP (fake-server test checks the PoP against each row's author).
- [ ] Notes created on one device appear on another device of the account.
- [ ] Rename and delete from two devices at once merge.
- [ ] Restoring the account from a backup file brings back the notes and
      their names.
- [ ] On a server with no owner, notes stay on the device and the UI says so;
      they go out once the server has an owner.
- [ ] In `guarded` mode the first note works after the on-demand vouch.
- [ ] In `trust` mode a note's dialog is read with the notes identity's read
      sessions after the vouch, never with the account's.
- [ ] An account at the owner's maximum chain depth is told its notes cannot
      go to that server; its note writes stay held.
- [ ] No notes card is published at registration or sign-in, only with the
      first message of the first note.
- [ ] Files and voice notes in a note, uploaded by the notes identity and read
      on another device of the account (after SDK note attachment support).
