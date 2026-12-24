/**
 * An entry of the device's account list ('pq-vaults-registry') as another
 * frontend of the same origin writes it through @buckitup/pq-client
 * (deviceAccounts): the same key, the same entry shape, an account the app
 * did not make.
 */
export const INTEGRATOR_ENTRY = Object.freeze({
	user_hash: 'u_' + 'f'.repeat(128),
	vaultId: 'integrator-vault',
	vaultLock: 'prf',
	name: 'Integrator',
	sign_pkey: 'c2lnbg',
	crypt_pkey: 'Y3J5cHQ',
	userStorage: Object.freeze({}),
});
