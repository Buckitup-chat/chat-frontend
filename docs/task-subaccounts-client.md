# Task: subaccounts in the client — personas, adding accounts, switching

**Status:** implemented locally; D1–D3 approved on 2026-12-16 (§ Acceptance),
their wording still to be applied to the PR #1030 specs. The client uses SDK
1.6.0 from npm (D4). Real-environment acceptance is pending.
**Sources:** `chat` PR #1030 at `dff1506`: `docs/pq/reqs/pq_subaccounts.proposed.md`
(this task is its client side), `pq_subaccount_keys.proposed.md` (where the
set's keys are kept), `pq_account_seed.proposed.md` (account seed, personas v2,
recovery phrase); `pq_notes_to_self.proposed.md` (notes identity derivation and
per-signer session support already in the client).
The client pins `@buckitup/pq-client` 1.6.0 for account seeds, personas v2,
keyring lineage, detach tombstones and the set walk.
**Before this task:** notes to self (`docs/task-notes-client.md`), which builds
the derived-identity machinery this task reuses.

## Goal

One sign-in, several identities. The person signs in to their **master**
account with its passkey, as today, and then acts as any of their other
identities without another passkey:
- **personas** created inside the master, derived from its keys;
- **accounts added** from a backup file, from another device or domain by
  device link, or from another account on this device.

## Out of scope

- Venues (origins). Partners run their own instance of the server on their
  domain with their own frontend; this client does not manage venues.
- Talking to several servers from one client (subaccounts phase 3).
- Delegation (phase 4), rooms (`pq_rooms.proposed.md`), the `device_webrtc`
  meeting point.
- Unread counters or incoming messages for identities that are not active:
  like other accounts on the device today, an inactive identity gets nothing
  until the person switches to it.

## Terms

| Term | Meaning |
|---|---|
| **Master** | The account the device's passkey opens. A per-device fact: each device opens one master |
| **Persona** | An identity derived from an account's keys and an index; that account can always derive it again |
| **Keyring** | A slot in an account's User Storage with the full keys of the accounts added to it |
| **The person's set** | The master, its personas, its keyring entries, and recursively the personas and keyrings of every account in it |
| **Activate** | Act as an identity of the set: sign, prove keys, read as it |

## What exists

