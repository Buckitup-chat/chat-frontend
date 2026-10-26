import {
  vaultStorage, createLegacyVault, openLegacyVault, discoverLegacyVault, forgetLegacyLock,
  createPrfVault, createPrfVaultWithSeed, newPrfVaultId, openPrfVault, dropPrfVault, prfLockOf, isPrfVault,
  lockRecordFor, newLockSalt, readPasskeySeed,
} from './accountVault';
import * as secp from '@noble/secp256k1';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { arrayToBase64, decodeHexOrBase64 } from './enigma';
import { drainPendingWrites, resumePendingWrites, stopDrainLoop, deliverStoredWrite, IngestError, DurabilityError, sendMutationsAndAwaitShape } from '@/lib/data/ingest';
import { accountPersonas, derivePersona, wipePersona } from '@buckitup/pq-client/personas';
import { toBytes } from '@buckitup/pq-client/signature';
import { rowMutation } from '@buckitup/pq-client/rows';
import { nextOwnerTimestamp } from '@/lib/data/time';
import {
  PERSONAS_SLOT, PersonaReadUnavailableError, entriesOf, lowestFreeIndex, personasPatch, readServerCard, scanPersonaCards,
} from '@/lib/personas/personas';
import {
  KEYRING_SLOT, KeyringRefusedError, cardOf, checkAccount, keyringPatch, keysOf, readKeyring, serverOrigin,
} from '@/lib/keyring/keyring';
import { walkSet, wipeSource } from '@/lib/identitySet/identitySet';
import { MASTER_SWITCH_PREFIX, MasterSwitchRefusedError, isMasterSwitchMarker, leftoverVault } from '@/lib/identitySet/masterSwitch';
import { readShapeOnce } from '@/lib/data/shapeRead';
import { createRecoveryScheduler, onIntentWaiting, onServerAnswered } from '@/lib/data/intentRetry';
import {
  storeUserCardIntentUnderLock, storeCardIntentUnderLock, withCardLock, decideCardConstruction, acceptedCardTimestamp,
  BootstrapCardRejectedError, CardAuthoringBlockedError, freshestOwnCard,
} from '@/lib/data/userCardIntent';
import { VaultLockedError } from '@/lib/data/keyCustody';
import { holdSessionIdentities, isDerivedSigner, releaseSessionIdentities } from '@/lib/data/sessionIdentities';
import { accountNotes } from '@buckitup/pq-client/notes';
import { noteDialogContext, noteDialogDirectory, recoveredNoteDialogContext } from '@buckitup/pq-client/noteDialog';
import { NOTES_SLOT } from '@buckitup/pq-client/notesList';

/** Canonical uuid text: every slot address (slotId.ts) is one. */
const SLOT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
import { markNoteDialog, markNoteIdentity } from '@/lib/data/noteDialogs';
import { signedUserCard, wipeIdentity } from '@buckitup/pq-client/derivedIdentity';
import { generateIdentityKeys, cardKeyFields } from '@buckitup/pq-client/identity';
import { writeIdentityKeys } from '@buckitup/pq-client/vault';
import { deriveStorageKey, openJson, sealJson } from '@buckitup/pq-client/storage';
import {
  startLeaderElection, stopLeaderElection, currentSessionUserHash, onOutboxWake, onOutboxChange, awaitServerAccepted, awaitDeliveryVerdict,
  currentSessionToken, sameSessionToken, pendingEntries, pendingCardWrites, discardEntry,
} from '@/lib/data/outbox';
import { recoverIntents, signAndDispatchIntent } from '@/lib/data/intentRecovery';
import { intentsOf } from '@/lib/data/intents';
import { requestContactAccess, applyContactAccessIntent } from '@/lib/data/contactVouches';
// Loaded with the session, not with this module: it pulls in the write and read paths.
const notesAccess = () => import('@/lib/notes/notesAccess');
import { classifySlotPrior, contactsPriorOf } from '@buckitup/pq-client/contactAccess';
import { getStorageRow, getKnownStorageRow, putStorageRow, putStorageJsonPatch, saveStorageJsonPatch, saveStorageNotesOps, upsertStorageJsonPatch, upsertStorageRow } from '@/lib/data/userStorage';
import { getLiveServerState, getLiveServerStateWithin, entityKeyFor } from '@/lib/data/userStorageBase';
import { getAccepted } from '@/lib/data/acceptedSnapshot';
import { verifyReplicatedRow } from '@/lib/data/rowVerification';
import { getVerifiedSignPkey } from '@/lib/data/cardRegistry';
import { SessionFencedError, pinActiveSession, assertSessionUnchanged } from '@/lib/data/sessionGuard';
import { wireBool } from '@buckitup/pq-client/schema';
import { obtainGalleryMapping, initialGalleryMapping } from '@/lib/avatars/galleryMapping';
import { setStorageJsonCodec, NOTES_LIVE_WAIT_MS } from '@/lib/data/storageIntent';
import { kvGet, kvSet, kvDelete } from '@/lib/data/localStore';
import { publishVault, assertVaultReadableAnonymously } from '@/lib/recovery/vault';
import { PASSKEY_RECOVERY_SLOT, recoverySalt, renewPasskeyRecoveryAtLogin } from '@/lib/recovery/passkeyRecovery';
import { assertBackupConsistent } from '@/lib/backupContents';
import { newMetaSeed } from '@/lib/recovery/guardianInvite';
import { getUserStorageCollection, resetUserStorageCollection } from '@/lib/data/collections';
import { isLiveNow, whenLive } from '@/lib/data/shapeLink';
import { clearReadCache } from '@/lib/data/readCache';
import { clearDialogCache } from '@/lib/data/dialogCache';
import { forgetAccountAvatars } from '@/lib/avatars/localStore';
import { forgetBackupFileRecord } from '@/lib/backupFileRecord';
import { forgetPeerGalleryReads, fetchGalleryRow } from '@/lib/avatars/peerGallery';
import { readSharedGalleryRow, galleryKeyFromB64 } from '@/lib/avatars/sharedGallery';
import { publishInitialSharedGallery, publishSharedGalleryRecord, avatarsSlotOf } from '@/lib/avatars/sharedGalleryPublish';
import { forgetAccountUploads } from '@/lib/data/uploadReuse';
import { forgetAccountPendingUploads } from '@/lib/data/pendingUploads';
import { clearSessions } from '@/lib/data/readSession';
import { clearRelayCredentials } from '@/lib/data/turnCredentials';
import { resetGate } from '@/lib/data/accessGate';
import { deriveRootSlotUuid, randomSlotUuid } from '@buckitup/pq-client/slotId';
import { createSlotResolver } from '@buckitup/pq-client/slots';

// Files the account kept on this device: its sealed index and its pins on the
// chunks. Loaded on demand — the file layer imports far more than the vault needs.
const forgetKeptFiles = async (userHash) => {
  try {
    await (await import('@/lib/data/keptFiles')).forgetAccountKeptFiles(userHash);
  } catch (e) {
    console.warn('Could not delete the account\'s kept files', e);
  }
};

const CONTACT_ACCESS_RETRY_MS = 5_000;
const CONTACT_ACCESS_RETRY_MAX_MS = 60_000;
const CONTACT_ACCESS_HURRY_MS = 500;
const RESTORE_LEFTOVER_PREFIX = 'pq-restore-leftover-';
const RESTORE_PENDING_PREFIX = 'pq-restore-pending-';
const PASSKEY_ROTATION_PREFIX = 'pq-passkey-rotation-';
const TOMBSTONE_VALUE_B64 = 'AA==';

const withRestoreLock = (run) => {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks ? locks.request('pq-restore', run) : run();
};

class VaultKeyError extends Error {}

// Set in this tab while an identity other than the master is active: a
// reload always comes back as the master, and says so, naming the identity
// it left (task-subaccounts-client.md § UI). Only the two public user hashes
// are kept: no name, no key, and only for this tab's session.
const IDENTITY_ACTIVE_KEY = 'bkp:identity-active';
const markIdentityActive = (master, identity) => {
  try { sessionStorage.setItem(IDENTITY_ACTIVE_KEY, JSON.stringify({ master, identity })); } catch { /* no session storage here */ }
};
const forgetIdentityActive = () => {
  try { sessionStorage.removeItem(IDENTITY_ACTIVE_KEY); } catch { /* no session storage here */ }
};
/** @returns {{ master: string, identity: string | null } | null} */
const takeIdentityActive = () => {
  try {
    const raw = sessionStorage.getItem(IDENTITY_ACTIVE_KEY);
    sessionStorage.removeItem(IDENTITY_ACTIVE_KEY);
    const mark = raw ? JSON.parse(raw) : null;
    if (typeof mark?.master !== 'string') return null;
    return { master: mark.master, identity: typeof mark.identity === 'string' ? mark.identity : null };
  } catch {
    return null;
  }
};

const base64Bytes = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

// Shapes carry binary columns without base64 padding: compare the bytes (invariant 5a).
const sameBinary = (a, b) => {
  try {
    const x = toBytes(a);
    const y = toBytes(b);
    return x.length === y.length && x.every((byte, i) => byte === y[i]);
  } catch {
    return false;
  }
};

// Two devices may decide on the same free index; the one whose card the
// server holds keeps it, and the other moves on. Bounded, so a server that
// keeps answering with someone else's cards ends the creation.
const MAX_PERSONA_CLAIMS = 16;

export class PersonaCardPendingError extends Error {
  constructor() {
    super('This persona\'s card is not on the server yet, so it cannot be opened. It goes out by itself once the server has an owner.');
    this.name = 'PersonaCardPendingError';
  }
}

/**
 * The session keys of an identity from its card and its keys as a backup
 * carries them (exportBackup), once checkAccount (lib/keyring) proves them its:
 * the same check every keyring source and every keyring read makes.
 */
const identityKeysOf = ({ identity, keys }) => {
  const check = checkAccount({ identity, keys });
  if (!check.ok) throw new Error(check.reason);
  return {
    signSkey: base64Bytes(keys.sign_skey),
    cryptSkey: base64Bytes(keys.crypt_skey),
    evmSkey: keys.evm_skey,
    contactSkey: keys.contact_skey,
    metaSeed: typeof keys.meta_seed === 'string' && keys.meta_seed ? keys.meta_seed : null,
  };
};

/** What an account's vault holds that must be gone once it is destroyed (destroyUserVault). */
export class AccountAlreadyHereError extends Error {
  constructor() {
    super('This account is already on this device. Sign in to it instead.');
    this.name = 'AccountAlreadyHereError';
  }
}

export class LocalVaultMissingError extends VaultKeyError {
  constructor() {
    super('This account is listed on this device, but its encrypted keys are missing. Restore it from a backup or another device.');
    this.name = 'LocalVaultMissingError';
  }
}

export class AccountPasskeyMismatchError extends VaultKeyError {
  constructor() {
    super('The selected passkey belongs to a different account. Choose the passkey for this account.');
    this.name = 'AccountPasskeyMismatchError';
  }
}

class CardNotDurableError extends Error {
  constructor(cause) {
    super(cause?.message ?? String(cause));
    this.name = 'CardNotDurableError';
    this.cause = cause;
  }
}

export class LoginDeferredError extends Error {
  constructor(userHash, cause) {
    super('Your profile card could not be published yet, so this account cannot be opened right now. Try signing in again when you are online.');
    this.name = 'LoginDeferredError';
    this.userHash = userHash;
    this.cause = cause;
  }
}

export class AccountImportIncompleteError extends Error {
  constructor(userHash, cause) {
    super('The account was restored on this device, but its profile card could not be saved for publishing — nothing was sent. Import it again to finish.');
    this.name = 'AccountImportIncompleteError';
    this.userHash = userHash;
    this.cause = cause;
  }
}

/**
 * Class for managing encryption and data storage.
 * Implements the Singleton pattern to ensure a single instance.
 * Added support for events via EventTarget.
 * Supports two separate vaults: one for PQ signing keys and one for chat data.
 */
export class EncryptionManagerPQ extends EventTarget {
  static instance = null;

  #rawStore = vaultStorage();
  #currentVault = null;

  #localUserCards = []
  // The account the device's passkey opened (task-subaccounts-client.md
  // § Terms): its vault is #currentVault, and stays open while another
  // identity of the person's set is active.
  #masterUserHash = null;
  // The active identity's card while it is not the master: the master's card
  // is its row of #localUserCards. Its keys are the session keys below.
  #activeCard = null;
  // Identity switches run one at a time, in the order asked.
  #transition = Promise.resolve();
  // Bumped by every login and logout: a switch begun before one never acts after it.
  #sessionEpoch = 0;
  // The identities left during this session, for the switcher: display data
  // and the unsent writes counted when leaving, never a key.
  #leftIdentities = new Map();
  #currentUserHash = null;
  #bootstrapUserHash = null;
  #sessionEnded = null;
  #signSkey = null;
  #cryptSkey = null;
  // The account's notes (pq_notes_to_self.proposed.md): its notes identity
  // and the peers of its notes, derived from the keys above on first use.
  // Held for the session only; never exported, never stored.
  #notes = null;
  #slotResolver = null;
  #contactSkey = null;
  #evmSkey = null;
  // The guardian meta seed (pq_recovery_shares § Inviting, The keys), hex,
  // once read or made: guardianMetaSeed.
  #metaSeed = null;

  constructor() {
    super();

    console.log('Encryption manager created')

    if (EncryptionManagerPQ.instance) {
      return EncryptionManagerPQ.instance;
    }

    EncryptionManagerPQ.instance = this;

    this.#loadLocalUserCards()
  }

  // Publishing the public user card. Awaited, not fire-and-forget: the
  // backend refuses a user_storage write until the card exists, so
  // registration would race its own profile save. Each call is one durable
  // card intent, signed once and stored before any request (userCardIntent):
  // a reload replays that exact snapshot, and the next change is a new intent
  // with a strictly newer owner_timestamp. Needs the account's keys open
  // locally — the intent and outbox stores are sealed with its key.
  //
  // Resolves 'accepted' once the server accepted the card. With
  // `deferDelivery`, resolves 'deferred' instead when the write is stored but
  // could not be delivered now (the outbox sends that same write later).
  // Throws on a rejection, and when the write could not be made durable —
  // with nothing stored, or with the signed snapshot kept out of the outbox.
  // Never reports either as deferred.
  //
  // `bootstrap` is 'register' or 'import': the account's first card, one
  // operation reused by every retry. Without it, an ordinary update.
  async #pushOwnCard(card, { deferDelivery = false, bootstrap = null } = {}) {
    const userHash = card.user_hash;
    if (this.localStorageOwnerHash !== userHash || !this.#signSkey) {
      throw new Error('User card publication needs the account\'s keys open on this device');
    }
    if (bootstrap) return this.#passBootstrapCard(userHash, { mode: bootstrap, card, deferDelivery });
    const signSkey = this.#signSkey;

