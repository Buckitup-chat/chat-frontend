// Which vault a stopped master change leaves to clear (lib/identitySet/masterSwitch):
// the new one until the registry names it, the old one after; never one in use.
import { describe, it, expect } from 'vitest';
import { isMasterSwitchMarker, leftoverVault, type MasterSwitchMarker } from '@/lib/identitySet/masterSwitch';

const marker: MasterSwitchMarker = { oldUserHash: 'u_a', newUserHash: 'u_b', oldVaultId: 'old', newVaultId: 'new' };

describe('a master change\'s record', () => {
	it('before the commit, leaves the new vault to clear', () => {
		expect(leftoverVault(marker, [{ user_hash: 'u_a', vaultId: 'old' }], 'old')).toBe('new');
	});

	it('after the commit, leaves the old vault to clear', () => {
		expect(leftoverVault(marker, [{ user_hash: 'u_b', vaultId: 'new' }], 'new')).toBe('old');
		expect(leftoverVault(marker, [{ user_hash: 'u_b', vaultId: 'new' }], null)).toBe('old');
	});

	it('clears nothing a card still names, or that is open', () => {
		expect(leftoverVault(marker, [{ user_hash: 'u_b', vaultId: 'new' }, { user_hash: 'u_c', vaultId: 'old' }], null)).toBeNull();
		expect(leftoverVault(marker, [{ user_hash: 'u_b', vaultId: 'new' }], 'old')).toBeNull();
		expect(leftoverVault(marker, [], 'new')).toBeNull();
	});

	it('is recognised only whole', () => {
		expect(isMasterSwitchMarker(marker)).toBe(true);
		expect(isMasterSwitchMarker({ ...marker, newVaultId: '' })).toBe(false);
		expect(isMasterSwitchMarker({ userHash: 'u_a', oldVaultId: 'old', newVaultId: 'new' })).toBe(false);
		expect(isMasterSwitchMarker(null)).toBe(false);
	});
});
