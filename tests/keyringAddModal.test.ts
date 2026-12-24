// @vitest-environment jsdom
// The screen that adds an account to the master's keyring: a backup file is
// read the way a restore reads it (useBackupFile), and both sources, the file
// and another account of this device, end in the keyring store's one path.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { reactive } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';
import { encryptBackupFile } from '@/lib/backupCrypto';

const MASTER = 'u_' + 'a'.repeat(128);
const CAROL = 'u_' + 'c'.repeat(128);
const BACKUP = {
	version: 1,
	identity: { user_hash: 'u_' + 'b'.repeat(128), name: 'Bob', sign_pkey: 'spk', crypt_pkey: 'cpk' },
	keys: { sign_skey: 'c2s=', crypt_skey: 'Y3M=', evm_skey: '0xevm', contact_skey: '0xcontact' },
};
const PASSWORD = 'Correct-Horse-9!';

const userPQ = reactive({
	masterUserHash: MASTER,
	myLocalUsers: [{ user_hash: MASTER, name: 'Alice' }, { user_hash: CAROL, name: 'Carol' }],
	getMyUserByHash: (hash: string) => (hash === MASTER ? { user_hash: MASTER, name: 'Alice' } : undefined),
});
vi.mock('@/store/userPQ.store', () => ({ userPQStore: () => userPQ }));

const keyring = {
	addFromBackup: vi.fn(async () => ({ userHash: BACKUP.identity.user_hash, label: 'Bob', name: 'Bob', server: '', added_at: 1, slot: 'synced' })),
	addLocal: vi.fn(async () => ({ userHash: CAROL, label: 'Carol', name: 'Carol', server: '', added_at: 1, slot: 'synced', noGuardianKeys: true })),
	// an import begun as the file is picked: its add is the one call this screen makes
	beginImport: vi.fn(() => ({ add: (...args: unknown[]) => (keyring.addFromBackup as (...a: unknown[]) => unknown)(...args) })),
};
vi.mock('@/store/keyring.store', () => ({ useKeyringStore: () => keyring }));

const { default: Modal_Keyring_Add } = await import('@/components/modal/views/Modal_Keyring_Add.vue');

const services = () => ({ $swal: { fire: vi.fn() }, $mitt: { emit: vi.fn() } });
const mountModal = (svc: ReturnType<typeof services>) => mount(Modal_Keyring_Add, { global: { provide: svc, stubs: { InfoTooltip: true } } });

beforeEach(() => {
	keyring.addFromBackup.mockClear();
	keyring.addLocal.mockClear();
	keyring.beginImport.mockClear();
});

describe('adding an account', () => {
	it('reads an encrypted backup file as a restore does, and adds what it holds with the server given', async () => {
		const svc = services();
		const modal = mountModal(svc);
		await modal.get('[data-test="keyring-server"]').setValue('partner.example');
		const body = await encryptBackupFile(JSON.stringify(BACKUP), PASSWORD);
		const input = modal.get('input[type="file"]');
		Object.defineProperty(input.element, 'files', { value: [new File([body], 'bob.bukitup')] });
		await input.trigger('change');
		await vi.waitFor(() => expect(modal.find('[data-test="keyring-password"]').exists()).toBe(true));

		await modal.get('[data-test="keyring-password"]').setValue(PASSWORD);
		await modal.get('[data-test="keyring-decrypt"]').trigger('click');
		await vi.waitFor(() => expect(keyring.addFromBackup).toHaveBeenCalledTimes(1), { timeout: 15_000 });
		expect(keyring.addFromBackup.mock.calls[0]).toEqual([expect.objectContaining({ identity: BACKUP.identity, keys: BACKUP.keys }), { server: 'partner.example' }]);
		// begun once, as the file was picked, before it was read
		expect(keyring.beginImport).toHaveBeenCalledTimes(1);
		expect(svc.$mitt.emit).toHaveBeenCalledWith('modal::close');
		expect(svc.$swal.fire).toHaveBeenCalledWith(expect.objectContaining({ icon: 'success' }));
	}, 60_000);

	it('says why when the account is refused, and adds nothing', async () => {
		keyring.addFromBackup.mockImplementationOnce(async () => { throw new Error('This account is already added.'); });
		const svc = services();
		const modal = mountModal(svc);
		const input = modal.get('input[type="file"]');
		Object.defineProperty(input.element, 'files', { value: [new File([JSON.stringify(BACKUP)], 'bob.bukitup')] });
		await input.trigger('change');
		await vi.waitFor(() => expect(svc.$swal.fire).toHaveBeenCalled());
		expect(svc.$swal.fire).toHaveBeenCalledWith(expect.objectContaining({ icon: 'error', title: 'The account was not added', text: 'This account is already added.' }));
		expect(svc.$mitt.emit).not.toHaveBeenCalledWith('modal::close');
	});

	it('offers the other accounts of this device, never the master, and adds one through the same path', async () => {
		const svc = services();
		const modal = mountModal(svc);
		const rows = modal.findAll('[data-test="keyring-local-row"]');
		expect(rows.map((r) => r.text())).toEqual([expect.stringContaining('Carol')]);
		await modal.get('[data-test="keyring-local-add"]').trigger('click');
		await flushPromises();
		expect(keyring.addLocal).toHaveBeenCalledWith(CAROL, { label: 'Carol' });
		// added without guardian keys: said so
		expect(svc.$swal.fire).toHaveBeenCalledWith(expect.objectContaining({ icon: 'success', text: expect.stringContaining('no guardian keys') }));
	});
});
