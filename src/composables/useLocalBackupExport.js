import { ref, computed, watch } from 'vue';
import { userPQStore } from '@/store/userPQ.store';
import { encryptBackupFile } from '@/lib/backupCrypto';
import downloadFile from '@/utils/downloadFile';
import { markFileBackupMade } from '@/lib/recovery/backupReminder';
import { rememberBackupFileSaved } from '@/lib/backupFileRecord';
import { KeyringRefusedError } from '@/lib/keyring/keyring';

// The password policy and the file naming live here rather than in the screen
// that offers the export, so a second export screen cannot drift from them:
// copies in two screens once did, and one lost the empty-password guard.
const POLICY = [
	[(pw) => pw.length >= 10, 'Must be at least 10 characters long.'],
	[(pw) => /[A-Z]/.test(pw), 'Must contain an uppercase letter (A-Z).'],
	[(pw) => /[a-z]/.test(pw), 'Must contain a lowercase letter (a-z).'],
	[(pw) => /\d/.test(pw), 'Must contain a digit (0-9).'],
	[(pw) => /[!@#$%^&*(),.?":{}|<>]/.test(pw), 'Must contain a special character (e.g. !@#$%^&*).'],
];

const backupFileName = (rawName, encrypted) => {
	const now = new Date();
	const date = [
		now.getFullYear(),
		String(now.getMonth() + 1).padStart(2, '0'),
		String(now.getDate()).padStart(2, '0'),
	].join('_');
	// Letters, digits, underscore and hyphen only: the rest of a display name
	// has no business in a filename the OS has to accept.
	const safeName = rawName.replace(/[^a-zA-Z0-9_-]/g, '');
	return `backup_${date}_${safeName}${encrypted ? '_encrypted' : '_raw'}.bukitup`;
};

/**
 * The Local File backup: form state, password policy, and the write itself.
 *
 * `exportToFile()` resolves when the file has been handed to the browser and
 * the form has been reset. It throws if the vault cannot be read or the write
 * fails, so each screen keeps its own wording for the failure.
 *
 * `source`: another account than the active one — an added account of the
 * master's keyring, exported before it is detached: `{ name, load }`, where
 * `load` resolves to its backup contents. Without one, the active account.
 *
 * `saveWithoutKeyring(error)`: asked when the master's added accounts cannot
 * be checked with the server for the file; resolves true to save the file
 * without them, false to save nothing. Without it, the error is thrown.
 */
export function useLocalBackupExport({ source = null, saveWithoutKeyring = null } = {}) {
	const $userPQ = userPQStore();

	const protect = ref(true);
	// The master's added accounts and personas go in a password-protected file
	// of the master unless this is turned off (EncryptionManagerPQ.keyringSnapshot).
	const includeKeyring = ref(true);
	const showPassword = ref(true);
	const password = ref('');
	const dirty = ref(false);
	const processing = ref(false);

	watch(protect, (on) => {
		if (!on) {
			password.value = '';
			showPassword.value = true;
			dirty.value = false;
		}
	});

	watch(password, (val) => {
		if (!val) return;
		password.value = val.replaceAll(' ', '');
		if (val.length > 3) dirty.value = true;
	});

	const passwordErrors = computed(() => {
		if (!protect.value) return [];
		if (!password.value) return ['Password is required'];
		return POLICY.filter(([ok]) => !ok(password.value)).map(([, message]) => message);
	});

	/**
	 * False when the form is not ready, a write is already in flight, or the
	 * export was cancelled: the active identity, the protection or the password
	 * changed while it ran. Nothing is downloaded then.
	 */
	const exportToFile = async () => {
		dirty.value = true;
		if (passwordErrors.value.length || processing.value) return false;

		// The export is bound to what it started with. Checked after every wait
		// and before the download: a snapshot read for a protected file must never
		// reach a file whose protection was turned off meanwhile, nor another
		// identity's name or record.
		const started = { userHash: $userPQ.currentUserHash, protect: protect.value, password: password.value };
		const unchanged = () => $userPQ.currentUserHash === started.userHash && protect.value === started.protect && password.value === started.password;

		// The derivation takes hundreds of milliseconds on a phone; without this
		// a second click would export, derive and download the whole thing twice.
		processing.value = true;
		try {
			let vault = source ? await source.load() : await $userPQ.exportBackup();
			if (!unchanged()) return false;
			// Only into an encrypted file of the master: the snapshot holds other accounts' secret keys.
			if (!source && started.password && includeKeyring.value && $userPQ.activeIsMaster) {
				let keyring = null;
				try {
					keyring = await $userPQ.keyringSnapshot();
				} catch (e) {
					if (!(e instanceof KeyringRefusedError && e.code === 'unavailable' && saveWithoutKeyring)) throw e;
					if (!(await saveWithoutKeyring(e))) return false;
				}
				if (!unchanged()) return false;
				if (keyring) vault = { ...vault, keyring };
			}

			const json = JSON.stringify(vault, null, 2);
			// PBKDF2-SHA-256 600k → AES-256-GCM (src/lib/backupCrypto.ts). The
			// previous scheme derived its key by slicing the password bytes, so a
			// ten-character password left a two-byte key.
			const body = started.password ? await encryptBackupFile(json, started.password) : json;
			if (!unchanged()) return false;
			const name = source ? source.name : $userPQ.currentUser?.name;
			downloadFile(body, backupFileName(name || 'account', !!started.password), 'text/plain');
			void markFileBackupMade(vault.identity.user_hash);
			const saved = source ? vault.identity.user_hash : started.userHash;
			if (saved) rememberBackupFileSaved(saved);

			showPassword.value = true;
			password.value = '';
			dirty.value = false;
			return true;
		} finally {
			processing.value = false;
		}
	};

	return { protect, includeKeyring, showPassword, password, dirty, processing, passwordErrors, exportToFile };
}
