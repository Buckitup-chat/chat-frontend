import { defineStore } from 'pinia';
import { ref, shallowRef, shallowReactive, computed, watch, onScopeDispose } from 'vue';
import { EncryptionManagerPQ } from '@/libs/EncryptionManagerPQ';
import { getUserCardsCollection } from '@/lib/data/collections';
import { preloadWithRetry } from '@/lib/data/attach';
import { onUserCardsStreamError, whenUserCardsLive, userCardsWithCache, cardVerdict, checkCard } from '@/lib/data/userCardsLink';
import { mergeContactEdit } from '@/lib/data/storageIntent';
import { initialAccessDecision, verifyContactConfirmation } from '@buckitup/pq-client/contactAccess';
import { PrfUnsupportedError, forgetUnusablePasskey } from '@buckitup/pq-client/vaultLock';
import { assertBackupConsistent } from '@/lib/backupContents';
import { SessionFencedError } from '@/lib/data/sessionGuard';
import { yieldToPage } from '@/lib/yieldToPage';
import { isKeyringSnapshot } from '@/lib/keyring/snapshotResult';

// Plaintext secrets earlier builds left in localStorage (reapPlaintextKeys).
const TESTBED_KEYS = ['testbed.guardians', 'testbed.backups'];
const UPLOAD_KEY_PREFIX = 'bkp:pending-upload:';

