// Changing the master on this device (task-subaccounts-client.md § Switching
// the master): the record that lets a start after an interruption finish or
// undo it, and the one decision that record serves.

/** rawStore key prefix of a master change's record; the new vault's id follows it. */
export const MASTER_SWITCH_PREFIX = 'pq-master-switch-';

/**
 * Written before the new master's vault is made, removed once the vault that
 * is no longer used is gone. The registry says which side of the change the
 * device is on: its card for the new master names the new vault only once
 * the change is committed.
 */
export interface MasterSwitchMarker {
	oldUserHash: string;
	newUserHash: string;
	oldVaultId: string;
	newVaultId: string;
}

export type MasterSwitchRefusal =
	| 'not-signed-in' // no master is open here
	| 'already' // the account is the master already
	| 'persona' // a persona has no backups of its own
	| 'not-found' // not an account of the set, or the set cannot be read now
	| 'damaged' // its keyring entry does not check out
	| 'local' // it already signs in on this device with a vault of its own
	| 'lock' // the master's vault is not locked by a passkey this change can reuse
	| 'recovery' // a community-backup recovery is in progress in the master's vault
	| 'offline' // the old master could not be added to the new master's keyring on the server
	| 'conflict' // the new master's keyring holds the old master in an entry that does not check out, never replaced
	| 'detached'; // the new master's keyring records a detach of the old master, never written over

export class MasterSwitchRefusedError extends Error {
	constructor(readonly code: MasterSwitchRefusal, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = 'MasterSwitchRefusedError';
	}
}

export const isMasterSwitchMarker = (value: unknown): value is MasterSwitchMarker => {
	const marker = value as Partial<MasterSwitchMarker> | null;
	return !!marker && ['oldUserHash', 'newUserHash', 'oldVaultId', 'newVaultId'].every((field) => typeof marker[field as keyof MasterSwitchMarker] === 'string' && marker[field as keyof MasterSwitchMarker]);
};

/**
 * The vault an interrupted change left behind, to be cleared: the old
 * master's once the registry names the new vault, the new one otherwise.
 * `null` when that vault is still in use — named by a card, or open — so
 * nothing is cleared on a guess.
 */
export const leftoverVault = (
	marker: MasterSwitchMarker,
	registry: ReadonlyArray<{ user_hash?: string; vaultId?: string }>,
	openVaultId: string | null,
): string | null => {
	const committed = registry.some((card) => card.user_hash === marker.newUserHash && card.vaultId === marker.newVaultId);
	const discard = committed ? marker.oldVaultId : marker.newVaultId;
	if (discard === openVaultId || registry.some((card) => card.vaultId === discard)) return null;
	return discard;
};