| Piece | Where |
|---|---|
| One signed-in account per tab; switching accounts is logout and login | `EncryptionManagerPQ.login` / `logout`, `#openAccountLocally`, `#activateSession`; `Account_Selector.vue` |
| Identities derived from the account, a per-signer outbox, the owner gate for derived cards | `src/lib/data/sessionIdentities.ts`, `src/lib/notes/derivedCard.ts`, `ingest.ts` (notes PR #89, follow-ups #130) |
| The payload that moves an account: `{ identity, keys }` | `exportBackup`, `src/lib/backupContents.ts`; file, community shares, device link and passkey copy all use it |
| Moving an account today creates a vault of its own | `importVaultKeys` |
| Device link | `Modal_Link_Device.vue` (shows the code, receives), `Modal_Link_Approve.vue` (reads the code, sends); `useLinkRoom.js` joins `room:<id>` on the build's `API_URL`; the code is `<room>.<fingerprint>` (SDK `deviceLink.ts`) |
| Local stores | L2/L3 encrypted under the active account's `crypt_skey` (`docs/persistence-encryption.md`), so each identity's local data is its own |

## Account seed and recovery phrase

A new account draws one 32-byte `account_seed`; every key of the account
derives from it (SDK `accountSeed`, salt `buckitup/account/v1`, golden
vectors). The seed travels with the account payload as `keys.account_seed`
(backup file, recovery envelope, passkey copy, device link, keyring entry) and
is checked wherever it is read: every key derived from it must equal the stored
one, or the payload is refused and the entry listed as damaged. An account
created before the seed has none and keeps working; it has no phrase.

- **Show recovery phrase** (`RecoveryPhraseCard.vue`): for the active identity,
  if it has a seed; the passkey is asked every time; that identity's 24
  BIP-39 words only, no passphrase, no PBKDF2.
- **Restore from a phrase** (`Modal_Account_Restore_Phrase.vue`,
  `src/lib/recovery/recoveryPhrase.ts`): the words derive the keys, the card
  is found on the server by `user_hash` and checked, and the account is
  restored as a backup is. A persona v2's phrase restores that persona as a
  standalone account, the master of that device. Words are never stored or
  logged.

## Personas

New personas are **v2**: each has its own seed, derived from its account's
keys and an index, and its keys derive from that seed as an account's do:

```
persona_seed(P, i) = HKDF(IKM = P.sign_skey || P.crypt_skey,
                          salt = "buckitup/persona/v2", info = I2OSP(i, 4) || "seed", L = 32)
persona keys       = account keys from persona_seed
```

A persona's seed (its phrase) reveals that persona only, with its own
personas and notes. **v1** personas (`buckitup/persona/v1`, keys straight from
the parent's keys, no seed) keep their keys and `user_hash`; v1 derivation
stays until the migration below has run everywhere and is removed in a later
release (`pq_account_seed` § Personas v1, option B). The notes derivation is
unchanged.

- Golden vectors for both versions in the SDK. The SDK `personas` module owns
  the free-index decision and the recovery scan of both versions; the client
  reads and verifies cards on its server and gives the results to the SDK.
- **The list is the keyring.** A persona is a keyring entry of its account with
  `persona: { index, version?, hidden? }` (`version: 2` for v2; none means
  v1), its full keys (a v2's `account_seed` among them), its card and its name
  as `label`. Creating writes that entry; hiding sets `hidden`; renaming
  changes `label`.
- **Creating needs the server:** a v2 persona at the lowest index that no
  keyring entry, recorded v1 index (`persona_migration`), legacy slot entry or
  server card of either version takes. Its card is published at once through
  the owner gate derived cards pass, then its entry is kept. A creation
  stopped part way is finished, with the same index and version, by the next
  one.
- **v1 migration.** The first time an account with v1 personas is the master
  on a device, each one listed in the legacy `personas` slot whose published
  card checks out is moved into the keyring with its v1 keys, and recorded as
  moved in the record's `persona_migration` map (index → v1 user_hash) only
  once User Storage shows its entry. A run cut short is finished by a later
  sign-in; nothing writes the legacy slot again. A moved persona is listed
  from the keyring; a recorded index whose entry was removed or detached since
  is listed nowhere and does not open (`movedPersonaEnded`), while the index
  stays taken. Until the keyring can be proven (read and verified, or proven
  absent after the sign-in's reconciliation has settled), a direct v1
  activation is refused as unavailable.
- **Recovery without the keyring:** derive indexes 0, 1, 2… of both versions
  and look their cards up; stop after 5 indexes in a row without a card. The
  lookups tell the server the hashes belong together; accepted, like the
  connection-level link the notes spec accepts.
- A persona is not cut off from its account: hiding removes it from the list.
  An identity that must leave the person is an added account instead.

## Added accounts: the keyring

A named slot `keyring` in the master's User Storage, `$keyed`, one entry per
account:

```json
{ "entries": {
    "<user_hash>": {
      "label": "…",
      "server": "https://…",
      "card": { "...": "the account's public user_cards row" },
      "keys": { "...": "exactly the keys object of exportBackup" },
      "added_at": 0,
      "persona": { "index": 3, "version": 2 }
  } },
  "persona_migration": { "<v1 index>": "<v1 user_hash>" },
  "detached": { "<user_hash>": { "detached_at": 0 } }
}
```

The SDK `accountBackup` and `keyring` modules validate raw entries and parse
the slot. The client supplies its own error text, storage reads and writes.

- **`keys`** is what a backup of the account carries: `sign_skey`,
  `crypt_skey`, `contact_skey`, `evm_skey`, `meta_seed`, and `account_seed`
  when the account has one. With all of them the account keeps its guardian
  role, can manage its own community backup, and can be exported again whole.
- **`persona`**: present only on a persona of the keyring's own account.
  **Lineage is verified, not trusted:** the index (of its version) must derive
  the entry's `user_hash` under the owner's keys, or the entry is listed as
  damaged and never opened or walked through. An exported persona carries no
  index: added to another account, it is an unrelated account there.
- **Detach** writes the entry as `null` and a tombstone `{ detached_at }` in
  the record's `detached` map. This differs on purpose from the spec, which
  puts the tombstone under the entry's own key: a null entry is what SDK 1.5.0
  clients read as a detach, and they ignore the map. Adding the account again
  on purpose clears the tombstone. This format was approved (§ Acceptance,
  D3).
- **`server`**: the account's own server. Device link sends it; for a file the
  client asks, defaulting to the app's server.
- Every entry is checked before it is written and when it is read: `user_hash`
  matches `sign_pkey`, the signing key signs for it (`assertBackupConsistent`),
  the KEM key decapsulates a test encapsulation to `crypt_pkey`. A failing
  entry is listed as damaged, with "Add again", and never activated.
- Secret keys are read from the slot only to activate the account and wiped
  when it stops being active.
- **Entries are removed only by the person** ("Detach", after offering an
  export). Nothing else removes an entry, switching the master included.

### Adding an account

Three sources, one ending (`#addToKeyring`): the `{ identity, keys }` payload
passes the entry checks and becomes an entry. Refused, with nothing written:
the master; one of its personas; and an account already anywhere in the set —
the set walk the switcher lists is run, and an account it reaches through a
healthy path (another account's keyring or personas, at any depth) is
`duplicate`. What is reached only through a damaged entry, or through an
account that does not verify or open, does not count. While a branch of the
set cannot be fetched, the add is refused as `unavailable`, to be tried again.
An account already in the master's own keyring may still bring the guardian
seed it was added without; a damaged entry is taken again from a good
payload; an account detached on purpose may be added again.

1. **Backup file:** the existing restore picker and password.
2. **Device link:** the master's app shows a code ("Add account"); the other
   app — another device, or another domain on this device, where the code is
   copied from one tab and pasted in the other — uses its "Connect a device"
   and sends as today, plus its server. The receiving side writes the keyring
   entry instead of calling `importVaultKeys`.
3. **Another account on this device** (in the account selector): opened with
   its own passkey; its payload goes into the keyring.

The added account keeps its own vault, passkey and backups wherever it has
them; nothing is removed.

### Device link across servers

Both apps meet in a relay room on a server, each on its own build's server.
Apps on two domains with different servers never meet. The code names the
server of the app that shows it: `<room>.<fingerprint>@<origin>` (exact format
in the SDK); the other app joins that server; a code without a server means
the app's own, as today. HTTPS only, localhost excepted. The backend socket
already accepts any origin (`lib/chat_web/endpoint.ex`, `check_origin: false`).
Trust does not change: the server only relays; the fingerprint and the
six-digit comparison prove who is at the other end. Deployments with a
Content-Security-Policy need `connect-src` open for `wss:`.

### Accounts from other servers

Servers sync with each other only within one service or organisation; a
partner's instance does not sync with ours, and the client talks to its
build's server only. An account whose `server` is another organisation's
is activated here like any other: an identity is not tied to a server, and
its card is published here on first use (through the server's access rules,
as for anyone new). Its data from its own server is not here.

The client shows where the account is: whenever the active identity's
`server` differs from the app's server, the active-identity display and
the switcher row say "from <its server> · on <this server>". Nothing more
is explained. Reading its own server from this app is subaccounts phase 3,
a separate task.

## Activating an identity

Activating identity S gives the same app as signing in to S alone, minus the
passkey:

1. Tear down the active context as `logout()` does — session ended, outbox
   drain stopped, notes dropped, storage codec and slot resolver reset, read
   sessions, relay credentials, gate and read cache cleared — **except** that
   the master's vault stays open.
2. Open S with its keys (derived for a persona, from the keyring entry for an
   added account), the way `login()` continues after `#openAccountLocally`:
   leader election for S, the card check of sign-in, `#activateSession(S)`.
3. Back to the master: the same, with the keys read from the open vault.

Rules:
- **Nothing ties S to the master on the server.** While S is active nothing is
  signed or proven by the master. Writes to the master's `personas` and
  `keyring` slots happen only while the master is active.
- **Code that reads the vault or the local account list must read the active
  identity instead:** `exportVaultKeys` (it takes `sign_pkey`/`crypt_pkey`
  from `#localUserCards`), `guardianMetaSeed` (from the vault), `ownerKeyOf`
  (`evm_skey` for community backup), `#signingKeyOf`. Passkey recovery stays
  the master's and is hidden while S is active. A community-backup recovery
  in progress (`loadRecoveryProgress`) belongs to a standalone account only.
- S's notes need no extra code: they derive from the active keys.
- S's pending writes stay in its outbox and drain when S is active again.
- Logout ends everything: the master's vault locks, every key is wiped.
- A reload comes back as the master.

## The person's set

The switcher lists the whole set: the master's personas and keyring, and,
for every account in the keyring, its own personas and keyring, recursively,
each identity once. A device therefore sees everything the person has added
on any device, whichever account it opens as master, and no state has to be
kept in step across devices. Reading another account's slots means reading
its User Storage with its keys (from the keyring), as that account.
The SDK `identitySet` module owns the bounded walk, duplicate and cycle rules,
and wiping of keys opened during the walk. The client supplies reads of each
account's slots and activates the chosen identity.

The set follows the keyrings' direction. Two devices whose masters differ see
each other's later additions when each master is in the other's set, as a
change of master leaves them (it writes the old master into the new one's
keyring): a device with master Bob reaches what is added to Alice through
Bob → Alice, and a device with master Alice reaches what is added to Bob.
An ordinary import is one-way: when Alice adds Bob on her device, Bob's own
keyring does not get Alice, and a device whose master is Bob — one that never
switched — does not see Alice's additions. Writing the importing master's keys
into the imported account's keyring is not done. Only a change of master
writes a reverse entry (`#keepInKeyring`, called from `#makeMaster` alone).
Imports stay one-way, and the spec's sentence is narrowed to this
(approved, § Acceptance, D2).

## Switching the master

Per device, no coordination with other devices:
1. The new master is any identity of the set whose keys a keyring keeps: an
   added account, or a persona of either version (its entry, lineage
   verified). A persona only listed, not yet moved into the keyring, is
   refused until its move.
2. If the old master is not in the new master's keyring, it is added (full
   keys), insert-only, and read back from the server.
3. The device's vault is re-locked around the new master's keys under the
   same passkey (PRF-locked vaults only). The old master's keyring copy, any
   pending backup snapshot and card proofs go with it, kept under their owner.
   Each persistence step is recorded, and a change cut short is finished or
   undone at the next start.

Other devices keep their own master. A restore of any account of the set
leads to the whole set through the chain. The passkey copy on the server
still restores the account it was made for.

**An account that already signs in on this device with a vault and passkey of
its own cannot become the master here** (`MasterSwitchRefusedError('local')`,
`EncryptionManagerPQ.js` `#makeMaster`; test `masterSwitch.test.ts` "an
account that signs in on this device with a vault of its own"). The registry
holds one vault per `user_hash`, each with its own lock. The refusal is the
approved behaviour: the person signs in to that account directly
(§ Acceptance, D1, with what each option would do to the two vaults and
passkeys).

A keyring row of the switch's new master that the server refused for good
is not read as a detach of the old master: the switch reads the slot as the
keyring is listed (`#readProvenSlotJson`). A refused keyring entry is also
not a dependency of the switch's write (`coordinator.ts`, chained
dependencies). A detach still queued on this device, or verified on the
server, still refuses the switch.

## Backups

- Any restore of an account brings back its User Storage, with its keyring,
  and through it the set.
- **Vault copy.** The master's vault keeps a copy of its keyring record
  (entries, migration records, tombstones). At every master sign-in it is
  reconciled with the server's keyring, read from the server alone and
  verified: what the server is proven to lack — no entry, no tombstone, no
  recorded index — is written back insert-only, so a lost slot heals from any
  device holding the copy, and a newer entry or detach on the server stays.
  Unreadable or unverified, nothing is written and the copy lists the
  keyring offline. On add or detach the copy is updated in the same step: as
  the server holds it once synced; a write still queued has its patch applied
  to the copy and kept beside it, since such an add or detach is reported
  done and an offline reload lists from the copy. Only the queued patches
  are applied, never this device's whole view of the slot, which may still
  hold an entry another device detached. Each sign-in rebuilds the copy from
  the server's verified record plus the patches still unsent. A write the
  server refuses for good is dropped from the copy and never written back
  from it. Its row stays on this device, marked failed, as the storage layer
  keeps it, and its outbox entry stays quarantined with the server's answer.
  The keyring is never listed or opened from that row: while this device's
  row is refused, the keyring is read as the server's verified revision
  (`#readProvenSlotJson`).
  A queued write is a whole row made from this device's view, and the
  server takes any newer `owner_timestamp`. So a keyring row keeps its patch
  until it is delivered (`planAgainstLatest`). Before each attempt, the
  slot's latest verified revision is read:
  - If it is the row this one was built on, the row goes.
  - If it is older than this row, this row never landed, so its patch is
    planned again on that revision, with its insert-only and tombstone
    guards. A detach another device made in the meantime stays.
  - If no request has carried this row yet, it is also planned again on
    that revision, whatever the revision's timestamp. Each keyring entry
    is stored with an `unsent` mark, which is removed and read back before
    the first request can leave. Entries without the mark, older ones
    included, count as possibly sent.
  - If it is as new or newer, the row goes as it was signed and the server
    refuses it as older. A write whose answer was lost and that may already
    have landed is never planned again over a later revision.
  This narrows the overwrite to the time between that read and the server
  taking the row. A revision another device writes in that window is still
  overwritten. Closing it needs the server to refuse a row whose
  `parent_sign_hash` is not its current revision, which the backend does
  not do.
  A keyring write is reported as waiting (`awaiting-recovery`), not failed,
  when its send ends in a retryable error and the outbox no longer holds, or
  never held, the entry this write made (`userStorage.ts`,
  `upsertStorageEditLive`). That is the case of a row dropped to be planned
  again. A retryable error on an entry the outbox still holds is `queued`, as
  for any write.
- **Backup file snapshot.** On by default ("Include added accounts and personas" when saving
  the file): the master's own keyring entries, without tombstones, with
  `taken_at`. On restore each entry passes the entry checks and is merged as a
  vault copy is; one detached since `taken_at` stays detached. Older clients
  ignore it.
- **Recovery phrase:** § Account seed and recovery phrase.
- Personas restore even without User Storage (§ Personas, recovery).
- The master's Backup Center says: "N identities come back with this account".

## UI

No design yet; the minimum until there is one:
- the active identity is always visible in the account sidebar; after a reload
  the app says plainly that it is back in the master;
- leaving an identity with unsent writes warns and marks it "waiting to send"
  in the switcher (counted when leaving: its outbox is sealed with its keys);
- while a non-master identity is active, Backup Center shows, in place of
  passkey recovery, that it is set up in the master and this identity comes
  back with it;
- the switcher: the set; damaged entries listed with "Add again", not
  activatable; an account from another server shows "from <its server> ·
  on <this server>";
- "New persona" and "Add account" (file, device link, from this device);
- per identity: export (added accounts), detach (added) or hide (persona),
  rename; "Make master on this device" (added accounts and personas kept in
  the keyring);
- "Show recovery phrase" for an identity with a seed; "Restore from phrase"
  on the sign-in screen.

## PRs

| # | Scope | Depends on |
|---|---|---|
| 1 | SDK: persona derivations with golden vectors; device-link code with a server | — |
| 2 | Activation and back; vault reads through the active identity; minimal switcher | notes task |
| 3 | Personas: slot, create, recovery scan | 1, 2 |
| 4 | Keyring slot, entry checks; add from a file or this device | 2 |
| 5 | Add by device link (receiving into the keyring, `server`) | 1, 4 |
| 6 | The person's set across keyrings; export, detach, Backup Center line | 4 |
| 7 | Switching the master | 6 |
| 8 | Account seed and phrase; personas v2; v1 migration into the keyring; verified lineage; personas as masters | SDK seed and v2 |
| 9 | Vault copy and backup snapshot of the keyring; detach tombstones | 4, 6 |

## Acceptance

- [ ] One passkey prompt per session: switching to any identity and back asks for none.
- [ ] Every row and proof made while S is active is signed by S, none by the
      master (fake-server test checks the PoP against each row's author).
- [ ] S's contacts, dialogs, notes and settings are S's own; the master's are
      not visible while S is active, and the reverse.
- [ ] Logout wipes the keys of every identity; a reload returns as the master.
- [ ] A persona's card on a server without an owner waits, as notes cards do.
- [ ] Personas come back after a restore with the `personas` slot removed.
- [ ] An account added from a file, a device link or this device works as it
      did standalone, including its guardian role; its own vault elsewhere
      keeps working.
- [ ] A device link between two apps with different servers transfers an
      account; a code without a server behaves as before.
- [ ] An account added on device 1 appears on device 2 when device 2's
      master reaches, through keyrings, the account it was added to — as a
      change of master leaves it. An import is one-way: adding Bob to Alice
      gives Alice access to Bob and his set, and gives Bob, and devices whose
      master is Bob, no access to Alice (D2, approved). Verified on the fake
      server: `masterSwitch.test.ts`, both directions after a change of
      master, and the one-way import.
- [ ] Adding an account already anywhere in the set is refused from a file,
      device link and this device; a damaged path does not count.
- [ ] An add or detach reported done while still queued survives an offline
      reload, and the server ends up with it.
- [ ] An account from another organisation's server opens here and is shown
      as "from <its server> · on <this server>".
- [ ] Switching the master on one device changes nothing on the others;
      restoring the old master from its backup brings back the whole set.
- [ ] A persona v2 becomes the master; its phrase restores it alone on a
      fresh device.
- [ ] v1 personas move into the keyring with their keys and `user_hash`; a
      moved one removed or detached since is listed nowhere and does not open.
- [ ] Fresh-profile phrase recovery and a change of master with a real
      browser passkey (not run: no localhost backend with passkeys yet).

### Implemented, verified on the fake server

Account seed and recovery phrase; personas v2; the v1 migration into the
keyring; verified lineage; the keyring, its entry checks and the three ways
to add; the set walk and duplicate refusal; activation; the change of master,
a persona's included, with its crash recovery; the vault copy and the backup
file snapshot; detach tombstones in the current format (D3). Also the keyring
delivery fixes:
- an offline edit no longer overwrites a detach the server accepted;
- a never-sent edit is planned again even over an equal or newer revision;
- a write whose answer was lost is not replayed over a later revision;
- a refused add is not listed or opened;
- a refused detach does not block a change of master.

None of this is verified against the real backend or a real browser passkey.

### Decisions (approved 2026-12-16)

D1–D3 were approved as recommended below. Each one's wording changes, or
narrows, a PR #1030 requirement. The approved wording still has to be applied
to the three spec files in `chat` PR #1030 (`pq_subaccounts`,
`pq_subaccount_keys`, `pq_account_seed`) by whoever owns that PR. The `chat`
repository is not changed from here.

**D1. A target that has its own vault and passkey on this device.**
- **The requirement:** `pq_subaccount_keys` § Switching the master: "Any
  identity of the set can become the master on a device, a persona
  included." `pq_subaccounts` § Principles: "One passkey per device", and
  § Switching the master, step 3: "re-locked around the new master's keys
  under the same passkey".
- **Today:** Alice is the master here (vault VA, passkey PA). Bob is in her
  set and also has his own vault VB, opened by passkey PB, in this device's
  registry. `makeMaster(Bob)` is refused with `MasterSwitchRefusedError('local')`,
  and nothing changes.

The options:
- **A. Replace Bob's vault.**
  - The switch runs as today: a new vault for Bob under PA, Alice written
    into Bob's keyring, and VA cleared.
  - VB is then cleared too. What it held moves into the new vault:
    - Bob's keys: the same as the keyring entry's, checked to match;
    - his `keyring_copy`: kept as the new vault's copy, merged with
      Alice's retained copy of Bob;
    - his retained copies, pending `keyring_snapshot` and `keyring_cards`.
  - A `recovery_progress` in VB refuses the switch, as it does for VA.
  - **Registry:** one entry for Bob, locked with PA; Alice's and VB's
    entries are removed.
  - **Passkeys:** PB stays in the authenticator but opens nothing here.
    Bob's passkey copy on the server, made for PB, still restores Bob
    wherever PB is.
  - **Unaffected:** Bob's recovery envelope, his backups, and his local data
    (encrypted under his `crypt_skey`, not under the vault).
  - **Code:** `#makeMaster` (drop the `'local'` refusal for this case, and
    clear VB after the commit), `#carryKeyringCopies` (merge VB's copies),
    and the start-up recovery of a change cut short (`#clearMasterSwitches`
    and the marker), which must also cover VB's removal.
- **B. Keep Bob's vault and PB; drop Alice's.**
  - No new vault: VB is opened, with a PB prompt.
  - Alice's keyring copy, retained copies, pending snapshot and card proofs
    are carried into VB, and VA is cleared.
  - **Registry:** Bob's existing entry; Alice's entry is removed.
  - **Passkeys:** PA opens nothing here. The device's passkey becomes PB,
    which contradicts step 3 ("under the same passkey").
  - **Code:** a second commit path in `#makeMaster` (open VB, carry into it,
    clear VA) with its own crash recovery.
- **C. Two vaults for one `user_hash`.**
  - Rejected: the registry, `#loadLocalUserCards`, sign-in and the
    switch's marker recovery all find a vault by `user_hash`.

**Approved:** keep the refusal, and narrow the requirement. If a switch here
is wanted later, take A.
- **Wording to apply** to both specs' § Switching the master: "Any identity
  of the set can become the master on a device, a persona included, unless
  it already signs in on that device with a vault and passkey of its own;
  then the person signs in to it directly."
- **Code under this option:** none.

**D2. One-way import.**
- **The requirement:** `pq_subaccounts` § The person's set: "A device
  therefore sees everything the person added on any device, whichever
  account it opens as master".
- **The two situations:**
  - **A change of master writes a path back.** `#makeMaster` writes the old
    master into the new master's keyring (`#keepInKeyring`, insert-only,
    read back from the server). Devices whose masters are Alice and Bob
    each reach what is added to the other. Tests in `masterSwitch.test.ts`:
    "opens Bob with the same passkey from now on, after one prompt, and
    keeps Alice in the set through Bob"; "each sees what the other adds
    later, through the other master: Alice's phone through Bob, Bob's
    device through Alice".
  - **An import is directional.** Alice adding Bob by file, device link or
    from this device (`#addToKeyring`) writes Bob into Alice's keyring
    only. Alice reaches Bob and his set. Bob gets no access to Alice, and a
    device whose master is Bob, and that never switched, sees nothing of
    Alice or her additions. Test in `masterSwitch.test.ts`: "Alice adds Bob
    from his file: Bob's keyring does not get Alice, and Bob's own device
    sees nothing of her set".
- **Approved:** keep imports one-way. Writing Alice's keys into Bob's
  keyring would hand Alice's keys to whoever holds Bob's, which is a wider
  grant than adding Bob.
- **Acceptance wording:** "An account added on device 1 appears on
  device 2 when device 2's master reaches, through keyrings, the account it
  was added to — as a change of master leaves it. An import is one-way:
  adding Bob to Alice gives Alice access to Bob and his set, and gives Bob,
  and devices whose master is Bob, no access to Alice."
- **Spec wording to apply** (`pq_subaccounts` § The person's set): "A device
  therefore sees everything the person added to any account its master
  reaches through keyrings, whichever account it opens as master."
- **Code under this option:** none in production. The fake-server test of
  the directional case is the one named above.

**D3. Detach tombstone format.**
- **The requirement:** `pq_subaccount_keys` § Entry: "Detach leaves a
  tombstone `{ "detached_at": 0 }` under the same key".
- **The two shapes:**

  | | PR #1030 | Implemented |
  |---|---|---|
  | Record | `"entries": { "<h>": { "detached_at": 0 } }` | `"entries": { "<h>": null }, "detached": { "<h>": { "detached_at": 0 } }` |
  | SDK 1.5.0 `readKeyring` (reads `entries` only) | not `null`, so it is read as an entry, its card does not match `<h>`, and it is listed as damaged ("stored under another account") with "Add again" | `null` is a detach: skipped, and `detached` is ignored |
  | The local 1.6.0 build | must tell a tombstone from an entry | reads both the null entry and `detached` |

- **Approved:** keep the implemented shape, for SDK 1.5.0 compatibility,
  and amend the spec.
- **Spec wording to apply** (`pq_subaccount_keys` § Entry): "Detach writes the entry as `null` and a
  tombstone `{ "detached_at": 0 }` under the same key in the record's
  `detached` map, so a device's vault copy does not add the entry back.
  Adding the account again on purpose clears the tombstone."
- **Code under this option:** none.
- **What the PR shape would have needed** (not chosen):
  - a new tombstone reader in the SDK `keyring` module;
  - a migration of stored records;
  - the vault copy, snapshot and insert-only guards rewritten to the new
    key;
  - a protocol version decision, because 1.5.0 clients would list every
    detached account as damaged.

### SDK release

**D4.** Account seeds and personas v2 shipped in `@buckitup/pq-client` 1.6.0.
The frontend pins that version in its manifest and lockfile.

### Follow-ups

- **Backend:** an atomic `parent_sign_hash` check on `user_storage` updates,
  so that a write built on a revision other than the current one is refused.
  This closes the window between the client's last verified read and the
  server taking a keyring row. It is a separate backend change; this client
  does not claim it.
- **v1 derivation removal:** a later release, once the v1 migration has run
  everywhere (`pq_account_seed` § Personas v1, option B).
- **Crash window of the `unsent` mark:** a crash after the mark is cleared,
  and before the request leaves, makes a never-sent keyring row count as
  possibly sent. It then goes as signed; the server refuses it if a newer
  revision is there, and it is quarantined rather than planned again.
- **Mid-session offline keyring list:** while this device's keyring row is
  refused and the server cannot be read, the list reads as unavailable
  instead of using the vault copy.
- **Refused rows in local storage:** a refused keyring row stays in local
  storage marked failed, with its quarantined outbox entry, until a later
  write to the slot replaces it. No UI shows it yet.
- **Real-environment acceptance:** a real backend and a real browser
  passkey (the unchecked items above).
