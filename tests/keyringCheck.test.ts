// @vitest-environment jsdom
// What makes a keyring entry an account (src/lib/keyring): the one check every
// source and every read makes, with real keys, each rule broken on its own.
import { describe, it, expect } from 'vitest';
import * as secp from '@noble/secp256k1';
import { bytesToHex } from '@noble/hashes/utils';
import { generateIdentityKeys, cardKeyFields } from '@buckitup/pq-client/identity';
import { arrayToBase64 } from '@/libs/enigma';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { toBytes } from '@buckitup/pq-client/signature';
import { checkAccount, readKeyring, serverLine, serverOrigin, appServer, cardOf } from '@/lib/keyring/keyring';

/** An account as a backup carries it: its card and exportBackup's keys. */
const account = (name = 'Bob') => {
	const keys = generateIdentityKeys();
	const card = { ...cardKeyFields(keys), name };
	return {
		identity: card as Record<string, unknown>,
		keys: {
			sign_skey: arrayToBase64(keys.signSkey),
			crypt_skey: arrayToBase64(keys.cryptSkey),
			contact_skey: bytesToHex(keys.contactSkey),
			evm_skey: bytesToHex(secp.utils.randomPrivateKey()),
			meta_seed: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
		} as Record<string, unknown>,
	};
};

const bob = account('Bob');
const carol = account('Carol');
// Certificates over Bob's public keys, but signed with Carol's signing key.
const carolSign = toBytes(String(carol.keys.sign_skey));
const carolCryptCertOverBob = arrayToBase64(ml_dsa87.sign(toBytes(String(bob.identity.crypt_pkey)), carolSign));
const carolContactCertOverBob = arrayToBase64(ml_dsa87.sign(toBytes(String(bob.identity.contact_pkey)), carolSign));

describe('an account\'s card and keys', () => {
	it('are one account\'s when every key is the card\'s', () => {
		expect(checkAccount(bob)).toEqual({ ok: true, noGuardianKeys: false });
	});

	it.each([
		['a user_hash that is not its signing key\'s', { identity: { ...bob.identity, user_hash: carol.identity.user_hash } }, /does not match its public signing key/],
		['a secret signing key of another account', { keys: { ...bob.keys, sign_skey: carol.keys.sign_skey } }, /belongs to another account/],
		['a KEM key that opens nothing sealed to its card', { keys: { ...bob.keys, crypt_skey: carol.keys.crypt_skey } }, /encryption key does not match/],
		['a contact key its card does not certify', { keys: { ...bob.keys, contact_skey: carol.keys.contact_skey } }, /contact key/],
		['an EVM key that is no key', { keys: { ...bob.keys, evm_skey: 'zz' } }, /EVM key/],
		['no contact key', { keys: { ...bob.keys, contact_skey: '' } }, /no contact_skey/],
		['no crypt certificate on its card', { identity: { ...bob.identity, crypt_cert: '' } }, /no crypt_cert/],
		['a malformed guardian seed', { keys: { ...bob.keys, meta_seed: 'not hex' } }, /guardian seed/],
		['a non-string guardian seed', { keys: { ...bob.keys, meta_seed: 123 } }, /guardian seed/],
		// certificates: each signed with the account's key over its own public key (SDK cardKeyFields)
		['a crypt certificate signed by another account', { identity: { ...bob.identity, crypt_cert: carolCryptCertOverBob } }, /crypt certificate/],
		['a contact certificate signed by another account', { identity: { ...bob.identity, contact_cert: carolContactCertOverBob } }, /contact certificate/],
		['a crypt certificate over another key', { identity: { ...bob.identity, crypt_cert: carol.identity.crypt_cert } }, /crypt certificate/],
		['the contact certificate in the crypt certificate\'s place', { identity: { ...bob.identity, crypt_cert: bob.identity.contact_cert } }, /crypt certificate/],
		['a certificate that is not base64', { identity: { ...bob.identity, contact_cert: '%%%' } }, /contact certificate/],
	])('are refused with %s', (_, change, reason) => {
		const check = checkAccount({ identity: bob.identity, keys: bob.keys, ...change });
		expect(check.ok).toBe(false);
		expect(check.ok === false && check.reason).toMatch(reason);
	});

	it('are an account without guardian keys when the backup has no guardian seed', () => {
		const { meta_seed: _seed, ...keys } = bob.keys;
		expect(checkAccount({ identity: bob.identity, keys })).toEqual({ ok: true, noGuardianKeys: true });
	});
});