export const userPQStore = defineStore('userPQ', () => {
  const em = ref(null);
  const isInitialized = ref(false);
  // separate from isInitialized: local vault readiness vs network attachment
  const networkAttached = ref(false);
  const showingCachedCards = ref(false);
  const userCardsFallback = computed(() => showingCachedCards.value && !networkAttached.value);
  let networkUsersStarted = false;
  const localDataReady = ref(false);
  const isOnline = ref(typeof navigator !== 'undefined' ? navigator.onLine : true);
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => { isOnline.value = true; });
    window.addEventListener('offline', () => { isOnline.value = false; });
  }

  const pqUserCards = ref([]);

  const currentUser = ref(null);
  const myLocalUsers = ref([]);
  // The directory: every card the server lists, minus deleted ones and ones
  // a check rejected. Rows are NOT verified as a whole (hundreds of ML-DSA
  // checks froze the page): show a row's name only once cardShown(row), and
  // read a card by getUserByHash, which verifies it.
  const allNetworkUsers = shallowRef([]);
  let listed = new Map(); // user_hash -> row of allNetworkUsers
  // CollectionSubscription (has .unsubscribe()), not a plain function
  let cardsSub = null;

  const contactsMap = ref({});
  const contacts = computed(() => {
    return Object.values(contactsMap.value).map(contact => {
      return {
        ...networkUser(contact.user_hash, { now: false }),
        ...contact,
        address: contact.user_hash,
        publicKey: contact.user_hash,
      };
    });
  });

  // Plain refs fed by the manager's authChange event — NOT computeds over
  // the instance. EncryptionManagerPQ extends EventTarget (a raw target for
  // Vue's reactivity) and keeps #currentUserHash in a private field, so a
  // computed reading it never invalidates: it would freeze on whatever value
  // the first read saw and every watcher downstream would stay silent
  // across login/logout/account switch.
  const isAuthenticated = ref(false);
  const currentUserHash = ref(null);
  // The account the passkey opened, and the identities of the person's set
  // left this session with their unsent writes (task-subaccounts-client.md).
  const masterUserHash = ref(null);
  const leftIdentities = ref([]);
  const returnedAfterReload = ref(false);
  const identityBeforeReload = ref(null);
  const activeIsMaster = computed(() => !!currentUserHash.value && currentUserHash.value === masterUserHash.value);
  const syncAuthState = () => {
    isAuthenticated.value = em.value?.isAuth ?? false;
    currentUserHash.value = em.value?.currentUserHash ?? null;
    masterUserHash.value = em.value?.masterUserHash ?? null;
    leftIdentities.value = em.value?.leftIdentities?.() ?? [];
    returnedAfterReload.value = em.value?.returnedAfterReload ?? false;
    identityBeforeReload.value = em.value?.identityBeforeReload ?? null;
  };
  // The manager is a process-wide singleton but this store's closure is
  // per-instance: without teardown every HMR reload of this file leaves an
  // orphaned listener writing into dead refs.
  let boundManager = null;
  const bindAuthListener = (manager) => {
    if (boundManager === manager) return;
    boundManager?.removeEventListener('authChange', syncAuthState);
    boundManager = manager;
    manager?.addEventListener('authChange', syncAuthState);
  };
  onScopeDispose(() => {
    boundManager?.removeEventListener('authChange', syncAuthState);
    boundManager = null;
  });

  const currentUserFull = computed(() => {
    if (!currentUser.value) return null;
    return currentUser.value;
  });

  const initialize = async () => {
    if (isInitialized.value) return;
    reapPlaintextKeys();

    // Phase 1: local vault registry (fast, offline)
    em.value = EncryptionManagerPQ.getInstance();
    await em.value.initialize();
    // Every auth transition dispatches authChange: login, logout,
    // createUserVault (logs in), deleteUserVault (logs out if current).
    bindAuthListener(em.value);
    syncAuthState();
    myLocalUsers.value = await em.value.getLocalUserCards();
    localDataReady.value = true;

    // Phase 2: Electric-synced user cards (fire-and-forget)
    initNetworkUsers();
  };

  const publishCards = (rows) => {
    allNetworkUsers.value = rows
      .filter((r) => r && typeof r.user_hash === 'string' && !r.deleted_flag && cardVerdict(r) !== false)
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    listed = new Map(allNetworkUsers.value.map((r) => [r.user_hash, r]));
  };

  // Verdicts reach the views per card: user_hash -> how many checks passed.
  const passedChecks = shallowReactive(new Map());
  /** The row's name can be shown: this content passed its check. */
  const cardShown = (row) => !!row && !!passedChecks.get(row.user_hash) && cardVerdict(row) === true;

  // Rows on screen and contacts ask for their check; it runs in slices
  // between which the page handles input, so a long list never blocks it.
  const pendingChecks = new Set();
  let checksRunning = false;
  const CHECK_SLICE_MS = 12;
  const runCardChecks = () => {
    const until = performance.now() + CHECK_SLICE_MS;
    const rejected = new Set();
    try {
      for (const userHash of pendingChecks) {
        pendingChecks.delete(userHash);
        const row = listed.get(userHash);
        if (!row) continue;
        if (checkCard(row)) passedChecks.set(userHash, (passedChecks.get(userHash) ?? 0) + 1);
        else rejected.add(userHash);
        if (performance.now() >= until) break;
      }
      if (rejected.size) {
        allNetworkUsers.value = allNetworkUsers.value.filter((r) => !rejected.has(r.user_hash));
        for (const userHash of rejected) listed.delete(userHash);
      }
    } finally {
      if (pendingChecks.size) void yieldToPage().then(runCardChecks);
      else checksRunning = false;
    }
  };
  const checkCardsSoon = (userHash) => {
    pendingChecks.add(userHash);
    if (checksRunning) return;
    checksRunning = true;
    void yieldToPage().then(runCardChecks);
  };

  // The directory's card if it passed its check; undefined if it is absent
  // or fails (and then it leaves the list). `now`: check it at once (one
  // lookup); otherwise a card not checked yet is queued, and callers
  // recompute when its verdict lands (many contacts, one render).
  const networkUser = (userHash, { now = true } = {}) => {
    void allNetworkUsers.value; // recompute callers when the directory changes
    const row = listed.get(userHash);
    if (!row) return undefined;
    if (now ? checkCard(row) : cardShown(row)) return row;
    checkCardsSoon(userHash);
    return undefined;
  };

  // Local startup is one-shot; attaching to the network shape is not.
  // `isInitialized` only means "local vault is ready" — it must not gate the
  // network phase, which retries with the same policy every other collection
  // uses (src/lib/data/attach.ts). Previously a single failed preload left
  // the app permanently without user_cards until a reload.
  const initNetworkUsers = async () => {
    isInitialized.value = true;
    console.log(`[userStore] Initialized | Local users: ${myLocalUsers.value.length}`);

    if (networkAttached.value || networkUsersStarted) return;
    networkUsersStarted = true;
    const coll = getUserCardsCollection();
    const live = whenUserCardsLive(coll);

    let fallbackShown = false;
    const showCacheFallback = ({ evenIfEmpty }) => {
      if (fallbackShown || networkAttached.value) return;
      void userCardsWithCache(coll.toArray).then((rows) => {
        if (fallbackShown || networkAttached.value) return;
        if (!rows.length && !evenIfEmpty) return;
        fallbackShown = true;
        publishCards(rows);
        showingCachedCards.value = true;
      });
    };
    const onStreamFailure = () => showCacheFallback({ evenIfEmpty: true });
    const stopErrorWatch = onUserCardsStreamError(onStreamFailure);
    showCacheFallback({ evenIfEmpty: false });

    void preloadWithRetry(coll, () => networkAttached.value, 'user_cards', onStreamFailure);

    await live;
    stopErrorWatch();
    publishCards(coll.toArray);
    if (!cardsSub) {
      cardsSub = coll.subscribeChanges(() => {
        publishCards(coll.toArray);
      });
    }
    networkAttached.value = true;
    showingCachedCards.value = false;
  };

  let legacyLockConsent = null;
  const setLegacyLockConsent = (ask) => { legacyLockConsent = ask; };

  const withVaultLock = async (lock, run) => {
    try {
      return await run(lock);
    } catch (e) {
      if (lock !== 'prf' || !(e instanceof PrfUnsupportedError)) throw e;
      forgetUnusablePasskey(e.credentialId);
      if (!(await legacyLockConsent?.(e))) throw e;
      return run('legacy');
    }
  };

  // A photo chosen at creation is the gallery's first (avatars.store
  // addPhoto), added by the caller once the account exists.
  const registerNewUser = async ({ name = "Anonymous", notes, lock = 'prf' }) => {
    await initialize();

    const newIdentity = await withVaultLock(lock, (mode) => em.value.createUserVault({ name, notes, lock: mode }));

    currentUser.value = newIdentity;

    await refreshAllData();

    // await appInitializer.initializeAfterLogin();

    return newIdentity;
  };

  const login = async (userHash) => {
    await initialize();

    const identity = await em.value.login(userHash);
    afterSignIn(identity);
    return identity;
  };

  // Everything a signed-in session needs beyond the manager's own login:
  // the store's currentUser (which the router guard reads), the profile
  // merge and the contacts map. Shared by login and importBackup, so an
  // imported account is not a second-class session until the next sign-in.
  const afterSignIn = (identity) => {
    currentUser.value = identity;
    returnedAfterReload.value = em.value?.returnedAfterReload ?? false;
    identityBeforeReload.value = em.value?.identityBeforeReload ?? null;
    // A switch while these load makes them another identity's.
    const owner = identity.user_hash;
    const session = contactsSession;
    const stillCurrent = () => currentUserHash.value === owner && currentUser.value?.user_hash === owner && contactsSession === session;

    // Load profile + contacts in background (PGlite may not be ready yet)
    em.value.loadUserProfile().then(profile => {
      if (profile && stillCurrent()) {
        currentUser.value = {
          ...currentUser.value,
          name: profile.name || identity.name,
          userStorage: {
            ...identity.userStorage,
            notes: profile.notes,
          }
        };
      }
    }).catch(() => {});

    em.value.loadContacts().then(loadedContacts => {
      if (!stillCurrent()) return;
      const map = {};
      if (Array.isArray(loadedContacts)) {
        loadedContacts.forEach(c => {
          if (c.user_hash) map[c.user_hash] = c;
        });
      }
      contactsMap.value = map;
    }).catch(() => {});

    refreshAllData();
  };

  // Tearing down the session object, which is also the first half of signing
  // in: switching accounts and importing a backup both go through here.
  const logout = async () => {
    if (em.value) {
      await em.value.logout();
    }

    forgetSessionState();

    console.log('[userStore] User logged out');
  };

  // Throws SessionFencedError once the session this was called in has ended:
  // a switch, a logout or a sign-in since starts a new contacts session.
  const sessionBinding = () => {
    const account = currentUserHash.value;
    const session = contactsSession;
    return () => {
      if (currentUserHash.value !== account || contactsSession !== session) {
        throw new SessionFencedError('the identity changed while this ran; it no longer applies here');
      }
    };
  };

  const forgetSessionState = () => {
    currentUser.value = null;
    // The next account loads its own; until then this one's must not show,
    // and no edit still out may put any of it back.
    contactsMap.value = {};
    contactsSession = newContactsSession();
  };

  // Acting as another identity of the person's set (task-subaccounts-client.md
  // § Activating an identity) is the store's side of a sign-in to it, minus
  // the passkey. A failed switch leaves the session where the manager left
  // it: back in the master, or signed out.
  const switchIdentity = async (run) => {
    if (!em.value) throw new Error('Not signed in.');
    forgetSessionState();
    try {
      afterSignIn(await run());
    } catch (e) {
      const active = em.value.activeIdentity;
      if (active && em.value.isAuth) afterSignIn(active);
      throw e;
    } finally {
      syncAuthState();
    }
    return currentUser.value;
  };

  /** `backup` is `{ identity, keys }` as exportBackup makes it. */
  const activateIdentity = (backup) => switchIdentity(() => em.value.activateIdentity(backup));

  const returnToMaster = () => switchIdentity(() => em.value.returnToMaster());

  /** The master's persona `index`, opened with keys derived from the master's vault. */
  const activatePersona = (index, name, version = 1) => switchIdentity(() => em.value.activatePersona(index, name, version));

  /** An account added to the master's keyring, opened with the keys the keyring holds for it. */
  const activateKeyringAccount = (userHash) => switchIdentity(() => em.value.activateKeyringAccount(userHash));

  /** Any identity of the master's set, at any depth, opened with keys found along the way. */
  const activateSetIdentity = (userHash) => switchIdentity(() => em.value.activateSetIdentity(userHash));

  /**
   * Added account `userHash` of the set becomes the master on this device
   * (task-subaccounts-client.md § Switching the master). Resolves to the
   * manager's outcome: 'signed-in' as the new master, or 'sign-in-needed'
   * when the change is made and the passkey has to open it once more.
   */
  /** @returns {Promise<{ status: 'signed-in' | 'sign-in-needed', error?: unknown }>} */
  const makeMaster = async (userHash) => {
    let outcome = null;
    try {
      await switchIdentity(async () => {
        outcome = await em.value.makeMaster(userHash);
        if (outcome.status !== 'signed-in') throw outcome.error;
        return em.value.activeIdentity;
      });
    } catch (e) {
      // Made, but not signed in: the passkey opens the new master at the next sign-in.
      if (outcome?.status === 'sign-in-needed') return outcome;
      throw e;
    }
    return outcome;
  };



  /** The active identity's writes not sent yet: what leaving it now leaves behind. */
  const unsentWriteCount = async () => (em.value ? em.value.unsentWriteCount() : 0);

  const dismissReturnedAfterReload = () => {
    em.value?.dismissReturnedAfterReload();
    returnedAfterReload.value = false;
    identityBeforeReload.value = null;
  };

  // Device-lifetime material is wiped here and never in logout(): logout() is
  // also the first half of signing in, so a wipe there would destroy material
  // the next session still needs. Callers that mean "the session is over" call
  // this instead of remembering what has to go.
  const endSession = async () => {
    await logout();
  };

  /**
   * A one-time reaper of secrets earlier builds left in localStorage as
   * plaintext, not testbed code:
   * - the teststand's guardian EOA and spending private keys, alongside a
   *   payload carrying the owner key and the master secret: builds up to this
   *   one registered the teststand route unconditionally;
   * - each upload's file key (`bkp:pending-upload:<fileId>`), written and
   *   never read.
   *
   * It runs on boot rather than on sign-out because most profiles never sign
   * out — they close the tab — and the keys have to go from those too. Each key
   * is removed on its own: if one throw took the others with it, the part left
   * behind could be the part holding the payload. It stays: a profile that has
   * not opened the app since still holds the keys, and the check is one pass
   * over localStorage's keys.
   */
  function reapPlaintextKeys() {
    let keys;
    try {
      keys = Object.keys(localStorage);
    } catch {
      return; /* no storage in this environment */
    }
    for (const key of keys) {
      if (!TESTBED_KEYS.includes(key) && !key.startsWith(UPLOAD_KEY_PREFIX)) continue;
      try {
        localStorage.removeItem(key);
      } catch { /* blocked: the next boot tries again */ }
    }
  }

  const deleteAccount = async (userHash) => {
    if (em.value) {
      await em.value.deleteUserVault(userHash);
    }
    
    if (currentUser.value && currentUser.value.user_hash === userHash) {
      currentUser.value = null;
    }

    await refreshMyLocalUsers();
    console.log(`[userStore] Account ${userHash} deleted`);
  };

  // The strict removal a recovery's temporary account needs (recoveryFinale):
  // throws unless the vault is verifiably cleared, and finds the vault by id
  // once its card is gone.
  const destroyAccount = async ({ userHash, vaultId = null }) => {
    if (!em.value) throw new Error('Not initialized');
    await em.value.destroyUserVault({ userHash, vaultId });
    if (currentUser.value?.user_hash === userHash) currentUser.value = null;
    await refreshMyLocalUsers();
  };

  const refreshAllData = async () => {
    await refreshMyLocalUsers();
  };

  const refreshMyLocalUsers = async () => {
    if (!em.value) return;
    myLocalUsers.value = await em.value.getLocalUserCards();
  };

  const refreshNetworkUsers = async () => {
    if (!networkAttached.value) return;
    publishCards(getUserCardsCollection().toArray);
  };

  // One logical operation: persist the local vault registry AND publish the
  // public card, awaited. The previous version mutated only the in-memory
  // user and fired the push blindly, so refreshMyLocalUsers() reloaded the
  // registry from IndexedDB and reverted the name.
  const updateCurrentUserName = async (newName) => {
    if (!currentUser.value || !currentUserHash.value || !em.value) return false;
    const stillCurrent = sessionBinding();

    await em.value.updateOwnUserCardName(newName);
    stillCurrent();
    currentUser.value.name = newName;

    await refreshMyLocalUsers();
    return true;
  };

  // Resolves `{ pending, awaitingApproval }` once the profile is saved on this
  // device; pending while the server does not have all of it yet (offline,
  // the outbox sends it when the connection is back), awaitingApproval while
  // it waits for the device owner's approval. Throws when it can never get there.
  const updateCurrentUserProfile = async ({ name, notes }) => {
    if (!em.value || !currentUserHash.value) return null;
    // Bound to the identity and session it began in (EncryptionManagerPQ
    // fences the save the same way): nothing below reaches one switched to.
    const stillCurrent = sessionBinding();

    const saved = await em.value.updateUserStorage({ name, notes });
    stillCurrent();

    if (currentUser.value) {
      if (name !== undefined) currentUser.value.name = name;
      if (!currentUser.value.userStorage) {
        currentUser.value.userStorage = {};
      }
      if (notes !== undefined) currentUser.value.userStorage.notes = notes;
    }

    // updateUserStorage publishes the card when it changed. A second
    // publication right after it would carry the same timestamp while the
    // first is still queued, and the server refuses it as not newer.
    const card = saved.cardPublished ? null : await em.value.pushCurrentUserCard();

    await refreshMyLocalUsers();
    return { pending: saved.pending || card === 'queued', awaitingApproval: saved.awaitingApproval === true };
  };

  // The current gallery photo as this device draws the account: menu,
  // account list, profile. A data URL kept locally (EncryptionManagerPQ
  // setLocalAvatar); null when the gallery is empty.
  const setOwnAvatarImage = async ({ avatarId, dataUrl }) => {
    if (!em.value || !currentUserHash.value) return;
    const account = currentUserHash.value;
    await em.value.setLocalAvatar({ avatarId, dataUrl });
    if (currentUser.value && currentUserHash.value === account) {
      currentUser.value = { ...currentUser.value, avatar: dataUrl, avatarId };
    }
    await refreshMyLocalUsers();
  };

  /**
   * Caches a contact's current avatar next to the contact (pq_avatars § What
   * a reader keeps): `{ id, photo }` — the photo's id and its wire element,
   * whose ThumbHash the lists blur in at once and whose bytes make the small
   * picture this device keeps (avatars.store contactAvatarSrc) — or null when
   * their gallery is empty. The dialog stays the source of truth; this only
   * spares the contact list from reading every dialog. Someone who is not a
   * contact is not made one by it.
   */
  const cacheContactAvatar = async (userHash, avatar) => {
    if (!em.value || !currentUserHash.value || !contactsMap.value[userHash]) return false;
    await writeContacts({ [userHash]: { user_hash: userHash, avatar } });
    return true;
  };

  // What a contact keeps in the contacts slot, out of whatever the caller
  // holds: saveContact is handed whole view objects that mix in network card
  // fields. `confirmed` (with `confirmedAt`) marks a contact whose key was
  // checked in person, through the QR handshake: the only kind a recovery
  // share may be issued to. It is set by confirmContact alone; a save leaves
  // whatever the stored contact says, unless it changes the contact's key —
  // the confirmation was of the old one (mergeContactEdit) — and a delete
  // takes it back.
  const STORED_FIELDS = ['name', 'notes', 'hidden', 'contact_pkey'];
  const storedFields = (data) =>
    Object.fromEntries(STORED_FIELDS.filter((key) => data[key] !== undefined).map((key) => [key, data[key]]));

  // Every write is a patch of the list the server holds, not this tab's copy:
  // it is merged onto the stored list when it is signed, so another tab's
  // confirmation survives, and a tab whose load had not finished cannot write
  // a list of one over every other contact. The edit shows at once, and the
  // server's answer replaces it — unless a later edit has shown since (its
  // own answer will), or the account changed while the write was out, in
  // which case it belongs to nobody here.
  // A write the server does not take is taken back. Each edit still out keeps
  // what the contacts it touches showed before it, and each contact remembers
  // the newest edit of it the server has taken. A failed edit leaves a contact
  // alone when the server has taken a newer edit of it, hands what to go back
  // to on to the next newer edit of it still out, and otherwise restores it.
  // All of this belongs to one session: logout starts a new one, and an edit
  // from an earlier session changes nothing when it settles.
  let contactsEdits = 0;
  const newContactsSession = () => ({ editsOut: [], acceptedOf: {} });
  let contactsSession = newContactsSession();

  const takeBack = (session, failed) => {
    const shown = { ...contactsMap.value };
    for (const [hash, previous] of Object.entries(failed.before)) {
      if ((session.acceptedOf[hash] ?? 0) > failed.generation) continue;
      const newer = session.editsOut.find((e) => e.generation > failed.generation && hash in e.before);
      if (newer) newer.before[hash] = previous;
      else if (previous === undefined) delete shown[hash];
      else shown[hash] = previous;
    }
    contactsMap.value = shown;
  };

  const writeContacts = async (edits, { onDevice = false } = {}) => {
    const account = currentUserHash.value;
    const session = contactsSession;
    const generation = ++contactsEdits;
    const shown = { ...contactsMap.value };
    const edit = { generation, before: {} };
    for (const [hash, change] of Object.entries(edits)) {
      edit.before[hash] = shown[hash];
      if (change === null) delete shown[hash];
      else shown[hash] = mergeContactEdit(shown[hash], change);
    }
    contactsMap.value = shown;
    session.editsOut.push(edit);
    const stillCurrent = () => currentUserHash.value === account && contactsSession === session;
    let next;
    let prior;
    let status = 'synced';
    try {
      if (onDevice) ({ contacts: next, status, prior } = await em.value.saveContacts(edits));
      else next = await em.value.patchContacts(edits);
    } catch (e) {
      session.editsOut.splice(session.editsOut.indexOf(edit), 1);
      if (stillCurrent()) takeBack(session, edit);
      throw e;
    }
    session.editsOut.splice(session.editsOut.indexOf(edit), 1);
    for (const hash of Object.keys(edits)) {
      session.acceptedOf[hash] = Math.max(session.acceptedOf[hash] ?? 0, generation);
    }
    if (stillCurrent() && generation === contactsEdits) {
      contactsMap.value = Object.fromEntries(next.map((c) => [c.user_hash, c]));
    }
    return { status, prior };
  };

  const saveContact = async (userHash, contactData) => {
    if (!em.value || !currentUserHash.value) return false;
    const { status } = await writeContacts({ [userHash]: { ...storedFields(contactData), user_hash: userHash } }, { onDevice: true });
    return { status };
  };

  /**
   * Marks a contact as met in person — adding it if it is not a contact yet —
   * after the optical handshake (docs/task-handshake-pq2.md §6). It trusts no
   * caller, and checks that `card`:
   * - is `userHash`'s card: user_hash is SHA3-512 of its sign_pkey;
   * - is signed by that key, and certifies its contact_pkey with it;
   * - is not a deleted account's;
   * - certifies `contactPkey`, the key the handshake proved in person.
   * Anything else is refused, and nothing is written. The stored key is
   * `contactPkey`; `confirmedAt` is set here.
   *
   * Done once the contact is durable on this device; resolves to
   * `{ status }`, where anything but 'synced' means the server does not have
   * it yet ('awaiting-approval': this account's writes wait for the device
   * owner). The device-access vouch does not wait for that: it is a row of
   * its own, which the device takes whatever it holds of this account's
   * contacts.
   */
  const confirmContact = async (userHash, card, contactPkey, fields = {}) => {
    if (!em.value || !currentUserHash.value) return false;
    const vouch = typeof contactPkey === 'string' ? verifyContactConfirmation(card, userHash, contactPkey) : { ok: false, why: 'another-key' };
    if (!vouch.ok) {
      throw new Error(vouch.why === 'deleted'
        ? 'This contact cannot be confirmed: their account is deleted'
        : 'This contact cannot be confirmed: their card does not certify the key they showed in person');
    }
    const account = currentUserHash.value;
    const { contact_pkey: _ignored, ...kept } = storedFields(fields);
    const { status, prior } = await writeContacts({
      [userHash]: {
        ...kept,
        user_hash: userHash,
        contact_pkey: contactPkey,
        confirmed: true,
        confirmedAt: Math.floor(Date.now() / 1000),
      },
    }, { onDevice: true });
    const decision = initialAccessDecision({ confirmation: vouch, prior, subjectHash: userHash, contactPkey });
    if (decision.grant) await setDeviceAccess(account, userHash, true);
    else if (decision.reason === 'unknown-prior') console.warn('[contacts] the contact\'s stored state before this confirmation is unknown; no device access is granted');
    return { status };
  };

  const setContactStorageAccess = async (issuerHash, userHash, granted, deviceId) => {
    if (!em.value || !issuerHash || !deviceId || currentUserHash.value !== issuerHash) return 'skipped';
    return em.value.setContactAccess(issuerHash, userHash, granted, deviceId);
  };

  /** Session of the account `userHash` for its custodian node's screen, or null once it is not the open one. */
  const custodianSession = (userHash) => em.value?.custodianSession(userHash) ?? null;

  const setDeviceAccess = async (account, userHash, granted) => {
    try {
      await em.value.setContactAccess(account, userHash, granted);
    } catch (e) {
      console.warn(`[contacts] device access for a contact was not ${granted ? 'granted' : 'revoked'}:`, e);
    }
  };

  const deleteContact = async (userHash) => {
    if (!em.value || !currentUserHash.value) return false;
    const account = currentUserHash.value;
    const { status } = await writeContacts({ [userHash]: null }, { onDevice: true });
    await setDeviceAccess(account, userHash, false);
    return { status };
  };

  const getUserByHash = (userHash) => {
    return networkUser(userHash) ||
      myLocalUsers.value.find(u => u.user_hash === userHash);
  };

  const getMyUserByHash = (userHash) => {
    return myLocalUsers.value.find(u => u.user_hash === userHash);
  };

  const exportBackup = async () => {
    if (!em.value) throw new Error('Not signed in.');
    return em.value.exportBackup(currentUser.value);
  };

  /** The master's keyring for its backup file, or null when the active identity is not the master. */
  const keyringSnapshot = async () => {
    if (!em.value) throw new Error('Not signed in.');
    return em.value.keyringSnapshot();
  };

  /** What merging a restored file's keyring snapshot settled on (EncryptionManagerPQ.keyringSnapshotSettled). */
  const keyringSnapshotSettled = () => em.value?.keyringSnapshotSettled() ?? Promise.resolve({ state: 'none' });

  /** Whether the identity open now has a recovery phrase. */
  const hasRecoveryPhrase = () => !!em.value?.hasRecoveryPhrase;

  /** `{ userHash, words }` of the identity open now, after a fresh passkey check. */
  const revealRecoveryPhrase = async () => {
    if (!em.value) throw new Error('Not signed in.');
    return em.value.revealRecoveryPhrase();
  };

  const changePasskey = async () => {
    if (!em.value || !currentUser.value || !currentUserHash.value) throw new Error('Sign in before changing the passkey.');
    const account = currentUserHash.value;
    let result;
    try {
      result = await em.value.rotateVaultPasskey();
    } catch (e) {
      if (e instanceof PrfUnsupportedError) forgetUnusablePasskey(e.credentialId);
      throw e;
    }
    if (currentUserHash.value === account) {
      currentUser.value = { ...currentUser.value, vaultId: result.card.vaultId, vaultLock: 'prf' };
      await refreshMyLocalUsers();
    }
    return result;
  };

  const hasLocalVault = async (userHash) => {
    if (!isInitialized.value) await initialize();
    return em.value.hasLocalVault(userHash);
  };

  // `keyringSnapshot`: a backup file's `keyring`, given only by the file
  // restore: kept in the imported account's vault before its card is
  // published, and merged into its keyring at its sign-ins as master.
  const importBackup = async (backupData, { lock = 'prf', keyringSnapshot: snapshot = null } = {}) => {
    assertBackupConsistent(backupData);
    if (isAuthenticated.value) {
      await logout();
    }
    if (!isInitialized.value) {
      await initialize();
    }
    const { identity, keys } = backupData;
    if (!identity?.name) identity.name = 'Imported Account';
    const result = await withVaultLock(lock, (mode) => em.value.importVaultKeys(keys, identity, {
      lock: mode,
      ...(isKeyringSnapshot(snapshot) ? { keyringSnapshot: snapshot } : {}),
    }));
    // importVaultKeys signs in at the manager level only; the store's side of
    // a session is the same as after login, or the import lands on the login
    // page with no contacts.
    if (result.status === 'active') afterSignIn(identity);
    return result;
  };

  watch(isAuthenticated, (authenticated) => {
    console.log('is auth', isAuthenticated)

    if (authenticated) {
      refreshAllData();
    } else {
      currentUser.value = null;
    }
  });

  watch(currentUser, (user) => {
    console.log('user', user)
  });

  const signContactChallenge = async (challenge) => {
    if (!em.value) return null;
    return await em.value.signContactChallenge(challenge);
  };

  // The optical handshake's post-quantum step (docs/task-handshake-pq2.md §5).
  const signHandshakePQ = async (message) => {
    if (!em.value) throw new Error('Not signed in');
    return await em.value.signHandshakePQ(message);
  };

  const signedOwnCard = async () => {
    if (!em.value) return null;
    return await em.value.signedOwnCard();
  };

  return {
    isInitialized,
    localDataReady,
    isAuthenticated,
    currentUserHash,
    masterUserHash,
    activeIsMaster,
    leftIdentities,
    returnedAfterReload,
    identityBeforeReload,
    currentUser: currentUserFull,
    myLocalUsers,
    allNetworkUsers,
    cardShown,
    checkCardsSoon,
    userCardsFallback,
    isOnline,

    pqUserCards,

    contacts,
    contactsMap,
    saveContact,
    confirmContact,
    setContactStorageAccess,
    custodianSession,
    cacheContactAvatar,
    setOwnAvatarImage,
    deleteContact,

    initialize,
    registerNewUser,
    login,
    logout,
    endSession,
    activateIdentity,
    returnToMaster,
    activatePersona,
    activateKeyringAccount,
    activateSetIdentity,
    makeMaster,
    unsentWriteCount,
    dismissReturnedAfterReload,
    deleteAccount,
    destroyAccount,
    updateCurrentUserName,
    updateCurrentUserProfile,
    refreshMyLocalUsers,
    refreshNetworkUsers,
    refreshAllData,

    getUserByHash,
    getMyUserByHash,

    exportBackup,
    keyringSnapshot,
    keyringSnapshotSettled,
    hasRecoveryPhrase,
    revealRecoveryPhrase,
    changePasskey,
    importBackup,
    hasLocalVault,
    setLegacyLockConsent,
    signContactChallenge,
    signHandshakePQ,
    signedOwnCard,

    setEncryptionManager: (manager) => {
      em.value = manager;
      // a replacement manager is a new event source — rebind or the refs
      // silently stop tracking auth
      bindAuthListener(manager);
      syncAuthState();
    }
  };
});
