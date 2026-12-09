// Reading a backup file the person picks: a plain export, or an encrypted
// envelope that asks for its password first. Every screen that takes an
// account from a file — restoring it, adding it to the keyring — reads it the
// same way, and hands the parsed contents on (`use`).
import { computed, inject, ref } from 'vue';
import { decryptBackupFile, isEncryptedBackupFile } from '@/lib/backupCrypto';
import { parseBackupContents, type BackupContents } from '@/lib/backupContents';
import errorMessage from '@/utils/errorMessage';

type Swal = { fire: (options: Record<string, unknown>) => unknown };

/**
 * `use` takes the contents; it resolves false when nothing was done with
 * them, and the file input is reset so the same file can be picked again.
 * A throw is shown under `errorTitle`. `begin`, when given, runs as a file is
 * picked, before anything of it is read; what it returns reaches `use` with
 * that file's contents — a session the result belongs to, say — and a throw
 * stops the file there. Each pick is a selection of its own, its file and
 * what `begin` returned kept together: once another file is picked, whatever
 * the earlier one still had running — reading, decrypting — comes to nothing.
 */
export function useBackupFile<Started = undefined>(
	use: (contents: BackupContents, started: Started) => Promise<boolean | void>,
	{ errorTitle = 'Restore error', begin }: { errorTitle?: string; begin?: () => Started } = {},
) {
	const $swal = inject<Swal>('$swal')!;

	type Selection = { started: Started; text: string | null };
	// The file picked last; an earlier selection is superseded.
	let current: Selection | null = null;

	const fileString = ref<string | null>(null);
	const requestDecrypt = ref<boolean | null>(null);
	const password = ref<string>('');
	const showPassword = ref(false);
	// Decryptions running, a superseded one's included, until it settles.
	const running = ref(0);
	const processing = computed(() => running.value > 0);
	const fileInput = ref<HTMLInputElement | null>(null);
	const fileInputKey = ref(0);

	const apply = async (selection: Selection, data: unknown) => {
		if (selection !== current) return;
		try {
			if ((await use(parseBackupContents(data), selection.started)) === false) {
				fileInput.value = null;
				fileInputKey.value++;
			}
		} catch (error) {
			console.error('backup file error:', error);
			$swal.fire({ icon: 'error', title: errorTitle, text: errorMessage(error), timer: 15000 });
			fileInputKey.value++;
		}
	};

	const handleFile = async (event: Event) => {
		// Whatever the file before had running belongs to nothing from here.
		current = null;
		fileString.value = null;
		requestDecrypt.value = null;

		const file = Array.from((event.target as HTMLInputElement).files ?? [])[0];
		if (!file) return;
		const selection: Selection = { started: undefined as Started, text: null };
		if (begin) {
			try {
				selection.started = begin();
			} catch (error) {
				$swal.fire({ icon: 'error', title: errorTitle, text: errorMessage(error), timer: 15000 });
				fileInputKey.value++;
				return;
			}
		}
		current = selection;

		const reader = new FileReader();

		reader.onload = async (e) => {
			if (selection !== current) return;
			selection.text = (e.target?.result as string) ?? null;
			fileString.value = selection.text;
			if (!fileString.value) return;

			// An encrypted backup is JSON as well — the envelope carries its KDF
			// parameters in the clear — so "does it parse" cannot tell the two
			// apart. Ask the format itself.
			if (isEncryptedBackupFile(fileString.value)) {
				requestDecrypt.value = true;
				return;
			}

			let data: unknown;
			try {
				data = JSON.parse(fileString.value);
				// JSON.parse accepts "null", "0" and "\"text\"" — all of them parse and
				// none of them is a vault.
				if (!data || typeof data !== 'object') throw new Error('not a vault export');
			} catch {
				// Neither a plain export nor a backup envelope. Not a password
				// problem either: asking for one here would offer a prompt that
				// cannot succeed.
				$swal.fire({
					icon: 'error',
					title: 'Not a backup file',
					text: 'Choose a .bukitup backup exported from this app.',
					timer: 8000,
				});
				// Remount the input, or picking the same file again fires no change
				// event at all and the screen simply stops responding.
				fileInputKey.value++;
				return;
			}

			await apply(selection, data);
		};

		reader.onerror = () => {
			if (selection !== current) return;
			$swal.fire({
				icon: 'error',
				title: 'File read error',
				text: 'Could not read the selected file.',
				timer: 5000,
			});
		};

		reader.readAsText(file);
	};

	const decrypt = async () => {
		const selection = current;
		if (!selection?.text) return;
		running.value++;
		try {
			// No hand-rolled yield before the derivation: PBKDF2 runs in WebCrypto,
			// off the main thread, so the spinner paints on its own.
			const jsonString = await decryptBackupFile(selection.text, password.value);
			await apply(selection, JSON.parse(jsonString));
		} catch (error) {
			if (selection !== current) return;
			console.error(error);
			$swal.fire({
				icon: 'error',
				title: 'Unable to decrypt',
				text: 'Check if password is correct and the backup file is valid.',
				footer: errorMessage(error),
				timer: 15000,
			});
		} finally {
			running.value--;
		}
	};

	return { fileString, requestDecrypt, password, showPassword, processing, fileInput, fileInputKey, handleFile, decrypt };
}
