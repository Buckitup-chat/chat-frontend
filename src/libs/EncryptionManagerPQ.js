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
import { drainPendingWrites, resumePendingWrites, stopDrainLoop, deliverStoredWrite, holdWrites, IngestError, DurabilityError, sendMutationsAndAwaitShape } from '@/lib/data/ingest';
import { verifyUserCard } from '@buckitup/pq-client/verifyCard';
import { clearCardRefusal, setCardRefusal } from '@/lib/data/cardRefusal';
import {
  PERSONA_VERSIONS, accountPersonas, accountPersonasV2, derivePersona, derivePersonaV2, wipePersona, wipePersonaV2,
} from '@buckitup/pq-client/personas';
import {
  INSERT_ONLY, KEYRING_DETACHED, PERSONA_MIGRATION, keyringRestorePatch, movedPersonaEnded, personaVersionOf, planKeyringCopyRestore, planKeyringSnapshotRestore,
  readKeyringDetached,
} from '@buckitup/pq-client/keyring';
import { toBytes } from '@buckitup/pq-client/signature';
import { rowMutation } from '@buckitup/pq-client/rows';
import { nextOwnerTimestamp } from '@/lib/data/time';
import {
  PERSONAS_SLOT, PersonaReadUnavailableError, entriesOf, lowestFreeIndex, personasPatch, readServerCard, scanPersonaCardsByVersion,
} from '@/lib/personas/personas';
import {
  KEYRING_SLOT, KeyringRefusedError, cardOf, checkAccount, describeKeyringDamage, keyringPatch, keysOf, personaMigrationPatch, readKeyring, serverOrigin,
} from '@/lib/keyring/keyring';
import { listAccountPersonas, walkSet, wipeSource } from '@/lib/identitySet/identitySet';
import { keyringRecordOf, personaKeyringEntry, placeOf } from '@/lib/personas/personaMigration';
import { MASTER_SWITCH_PREFIX, MasterSwitchRefusedError, isMasterSwitchMarker, leftoverVault } from '@/lib/identitySet/masterSwitch';
import { readShapeOnce } from '@/lib/data/shapeRead';
import { createRecoveryScheduler, onIntentWaiting, onServerAnswered } from '@/lib/data/intentRetry';
import {
  storeUserCardIntentUnderLock, storeCardIntentUnderLock, withCardLock, decideCardConstruction, acceptedCardTimestamp,
  BootstrapCardRejectedError, CardAuthoringBlockedError, freshestOwnCard, readServerCardVerdict,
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
import { cardKeyFields, contactSkeyBytes } from '@buckitup/pq-client/identity';
import { accountSeedFromHex, accountSeedToPhrase } from '@buckitup/pq-client/accountSeed';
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
import { getStorageRow, getKnownStorageRow, getStorageSyncStatus, putStorageRow, putStorageJsonPatch, saveStorageJsonPatch, saveStorageNotesOps, upsertStorageJsonPatch, upsertStorageRow } from '@/lib/data/userStorage';
import { getLiveServerState, getLiveServerStateWithin, entityKeyFor } from '@/lib/data/userStorageBase';
import { getAccepted } from '@/lib/data/acceptedSnapshot';
import { verifyReplicatedRow } from '@/lib/data/rowVerification';
import { getVerifiedSignPkey } from '@/lib/data/cardRegistry';
import { SessionFencedError, pinActiveSession, assertSessionUnchanged } from '@/lib/data/sessionGuard';
import { serialized } from '@/lib/data/serialized';
import { wireBool } from '@buckitup/pq-client/schema';
import { obtainGalleryMapping, initialGalleryMapping } from '@/lib/avatars/galleryMapping';
import { setStorageJsonCodec, NOTES_LIVE_WAIT_MS, mergeJsonPatch, stripPatchDirectives } from '@/lib/data/storageIntent';
import { kvGet, kvSet, kvDelete } from '@/lib/data/localStore';
import { publishVault, assertVaultReadableAnonymously } from '@/lib/recovery/vault';
import { PASSKEY_RECOVERY_SLOT, recoverySalt, renewPasskeyRecoveryAtLogin } from '@/lib/recovery/passkeyRecovery';
import { assertBackupConsistent } from '@/lib/backupContents';
import { readVaultAccountSeed, writeNewVaultAccount, writeSeededVaultAccount, VaultOccupiedError } from '@/lib/accountSeedVault';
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

// The device's account list ('pq-vaults-registry'): one entry per account,
// `{ user_hash, vaultId, vaultLock, name, ...card keys, userStorage }`. The
// builders below return the list unchanged (the same array) when nothing
// matches, so #changeRegistry writes nothing. An item of the list that is
// not an object is never an entry: kept as it is when the list is written,
// left out when it is shown — as pq-client treats it.
const REGISTRY_KEY = 'pq-vaults-registry';
const isRecord = (entry) => typeof entry === 'object' && entry !== null;
const isEntryOf = (entry, userHash, ifVaultId) => isRecord(entry) && entry.user_hash === userHash && (ifVaultId == null || entry.vaultId === ifVaultId);

// The entries of `userHash` (and of vault `ifVaultId`, when given) with
// `patch`'s fields, or replaced by `patch(entry)` when it is a function.
const replaceEntry = (cards, userHash, patch, { ifVaultId } = {}) => {
  let changed = false;
  const next = cards.map((entry) => {
    if (!isEntryOf(entry, userHash, ifVaultId)) return entry;
    changed = true;
    return typeof patch === 'function' ? patch(entry) : { ...entry, ...patch };
  });
  return changed ? next : cards;
};

const upsertEntry = (cards, card) => (cards.some((entry) => isEntryOf(entry, card.user_hash))
  ? replaceEntry(cards, card.user_hash, card)
  : [...cards, card]);

const removeEntry = (cards, userHash, { ifVaultId } = {}) => {
  const next = cards.filter((entry) => !isEntryOf(entry, userHash, ifVaultId));
  return next.length === cards.length ? cards : next;
};

// `cards` through `fn`, which may be async; null results are dropped.
// An item that is not an object is kept as it is, never given to `fn`.
const mapEntries = async (cards, fn) => {
  const next = [];
  for (const entry of cards) {
    if (!isRecord(entry)) {
      next.push(entry);
      continue;
    }
    const mapped = await fn(entry);
    if (mapped) next.push(mapped);
  }
  return next.length === cards.length && next.every((entry, i) => entry === cards[i]) ? cards : next;
};

// An entry once restore `mark` ({ userHash, replacedCard }) of vault
// `vaultId` has failed: the restore's entry goes, or becomes the one it
// replaced; any other entry stays as it is. Only an entry of that user and
// that vault is the restore's: with no vault ID, none is.
const afterFailedRestore = (entry, vaultId, mark) => (vaultId != null && mark?.userHash != null && isEntryOf(entry, mark.userHash, vaultId)
  ? (mark.replacedCard ?? null)
  : entry);
export { afterFailedRestore as _afterFailedRestoreForTests };

// Writes of the account list in this tab, one at a time: under the
// 'pq-restore' Web Lock across tabs where there is one (#changeRegistry),
// and in this queue always — a page without Web Locks (an insecure
// context, such as a node served over plain HTTP) has only this.
const registryQueue = new Map();
const inRegistryQueue = (run) => serialized(registryQueue, REGISTRY_KEY, run);

// How long a write of the account list made outside the restore lock waits
// for it; then it is made without it, as it was before the lock was taken.
// The lock is held through a passkey prompt or a vault copy (passkey change,
// master change, restore), which can take a while: this bounds a lock that
// is lost or stuck, not a slow prompt, so it is well above one.
let registryLockWaitMs = 60_000;
/** @param {number} ms */
export const _setRegistryLockWaitForTests = (ms) => {
  const previous = registryLockWaitMs;
  registryLockWaitMs = ms;
  return previous;
};

// `run` under 'pq-restore' when the lock is had within registryLockWaitMs;
// without it when there are no Web Locks, the request is refused, or the
// wait runs out — the list is still written, as it was before.
const withRestoreLockIfAvailable = async (run) => {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks?.request) return run();
  let granted = false;
  const waited = new AbortController();
  const timer = setTimeout(() => waited.abort(), registryLockWaitMs);
  try {
    return await locks.request('pq-restore', { signal: waited.signal }, () => {
      granted = true;
      clearTimeout(timer);
      return run();
    });
  } catch (e) {
    if (granted) throw e;
    console.warn('[EncryptionManagerPQ] the account list is written without the restore lock:', e?.name ?? e);
    return run();
  } finally {
    clearTimeout(timer);
  }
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

/** The derived signer of persona `index` of derivation `version`: an unversioned one is v1. */
const personaSigner = (index, version) => (version === 2 ? { kind: 'persona', index, version: 2 } : { kind: 'persona', index });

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
    // The session signs with the contact key as hex; a checked payload (or a
    // keyring entry stored as it came) may spell it in base64, read as the SDK reads it.
    contactSkey: bytesToHex(contactSkeyBytes(keys.contact_skey)),
    metaSeed: typeof keys.meta_seed === 'string' && keys.meta_seed ? keys.meta_seed : null,
    // checkAccount has proved a present seed derives every one of these keys
    accountSeed: keys.account_seed === undefined ? null : keys.account_seed.toLowerCase(),
  };
};

/** The open identity was made without a seed, so it has no recovery phrase. */
export class RecoveryPhraseUnavailableError extends Error {
  constructor() {
    super('This account was created without a recovery phrase.');
    this.name = 'RecoveryPhraseUnavailableError';
  }
}

/** This device's sign-in is not a PRF passkey, so it cannot be checked again on demand. */
export class PasskeyCheckUnavailableError extends Error {
  constructor() {
    super('The recovery phrase is shown only after a passkey check, and this device signs in without a passkey that can be checked again.');
    this.name = 'PasskeyCheckUnavailableError';
  }
}

/**
 * A backup that would change how this device's vault holds the account: its
 * recovery seed added to keys kept without one, or a seedless copy whose keys
 * are not the ones the stored seed derives. Nothing was written.
 */
export class AccountSeedConflictError extends Error {
  constructor(cause) {
    super('This account is already on this device in another form. Remove it from this device, then restore the backup.', cause ? { cause } : undefined);
    this.name = 'AccountSeedConflictError';
  }
}

/**
 * Whether `stored` and `given` (each bytes, or text `decode` reads) are the
 * same key: compared as bytes, so two spellings of one key agree. Both absent
 * agree; one absent, or text that does not decode, never does.
 */
/** The master's vault entry holding a copy of its keyring record (#writeKeyringCopy). */
const KEYRING_COPY = 'keyring_copy';
// A keyring patch applied to `record` as the server applies it — its keyed
// maps entry by entry, its insert-only guards checked against `record` — with
// the directives stripped.
const applyKeyringPatch = (record, patch) => stripPatchDirectives(mergeJsonPatch(record ?? {}, patch));
/**
 * The keyring copies of earlier masters of this device, carried from vault to
 * vault by each change of master (#carryKeyringCopies): `{ [owner]: record }`,
 * one per owner. Never read as the current master's: a change of master that
 * makes one of these owners the master again makes its record that vault's
 * KEYRING_COPY.
 */
const KEYRING_COPIES_RETAINED = 'keyring_copies_retained';
/** The restored master's vault entry holding a backup file's keyring snapshot until it is merged (#mergeKeyringSnapshot). */
const KEYRING_SNAPSHOT = 'keyring_snapshot';
/** The master's vault entry holding what this server said of its added accounts' cards (#recordCardProof). */
const KEYRING_CARDS = 'keyring_cards';
/**
 * The pending snapshots (KEYRING_SNAPSHOT) and card proofs (KEYRING_CARDS) of
 * earlier masters of this device, carried as KEYRING_COPIES_RETAINED is
 * (#carryKeyringCopies): `{ [owner]: record }`, each record as its owner's
 * vault held it. Never read as the current master's.
 */
const KEYRING_SNAPSHOTS_RETAINED = 'keyring_snapshots_retained';
const KEYRING_CARDS_RETAINED = 'keyring_cards_retained';
/** Why an added account this server confirmed before does not open now (activateKeyringAccount). */
const CARD_REFUSAL_TEXT = {
  missing: 'This account cannot be opened: the server no longer has its card.',
  deleted: 'This account cannot be opened: its card was deleted on the server.',
  invalid: 'This account cannot be opened: its card on the server does not match the account.',
};
/** How often an added account opened offline asks the server for its card again, besides 'online' events. */
const CARD_RECHECK_MS = 30_000;

/** Whether card row `row` carries the same public keys, byte for byte, as card `card`. */
const sameCardKeys = (row, card) => row?.user_hash === card?.user_hash
  && sameKeyBytes(row.sign_pkey, card.sign_pkey, base64Bytes)
  && sameKeyBytes(row.crypt_pkey, card.crypt_pkey, base64Bytes)
  && sameKeyBytes(row.contact_pkey, card.contact_pkey, base64Bytes);

const sameKeyBytes = (stored, given, decode) => {
  if (stored == null || given == null) return stored == null && given == null;
  try {
    const a = stored instanceof Uint8Array ? stored : decode(stored);
    const b = given instanceof Uint8Array ? given : decode(given);
    return a.length === b.length && a.every((byte, i) => byte === b[i]);
  } catch {
    return false;
  }
};

/**
 * A checked backup's hex keys in the spelling the SDK writes into a vault:
 * lowercase hex, the contact key decoded as the SDK reads it (hex or base64).
 */