describe('the keyring as read', () => {
	const entry = (a: typeof bob, extra: Record<string, unknown> = {}) => ({
		label: String(a.identity.name), server: 'https://partner.example', card: cardOf(a.identity), keys: a.keys, added_at: 1, ...extra,
	});

	it('lists usable entries with their keys and damaged ones without, and never a key in a view', () => {
		const { meta_seed: _seed, ...noSeed } = carol.keys;
		const { entries, views } = readKeyring({ entries: {
			[String(bob.identity.user_hash)]: entry(bob),
			[String(carol.identity.user_hash)]: entry(carol, { keys: noSeed }),
			// stored under the wrong hash
			['u_' + 'a'.repeat(128)]: entry(bob),
			// a key of another account
			[String(bob.identity.user_hash) + 'x']: { ...entry(bob), card: { ...cardOf(bob.identity), user_hash: String(bob.identity.user_hash) + 'x' } },
		} });
		expect([...entries.keys()]).toEqual([bob.identity.user_hash, carol.identity.user_hash]);
		expect(views.find((v) => v.userHash === carol.identity.user_hash)?.noGuardianKeys).toBe(true);
		expect(views.filter((v) => v.damaged).map((v) => v.damaged)).toEqual([
			'It is stored under another account.',
			expect.stringMatching(/public signing key/),
		]);
		for (const view of views) expect(JSON.stringify(view)).not.toMatch(/skey|meta_seed/);
	});

	it('lists an entry whose certificate does not verify as damaged, with no keys to open it by', () => {
		const forged = { ...cardOf(bob.identity), contact_cert: carolContactCertOverBob };
		const { entries, views } = readKeyring({ entries: { [String(bob.identity.user_hash)]: { ...entry(bob), card: forged } } });
		expect(entries.size).toBe(0);
		expect(views).toEqual([expect.objectContaining({ userHash: bob.identity.user_hash, damaged: expect.stringMatching(/contact certificate/) })]);
	});

	it('does not erase a malformed guardian seed before checking a stored entry', () => {
		const malformed = { ...entry(bob), keys: { ...bob.keys, meta_seed: 123 } };
		const { entries, views } = readKeyring({ entries: { [String(bob.identity.user_hash)]: malformed } });
		expect(entries.size).toBe(0);
		expect(views[0].damaged).toMatch(/guardian seed/);
	});

	it('reads a detached entry, as a copy not yet written back holds it (null), as gone, not damaged', () => {
		const { entries, views } = readKeyring({ entries: { [String(bob.identity.user_hash)]: null, [String(carol.identity.user_hash)]: entry(carol) } });
		expect([...entries.keys()]).toEqual([carol.identity.user_hash]);
		expect(views.map((v) => v.userHash)).toEqual([carol.identity.user_hash]);
	});

	it('is empty for a record with no entries', () => {
		expect(readKeyring(null).views).toEqual([]);
		expect(readKeyring({ entries: [] }).views).toEqual([]);
	});
});

describe('where an account lives', () => {
	it('says nothing for this server, and both servers for another', () => {
		const here = appServer();
		expect(serverLine(here)).toBeNull();
		expect(serverLine('https://partner.example', 'https://app.example')).toBe('from partner.example · on app.example');
	});

	it('takes an address as typed, and this server when none is', () => {
		expect(serverOrigin('partner.example/path')).toBe('https://partner.example');
		expect(serverOrigin('  ')).toBe(appServer());
		expect(() => serverOrigin('ftp://partner.example')).toThrow(/https/);
	});
});
