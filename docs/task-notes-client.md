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
| PR 2: notes dialogs in `dialogs.store` | To do |
| PR 3: the note list | To do |
| PR 4: UI | To do |
| PR 5: guarded mode | To do |

`ensureDerivedCard` and the note dialog contexts have no production call
sites yet. Notes dialogs, the note list and the UI remain to be wired in
PRs 2–4.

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

- "Me" in a note is the notes identity, not `currentUserHash`: a `selfFor(peer)`
  (or a `useDialogIdentity` composable supplying `selfHash`) used for the
  dialog hash, keys, edit, delete and `isMine`.
- The dialog of a note is `EncryptionManagerPQ.noteDialog(noteId)`; rows come
  from the SDK's `noteDialog` builders.
- Keys: `sender_msg_key` from the notes identity and the note peer, the SDK's
  derivation (no `evm_skey`); a `dialog_keys` row from the notes identity
  wrapped to the peer's `crypt_pkey`. The server takes a message only from a
  sender with a `dialog_keys` row in the dialog, so that row goes first.
- **No reactions in a note.** The server refuses a reaction to one's own
  message and one by a user with no `dialog_keys` row in the dialog
  (`Chat.Data.Dialog.Guards`, `chat` `main`). Every message of a note is the
  notes identity's, so the server refuses any reaction in a note. The SDK's
  `checkNoteWrite` allows them; the client's `checkNoteRow` refuses them,
  withdrawals included, before anything is signed or queued.
- **No receipts in a note, ever.** `Page_Chat.vue` acknowledges every row whose
  `sender_hash` is not the current user (lines ~223 and ~307): in a note it would
  sign a delivered receipt as the account into the note dialog. This is the
  worst possible leak.
- **Firewall before enqueue:** refuse a row whose author does not match the
  note-ness of its dialog; refuse every receipt and reaction in a note dialog
  (`checkNoteRow`).
- Note shapes get no account read-session bearer (`collections.ts`
  `dialogShape`, `gatedStream`'s 401 path); a 401 marks the note unavailable.
- The note peer's card is a dependency of the dialog rows (published lazily
  with the first message of the first note, `ensureDerivedCard`).
- Account-signed side paths must not run for notes:
  `scanCheckpointAlerts`, gallery reads, read sessions.

## PR 3: the note list

- `src/store/notes.store.js` and an adapter in `src/lib/notes/` over the SDK's
  `notesList`: validation, parsing and keyed change plans come from the SDK.
- Slot `notes`: `{ "notes": { "<note_id>": { "name": "…", "created_at": 0 } } }`,
  written with `patchSlotJson('notes', { $keyed: ['notes'], … })`. A durable
  intent plans again against the latest verified slot; it never replays a
  patch computed earlier.
- `note_id`: 16 random bytes, 32 lowercase hex.
- Rename patches the name. Delete in this order, as the SDK's
  `planNoteDeletion` gives it: message tombstones, the `dialog_keys` row's
  `deleted_flag`, the slot entry.
- A note missing from the slot is still reachable through the notes
  identity's `dialog_keys` rows; list it as "Unnamed note" (may come later).

## PR 4: UI

- Route `/note/:noteId`, served by `Page_Chat`.
- For notes hide receipts ("saved", not "delivered"), reactions, gallery, guardian
  invites, checkpoints; files come later.
- "Notes" entry in the chats menu; list, new, rename, delete, search per the
  design.
- `UserList` and contact search hide derived cards.
- The "waits for an owner" state from #107 item 1.

## PR 5: guarded mode (spec phase 3)

- On a notes write held as `not_in_trust_chain`, write the vouch on demand:
  call `setContactAccess(account, notesHash, true)` on the active
  `EncryptionManagerPQ` instance, which delegates to the SDK's `contactAccess`
  service; then the write resumes.
- Approval holds become per signer.
- An account at the owner's maximum chain depth cannot keep notes on that
  server: say so, never fail silently.
- `trust` mode: read sessions as the notes identity.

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
- [ ] No notes card is published at registration or sign-in, only with the
      first message of the first note.
