// @vitest-environment jsdom
// Backup Center's status line: only guardians who keep enough pieces protect
// the account; a backup file saved on this device is named beside them but
// protects nothing alone. No verdict before the guardians answered.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import { fakeBackupStore, makeRun } from './helpers/communityBackup';

const ME = 'u_' + 'a'.repeat(128);
const H = vi.hoisted(() => ({ store: null, user: null, set: null }));
vi.mock('@/store/recoveryBackup.store', () => ({ useRecoveryBackupStore: () => H.store }));
// The cards have their own tests; here they would only pull in the crypto stack.
vi.mock('@/components/recovery/backup/CommunityBackupCard.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/recovery/SharesIKeepCard.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/recovery/PasskeyRecoveryCard.vue', () => ({ default: { render: () => null } }));
vi.mock('@/components/recovery/RecoveryPhraseCard.vue', () => ({ default: { render: () => null } }));
vi.mock('@/store/userPQ.store', () => ({ userPQStore: () => H.user }));
// The person's set as read (identitySet.store): its state and what comes back with the master.
vi.mock('@/store/identitySet.store', () => ({ useIdentitySetStore: () => H.set }));

const { default: Page } = await import('@/views/backup/Page_Backup_Dashboard.vue');
const { rememberBackupFileSaved, forgetBackupFileRecord } = await import('@/lib/backupFileRecord');

const render = () => mount(Page, {
	global: {
		provide: { $modal: ref({ open: vi.fn() }) },
		stubs: { FullContentBlock: { template: '<div><slot name="content" /></div>' }, UiRow: true },
	},
});
const status = (w) => w.find('[data-test="backup-status"]');

/** A finished backup whose guardians all said they store their piece. */
const liveBackup = () => {
	const run = makeRun({ step: 'done', secretId: '0x1', version: 1 });
	H.store.receipts = Object.fromEntries(run.guardians.map((g) => [g.userHash, 'stored']));
	return run;
};

beforeEach(() => {
	H.store = fakeBackupStore();
	H.store.loaded = true;
	H.user = {
		currentUser: { user_hash: ME }, currentUserHash: ME, masterUserHash: ME, activeIsMaster: true,
		getMyUserByHash: (hash) => (hash === ME ? { user_hash: ME, name: 'Alice' } : undefined),
	};
	H.set = { state: 'idle', recoverable: 0 };
	forgetBackupFileRecord(ME);
});

describe('Backup Center status', () => {
	it('says nothing until the guardians answered', () => {
		H.store.loaded = false;
		expect(status(render()).exists()).toBe(false);
	});

	it('is not protected with neither a file nor a backup', () => {
		expect(status(render()).text()).toContain('Account not protected');
	});

	it('does not count a backup file alone as protection, and shows its date', () => {
		rememberBackupFileSaved(ME, Math.floor(Date.UTC(new Date().getFullYear(), 9, 12, 12) / 1000));
		const w = render();
		expect(status(w).text()).toContain('Account not protected');
		expect(status(w).text()).toContain('A backup file alone can be lost');
		expect(w.find('[data-test="file-saved"]').text()).toBe('saved 12 Oct');
	});

	it('counts guardians only once they keep enough pieces, and names both ways', () => {
		H.store.run = makeRun({ step: 'done', secretId: '0x1', version: 1 });
		expect(status(render()).text()).toContain('Account not protected');

		H.store.run = liveBackup();
		expect(status(render()).text()).toContain('You can get back in with your guardians.');

		rememberBackupFileSaved(ME);
		expect(status(render()).text()).toContain('You can get back in with your guardians or with your backup file.');
	});

	it('does not count a revoked backup', () => {
		H.store.run = { ...liveBackup(), revokedAt: 1_700_000_500 };
		expect(status(render()).text()).toContain('Account not protected');
	});
});

describe('Backup Center and the person\'s set', () => {
	const count = (w) => w.find('[data-test="backup-set-count"]');

	it('says how many identities come back with the master', () => {
		H.set = { state: 'listed', recoverable: 3 };
		expect(count(render()).text()).toBe('3 identities come back with this account.');
		H.set = { state: 'listed', recoverable: 1 };
		expect(count(render()).text()).toBe('1 identity comes back with this account.');
	});

	it('says "at least" while some accounts of the set cannot be read', () => {
		H.set = { state: 'incomplete', recoverable: 2 };
		expect(count(render()).text()).toBe('At least 2 identities come back with this account; some of your accounts cannot be read now.');
	});

	it('says nothing before the set is read, or when the master stands alone', () => {
		H.set = { state: 'loading', recoverable: 0 };
		expect(count(render()).exists()).toBe(false);
		H.set = { state: 'listed', recoverable: 0 };
		expect(count(render()).exists()).toBe(false);
	});

	it('names the master in place of passkey recovery while another identity is active', () => {
		H.user = { ...H.user, currentUser: { user_hash: 'u_' + 'b'.repeat(128) }, currentUserHash: 'u_' + 'b'.repeat(128), activeIsMaster: false };
		H.set = { state: 'listed', recoverable: 3 };
		const w = render();
		expect(count(w).exists()).toBe(false);
		expect(w.find('[data-test="passkey-recovery-master-only"]').text()).toContain('Passkey recovery is set up in Alice');
	});
});