const canonicalHexKeys = (keys) => ({
  evm_skey: keys.evm_skey.toLowerCase(),
  contact_skey: bytesToHex(contactSkeyBytes(keys.contact_skey)),
  meta_seed: keys.meta_seed ? keys.meta_seed.toLowerCase() : keys.meta_seed,
});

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
  // Orders refreshes of #localUserCards after account-list writes (#changeRegistry).
  #registryRefresh = 0;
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
  // The open identity's account seed (account/v1), hex, when it has one:
  // checked against its keys before it is adopted with them, and exported
  // with them (exportVaultKeys). Null for an account created without one.
  #accountSeed = null;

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
    const listed = this.#localUserCards.find((card) => card.user_hash === owner);
    if (listed && this.#activeCard?.user_hash !== owner) {
      const edited = { ...listed, ...change };
      const written = await this.#changeRegistryOrKeep(async (cards) => replaceEntry(await this.#shownEntriesOf(cards, owner), owner, change));
      assertCurrent();
      // Removed meanwhile by another writer: the edit holds for this session.
      return written.find((card) => isEntryOf(card, owner)) ?? edited;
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
    const registry = await this.#readEntries();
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
      // Only the vault's fields: a rename of the entry made elsewhere stays.
      const written = await this.#changeRegistry((cards) => {
        const next = replaceEntry(cards, userHash, { vaultId: newVaultId, vaultLock: 'prf' }, { ifVaultId: oldVault.id });
        if (next === cards) throw new Error('The account vault changed while its new passkey was made.');
        return next;
      }, { restoreLockHeld: true });
      committed = true;
      this.#currentVault = newVault;
      this.#loginPasskeyFlags = null;
      oldVault.lock();
      try {
        await this.#clearAccountVault(oldVault.id, 'prf');
        await this.#rawStore.remove(markerKey);
      } catch (e) {
        console.warn('[EncryptionManagerPQ] the old passkey vault will be cleared on next start:', e);
      }
      return { card: written.find((entry) => isEntryOf(entry, userHash, newVaultId)), oldCredentialId: oldLock.credentialId, newCredentialId: created.lock.credentialId };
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
    const registry = await this.#readEntries();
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
   * Makes added account `userHash` of the person's set — a persona kept in a
   * keyring with its keys, v1 or v2, too — the master on this
   * device (task-subaccounts-client.md § Switching the master): the account
   * this device's passkey opens from now on. Other devices keep their own
   * master; nothing on the server says which account is a device's master.
   *
   * Each step is durable before the next begins:
   * 1. the old master goes into the new master's keyring, written as the new
   *    master and read back from the server's copy as a standalone entry with
   *    its full keys: keyrings are followed one way only, and this is the new
   *    master's path back to the old one;
   * 2. a record of the change (MASTER_SWITCH_PREFIX) is written;
   * 3. the new master's vault is made under the same passkey — one prompt, a
   *    new salt on the same credential — its keys written, then opened again
   *    from what is stored and checked, and the keyring copies the old vault
   *    retains carried into it and read back (#carryKeyringCopies);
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
    // A persona only listed, its keys in no keyring, has nothing to make a vault of.
    if (found?.kind === 'persona') {
      if (found.owner !== walk.master) wipeSource(found.owner);
      throw new MasterSwitchRefusedError('persona', 'This persona cannot be the master until its keys are kept in your keyring. Open your account again to move it there, then try again.');
    }
    if (!found) {
      // Listed through a damaged entry only: one whose keys, or whose persona index, do not check out.
      const damaged = walk.nodes.find((node) => node.userHash === userHash && node.damaged);
      if (damaged) throw new MasterSwitchRefusedError('damaged', `This account cannot be the master: ${damaged.damaged}`);
      throw new MasterSwitchRefusedError('not-found', 'This account is not in your set now, or cannot be read. Try again when you are online.');
    }
    // A keyring entry, a persona's of either version included: the walk opened
    // it only with its lineage verified (its index derives its user_hash under
    // its owner's keys), and its keys must check out against its card. Its
    // owner's entry, lineage and all, stays as it is.
    const check = this.#masterKeysCheckOut(found.entry);
    if (!check.ok) throw new MasterSwitchRefusedError('damaged', `This account cannot be the master: ${check.reason}`);
    const newCard = cardOf(found.entry.card);
    const newKeys = keysOf(found.entry.keys);
    const oldBackup = await this.exportBackup(this.#activeIdentityCard());
    masterCurrent();

    // 1. The new master's path back to the old one, confirmed on the server.
    await this.#activateIdentity(newCard, newKeys);
    try {
      const retained = await this.#retainedKeyringEntry(oldVault, userHash, oldMaster);
      await this.#keepInKeyring(oldBackup, oldCard.name, { owner: userHash, assertCurrent: this.#sessionFence('master change'), retained });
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
      await this.#carryKeyringCopies(oldVault, oldMaster, newVault, userHash);
      await this.#rawStore.set(`pq-vault-owner-${newVaultId}`, userHash);
      if (!current()) throw new SessionFencedError('The account changed while its new vault was made.');
      // The old master's entry becomes the new master's, whole: none of the old
      // account's fields (its name, its photo) carry over to another account.
      await this.#changeRegistry((cards) => {
        const next = replaceEntry(cards, oldMaster, () => newRegistryCard, { ifVaultId: oldVault.id });
        if (next === cards) throw new Error('The account vault changed while the change was made.');
        return next;
      }, { restoreLockHeld: true });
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

  // Account `backup` held in the keyring of `owner`, the account the session
  // is open as, with the same keys, as the server's own copy of the slot
  // shows. An entry already there is kept as it is when its full keys are
  // these and any persona lineage it carries derives its user_hash under
  // `owner`'s keys (#ownerKeyring); one that is there but does not check out
  // is never replaced, and the change is refused; so is it when a detach of
  // the account is known — in the server's slot, or in this device's copy of
  // it (a null entry or a tombstone) — which is never written over, and when
  // either cannot be read. When the server's slot proves no entry and no
  // detach of it, `retained` — `owner`'s entry for the account as the keyring
  // copy this vault retains of `owner` holds it — is written, lineage and
  // all, if it checks out under `owner`'s keys as a keyring entry, carries a
  // persona lineage that derives its user_hash, and holds exactly the
  // account's keys. Otherwise a standalone entry of the account's own
  // validated keys is written: the change's own way back, so not refused as
  // one of `owner`'s personas, as an addition to the keyring is. Either write
  // is insert-only, checked again where it lands against an entry and a
  // tombstone of the account, and is read back from the server.
  async #keepInKeyring(backup, label, { owner, assertCurrent, retained = null }) {
    const target = backup.identity.user_hash;
    const offline = (cause) => new MasterSwitchRefusedError('offline', 'Your account could not be added to the other account on the server, so nothing was changed. Try again when you are online.', { cause });
    const conflict = (reason) => new MasterSwitchRefusedError('conflict', `The other account already holds yours, but its entry does not check out (${reason}), so nothing was changed.`);
    // Compared as the bytes they spell, each field decoded as the SDK reads it
    // (a valid entry may spell hex in capitals, or the contact key in base64);
    // a field that does not decode never matches.
    const sameKeys = ({ keys }) => sameKeyBytes(keys.sign_skey, backup.keys.sign_skey, base64Bytes)
      && sameKeyBytes(keys.crypt_skey, backup.keys.crypt_skey, base64Bytes)
      && sameKeyBytes(keys.evm_skey, backup.keys.evm_skey, hexToBytes)
      && sameKeyBytes(keys.contact_skey, backup.keys.contact_skey, contactSkeyBytes)
      && (!backup.keys.meta_seed || sameKeyBytes(keys.meta_seed ?? null, backup.keys.meta_seed, hexToBytes))
      && (!backup.keys.account_seed || sameKeyBytes(keys.account_seed ?? null, backup.keys.account_seed, hexToBytes));
    let detached = false;
    let slotMissing = false;
    const held = async () => {
      const found = await this.#serverKeyringEntry(owner, target, assertCurrent);
      detached = found.kind === 'absent' && !!found.detached;
      slotMissing = found.kind === 'absent' && !!found.slotMissing;
      if (found.kind === 'damaged') throw conflict(found.reason);
      if (found.kind === 'found' && !sameKeys(found.entry)) throw conflict('its keys are not your account\'s');
      return found.kind;
    };
    const before = await held();
    if (before === 'found') return;
    if (before === 'unavailable') throw offline(new Error('the server\'s keyring cannot be read'));
    // A detach of the old master in the new master's keyring is kept: the change does not write over it.
    const detachedRefusal = () => new MasterSwitchRefusedError('detached', 'The other account has detached yours, so it cannot be your way back. Nothing was changed. Add your account to it again first, then try again.');
    if (detached) throw detachedRefusal();
    // This device's view of the slot, read as the keyring is listed: its own
    // row while unsent, never one the server refused for good (#readProvenSlotJson).
    let onDevice;
    try {
      const slot = await this.#readProvenSlotJson(KEYRING_SLOT, owner, assertCurrent);
      if (slot.kind === 'unavailable') throw new Error(slot.reason);
      onDevice = slot.kind === 'found' ? slot.value : null;
    } catch (e) {
      throw offline(e);
    }
    assertCurrent();
    if (onDevice?.entries?.[target] === null || readKeyringDetached(onDevice).has(target)) throw detachedRefusal();

    // A replacement row starts empty on the server. Restore what this device
    // can still verify explicitly, so the insert keeps the other identities
    // and detach records even though the old row is no longer a signing base.
    const repair = slotMissing && onDevice
      ? planKeyringCopyRestore(null, onDevice, this.#ownerKeyring(owner, onDevice).entries)
      : null;
    const restoredEntry = repair?.restore[target];
    if (restoredEntry && !sameKeys(restoredEntry)) throw conflict('its keys are not your account\'s');
    let entry = restoredEntry ?? this.#checkedRetainedEntry(owner, target, retained, sameKeys);
    if (!entry) {
      const check = checkAccount({ identity: backup.identity, keys: backup.keys });
      if (!check.ok) throw new MasterSwitchRefusedError('damaged', `Your account cannot be added to the other account: ${check.reason}`);
      const card = cardOf(backup.identity);
      entry = {
        label: String(label ?? '').trim() || card.name || 'Added account',
        server: serverOrigin(''),
        card,
        keys: keysOf(backup.keys),
        added_at: Math.floor(Date.now() / 1000),
      };
    }
    // Written only where the base it lands on holds no entry of the account and no tombstone of it.
    const wayBack = { ...keyringPatch({ [target]: entry }), [INSERT_ONLY]: { entries: { [target]: { [KEYRING_DETACHED]: target } } } };
    const patch = restoredEntry ? repair.patch : mergeJsonPatch(repair?.patch ?? null, wayBack);
    const saved = await this.saveSlotJson(KEYRING_SLOT, patch);
    assertCurrent();
    if (saved.status !== 'synced') throw offline(new Error(`the keyring write is ${saved.status}`));
    const after = await held();
    if (after === 'found') {
      if (!entry.persona) {
        // What the server says of its card now, for opening it offline later.
        await this.#confirmKeyringCard(owner, target, entry.card).catch((e) => console.warn('[keyring] the account\'s card was not checked:', e?.name ?? 'error'));
        assertCurrent();
      }
      return;
    }
    if (detached) throw detachedRefusal();
    throw offline(new Error('the server\'s keyring does not hold the account'));
  }

  // The keyring entry for `userHash` in `owner`'s slot as the server holds
  // it, never this device's copy, read with `owner`'s persona lineage
  // checked: `found` with the entry, `damaged` with why when the slot holds
  // one that does not check out, `absent`, or `unavailable`.
  async #serverKeyringEntry(owner, userHash, assertCurrent) {
    const address = await this.#provenSlotAddress(KEYRING_SLOT, owner, assertCurrent);
    if (address.kind === 'none') return { kind: 'absent', slotMissing: true };
    if (address.kind !== 'named') return { kind: 'unavailable' };
    const slot = await this.#provenSlotRow(owner, address.uuid, assertCurrent, { serverOnly: true });
    if (slot.state === 'unavailable') return { kind: 'unavailable' };
    if (slot.state === 'absent') return { kind: 'absent', slotMissing: true };
    const value = await this.#decryptJson(slot.row.value_b64);
    assertCurrent();
    const keyring = this.#ownerKeyring(owner, value);
    const entry = keyring.entries.get(userHash);
    if (entry) return { kind: 'found', entry };
    const view = keyring.views.find((v) => v.userHash === userHash);
    if (view) return { kind: 'damaged', reason: view.damaged ?? 'it is damaged' };
    return { kind: 'absent', detached: value?.entries?.[userHash] === null || readKeyringDetached(value).has(userHash) };
  }

  // `owner`'s entry for `userHash` in the keyring copy `vault` retains of
  // `owner` (KEYRING_COPIES_RETAINED), as stored; null when there is none.
  async #retainedKeyringEntry(vault, owner, userHash) {
    try {
      const retained = JSON.parse((await vault.get(KEYRING_COPIES_RETAINED)) ?? 'null');
      const entry = retained?.[owner]?.entries?.[userHash];
      return entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : null;
    } catch {
      return null;
    }
  }

  // `retained` as stored, when it is a valid entry of `owner`'s keyring for
  // `userHash` (card, keys and persona lineage checked under `owner`'s keys,
  // #ownerKeyring), carries a persona lineage, and `sameKeys` holds for it.
  #checkedRetainedEntry(owner, userHash, retained, sameKeys) {
    if (!retained) return null;
    const entry = this.#ownerKeyring(owner, { entries: { [userHash]: retained } }).entries.get(userHash);
    return entry?.persona && sameKeys(entry) ? retained : null;
  }

  // An account's keys, as an import writes them, in `vault`. The arrays are
  // the vault's once set (it may keep the very array), so they are not wiped here.
  // A seeded account is written by the SDK from its seed, which a checked
  // backup proves derives exactly these keys.
  async #writeAccountKeys(vault, keys) {
    if (keys.account_seed !== undefined) return writeSeededVaultAccount(vault, keys.account_seed);
    const canonical = canonicalHexKeys(keys);
    await vault.set('sign_skey', base64Bytes(keys.sign_skey));
    await vault.set('crypt_skey', base64Bytes(keys.crypt_skey));
    await vault.set('evm_skey', canonical.evm_skey);
    await vault.set('contact_skey', canonical.contact_skey);
    if (canonical.meta_seed) await vault.set('meta_seed', canonical.meta_seed);
  }

  // `vault` holds the keys of `card`'s account, exactly `keys`; throws otherwise.
  // The keys are compared as the bytes they spell, each decoded as the SDK
  // reads that field: a checked backup may spell hex in capitals, or the
  // contact key in base64, where the vault keeps the SDK's lowercase hex.
  async #checkAccountVault(vault, card, keys) {
    const stored = await this.#readVaultKeys(vault);
    try {
      const same = stored.signSkey instanceof Uint8Array && this.#signKeyMatchesIdentity(stored.signSkey, card)
        && sameKeyBytes(stored.signSkey, keys.sign_skey, base64Bytes)
        && stored.cryptSkey instanceof Uint8Array && sameKeyBytes(stored.cryptSkey, keys.crypt_skey, base64Bytes)
        && sameKeyBytes(stored.evmSkey, keys.evm_skey, hexToBytes)
        && sameKeyBytes(stored.contactSkey, keys.contact_skey, contactSkeyBytes)
        && sameKeyBytes((await vault.get('meta_seed')) ?? null, keys.meta_seed ?? null, hexToBytes)
        && sameKeyBytes(stored.accountSeed, keys.account_seed ?? null, hexToBytes);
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

  // A new account derives every key from its seed (account/v1), the EVM key
  // and the guardian meta seed included; the seed is kept with them and
  // reaches every device the way they do.
  async #writeNewAccount(userVault, name) {
    const { user_hash: userHash, ...cardKeys } = await writeNewVaultAccount(userVault);

    const identity = {
      user_hash: userHash,
      vaultId: userVault.id,
      vaultLock: isPrfVault(userVault) ? 'prf' : 'legacy',
      name,
      ...cardKeys,

      userStorage: {}
    };

    await this.#changeRegistryOrKeep((cards) => upsertEntry(cards, identity));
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

    let identity = this.#localUserCards.find(i => i.user_hash === userHash);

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
        const staleVaultId = identity.vaultId;
        identity = { ...identity, vaultId: vault.id };
        // Takes 'pq-restore': never reached under it, where every vault opened (restore, master change) is PRF.
        await this.#changeRegistryOrKeep((cards) => replaceEntry(cards, userHash, { vaultId: vault.id }, { ifVaultId: staleVaultId }));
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
  // leaving the identity wipes. The seed, when the vault has one, is the one
  // the SDK checked against these keys; a seed that does not derive them
  // refuses the vault.
  async #readVaultKeys(vault) {
    const keys = {
      signSkey: this.#normalizeKey(await vault.get('sign_skey')),
      cryptSkey: this.#normalizeKey(await vault.get('crypt_skey')),
      evmSkey: await vault.get('evm_skey'),
      contactSkey: await vault.get('contact_skey'),
      metaSeed: null,
      accountSeed: null,
    };
    // A signing key that does not load leaves nothing to check the seed
    // against; every caller refuses such a vault with its own error.
    if (!(keys.signSkey instanceof Uint8Array)) return keys;
    try {
      keys.accountSeed = await readVaultAccountSeed(vault);
    } catch (e) {
      keys.signSkey?.fill?.(0);
      keys.cryptSkey?.fill?.(0);
      throw e;
    }
    return keys;
  }

  // `userHash`'s keys become the session's, opened for its bootstrap: the
  // stores seal for it from here, and #activateSession makes it the session.
  #adoptKeys(userHash, { signSkey, cryptSkey, evmSkey, contactSkey, metaSeed, accountSeed = null }) {
    this.#signSkey = signSkey;
    this.#cryptSkey = cryptSkey;
    this.#evmSkey = evmSkey;
    this.#contactSkey = contactSkey;
    this.#metaSeed = metaSeed;
    this.#accountSeed = accountSeed;
    if (!(this.#cryptSkey instanceof Uint8Array)) {
      console.warn('Crypt key not found in vault, storage slots will not open');
    }
    this.#bootstrapUserHash = userHash;
  }

  #activateSession(userHash, identity) {
    this.#bootstrapUserHash = null;
    this.#identityCard = Promise.resolve({ state: 'none' });
    this.#identityCardNow = { userHash, state: 'none' };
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
    // Background as well, in this order on the account's persona queue: the
    // keyring copy in the vault is reconciled with the server's keyring, then
    // the identity's v1 personas move into its keyring.
    this.#startKeyringCopy();
    this.#startKeyringSnapshot();
    this.#startPersonaMigration();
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
        userHash: this.#personaUserHash(userHash, signer.index, signer.version ?? 1),
        signingKey: async () => this.#withPersona(userHash, signer.index, (persona) => persona.signSkey.slice(), signer.version ?? 1),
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
      : given.kind === 'persona' ? personaSigner(given.index, given.version)
        : { kind: 'note-peer', noteId: given.noteId };
    const account = this.#currentUserHash;
    return {
      signer,
      userHash: this.#derivedSigner(account, signer).userHash,
      // Signed when asked, and only while its account is open.
      row: (ownerTimestamp) => {
        if (signer.kind === 'persona') {
          return this.#withPersona(account, signer.index, (persona) => signedUserCard({ ...persona, cardName: name }, ownerTimestamp, name), signer.version ?? 1);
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
    this.#accountSeed = null;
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

  /** Recovery runs through the account's scheduler, created by #startOutboxDrain. */
  #recoverIntents(userHash) {
    if (this.#intentRecoveryUser === userHash) this.#intentRecovery?.trigger();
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
    this.#intentWaitingUnsubscribe = onIntentWaiting((waitingUserHash, opts) => {
      if (waitingUserHash === userHash) this.#intentRecovery?.intentWaiting(opts);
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
    holdWrites(null);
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
    this.#accountSeed = null;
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

  // `offline`: an added account of the master `offline.owner`, which may open
  // without the live card check when that check cannot be completed and
  // `offline.proven()` finds a card this server confirmed (#provenOfflineCard).
  // Nothing is then published or marked accepted, and the identity's writes
  // are held until the check passes once the server answers (#checkCardOnReconnect).
  async #activateIdentity(given, keys, { offline = null } = {}) {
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
      let published;
      try {
        published = await this.#passBootstrapCard(userHash, { mode: 'sign-in', card, deferDelivery: true });
      } catch (e) {
        if (!offline || !(e instanceof CardAuthoringBlockedError) || e.reason !== 'shape_unavailable' || !(await offline.proven())) throw e;
        published = 'offline';
      }
      if (!ours()) throw new SessionFencedError('The account was closed or signed in again while the identity was opening.');
      if (published === 'deferred') throw new LoginDeferredError(userHash);
      if (published === 'offline') holdWrites(userHash);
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
    if (offline) this.#checkCardOnReconnect(userHash, card, offline.owner);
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
  // Derived from the master's keys and an index. A v1 persona is listed in
  // the master's `personas` slot (or moved into its keyring); a v2 persona,
  // which has a seed of its own, is kept in its keyring with its full keys.
  // Both share one index space. No persona key is kept in the session: each
  // use derives what it needs and wipes it. The slot and keyring are written,
  // and a new persona's card published, only while the master is active.

  // The personas of `account`, the open session's, of derivation `version`, derived from its keys.
  #withPersonaFamily(account, use, version = 1) {
    if (!account || this.#currentUserHash !== account || !(this.#signSkey instanceof Uint8Array) || !(this.#cryptSkey instanceof Uint8Array)) {
      throw new VaultLockedError('a persona needs its account open on this device');
    }
    const parent = { signSkey: this.#signSkey, cryptSkey: this.#cryptSkey };
    const family = version === 2 ? accountPersonasV2(parent) : accountPersonas(parent);
    try {
      return use(family);
    } finally {
      family.wipe();
    }
  }

  #personaUserHash(account, index, version = 1) {
    return this.#withPersonaFamily(account, (family) => family.userHash(index), version);
  }

  #withPersona(account, index, use, version = 1) {
    return this.#withPersonaFamily(account, (family) => {
      const persona = family.persona(index);
      try {
        return use(persona);
      } finally {
        if (version === 2) wipePersonaV2(persona);
        else wipePersona(persona);
      }
    }, version);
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

  /** The user_hash of the open master's persona `index` of derivation `version` (v1 when not given). */
  personaUserHash(index, version = 1) {
    const { owner } = this.#masterPersonaSession('persona');
    return this.#personaUserHash(owner, index, version === 2 ? 2 : 1);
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
    // A keyring row of this device's that the server refused for good holds
    // an entry no server revision has: it is read as the server's revision,
    // never listed or opened (its outbox entry keeps the refusal).
    const refused = name === KEYRING_SLOT && (await this.#keyringRowState(owner, address.uuid)) === 'refused';
    assertCurrent();
    const slot = await this.#provenSlotRow(owner, address.uuid, assertCurrent, { serverOnly: refused });
    if (slot.state === 'unavailable') return { kind: 'unavailable', reason: `the ${name} slot: ${slot.reason}` };
    if (slot.state === 'absent') return { kind: 'absent' };
    const value = await this.#decryptJson(slot.row.value_b64);
    assertCurrent();
    return { kind: 'found', value };
  }

  /**
   * Creates a persona named `name`: a persona v2, at the lowest index free in
   * the slot, the keyring and the server's cards of both versions, its card
   * published through the owner check derived cards pass, then kept in the
   * keyring with its full keys and seed. Online only. A creation stopped part
   * way is finished by the next call, with the version, index and identity it
   * began with (an unversioned one is v1), which then returns that persona
   * (`resumed`) instead of making another. Resolves with `card`: 'published',
   * or 'awaiting' while it waits in the outbox (for the server's owner, say).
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
    const start = { name, created_at: Math.floor(Date.now() / 1000), version: 2 };
    return { ...(await this.#runPersonaCreation(owner, start, assertCurrent)), resumed: false };
  }

  // Runs a creation until the server's verified card shows whose its index
  // is. Its marker stays until then: a creation that waits in the outbox, for
  // the server's owner say, or that stops part way, is taken up again by the
  // next creation or list read, with its own version (a marker without one is
  // a v1 creation's). Only a card shown to be this creation's makes an entry:
  // a v1 one in the slot, a v2 one in the keyring. An index another device
  // claimed stays that device's persona, and this creation goes on, under its
  // own name, at a free index.
  async #runPersonaCreation(owner, start, assertCurrent) {
    const pendingKey = this.#pendingPersonaKey(owner);
    const version = start.version === 2 ? 2 : 1;
    const listing = await this.#personaListing(owner, assertCurrent);
    if (listing.kind === 'unavailable') throw new PersonaReadUnavailableError('the personas list', listing.reason);
    // One index space: an index the slot lists or the keyring holds stays taken,
    // and one with a card of either version on the server is not free.
    const skipped = new Set([...listing.personas.keys(), ...listing.reserved]);
    const userHashesOf = (index) => PERSONA_VERSIONS.map((v) => this.#personaUserHash(owner, index, v));
    let pending = start.row ? start : null;
    for (let attempt = 0; attempt < MAX_PERSONA_CLAIMS; attempt++) {
      if (!pending) {
        const index = await lowestFreeIndex(skipped, userHashesOf, readServerCard);
        assertCurrent();
        const row = this.derivedCard(personaSigner(index, version), { name: start.name }).row(nextOwnerTimestamp());
        pending = { index, ...(version === 2 ? { version } : {}), name: start.name, created_at: start.created_at, row };
        // Replaces a marker for an index lost to another device: until here, that one stood.
        await kvSet(pendingKey, pending, owner);
        assertCurrent();
      }
      // Listed under another identity: another device's, or the other version's.
      const listedOther = listing.personas.get(pending.index);
      const claim = await this.#claimPersonaCard(owner, pending, version, assertCurrent, !!listedOther && listedOther.userHash !== pending.row.user_hash);
      const made = { index: pending.index, version, userHash: pending.row.user_hash, name: pending.name, created_at: pending.created_at };
      if (claim === 'taken') {
        skipped.add(pending.index);
        pending = null;
        continue;
      }
      if (claim === 'awaiting') return { ...made, card: 'awaiting', slot: 'pending' };
      const saved = await this.#keepNewPersona(owner, pending, version, assertCurrent);
      assertCurrent();
      await kvDelete(pendingKey);
      return { ...made, card: 'published', slot: saved.status };
    }
    throw new Error('No free persona index could be claimed; try again.');
  }

  // A new persona's keyring entry, once its card is the server's: its full
  // keys (a v2 one's seed among them), checked against that card, under its
  // lineage of `version`. Added only where the keyring has no entry for it
  // and has not recorded its index, so a resumed creation never overwrites or
  // brings back what another write left. A v1 one — a creation begun before
  // v2, resumed — is recorded as moved with it (#keepV1Personas): the legacy
  // slot is never written.
  async #keepNewPersona(owner, pending, version, assertCurrent) {
    const entry = this.#withPersona(owner, pending.index, (persona) => personaKeyringEntry(
      persona, pending.index, { name: pending.name, created_at: pending.created_at }, { row: pending.row, verified: true }, version,
    ), version);
    if (!entry) throw new Error('The new persona\'s card does not carry its keys; nothing was kept.');
    if (version === 1) return this.#keepV1Personas({ [pending.row.user_hash]: entry }, assertCurrent);
    const saved = await this.saveSlotJson(KEYRING_SLOT, personaMigrationPatch({ [pending.row.user_hash]: entry }));
    assertCurrent();
    return saved;
  }

  // v1 persona entries (a resumed v1 creation, v1 personas recovered from
  // their cards) written to the keyring and recorded as moved, in one write:
  // each entry only where the base it lands on has no entry under its
  // user_hash (a detached one's null included), no tombstone of it, and no
  // recorded move of its index; its move recorded with it. A v1 index's
  // record names the v1 user_hash it derives, so recording it over a present
  // entry or a recorded detach says what those already say.
  async #keepV1Personas(entries, assertCurrent) {
    const moved = {};
    const guards = {};
    for (const [userHash, entry] of Object.entries(entries)) {
      moved[entry.persona.index] = userHash;
      guards[userHash] = { [PERSONA_MIGRATION]: String(entry.persona.index), [KEYRING_DETACHED]: userHash };
    }
    const saved = await this.saveSlotJson(KEYRING_SLOT, { ...keyringPatch(entries, moved), [INSERT_ONLY]: { entries: guards } });
    assertCurrent();
    return saved;
  }

  // Whether the card the pending creation signed is the server's: 'ours'
  // once the server holds it, verified; 'taken' when it holds any other row
  // for the index — or, before ours has landed, when the index is claimed
  // under the other version (a card of it, or a listing, `listedOther`) —
  // and then this creation's queued card is dropped; 'awaiting' while it
  // holds none and ours waits in the outbox.
  async #claimPersonaCard(owner, pending, version, assertCurrent, listedOther = false) {
    const signer = personaSigner(pending.index, version);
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
    // One index space: a claim of the other version, made while this creation
    // waited, keeps the index; ours goes out at a free one instead.
    if (listedOther) {
      await dropQueued();
      return 'taken';
    }
    for (const other of PERSONA_VERSIONS.filter((v) => v !== version)) {
      const card = await readServerCard(this.#personaUserHash(owner, pending.index, other));
      assertCurrent();
      if (card.kind === 'unavailable') throw new PersonaReadUnavailableError(`the card of persona ${pending.index}`, card.error);
      if (card.kind === 'found') {
        await dropQueued();
        return 'taken';
      }
    }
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

  /**
   * The master's personas of both versions, by index: those its legacy slot
   * lists (v1), and those its keyring holds under a lineage its keys derive
   * (moved v1, and v2). A v1 persona in both is listed as the keyring has it
   * once its move is confirmed (recorded in persona_migration under its
   * user_hash), and as the slot has it until then.
   * `reserved`: the indexes the keyring holds, entries and recorded indexes alike.
   */
  async #personaListing(owner, assertCurrent) {
    const legacy = await this.readPersonasSlot();
    assertCurrent();
    if (legacy.kind === 'unavailable') return { kind: 'unavailable', reason: legacy.reason };
    const slot = await this.#readPersonaKeyring(owner, assertCurrent);
    if (slot.kind === 'unavailable') return { kind: 'unavailable', reason: slot.reason };
    const record = slot.kind === 'found' ? slot.value : null;
    // The legacy slot and the keyring read as the set walk reads them
    // (listAccountPersonas): a recorded move is listed from the keyring, and
    // one recorded whose entry is gone since — removed, or detached — ends the
    // persona (movedPersonaEnded), its index still reserved. A move written
    // but not recorded yet is listed here from the legacy slot, where the set
    // walk lists it from its entry: the contract names no rule for it.
    const list = listAccountPersonas({
      legacy: legacy.kind === 'found' ? legacy.entries : null,
      entries: this.#ownerKeyring(owner, record).entries,
      record,
      v1Hash: (index) => this.#personaUserHash(owner, index),
      unrecordedMove: 'legacy',
    });
    const view = ({ index, version, userHash, name, created_at, hidden, legacy: listed, entry }) => ({
      index, version, userHash, name, created_at, ...(hidden ? { hidden: true } : {}), legacy: listed, entry,
    });
    // Two identities at one index (a v1 and a v2 persona whose cards both
    // landed): `personas` holds one per index, as rename, hide and creation
    // read it; `alongside` the others, so the list shows both.
    const personas = new Map([...list.byIndex].map(([index, userHash]) => [index, view(list.personas.get(userHash))]));
    const alongside = [...list.personas.values()].filter((persona) => list.byIndex.get(persona.index) !== persona.userHash).map(view);
    return { kind: 'read', legacyKind: legacy.kind, keyringKind: slot.kind, personas, alongside, reserved: list.reserved };
  }

  /**
   * Renames the persona with user hash `userHash`: its public card, then its
   * slot entry and keyring entry. By user hash, so a v1 and a v2 persona at
   * one index are each their own target.
   */
  renamePersona(userHash, name) {
    const label = String(name ?? '').trim();
    if (!label) throw new Error('A persona needs a name.');
    const { owner, assertCurrent } = this.#masterPersonaSession('persona rename');
    return this.#personaWork(owner, async () => {
      const persona = await this.#listedPersona(owner, userHash, assertCurrent);
      const { index } = persona;
      const signer = personaSigner(index, persona.version);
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
      if (persona.legacy) {
        await this.saveSlotJson(PERSONAS_SLOT, personasPatch({ [index]: { ...persona.legacy, name: label } }));
        assertCurrent();
      }
      await this.#followKeptPersona(owner, persona, (kept) => ({ ...kept, label }), assertCurrent);
      return {
        index, version: persona.version, userHash: persona.userHash, name: label, created_at: persona.created_at, ...(persona.hidden ? { hidden: true } : {}),
        card: handle.held ? 'awaiting' : 'published',
      };
    });
  }

  /** Hides the persona with user hash `userHash` from the switcher, or shows it again; its index stays taken. */
  setPersonaHidden(userHash, hidden) {
    const { owner, assertCurrent } = this.#masterPersonaSession('persona visibility');
    return this.#personaWork(owner, async () => {
      const persona = await this.#listedPersona(owner, userHash, assertCurrent);
      const { index } = persona;
      if (persona.legacy) {
        const next = { name: persona.legacy.name, created_at: persona.legacy.created_at, ...(hidden ? { hidden: true } : {}) };
        await this.saveSlotJson(PERSONAS_SLOT, personasPatch({ [index]: next }));
        assertCurrent();
      }
      await this.#followKeptPersona(owner, persona, (kept) => ({
        ...kept, persona: { index, ...(kept.persona.version === 2 ? { version: 2 } : {}), ...(hidden ? { hidden: true } : {}) },
      }), assertCurrent);
      return { index, version: persona.version, userHash: persona.userHash, name: persona.name, created_at: persona.created_at, ...(hidden ? { hidden: true } : {}) };
    });
  }

  // The listed persona with user hash `userHash`: of those one per index, or
  // of those kept alongside them at an index another version also holds.
  async #listedPersona(owner, userHash, assertCurrent) {
    const listing = await this.#personaListing(owner, assertCurrent);
    if (listing.kind === 'unavailable') throw new PersonaReadUnavailableError('the personas list', listing.reason);
    const persona = [...listing.personas.values(), ...listing.alongside].find((p) => p.userHash === userHash);
    if (!persona) throw new Error('This persona is not in the list.');
    return persona;
  }

  // Persona `persona`'s keyring entry, if it has one, follows an edit: read
  // again, and changed only while it is still that persona's of that version.
  async #followKeptPersona(owner, persona, change, assertCurrent) {
    const slot = await this.#readProvenSlotJson(KEYRING_SLOT, owner, assertCurrent);
    if (slot.kind !== 'found') return;
    const entry = this.#ownerKeyring(owner, slot.value).entries.get(persona.userHash);
    if (entry?.persona?.index !== persona.index || personaVersionOf(entry.persona) !== persona.version) return;
    await this.saveSlotJson(KEYRING_SLOT, keyringPatch({ [persona.userHash]: change(entry) }));
    assertCurrent();
  }

  /**
   * The master's personas of both versions (#personaListing). Their cards
   * give back (scanPersonaCardsByVersion) what no slot holds when nothing
   * lists or holds any, or when the keyring is proven missing (a keyring that
   * cannot be read is never taken for one): v1 personas, when the legacy slot
   * is missing too, to the keyring with their keys, recorded as moved
   * (#keepV1Personas); v2 ones to the keyring with their keys. What
   * the legacy slot lists stays as it lists it, name and hidden state. A scan
   * that ends on the absences writes what it found, each keyring entry only
   * where the keyring has none for it and has not recorded its index; one a
   * read cut short writes nothing and says so (`complete: false`). A creation
   * still pending is taken up first (#runPersonaCreation); while it waits, it
   * is returned as `pending`, not listed.
   */
  loadPersonas() {
    const { owner, assertCurrent } = this.#masterPersonaSession('personas');
    return this.#personaWork(owner, async () => {
      const pending = await this.#settlePendingPersona(owner, assertCurrent);
      const listing = await this.#personaListing(owner, assertCurrent);
      if (listing.kind === 'unavailable') return { state: 'unavailable', reason: listing.reason, personas: [], pending };
      const view = ({ index, version, userHash, name, created_at, hidden }) => ({ index, version, userHash, name, created_at, ...(hidden ? { hidden: true } : {}) });
      const listed = [...listing.personas.values(), ...listing.alongside].map(view);
      const keyringMissing = listing.keyringKind === 'absent';
      if (!keyringMissing && (listing.legacyKind === 'found' || listing.personas.size || listing.reserved.size)) {
        return { state: 'listed', personas: listed, pending };
      }
      const listedHashes = new Set([...listing.personas.values(), ...listing.alongside].map((p) => p.userHash));
      const { kept, keptV1, found, complete } = await this.#recoverPersonaCards(owner, listedHashes, listing.legacyKind === 'found', assertCurrent);
      if (complete && Object.keys(keptV1).length) await this.#keepV1Personas(keptV1, assertCurrent);
      if (complete && Object.keys(kept).length) {
        // Written back where nothing of them stands, as a keyring copy is: no
        // entry (a detach's null included) and no tombstone. v2 personas, so
        // not guarded by `persona_migration`, which records v1 moves: a v1
        // persona moved from the same index does not hold one back.
        await this.saveSlotJson(KEYRING_SLOT, keyringRestorePatch(kept));
        assertCurrent();
      }
      return { state: complete ? 'recovered' : 'incomplete', personas: [...listed, ...found], pending };
    });
  }

  // What the master's persona cards give back (scanPersonaCardsByVersion)
  // for the personas `listedHashes` (a set of user hashes) does not hold, as
  // keyring entries with their keys, by user hash: v2 personas (`kept`), and
  // v1 ones (`keptV1`) unless `legacyFound` — the legacy slot, where it
  // survives, is the list of v1 personas its migration moves. Writes nothing;
  // `complete` is false when a read was cut short. The card of a listed
  // persona is not read: it counts as taken, so a card the server cannot give
  // now does not hold up the rest. The other version of its index is a persona
  // of its own, and is read.
  async #recoverPersonaCards(owner, listedHashes, legacyFound, assertCurrent) {
    const readCard = (userHash) => (listedHashes.has(userHash) ? Promise.resolve({ kind: 'found', verified: false, row: {} }) : readServerCard(userHash));
    const scan = await scanPersonaCardsByVersion((index, version) => this.#personaUserHash(owner, index, version), readCard);
    assertCurrent();
    const at = Math.floor(Date.now() / 1000);
    const kept = {};
    const keptV1 = {};
    const found = [];
    let complete = scan.complete;
    for (const { index, name, version } of scan.found) {
      const userHash = this.#personaUserHash(owner, index, version);
      if (listedHashes.has(userHash) || (version === 1 && legacyFound)) continue;
      const card = await readServerCard(userHash);
      assertCurrent();
      if (card.kind !== 'found') {
        complete = false;
        continue;
      }
      const entry = this.#withPersona(owner, index, (persona) => personaKeyringEntry(persona, index, { name, created_at: at }, card, version), version);
      if (!entry) continue;
      (version === 1 ? keptV1 : kept)[userHash] = entry;
      found.push({ index, version, userHash, name, created_at: at });
    }
    return { kept, keptV1, found, complete };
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
      return {
        index: pending.index, version: pending.version === 2 ? 2 : 1, userHash: pending.row.user_hash, name: pending.name, created_at: pending.created_at,
        card: 'unconfirmed',
      };
    }
  }

  /**
   * Makes the master's persona `index` of derivation `version` (v1 when not
   * given) the active identity (activateIdentity), from whichever identity is
   * active: its keys, a v2 persona's seed among them, are derived from the
   * master's open vault. Its card must be on the server already — activation
   * would otherwise publish it as the persona itself, past the owner check.
   */
  activatePersona(index, name, version = 1) {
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
        const parentKeys = { signSkey: parent.signSkey, cryptSkey: parent.cryptSkey };
        const persona = version === 2 ? derivePersonaV2(parentKeys, index) : derivePersona(parentKeys, index);
        try {
          const identity = { ...cardKeyFields(persona), name: String(name ?? '') };
          // A v1 persona opens only on a keyring proven to be there or proven
          // absent, and not when its move ended there (#personaListing's rule).
          if (version !== 2) {
            const keyring = await this.#masterKeyringForActivation(master, masterCard, parentKeys);
            if (keyring.kind === 'unavailable') throw new KeyringRefusedError('unavailable', 'Your personas cannot be read now. Nothing was changed. Try again when you are online.');
            if (keyring.kind === 'found' && movedPersonaEnded(keyring.record, index, identity.user_hash)) {
              throw new KeyringRefusedError('unavailable', 'This identity is not in your set now, or cannot be read.');
            }
          }
          stillOurs();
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
            ...(version === 2 ? { account_seed: bytesToHex(persona.accountSeed) } : {}),
          });
        } finally {
          if (version === 2) wipePersonaV2(persona);
          else wipePersona(persona);
        }
      } finally {
        parent.signSkey?.fill?.(0);
        parent.cryptSkey?.fill?.(0);
      }
    });
  }

  // `master`'s keyring, for opening one of its v1 personas: `found` with the
  // record, `absent` when proven to be none, `unavailable` otherwise (not
  // read, not verified, not decrypted, or not yet settled). With the master
  // active, the sign-in's reconciliation, which may be writing a lost keyring
  // back from the vault copy, is waited for first — safe here, off the
  // persona queue it runs on, as activateKeyringAccount waits for it — and
  // the keyring is then read as this device can prove it (#personaListing's
  // basis); an absence counts only after a reconciliation that settled. From
  // another identity the master's slots are read as the set walk reads an
  // account (#readAccountSlots), with copies of the master's keys.
  async #masterKeyringForActivation(master, masterCard, parentKeys) {
    const unavailable = { kind: 'unavailable' };
    if (this.#currentUserHash === master) {
      try {
        const assertCurrent = this.#sessionFence('persona activation');
        const reconciled = await this.#keyringCopy;
        assertCurrent();
        const slot = await this.#readProvenSlotJson(KEYRING_SLOT, master, assertCurrent);
        if (slot.kind === 'found') return { kind: 'found', record: slot.value };
        if (slot.kind === 'absent' && ['complete', 'pending', 'none'].includes(reconciled?.state)) return { kind: 'absent' };
        return unavailable;
      } catch {
        return unavailable;
      }
    }
    const source = { userHash: master, name: masterCard.name ?? '', signSkey: parentKeys.signSkey.slice(), cryptSkey: parentKeys.cryptSkey.slice(), signPkey: masterCard.sign_pkey ?? '' };
    try {
      const slots = await this.#readAccountSlots(source);
      if (slots.kind !== 'read') return unavailable;
      return slots.keyring ? { kind: 'found', record: slots.keyring.record } : { kind: 'absent' };
    } finally {
      wipeSource(source);
    }
  }

  // ---------- keyring (task-subaccounts-client.md § Added accounts: the keyring) ----------
  //
  // The full keys of accounts added to the master, in its encrypted `keyring`
  // slot, one entry per user_hash. Every source goes through addToKeyring and
  // its one check (lib/keyring checkAccount), which every read makes again.
  // Keys leave the slot only to activate an account; the switcher gets
  // KeyringViews, which hold none. The slot is written only while the master
  // is active, and an added account's own vault and passkey are never touched.

  /**
   * The master's added accounts as the switcher shows them: no keys; a damaged
   * one says why. Its own personas moved into the keyring are listed as
   * personas, not here; an entry whose persona index does not derive its
   * user_hash is listed here as damaged.
   */
  listKeyring() {
    const { owner, assertCurrent } = this.#masterPersonaSession('keyring');
    return this.#personaWork(owner, async () => {
      const slot = await this.#masterKeyringRecord(owner, assertCurrent);
      if (slot.kind === 'unavailable') return { state: 'unavailable', reason: slot.reason, accounts: [] };
      const views = slot.kind === 'found' ? this.#ownerKeyring(owner, slot.value).views : [];
      const accounts = [];
      for (const { persona, ...view } of views) {
        if (persona && this.#personaUserHash(owner, persona.index, personaVersionOf(persona)) === view.userHash) continue;
        accounts.push(view);
      }
      return { state: 'listed', accounts };
    });
  }

  // `owner`'s keyring record, read with the lineage check only its keys allow.
  #ownerKeyring(owner, value) {
    return readKeyring(value, { personaHash: (index, version) => this.#personaUserHash(owner, index, version) });
  }

  // ---------- the master's keyring copy in its vault (task-subaccounts-client.md § Added accounts) ----------
  //
  // The master's vault holds a copy of its keyring record (KEYRING_COPY),
  // encrypted as everything in the vault is, tagged with the master it
  // belongs to: a copy is only ever read for that master, whose vault it is,
  // so no entry cached for one master reaches another's keyring or opens as
  // another's account. Every keyring write of the master updates it
  // (saveSlotJson), and every master sign-in reconciles it with the keyring
  // the server holds (#reconcileKeyringCopy). When that sign-in could not
  // reach a verified keyring — no connection, or a row that does not verify —
  // the copy is what the master's added accounts are listed and opened from
  // (#masterKeyringRecord), each entry validated as a server entry is.

  #keyringCopy = Promise.resolve({ state: 'none' });
  // What this session's reconciliation settled on, once it has; null before.
  #keyringCopyResult = null;

  /** The reconciliation the last master sign-in started: resolves with its `state` ('complete', 'pending', 'unavailable', 'none', 'error') and `restored`. */
  keyringCopySettled() {
    return this.#keyringCopy;
  }

  #startKeyringCopy() {
    const owner = this.#currentUserHash;
    if (!owner || owner !== this.#masterUserHash || !this.#currentVault) {
      this.#keyringCopy = Promise.resolve({ state: 'none' });
      this.#keyringCopyResult = null;
      return;
    }
    const assertCurrent = this.#sessionFence('keyring copy');
    this.#keyringCopyResult = null;
    const reconciled = this.#personaWork(owner, () => this.#reconcileKeyringCopy(owner, assertCurrent)).catch((e) => {
      if (!(e instanceof SessionFencedError)) console.warn('[keyring] the vault copy was not reconciled; the next sign-in tries again:', e?.name ?? 'error');
      return { state: 'error' };
    }).then((result) => {
      if (this.#keyringCopy === reconciled) this.#keyringCopyResult = result;
      return result;
    });
    this.#keyringCopy = reconciled;
  }

  // The keyring record the master's vault keeps, or null: none, not this
  // master's, or not a record. Read only while `owner` is the master.
  async #readKeyringCopy(owner) {
    const vault = this.#currentVault;
    if (!vault || this.#masterUserHash !== owner) return null;
    try {
      const copy = JSON.parse((await vault.get(KEYRING_COPY)) ?? 'null');
      const record = copy?.owner === owner ? copy.record : null;
      return record && typeof record === 'object' && !Array.isArray(record) ? record : null;
    } catch {
      return null;
    }
  }

  // What the copy keeps of this device's keyring writes the server does not
  // have yet: their patches, in order (`queued`), and the record as it was
  // before the first of them (`confirmed`); none once the server has them.
  async #readKeyringCopyPending(owner) {
    const vault = this.#currentVault;
    if (!vault || this.#masterUserHash !== owner) return { queued: [], confirmed: null };
    try {
      const copy = JSON.parse((await vault.get(KEYRING_COPY)) ?? 'null');
      if (copy?.owner !== owner || !Array.isArray(copy.queued) || !copy.queued.length) return { queued: [], confirmed: null };
      return { queued: copy.queued, confirmed: copy.confirmed && typeof copy.confirmed === 'object' ? copy.confirmed : {} };
    } catch {
      return { queued: [], confirmed: null };
    }
  }

  // `pending`: the writes laid over `record` that the server does not have yet (#readKeyringCopyPending).
  async #writeKeyringCopy(owner, record, pending = { queued: [], confirmed: null }) {
    const vault = this.#currentVault;
    if (!vault || this.#masterUserHash !== owner) return;
    const fields = (source) => {
      const kept = {};
      for (const field of ['entries', PERSONA_MIGRATION, KEYRING_DETACHED]) if (source?.[field] !== undefined) kept[field] = source[field];
      return kept;
    };
    const kept = fields(record);
    const stored = (await vault.get(KEYRING_COPY)) ?? null;
    // No keyring and no copy yet, or the copy already as it would be: the vault is left untouched.
    if (stored === null && !Object.keys(kept).length) return;
    const unsent = pending.queued.length ? { queued: pending.queued, confirmed: fields(pending.confirmed) } : {};
    const text = JSON.stringify({ owner, record: kept, ...unsent });
    if (stored !== text) await vault.set(KEYRING_COPY, text);
  }

  // Where this device's row of the master's keyring slot stands: 'unsent'
  // (written here, not on the server yet), 'refused' (the server refused it
  // for good), or null (sent, or none).
  async #keyringRowState(owner, slotUuid) {
    if (!slotUuid) return null;
    const status = await getStorageSyncStatus(owner, slotUuid).catch(() => null);
    if (status === 'failed') return 'refused';
    return status && status !== 'synced' ? 'unsent' : null;
  }

  /**
   * Carries the keyring copies `oldVault` retains — its master's own copy and
   * those it kept of earlier masters — into `newVault`, each under its owner:
   * the new master's own one, if any, as its KEYRING_COPY, which is the only
   * copy a sign-in reads; the rest under KEYRING_COPIES_RETAINED. A copy that
   * names another owner than the old vault's master is left behind, as it is
   * never read. A pending backup snapshot (KEYRING_SNAPSHOT) and the card
   * proofs (KEYRING_CARDS) go the same way, each record whole — a refusal
   * with the confirmations beside it — and only the new master's own become
   * what its sessions read: the rest under KEYRING_SNAPSHOTS_RETAINED and
   * KEYRING_CARDS_RETAINED. A record the old vault does not hold is carried
   * as nothing; one it holds but cannot read, or whose text does not parse,
   * stops the change, as does one not read back as written.
   */
  async #carryKeyringCopies(oldVault, oldMaster, newVault, newMaster) {
    const parsed = async (key) => {
      // A failed read throws as it is: it must not pass for a missing record.
      const text = await oldVault.get(key);
      if (text === undefined || text === null) return null;
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`The old vault's ${key} cannot be read, so it cannot be carried; nothing was changed.`);
      }
    };
    const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
    const copies = {};
    const retained = await parsed(KEYRING_COPIES_RETAINED);
    if (isRecord(retained)) {
      for (const [owner, record] of Object.entries(retained)) if (isRecord(record)) copies[owner] = record;
    }
    const own = await parsed(KEYRING_COPY);
    if (own?.owner === oldMaster && isRecord(own.record)) copies[oldMaster] = own.record;
    const { [newMaster]: newOwn, ...others } = copies;
    const writes = [];
    if (newOwn) writes.push([KEYRING_COPY, JSON.stringify({ owner: newMaster, record: newOwn })]);
    if (Object.keys(others).length) writes.push([KEYRING_COPIES_RETAINED, JSON.stringify(others)]);
    // Records that name their owner inside (`{ owner, ... }`), carried whole.
    for (const [ownKey, retainedKey] of [[KEYRING_SNAPSHOT, KEYRING_SNAPSHOTS_RETAINED], [KEYRING_CARDS, KEYRING_CARDS_RETAINED]]) {
      const records = {};
      const kept = await parsed(retainedKey);
      if (isRecord(kept)) {
        for (const [owner, record] of Object.entries(kept)) if (isRecord(record) && record.owner === owner) records[owner] = record;
      }
      const ownRecord = await parsed(ownKey);
      if (isRecord(ownRecord) && ownRecord.owner === oldMaster) records[oldMaster] = ownRecord;
      const { [newMaster]: mine, ...theirs } = records;
      if (mine) writes.push([ownKey, JSON.stringify(mine)]);
      if (Object.keys(theirs).length) writes.push([retainedKey, JSON.stringify(theirs)]);
    }
    for (const [key, text] of writes) await newVault.set(key, text);
    for (const [key, text] of writes) {
      if ((await newVault.get(key)) !== text) throw new Error('The keyring copies were not stored in the new vault as they were written.');
    }
  }

  // The master's keyring for listing and opening its added accounts: the slot
  // as this device can prove it, or the vault copy when this session's sign-in
  // could not reach a verified keyring on the server. It reads the settled
  // result and never awaits the reconciliation: called on the persona queue
  // (listKeyring), it could be queued ahead of that reconciliation and would
  // wait on itself. Before the reconciliation settles, the server is read.
  // The session may come back online after such a sign-in: once the server's
  // keyring reads and verifies, it is the slot that is listed and opened, so
  // an account detached since on another device stays closed. A server that
  // holds no keyring leaves the copy in use until a sign-in writes it back.
  async #masterKeyringRecord(owner, assertCurrent) {
    if (this.#keyringCopyResult?.state === 'unavailable' && !(await this.#serverHoldsKeyring(owner, assertCurrent))) {
      const copy = await this.#readKeyringCopy(owner);
      if (copy) return { kind: 'found', value: copy, fromCopy: true };
    }
    return this.#readProvenSlotJson(KEYRING_SLOT, owner, assertCurrent);
  }

  // Whether the server's latest revision of `owner`'s keyring reads and verifies now.
  async #serverHoldsKeyring(owner, assertCurrent) {
    const address = await this.#provenSlotAddress(KEYRING_SLOT, owner, assertCurrent, { serverOnly: true });
    if (address.kind !== 'named') return false;
    const slot = await this.#provenSlotRow(owner, address.uuid, assertCurrent, { serverOnly: true });
    return slot.state === 'found';
  }

  // The vault copy against the server's keyring, read from the server alone
  // and verified. Unreadable or unverified: nothing is written anywhere, and
  // the copy stays as it is. Otherwise the server's record is kept as it
  // stands, and an entry of the copy is written back only where that record
  // is proven to hold nothing of it — no entry (a detach's null included), no
  // tombstone, and for a persona no recorded index — and only as an
  // insert the merge checks again against every base it lands on
  // (keyringRestorePatch); the copy's persona migration records, and its
  // tombstones of entries the server holds nothing of, go with them. The copy
  // then takes what the server holds.
  async #reconcileKeyringCopy(owner, assertCurrent) {
    const address = await this.#provenSlotAddress(KEYRING_SLOT, owner, assertCurrent, { serverOnly: true });
    let record = null;
    if (address.kind === 'named') {
      const row = await this.#provenSlotRow(owner, address.uuid, assertCurrent, { serverOnly: true });
      if (row.state === 'unavailable') return { state: 'unavailable', reason: row.reason };
      if (row.state === 'found') {
        record = await this.#decryptJson(row.row.value_b64);
        assertCurrent();
      }
    } else if (address.kind !== 'none') {
      return { state: 'unavailable', reason: address.reason ?? 'the account record cannot be read' };
    }
    // This device's own keyring writes the server does not have: still unsent,
    // they stay in the copy, laid over the server's record. Refused for good,
    // they are dropped, and nothing only they wrote is written back below:
    // what is restored is read from the copy as it was before them.
    const rowState = await this.#keyringRowState(owner, address.kind === 'named' ? address.uuid : null);
    const pending = await this.#readKeyringCopyPending(owner);
    const copy = rowState === 'refused' && pending.queued.length ? pending.confirmed : await this.#readKeyringCopy(owner);
    assertCurrent();
    // The copy takes the server's keyring, with this device's own writes still
    // on their way there (an add or a detach in the outbox) applied over it —
    // their patches only, never the rest of this device's view of the slot,
    // which can be older than the server's record (a detach another device
    // made). A write-back below is applied over that in turn (saveSlotJson).
    const unsent = rowState === 'unsent' ? pending : { queued: [], confirmed: null };
    const onDevice = unsent.queued.reduce(applyKeyringPatch, record ?? {});
    // Plan only what the verified row and pending patches do not already
    // cover. A backup merge waiting for delivery is already a recovery write.
    const { restore, patch } = planKeyringCopyRestore(onDevice, copy, copy ? this.#ownerKeyring(owner, copy).entries : new Map());
    // The write-back is laid over the copy too, before it is saved: until its
    // write is stored on this device, the copy is the only place what it
    // brings back is kept, and a sign-in after a failed save writes it back
    // from there.
    await this.#writeKeyringCopy(owner, patch ? applyKeyringPatch(onDevice, patch) : onDevice, { queued: unsent.queued, confirmed: record ?? {} });
    if (!patch) {
      await this.#confirmKeyringCards(owner, record, assertCurrent);
      return { state: 'complete', restored: 0 };
    }
    const saved = await this.saveSlotJson(KEYRING_SLOT, patch);
    assertCurrent();
    const restored = Object.keys(restore).filter((userHash) => saved.value?.entries?.[userHash]).length;
    await this.#confirmKeyringCards(owner, saved.value, assertCurrent);
    return { state: saved.status === 'synced' ? 'complete' : 'pending', restored };
  }

  // ---------- the keyring snapshot of a backup file (task-subaccounts-client.md § Added accounts) ----------
  //
  // The master's backup file carries `keyring: { entries, taken_at }`
  // (keyringSnapshot): the master's own valid entries as the server's
  // keyring holds them, read from the server and verified — never from this
  // device's copy, which can still list an account another device detached —
  // persona lineage included; no tombstones, no migration records, nothing of
  // the added accounts' own keyrings. `taken_at` is this device's clock, in
  // Unix seconds as `detached_at` is, taken just before that read starts: a
  // detach the read did not see was recorded at or after it.
  //
  // A restore of the file keeps the snapshot in the imported account's vault
  // before its card is published (#importVaultKeys, KEYRING_SNAPSHOT), so an
  // import that ends card-deferred keeps it too, and merges it at every
  // sign-in of that account as master until a merge has reached the server
  // (#mergeKeyringSnapshot). Each entry is checked as the keyring checks its
  // own, under the restored owner's keys: its card and keys, and a persona's
  // lineage — an entry that fails, or that is the owner itself, is skipped and
  // reported, never stripped of what failed. Against the server's keyring,
  // read from the server and verified (an unreadable or unverified read
  // merges nothing):
  //   - an entry the server holds is kept as it is;
  //   - a detach whose tombstone reads earlier than `taken_at` was followed by
  //     an add the snapshot saw: the entry is written over it
  //     (OVER_DETACHED); one recorded at `taken_at` or later, or a detach
  //     without a tombstone, stays;
  //   - a persona whose index the record has moved elsewhere is skipped;
  //   - the rest is written where nothing stands (INSERT_ONLY).
  // Every write is guarded against the base it lands on, a retried one's
  // included, so a merge run again writes nothing twice and undoes no detach.

  #keyringSnapshot = Promise.resolve({ state: 'none' });
  #keyringSnapshotEpoch = -1;

  /** What the merge of a restored file's keyring snapshot settled on: `state` ('merged', 'pending', 'unavailable', 'none', 'error'), `restored`, `kept` and `skipped` ({ userHash, reason, detail? }). */
  keyringSnapshotSettled() {
    return this.#keyringSnapshot;
  }

  /**
   * The master's keyring for its backup file, or null when the active
   * identity is not the master. Throws KeyringRefusedError('unavailable')
   * when the keyring cannot be read.
   */
  keyringSnapshot() {
    if (!this.#currentUserHash || this.#currentUserHash !== this.#masterUserHash) return Promise.resolve(null);
    const { owner, assertCurrent } = this.#masterPersonaSession('keyring');
    return this.#personaWork(owner, async () => {
      const takenAt = Math.floor(Date.now() / 1000);
      const read = await this.#serverKeyringRecord(owner, assertCurrent);
      if (read.state === 'unavailable') {
        throw new KeyringRefusedError('unavailable', 'Your added accounts cannot be checked with the server now, so they cannot go in the file. Try again when you are online, or save the file without them.');
      }
      const entries = {};
      for (const userHash of this.#ownerKeyring(owner, read.record).entries.keys()) entries[userHash] = read.record.entries[userHash];
      return { entries, taken_at: takenAt };
    });
  }

  /** The master's keyring record as the server holds it, verified: `{ state: 'found', record }` (null when the server holds none) or `{ state: 'unavailable', reason }`. */
  async #serverKeyringRecord(owner, assertCurrent) {
    const address = await this.#provenSlotAddress(KEYRING_SLOT, owner, assertCurrent, { serverOnly: true });
    if (address.kind === 'none') return { state: 'found', record: null };
    if (address.kind !== 'named') return { state: 'unavailable', reason: address.reason ?? 'the account record cannot be read' };
    const row = await this.#provenSlotRow(owner, address.uuid, assertCurrent, { serverOnly: true });
    if (row.state === 'unavailable') return { state: 'unavailable', reason: row.reason };
    if (row.state !== 'found') return { state: 'found', record: null };
    const record = await this.#decryptJson(row.row.value_b64);
    assertCurrent();
    return { state: 'found', record };
  }

  #startKeyringSnapshot() {
    const owner = this.#currentUserHash;
    if (!owner || owner !== this.#masterUserHash || !this.#currentVault) {
      this.#keyringSnapshot = Promise.resolve({ state: 'none' });
      this.#keyringSnapshotEpoch = -1;
      return;
    }
    const assertCurrent = this.#sessionFence('keyring snapshot');
    // A run of this session queued earlier may have merged the snapshot this
    // one was started for: then what that run settled on is the answer. It is
    // ahead of this one on the queue, so waiting for it waits for nothing behind.
    const epoch = this.#sessionEpoch;
    const earlier = this.#keyringSnapshotEpoch === epoch ? this.#keyringSnapshot : null;
    this.#keyringSnapshotEpoch = epoch;
    this.#keyringSnapshot = this.#personaWork(owner, () => this.#mergeKeyringSnapshot(owner, assertCurrent)).catch((e) => {
      if (!(e instanceof SessionFencedError)) console.warn('[keyring] the backup file\'s keyring was not merged; the next sign-in tries again:', e?.name ?? 'error');
      return { state: 'error' };
    }).then((result) => (result.state === 'none' && earlier ? earlier : result));
  }

  async #mergeKeyringSnapshot(owner, assertCurrent) {
    const vault = this.#currentVault;
    if (!vault || this.#masterUserHash !== owner) return { state: 'none' };
    let pending = null;
    try {
      pending = JSON.parse((await vault.get(KEYRING_SNAPSHOT)) ?? 'null');
    } catch {
      pending = null;
    }
    if (!pending || pending.owner !== owner) return { state: 'none' };
    // A merge write of an earlier run still waiting in the outbox: the server
    // does not show it yet, so writing again would only send it twice. The
    // next run after it is delivered finds its entries on the server.
    const slotUuid = await this.#slotUuid(KEYRING_SLOT);
    assertCurrent();
    if (slotUuid && (await pendingEntries(owner)).some((entry) => JSON.stringify(entry.mutations).includes(slotUuid))) {
      assertCurrent();
      return { state: 'pending', restored: [], kept: [], skipped: [] };
    }
    const read = await this.#serverKeyringRecord(owner, assertCurrent);
    if (read.state === 'unavailable') return { state: 'unavailable', reason: read.reason };
    // What the snapshot restores, keeps and skips (planKeyringSnapshotRestore):
    // a detach older than the snapshot was followed by an add it saw, and is
    // written over; one at its time or later stays.
    const checked = this.#ownerKeyring(owner, { entries: pending.entries });
    const { restore, kept, skipped, patch } = planKeyringSnapshotRestore(read.record, pending, checked, owner);
    if (!patch) {
      await vault.set(KEYRING_SNAPSHOT, 'null');
      return { state: 'merged', restored: [], kept, skipped };
    }
    const saved = await this.saveSlotJson(KEYRING_SLOT, patch);
    assertCurrent();
    // Queued: what the server makes of the guards is not known yet; the next run reports it.
    if (saved.status !== 'synced') return { state: 'pending', restored: Object.keys(restore), kept, skipped };
    // Synced: an entry the guards held back met a detach or an entry written meanwhile.
    const restored = Object.keys(restore).filter((userHash) => saved.value?.entries?.[userHash]);
    for (const userHash of Object.keys(restore)) {
      if (!restored.includes(userHash)) skipped.push({ userHash, reason: 'detached' });
    }
    await vault.set(KEYRING_SNAPSHOT, 'null');
    return { state: 'merged', restored, kept, skipped };
  }

  // ---------- added accounts' cards this server confirmed (task-subaccounts-client.md § Added accounts) ----------
  //
  // The master's vault keeps, under KEYRING_CARDS, what this server last said
  // of each added account's card: { owner, cards: { [user_hash]: { origin,
  // row, confirmed_at } }, refused: { [user_hash]: { origin, reason, at } } }.
  // Only a live read of the server writes it (#confirmKeyringCard: at an
  // add, at every reconciliation, at a reconnect), never an import or a card
  // this device wrote. A confirmed card is the server's verified, undeleted
  // card with the keyring entry's keys; any other live answer — no card, a
  // deleted one, one that does not verify or has other keys — drops it and
  // is kept as a refusal until a later live read confirms the card again.
  // `origin` is the server the read went to (serverOrigin('')), `owner` the
  // master whose vault it is: a card confirmed by another server or kept for
  // another master proves nothing here.

  #cardProofWrites = Promise.resolve();
  #identityCard = Promise.resolve({ state: 'none' });
  #identityCardNow = { userHash: null, state: 'none' };

  /**
   * The first answer of the card check of an added account opened offline:
   * 'confirmed' (its writes go out), 'refused' with the live `reason` (they
   * stay held on this device), 'ended' when the session ended first, or
   * 'none' when the active identity opened with the check passed.
   */
  identityCardSettled() {
    return this.#identityCard;
  }

  /** That check as it stands now: 'checking' until the server answers, then as identityCardSettled; a refusal is checked again. */
  identityCardState() {
    return { ...this.#identityCardNow };
  }

  async #readCardProofs(owner) {
    const vault = this.#currentVault;
    if (!vault || this.#masterUserHash !== owner) return null;
    try {
      const proofs = JSON.parse((await vault.get(KEYRING_CARDS)) ?? 'null');
      return proofs?.owner === owner && typeof proofs === 'object' ? proofs : null;
    } catch {
      return null;
    }
  }

  #recordCardProof(owner, userHash, { row = null, reason = null }) {
    const write = this.#cardProofWrites.then(async () => {
      const vault = this.#currentVault;
      if (!vault || this.#masterUserHash !== owner) return;
      const proofs = (await this.#readCardProofs(owner)) ?? { owner };
      const cards = { ...(proofs.cards ?? {}) };
      const refused = { ...(proofs.refused ?? {}) };
      const origin = serverOrigin('');
      const at = Math.floor(Date.now() / 1000);
      if (row) {
        cards[userHash] = { origin, row, confirmed_at: at };
        delete refused[userHash];
      } else {
        // Whether this server had confirmed the card before: then it is an
        // account to refuse, not one that has yet to publish its card.
        const before = cards[userHash]?.origin === origin || (refused[userHash]?.origin === origin && refused[userHash]?.confirmed_before === true);
        delete cards[userHash];
        refused[userHash] = { origin, reason, at, ...(before ? { confirmed_before: true } : {}) };
      }
      await vault.set(KEYRING_CARDS, JSON.stringify({ owner, cards, refused }));
    });
    this.#cardProofWrites = write.catch(() => {});
    return write;
  }

  // Reads the server's card for added account `userHash` and keeps what it
  // says (#recordCardProof). 'unavailable' changes nothing. Resolves with
  // 'confirmed', 'missing', 'deleted', 'invalid' or 'unavailable'.
  async #confirmKeyringCard(owner, userHash, card) {
    const verdict = await readServerCardVerdict(userHash);
    if (verdict.kind === 'unavailable') return 'unavailable';
    const confirmed = verdict.kind === 'card' && sameCardKeys(verdict.row, card);
    const reason = confirmed ? null : verdict.kind === 'card' ? 'invalid' : verdict.kind;
    await this.#recordCardProof(owner, userHash, confirmed ? { row: verdict.row } : { reason });
    return confirmed ? 'confirmed' : reason;
  }

  async #confirmKeyringCards(owner, record, assertCurrent) {
    for (const [userHash, entry] of this.#ownerKeyring(owner, record ?? null).entries) {
      if (entry.persona) continue;
      await this.#confirmKeyringCard(owner, userHash, entry.card);
      assertCurrent();
    }
  }

  // Whether this server confirmed `userHash`'s card for master `owner` at some
  // point: a confirmation kept now, or a refusal that followed one.
  async #cardConfirmedBefore(owner, userHash) {
    const proofs = await this.#readCardProofs(owner);
    const origin = serverOrigin('');
    return proofs?.cards?.[userHash]?.origin === origin
      || (proofs?.refused?.[userHash]?.origin === origin && proofs.refused[userHash].confirmed_before === true);
  }

  // Whether added account `userHash`, its card `card` from the validated
  // keyring entry, may open without the live card check: this server
  // confirmed its card for this master, has said nothing against it since,
  // and the card kept verifies again with the entry's keys.
  async #provenOfflineCard(owner, userHash, card) {
    const proofs = await this.#readCardProofs(owner);
    const origin = serverOrigin('');
    if (!proofs || proofs.refused?.[userHash]) return false;
    const kept = proofs.cards?.[userHash];
    if (!kept || kept.origin !== origin || !kept.row || typeof kept.row !== 'object') return false;
    const row = kept.row;
    if (row.user_hash !== userHash || wireBool(row.deleted_flag)) return false;
    let verdict;
    try {
      verdict = verifyUserCard(row);
    } catch {
      return false;
    }
    return verdict.status === 'verified' && !verdict.card.deletedFlag && sameCardKeys(row, card);
  }

  // An added account opened offline: its writes stay held (holdWrites) until
  // the server answers. Then its card is read live and, confirmed, the normal
  // card check of a sign-in passes before the writes are released; any other
  // live answer keeps them held on this device, is remembered, and shows in
  // the account's sync status (cardRefusal.ts). Tried again at every 'online'
  // event and every CARD_RECHECK_MS while this session lasts — a refusal
  // included, so a card the server confirms again releases them. Only this
  // session's check releases them: its end stops the checks, clears the
  // status and keeps the writes in the outbox, for the next session that
  // passes the card check to send.
  #checkCardOnReconnect(userHash, card, owner) {
    const signal = this.#sessionEnded?.signal;
    let resolveFirst;
    this.#identityCard = new Promise((resolve) => { resolveFirst = resolve; });
    this.#identityCardNow = { userHash, state: 'checking' };
    const settle = (result) => {
      if (!current()) return;
      this.#identityCardNow = { userHash, ...result };
      resolveFirst(result);
    };
    const current = () => !signal?.aborted && this.#currentUserHash === userHash;
    let running = false;
    let timer = null;
    const stop = () => {
      if (typeof window !== 'undefined') window.removeEventListener('online', attempt);
      clearInterval(timer);
    };
    const attempt = async () => {
      if (running || !current()) return;
      running = true;
      try {
        const verdict = await this.#confirmKeyringCard(owner, userHash, card);
        if (!current() || verdict === 'unavailable') return;
        if (verdict !== 'confirmed') {
          setCardRefusal(userHash, verdict);
          settle({ state: 'refused', reason: verdict });
          return;
        }
        await this.#passBootstrapCard(userHash, { mode: 'sign-in', card, deferDelivery: true });
        if (!current()) return;
        stop();
        clearCardRefusal(userHash);
        holdWrites(null);
        resumePendingWrites(userHash, this.#signingKeyOf(userHash));
        settle({ state: 'confirmed' });
      } catch (e) {
        console.warn('[keyring] the card check after an offline switch did not finish; it is tried again:', e?.name ?? 'error', e?.reason ?? '');
      } finally {
        running = false;
      }
    };
    signal?.addEventListener('abort', () => {
      stop();
      clearCardRefusal(userHash);
      if (this.#identityCardNow.userHash === userHash) this.#identityCardNow = { userHash, state: 'ended' };
      resolveFirst({ state: 'ended' });
    }, { once: true });
    if (typeof window !== 'undefined') window.addEventListener('online', attempt);
    timer = setInterval(attempt, CARD_RECHECK_MS);
  }

  // ---------- persona migration (task-subaccounts-client.md § Personas) ----------
  //
  // An account's v1 personas move from its legacy `personas` slot into its own
  // keyring: each derived with persona/v1, checked against its published card,
  // and stored with its full keys under its user_hash, its index, name and
  // hidden state. The slot stays readable, and its entries are kept, while both
  // formats are. An index is recorded as moved (the record's persona migration
  // map) only after a fresh read shows its entry in User Storage; a recorded
  // index is never moved again, so a removed entry stays removed. A run stopped
  // part way, or cut short by a card that could not be read, is finished by
  // the next one; an entry already there is never overwritten. The write adds
  // each entry only where the base it lands on (a retried write's included)
  // still has none and has not recorded its index (personaMigrationPatch), so
  // an entry written, or a removal recorded, while the run waited is kept.

  /**
   * Moves the active identity's v1 personas into its keyring. Resolves with
   * `state`: 'none' (nothing listed), 'complete', 'incomplete' (a card or the
   * keyring re-read was unavailable: try again later), 'pending' (a write
   * waits to reach the server), or 'unavailable' (a slot could not be read);
   * `moved` entries written, `recorded` indexes recorded, `skipped` personas
   * whose published card does not match their keys, `recovered` v2 personas
   * written back from their cards to a keyring proven missing (a missing one
   * is rebuilt only once every card could be read).
   */
  migratePersonas() {
    const owner = this.#currentUserHash;
    if (!owner || !(this.#signSkey instanceof Uint8Array) || !(this.#cryptSkey instanceof Uint8Array)) return Promise.resolve({ state: 'none' });
    const assertCurrent = this.#sessionFence('persona migration');
    return this.#personaWork(owner, () => this.#migratePersonas(owner, assertCurrent));
  }

  /** The migration started when the active identity became active: resolves when it has run. */
  personaMigrationSettled() {
    return this.#personaMigration;
  }

  #personaMigration = Promise.resolve({ state: 'none' });

  #startPersonaMigration() {
    let running;
    try {
      running = this.migratePersonas();
    } catch (e) {
      running = Promise.reject(e);
    }
    this.#personaMigration = running.catch((e) => {
      if (!(e instanceof SessionFencedError)) console.warn('[personas] the move into the keyring stopped; the next activation continues it:', e?.name ?? 'error');
      return { state: 'error' };
    });
  }

  async #migratePersonas(owner, assertCurrent) {
    const legacy = await this.#readProvenSlotJson(PERSONAS_SLOT, owner, assertCurrent);
    if (legacy.kind === 'unavailable') return { state: 'unavailable', reason: legacy.reason };
    const listed = legacy.kind === 'found' ? entriesOf(legacy.value) : new Map();
    if (!listed.size) return { state: 'none' };
    let keyringMissing = false;
    const readRecord = async () => {
      const slot = await this.#readPersonaKeyring(owner, assertCurrent);
      keyringMissing = slot.kind === 'absent';
      return slot.kind === 'unavailable' ? null : keyringRecordOf(slot.kind === 'found' ? slot.value : null);
    };
    const before = await readRecord();
    if (!before) return { state: 'unavailable', reason: 'the keyring slot' };

    const toRecord = {};
    const toMove = new Map();
    const entries = {};
    // A keyring proven missing is rebuilt with the v2 personas the master's
    // cards give back, which only it held: once rebuilt, nothing would tell
    // them lost. Until every card could be read, it is left missing.
    let recovered = 0;
    if (keyringMissing) {
      // the legacy slot lists v1 personas
      const listedHashes = new Set([...listed.keys()].map((index) => this.#personaUserHash(owner, index)));
      const found = await this.#recoverPersonaCards(owner, listedHashes, true, assertCurrent);
      if (!found.complete) return { state: 'incomplete', moved: 0, recorded: 0, skipped: 0, recovered: 0 };
      Object.assign(entries, found.kept);
      recovered = Object.keys(found.kept).length;
    }
    let incomplete = false;
    let skipped = 0;
    for (const [index, entry] of [...listed].sort(([a], [b]) => a - b)) {
      const userHash = this.#personaUserHash(owner, index);
      const place = placeOf(before, index, userHash);
      if (place === 'recorded') continue;
      if (place !== 'missing') {
        toRecord[index] = userHash;
        continue;
      }
      const card = await readServerCard(userHash);
      assertCurrent();
      if (card.kind === 'unavailable') {
        incomplete = true;
        continue;
      }
      const made = card.kind === 'found' ? this.#withPersona(owner, index, (persona) => personaKeyringEntry(persona, index, entry, card)) : null;
      if (!made) {
        skipped++;
        continue;
      }
      entries[userHash] = made;
      toMove.set(userHash, index);
    }

    if (toMove.size || recovered) {
      const saved = await this.saveSlotJson(KEYRING_SLOT, personaMigrationPatch(entries));
      assertCurrent();
      if (saved.status !== 'synced') return { state: 'pending', moved: toMove.size, recorded: 0, skipped, recovered };
      const after = await readRecord();
      assertCurrent();
      if (!after) return { state: 'incomplete', moved: toMove.size, recorded: 0, skipped, recovered };
      for (const [userHash, index] of toMove) {
        const place = placeOf(after, index, userHash);
        if (place === 'missing') incomplete = true;
        else if (place !== 'recorded') toRecord[index] = userHash;
      }
    }
    const recorded = Object.keys(toRecord).length;
    if (recorded) {
      const saved = await this.saveSlotJson(KEYRING_SLOT, keyringPatch({}, toRecord));
      assertCurrent();
      if (saved.status !== 'synced') return { state: 'pending', moved: toMove.size, recorded: 0, skipped, recovered };
    }
    return { state: incomplete ? 'incomplete' : 'complete', moved: toMove.size, recorded, skipped, recovered };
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
      const existing = slot.kind === 'found' ? this.#ownerKeyring(owner, slot.value).entries.get(card.user_hash) : undefined;
      // A persona the keyring keeps, of either version, is the master's own, never an added account.
      if (existing?.persona) throw new KeyringRefusedError('duplicate', 'This account is one of your personas.');
      if (existing) return this.#takeGuardianSeed(existing, card, accountKeys, assertCurrent);
      // The owner's own personas, read in the session the addition belongs to.
      const personas = await this.#readProvenSlotJson(PERSONAS_SLOT, owner, assertCurrent);
      if (personas.kind === 'unavailable') throw new KeyringRefusedError('unavailable', 'Your personas cannot be read now, so nothing was added. Try again when you are online.');
      if (personas.kind === 'found' && [...entriesOf(personas.value).keys()].some((index) => this.#personaUserHash(owner, index) === card.user_hash)) {
        throw new KeyringRefusedError('duplicate', 'This account is one of your personas.');
      }
      // Anywhere else in the person's set: reached through another account's
      // keyring or personas, by the walk the switcher lists. Only a healthy
      // path counts — what is reached through a damaged entry or an account
      // that does not verify or open is not in the set, and may be added. A
      // branch that cannot be fetched now may hold it: refused until it can.
      const set = await this.#walkMasterSet(owner, assertCurrent, card.user_hash);
      if (set.found?.kind === 'persona' && set.found.owner !== set.master) wipeSource(set.found.owner);
      if (set.found) throw new KeyringRefusedError('duplicate', 'This account is already in your set, through another of your accounts.');
      if (!set.complete && set.retryable) {
        throw new KeyringRefusedError('unavailable', 'Some accounts of your set cannot be read now, so nothing was added. Try again when you are online.');
      }
      const entry = {
        label: String(label ?? '').trim() || card.name || 'Added account',
        server: origin,
        card,
        keys: accountKeys,
        added_at: Math.floor(Date.now() / 1000),
      };
      // Added again on purpose after a detach: its tombstone goes, whatever the clocks said.
      const tombstoned = slot.kind === 'found' && readKeyringDetached(slot.value).has(card.user_hash);
      const saved = await this.saveSlotJson(KEYRING_SLOT, keyringPatch({ [card.user_hash]: entry }, {}, tombstoned ? { [card.user_hash]: null } : {}));
      assertCurrent();
      // What the server says of its card now, for opening it offline later.
      await this.#confirmKeyringCard(owner, card.user_hash, card).catch((e) => console.warn('[keyring] the added account\'s card was not checked:', e?.name ?? 'error'));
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
            ...(keys.accountSeed ? { account_seed: keys.accountSeed } : {}),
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
      // Off the persona queue, so the sign-in's reconciliation can be waited for here.
      await this.#keyringCopy;
      assertCurrent();
      const slot = await this.#masterKeyringRecord(owner, assertCurrent);
      if (slot.kind === 'unavailable') throw new KeyringRefusedError('unavailable', 'The added accounts cannot be read now. Try again when you are online.');
      const { entries, views } = this.#ownerKeyring(owner, slot.kind === 'found' ? slot.value : null);
      const entry = entries.get(userHash);
      if (!entry) {
        const damaged = views.find((view) => view.userHash === userHash)?.damaged;
        throw damaged
          ? new KeyringRefusedError('damaged', `This account cannot be opened: ${damaged} Add it again.`)
          : new KeyringRefusedError('unavailable', 'This account is not among the added accounts.');
      }
      // An account this server confirmed before: its card is read live first,
      // and nothing opens or is written unless the server still confirms it.
      // A read that does not complete decides nothing: the sign-in check, and
      // its offline fallback, follow. An account never confirmed here keeps
      // the sign-in check alone, which publishes a card the server lacks.
      if (await this.#cardConfirmedBefore(owner, userHash)) {
        const verdict = await this.#confirmKeyringCard(owner, userHash, entry.card);
        assertCurrent();
        if (verdict !== 'confirmed' && verdict !== 'unavailable') throw new KeyringRefusedError('card', CARD_REFUSAL_TEXT[verdict]);
      }
      return this.#activateIdentity(entry.card, entry.keys, {
        offline: { owner, proven: () => this.#provenOfflineCard(owner, userHash, entry.card) },
      });
    });
  }

  // ---------- the person's set (task-subaccounts-client.md § The person's set) ----------
  //
  // Read while the master is active: its own slots through its session, those
  // of every account reached through a keyring under that account's keys, in
  // a read context of the walk's own (#readAccountSlots) that keeps no
  // subscription, no session and no key past the walk (lib/identitySet).

  /** Lists the master's set: SetNodes, no keys; `complete` false when a branch could not be read. */
  /**
   * The master's set as the walk reaches it. A persona reached through
   * another account (depth > 1) is marked `promotable` when the change of
   * master would take it (#makeMaster): the walk opened it from a keyring
   * entry with its lineage verified, its keys check out against its card,
   * and it has no vault of its own on this device.
   */
  listSet() {
    const { owner, assertCurrent } = this.#masterPersonaSession('identity set');
    return this.#personaWork(owner, async () => {
      const opened = new Map();
      const walk = await this.#walkMasterSet(owner, assertCurrent, null, (entry) => opened.set(entry.card.user_hash, entry));
      await this.#loadLocalUserCards();
      const promotable = (node) => {
        const entry = node.kind === 'persona' && node.depth > 1 ? opened.get(node.userHash) : undefined;
        return !!entry && this.#masterKeysCheckOut(entry).ok && !this.#localUserCards.some((card) => card.user_hash === node.userHash);
      };
      return { nodes: walk.nodes.map((node) => (promotable(node) ? { ...node, promotable: true } : node)), complete: walk.complete };
    });
  }

  // The check a keyring entry's keys pass before it can be the master: they check out against its card.
  #masterKeysCheckOut(entry) {
    return checkAccount({ identity: entry.card, keys: entry.keys });
  }

  // `onOpen(entry)`: each keyring entry the walk opens, its lineage verified.
  // The walk says `retryable` when a branch it could not read may be read
  // later: the master's own slots, or another account's fetch that failed.
  async #walkMasterSet(owner, assertCurrent, target = null, onOpen = null) {
    const masterCard = this.#localUserCards.find((card) => card.user_hash === owner);
    const master = {
      userHash: owner,
      name: masterCard?.name ?? '',
      signSkey: this.#signSkey,
      cryptSkey: this.#cryptSkey,
      signPkey: masterCard?.sign_pkey ?? '',
    };
    let retryable = false;
    const walk = await walkSet(master, {
      read: async (account) => {
        const slots = account === master ? await this.#readMasterSlots(owner, assertCurrent) : await this.#readAccountSlots(account);
        if (slots.kind === 'unavailable' && (account === master || slots.transient)) retryable = true;
        return slots;
      },
      personaHash: (account, index, version = 1) => {
        const keys = { signSkey: account.signSkey, cryptSkey: account.cryptSkey };
        const family = version === 2 ? accountPersonasV2(keys) : accountPersonas(keys);
        try {
          return family.userHash(index);
        } finally {
          family.wipe();
        }
      },
      open: (entry) => {
        onOpen?.(entry);
        return {
          userHash: entry.card.user_hash,
          name: entry.card.name,
          signSkey: base64Bytes(entry.keys.sign_skey),
          cryptSkey: base64Bytes(entry.keys.crypt_skey),
          signPkey: entry.card.sign_pkey,
        };
      },
      describeDamage: describeKeyringDamage,
    }, { target });
    assertCurrent();
    return { ...walk, master, retryable };
  }

  // The master's own slots, through its session: its pending writes included.
  async #readMasterSlots(owner, assertCurrent) {
    const personas = await this.readPersonasSlot();
    if (personas.kind === 'unavailable') return { kind: 'unavailable', reason: 'your personas cannot be read now' };
    const keyring = await this.#readPersonaKeyring(owner, assertCurrent);
    if (keyring.kind === 'unavailable') return { kind: 'unavailable', reason: 'your added accounts cannot be read now' };
    return {
      kind: 'read',
      personas: personas.kind === 'found' ? personas.entries : null,
      // the record as read goes with it: its move records end legacy personas (movedPersonaEnded)
      keyring: keyring.kind === 'found' ? { ...readKeyring(keyring.value), record: keyring.value } : null,
    };
  }

  async #readPersonaKeyring(owner, assertCurrent) {
    const keyring = await this.#readProvenSlotJson(KEYRING_SLOT, owner, assertCurrent);
    // An absence proves nothing after a sign-in whose reconciliation could not
    // settle: a lost keyring may not have been written back from the vault
    // copy yet. Its result is read, never awaited — this runs on the persona
    // queue too (listSet), where the reconciliation runs (#masterKeyringRecord).
    if (keyring.kind === 'absent' && ['error', 'unavailable'].includes(this.#keyringCopyResult?.state)) {
      return { kind: 'unavailable', reason: 'your added accounts cannot be read now' };
    }
    return keyring;
  }

  // Another account's `personas` and `keyring` slots, read as the public can
  // read them and opened with its own keys: its root at the address its crypt
  // key derives, each row verified against its own signing key. Anything not
  // read, verified or opened makes the account unavailable, never empty.
  // `transient`: set when a fetch failed — the network, not the account — so
  // the same read may succeed later; a row that does not verify, open or
  // parse is not.
  async #readAccountSlots(account) {
    const unavailable = { kind: 'unavailable', reason: `${account.name || 'An account'} cannot be read now` };
    try {
      const storageKey = await deriveStorageKey(account.cryptSkey);
      const signPkeyOf = async (userHash) => (userHash === account.userHash ? account.signPkey : null);
      const readJson = async (uuid) => {
        const rows = await readShapeOnce('user_storage', `uuid='${uuid}'`, AbortSignal.timeout(20_000)).catch((error) => {
          throw Object.assign(new Error('the server cannot be reached', { cause: error }), { transient: true });
        });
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
        keyring: keyring ? { ...readKeyring(keyring), record: keyring } : null,
      };
    } catch (e) {
      console.warn('[EncryptionManagerPQ] an account of the set could not be read:', e?.message ?? e);
      return e?.transient ? { ...unavailable, transient: true } : unavailable;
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
      // Off the persona queue, so the sign-in's reconciliation — which may be
      // writing a lost keyring back — can be waited for here, as
      // activateKeyringAccount does; the walk then reads what it wrote.
      await this.#keyringCopy;
      assertCurrent();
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
      const { entries, views } = readKeyring(slot.kind === 'found' ? slot.value : null);
      if (!views.some((view) => view.userHash === userHash)) throw new KeyringRefusedError('unavailable', 'This account is not added to your account.');
      // A removal leaves no trace in the stored record: a moved persona's index
      // is recorded with it, so no later migration run brings the entry back.
      const persona = entries.get(userHash)?.persona;
      const moved = persona && this.#personaUserHash(owner, persona.index, personaVersionOf(persona)) === userHash ? { [persona.index]: userHash } : {};
      // The null every release reads as detached, and a tombstone that keeps it
      // detached when a device with an older copy comes back (#reconcileKeyringCopy).
      const tombstone = { [userHash]: { detached_at: Math.floor(Date.now() / 1000) } };
      const saved = await this.saveSlotJson(KEYRING_SLOT, keyringPatch({ [userHash]: null }, moved, tombstone));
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
      const entry = slot.kind === 'found' ? this.#ownerKeyring(owner, slot.value).entries.get(userHash) : undefined;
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
    const identity = this.#localUserCards.find(i => i.user_hash === userHash);
    if (!identity) {
      throw new Error(`User ${userHash} not found in local cards`);
    }

    if (this.#currentUserHash === userHash || this.#masterUserHash === userHash) {
      await this.logout();
    }

    if (identity.vaultId) await this.#clearAccountVault(identity.vaultId, identity.vaultLock ?? 'legacy');
    await this.#forgetAccountLocalState(userHash);

    await this.#removeLocalUserCard(identity);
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
    if (card) await this.#removeLocalUserCard(card);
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

  // Takes the account's entry off the list: `card` as the list showed it,
  // so an entry another writer pointed at another vault since stays.
  #removeLocalUserCard(card) {
    return this.#changeRegistry(async (cards) => removeEntry(await this.#shownEntriesOf(cards, card.user_hash), card.user_hash, { ifVaultId: card.vaultId }));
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

  // The account list as stored, unfiltered; a missing or garbled one reads as none.
  async #readRegistry() {
    const stored = await this.#rawStore.get(REGISTRY_KEY);
    return Array.isArray(stored) ? stored : [];
  }

  // The entries of the account list as stored, without its garbled items.
  async #readEntries() {
    return (await this.#readRegistry()).filter(isRecord);
  }

  async #loadLocalUserCards() {
    try {
      this.#localUserCards = await this.#withoutFailedRestores(await this.#readRegistry());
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

  // A registry entry as the account list shows it: a failed restore's entry
  // is hidden, or shown as the entry it replaced (null when none).
  async #shownCard(card) {
    return card.vaultId ? afterFailedRestore(card, card.vaultId, await this.#failedRestoreMark(card.vaultId)) : card;
  }

  async #withoutFailedRestores(cards) {
    return (await mapEntries(cards, (card) => this.#shownCard(card))).filter(isRecord);
  }

  // `cards` with the entries of `userHash` as the list shows them: an edit
  // of an entry made over a failed restore's is an edit of the one shown.
  #shownEntriesOf(cards, userHash) {
    return mapEntries(cards, (card) => (card.user_hash === userHash ? this.#shownCard(card) : card));
  }

  /**
   * Changes the device's account list. The list is shared: another tab, or
   * another frontend of this origin using @buckitup/pq-client
   * (deviceAccounts), adds, renames and removes entries too, under the same
   * 'pq-restore' lock. So a change is made to the list as stored now, read
   * again under that lock, never by writing this tab's copy back.
   * `change` gets the stored list, unfiltered, and resolves to the list to
   * store; null or the same array writes nothing. Resolves to the list as
   * stored after the change; #localUserCards is then that list as shown
   * (#withoutFailedRestores), the filter never reaching storage.
   * `restoreLockHeld`: the caller already holds 'pq-restore', which is not
   * reentrant. Otherwise the lock is taken if it can be (withRestoreLockIfAvailable).
   * Either way the write is one at a time in this tab (inRegistryQueue).
   * Rejects when the list cannot be read or written; nothing is written
   * after a failed read.
   */
  async #changeRegistry(change, { restoreLockHeld = false } = {}) {
    const write = () => inRegistryQueue(async () => {
      const stored = await this.#readRegistry();
      const next = await change(stored);
      if (!next || next === stored) return stored;
      await this.#rawStore.set(REGISTRY_KEY, next);
      return next;
    });
    const cards = await (restoreLockHeld ? write() : withRestoreLockIfAvailable(write));
    // Outside the lock: only this tab's view. A later change refreshes it again.
    const seq = ++this.#registryRefresh;
    const shown = await this.#withoutFailedRestores(cards);
    if (seq === this.#registryRefresh) this.#localUserCards = shown;
    return cards;
  }

  // #changeRegistry for a change the caller goes on without when it cannot
  // be saved: the failure is logged and the change applied to this tab's
  // copy, which holds it until the list is next loaded (#loadLocalUserCards).
  // Registration and import load it at once, so for them a failed write
  // still fails the sign-in. `change` must be pure: it may run twice, the
  // second time on that copy — the list as shown, not as stored. Resolves to
  // the list written, or to that copy.
  async #changeRegistryOrKeep(change, options) {
    try {
      return await this.#changeRegistry(change, options);
    } catch (err) {
      console.error('Failed to save local user cards:', err);
      this.#localUserCards = (await change(this.#localUserCards)) ?? this.#localUserCards;
      return this.#localUserCards;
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
    // One synchronous read of the session: the seed is always the one adopted
    // with these keys, never another identity's after a switch.
    return {
      sign_skey: arrayToBase64(this.#signSkey),
      crypt_skey: arrayToBase64(this.#cryptSkey),
      evm_skey: this.#evmSkey,
      contact_skey: this.#contactSkey,
      ...(this.#accountSeed ? { account_seed: this.#accountSeed } : {}),
      sign_pkey: card.sign_pkey,
      crypt_pkey: card.crypt_pkey
    };
  }

  /**
   * `keyringSnapshot`: a backup file's `keyring` ({ entries, taken_at }),
   * kept in the imported account's vault before its card is published and
   * merged at its sign-ins as master (#mergeKeyringSnapshot).
   */
  async importVaultKeys(keys, identity, { lock = 'prf', keyringSnapshot = null } = {}) {
    if (typeof lock === 'object') return withRestoreLock(() => this.#importVaultKeys(keys, identity, { lock, restoreLockHeld: true, keyringSnapshot }));
    return this.#importVaultKeys(keys, identity, { lock, restoreLockHeld: false, keyringSnapshot });
  }

  async #importVaultKeys(keys, identity, { lock, restoreLockHeld, keyringSnapshot = null }) {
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

    await (restoreLockHeld ? this.#clearRestoreLeftovers() : this.clearRestoreLeftovers())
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
      await this.#writeImportedAccount(userVault, { keys, identity, reuseExistingVault, signSkey, cryptSkey, restoreLockHeld });
      // Before the card goes out: an import that ends card-deferred keeps it as well.
      if (keyringSnapshot) {
        await userVault.set(KEYRING_SNAPSHOT, JSON.stringify({ owner: identity.user_hash, entries: keyringSnapshot.entries, taken_at: keyringSnapshot.taken_at }));
      }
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
      // Run inside the restore, which holds 'pq-restore'.
      const registryBack = await step('putting the account entry back', () => this.#changeRegistry(
        (cards) => mapEntries(cards, (card) => afterFailedRestore(card, vaultId, { userHash, replacedCard })),
        { restoreLockHeld: true },
      ));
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
      const mark = await this.#failedRestoreMark(vaultId);
      const failed = !!mark;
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
        if (mark) await this.#changeRegistry((cards) => mapEntries(cards, (card) => afterFailedRestore(card, vaultId, mark)), { restoreLockHeld: true });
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

  async #writeImportedAccount(userVault, { keys, identity, reuseExistingVault, signSkey, cryptSkey, restoreLockHeld }) {
    await this.#writeImportedKeys(userVault, { keys, identity, reuseExistingVault, signSkey, cryptSkey });

    identity.vaultId = userVault.id;
    identity.vaultLock = isPrfVault(userVault) ? 'prf' : 'legacy';
    await this.#changeRegistryOrKeep(async (cards) => upsertEntry(await this.#shownEntriesOf(cards, identity.user_hash), identity), { restoreLockHeld });
    await this.#rawStore.set(`pq-vault-owner-${userVault.id}`, identity.user_hash);

    // Same card boundary as registration: the card may not exist on this Pi
    // yet, and the session activates only once it is accepted.
    await this.#openForBootstrap(identity.user_hash, userVault);
  }

  // The backup's keys in the account's vault. A seeded backup (checked: its
  // seed derives every key) is written by the SDK, which refuses, before
  // writing anything, a vault holding another account or this one without its
  // seed: a seed is never added in place. A seedless backup never touches a
  // seed the vault has: it must carry the very keys that seed derives, and
  // then nothing of them is written again.
  async #writeImportedKeys(userVault, { keys, identity, reuseExistingVault, signSkey, cryptSkey }) {
    if (keys.account_seed !== undefined) {
      try {
        await writeSeededVaultAccount(userVault, keys.account_seed);
      } catch (e) {
        if (e instanceof VaultOccupiedError) throw new AccountSeedConflictError(e);
        throw e;
      }
      return;
    }
    if (reuseExistingVault && (await readVaultAccountSeed(userVault, { userHash: identity.user_hash }))) {
      const stored = await this.#readVaultKeys(userVault);
      try {
        const same = sameKeyBytes(stored.signSkey, signSkey)
          && sameKeyBytes(stored.cryptSkey, cryptSkey)
          && sameKeyBytes(stored.evmSkey, keys.evm_skey, hexToBytes)
          && sameKeyBytes(stored.contactSkey, keys.contact_skey, contactSkeyBytes)
          && (!keys.meta_seed || sameKeyBytes((await userVault.get('meta_seed')) ?? null, keys.meta_seed, hexToBytes));
        if (!same) throw new AccountSeedConflictError();
      } finally {
        stored.signSkey?.fill?.(0);
        stored.cryptSkey?.fill?.(0);
      }
      return;
    }
    // Stored in the one spelling the SDK writes, whichever the checked backup used.
    const canonical = canonicalHexKeys(keys);
    await userVault.set(`sign_skey`, signSkey);
    await userVault.set(`crypt_skey`, cryptSkey);
    await userVault.set(`evm_skey`, canonical.evm_skey);
    await userVault.set(`contact_skey`, canonical.contact_skey);
    if (canonical.meta_seed) {
      // Owners may hold meta-addresses from the seed already here: replacing
      // it would leave this device unable to approve for them.
      const present = reuseExistingVault ? await userVault.get(`meta_seed`) : null;
      if (!present) await userVault.set(`meta_seed`, canonical.meta_seed);
      else if (!sameKeyBytes(present, canonical.meta_seed, hexToBytes)) console.warn('[vault] the imported guardian seed differs from this device\'s; this device keeps its own');
    }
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
    // An import refuses a seed without the guardian seed it derives.
    if (keys.account_seed && !keys.meta_seed) {
      throw new Error('This account has its recovery seed but no guardian seed in its vault and cannot be backed up or linked.');
    }
    return { version: 1, identity, keys };
  }

  /** Whether the identity open now has a recovery phrase: it was made from a seed this session holds. */
  get hasRecoveryPhrase() {
    return this.#accountSeed !== null;
  }

  /**
   * The open identity's 24-word recovery phrase, after a fresh check with the
   * device's passkey on every call: the master's PRF vault is opened again from
   * a new assertion, user verification required. Nothing is kept here; the
   * words go only to the caller, with the identity they belong to. Throws
   * SessionFencedError when the identity changed while the passkey was asked,
   * RecoveryPhraseUnavailableError for an identity without a seed, and
   * PasskeyCheckUnavailableError when this device's sign-in is not a PRF passkey.
   */
  async revealRecoveryPhrase() {
    const assertCurrent = this.#sessionFence('recovery phrase');
    const userHash = this.#currentUserHash;
    const seedHex = this.#accountSeed;
    if (!seedHex) throw new RecoveryPhraseUnavailableError();
    await this.#checkDevicePasskey(assertCurrent);
    assertCurrent();
    if (this.#accountSeed !== seedHex) throw new SessionFencedError('recovery phrase: the account changed while the passkey was asked');
    const seed = accountSeedFromHex(seedHex);
    try {
      return { userHash, words: accountSeedToPhrase(seed).split(' ') };
    } finally {
      seed.fill(0);
    }
  }

  // One new passkey assertion for the master's vault, proved by opening that
  // vault with it: an answer from any other passkey does not decrypt it. The
  // extra handle is locked at once; the session's own vault keeps its key.
  async #checkDevicePasskey(assertCurrent) {
    const vault = this.#currentVault;
    const master = this.#localUserCards.find((card) => card.user_hash === this.#masterUserHash);
    if (!isPrfVault(vault) || !master || master.vaultId !== vault.id) throw new PasskeyCheckUnavailableError();
    const lock = await prfLockOf(vault.id);
    assertCurrent();
    if (!lock) throw new PasskeyCheckUnavailableError();
    const proof = await openPrfVault(vault.id, lock);
    proof.lock();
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

  /** The open account's session for the owner's screen of its custodian node: vouches and the endorsement are signed with it. */
  custodianSession(userHash) {
    if (!userHash || this.#currentUserHash !== userHash || !this.#signSkey) return null;
    return this.#contactAccessSession(userHash);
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
    const save = async (uuid, jsonPatch, knownEmpty = false, planAgainstLatest = false) => {
      sameAccount();
      statuses.push(await saveStorageJsonPatch({ userHash, uuid, jsonPatch, signSkey, knownEmpty, planAgainstLatest }));
    };
    const mapped = await this.#slotUuid(name);
    let slotUuid = null;
    let prior = { state: 'unknown' };
    const minted = new Set();
    await this.#ensureSlot(name, async (uuid) => {
      sameAccount();
      const base = await this.#readJsonAt(uuid, `The ${name} slot`, { strict: true });
      prior = classifySlotPrior({ base, createdByThisWrite: minted.has(uuid) });
      // A keyring write keeps its patch until it is delivered: built on an
      // older revision than the server's, it is planned again on the newer one
      // rather than delivered over it, a detach another device made included
      // (ingest.ts, requirePatchRowCurrent).
      await save(uuid, patch, !mapped && base === null, name === KEYRING_SLOT);
      slotUuid = uuid;
    }, { writeMap: (mapPatch) => save(this.#rootSlotUuid(), mapPatch), onMint: (uuid) => minted.add(uuid) });
    if (this.#currentUserHash !== userHash) throw new Error('The account changed while this write was out');
    const value = await this.#readJsonAt(slotUuid, `The ${name} slot`, { strict: true });
    const status = ['awaiting-approval', 'awaiting-recovery', 'queued'].find((s) => statuses.includes(s)) ?? 'synced';
    // The master's keyring goes into its vault copy in the same step: once the
    // server has it, as the server holds it. An add or a detach still waiting
    // in the outbox is reported done too (the add screen, device link's
    // `done`), and an offline reload lists from the copy: that write's patch,
    // and only it, is applied to the copy and kept beside it until the server
    // has it — never this device's whole view of the slot, which can still hold
    // an entry another device detached. The next sign-in rebuilds the copy from
    // the server's verified record and the patches still unsent, and drops
    // those the server refused (#reconcileKeyringCopy).
    if (name === KEYRING_SLOT && userHash === this.#masterUserHash) {
      if (status === 'synced') {
        await this.#writeKeyringCopy(userHash, value);
      } else {
        const before = await this.#readKeyringCopy(userHash);
        const pending = await this.#readKeyringCopyPending(userHash);
        await this.#writeKeyringCopy(userHash, applyKeyringPatch(before, patch), {
          queued: [...pending.queued, patch],
          confirmed: pending.queued.length ? pending.confirmed : before ?? {},
        });
      }
    }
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