    let stored = false;
    let outcome;
    try {
      // Under the account's card lock (this tab and every other) until the
      // signed snapshot is in the outbox, as for the bootstrap card: a later
      // card write — newer timestamp — can never be queued ahead of this one
      // and get it refused as not newer.
      const handle = await withCardLock(userHash, async () => {
        const { intentId, readyRow } = await storeUserCardIntentUnderLock(card);
        // The durable milestone: from here an unsigned or signed intent, or an
        // outbox entry, exists that recovery finishes.
        stored = true;
        return signAndDispatchIntent(intentId, readyRow, signSkey);
      });
      if (handle.phase === 'accepted') outcome = { kind: 'accepted' };
      else if (!handle.outboxId) outcome = await handle.acceptance;
      else outcome = deferDelivery
        ? await awaitDeliveryVerdict(handle.outboxId, userHash)
        : await awaitServerAccepted(handle.outboxId, userHash);
    } catch (e) {
      if (!stored) throw e;
      if (!deferDelivery || e instanceof DurabilityError || (e instanceof IngestError && e.permanent)) throw e;
      console.warn('[EncryptionManagerPQ] card write is stored; its delivery is deferred to the outbox:', e?.message ?? e);
      return 'deferred';
    }
    if (outcome.kind === 'retrying') return 'deferred';
    if (outcome.kind !== 'accepted') {
      const reason = outcome.kind === 'rejected' ? outcome.error : 'discarded before delivery';
      throw new Error(`User card update was not accepted: ${reason}`);
    }
    return 'accepted';
  }

  /** @returns {EncryptionManagerPQ} always lazily initialized, never null. */
  static getInstance() {
    if (!EncryptionManagerPQ.instance) {
      EncryptionManagerPQ.instance = new EncryptionManagerPQ();
    }

    return EncryptionManagerPQ.instance;
  }

  get isAuth() {
    return !!this.#currentUserHash && !!this.#signSkey;
  }

  get currentUserHash() {
    return this.#currentUserHash;
  }

  get localStorageOwnerHash() {
    return this.#bootstrapUserHash ?? this.#currentUserHash;
  }

  /** The account the device's passkey opened this session, or null. */
  get masterUserHash() {
    return this.#masterUserHash;
  }

  /** Whether the identity open now is the master itself. */
  get isMasterActive() {
    const owner = this.localStorageOwnerHash;
    return owner !== null && owner === this.#masterUserHash;
  }

  #returnedAfterReload = false;
  #identityBeforeReload = null;

  /** Whether this sign-in came back as the master after a reload left another identity active. */
  get returnedAfterReload() {
    return this.#returnedAfterReload;
  }

  /** The user hash of the identity that reload left, while returnedAfterReload holds. */
  get identityBeforeReload() {
    return this.#returnedAfterReload ? this.#identityBeforeReload : null;
  }

  dismissReturnedAfterReload() {
    this.#returnedAfterReload = false;
    this.#identityBeforeReload = null;
  }

  /** A copy of the active identity's card, or null while none is open. */
  get activeIdentity() {
    const card = this.#activeIdentityCard();
    return card ? { ...card } : null;
  }

  /** The identities left during this session: `{ userHash, name, master, pendingWrites }`, no keys. */
  leftIdentities() {
    return [...this.#leftIdentities.values()].map((entry) => ({ ...entry }));
  }

  #activeIdentityCard() {
    const owner = this.localStorageOwnerHash;
    if (!owner) return null;
    if (this.#activeCard?.user_hash === owner) return this.#activeCard;
    return this.#localUserCards.find((card) => card.user_hash === owner) ?? null;
  }

  // An edit of the active identity's card: the master's is kept in the local
  // registry; another identity's lives in its own records (personas,
  // keyring), so here it changes for the session only.
  // `assertCurrent` (#sessionFence) holds the edit to the session it began in.
  async #updateActiveCard(change, assertCurrent = () => {}) {
    assertCurrent();
    const owner = this.#currentUserHash;
    const idx = this.#localUserCards.findIndex((card) => card.user_hash === owner);
    if (idx !== -1 && this.#activeCard?.user_hash !== owner) {
      this.#localUserCards[idx] = { ...this.#localUserCards[idx], ...change };
      await this.#saveLocalUserCards();
      assertCurrent();
      return this.#localUserCards[idx];
    }
    if (!owner || this.#activeCard?.user_hash !== owner) throw new Error('User not found in local identities');
    this.#activeCard = { ...this.#activeCard, ...change };
    return this.#activeCard;
  }

  async initialize() {
    if (typeof this.#rawStore.keys === 'function') {
      await this.clearPasskeyRotations().catch((e) => console.warn('[EncryptionManagerPQ] passkey-change cleanup will retry:', e));
      await this.clearMasterSwitches().catch((e) => console.warn('[EncryptionManagerPQ] master-change cleanup will retry:', e));
    }
  }

  // Vaults Management

  async #newVault({ name, lock }) {
    if (lock === 'legacy') return createLegacyVault({ name });
    const { vault } = lock === 'prf' ? await createPrfVault({ name }) : await createPrfVaultWithSeed(lock);
    return vault;
  }

  clearPasskeyRotations() {
    return withRestoreLock(() => this.#clearPasskeyRotations());
  }

  async #clearPasskeyRotations() {
    const keys = await this.#rawStore.keys();
    const storedRegistry = await this.#rawStore.get('pq-vaults-registry');
    const registry = Array.isArray(storedRegistry) ? storedRegistry : [];
    let remaining = 0;
    for (const key of keys.filter((value) => value.startsWith(PASSKEY_ROTATION_PREFIX))) {
      const marker = await this.#rawStore.get(key);
      if (!marker?.userHash || !marker?.oldVaultId || !marker?.newVaultId) {
        remaining++;
        continue;
      }
      const card = registry.find((entry) => entry.user_hash === marker.userHash);
      const discardId = card?.vaultId === marker.newVaultId ? marker.oldVaultId
        : card?.vaultId === marker.oldVaultId ? marker.newVaultId : null;
      if (!discardId || this.#currentVault?.id === discardId || registry.some((entry) => entry.user_hash !== marker.userHash && entry.vaultId === discardId)) {
        remaining++;
        continue;
      }
      try {
        await this.#clearAccountVault(discardId, 'prf');
        await this.#rawStore.remove(key);
      } catch (e) {
        remaining++;
        console.warn('[EncryptionManagerPQ] an interrupted passkey change could not be cleared:', e);
      }
    }
    return remaining;
  }

  rotateVaultPasskey() {
    return withRestoreLock(() => this.#rotateVaultPasskey());
  }

  async #rotateVaultPasskey() {
    const userHash = this.#currentUserHash;
    const session = currentSessionToken();
    const oldVault = this.#currentVault;
    if (!userHash || !this.isAuth || !isPrfVault(oldVault)) throw new Error('Sign in to a PRF-locked account before changing its passkey.');
    if (userHash !== this.#masterUserHash) throw new Error('Return to the account the passkey opens before changing it.');
    await this.#clearPasskeyRotations();
    await this.#loadLocalUserCards();
    const card = this.#localUserCards.find((entry) => entry.user_hash === userHash);
    if (!card || card.vaultId !== oldVault.id) throw new Error('The account vault changed while preparing its new passkey.');
    const oldLock = await prfLockOf(oldVault.id);
    if (!oldLock) throw new LocalVaultMissingError();
    const newVaultId = newPrfVaultId();
    const markerKey = `${PASSKEY_ROTATION_PREFIX}${newVaultId}`;
    const current = () => this.#currentUserHash === userHash && this.#masterUserHash === userHash && sameSessionToken(session, currentSessionToken()) && this.#currentVault === oldVault;
    await this.#rawStore.set(markerKey, { userHash, oldVaultId: oldVault.id, newVaultId });
    let newVault = null;
    let committed = false;
    try {
      const created = await createPrfVault({ name: card.name, vaultId: newVaultId });
      newVault = created.vault;
      if (!current()) throw new SessionFencedError('The account changed while creating its new passkey.');
      if (created.lock.credentialId === oldLock.credentialId) throw new Error('The new passkey is the same credential as the old one.');
      const values = await oldVault.entries();
      for (const [name, value] of values) await newVault.set(name, value);
      for (const [name, value] of values) {
        if (JSON.stringify(await newVault.get(name)) !== JSON.stringify(value)) throw new Error(`The new vault did not preserve ${name}.`);
      }
      if (!current()) throw new SessionFencedError('The account changed while copying its vault.');
      await this.#rawStore.set(`pq-vault-owner-${newVaultId}`, userHash);
      const updatedCard = { ...card, vaultId: newVaultId, vaultLock: 'prf' };
      const cards = this.#localUserCards.map((entry) => entry.user_hash === userHash ? updatedCard : entry);
      await this.#rawStore.set('pq-vaults-registry', cards);
      committed = true;
      this.#localUserCards = cards;
      this.#currentVault = newVault;
      this.#loginPasskeyFlags = null;
      oldVault.lock();
      try {
        await this.#clearAccountVault(oldVault.id, 'prf');
        await this.#rawStore.remove(markerKey);
      } catch (e) {
        console.warn('[EncryptionManagerPQ] the old passkey vault will be cleared on next start:', e);
      }
      return { card: updatedCard, oldCredentialId: oldLock.credentialId, newCredentialId: created.lock.credentialId };
    } catch (e) {
      if (!committed) {
        try {
          if (newVault) newVault.lock();
          await this.#clearAccountVault(newVaultId, 'prf');
          await this.#rawStore.remove(markerKey);
        } catch (cleanupError) {
          e.cleanupError = cleanupError;
          console.warn('[EncryptionManagerPQ] the new passkey vault will be cleared on next start:', cleanupError);
        }
      }
      throw e;
    }
  }

  /** Clears what interrupted master changes left here; resolves to how many records remain. */
  clearMasterSwitches() {
    return withRestoreLock(() => this.#clearMasterSwitches());
  }

  async #clearMasterSwitches() {
    const keys = await this.#rawStore.keys();
    const storedRegistry = await this.#rawStore.get('pq-vaults-registry');
    const registry = Array.isArray(storedRegistry) ? storedRegistry : [];
    let remaining = 0;
    for (const key of keys.filter((value) => value.startsWith(MASTER_SWITCH_PREFIX))) {
      const marker = await this.#rawStore.get(key);
      const discardId = isMasterSwitchMarker(marker) ? leftoverVault(marker, registry, this.#currentVault?.id ?? null) : null;
      if (!discardId) {
        remaining++;
        continue;
      }
      try {
        await this.#clearAccountVault(discardId, 'prf');
        await this.#rawStore.remove(key);
      } catch (e) {
        remaining++;
        console.warn('[EncryptionManagerPQ] an interrupted master change could not be cleared:', e);
      }
    }
    return remaining;
  }

  /**
   * Makes added account `userHash` of the person's set the master on this
   * device (task-subaccounts-client.md § Switching the master): the account
   * this device's passkey opens from now on. Other devices keep their own
   * master; nothing on the server says which account is a device's master.
   *
   * Each step is durable before the next begins:
   * 1. the old master goes into the new master's keyring, written as the new
   *    master and read back from the server's copy: keyrings are followed one
   *    way only, and this is the new master's path back to the old one;
   * 2. a record of the change (MASTER_SWITCH_PREFIX) is written;
   * 3. the new master's vault is made under the same passkey — one prompt, a
   *    new salt on the same credential — its keys written, then opened again
   *    from what is stored and checked;
   * 4. the registry's card for the old master becomes the new master's: the commit;
   * 5. the new master is signed in with the vault just made, the old vault
   *    is cleared and the record removed.
   * Stopped before 4, the device stays the old master's (a start clears the
   * new vault); from 4 on it is the new master's (a start clears the old
   * one). The old master's backups and its vaults elsewhere are untouched.
   * Resolves to `{ status: 'signed-in' }`, or `{ status: 'sign-in-needed', error }`
   * when the change is made but the sign-in after it failed: the passkey
   * opens the new master at the next one.
   */
  makeMaster(userHash) {
    return withRestoreLock(() => this.#serialized(() => this.#makeMaster(userHash)));
  }

  async #makeMaster(userHash) {
    const oldMaster = this.#masterUserHash;
    if (!this.#currentVault || !oldMaster || !this.isAuth) throw new MasterSwitchRefusedError('not-signed-in', 'Sign in to your account before changing the master.');
    if (userHash === oldMaster) throw new MasterSwitchRefusedError('already', 'This account is already the one your passkey opens.');
    if (this.#currentUserHash !== oldMaster) await this.#returnToMaster();
    const oldVault = this.#currentVault;
    if (!isPrfVault(oldVault)) {
      throw new MasterSwitchRefusedError('lock', 'Your account here is locked the older way, which this change cannot carry over to another account. Change its passkey first.');
    }
    await this.#clearMasterSwitches();
    await this.#loadLocalUserCards();
    const oldCard = this.#localUserCards.find((card) => card.user_hash === oldMaster);
    if (!oldCard || oldCard.vaultId !== oldVault.id) throw new Error('The account vault changed while preparing the change.');
    if (this.#localUserCards.some((card) => card.user_hash === userHash)) {
      throw new MasterSwitchRefusedError('local', 'This account already signs in on this device with a passkey of its own. Sign in to it directly instead.');
    }
    if (await oldVault.get('recovery_progress')) {
      throw new MasterSwitchRefusedError('recovery', 'A recovery from your guardians is in progress in this account. Finish it before changing the master.');
    }
    const oldLock = await prfLockOf(oldVault.id);
    if (!oldLock) throw new LocalVaultMissingError();

    // The new master as the set reaches it, and the old master's backup.
    const { owner, assertCurrent: masterCurrent } = this.#masterPersonaSession('master change');
    const walk = await this.#walkMasterSet(owner, masterCurrent, userHash);
    const found = walk.found;
    if (found?.kind === 'persona') {
      if (found.owner !== walk.master) wipeSource(found.owner);
      throw new MasterSwitchRefusedError('persona', 'A persona cannot be the master: it is derived from its account and has no backups of its own.');
    }
    if (!found) throw new MasterSwitchRefusedError('not-found', 'This account is not in your set now, or cannot be read. Try again when you are online.');
    const check = checkAccount({ identity: found.entry.card, keys: found.entry.keys });
    if (!check.ok) throw new MasterSwitchRefusedError('damaged', `This account cannot be the master: ${check.reason}`);
    const newCard = cardOf(found.entry.card);
    const newKeys = keysOf(found.entry.keys);
    const oldBackup = await this.exportBackup(this.#activeIdentityCard());
    masterCurrent();

    // 1. The new master's path back to the old one, confirmed on the server.
    await this.#activateIdentity(newCard, newKeys);
    try {
      await this.#keepInKeyring(oldBackup, oldCard.name, { owner: userHash, assertCurrent: this.#sessionFence('master change') });
    } finally {
      if (this.#currentUserHash === userHash) await this.#returnToMaster();
    }
    const session = currentSessionToken();
    const current = () => this.#currentUserHash === oldMaster && this.#masterUserHash === oldMaster
      && sameSessionToken(session, currentSessionToken()) && this.#currentVault === oldVault;
    if (!current()) throw new SessionFencedError('The account changed while the change was prepared.');

    // 2.–4. The new master's vault under the same passkey, then the commit.
    const newLock = lockRecordFor({ credentialId: oldLock.credentialId, rpId: oldLock.rpId, transports: oldLock.transports, salt: newLockSalt() });
    const newVaultId = newPrfVaultId();
    const markerKey = `${MASTER_SWITCH_PREFIX}${newVaultId}`;
    const newRegistryCard = { ...newCard, vaultId: newVaultId, vaultLock: 'prf' };
    await this.#rawStore.set(markerKey, { oldUserHash: oldMaster, newUserHash: userHash, oldVaultId: oldVault.id, newVaultId });
    let seed = null;
    let newVault = null;
    try {
      seed = await readPasskeySeed(newLock);
      if (!current()) throw new SessionFencedError('The account changed while its passkey was asked.');
      // Each handle gets its own copy of the seed: the lock key keeps the seed it
      // is given and wipes it when the handle locks (@lo-fi/local-data-lock, SDK vault).
      newVault = (await createPrfVaultWithSeed({ lock: newLock, seed: seed.slice(), vaultId: newVaultId })).vault;
      await this.#writeAccountKeys(newVault, newKeys);
      // Opened again from what is stored, its lock record and its rows, and read back.
      newVault.lock();
      const storedLock = await prfLockOf(newVaultId);
      if (JSON.stringify(storedLock) !== JSON.stringify(newLock)) throw new Error('The new vault\'s lock was not stored as it was made.');
      newVault = (await createPrfVaultWithSeed({ lock: storedLock, seed: seed.slice(), vaultId: newVaultId })).vault;
      await this.#checkAccountVault(newVault, newRegistryCard, newKeys);
      await this.#rawStore.set(`pq-vault-owner-${newVaultId}`, userHash);
      if (!current()) throw new SessionFencedError('The account changed while its new vault was made.');
      const cards = this.#localUserCards.map((card) => (card.user_hash === oldMaster ? newRegistryCard : card));
      await this.#rawStore.set('pq-vaults-registry', cards);
      this.#localUserCards = cards;
    } catch (e) {
      try {
        newVault?.lock();
        await this.#clearAccountVault(newVaultId, 'prf');
        await this.#rawStore.remove(markerKey);
      } catch (cleanupError) {
        e.cleanupError = cleanupError;
        console.warn('[EncryptionManagerPQ] the new master\'s vault will be cleared on next start:', cleanupError);
      }
      throw e;
    } finally {
      seed?.fill(0);
    }

    // 5. Committed: the passkey opens the new master from now on.
    let outcome = { status: 'signed-in' };
    try {
      await this.#login(userHash, newVault);
    } catch (e) {
      console.warn('[EncryptionManagerPQ] the new master is set; its sign-in will be asked again:', e);
      outcome = { status: 'sign-in-needed', error: e };
    }
    try {
      await this.#clearAccountVault(oldVault.id, 'prf');
      await this.#rawStore.remove(markerKey);
    } catch (e) {
      console.warn('[EncryptionManagerPQ] the old master\'s vault will be cleared on next start:', e);
    }
    return outcome;
  }

  // Account `backup` held in the keyring of the account `session` is open as,
  // with the same keys, as the server's own copy of the slot shows: added
  // when it is not there, left as it is when it is.
  async #keepInKeyring(backup, label, { owner, assertCurrent }) {
    const target = backup.identity.user_hash;
    const held = async () => {
      const entry = await this.#serverKeyringEntry(owner, target, assertCurrent);
      return !!entry && ['sign_skey', 'crypt_skey', 'evm_skey', 'contact_skey'].every((name) => entry.keys[name] === backup.keys[name])
        && (!backup.keys.meta_seed || entry.keys.meta_seed === backup.keys.meta_seed);
    };
    if (await held()) return;
    const offline = (cause) => new MasterSwitchRefusedError('offline', 'Your account could not be added to the other account on the server, so nothing was changed. Try again when you are online.', { cause });
    try {
      const added = await this.#addToKeyring(backup, { label }, { owner, assertCurrent });
      if (added.slot !== 'synced') throw offline(new Error(`the keyring write is ${added.slot}`));
    } catch (e) {
      if (e instanceof KeyringRefusedError && e.code === 'unavailable') throw offline(e);
      // already in this device's copy of the slot: what counts is the server's
      if (!(e instanceof KeyringRefusedError && e.code === 'duplicate')) throw e;
    }
    if (!(await held())) throw offline(new Error('the server\'s keyring does not hold the account'));
  }

  // The keyring entry for `userHash` in `owner`'s slot as the server holds
  // it, never this device's copy; null when it is not there or cannot be read.
  async #serverKeyringEntry(owner, userHash, assertCurrent) {
    const address = await this.#provenSlotAddress(KEYRING_SLOT, owner, assertCurrent);
    if (address.kind !== 'named') return null;
    const slot = await this.#provenSlotRow(owner, address.uuid, assertCurrent, { serverOnly: true });
    if (slot.state === 'unavailable' || slot.state === 'absent') return null;
    const value = await this.#decryptJson(slot.row.value_b64);
    assertCurrent();
    return readKeyring(value).entries.get(userHash) ?? null;
  }

  // An account's keys, as an import writes them, in `vault`. The arrays are
  // the vault's once set (it may keep the very array), so they are not wiped here.
  async #writeAccountKeys(vault, keys) {
    await vault.set('sign_skey', base64Bytes(keys.sign_skey));
    await vault.set('crypt_skey', base64Bytes(keys.crypt_skey));
    await vault.set('evm_skey', keys.evm_skey);
    await vault.set('contact_skey', keys.contact_skey);
    if (keys.meta_seed) await vault.set('meta_seed', keys.meta_seed);
  }

  // `vault` holds the keys of `card`'s account, exactly `keys`; throws otherwise.
  async #checkAccountVault(vault, card, keys) {
    const stored = await this.#readVaultKeys(vault);
    try {
      const same = stored.signSkey instanceof Uint8Array && this.#signKeyMatchesIdentity(stored.signSkey, card)
        && arrayToBase64(stored.signSkey) === keys.sign_skey
        && stored.cryptSkey instanceof Uint8Array && arrayToBase64(stored.cryptSkey) === keys.crypt_skey
        && stored.evmSkey === keys.evm_skey && stored.contactSkey === keys.contact_skey
        && ((await vault.get('meta_seed')) ?? null) === (keys.meta_seed ?? null);
      if (!same) throw new Error('The new vault did not keep the account\'s keys.');
    } finally {
      stored.signSkey?.fill?.(0);
      stored.cryptSkey?.fill?.(0);
    }
  }

  async #openVault(vaultId, mode) {
    const lock = await prfLockOf(vaultId);
    if (mode === 'prf' || lock) {
      if (!lock) throw new LocalVaultMissingError();
      return openPrfVault(vaultId, lock);
    }
    return openLegacyVault(vaultId);
  }

  async createUserVault({ name, notes, lock = 'prf' }) {
    const userVault = await this.#newVault({ name, lock });
    let identity;
    try {
      identity = await this.#writeNewAccount(userVault, name);
    } catch (e) {
      await this.#lockUnlessCurrent(userVault);
      throw e;
    }
    const userHash = identity.user_hash;
    try {
      await this.#pushOwnCard({ ...identity, name }, { bootstrap: 'register' });
    } catch (e) {
      await this.#abortBootstrap();
      throw e;
    }
    this.#activateSession(userHash, identity);

    await this.updateUserStorage({ name, notes });

    return this.#localUserCards.find(i => i.user_hash === userHash);
  }

  async #writeNewAccount(userVault, name) {
    const keys = generateIdentityKeys();
    const evmPrivKey = secp.utils.randomPrivateKey();
    const { user_hash: userHash, ...cardKeys } = cardKeyFields(keys);

    await writeIdentityKeys(userVault, keys);
    await userVault.set(`evm_skey`, bytesToHex(evmPrivKey));
    // The guardian meta seed is an account key like the others: made here, it
    // reaches every device the way they do (pq_recovery_shares § Inviting).
    await userVault.set(`meta_seed`, bytesToHex(newMetaSeed()));

    const identity = {
      user_hash: userHash,
      vaultId: userVault.id,
      vaultLock: isPrfVault(userVault) ? 'prf' : 'legacy',
      name,
      ...cardKeys,

      userStorage: {}
    };

    this.#localUserCards.push(identity);

    await this.#saveLocalUserCards();
    await this.#rawStore.set(`pq-vault-owner-${userVault.id}`, userHash);

    // Bootstrap: the keys open locally (the card intent and snapshot are
    // sealed with them), the card is published and accepted, and only then is
    // the session activated — the UI never sees an account whose prerequisite
    // card the server does not have yet.
    await this.#openForBootstrap(userHash, userVault);
    return identity;
  }

  async #lockUnlessCurrent(vault) {
    if (this.#currentVault === vault) return;
    try { await vault.lock?.(); } catch {}
  }

  async #connectToUserVault(vaultId) {
    if (this.#currentVault && this.#currentVault.id === vaultId) {
      return this.#currentVault;
    }

    this.#currentVault = await this.#openVault(vaultId);

    return this.#currentVault;
  }

  // Authentification

  login(userHash) {
    return this.#login(userHash, null);
  }

  // `madeVault`: the vault of `userHash` this session made and holds open
  // (a master change), signed in with no passkey prompt.
  async #login(userHash, madeVault) {
    // This class is a singleton, so the resolver cache and the storage
    // collection outlive any one session. Signing in without a logout first —
    // an account switch — would otherwise resolve this account's slot names
    // against the previous account's addresses.
    this.#sessionEpoch++;
    this.#slotResolver = null;
    resetUserStorageCollection();
    if (this.#currentUserHash !== null && this.#currentUserHash !== userHash) {
      await this.logout();
    }

    const recovery = { salt: recoverySalt(), prf: null, flags: null };
    const dropRecovery = () => {
      recovery.prf?.fill(0);
      recovery.prf = null;
    };
    let identity;
    try {
      identity = await this.#openAccountLocally(userHash, madeVault, recovery);
    } catch (e) {
      dropRecovery();
      if (e instanceof VaultKeyError) {
        // isAuth is currentUserHash && signSkey: leaving the hash set with the
        // key gone would strand the app half-logged-in — and this is the one
        // state change in the file listeners would otherwise never hear about.
        this.#signSkey = null;
        this.#currentUserHash = null;
        this.#bootstrapUserHash = null;
        this.#dropNotes();
        this.#sessionEnded?.abort();
        this.#sessionEnded = null;
        this.#dispatchAuthChange();
      }
      throw e;
    }
    try {
      startLeaderElection(userHash, () => {});
      const card = await this.#passBootstrapCard(userHash, { mode: 'sign-in', card: identity, deferDelivery: true });
      if (card === 'deferred') throw new LoginDeferredError(userHash);
    } catch (e) {
      dropRecovery();
      await this.#abortBootstrap();
      throw e;
    }
    this.#activateSession(userHash, identity);
    const mark = takeIdentityActive();
    this.#returnedAfterReload = mark?.master === userHash;
    this.#identityBeforeReload = this.#returnedAfterReload && mark.identity !== userHash ? mark.identity : null;
    this.#loginPasskeyFlags = recovery.flags;
    this.#renewPasskeyRecoveryAfterLogin(recovery);
    return identity;
  }

  async recoverOwnCard(userHash) {
    const session = currentSessionToken();
    const sessionEnded = this.#sessionEnded?.signal;
    const current = () => this.#currentUserHash === userHash && sameSessionToken(session, currentSessionToken());
    if (!current() || !this.#signSkey || !sessionEnded) return 'stale';
    const card = this.#activeIdentityCard();
    if (!card) throw new Error(`User ${userHash} not found in local identities`);
    try {
      const acceptedAfter = await acceptedCardTimestamp(userHash);
      if (!current()) return 'stale';
      let storedId = null;
      const outcome = await this.#passBootstrapCard(userHash, {
        mode: 'recover', card, deferDelivery: true, acceptedAfter, session, onStored: (id) => { storedId = id; },
      });
      if (!current()) return 'stale';
      if (outcome === 'accepted') return 'accepted';
      if (!storedId) throw new Error('Your profile card could not be stored for delivery');
      drainPendingWrites(userHash, this.#signingKeyOf(userHash));
      const verdict = await awaitServerAccepted(storedId, userHash, { signal: sessionEnded });
      if (!current()) return 'stale';
      if (verdict.kind === 'accepted') return 'accepted';
      throw new BootstrapCardRejectedError(verdict.kind === 'rejected' ? verdict.error : 'discarded');
    } catch (e) {
      if (!current()) return 'stale';
      throw e;
    }
  }

  async #passBootstrapCard(userHash, { mode, card = null, deferDelivery = false, acceptedAfter = null, session = null, onStored = null }) {
    const signSkey = this.#signSkey;
    let locked = false;
    try {
      return await this.#passBootstrapCardLocked(userHash, signSkey, {
        mode, card, deferDelivery, acceptedAfter, session, onStored, onLocked: () => { locked = true; },
      });
    } catch (e) {
      if (!locked && mode === 'import') throw new CardNotDurableError(e);
      throw e;
    }
  }

  async #passBootstrapCardLocked(userHash, signSkey, { mode, card, deferDelivery, acceptedAfter, session, onStored, onLocked }) {
    return withCardLock(userHash, async () => {
      onLocked();
      let target;
      try {
        const decision = await decideCardConstruction(userHash, mode, { acceptedAfter });
        switch (decision.kind) {
          case 'proven': return 'accepted';
          case 'rejected': throw new BootstrapCardRejectedError(decision.reason);
          case 'blocked': throw new CardAuthoringBlockedError(decision.reason);
          case 'reuse-bootstrap': target = decision.operation; break;
          case 'author-bootstrap': {
            const { intentId, readyRow } = await storeCardIntentUnderLock(card, decision);
            target = { kind: 'intent', intentId, intent: readyRow };
            break;
          }
          default: throw new Error(`a bootstrap card cannot be decided as ${decision.kind}`);
        }
      } catch (e) {
        if (mode === 'import' && !(e instanceof BootstrapCardRejectedError)) throw new CardNotDurableError(e);
        throw e;
      }
      return this.#deliverBootstrapCard(userHash, target, signSkey, { deferDelivery, session, onStored });
    });
  }

  async #deliverBootstrapCard(userHash, target, signSkey, { deferDelivery, session = null, onStored = null }) {
    let outboxId = target.kind === 'stored' ? target.outboxId : null;
    if (outboxId) onStored?.(outboxId);
    try {
      if (target.kind === 'intent') {
        const handle = await signAndDispatchIntent(target.intentId, target.intent, signSkey, {
          bootstrap: true,
          ...(session ? { token: session } : {}),
          ...(onStored ? { onDurable: (id) => onStored(id) } : {}),
        });
        if (handle.phase === 'accepted') return 'accepted';
        outboxId = handle.outboxId;
        onStored?.(outboxId);
      }
      const verdict = deferDelivery
        ? await deliverStoredWrite(outboxId, userHash, signSkey)
        : await awaitServerAccepted(outboxId, userHash);
      if (verdict.kind === 'accepted') return 'accepted';
      if (verdict.kind === 'retrying') return 'deferred';
      throw new BootstrapCardRejectedError(verdict.kind === 'rejected' ? verdict.error : 'discarded');
    } catch (e) {
      if (e instanceof BootstrapCardRejectedError) throw e;
      if (e instanceof IngestError && e.permanent) throw new BootstrapCardRejectedError(e.message);
      if (!deferDelivery) throw e;
      console.warn('[EncryptionManagerPQ] bootstrap card is stored; its delivery is deferred to the next sign-in:', e?.message ?? e);
      return 'deferred';
    }
  }

  async #openAccountLocally(userHash, madeVault = null, recovery = null) {
    await this.#loadLocalUserCards();

    const identity = this.#localUserCards.find(i => i.user_hash === userHash);

    if (!identity) throw new Error(`User ${userHash} not found in local identities`);

    // A card may retain an old vault ID while its passkey still opens a vault
    // on this device. Check before connecting: the adapter creates an empty
    // row for an unknown ID, which would hide the surviving vault.
    const vaultEntry = identity.vaultId
      ? await this.#rawStore.get(`local-vault-${identity.vaultId}`)
      : null;
    const prfLock = await prfLockOf(identity.vaultId);
    const prfAccount = identity.vaultLock === 'prf' || !!prfLock;
    if (prfAccount && (!vaultEntry?.data || !prfLock)) throw new LocalVaultMissingError();
    const discoverVault = !prfAccount && (!vaultEntry?.accountID || !vaultEntry?.data);
    let vault;
    if (madeVault && madeVault.id === identity.vaultId) {
      vault = madeVault;
    } else if (prfAccount) {
      vault = await openPrfVault(identity.vaultId, prfLock, { recovery });
    } else if (discoverVault) {
      const vaultKeys = await this.#rawStore.keys();
      const [legacyCards, legacyCurrentVaultId] = await Promise.all([
        this.#rawStore.get('vaults-registry'),
        this.#rawStore.get('vault-id'),
      ]);
      const legacyVaultIds = new Set(Array.isArray(legacyCards)
        ? legacyCards.map(card => card.vaultId)
        : []);
      if (legacyCurrentVaultId) legacyVaultIds.add(legacyCurrentVaultId);
      const otherCardVaultIds = new Set(this.#localUserCards
        .filter(card => card.user_hash !== userHash)
        .map(card => card.vaultId));
      const candidateKeys = vaultKeys
        .filter(key => key.startsWith('local-vault-') &&
          key !== `local-vault-${identity.vaultId}` &&
          !otherCardVaultIds.has(key.slice('local-vault-'.length)) &&
          !legacyVaultIds.has(key.slice('local-vault-'.length)));
      const candidates = (await Promise.all(candidateKeys.map(async key => ({
        key,
        entry: await this.#rawStore.get(key),
        owner: await this.#rawStore.get(`pq-vault-owner-${key.slice('local-vault-'.length)}`),
        prf: await prfLockOf(key.slice('local-vault-'.length)),
      })))).filter(({ entry, owner, prf }) => entry?.accountID && entry?.data && !prf && (owner === userHash || owner == null));
      if (!candidates.length) throw new LocalVaultMissingError();
      try {
        vault = candidates.length === 1
          ? await openLegacyVault(candidates[0].key.slice('local-vault-'.length))
          : await discoverLegacyVault();
      } catch (e) {
        if (e?.message?.startsWith('No matching vault found in storage')) throw new LocalVaultMissingError();
        throw e;
      }
    } else {
      vault = await openLegacyVault(identity.vaultId);
    }

    let keys;
    try {
      keys = await this.#readVaultKeys(vault);
      const { signSkey } = keys;

      if (discoverVault) {
        const discoveredEntry = await this.#rawStore.get(`local-vault-${vault.id}`);
        if (!discoveredEntry?.accountID || !discoveredEntry?.data) throw new LocalVaultMissingError();
      }
      if (!(signSkey instanceof Uint8Array)) {
        if (discoverVault) throw new LocalVaultMissingError();
        throw new VaultKeyError('Failed to load secret key from vault');
      }

      // The card's vault ID is only a pointer: a stale or swapped one opens a
      // vault that holds another account's keys. Signing in on those keys would
      // sign this account's writes with a key its card does not carry, so the
      // binding is checked on every path, not only when the vault is discovered.
      if (!this.#signKeyMatchesIdentity(signSkey, identity)) throw new AccountPasskeyMismatchError();

      if (discoverVault) {
        identity.vaultId = vault.id;
        await this.#saveLocalUserCards();
        await this.#rawStore.set(`pq-vault-owner-${vault.id}`, userHash);
      } else if (!(await this.#rawStore.get(`pq-vault-owner-${vault.id}`))) {
        await this.#rawStore.set(`pq-vault-owner-${vault.id}`, userHash);
      }
    } catch (e) {
      keys?.signSkey?.fill?.(0);
      keys?.cryptSkey?.fill?.(0);
      await this.#lockUnlessCurrent(vault);
      throw e;
    }

    this.#currentVault = vault;
    this.#masterUserHash = userHash;
    this.#activeCard = null;
    this.#adoptKeys(userHash, keys);
    return identity;
  }

  // The account keys a vault holds, as the session keeps them: copies, which
  // leaving the identity wipes.
  async #readVaultKeys(vault) {
    return {
      signSkey: this.#normalizeKey(await vault.get('sign_skey')),
      cryptSkey: this.#normalizeKey(await vault.get('crypt_skey')),
      evmSkey: await vault.get('evm_skey'),
      contactSkey: await vault.get('contact_skey'),
      metaSeed: null,
    };
  }

  // `userHash`'s keys become the session's, opened for its bootstrap: the
  // stores seal for it from here, and #activateSession makes it the session.
  #adoptKeys(userHash, { signSkey, cryptSkey, evmSkey, contactSkey, metaSeed }) {
    this.#signSkey = signSkey;
    this.#cryptSkey = cryptSkey;
    this.#evmSkey = evmSkey;
    this.#contactSkey = contactSkey;
    this.#metaSeed = metaSeed;
    if (!(this.#cryptSkey instanceof Uint8Array)) {
      console.warn('Crypt key not found in vault, storage slots will not open');
    }
    this.#bootstrapUserHash = userHash;
  }

  #activateSession(userHash, identity) {
    this.#bootstrapUserHash = null;
    this.#currentUserHash = userHash;
    this.#leftIdentities.delete(userHash);
    this.#returnedAfterReload = false;
    this.#identityBeforeReload = null;
    this.#sessionEnded?.abort();
    this.#sessionEnded = new AbortController();

    setStorageJsonCodec({
      decrypt: (valueB64) => this.#decryptJson(valueB64),
      encrypt: (value) => this.#encryptJson(value),
    });

    console.log(`Logged in: ${identity.name} (${userHash})`);

    // Before the auth event: a listener may write as a derived identity at once.
    this.#dropNotes();
    holdSessionIdentities(userHash, (signer) => this.#derivedSigner(userHash, signer));
    // The notes identity is known from the start, never taken for a contact
    // (noteDialogs.ts). A device with no crypt key has no notes to know.
    try {
      this.#openNotes(userHash);
    } catch {
      // no notes on this device
    }
    this.#dispatchAuthChange();

    // Writes queued before a reload/crash can replay now that the signing key
    // is available again. Background: a slow drain must not delay login.
    this.#startOutboxDrain();
  }

  #dropNotes() {
    releaseSessionIdentities();
    this.#notes?.wipe();
    this.#notes = null;
  }

  // The account's notes, derived on first use. VaultLockedError unless
  // `userHash`'s session is open; a plain error on a device whose vault holds
  // no crypt key, which a write waits out like any failed attempt.
  #openNotes(userHash = this.#currentUserHash) {
    if (!userHash || this.#currentUserHash !== userHash || !(this.#signSkey instanceof Uint8Array)) {
      throw new VaultLockedError('notes need the account open on this device');
    }
    if (!(this.#cryptSkey instanceof Uint8Array)) {
      throw new Error('this device holds no crypt key of the account: its notes are not available here');
    }
    if (!this.#notes) {
      this.#notes = accountNotes({ signSkey: this.#signSkey, cryptSkey: this.#cryptSkey });
      // Never a contact of the account (noteDialogs.ts).
      markNoteIdentity(this.#notes.identity.userHash);
    }
    return this.#notes;
  }

  // Each key is a fresh copy the sender wipes after the request.
  #derivedSigner(userHash, signer) {
    if (signer.kind === 'persona') {
      return {
        userHash: this.#personaUserHash(userHash, signer.index),
        signingKey: async () => this.#withPersona(userHash, signer.index, (persona) => persona.signSkey.slice()),
      };
    }
    const notes = this.#openNotes(userHash);
    if (signer.kind === 'notes') {
      return { userHash: notes.identity.userHash, signingKey: async () => this.#openNotes(userHash).identity.signSkey.slice() };
    }
    return { userHash: notes.peerHash(signer.noteId), signingKey: async () => this.#openNotes(userHash).peerSignSkey(signer.noteId) };
  }

  /** The account's notes identity, or null while no account is open. */
  get notesUserHash() {
    try {
      return this.#openNotes().identity.userHash;
    } catch (e) {
      if (e instanceof VaultLockedError) return null;
      throw e;
    }
  }

  /** The peer of note `noteId`: the other side of the note's dialog. */
  notePeerHash(noteId) {
    return this.#openNotes().peerHash(noteId);
  }

  // The open account's notes as the SDK's note dialog contexts read them,
  // pinned to this session (sessionGuard.ts): every use opens them again, so
  // a context holds no key of its own. After logout or an account switch it
  // throws SessionFencedError, even once the same account signs in again: it
  // never reads wiped keys, another account's, or a later session's.
  // The session wipes its notes (#dropNotes); a context never does.
  #sessionNotes(step) {
    const account = this.#currentUserHash;
    this.#openNotes(account);
    const session = pinActiveSession(account, step);
    const open = () => {
      assertSessionUnchanged(session, step);
      return this.#openNotes(account);
    };
    return Object.freeze({
      get identity() { return open().identity; },
      peerHash: (noteId) => open().peerHash(noteId),
      peer: (noteId) => open().peer(noteId),
      peerSignSkey: (noteId) => open().peerSignSkey(noteId),
      wipe: () => {},
    });
  }

  /**
   * The dialog of note `noteId` for the open account (SDK noteDialog): the
   * same on every device of the account. VaultLockedError while no account is
   * open; usable only within the session it was made in, SessionFencedError
   * after it: a later session makes its own.
   * @returns {import('@buckitup/pq-client/noteDialog').NoteDialogContext}
   */
  noteDialog(noteId) {
    const ctx = noteDialogContext(this.#sessionNotes('noteDialog'), noteId);
    markNoteDialog(ctx.dialogHash, [ctx.authorHash, ctx.peerHash]);
    return ctx;
  }

  /**
   * The dialog with a note peer known only by its hash, from a `dialog_keys`
   * row of the notes identity: reading and deletion only, no note id. Bound
   * to the session as noteDialog is.
   * @returns {import('@buckitup/pq-client/noteDialog').NoteDialogContext}
   */
  recoveredNoteDialog(peerHash) {
    const ctx = recoveredNoteDialogContext(this.#sessionNotes('recoveredNoteDialog'), peerHash);
    markNoteDialog(ctx.dialogHash, [ctx.authorHash, ctx.peerHash]);
    return ctx;
  }

  /**
   * The notes of the open account (SDK noteDialogDirectory): the list's
   * `listed` notes with their dialogs, then the dialogs the notes identity
   * keeps that have no entry — recovered, unnamed — from `keyRows`, the
   * notes identity's `dialog_keys` rows as read. Each row is verified there
   * against the notes identity's key; one that is not is `ignored`. Bound to
   * the session as noteDialog is. Every dialog it names is marked a note's,
   * and so is the dialog of every row it verified, a deleted note's included.
   * @returns {import('@buckitup/pq-client/noteDialog').NoteDialogDirectory}
   */
  noteDirectory(listed, keyRows) {
    const notes = this.#sessionNotes('noteDirectory');
    const directory = noteDialogDirectory(notes, listed, keyRows);
    for (const entry of directory.entries) markNoteDialog(entry.dialogHash, [notes.identity.userHash, entry.peerHash]);
    // Every key row the SDK verified as the notes identity's names one of the
    // account's own note dialogs, a deleted one included: a finished deletion
    // is no entry (it is not recovered), but its peer is still the account's
    // identity, never a contact, and never shown as one after a reload.
    const ignored = new Set(directory.ignored);
    for (const row of keyRows) {
      if (!ignored.has(row)) markNoteDialog(row.dialog_hash, [notes.identity.userHash, row.peer_hash]);
    }
    return directory;
  }

  /** The card of a derived identity of the open account (sessionIdentities.ts): its signer, its user_hash, and the row signed for a timestamp. */
  // `name`: a persona's card carries the name the person gave it.
  derivedCard(given, { name = '' } = {}) {
    // A malformed signer stored with a queued write would be a corrupt record of the account's outbox.
    if (!isDerivedSigner(given)) throw new TypeError('derivedCard: not a derived signer');
    // A copy: the card stays the identity it was made for, whatever becomes of the caller's object.
    /** @type {import('@/lib/data/sessionIdentities').DerivedSigner} */
    const signer = given.kind === 'notes' ? { kind: 'notes' }
      : given.kind === 'persona' ? { kind: 'persona', index: given.index }
        : { kind: 'note-peer', noteId: given.noteId };
    const account = this.#currentUserHash;
    return {
      signer,
      userHash: this.#derivedSigner(account, signer).userHash,
      // Signed when asked, and only while its account is open.
      row: (ownerTimestamp) => {
        if (signer.kind === 'persona') {
          return this.#withPersona(account, signer.index, (persona) => signedUserCard({ ...persona, cardName: name }, ownerTimestamp, name));
        }
        const open = this.#openNotes(account);
        if (signer.kind === 'notes') return signedUserCard(open.identity, ownerTimestamp);
        const peer = open.peer(signer.noteId);
        try {
          return signedUserCard(peer, ownerTimestamp);
        } finally {
          wipeIdentity(peer);
        }
      },
    };
  }

  // Registration and import: open the account locally without activating it.
  // An active session of another account ends first — the stores can be
  // sealed for one account at a time. The outbox session is started for the
  // account (its card goes out through the outbox) without the general drain
  // or intent recovery, which wait for #activateSession.
  async #openForBootstrap(userHash, madeVault) {
    if (this.#currentUserHash !== null) await this.logout();
    this.#slotResolver = null;
    resetUserStorageCollection();
    const identity = await this.#openAccountLocally(userHash, madeVault);
    startLeaderElection(userHash, () => {});
    return identity;
  }

  async #abortBootstrap() {
    if (!this.#bootstrapUserHash || currentSessionUserHash() === this.#bootstrapUserHash) {
      stopDrainLoop();
      stopLeaderElection();
    }
    this.#signSkey?.fill?.(0);
    this.#cryptSkey?.fill?.(0);
    this.#signSkey = null;
    this.#cryptSkey = null;
    this.#evmSkey = null;
    this.#contactSkey = null;
    this.#metaSeed = null;
    this.#lockCurrentVault();
    this.#bootstrapUserHash = null;
    this.#dropNotes();
  }

  #lockCurrentVault() {
    if (isPrfVault(this.#currentVault)) this.#currentVault.lock();
    this.#currentVault = null;
    this.#masterUserHash = null;
    this.#leftIdentities.clear();
  }

  // Replays the durable outbox for the logged-in account: once right away,
  // again whenever connectivity returns, and whenever the page comes back
  // into view — a backgrounded tab or installed app has its timers frozen,
  // so a retry scheduled while it was hidden may not have run (a server's
  // 5xx backoff stands then; only connection backoffs end). The listeners
  // are bound to the account and dropped on logout — entries signed by
  // another user must not be replayed with this session's auth.
  #outboxOnlineListener = null;
  #outboxVisibleListener = null;
  #outboxWakeUnsubscribe = null;
  #outboxChangeUnsubscribe = null;
  /** Paces intent recovery for the account whose outbox drains (lib/data/intentRetry). */
  #intentRecovery = null;
  #intentRecoveryUser = null;
  #serverAnsweredUnsubscribe = null;
  #intentWaitingUnsubscribe = null;

  #signingKeyOf(userHash) {
    return async () => {
      if (this.#currentUserHash !== userHash || !(this.#signSkey instanceof Uint8Array)) {
        throw new VaultLockedError('the account\'s signing key is not open on this device');
      }
      return this.#signSkey;
    };
  }

  #recoverIntents(userHash) {
    if (this.#intentRecovery && this.#intentRecoveryUser === userHash) {
      this.#intentRecovery.trigger();
      return;
    }
    this.#runRecoveryPass(userHash).catch((e) =>
      console.warn('[EncryptionManagerPQ] intent recovery failed:', e)
    );
  }

  /** One recovery pass for the account; resolves to what it left waiting. */
  async #runRecoveryPass(userHash) {
    const signingKey = this.#signingKeyOf(userHash);
    const [{ materializeMessageIntent }, { materializeStorageIntent }] = await Promise.all([
      import('@/lib/data/messageIntent'),
      import('@/lib/data/storageIntent'),
    ]);
    return recoverIntents(userHash, signingKey, {
      materializeMessage: materializeMessageIntent,
      materializeStorage: materializeStorageIntent,
      applyContactAccess: async (entry) => this.#afterContactAccess(userHash, await applyContactAccessIntent(entry, this.#contactAccessSession(userHash))),
    });
  }

  #startOutboxDrain() {
    const userHash = this.#currentUserHash;
    if (!userHash || !this.#signSkey) return;
    const signSkey = this.#signingKeyOf(userHash);

    this.#stopOutboxDrain();
    // The notes identity's access on a gated server, asked for when it is refused.
    notesAccess().then(({ startNotesAccess }) => {
      if (this.#currentUserHash === userHash) startNotesAccess();
    }).catch((e) => console.warn('[EncryptionManagerPQ] notes access not started:', e));
    startLeaderElection(userHash, () => drainPendingWrites(userHash, signSkey));

    // An intent left waiting is retried on a timer and whenever the server
    // answers, not only on 'online' or a visible tab (lib/data/intentRetry).
    this.#intentRecovery = createRecoveryScheduler(() => this.#runRecoveryPass(userHash));
    this.#intentRecoveryUser = userHash;
    this.#serverAnsweredUnsubscribe = onServerAnswered(() => this.#intentRecovery?.serverAnswered());
    this.#intentWaitingUnsubscribe = onIntentWaiting((waitingUserHash) => {
      if (waitingUserHash === userHash) this.#intentRecovery?.intentWaiting();
    });

    this.#recoverIntents(userHash);
    drainPendingWrites(userHash, signSkey);

    this.#outboxOnlineListener = () => {
      resumePendingWrites(userHash, signSkey);
      this.#recoverIntents(userHash);
    };
    this.#outboxVisibleListener = () => {
      if (document.visibilityState !== 'visible') return;
      resumePendingWrites(userHash, signSkey);
      this.#recoverIntents(userHash);
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.#outboxOnlineListener);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.#outboxVisibleListener);
    }
    this.#outboxChangeUnsubscribe = onOutboxChange((changedUserHash) => {
      if (changedUserHash === userHash && this.#contactAccessRetry) this.#hurryContactAccessRetry(userHash);
    });
    this.#outboxWakeUnsubscribe = onOutboxWake((wokenUserHash) => {
      if (wokenUserHash === userHash) {
        drainPendingWrites(userHash, signSkey);
        this.#recoverIntents(userHash);
      }
    });
  }

  #stopOutboxDrain() {
    stopDrainLoop();
    notesAccess().then(({ stopNotesAccess }) => stopNotesAccess()).catch(() => {});
    stopLeaderElection();
    if (this.#outboxOnlineListener && typeof window !== 'undefined') {
      window.removeEventListener('online', this.#outboxOnlineListener);
    }
    if (this.#outboxVisibleListener && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.#outboxVisibleListener);
    }
    this.#outboxOnlineListener = null;
    this.#outboxVisibleListener = null;
    this.#outboxWakeUnsubscribe?.();
    this.#outboxWakeUnsubscribe = null;
    this.#outboxChangeUnsubscribe?.();
    this.#outboxChangeUnsubscribe = null;
    this.#serverAnsweredUnsubscribe?.();
    this.#serverAnsweredUnsubscribe = null;
    this.#intentWaitingUnsubscribe?.();
    this.#intentWaitingUnsubscribe = null;
    this.#intentRecovery?.stop();
    this.#intentRecovery = null;
    this.#intentRecoveryUser = null;
    clearTimeout(this.#contactAccessRetry);
    this.#contactAccessRetry = null;
  }

  async #clearAccountReadCache() {
    await clearReadCache({ keep: ['user_cards'] }).catch((e) => console.warn('[EncryptionManagerPQ] read-cache clear failed:', e));
    await clearDialogCache();
  }

  async logout() {
    this.#sessionEpoch++;
    // A tab that never opened an account keeps the mark: it is the reload the
    // mark is for, and its sign-in shows it.
    if (this.#masterUserHash) forgetIdentityActive();
    await this.#endActiveSession();
    this.#loginPasskeyFlags = null;
    this.#lockCurrentVault();
    console.log('Logged out — secret key wiped');
    this.#dispatchAuthChange();
  }

  // Ends the active identity's session as logout does, but leaves the
  // master's vault open: the outbox drain, notes, storage codec, slot
  // resolver, read sessions, relay credentials, gate and read cache of the
  // identity go, and its keys are wiped.
  async #endActiveSession() {
    const hadActiveAccount = this.#currentUserHash !== null;
    this.#sessionEnded?.abort();
    this.#sessionEnded = null;
    this.#stopOutboxDrain();
    this.#dropNotes();
    setStorageJsonCodec(null);
    this.#wipeSessionKeys();
    this.#currentUserHash = null;
    this.#bootstrapUserHash = null;
    this.#activeCard = null;
    // Slot addresses and the storage shape belong to the account that just
    // left; carrying either into the next login would point at its rows.
    this.#slotResolver = null;
    resetUserStorageCollection();
    clearSessions();
    clearRelayCredentials();
    resetGate();
    forgetPeerGalleryReads();
    (await import('@/lib/data/localCrypto')).clearLocalStorageKey();

    if (hadActiveAccount) await this.#clearAccountReadCache();
  }

  #wipeSessionKeys() {
    this.#signSkey?.fill?.(0);
    this.#cryptSkey?.fill?.(0);
    this.#signSkey = null;
    this.#cryptSkey = null;
    this.#evmSkey = null;
    this.#contactSkey = null;
    this.#metaSeed = null;
  }

  // ---------- identities of the person's set ----------
  //
  // task-subaccounts-client.md § Activating an identity: the session becomes
  // another identity's, as a sign-in to it alone would, while the master's
  // vault stays open; returning to the master reads its keys from that vault.
  // Neither asks for a passkey.

  /**
   * Makes `identity` (its card) the active identity, with `keys` as a backup
   * carries them (exportBackup). The keys are checked before the active
   * session ends; once it has, a failure returns to the master. Resolves to
   * the identity's card.
   */
  activateIdentity({ identity, keys }) {
    return this.#serialized(() => this.#activateIdentity(identity, keys));
  }

  /** Makes the master the active identity again; resolves to its card. */
  returnToMaster() {
    return this.#serialized(() => this.#returnToMaster());
  }

  #serialized(run) {
    const next = this.#transition.then(run, run);
    this.#transition = next.catch(() => {});
    return next;
  }

  async #activateIdentity(given, keys) {
    const vault = this.#currentVault;
    const master = this.#masterUserHash;
    if (!vault || !master || !this.isAuth) throw new Error('Sign in to your account before switching identities.');
    if (given?.user_hash === master) return this.#returnToMaster();
    if (given?.user_hash === this.#currentUserHash) return { ...this.#activeCard };
    // A card, not a local account: no vault of its own on this device.
    const card = { ...given };
    delete card.vaultId;
    delete card.vaultLock;
    const opened = identityKeysOf({ identity: card, keys });
    const userHash = card.user_hash;
    const ours = this.#switchFence(vault);
    try {
      await this.#leaveActiveIdentity(ours);
      if (!ours()) throw new SessionFencedError('The account was closed or signed in again while the identity was opening.');
    } catch (e) {
      opened.signSkey.fill(0);
      opened.cryptSkey.fill(0);
      throw e;
    }
    try {
      this.#activeCard = card;
      this.#adoptKeys(userHash, opened);
      startLeaderElection(userHash, () => {});
      // The card check of sign-in: an identity new to this server publishes
      // its card here before anything is written as it.
      const published = await this.#passBootstrapCard(userHash, { mode: 'sign-in', card, deferDelivery: true });
      if (!ours()) throw new SessionFencedError('The account was closed or signed in again while the identity was opening.');
      if (published === 'deferred') throw new LoginDeferredError(userHash);
    } catch (e) {
      if (this.#bootstrapUserHash === userHash) {
        stopDrainLoop();
        stopLeaderElection();
        this.#wipeSessionKeys();
        this.#bootstrapUserHash = null;
        this.#activeCard = null;
      }
      // A logout or sign-in since owns the session now: nothing here touches it.
      if (ours() && this.#currentUserHash === null) {
        try {
          await this.#openMaster(vault, master, ours);
        } catch (back) {
          console.warn('[EncryptionManagerPQ] the master account could not be opened again:', back);
          if (ours()) await this.logout();
        }
      }
      throw e;
    }
    this.#activateSession(userHash, card);
    markIdentityActive(master, userHash);
    return { ...card };
  }

  async #returnToMaster() {
    const vault = this.#currentVault;
    const master = this.#masterUserHash;
    if (!vault || !master) throw new Error('Sign in to your account first.');
    if (this.#currentUserHash === master) return { ...this.#activeIdentityCard() };
    const ours = this.#switchFence(vault);
    await this.#leaveActiveIdentity(ours);
    try {
      return { ...(await this.#openMaster(vault, master, ours)) };
    } catch (e) {
      if (ours()) await this.logout();
      throw e;
    }
  }

  // Whether the session a switch started from is still the one open: the
  // same vault, and no logout or sign-in since. A vault opened again can be
  // the same object, so the vault alone does not tell.
  #switchFence(vault) {
    const epoch = this.#sessionEpoch;
    return () => this.#sessionEpoch === epoch && this.#currentVault === vault;
  }

  // The master's session again, its keys read from its open vault.
  async #openMaster(vault, master, ours) {
    const identity = this.#localUserCards.find((card) => card.user_hash === master);
    if (!identity) throw new Error(`User ${master} not found in local identities`);
    const keys = await this.#readVaultKeys(vault);
    if (!ours() || this.#currentUserHash !== null || !this.#signKeyMatchesIdentity(keys.signSkey, identity)) {
      keys.signSkey?.fill?.(0);
      keys.cryptSkey?.fill?.(0);
      throw new SessionFencedError('The account changed while it was being opened again.');
    }
    this.#adoptKeys(master, keys);
    this.#activateSession(master, identity);
    forgetIdentityActive();
    return identity;
  }

  // Counts what the leaving identity has not sent while its stores still
  // open, for the switcher, then ends its session.
  // `ours` (#switchFence) is checked once the count is in: a login or logout
  // meanwhile owns the session, and the switch leaves it, and the switcher,
  // as they are.
  async #leaveActiveIdentity(ours) {
    const leaving = this.#currentUserHash;
    if (leaving) {
      let pendingWrites = null;
      try {
        pendingWrites = await this.#unsentWriteCount(leaving);
      } catch (e) {
        console.warn('[EncryptionManagerPQ] the unsent writes could not be counted:', e);
      }
      if (!ours()) throw new SessionFencedError('The account was closed or signed in again while the switch was leaving it.');
      this.#leftIdentities.set(leaving, {
        userHash: leaving,
        name: this.#activeIdentityCard()?.name ?? '',
        master: leaving === this.#masterUserHash,
        pendingWrites,
      });
    }
    await this.#endActiveSession();
    this.#dispatchAuthChange();
  }

  /** The writes of the active identity not yet sent: outbox entries, and intents not in the outbox yet. */
  async unsentWriteCount() {
    const owner = this.#currentUserHash;
    return owner ? this.#unsentWriteCount(owner) : 0;
  }

  // ---------- personas (task-subaccounts-client.md § Personas) ----------
  //
  // Derived from the master's keys and an index, and listed in its
  // `personas` slot. No persona key is kept: each use derives what it needs
  // and wipes it. The slot is written, and a new persona's card published,
  // only while the master is the active identity.

  // The personas of `account`, the open session's, derived from its keys.
  #withPersonaFamily(account, use) {
    if (!account || this.#currentUserHash !== account || !(this.#signSkey instanceof Uint8Array) || !(this.#cryptSkey instanceof Uint8Array)) {
      throw new VaultLockedError('a persona needs its account open on this device');
    }
    const family = accountPersonas({ signSkey: this.#signSkey, cryptSkey: this.#cryptSkey });
    try {
      return use(family);
    } finally {
      family.wipe();
    }
  }

  #personaUserHash(account, index) {
    return this.#withPersonaFamily(account, (family) => family.userHash(index));
  }

  #withPersona(account, index, use) {
    return this.#withPersonaFamily(account, (family) => {
      const persona = family.persona(index);
      try {
        return use(persona);
      } finally {
        wipePersona(persona);
      }
    });
  }

  // The master's open session for a persona operation, and its fence.
  #masterPersonaSession(step) {
    const owner = this.#currentUserHash;
    if (!owner || owner !== this.#masterUserHash || !this.#signSkey || !this.#cryptSkey) {
      throw new Error('Personas and added accounts are managed from the account your passkey opens. Return to it first.');
    }
    return { owner, assertCurrent: this.#sessionFence(step) };
  }

  // One persona change at a time for an account: in this tab, and across tabs where the browser has locks.
  #personaChain = Promise.resolve();

  #personaWork(owner, run) {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    const locked = () => (locks ? locks.request(`personas:${owner}`, run) : run());
    const next = this.#personaChain.then(locked, locked);
    this.#personaChain = next.catch(() => {});
    return next;
  }

  /** The user_hash of the open master's persona `index`. */
  personaUserHash(index) {
    const { owner } = this.#masterPersonaSession('persona');
    return this.#personaUserHash(owner, index);
  }

  /**
   * The master's `personas` slot as this device can prove it: `found` with
   * its entries, `absent` only when its absence is proven, `unavailable`
   * when it is not.
   */
  async readPersonasSlot() {
    const { owner, assertCurrent } = this.#masterPersonaSession('personas slot');
    const slot = await this.#readProvenSlotJson(PERSONAS_SLOT, owner, assertCurrent);
    return slot.kind === 'found' ? { kind: 'found', entries: entriesOf(slot.value) } : slot;
  }

  // Named slot `name` of `owner` as this device can prove it (#provenSlotRow):
  // `found` with its decrypted value, `absent` only when proven, `unavailable`
  // otherwise. A record that does not decrypt or is malformed throws.
  async #readProvenSlotJson(name, owner, assertCurrent) {
    const address = await this.#provenSlotAddress(name, owner, assertCurrent);
    if (address.kind === 'unavailable') return { kind: 'unavailable', reason: address.reason };
    if (address.kind === 'undecryptable' || address.kind === 'invalid') {
      throw new Error(`The ${name} slot cannot be read (${address.reason ?? 'it does not decrypt'}); nothing was changed`, { cause: address.error });
    }
    if (address.kind === 'none') return { kind: 'absent' };
    const slot = await this.#provenSlotRow(owner, address.uuid, assertCurrent);
    if (slot.state === 'unavailable') return { kind: 'unavailable', reason: `the ${name} slot: ${slot.reason}` };
    if (slot.state === 'absent') return { kind: 'absent' };
    const value = await this.#decryptJson(slot.row.value_b64);
    assertCurrent();
    return { kind: 'found', value };
  }

  /**
   * Creates a persona named `name`: at the lowest index free in both the
   * slot and the server's cards, its card published through the owner check
   * derived cards pass, then its entry saved in the slot. Online only. A
   * creation stopped part way is finished by the next call, which then
   * returns that persona (`resumed`) instead of making another. Resolves with
   * `card`: 'published', or 'awaiting' while it waits in the outbox (for the
   * server's owner, say).
   */
  createPersona(name) {
    const label = String(name ?? '').trim();
    if (!label) throw new Error('A persona needs a name.');
    const { owner, assertCurrent } = this.#masterPersonaSession('persona creation');
    return this.#personaWork(owner, () => this.#createPersona(owner, label, assertCurrent));
  }

  #pendingPersonaKey(owner) {
    return `pending-persona|${owner}`;
  }

  async #createPersona(owner, name, assertCurrent) {
    const pending = (await kvGet(this.#pendingPersonaKey(owner))) ?? null;
    assertCurrent();
    if (pending) return { ...(await this.#runPersonaCreation(owner, pending, assertCurrent)), resumed: true };
    const start = { name, created_at: Math.floor(Date.now() / 1000) };
    return { ...(await this.#runPersonaCreation(owner, start, assertCurrent)), resumed: false };
  }

  // Runs a creation until the server's verified card shows whose its index
  // is. Its marker stays until then: a creation that waits in the outbox, for
  // the server's owner say, or that stops part way, is taken up again by the
  // next creation or list read. Only a card shown to be this creation's makes
  // a slot entry; an index another device claimed stays that device's
  // persona, and this creation goes on, under its own name, at a free index.
  async #runPersonaCreation(owner, start, assertCurrent) {
    const pendingKey = this.#pendingPersonaKey(owner);
    const slot = await this.readPersonasSlot();
    assertCurrent();
    if (slot.kind === 'unavailable') throw new PersonaReadUnavailableError('the personas list', slot.reason);
    const skipped = new Set(slot.kind === 'found' ? slot.entries.keys() : []);
    const userHashOf = (index) => this.#personaUserHash(owner, index);
    let pending = start.row ? start : null;
    for (let attempt = 0; attempt < MAX_PERSONA_CLAIMS; attempt++) {
      if (!pending) {
        const index = await lowestFreeIndex(skipped, userHashOf, readServerCard);
        assertCurrent();
        const row = this.derivedCard({ kind: 'persona', index }, { name: start.name }).row(nextOwnerTimestamp());
        pending = { index, name: start.name, created_at: start.created_at, row };
        // Replaces a marker for an index lost to another device: until here, that one stood.
        await kvSet(pendingKey, pending, owner);
        assertCurrent();
      }
      const claim = await this.#claimPersonaCard(owner, pending, assertCurrent);
      const made = { index: pending.index, userHash: pending.row.user_hash, name: pending.name, created_at: pending.created_at };
      if (claim === 'taken') {
        skipped.add(pending.index);
        pending = null;
        continue;
      }
      if (claim === 'awaiting') return { ...made, card: 'awaiting', slot: 'pending' };
      const saved = await this.saveSlotJson(PERSONAS_SLOT, personasPatch({ [made.index]: { name: made.name, created_at: made.created_at } }));
      assertCurrent();
      await kvDelete(pendingKey);
      return { ...made, card: 'published', slot: saved.status };
    }
    throw new Error('No free persona index could be claimed; try again.');
  }

  // Whether the card the pending creation signed is the server's: 'ours'
  // once the server holds it, verified; 'taken' when it holds any other row
  // for the index, and then this creation's queued card is dropped;
  // 'awaiting' while it holds none and ours waits in the outbox.
  async #claimPersonaCard(owner, pending, assertCurrent) {
    const signer = { kind: 'persona', index: pending.index };
    const userHash = pending.row.user_hash;
    const dropQueued = async () => {
      for (const entry of await pendingCardWrites(owner, userHash)) await discardEntry(entry.id);
    };
    const onServer = async () => {
      const card = await readServerCard(userHash);
      assertCurrent();
      if (card.kind === 'unavailable') throw new PersonaReadUnavailableError(`the card of persona ${pending.index}`, card.error);
      if (card.kind === 'absent') return 'absent';
      if (card.verified && sameBinary(card.row.sign_b64, pending.row.sign_b64)) return 'ours';
      await dropQueued();
      return 'taken';
    };
    const before = await onServer();
    if (before !== 'absent') return before;
    if ((await pendingCardWrites(owner, userHash)).length) return 'awaiting';
    assertCurrent();
    const handle = await sendMutationsAndAwaitShape(
      [rowMutation('user_cards', pending.row, 'insert')],
      this.#signingKeyOf(owner),
      { signer },
    );
    if (handle.held) {
      // Held for the server's owner, or for a conflict: the server says whose card it holds, if any.
      const now = await onServer();
      return now === 'absent' ? 'awaiting' : now;
    }
    const outcome = await handle.acceptance;
    assertCurrent();
    if (outcome.kind !== 'accepted') throw new Error(`The persona's card was not accepted: ${outcome.kind === 'rejected' ? outcome.error : outcome.kind}`);
    const after = await onServer();
    if (after === 'absent') throw new PersonaReadUnavailableError(`the card of persona ${pending.index}, accepted and not shown yet`);
    return after;
  }

  /** Renames persona `index`: its public card and its slot entry, card first. */
  renamePersona(index, name) {
    const label = String(name ?? '').trim();
    if (!label) throw new Error('A persona needs a name.');
    const { owner, assertCurrent } = this.#masterPersonaSession('persona rename');
    return this.#personaWork(owner, async () => {
      const entry = await this.#listedPersona(index, assertCurrent);
      const signer = { kind: 'persona', index };
      const handle = await sendMutationsAndAwaitShape(
        [rowMutation('user_cards', this.derivedCard(signer, { name: label }).row(nextOwnerTimestamp()), 'update')],
        this.#signingKeyOf(owner),
        { signer },
      );
      if (!handle.held) {
        const outcome = await handle.acceptance;
        if (outcome.kind !== 'accepted') throw new Error(`The persona's new name was not accepted: ${outcome.kind === 'rejected' ? outcome.error : outcome.kind}`);
      }
      assertCurrent();
      await this.saveSlotJson(PERSONAS_SLOT, personasPatch({ [index]: { ...entry, name: label } }));
      assertCurrent();
      return { index, ...entry, name: label, card: handle.held ? 'awaiting' : 'published' };
    });
  }

  /** Hides persona `index` from the switcher, or shows it again; its index stays taken. */
  setPersonaHidden(index, hidden) {
    const { owner, assertCurrent } = this.#masterPersonaSession('persona visibility');
    return this.#personaWork(owner, async () => {
      const entry = await this.#listedPersona(index, assertCurrent);
      const next = { name: entry.name, created_at: entry.created_at, ...(hidden ? { hidden: true } : {}) };
      await this.saveSlotJson(PERSONAS_SLOT, personasPatch({ [index]: next }));
      assertCurrent();
      return { index, ...next };
    });
  }

  async #listedPersona(index, assertCurrent) {
    const slot = await this.readPersonasSlot();
    assertCurrent();
    if (slot.kind === 'unavailable') throw new PersonaReadUnavailableError('the personas list', slot.reason);
    const entry = slot.kind === 'found' ? slot.entries.get(index) : undefined;
    if (!entry) throw new Error(`Persona ${index} is not in the list.`);
    return entry;
  }

  /**
   * The master's personas: its slot's entries, or, when the slot is proven
   * absent, those its cards give back (scanPersonaCards). A scan that ends
   * on the absences writes what it found to the slot; one a read cut short
   * writes nothing and says so (`complete: false`). A creation still pending
   * is taken up first (#runPersonaCreation); while it waits, it is returned
   * as `pending`, not listed.
   */
  loadPersonas() {
    const { owner, assertCurrent } = this.#masterPersonaSession('personas');
    return this.#personaWork(owner, async () => {
      const pending = await this.#settlePendingPersona(owner, assertCurrent);
      const slot = await this.readPersonasSlot();
      assertCurrent();
      if (slot.kind === 'unavailable') return { state: 'unavailable', reason: slot.reason, personas: [], pending };
      const userHashOf = (index) => this.#personaUserHash(owner, index);
      const listed = (entries) => [...entries].map(([index, entry]) => ({ index, userHash: userHashOf(index), ...entry }));
      if (slot.kind === 'found') return { state: 'listed', personas: listed(slot.entries), pending };
      const scan = await scanPersonaCards(userHashOf, readServerCard);
      assertCurrent();
      const at = Math.floor(Date.now() / 1000);
      const entries = new Map([...scan.found].map(([index, name]) => [index, { name, created_at: at }]));
      if (scan.complete && entries.size) {
        await this.saveSlotJson(PERSONAS_SLOT, personasPatch(Object.fromEntries(entries)));
        assertCurrent();
      }
      return { state: scan.complete ? 'recovered' : 'incomplete', personas: listed(entries), pending };
    });
  }

  // The creation still pending, if any, taken up: null once it is done (or
  // there was none), else what it is waiting with. One the server cannot be
  // asked about now stays as it is, for the next read.
  async #settlePendingPersona(owner, assertCurrent) {
    const pending = (await kvGet(this.#pendingPersonaKey(owner))) ?? null;
    assertCurrent();
    if (!pending) return null;
    try {
      const made = await this.#runPersonaCreation(owner, pending, assertCurrent);
      return made.card === 'awaiting' ? made : null;
    } catch (e) {
      if (!(e instanceof PersonaReadUnavailableError)) throw e;
      return { index: pending.index, userHash: pending.row.user_hash, name: pending.name, created_at: pending.created_at, card: 'unconfirmed' };
    }
  }

  /**
   * Makes the master's persona `index` the active identity (activateIdentity),
   * from whichever identity is active: its keys are derived from the master's
   * open vault. Its card must be on the server already — activation would
   * otherwise publish it as the persona itself, past the owner check.
   */
  activatePersona(index, name) {
    return this.#serialized(async () => {
      const vault = this.#currentVault;
      const master = this.#masterUserHash;
      if (!vault || !master || !this.isAuth) throw new Error('Sign in to your account before switching identities.');
      // Pinned before the first read: a login or logout while the vault or
      // the server is read leaves this switch nothing to act on.
      const ours = this.#switchFence(vault);
      const stillOurs = () => {
        if (!ours() || this.#masterUserHash !== master) throw new SessionFencedError('The account was closed or signed in again while the persona was opening.');
      };
      const masterCard = this.#localUserCards.find((card) => card.user_hash === master);
      const parent = await this.#readVaultKeys(vault);
      try {
        stillOurs();
        if (!masterCard || !this.#signKeyMatchesIdentity(parent.signSkey, masterCard)) throw new SessionFencedError('The account changed while the persona was opening.');
        const persona = derivePersona({ signSkey: parent.signSkey, cryptSkey: parent.cryptSkey }, index);
        try {
          const identity = { ...cardKeyFields(persona), name: String(name ?? '') };
          const card = await readServerCard(identity.user_hash);
          stillOurs();
          if (card.kind === 'unavailable') throw new PersonaReadUnavailableError(`the card of persona ${index}`, card.error);
          if (card.kind !== 'found' || !card.verified) throw new PersonaCardPendingError();
          // No await between this check and the activation, which pins the session again itself.
          stillOurs();
          return await this.#activateIdentity(identity, {
            sign_skey: arrayToBase64(persona.signSkey),
            crypt_skey: arrayToBase64(persona.cryptSkey),
            contact_skey: bytesToHex(persona.contactSkey),
            evm_skey: bytesToHex(persona.evmSkey),
            meta_seed: bytesToHex(persona.metaSeed),
          });
        } finally {
          wipePersona(persona);
        }
      } finally {
        parent.signSkey?.fill?.(0);
        parent.cryptSkey?.fill?.(0);
      }
    });
  }

  // ---------- keyring (task-subaccounts-client.md § Added accounts: the keyring) ----------
  //
  // The full keys of accounts added to the master, in its encrypted `keyring`
  // slot, one entry per user_hash. Every source goes through addToKeyring and
  // its one check (lib/keyring checkAccount), which every read makes again.
  // Keys leave the slot only to activate an account; the switcher gets
  // KeyringViews, which hold none. The slot is written only while the master
  // is active, and an added account's own vault and passkey are never touched.

  /** The master's added accounts as the switcher shows them: no keys; a damaged one says why. */
  listKeyring() {
    const { owner, assertCurrent } = this.#masterPersonaSession('keyring');
    return this.#personaWork(owner, async () => {
      const slot = await this.#readProvenSlotJson(KEYRING_SLOT, owner, assertCurrent);
      if (slot.kind === 'unavailable') return { state: 'unavailable', reason: slot.reason, accounts: [] };
      return { state: 'listed', accounts: slot.kind === 'found' ? readKeyring(slot.value).views : [] };
    });
  }

  /**
   * Adds an account (`{ identity, keys }` as a backup carries it) to the
   * master's keyring, after checkAccount. Refused for the master itself, an
   * account already in the keyring (a damaged entry may be added again), and
   * one of the master's personas. `server`: the account's own server, the
   * app's when empty. Resolves once the entry is durable on this device.
   */
  addToKeyring(contents, opts = {}) {
    return this.#addToKeyring(contents, opts, this.#masterPersonaSession('keyring'));
  }

  /**
   * An addition from a source that takes time to read (a backup file: picked,
   * its password typed, decrypted), bound now to the master's open session.
   * Its `add` goes through addToKeyring in that session, and is refused —
   * nothing written — once a logout, a switch, or a sign-in again even to the
   * same master has ended it.
   */
  beginKeyringImport() {
    const session = this.#masterPersonaSession('keyring');
    return {
      add: async (contents, opts = {}) => {
        session.assertCurrent();
        return this.#addToKeyring(contents, opts, session);
      },
    };
  }

  // `session`: the master's open session the addition belongs to (#masterPersonaSession),
  // pinned by the caller before anything it awaited.
  #addToKeyring({ identity, keys }, { server = '', label = '' }, { owner, assertCurrent }) {
    const check = checkAccount({ identity: identity ?? {}, keys: keys ?? {} });
    if (!check.ok) return Promise.reject(new KeyringRefusedError('damaged', `This account cannot be added: ${check.reason}`));
    const card = cardOf(identity ?? {});
    const accountKeys = keysOf(keys ?? {});
    if (card.user_hash === owner) return Promise.reject(new KeyringRefusedError('master', 'This is the account your passkey opens: it cannot be added to itself.'));
    let origin;
    try {
      origin = serverOrigin(server);
    } catch (e) {
      return Promise.reject(new KeyringRefusedError('damaged', `The server address is not one: ${e.message}`));
    }
    return this.#personaWork(owner, async () => {
      const slot = await this.#readProvenSlotJson(KEYRING_SLOT, owner, assertCurrent);
      if (slot.kind === 'unavailable') throw new KeyringRefusedError('unavailable', 'The added accounts cannot be read now, so nothing was added. Try again when you are online.');
      const existing = slot.kind === 'found' ? readKeyring(slot.value).entries.get(card.user_hash) : undefined;
      if (existing) return this.#takeGuardianSeed(existing, card, accountKeys, assertCurrent);
      // The owner's own personas, read in the session the addition belongs to.
      const personas = await this.#readProvenSlotJson(PERSONAS_SLOT, owner, assertCurrent);
      if (personas.kind === 'unavailable') throw new KeyringRefusedError('unavailable', 'Your personas cannot be read now, so nothing was added. Try again when you are online.');
      if (personas.kind === 'found' && [...entriesOf(personas.value).keys()].some((index) => this.#personaUserHash(owner, index) === card.user_hash)) {
        throw new KeyringRefusedError('duplicate', 'This account is one of your personas.');
      }
      const entry = {
        label: String(label ?? '').trim() || card.name || 'Added account',
        server: origin,
        card,
        keys: accountKeys,
        added_at: Math.floor(Date.now() / 1000),
      };
      const saved = await this.saveSlotJson(KEYRING_SLOT, keyringPatch({ [card.user_hash]: entry }));
      assertCurrent();
      return {
        userHash: card.user_hash, label: entry.label, name: card.name, server: origin, added_at: entry.added_at,
        ...(check.noGuardianKeys ? { noGuardianKeys: true } : {}),
        slot: saved.status,
      };
    });
  }

  // An account already in the keyring is added once. The one thing a later
  // backup of it may bring is the guardian seed its entry was added without:
  // the same account, the same keys and card, now with its seed. The entry
  // keeps its label, server and time; a seed it has is never replaced, and
  // none is ever made.
  async #takeGuardianSeed(existing, card, keys, assertCurrent) {
    if (existing.keys.meta_seed) {
      if (keys.meta_seed && keys.meta_seed !== existing.keys.meta_seed) {
        throw new KeyringRefusedError('duplicate', 'This account is already added with its guardian seed; a seed is never replaced.');
      }
      throw new KeyringRefusedError('duplicate', 'This account is already added.');
    }
    if (!keys.meta_seed) throw new KeyringRefusedError('duplicate', 'This account is already added.');
    const sameKeys = ['sign_skey', 'crypt_skey', 'evm_skey', 'contact_skey'].every((name) => keys[name] === existing.keys[name]);
    const sameCard = Object.keys(existing.card).every((field) => field === 'name' || card[field] === existing.card[field]);
    if (!sameKeys || !sameCard) {
      throw new KeyringRefusedError('duplicate', 'This account is already added, with other keys than this backup carries; nothing was changed.');
    }
    const entry = { ...existing, keys: { ...existing.keys, meta_seed: keys.meta_seed } };
    const saved = await this.saveSlotJson(KEYRING_SLOT, keyringPatch({ [existing.card.user_hash]: entry }));
    assertCurrent();
    return {
      userHash: existing.card.user_hash, label: existing.label, name: existing.card.name, server: existing.server, added_at: existing.added_at,
      slot: saved.status,
    };
  }

  /**
   * Adds another account of this device to the master's keyring: its own
   * vault is opened with its own passkey, read, and locked again — nothing of
   * it changes — and what it holds goes through addToKeyring. The whole
   * addition belongs to the master's session it began in: a logout, or a
   * sign-in again even to the same master, while the vault opens ends it
   * before anything is written.
   */
  addLocalAccount(userHash, { label = '' } = {}) {
    const session = this.#masterPersonaSession('keyring');
    return this.#readLocalAccount(userHash, session).then((contents) => {
      session.assertCurrent();
      return this.#addToKeyring(contents, { label }, session);
    });
  }

  // Another account on this device, as a backup of it carries it, read for `session`.
  async #readLocalAccount(userHash, { owner, assertCurrent }) {
    if (userHash === owner) throw new KeyringRefusedError('master', 'This is the account your passkey opens: it cannot be added to itself.');
    await this.#loadLocalUserCards();
    assertCurrent();
    const card = this.#localUserCards.find((entry) => entry.user_hash === userHash);
    if (!card) throw new Error(`User ${userHash} not found in local identities`);
    if (!(await this.#holdsVault(card))) throw new LocalVaultMissingError();
    assertCurrent();
    const vault = await this.#openVault(card.vaultId, card.vaultLock);
    try {
      assertCurrent();
      const keys = await this.#readVaultKeys(vault);
      try {
        assertCurrent();
        if (!(keys.signSkey instanceof Uint8Array) || !this.#signKeyMatchesIdentity(keys.signSkey, card)) throw new AccountPasskeyMismatchError();
        const metaSeed = (await vault.get('meta_seed')) ?? null;
        assertCurrent();
        return {
          identity: cardOf(card),
          keys: {
            sign_skey: arrayToBase64(keys.signSkey),
            crypt_skey: arrayToBase64(keys.cryptSkey),
            evm_skey: keys.evmSkey,
            contact_skey: keys.contactSkey,
            ...(metaSeed ? { meta_seed: metaSeed } : {}),
          },
        };
      } finally {
        keys.signSkey?.fill?.(0);
        keys.cryptSkey?.fill?.(0);
      }
    } finally {
      await this.#lockUnlessCurrent(vault);
    }
  }

  /**
   * Makes added account `userHash` the active identity (activateIdentity),
   * with its keys read from the keyring as the master: from another identity
   * the switch passes through the master first. A damaged entry is refused,
   * as is one no longer in the keyring.
   */
  activateKeyringAccount(userHash) {
    return this.#serialized(async () => {
      const vault = this.#currentVault;
      const master = this.#masterUserHash;
      if (!vault || !master || !this.isAuth) throw new Error('Sign in to your account before switching identities.');
      if (this.#currentUserHash === userHash) return { ...this.#activeCard };
      if (this.#currentUserHash !== master) await this.#returnToMaster();
      const { owner, assertCurrent } = this.#masterPersonaSession('keyring');
      const slot = await this.#readProvenSlotJson(KEYRING_SLOT, owner, assertCurrent);
      if (slot.kind === 'unavailable') throw new KeyringRefusedError('unavailable', 'The added accounts cannot be read now. Try again when you are online.');
      const { entries, views } = readKeyring(slot.kind === 'found' ? slot.value : null);
      const entry = entries.get(userHash);
      if (!entry) {
        const damaged = views.find((view) => view.userHash === userHash)?.damaged;
        throw damaged
          ? new KeyringRefusedError('damaged', `This account cannot be opened: ${damaged} Add it again.`)
          : new KeyringRefusedError('unavailable', 'This account is not among the added accounts.');
      }
      return this.#activateIdentity(entry.card, entry.keys);
    });
  }

  // ---------- the person's set (task-subaccounts-client.md § The person's set) ----------
  //
  // Read while the master is active: its own slots through its session, those
  // of every account reached through a keyring under that account's keys, in
  // a read context of the walk's own (#readAccountSlots) that keeps no
  // subscription, no session and no key past the walk (lib/identitySet).

  /** Lists the master's set: SetNodes, no keys; `complete` false when a branch could not be read. */
  listSet() {
    const { owner, assertCurrent } = this.#masterPersonaSession('identity set');
    return this.#personaWork(owner, async () => {
      const walk = await this.#walkMasterSet(owner, assertCurrent);
      return { nodes: walk.nodes, complete: walk.complete };
    });
  }

  async #walkMasterSet(owner, assertCurrent, target = null) {
    const masterCard = this.#localUserCards.find((card) => card.user_hash === owner);
    const master = {
      userHash: owner,
      name: masterCard?.name ?? '',
      signSkey: this.#signSkey,
      cryptSkey: this.#cryptSkey,
      signPkey: masterCard?.sign_pkey ?? '',
    };
    const walk = await walkSet(master, {
      read: (account) => (account === master ? this.#readMasterSlots(owner, assertCurrent) : this.#readAccountSlots(account)),
      personaHash: (account, index) => {
        const family = accountPersonas({ signSkey: account.signSkey, cryptSkey: account.cryptSkey });
        try {
          return family.userHash(index);
        } finally {
          family.wipe();
        }
      },
      open: (entry) => ({
        userHash: entry.card.user_hash,
        name: entry.card.name,
        signSkey: base64Bytes(entry.keys.sign_skey),
        cryptSkey: base64Bytes(entry.keys.crypt_skey),
        signPkey: entry.card.sign_pkey,
      }),
    }, { target });
    assertCurrent();
    return { ...walk, master };
  }

  // The master's own slots, through its session: its pending writes included.
  async #readMasterSlots(owner, assertCurrent) {
    const personas = await this.readPersonasSlot();
    if (personas.kind === 'unavailable') return { kind: 'unavailable', reason: 'your personas cannot be read now' };
    const keyring = await this.#readProvenSlotJson(KEYRING_SLOT, owner, assertCurrent);
    if (keyring.kind === 'unavailable') return { kind: 'unavailable', reason: 'your added accounts cannot be read now' };
    return {
      kind: 'read',
      personas: personas.kind === 'found' ? personas.entries : null,
      keyring: keyring.kind === 'found' ? readKeyring(keyring.value) : null,
    };
  }

  // Another account's `personas` and `keyring` slots, read as the public can
  // read them and opened with its own keys: its root at the address its crypt
  // key derives, each row verified against its own signing key. Anything not
  // read, verified or opened makes the account unavailable, never empty.
  async #readAccountSlots(account) {
    const unavailable = { kind: 'unavailable', reason: `${account.name || 'An account'} cannot be read now` };
    try {
      const storageKey = await deriveStorageKey(account.cryptSkey);
      const signPkeyOf = async (userHash) => (userHash === account.userHash ? account.signPkey : null);
      const readJson = async (uuid) => {
        const rows = await readShapeOnce('user_storage', `uuid='${uuid}'`, AbortSignal.timeout(20_000));
        const row = rows.find((r) => r.user_hash === account.userHash);
        if (!row) return null;
        if ((await verifyReplicatedRow('user_storage', row, signPkeyOf)).status !== 'verified') throw new Error('a row does not verify');
        if (wireBool(row.deleted_flag) || !row.value_b64) return null;
        return openJson(storageKey, row.value_b64);
      };
      const root = await readJson(deriveRootSlotUuid(account.cryptSkey));
      const slots = root && typeof root.slots === 'object' && root.slots !== null && !Array.isArray(root.slots) ? root.slots : {};
      const slot = (name) => (typeof slots[name] === 'string' && SLOT_UUID.test(slots[name]) ? readJson(slots[name]) : null);
      const personas = await slot(PERSONAS_SLOT);
      const keyring = await slot(KEYRING_SLOT);
      return {
        kind: 'read',
        personas: personas ? entriesOf(personas) : null,
        keyring: keyring ? readKeyring(keyring) : null,
      };
    } catch (e) {
      console.warn('[EncryptionManagerPQ] an account of the set could not be read:', e?.message ?? e);
      return unavailable;
    }
  }

  /**
   * Makes identity `userHash` of the master's set the active identity: the
   * walk finds what opens it — a persona's owner's keys, an added account's
   * keyring entry, at any depth — and activateIdentity opens it. From another
   * identity the switch passes through the master first, whose slots the
   * walk reads. A persona's card must be on the server already (activatePersona).
   */
  activateSetIdentity(userHash) {
    return this.#serialized(async () => {
      const vault = this.#currentVault;
      const master = this.#masterUserHash;
      if (!vault || !master || !this.isAuth) throw new Error('Sign in to your account before switching identities.');
      if (this.#currentUserHash === userHash) return { ...this.#activeIdentityCard() };
      if (userHash === master) return this.#returnToMaster();
      if (this.#currentUserHash !== master) await this.#returnToMaster();
      const { owner, assertCurrent } = this.#masterPersonaSession('identity set');
      const walk = await this.#walkMasterSet(owner, assertCurrent, userHash);
      const found = walk.found;
      if (!found) throw new KeyringRefusedError('unavailable', 'This identity is not in your set now, or cannot be read.');
      if (found.kind === 'account') return this.#activateIdentity(found.entry.card, found.entry.keys);
      const persona = derivePersona({ signSkey: found.owner.signSkey, cryptSkey: found.owner.cryptSkey }, found.index);
      // The owner's keys came with the walk; the master's are the session's own.
      if (found.owner !== walk.master) wipeSource(found.owner);
      try {
        const identity = { ...cardKeyFields(persona), name: found.name };
        const card = await readServerCard(identity.user_hash);
        assertCurrent();
        if (card.kind === 'unavailable') throw new PersonaReadUnavailableError(`the card of ${found.name}`, card.error);
        if (card.kind !== 'found' || !card.verified) throw new PersonaCardPendingError();
        return await this.#activateIdentity(identity, {
          sign_skey: arrayToBase64(persona.signSkey),
          crypt_skey: arrayToBase64(persona.cryptSkey),
          contact_skey: bytesToHex(persona.contactSkey),
          evm_skey: bytesToHex(persona.evmSkey),
          meta_seed: bytesToHex(persona.metaSeed),
        });
      } finally {
        wipePersona(persona);
      }
    });
  }

  /**
   * Detaches added account `userHash` from the master's keyring (task-subaccounts-client.md
   * § Added accounts: entries are removed only by the person). Its own vault,
   * passkey and backups elsewhere are untouched; only this keyring forgets it.
   */
  detachKeyringAccount(userHash) {
    const { owner, assertCurrent } = this.#masterPersonaSession('keyring');
    return this.#personaWork(owner, async () => {
      const slot = await this.#readProvenSlotJson(KEYRING_SLOT, owner, assertCurrent);
      if (slot.kind === 'unavailable') throw new KeyringRefusedError('unavailable', 'The added accounts cannot be read now, so nothing was changed.');
      const listed = slot.kind === 'found' ? readKeyring(slot.value).views : [];
      if (!listed.some((view) => view.userHash === userHash)) throw new KeyringRefusedError('unavailable', 'This account is not added to your account.');
      const saved = await this.saveSlotJson(KEYRING_SLOT, keyringPatch({ [userHash]: null }));
      assertCurrent();
      return { userHash, slot: saved.status };
    });
  }

  /** Added account `userHash` as a backup of it carries it, from the master's keyring: what a backup file of it holds. */
  exportKeyringAccount(userHash) {
    const { owner, assertCurrent } = this.#masterPersonaSession('keyring');
    return this.#personaWork(owner, async () => {
      const slot = await this.#readProvenSlotJson(KEYRING_SLOT, owner, assertCurrent);
      if (slot.kind === 'unavailable') throw new KeyringRefusedError('unavailable', 'The added accounts cannot be read now.');
      const entry = slot.kind === 'found' ? readKeyring(slot.value).entries.get(userHash) : undefined;
      if (!entry) throw new KeyringRefusedError('damaged', 'This account cannot be exported from here: it is not added, or its entry is damaged.');
      return { version: 1, identity: { ...entry.card }, keys: { ...entry.keys } };
    });
  }

  async #unsentWriteCount(userHash) {
    const [entries, { entries: intents }] = await Promise.all([pendingEntries(userHash), intentsOf(userHash)]);
    const queued = new Set(entries.map((entry) => entry.sourceIntentId).filter(Boolean));
    return entries.length + intents.filter((intent) => !queued.has(intent.id)).length;
  }

  async deleteUserVault(userHash) {
    await this.#loadLocalUserCards();
    const identityIndex = this.#localUserCards.findIndex(i => i.user_hash === userHash);
    if (identityIndex === -1) {
      throw new Error(`User ${userHash} not found in local cards`);
    }
    const identity = this.#localUserCards[identityIndex];

    if (this.#currentUserHash === userHash || this.#masterUserHash === userHash) {
      await this.logout();
    }

    if (identity.vaultId) await this.#clearAccountVault(identity.vaultId, identity.vaultLock ?? 'legacy');
    await this.#forgetAccountLocalState(userHash);

    await this.#removeLocalUserCard(userHash);
    console.log(`Deleted user vault: ${userHash}`);
  }

  /** What this device keeps of an account outside its vault leaves with it. */
  async #forgetAccountLocalState(userHash) {
    // Contacts' thumbnails and the dialogs owed a photo.
    await forgetAccountAvatars(userHash).catch((e) => console.warn('Could not delete the account\'s photo records', e));
    await forgetAccountUploads(userHash).catch((e) => console.warn('Could not delete the account\'s upload references', e));
    await forgetAccountPendingUploads(userHash).catch((e) => console.warn('Could not delete the account\'s unfinished uploads', e));
    await forgetKeptFiles(userHash);
    try {
      forgetBackupFileRecord(userHash);
    } catch (e) {
      console.warn('Could not delete the account\'s backup file record', e);
    }
  }

  /**
   * Destroys an account on this device for good, or throws: its vault — the
   * keys, crypt_skey among them, and anything else kept beside them, such as a
   * recovery's candidate key — is cleared, and its row checked to be gone,
   * before the account's card goes. A step that fails leaves the card in
   * place, so the caller can try again; with `vaultId` the vault is found
   * even once the card is gone, and its mode is then read from its lock record
   * alone (#clearAccountVault). The account signed in now, if another, keeps
   * its own vault open.
   */
  async destroyUserVault({ userHash, vaultId = null }) {
    await this.#loadLocalUserCards();
    const card = this.#localUserCards.find((i) => i.user_hash === userHash);
    const id = vaultId ?? card?.vaultId ?? null;
    if (this.#currentUserHash === userHash || this.#masterUserHash === userHash) await this.logout();
    if (id) await this.#clearAccountVault(id, card?.vaultId === id ? (card.vaultLock ?? 'legacy') : null);
    await this.#forgetAccountLocalState(userHash);
    if (card) await this.#removeLocalUserCard(userHash);
  }

  async #clearAccountVault(vaultId, vaultLock) {
    const stored = await this.#rawStore.get(`local-vault-${vaultId}`);
    const open = this.#currentVault?.id === vaultId ? this.#currentVault : null;
    const prf = vaultLock === 'prf' || !!(await prfLockOf(vaultId));
    if (prf) {
      await dropPrfVault(vaultId, open);
    } else if (stored && vaultLock === 'legacy') {
      await (open ?? await openLegacyVault(vaultId)).clear();
    } else if (stored) {
      await this.#rawStore.remove(`local-vault-${vaultId}`);
    }
    // A cleared vault has no row left; reading one would write an empty row
    // back and ask for a passkey, so the row is what is checked.
    if ((await this.#rawStore.get(`local-vault-${vaultId}`)) != null) {
      throw new Error('The account\'s vault on this device did not clear.');
    }
    if (open) {
      this.#currentVault = null;
      this.#masterUserHash = null;
    }
    if (!prf && stored?.accountID && stored.accountID !== vaultId) await this.#forgetLegacyLock(stored.accountID);
    await this.#rawStore.remove(`pq-vault-owner-${vaultId}`);
  }

  async #forgetLegacyLock(accountID) {
    try {
      await forgetLegacyLock(accountID);
    } catch (e) {
      console.warn('[vault] local-data-lock\'s record of the legacy passkey could not be removed', e);
    }
  }

  async #removeLocalUserCard(userHash) {
    const remaining = this.#localUserCards.filter((i) => i.user_hash !== userHash);
    await this.#rawStore.set('pq-vaults-registry', remaining);
    this.#localUserCards = remaining;
  }

  #normalizeKey(key) {
    if (!key) return null;
    // A copy: logout zeroes the session's key, never the vault's cached one.
    if (key instanceof Uint8Array) return new Uint8Array(key);
    if (typeof key === 'object' && !ArrayBuffer.isView(key)) {
      return new Uint8Array(Object.values(key).map(v => Number(v)));
    }
    return null;
  }

  #signKeyMatchesIdentity(signSkey, identity) {
    try {
      const challenge = new TextEncoder().encode('buckitup/local-vault/account-binding/v1');
      return ml_dsa87.verify(ml_dsa87.sign(challenge, signSkey), challenge, decodeHexOrBase64(identity.sign_pkey));
    } catch { return false; }
  }

  #dispatchAuthChange() {
    this.dispatchEvent(new CustomEvent('authChange', {
      detail: {
        isAuthenticated: this.isAuth,
        userHash: this.#currentUserHash,
        masterUserHash: this.#masterUserHash,
      }
    }));
  }

  // Local Cards Methods

  async #loadLocalUserCards() {
    try {
      const data = await this.#rawStore.get('pq-vaults-registry');

      this.#localUserCards = await this.#withoutFailedRestores(Array.isArray(data) ? data : []);
    } catch (err) {
      console.error('Failed to load local user cards:', err);

      this.#localUserCards = [];
    }
  }

  async #failedRestoreMark(vaultId) {
    try {
      const leftover = await this.#rawStore.get(`${RESTORE_LEFTOVER_PREFIX}${vaultId}`);
      if (leftover) return leftover;
      const pending = await this.#rawStore.get(`${RESTORE_PENDING_PREFIX}${vaultId}`);
      return pending?.failed ? pending : null;
    } catch {
      return null;
    }
  }

  async #withoutFailedRestores(cards) {
    const shown = [];
    for (const card of cards) {
      const mark = card.vaultId ? await this.#failedRestoreMark(card.vaultId) : null;
      if (mark?.userHash !== card.user_hash) shown.push(card);
      else if (mark.replacedCard) shown.push(mark.replacedCard);
    }
    return shown;
  }

  async #saveLocalUserCards() {
    try {
      await this.#rawStore.set('pq-vaults-registry', this.#localUserCards);
    } catch (err) {
      console.error('Failed to save local user cards:', err);
    }
  }

  async getLocalUserCards() {
    await this.#loadLocalUserCards();

    return [...this.#localUserCards];
  }

  /**
   * Re-push the current user's card (e.g. after a name change). Resolves
   * 'synced' once the server has it, 'queued' when it waits in the outbox for
   * the connection; throws when it can never get there.
   */
  async pushCurrentUserCard() {
    const card = this.#currentUserHash ? this.#activeIdentityCard() : null;
    if (!card) return 'synced';
    return this.#publishCardOrQueue(card);
  }

  async #publishCardOrQueue(card) {
    const outcome = await this.#pushOwnCard(card, { deferDelivery: true });
    return outcome === 'accepted' ? 'synced' : 'queued';
  }

  /**
   * Rename: local vault registry and the public card are one logical
   * operation. Doing only half of it let the persisted registry keep the old
   * name and silently revert it on the next login. With no connection the
   * card waits in the outbox, like any other profile edit.
   */
  async updateOwnUserCardName(newName) {
    const card = await this.#updateActiveCard({ name: newName }, this.#sessionFence('rename'));
    await this.#publishCardOrQueue(card);
    return card;
  }

  // Sign Challenge

  async signChallenge(challenge) {
    if (!this.#signSkey) {
      throw new Error('Not authenticated or secret key not loaded');
    }

    let msg = typeof challenge === 'string'
      ? new TextEncoder().encode(challenge)
      : challenge;

    return ml_dsa87.sign(msg, this.#signSkey);
  }

  async signContactChallenge(challenge) {
    if (!this.#contactSkey) {
      throw new Error('Contact private key not loaded');
    }

    let msg = typeof challenge === 'string'
      ? hexToBytes(challenge)
      : challenge;

    const hash = sha256(msg);
    const signature = await secp.signAsync(hash, this.#contactSkey);
    return bytesToHex(signature.toCompactRawBytes());
  }

  /**
   * The optical handshake's post-quantum signature (docs/task-handshake-pq2.md
   * §4): ML-DSA-87 over M, under the identity key. M carries its own protocol
   * label, so this signs nothing a challenge or a row could be.
   */
  async signHandshakePQ(message) {
    if (!this.#signSkey) {
      throw new Error('Not authenticated or secret key not loaded');
    }
    if (!(message instanceof Uint8Array)) throw new TypeError('The handshake message is bytes');
    return ml_dsa87.sign(message, this.#signSkey);
  }

  /**
   * This account's freshest self-signed card row (with sign_b64), as the
   * server holds it — what the handshake sends its peer — or null when none
   * was ever published from or seen by this device.
   */
  async signedOwnCard() {
    const userHash = this.#currentUserHash;
    if (!userHash) return null;
    const card = await freshestOwnCard(userHash);
    return this.#currentUserHash === userHash ? card : null;
  }

  /**
   * The guardian meta seed, hex, read from the vault. Made with the account
   * (createUserVault), so every device of it holds the same one; with
   * `create`, an account made before the seed existed makes it here, at its
   * first acceptance.
   */
  async guardianMetaSeed({ create = false } = {}) {
    if (!this.#currentVault) throw new Error('Vault not loaded');
    if (this.#metaSeed) return this.#metaSeed;
    // Another identity's seed came with its keys; the vault holds the master's.
    if (!this.isMasterActive) {
      if (create) throw new Error('This identity has no guardian keys on this device.');
      return null;
    }
    const vault = this.#currentVault;
    // One seed per account, ever: a second one would answer some owners with
    // keys the first never derives. Another tab shares the vault, so the
    // check is made again, under a lock, against the vault itself.
    const make = async () => {
      let seed = (await vault.get('meta_seed')) ?? null;
      if (!seed && create) {
        seed = bytesToHex(newMetaSeed());
        await vault.set('meta_seed', seed);
      }
      return seed;
    };
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    const seed = await (create && locks ? locks.request(`meta_seed:${vault.id}`, make) : make());
    // A logout or switch while this ran leaves the seed in its own vault and
    // nothing in this session.
    if (this.#currentVault !== vault || !this.isMasterActive) throw new Error('The account changed while the guardian keys were being read');
    this.#metaSeed = seed;
    return seed;
  }

  /**
   * The community-backup recovery this account runs as its temporary account
   * (plan § 7.5), or null. It lives in the account's vault beside its keys, so
   * the candidate key in it never leaves the device and goes when the
   * temporary account is destroyed, keys and vault together. Not exported:
   * exportVaultKeys names what a backup carries.
   */
  async loadRecoveryProgress() {
    if (!this.#currentVault) throw new Error('Vault not loaded');
    // A recovery is run by a standalone account, never by an identity opened from another's vault.
    if (!this.isMasterActive) return null;
    const text = await this.#currentVault.get('recovery_progress');
    return typeof text === 'string' ? JSON.parse(text) : null;
  }

  async saveRecoveryProgress(progress) {
    if (!this.#currentVault) throw new Error('Vault not loaded');
    if (!this.isMasterActive) throw new Error('A recovery runs as its own account, not as an identity of another.');
    await this.#currentVault.set('recovery_progress', JSON.stringify(progress));
  }

  /** The shared secret of an ML-KEM-1024 ciphertext made for this account's crypt_pkey: a share returned by hand. */
  kemDecapsulate(cipherText) {
    if (!this.#cryptSkey) throw new Error('Not authenticated or secret key not loaded');
    return ml_kem1024.decapsulate(cipherText, this.#cryptSkey);
  }

  async exportVaultKeys() {
    if (!this.#currentVault) throw new Error('Vault not loaded');
    const card = this.#activeIdentityCard();
    if (!card) throw new Error('No identity is open');

    // contact_skey is the secp256k1 key behind signContactChallenge — the
    // optical handshake. Without it an imported account cannot add a contact
    // in person, so a backup is refused without it, on both sides.
    return {
      sign_skey: arrayToBase64(this.#signSkey),
      crypt_skey: arrayToBase64(this.#cryptSkey),
      evm_skey: this.#evmSkey,
      contact_skey: this.#contactSkey,
      sign_pkey: card.sign_pkey,
      crypt_pkey: card.crypt_pkey
    };
  }

  async importVaultKeys(keys, identity, { lock = 'prf' } = {}) {
    if (typeof lock === 'object') return withRestoreLock(() => this.#importVaultKeys(keys, identity, { lock, locked: true }));
    return this.#importVaultKeys(keys, identity, { lock, locked: false });
  }

  async #importVaultKeys(keys, identity, { lock, locked }) {
    if (!keys.evm_skey) {
      throw new Error('EVM key missing from backup. Cannot safely restore account.');
    }
    // Minting a replacement would re-certify the card with a key no other
    // device of this account holds, and break every handshake those devices
    // start. No backward compatibility is owed (CLAUDE.md): a backup written
    // before the key was exported is test data.
    if (!keys.contact_skey) {
      throw new Error('Contact key missing from backup. Cannot safely restore account.');
    }
    assertBackupConsistent({ identity, keys });

    const signSkey = new Uint8Array(atob(keys.sign_skey).split('').map(c => c.charCodeAt(0)));
    const cryptSkey = new Uint8Array(atob(keys.crypt_skey).split('').map(c => c.charCodeAt(0)));

    await (locked ? this.#clearRestoreLeftovers() : this.clearRestoreLeftovers())
      .catch((e) => console.warn('[EncryptionManagerPQ] a failed restore\'s vault could not be cleared:', e));
    await this.#loadLocalUserCards();
    const existing = this.#localUserCards.find(i => i.user_hash === identity.user_hash);
    // A registry card can outlive its encrypted vault (for example after an
    // older client cleared all local-vault entries). A backup supplies the
    // missing private keys, so create a fresh passkey-protected vault instead
    // of trying to connect to the empty row that local-vault auto-created.
    const reuseExistingVault = await this.#holdsVault(existing);
    if (reuseExistingVault && typeof lock === 'object') throw new AccountAlreadyHereError();
    const userVault = reuseExistingVault
      ? await this.#openVault(existing.vaultId, existing.vaultLock)
      : await this.#newVault({ name: identity.name, lock });
    const restoring = !reuseExistingVault && typeof lock === 'object';
    const replacedCard = existing ? { ...existing } : null;
    const undoFailedRestore = restoring
      ? this.#restoreUndoer(userVault.id, identity.user_hash, replacedCard)
      : async () => [];
    const failWith = async (e) => {
      const undoFailures = await undoFailedRestore();
      if (undoFailures.length) e.undoFailures = undoFailures;
      return e;
    };
    try {
      if (restoring) await this.#rawStore.set(`${RESTORE_PENDING_PREFIX}${userVault.id}`, { userHash: identity.user_hash, replacedCard });
      await this.#writeImportedAccount(userVault, { keys, identity, existing, reuseExistingVault, signSkey, cryptSkey });
    } catch (e) {
      await this.#lockUnlessCurrent(userVault);
      throw await failWith(e);
    }
    let card;
    try {
      card = await this.#pushOwnCard(identity, { deferDelivery: true, bootstrap: 'import' });
    } catch (e) {
      await this.#abortBootstrap();
      throw await failWith(e instanceof CardNotDurableError ? new AccountImportIncompleteError(identity.user_hash, e.cause) : e);
    }
    if (restoring) {
      try {
        await this.#rawStore.remove(`${RESTORE_PENDING_PREFIX}${userVault.id}`);
      } catch (e) {
        console.warn('[EncryptionManagerPQ] a restore\'s mark could not be removed:', e);
      }
    }
    if (card === 'deferred') {
      await this.#abortBootstrap();
      return { status: 'card-deferred', userHash: identity.user_hash };
    }
    this.#activateSession(identity.user_hash, identity);
    return { status: 'active', userHash: identity.user_hash };
  }

  #restoreUndoer(vaultId, userHash, replacedCard) {
    return async () => {
      const failures = [];
      const step = async (what, run) => {
        try {
          await run();
          return true;
        } catch (e) {
          console.warn(`[EncryptionManagerPQ] a failed restore could not be undone: ${what}:`, e);
          failures.push(e);
          return false;
        }
      };
      const marked = await step('marking its vault', () => this.#rawStore.set(`${RESTORE_LEFTOVER_PREFIX}${vaultId}`, { userHash, replacedCard }));
      if (!marked) {
        await step('marking its restore failed', () => this.#rawStore.set(`${RESTORE_PENDING_PREFIX}${vaultId}`, { userHash, replacedCard, failed: true }));
      }
      const registryBack = await step('putting the account entry back', async () => {
        const cards = replacedCard
          ? this.#localUserCards.map((c) => (c.user_hash === userHash ? replacedCard : c))
          : this.#localUserCards.filter((c) => c.user_hash !== userHash);
        await this.#rawStore.set('pq-vaults-registry', cards);
        this.#localUserCards = cards;
      });
      const vaultGone = await step('clearing its vault', () => this.#clearAccountVault(vaultId, 'prf'));
      if (registryBack && vaultGone) {
        await step('removing its marks', async () => {
          await this.#rawStore.remove(`${RESTORE_LEFTOVER_PREFIX}${vaultId}`);
          await this.#rawStore.remove(`${RESTORE_PENDING_PREFIX}${vaultId}`);
        });
      }
      return failures;
    };
  }

  clearRestoreLeftovers() {
    return withRestoreLock(() => this.#clearRestoreLeftovers());
  }

  async #clearRestoreLeftovers() {
    const keys = [...(await this.#rawStore.keys())];
    const vaultIds = new Set(keys
      .filter((k) => k.startsWith(RESTORE_LEFTOVER_PREFIX) || k.startsWith(RESTORE_PENDING_PREFIX))
      .map((k) => k.slice(k.startsWith(RESTORE_LEFTOVER_PREFIX) ? RESTORE_LEFTOVER_PREFIX.length : RESTORE_PENDING_PREFIX.length)));
    if (!vaultIds.size) return 0;
    await this.#loadLocalUserCards();
    let left = 0;
    for (const vaultId of vaultIds) {
      const failed = !!(await this.#failedRestoreMark(vaultId));
      const inUse = this.#currentVault?.id === vaultId || this.#localUserCards.some((c) => c.vaultId === vaultId);
      if (inUse && !failed) {
        try {
          await this.#rawStore.remove(`${RESTORE_PENDING_PREFIX}${vaultId}`);
        } catch {
        }
        continue;
      }
      if (inUse) {
        left++;
        continue;
      }
      try {
        const stored = (await this.#rawStore.get('pq-vaults-registry')) ?? [];
        if (stored.some((c) => c.vaultId === vaultId)) await this.#rawStore.set('pq-vaults-registry', this.#localUserCards);
        await this.#clearAccountVault(vaultId, 'prf');
        await this.#rawStore.remove(`${RESTORE_LEFTOVER_PREFIX}${vaultId}`);
        await this.#rawStore.remove(`${RESTORE_PENDING_PREFIX}${vaultId}`);
      } catch (e) {
        left++;
        console.warn('[EncryptionManagerPQ] a failed restore\'s vault could not be cleared:', e);
      }
    }
    return left;
  }

  async #writeImportedAccount(userVault, { keys, identity, existing, reuseExistingVault, signSkey, cryptSkey }) {
    await userVault.set(`sign_skey`, signSkey);
    await userVault.set(`crypt_skey`, cryptSkey);
    await userVault.set(`evm_skey`, keys.evm_skey);
    await userVault.set(`contact_skey`, keys.contact_skey);
    if (keys.meta_seed) {
      // Owners may hold meta-addresses from the seed already here: replacing
      // it would leave this device unable to approve for them.
      const present = reuseExistingVault ? await userVault.get(`meta_seed`) : null;
      if (!present) await userVault.set(`meta_seed`, keys.meta_seed);
      else if (present !== keys.meta_seed) console.warn('[vault] the imported guardian seed differs from this device\'s; this device keeps its own');
    }

    identity.vaultId = userVault.id;
    identity.vaultLock = isPrfVault(userVault) ? 'prf' : 'legacy';
    if (existing) {
      Object.assign(existing, identity);
    } else {
      this.#localUserCards.push(identity);
    }
    await this.#saveLocalUserCards();
    await this.#rawStore.set(`pq-vault-owner-${userVault.id}`, identity.user_hash);

    // Same card boundary as registration: the card may not exist on this Pi
    // yet, and the session activates only once it is accepted.
    await this.#openForBootstrap(identity.user_hash, userVault);
  }


  // ---------- user_storage slots ----------
  //
  // The root record sits at an address derived from crypt_skey and holds the
  // profile plus the map of every other slot (lib/pq/slotId). Only this one
  // address is derivable; the rest are random and found through the map.

  #rootSlotUuid() {
    return deriveRootSlotUuid(this.#cryptSkey);
  }

  async #encryptJson(value) {
    const valueB64 = await sealJson(await this.#deriveKeyFromCryptSkey(), value);
    return {
      valueB64,
      hashB64: bytesToHex(sha256(decodeHexOrBase64(valueB64).slice(12))),
    };
  }

  async #decryptJson(valueB64) {
    return openJson(await this.#deriveKeyFromCryptSkey(), valueB64);
  }

  /**
   * The decrypted JSON at `uuid`, or null when there is none. A row that is
   * there but does not decrypt is null for a reader and an error for a
   * writer: a write built on that null would replace what it could not read —
   * a root with no slot map, a list with nothing in it.
   */
  async #readJsonAt(uuid, label, { strict = false } = {}) {
    const row = await getStorageRow(this.#currentUserHash, uuid);
    if (!row || !row.value_b64) return null;
    try {
      return await this.#decryptJson(row.value_b64);
    } catch (e) {
      if (strict) throw new Error(`${label} on the server cannot be read; nothing was written`, { cause: e });
      console.error(`Failed to decrypt ${label}:`, e);
      return null;
    }
  }

  /** Decrypted root record, or null when this account has none yet. */
  #readRoot(opts) {
    return this.#readJsonAt(this.#rootSlotUuid(), 'The account record', opts);
  }

  // Root writes are JSON-patch intents (storageIntent.ts): the patch is merged
  // onto the base the signer actually uses, so a field another device wrote
  // in between survives without a read-modify-write here. Resolves only once
  // the server has the revision; a locally kept intent is not a save.
  async #writeRootPatch(patch) {
    await putStorageJsonPatch({
      userHash: this.#currentUserHash,
      uuid: this.#rootSlotUuid(),
      jsonPatch: patch,
      signSkey: this.#signSkey,
    });
  }

  /** Signed tombstone; deletion is a revision like any other and fails like one. */
  async #tombstoneRow(uuid) {
    await putStorageRow({
      userHash: this.#currentUserHash,
      uuid,
      valueB64: TOMBSTONE_VALUE_B64,
      hashB64: null,
      signSkey: this.#signSkey,
      deletedFlag: true,
    });
  }

  /** Tombstone for a slot row another client's map won over. */
  async #tombstoneSlotRow(uuid) {
    try {
      await this.#tombstoneRow(uuid);
    } catch (e) {
      // The row is already unreferenced; failing to mark it is not worth
      // failing the user's save over.
      console.warn(`Could not tombstone orphaned slot row ${uuid}:`, e);
    }
  }

  #slots() {
    if (!this.#slotResolver) {
      // Bound to the account it resolves for: a slot creation still running
      // after an account switch must not read or patch the next account's root.
      const owner = this.#currentUserHash;
      const sameAccount = () => {
        if (owner !== null && this.#currentUserHash !== owner) throw new Error('The account changed before this write ran; nothing was written');
      };
      this.#slotResolver = createSlotResolver({
        read: () => { sameAccount(); return this.#readRoot(); },
        write: (patch) => { sameAccount(); return this.#writeRootPatch(patch); },
      });
    }
    return this.#slotResolver;
  }

  /** Address of a named slot, or null when it has never been created. */
  async #slotUuid(name) {
    return this.#slots().getSlotUuid(name);
  }

  #pendingSlotMintKey(name) {
    return `pending-slot-mint|${this.#currentUserHash}|${name}`;
  }

  /**
   * Runs `writeRow` against the named slot's row, creating the slot on first
   * use. The slot row lands before the map entry that names it, so a failure
   * between the two leaves an unreferenced row rather than a map pointing at
   * nothing.
   */
  async #ensureSlot(name, writeRow, { writeMap, onMint } = {}) {
    const { uuid, orphaned } = await this.#slots().ensureSlotUuid(name, {
      mint: () => {
        const minted = randomSlotUuid();
        onMint?.(minted);
        return minted;
      },
      writeRow,
      writeMap,
      recallPendingMint: () => kvGet(this.#pendingSlotMintKey(name)),
      rememberPendingMint: (uuid) => kvSet(this.#pendingSlotMintKey(name), uuid),
      forgetPendingMint: () => kvDelete(this.#pendingSlotMintKey(name)),
    });
    if (orphaned) {
      await this.#tombstoneSlotRow(orphaned);
      await writeRow(uuid);
    }
  }

  /**
   * Seals the account under a wrap key, publishes it where only that key can
   * find it (lib/recovery/vault), and records it in the root as the current
   * vault; the one it replaces joins the root's stale list. Nothing is
   * retired here: until the backup the new vault belongs to is on chain and
   * its shares are out, the previous one is still the owner's way back
   * (retireRecoveryVaults).
   *
   * Vault first, root second. A crash before the root write leaves the new
   * vault live and unreferenced, which is safe only because the caller hands
   * its key to nobody before this returns. Resolves to the vault's uuid.
   */
  async publishRecoveryVault(wrapKey, json) {
    const userHash = this.#currentUserHash;
    if (!userHash || !this.#signSkey || !this.#cryptSkey) {
      throw new Error('No user is currently logged in');
    }
    // A root that is there but does not decrypt would fail the patch only
    // after the vault is already live; refuse before publishing anything.
    await this.#readRoot({ strict: true });
    const uuid = await publishVault({ userHash, signSkey: this.#signSkey, wrapKey, json });
    this.#sameAccount(userHash);
    // Only the address: mergeJsonPatch moves the vault it replaces onto
    // staleVaults against the base the patch actually lands on.
    await this.#writeRootPatch({ vaultUuid: uuid });
    return uuid;
  }

  /**
   * The account's backup, as a backup file holds it: `identity` is what the
   * caller shows as the account (the store's currentUser), and the keys are the
   * vault's, with the guardian seed, so a restored account or a linked device
   * derives the same guardian keys. All of it is the open identity's, read in
   * one session: an `identity` shown before a switch, or a switch while the
   * keys are read, refuses the export rather than mix two identities.
   */
  async exportBackup(identity) {
    const assertCurrent = this.#sessionFence('backup export');
    if (identity?.user_hash !== this.#currentUserHash) {
      throw new SessionFencedError('backup export: the identity shown is not the one open now');
    }
    const keys = await this.exportVaultKeys();
    assertCurrent();
    const metaSeed = await this.guardianMetaSeed();
    assertCurrent();
    if (metaSeed) keys.meta_seed = metaSeed;
    if (!keys.contact_skey) {
      // A vault restored before contact_skey was carried has none, and an
      // import refuses a backup without it - so refuse here, before it is
      // sealed, downloaded or sent.
      throw new Error('This account has no contact key in its vault and cannot be backed up or linked.');
    }
    return { version: 1, identity, keys };
  }

  #loginPasskeyFlags = null;

  passkeyFlags() {
    return this.isMasterActive ? this.#loginPasskeyFlags : null;
  }

  #renewPasskeyRecoveryAfterLogin(recovery) {
    const prf = recovery.prf;
    recovery.prf = null;
    if (!prf) return;
    let scope;
    try {
      scope = this.passkeyRecoveryScope();
    } catch (e) {
      prf.fill(0);
      return;
    }
    const owner = scope.userHash;
    const card = { ...this.#localUserCards.find((u) => u.user_hash === owner) };
    const flags = recovery.flags;
    void (async () => {
      const lock = await scope.vaultLock();
      if (!lock) return;
      await renewPasskeyRecoveryAtLogin({
        prf, flags, owner, lock,
        assertCurrent: scope.assertCurrent,
        readEntry: async (key) => (await scope.readSlot())?.passkeys?.[key] ?? null,
        assertReadable: (wrapKey) => scope.pinned(() => assertVaultReadableAnonymously(wrapKey)),
        exportBackup: () => scope.pinned(() => this.exportBackup(card)),
        publish: scope.publish,
        recordEntry: (key, entry) => scope.patchSlot({ $keyed: ['passkeys'], passkeys: { [key]: entry } }),
      });
    })().catch((e) => {
      console.warn('[EncryptionManagerPQ] the passkey recovery copy was not renewed at sign-in:', e?.message ?? e);
    }).finally(() => prf.fill(0));
  }

  async hasLocalVault(userHash) {
    await this.#loadLocalUserCards();
    return this.#holdsVault(this.#localUserCards.find((i) => i.user_hash === userHash));
  }

  async #holdsVault(card) {
    const row = card?.vaultId ? await this.#rawStore.get(`local-vault-${card.vaultId}`) : null;
    return !!row?.accountID && !!row?.data;
  }

  async currentVaultLock() {
    if (!this.isMasterActive) return null;
    const vault = this.#currentVault;
    return isPrfVault(vault) ? prfLockOf(vault.id) : null;
  }

  passkeyRecoveryScope() {
    // The passkey opens the master: its recovery is the master's, and waits while another identity is active.
    if (!this.isMasterActive) throw new SessionFencedError('passkey recovery: it belongs to the account the passkey opens');
    const assertSession = this.#sessionFence('passkey recovery');
    const userHash = this.#currentUserHash;
    const signSkey = this.#signSkey;
    const vault = this.#currentVault;
    const assertCurrent = () => {
      assertSession();
      if (this.#currentVault !== vault) throw new SessionFencedError('passkey recovery: the vault passkey changed');
    };
    const pinned = async (run) => {
      assertCurrent();
      const result = await run();
      assertCurrent();
      return result;
    };
    return {
      userHash,
      assertCurrent,
      pinned,
      vaultLock: () => pinned(async () => (isPrfVault(vault) ? prfLockOf(vault.id) : null)),
      passkeyFlags: () => pinned(async () => this.#loginPasskeyFlags),
      readSlot: () => pinned(() => this.loadSlotJson(PASSKEY_RECOVERY_SLOT, { strict: true })),
      patchSlot: (patch) => pinned(() => this.patchSlotJson(PASSKEY_RECOVERY_SLOT, patch)),
      publish: (wrapKey, json) => pinned(() => publishVault({ userHash, signSkey, wrapKey, json, beforeWrite: assertCurrent })),
      tombstone: (locator) => pinned(() => putStorageRow({ userHash, uuid: locator, valueB64: TOMBSTONE_VALUE_B64, hashB64: null, signSkey, deletedFlag: true })),
    };
  }

  #sameAccount(userHash) {
    // Each root patch is signed with whatever account is current when it is
    // written; one switched in between would get this account's vault list.
    if (this.#currentUserHash !== userHash) throw new Error('The account changed while the backup was being written');
  }

  /**
   * Tombstones every vault the root lists as stale, but `keep`: the keys
   * inside a vault never change, so one left live keeps an old set of shares
   * — and, after a recovery, the pieces returned and the node half released —
   * able to open the account. With `keep` null (a revoked backup) the
   * current vault goes too. A tombstone that fails stays on the list for the
   * next attempt, and the failure is reported.
   */
  async retireRecoveryVaults({ keep = null } = {}) {
    const userHash = this.#currentUserHash;
    if (!userHash || !this.#signSkey || !this.#cryptSkey) {
      throw new Error('No user is currently logged in');
    }
    let root = (await this.#readRoot({ strict: true })) || {};
    if (keep === null && typeof root.vaultUuid === 'string') {
      this.#sameAccount(userHash);
      await this.#writeRootPatch({ vaultUuid: null });
      root = (await this.#readRoot({ strict: true })) || {};
    }
    const retired = [];
    let failure = null;
    for (const uuid of root.staleVaults ?? []) {
      if (uuid === keep) continue;
      this.#sameAccount(userHash);
      try {
        await this.#tombstoneRow(uuid);
        retired.push(uuid);
      } catch (e) {
        failure = e;
      }
    }
    if (retired.length) {
      this.#sameAccount(userHash);
      await this.#writeRootPatch({ retiredVaults: retired });
    }
    if (failure) throw new Error('An earlier backup could not be retired; try again.', { cause: failure });
  }

  // Update User Storage

  /**
   * Save the profile. It is saved once durable on this device — shown from
   * there, across reloads — and the outbox takes it to the server. Resolves
   * `{ card, pending, cardPublished }`: `pending` while the server does not
   * have all of it yet (offline, it waits for the connection);
   * `cardPublished` when the public card went out with it. Throws only when
   * the change can never reach the server.
   */
  async updateUserStorage({ name, notes }) {
    if (!this.#currentUserHash) {
      throw new Error('No user is currently logged in');
    }
    if (!this.#cryptSkey) {
      throw new Error('Crypt key not loaded');
    }

    // 1. Encrypt profile and save to DB.
    // A field left undefined here (e.g. notes on a plain rename) must be
    // omitted from the patch, not written as undefined — a
    // full-record spread would have serialized it away and silently erased
    // the existing value. Merging (storageIntent.ts's mergeJsonPatch) also
    // means the slot map, the vault's address and any other field written by
    // another device concurrently is preserved rather than needing a fresh
    // read here.
    const patch = {};
    if (name !== undefined) patch.name = name;
    if (notes !== undefined) patch.notes = notes;
    // The save belongs to the identity and session it began in: the record
    // it stored goes out with that identity's outbox, and nothing of it
    // reaches an identity switched to meanwhile.
    const assertCurrent = this.#sessionFence('profile save');
    const owner = this.#currentUserHash;
    const rootStatus = await saveStorageJsonPatch({
      userHash: owner,
      uuid: this.#rootSlotUuid(),
      jsonPatch: patch,
      signSkey: this.#signSkey,
    });

    // 2. Update the identity's card
    const current = this.#activeIdentityCard();
    if (!current) {
      throw new Error('User not found in local cards');
    }

    const updated = await this.#updateActiveCard({
      name: name !== undefined ? name : current.name,
      userStorage: {
        ...current.userStorage,
        notes: notes !== undefined ? notes : current.userStorage?.notes,
      }
    }, assertCurrent);
    const cardChanged = (
      (name !== undefined && name !== current.name) ||
      current.sign_pkey !== updated.sign_pkey ||
      current.crypt_pkey !== updated.crypt_pkey ||
      current.crypt_cert !== updated.crypt_cert ||
      current.contact_pkey !== updated.contact_pkey ||
      current.contact_cert !== updated.contact_cert
    );

    const cardStatus = cardChanged ? await this.#publishCardOrQueue(updated) : 'synced';

    return {
      card: updated,
      pending: rootStatus !== 'synced' || cardStatus !== 'synced',
      awaitingApproval: rootStatus === 'awaiting-approval',
      cardPublished: cardChanged,
    };
  }

  async loadUserProfile() {
    if (!this.#currentUserHash) throw new Error('No user is currently logged in');
    if (!this.#cryptSkey) return null;

    // Read only. Materializing an empty root record here would be a write on
    // the read path, and on a second device a losing one: before the shape
    // delivers the existing row, getServerState honestly reports "absent", so
    // the empty record would go out with a fresh owner_timestamp and beat the
    // real profile under last-write-wins. The root record is created by the
    // write paths instead.
    const root = await this.#readRoot();
    if (!root) return null;
    // A root record holding only the slot map is not a profile: the account
    // created a slot before ever saving one.
    if (root.name === undefined && root.notes === undefined) {
      return null;
    }
    return root;
  }

  // Contacts: a named JSON slot like any other, { contacts: { [user_hash]:
  // contact } }. An edit is a patch by user_hash (storageIntent
  // mergeJsonPatch): its fields merge into the stored contact, null deletes it.

  async saveContacts(edits) {
    const { value, status, prior: slotPrior } = await this.saveSlotJson('contacts', { contacts: edits });
    const prior = contactsPriorOf(slotPrior);
    return { contacts: Object.values(value?.contacts ?? {}), status, prior };
  }

  /** Applies `edits` to the contacts the server holds; resolves to the accepted list. */
  async patchContacts(edits) {
    const record = await this.patchSlotJson('contacts', { contacts: edits });
    return Object.values(record?.contacts ?? {});
  }

  async loadContacts() {
    return Object.values((await this.loadSlotJson('contacts'))?.contacts ?? {});
  }

  async setContactAccess(issuerHash, subjectHash, granted, deviceId) {
    if (!issuerHash || this.#currentUserHash !== issuerHash || !this.#signSkey) return 'skipped';
    return this.#afterContactAccess(issuerHash, await requestContactAccess(subjectHash, granted, this.#contactAccessSession(issuerHash), deviceId));
  }

  #contactAccessRetry = null;
  #contactAccessRetryDelay = CONTACT_ACCESS_RETRY_MS;

  #contactAccessSession(issuerHash) {
    const session = currentSessionToken();
    return {
      issuerHash,
      signingKey: this.#signingKeyOf(issuerHash),
      stillCurrent: () => this.#currentUserHash === issuerHash && sameSessionToken(session, currentSessionToken()),
    };
  }

  #afterContactAccess(issuerHash, result) {
    if (result !== 'retry') {
      this.#contactAccessRetryDelay = CONTACT_ACCESS_RETRY_MS;
      return result;
    }
    if (this.#contactAccessRetry || this.#currentUserHash !== issuerHash) return result;
    const delay = this.#contactAccessRetryDelay;
    this.#contactAccessRetryDelay = Math.min(delay * 2, CONTACT_ACCESS_RETRY_MAX_MS);
    this.#scheduleContactAccessRetry(issuerHash, delay);
    return result;
  }

  #hurryContactAccessRetry(issuerHash) {
    clearTimeout(this.#contactAccessRetry);
    this.#contactAccessRetryDelay = CONTACT_ACCESS_RETRY_MS;
    this.#scheduleContactAccessRetry(issuerHash, CONTACT_ACCESS_HURRY_MS);
  }

  #scheduleContactAccessRetry(issuerHash, delay) {
    const session = currentSessionToken();
    this.#contactAccessRetry = setTimeout(() => {
      this.#contactAccessRetry = null;
      if (this.#currentUserHash === issuerHash && sameSessionToken(session, currentSessionToken())) this.#recoverIntents(issuerHash);
    }, delay);
  }

  // Named JSON slots

  /**
   * A named slot's JSON value, or null when the slot was never written or
   * does not decrypt — `strict` tells the two apart by throwing for the
   * second. For readers only: a writer goes through patchSlotJson, which
   * refuses rather than build on a value it could not read.
   */
  async loadSlotJson(name, { strict = false } = {}) {
    if (!this.#currentUserHash) throw new Error('No user is currently logged in');
    if (!this.#cryptSkey) {
      if (strict) throw new Error('Crypt key not loaded');
      return null;
    }
    const uuid = await this.#slotUuid(name);
    return uuid ? this.#readJsonAt(uuid, `The ${name} slot`, { strict }) : null;
  }

  /**
   * Merges `patch` into a named slot's JSON value, creating the slot on first
   * use, and resolves to the value the server accepted. Like the root's, the
   * write is a JSON-patch intent (storageIntent.ts): it is merged onto the
   * base the signer uses, under the storage slot lock, so two updates — in
   * this tab, another tab or another device — never drop each other's change
   * without a read-modify-write here. A value that is there and does not
   * decrypt fails the update instead of being overwritten.
   */
  async saveSlotJson(name, patch) {
    const userHash = this.#currentUserHash;
    const signSkey = this.#signSkey;
    if (!userHash || !signSkey || !this.#cryptSkey) throw new Error('No user is currently logged in');
    const sameAccount = () => {
      if (this.#currentUserHash !== userHash) throw new Error('The account changed before this write ran; nothing was written');
    };
    const statuses = [];
    const save = async (uuid, jsonPatch, knownEmpty = false) => {
      sameAccount();
      statuses.push(await saveStorageJsonPatch({ userHash, uuid, jsonPatch, signSkey, knownEmpty }));
    };
    const mapped = await this.#slotUuid(name);
    let slotUuid = null;
    let prior = { state: 'unknown' };
    const minted = new Set();
    await this.#ensureSlot(name, async (uuid) => {
      sameAccount();
      const base = await this.#readJsonAt(uuid, `The ${name} slot`, { strict: true });
      prior = classifySlotPrior({ base, createdByThisWrite: minted.has(uuid) });
      await save(uuid, patch, !mapped && base === null);
      slotUuid = uuid;
    }, { writeMap: (mapPatch) => save(this.#rootSlotUuid(), mapPatch), onMint: (uuid) => minted.add(uuid) });
    if (this.#currentUserHash !== userHash) throw new Error('The account changed while this write was out');
    const value = await this.#readJsonAt(slotUuid, `The ${name} slot`, { strict: true });
    const status = ['awaiting-approval', 'awaiting-recovery', 'queued'].find((s) => statuses.includes(s)) ?? 'synced';
    return { value, status, prior };
  }

  /**
   * A slot's row as this device can prove it: the server's latest verified
   * revision, or this device's own newer copy of the slot. `absent` only when
   * the server's live shape holds none, or a tombstone, and nothing newer of
   * ours names one; `unavailable` when the shape is not live (waited for a
   * bounded time) or its row does not verify, and nothing is known here.
   */
  // `serverOnly`: the server's latest verified revision alone, never a copy of this device's.
  async #provenSlotRow(userHash, uuid, assertCurrent, { serverOnly = false } = {}) {
    const known = serverOnly ? null : await getKnownStorageRow(userHash, uuid);
    assertCurrent();
    const live = await getLiveServerStateWithin(userHash, uuid, NOTES_LIVE_WAIT_MS);
    assertCurrent();
    if (live.state === 'found') {
      const verified = (await verifyReplicatedRow('user_storage', live.row, getVerifiedSignPkey)).status === 'verified';
      assertCurrent();
      if (verified) {
        const latest = !known || Number(live.row.owner_timestamp) >= Number(known.owner_timestamp) ? live.row : known;
        return wireBool(latest.deleted_flag) || !latest.value_b64 ? { state: 'absent' } : { state: 'found', row: latest };
      }
      return known ? { state: 'found', row: known } : { state: 'unavailable', reason: 'its revision on the server cannot be verified' };
    }
    if (live.state === 'absent') return known ? { state: 'found', row: known } : { state: 'absent' };
    return known ? { state: 'found', row: known } : { state: 'unavailable', reason: 'the server cannot be read now and this device holds no copy' };
  }

  /**
   * Where the account record says slot `name` is: `named` with its uuid,
   * `none` when the record is proven to name none (or there is no record),
   * `unavailable` when the record is not proven, `undecryptable` when it does
   * not decrypt, `invalid` when it is not a record, its slot map is not a map,
   * or the address it gives the slot is not a slot address. Only `none`
   * is an absence.
   */
  async #notesSlotAddress(userHash, assertCurrent, opts = {}) {
    return this.#provenSlotAddress(NOTES_SLOT, userHash, assertCurrent, opts);
  }

  async #provenSlotAddress(name, userHash, assertCurrent, opts = {}) {
    const root = await this.#provenSlotRow(userHash, this.#rootSlotUuid(), assertCurrent, opts);
    if (root.state === 'unavailable') return { kind: 'unavailable', reason: `the account record: ${root.reason}` };
    if (root.state === 'absent') return { kind: 'none' };
    let record;
    try {
      record = await this.#decryptJson(root.row.value_b64);
    } catch (error) {
      return { kind: 'undecryptable', error };
    }
    assertCurrent();
    const isMap = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
    if (!isMap(record)) return { kind: 'invalid', reason: 'the account record is not a record' };
    const slots = record.slots;
    if (slots === undefined) return { kind: 'none' };
    if (!isMap(slots)) return { kind: 'invalid', reason: 'the account record\'s slot map is not a map' };
    if (!Object.hasOwn(slots, name)) return { kind: 'none' };
    const uuid = slots[name];
    if (typeof uuid !== 'string' || !SLOT_UUID.test(uuid)) return { kind: 'invalid', reason: `the account record gives the ${name} slot an address that is not a slot address` };
    return { kind: 'named', uuid };
  }

  /**
   * The `notes` slot as this device can prove it, for the notes list (SDK
   * notesList): `absent` only when its absence is proven — no account record,
   * none naming the slot, or a tombstone — and `unavailable` when it is not
   * (the server cannot be read or verified, and this device holds no copy).
   * `found` with whatever it decrypts to, `undecryptable` when it does not.
   * Bound to the account it was asked for. `serverOnly`: as the server holds it,
   * live and verified, without this device's own copies — evidence for a
   * deletion, never what this device has not yet sent.
   */
  async readNotesSlot({ serverOnly = false } = {}) {
    if (!this.#cryptSkey) return { kind: 'undecryptable', error: new Error('Crypt key not loaded') };
    const assertCurrent = this.#sessionFence('notes slot');
    const userHash = this.#currentUserHash;
    const address = await this.#notesSlotAddress(userHash, assertCurrent, { serverOnly });
    if (address.kind === 'unavailable' || address.kind === 'undecryptable' || address.kind === 'invalid') return address;
    if (address.kind === 'none') return { kind: 'absent' };
    const slot = await this.#provenSlotRow(userHash, address.uuid, assertCurrent, { serverOnly });
    if (slot.state === 'unavailable') return { kind: 'unavailable', reason: `the notes slot: ${slot.reason}` };
    if (slot.state === 'absent') return { kind: 'absent' };
    try {
      const value = await this.#decryptJson(slot.row.value_b64);
      assertCurrent();
      return { kind: 'found', value };
    } catch (error) {
      if (error instanceof SessionFencedError) throw error;
      return { kind: 'undecryptable', error };
    }
  }

  /**
   * Saves changes to the notes list (lib/notes/notesOps.ts) to the `notes`
   * slot, as saveSlotJson saves a patch: kept durably as the changes
   * themselves, and planned against the latest verified slot each time they
   * are written, never as a patch planned here. A slot the account record
   * names takes them with or without a connection; the slot itself is made
   * with the first note, which needs the account record proven. Resolves
   * with where the write stands.
   */
  async saveNotesOps(ops) {
    const userHash = this.#currentUserHash;
    const signSkey = this.#signSkey;
    if (!userHash || !signSkey || !this.#cryptSkey) throw new Error('No user is currently logged in');
    const assertCurrent = this.#sessionFence('notes slot write');
    const sameAccount = () => {
      if (this.#currentUserHash !== userHash) throw new Error('The account changed before this write ran; nothing was written');
    };
    const address = await this.#notesSlotAddress(userHash, assertCurrent);
    if (address.kind === 'undecryptable') throw new Error('The account record cannot be read; nothing was changed', { cause: address.error });
    if (address.kind === 'invalid') throw new Error(`The account record cannot be used (${address.reason}); nothing was changed`);
    if (address.kind === 'unavailable') throw new Error(`The notes list cannot be reached on this device now (${address.reason}); nothing was changed`);
    if (address.kind === 'named') {
      const status = await saveStorageNotesOps({ userHash, uuid: address.uuid, notesOps: ops, signSkey });
      sameAccount();
      return status;
    }
    const statuses = [];
    await this.#ensureSlot(NOTES_SLOT, async (uuid) => {
      sameAccount();
      const knownEmpty = (await getKnownStorageRow(userHash, uuid)) === null;
      sameAccount();
      statuses.push(await saveStorageNotesOps({ userHash, uuid, notesOps: ops, signSkey, knownEmpty }));
    }, {
      writeMap: async (mapPatch) => {
        sameAccount();
        statuses.push(await saveStorageJsonPatch({ userHash, uuid: this.#rootSlotUuid(), jsonPatch: mapPatch, signSkey }));
      },
    });
    if (this.#currentUserHash !== userHash) throw new Error('The account changed while this write was out');
    return ['awaiting-approval', 'awaiting-recovery', 'queued'].find((s) => statuses.includes(s)) ?? 'synced';
  }

  async patchSlotJson(name, patch) {
    const userHash = this.#currentUserHash;
    const signSkey = this.#signSkey;
    if (!userHash || !signSkey || !this.#cryptSkey) throw new Error('No user is currently logged in');
    let accepted = null;
    await this.#ensureSlot(name, async (uuid) => {
      // Slot writes queue behind each other; one that runs after an account
      // switch belongs to nobody here.
      if (this.#currentUserHash !== userHash) throw new Error('The account changed before this write ran; nothing was written');
      await this.#readJsonAt(uuid, `The ${name} slot`, { strict: true });
      accepted = await putStorageJsonPatch({ userHash, uuid, jsonPatch: patch, signSkey });
    });
    // Written for its own account; this session no longer holds that key.
    if (this.#currentUserHash !== userHash) throw new Error('The account changed while this write was out');
    return this.#decryptJson(accepted.value_b64);
  }

  async obtainSharedGalleryMapping() {
    const userHash = this.#currentUserHash;
    const signSkey = this.#signSkey;
    if (!userHash || !signSkey || !this.#cryptSkey) throw new Error('No user is currently logged in');
    const assertCurrent = this.#sessionFence('shared gallery mapping');
    const uuid = this.#rootSlotUuid();
    const initial = initialGalleryMapping(this.#cryptSkey);
    return obtainGalleryMapping({
      assertCurrent,
      readLive: async () => {
        const live = await this.#readLiveJson(userHash, uuid, assertCurrent);
        if (live.state === 'undecryptable') throw new Error('The account record on the server cannot be read; nothing was written', { cause: live.error });
        return live.state === 'found' || live.state === 'absent' ? live : { state: 'unknown' };
      },
      readKnown: async () => {
        const row = await getKnownStorageRow(userHash, uuid);
        assertCurrent();
        if (!row?.value_b64) return { state: 'unknown' };
        try {
          return { state: 'found', record: await this.#decryptJson(row.value_b64) };
        } catch (e) {
          throw new Error('The account record on this device cannot be read; nothing was written', { cause: e });
        }
      },
      writePatch: async (jsonPatch) => {
        const write = await upsertStorageJsonPatch({ userHash, uuid, jsonPatch, signSkey });
        const sync = await write.sync;
        if (sync.status === 'failed') throw new Error('The account record could not be saved', { cause: sync.error });
        return sync.status;
      },
    }, initial);
  }

  whenAccountRecordRecovers() {
    const userHash = this.#currentUserHash;
    if (!userHash) return null;
    const storage = getUserStorageCollection(userHash);
    return isLiveNow(storage) ? null : whenLive(storage);
  }

  async publishInitialSharedGallery() {
    const userHash = this.#currentUserHash;
    if (!userHash || !this.#signSkey || !this.#cryptSkey) throw new Error('No user is currently logged in');
    const access = this.#sharedGalleryAccess(userHash, 'shared gallery publication');
    const rootUuid = this.#rootSlotUuid();
    return publishInitialSharedGallery({
      ...access,
      readLegacy: async () => {
        const root = await this.#readLiveJson(userHash, rootUuid, access.assertCurrent);
        if (root.state === 'unknown') return { state: 'unknown' };
        if (root.state === 'undecryptable') return { state: 'malformed', reason: 'the account record does not decrypt' };
        if (root.state === 'absent') return { state: 'found', record: null };
        const ref = avatarsSlotOf(root.record);
        if (ref.state === 'malformed') return ref;
        if (ref.state === 'none') return { state: 'found', record: null };
        const slot = await this.#readLiveJson(userHash, ref.uuid, access.assertCurrent);
        if (slot.state === 'undecryptable') return { state: 'malformed', reason: 'the avatars slot does not decrypt' };
        return slot.state === 'found' ? slot : { state: 'unknown' };
      },
      readSharedRow: async (mapping) => {
        const address = { ownerHash: userHash, galleryUuid: mapping.galleryUuid };
        return readSharedGalleryRow(await fetchGalleryRow(address), address, galleryKeyFromB64(mapping.galleryKeyB64), getVerifiedSignPkey);
      },
    });
  }

  async publishSharedGalleryRecord(record) {
    const userHash = this.#currentUserHash;
    if (!userHash || !this.#signSkey || !this.#cryptSkey) throw new Error('No user is currently logged in');
    return publishSharedGalleryRecord(this.#sharedGalleryAccess(userHash, 'shared gallery publication'), record);
  }

  #sharedGalleryAccess(userHash, step) {
    const signSkey = this.#signSkey;
    return {
      ownerHash: userHash,
      assertCurrent: this.#sessionFence(step),
      obtainMapping: () => this.obtainSharedGalleryMapping(),
      writeRow: async (mapping, valueB64) => {
        const write = await upsertStorageRow({ userHash, uuid: mapping.galleryUuid, valueB64, hashB64: null, signSkey });
        return write.sync;
      },
    };
  }

  #sessionFence(step) {
    const userHash = this.#currentUserHash;
    const session = currentSessionToken();
    if (!userHash || !session || session.userHash !== userHash) throw new SessionFencedError(`${step}: no session for this account`);
    return () => {
      if (this.#currentUserHash !== userHash || !sameSessionToken(session, currentSessionToken())) {
        throw new SessionFencedError(`${step}: the account changed; nothing more was written`);
      }
    };
  }

  async #readLiveJson(userHash, uuid, assertCurrent) {
    const live = await getLiveServerState(userHash, uuid);
    assertCurrent();
    if (live.state === 'absent') return { state: 'absent' };
    if (live.state !== 'found') return { state: 'unknown' };
    const verdict = await verifyReplicatedRow('user_storage', live.row, getVerifiedSignPkey);
    assertCurrent();
    if (verdict.status !== 'verified') return { state: 'unknown' };
    if (wireBool(live.row.deleted_flag) || !live.row.value_b64) return { state: 'absent' };
    try {
      return { state: 'found', record: await this.#decryptJson(live.row.value_b64) };
    } catch (error) {
      return { state: 'undecryptable', error };
    }
  }

  async loadAcceptedSlotJson(name) {
    const userHash = this.#currentUserHash;
    if (!userHash || !this.#cryptSkey) return { state: 'unknown' };
    const assertCurrent = this.#sessionFence(`accepted ${name} slot`);
    const uuid = await this.#slotUuid(name);
    assertCurrent();
    if (!uuid) return { state: 'unknown' };
    let accepted = null;
    try {
      accepted = await getAccepted('user_storage', entityKeyFor(userHash, uuid), userHash);
    } catch {
      accepted = null;
    }
    assertCurrent();
    const live = await getLiveServerState(userHash, uuid);
    assertCurrent();
    const verifiedLive = live.state === 'found'
      && (await verifyReplicatedRow('user_storage', live.row, getVerifiedSignPkey)).status === 'verified'
      ? live.row : null;
    assertCurrent();
    const freshest = [accepted, verifiedLive].filter(Boolean)
      .reduce((a, b) => (!a || Number(b.owner_timestamp) > Number(a.owner_timestamp) ? b : a), null);
    if (!freshest) return { state: 'unknown' };
    if (wireBool(freshest.deleted_flag) || !freshest.value_b64) return { state: 'found', record: null };
    return { state: 'found', record: await this.#decryptJson(freshest.value_b64) };
  }

  /**
   * The current profile photo as this device shows it in the account list
   * and menu: kept in the local registry next to the card, never published.
   * The photos themselves live in the avatars slot (lib/avatars/gallery).
   */
  async setLocalAvatar({ avatarId, dataUrl }) {
    if (!this.#currentUserHash) throw new Error('No user is currently logged in');
    return this.#updateActiveCard({ avatar: dataUrl, avatarId });
  }

  // The key every storage slot's JSON is sealed with. The salt names the
  // first thing it sealed; it stays, or every stored slot stops opening.
  async #deriveKeyFromCryptSkey() {
    return deriveStorageKey(this.#cryptSkey);
  }
}
