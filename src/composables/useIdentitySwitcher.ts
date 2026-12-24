// The identity switcher behind the active identity marker (task-subaccounts-
// client.md § UI): every identity of the person's set the app can act as, the
// writes each left unsent, and one switch at a time. The open state and the
// switch's status line are shared, so the marker, the reload notice and the
// switcher itself all show the same switch.
import { computed, inject, ref } from 'vue';
import { userPQStore } from '@/store/userPQ.store';
import { usePersonasStore } from '@/store/personas.store';
import { useKeyringStore } from '@/store/keyring.store';
import { useIdentitySetStore } from '@/store/identitySet.store';
import { serverLine } from '@/lib/keyring/keyring';
import type { SetNode } from '@/lib/identitySet/identitySet';
import { shortUserId } from '@/lib/shortUserId';
import { currentSessionToken, sameSessionToken } from '@/lib/data/outbox';
import { SessionFencedError } from '@/lib/data/sessionGuard';

type Swal = { fire: (options: Record<string, unknown>) => Promise<{ isConfirmed?: boolean; isDenied?: boolean; value?: unknown }> };
type Mitt = { emit: (event: string, data?: unknown) => void };
type LeftIdentity = { userHash: string; name: string; master: boolean; pendingWrites: number | null };

export interface SwitcherEntry {
	userHash: string;
	name: string;
	/** What the identity is, in a word or two: the marker's second line. */
	kind: string;
	/** The row's second line: its kind, or where an added account lives. */
	detail: string;
	master: boolean;
	/** Why its keys cannot be opened; such a row is listed and never switched to. */
	damaged: string | null;
	/** Writes it left on this device; they go out once it is active again. */
	waiting: number;
	activate: (() => Promise<unknown>) | null;
}

/** The switch's status line: `lead`, the identity's name in bold, then `tail`. */
export interface SwitchStatus {
	lead: string;
	name: string;
	tail: string;
	busy: boolean;
	/** What the line marks: a finished switch (`success`) or one that left writes behind (`pending`). */
	tone?: 'success' | 'pending';
	/** The identity a finished switch opened, for its picture. */
	userHash?: string;
}

const open = ref(false);
const busy = ref(false);
const status = ref<SwitchStatus | null>(null);
let statusTimer: ReturnType<typeof setTimeout> | null = null;

const showStatus = (next: SwitchStatus | null) => {
	if (statusTimer) clearTimeout(statusTimer);
	statusTimer = null;
	status.value = next;
	if (next && !next.busy) statusTimer = setTimeout(() => { status.value = null; }, 6000);
};

/**
 * Whether the session an action started in is still the one open. The outbox
 * session token's generation changes whenever a session ends, so a logout, a
 * switch or a sign-in again — to the same account too — makes it stale. With
 * no session open at the start there is none for the action to belong to.
 */
const sessionFence = () => {
	const started = currentSessionToken();
	return () => !!started && sameSessionToken(started, currentSessionToken());
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** The switch's status line alone, for a list that shows it is reloading while a switch runs. */
export function useSwitchStatus() {
	return { switching: computed(() => !!status.value?.busy) };
}

/** Who the app acts as, for a chat's header and composer: null while no identity is open. */
export interface ActingAs {
	userHash: string;
	name: string;
	master: boolean;
}

/**
 * The active identity as a chat shows it, and the way to the switcher. Reads
 * the session store only, so a chat page needs none of the identity lists.
 */
export function useActingAs() {
	const $userPQ = userPQStore();
	const actingAs = computed<ActingAs | null>(() => {
		const current = $userPQ.currentUser as { user_hash?: string; name?: string } | null | undefined;
		if (!current?.user_hash) return null;
		return { userHash: current.user_hash, name: current.name || shortUserId(current.user_hash), master: !!$userPQ.activeIsMaster };
	});
	return { actingAs, openSwitcher: () => { open.value = true; } };
}

export function useIdentitySwitcher() {
	const $userPQ = userPQStore();
	const personas = usePersonasStore();
	const keyring = useKeyringStore();
	const identitySet = useIdentitySetStore();
	const $swal = inject<Swal | null>('$swal', null);
	const $mitt = inject<Mitt | null>('$mitt', null);

	const left = computed(() => ($userPQ.leftIdentities ?? []) as LeftIdentity[]);
	const waitingOf = (userHash: string) => left.value.find((e) => e.userHash === userHash)?.pendingWrites ?? 0;

	const masterName = computed(() => {
		const master = $userPQ.masterUserHash as string | null;
		if (!master) return 'your account';
		const current = $userPQ.currentUser as { user_hash: string; name?: string } | null;
		if (current?.user_hash === master) return current.name || shortUserId(master);
		const local = $userPQ.getMyUserByHash(master) as { name?: string } | undefined;
		return local?.name || shortUserId(master);
	});

	const setNodeName = (userHash: string) => {
		const node = identitySet.byHash(userHash);
		if (!node) return shortUserId(userHash);
		return (node.kind === 'account' ? node.label || node.name : node.name) || shortUserId(userHash);
	};

	// The master, its personas, its added accounts, what those lead to, and any
	// identity left this session that is in none of them: each once.
	const entries = computed<SwitcherEntry[]>(() => {
		const list: SwitcherEntry[] = [];
		const seen = new Set<string>();
		const push = (entry: SwitcherEntry) => {
			if (seen.has(entry.userHash)) return;
			seen.add(entry.userHash);
			list.push(entry);
		};
		const master = $userPQ.masterUserHash as string | null;
		if (master) {
			push({
				userHash: master, name: masterName.value, kind: 'Main account', detail: 'Main account', master: true, damaged: null,
				waiting: waitingOf(master), activate: () => $userPQ.returnToMaster(),
			});
		}
		for (const persona of personas.visible) {
			push({
				userHash: persona.userHash, name: persona.name || shortUserId(persona.userHash), kind: 'Persona', detail: 'Persona', master: false,
				damaged: null, waiting: waitingOf(persona.userHash), activate: () => personas.activate(persona),
			});
		}
		for (const account of keyring.accounts) {
			push({
				userHash: account.userHash, name: account.label || account.name || shortUserId(account.userHash), kind: 'Added account',
				detail: serverLine(account.server) ?? 'Added account', master: false, damaged: account.damaged ?? null,
				waiting: waitingOf(account.userHash), activate: account.damaged ? null : () => keyring.activate(account),
			});
		}
		for (const node of identitySet.reachedFurther) {
			const owner = setNodeName(node.owner);
			const account = node.kind === 'account' ? node : null;
			push({
				userHash: node.userHash, name: setNodeName(node.userHash), kind: account ? 'Added account' : 'Persona',
				detail: account ? serverLine(account.server) ?? `Account of ${owner}` : `Persona of ${owner}`, master: false,
				damaged: account?.damaged ?? null, waiting: waitingOf(node.userHash),
				activate: account?.damaged ? null : () => identitySet.activate(node),
			});
		}
		for (const entry of left.value) {
			if (!entry.pendingWrites) continue;
			push({
				userHash: entry.userHash, name: entry.name || shortUserId(entry.userHash), kind: 'Identity', detail: 'Left this session',
				master: false, damaged: null, waiting: entry.pendingWrites, activate: null,
			});
		}
		return list;
	});

	const active = computed<SwitcherEntry | null>(() => {
		const current = $userPQ.currentUser as { user_hash: string; name?: string } | null;
		if (!current) return null;
		const known = entries.value.find((e) => e.userHash === current.user_hash);
		if (known) return { ...known, name: current.name || known.name };
		// Opened from a backup file: an identity of no list here.
		return {
			userHash: current.user_hash, name: current.name || shortUserId(current.user_hash), kind: 'Identity', detail: 'Opened from a backup file',
			master: false, damaged: null, waiting: 0, activate: null,
		};
	});

	const others = computed(() => entries.value.filter((e) => e.userHash !== active.value?.userHash));

	const loading = computed(() => [personas.state, keyring.state, identitySet.state].includes('loading'));
	/** A list read short: some identities may be missing from the switcher. */
	const incomplete = computed(() =>
		['incomplete', 'unavailable', 'error'].includes(personas.state)
		|| ['unavailable', 'error'].includes(keyring.state)
		|| ['incomplete', 'error'].includes(identitySet.state));
	const online = computed(() => $userPQ.isOnline !== false);
	const activeIsMaster = computed(() => !!$userPQ.activeIsMaster);
	const masterOnly = computed(() =>
		activeIsMaster.value && !loading.value && !incomplete.value && !personas.pending && others.value.length === 0);

	const failed = (title: string, e: unknown) => $swal?.fire({ icon: 'error', title, text: (e as Error)?.message ?? String(e) });

	/** The active identity's unsent writes, confirmed before it is left; null when the person stays. */
	/** The unsent writes the person agreed to leave; null when they stay, or when the session ended meanwhile. */
	const confirmLeaving = async (stillCurrent: () => boolean): Promise<number | null> => {
		let unsent = 0;
		try {
			unsent = await $userPQ.unsentWriteCount();
		} catch {
			unsent = 0;
		}
		if (!stillCurrent()) return null;
		if (!unsent || !$swal) return unsent;
		const { isConfirmed } = await $swal.fire({
			icon: 'warning',
			title: 'Some changes are not sent yet',
			text: `${plural(unsent, 'change')} of ${active.value?.name ?? 'this identity'} wait on this device. They are sent when you switch back to it.`,
			showConfirmButton: true,
			showCancelButton: true,
			confirmButtonText: 'Switch anyway',
		});
		return isConfirmed && stillCurrent() ? unsent : null;
	};

	// One switch at a time, claimed before the first await: a second selection
	// while the unsent-write check or the warning is pending is ignored. A
	// switch chosen in a session that ended during that wait is dropped
	// quietly: nothing of it reaches the session open now.
	const switchTo = async (entry: SwitcherEntry) => {
		const activate = entry.activate;
		if (busy.value || !activate || entry.userHash === active.value?.userHash) return false;
		busy.value = true;
		const stillCurrent = sessionFence();
		try {
			const leaving = active.value?.name ?? '';
			const unsent = await confirmLeaving(stillCurrent);
			if (unsent === null || !stillCurrent()) return false;
			open.value = false;
			showStatus({ lead: 'Switching to ', name: entry.name, tail: '…', busy: true });
			try {
				// The switch opens a new session; the manager fences it against a logout or sign-in meanwhile.
				await activate();
			} catch (e) {
				showStatus(null);
				if (!(e instanceof SessionFencedError)) failed('Could not switch', e);
				return false;
			}
			const now = active.value?.name || entry.name;
			// The count is of every write left in the outbox (messages, reactions, profile and contact edits): "changes", not "messages".
			showStatus({
				lead: 'You’re now ', name: now, busy: false,
				tail: unsent ? `. ${plural(unsent, 'change')} from ${leaving} will send when you switch back.` : '',
				tone: unsent ? 'pending' : 'success',
				userHash: active.value?.userHash ?? entry.userHash,
			});
			return true;
		} finally {
			busy.value = false;
		}
	};

	const createPersona = async () => {
		if (busy.value || !$swal) return;
		busy.value = true;
		const stillCurrent = sessionFence();
		try {
			const { isConfirmed, value } = await $swal.fire({
				title: 'New persona', input: 'text', inputPlaceholder: 'Its name',
				showConfirmButton: true, showCancelButton: true, confirmButtonText: 'Create',
				text: 'A separate name with its own contacts and chats. Contacts won’t know it’s you.',
			});
			const name = typeof value === 'string' ? value.trim() : '';
			// Named in a session that has ended since: the persona would be another account's.
			if (!isConfirmed || !name || !stillCurrent()) return;
			const created = await personas.create(name);
			if (!stillCurrent()) return;
			if (created.resumed) $swal.fire({ icon: 'info', title: 'An earlier persona was finished', text: `${created.name} was being created when it stopped; it is ready now. Create the next one again.` });
			else if (created.card === 'awaiting') $swal.fire({ icon: 'info', title: 'Persona waiting for the server', text: `${created.name}'s card goes out once the server has an owner. It is listed, and can be opened, after that.` });
		} catch (e) {
			if (stillCurrent() && !(e instanceof SessionFencedError)) failed('Could not create the persona', e);
		} finally {
			busy.value = false;
		}
	};

	/**
	 * The active identity can be made the master on this device: one of the
	 * master's personas, a persona reached further whose keys and lineage the
	 * set's last read verified (`promotable`, EncryptionManagerPQ.listSet), or
	 * an account of the set added to a keyring — here or reached further —
	 * whose entry is not damaged. The manager checks again, against the set as
	 * the server holds it, before anything changes.
	 */
	const canMakeMaster = computed(() => {
		const userHash = active.value?.userHash;
		if (!userHash || activeIsMaster.value || !online.value) return false;
		if (personas.personas.some((p) => p.userHash === userHash)) return true;
		const node = identitySet.byHash(userHash) as (SetNode & { promotable?: boolean }) | null;
		if (node?.kind === 'persona' && node.depth > 1) return !!node.promotable;
		const entry = entries.value.find((e) => e.userHash === userHash);
		return entry?.kind === 'Added account' && !entry.damaged;
	});

	// The active identity, by its user_hash, becomes the master here
	// ($userPQ.makeMaster): asked first, its unsent writes confirmed like a
	// switch's, one change at a time.
	const makeActiveMaster = async () => {
		const target = active.value;
		if (busy.value || !$swal || !target || !canMakeMaster.value) return false;
		busy.value = true;
		const stillCurrent = sessionFence();
		try {
			const { isConfirmed } = await $swal.fire({
				icon: 'question',
				title: `Make ${target.name} the master on this device?`,
				text: `Your passkey will open ${target.name} on this device from now on. ${masterName.value} stays one switch away, and your other devices keep their own master.`,
					showConfirmButton: true,
				showCancelButton: true,
				confirmButtonText: 'Make master',
			});
			if (!isConfirmed || !stillCurrent()) return false;
			const unsent = await confirmLeaving(stillCurrent);
			if (unsent === null || !stillCurrent()) return false;
			open.value = false;
			showStatus({ lead: 'Making ', name: target.name, tail: ' the master on this device…', busy: true });
			let outcome: { status: string };
			try {
				outcome = await $userPQ.makeMaster(target.userHash);
			} catch (e) {
				showStatus(null);
				if (!(e instanceof SessionFencedError)) failed('Could not make it the master', e);
				return false;
			}
			if (outcome.status === 'signed-in') {
				showStatus({ lead: '', name: target.name, tail: ' is now the master on this device.', busy: false });
			} else {
				showStatus(null);
				$swal.fire({ icon: 'info', title: `${target.name} is the master now`, text: 'Sign in again with your passkey to open it.' });
			}
			return true;
		} finally {
			busy.value = false;
		}
	};

	const addAccount = () => {
		open.value = false;
		$mitt?.emit('modal::open', { id: 'keyring_add' });
	};

	// What the master manages from the switcher, while it is the active identity:
	// its own personas (rename, hide, show), and the accounts added directly to
	// its keyring whose entries open (export, detach). Each by its user_hash.
	const managedPersona = (userHash: string) => (activeIsMaster.value ? personas.personas.find((p) => p.userHash === userHash) ?? null : null);
	const managedAccount = (userHash: string) =>
		(activeIsMaster.value ? keyring.accounts.find((a) => a.userHash === userHash && !a.damaged) ?? null : null);
	/** The master's hidden personas, listed apart while it is active so they can be shown again. */
	const hiddenPersonas = computed(() => (activeIsMaster.value ? personas.personas.filter((p) => p.hidden) : []));

	// One management action at a time, like a switch; dropped quietly when the session ended meanwhile.
	const manage = async (title: string, run: (stillCurrent: () => boolean) => Promise<void>) => {
		if (busy.value) return;
		busy.value = true;
		const stillCurrent = sessionFence();
		try {
			await run(stillCurrent);
		} catch (e) {
			if (stillCurrent() && !(e instanceof SessionFencedError)) failed(title, e);
		} finally {
			busy.value = false;
		}
	};

	const renamePersona = (userHash: string) => manage('Could not rename the persona', async (stillCurrent) => {
		const persona = managedPersona(userHash);
		if (!persona || !$swal) return;
		const { isConfirmed, value } = await $swal.fire({
			title: 'Rename persona', input: 'text', inputValue: persona.name,
			showConfirmButton: true, showCancelButton: true, confirmButtonText: 'Rename',
		});
		const name = typeof value === 'string' ? value.trim() : '';
		if (!isConfirmed || !name || name === persona.name || !stillCurrent()) return;
		await personas.rename(userHash, name);
	});

	const setPersonaHidden = (userHash: string, hide: boolean) => manage(hide ? 'Could not hide the persona' : 'Could not show the persona', async () => {
		if (!managedPersona(userHash)) return;
		await personas.setHidden(userHash, hide);
	});

	/** The existing backup-file export of an added account (Modal_Account_Backup_Local `exportOf`). */
	const exportAccount = (userHash: string) => {
		const account = managedAccount(userHash);
		if (!account) return;
		open.value = false;
		$mitt?.emit('modal::open', { id: 'account_backup_local', exportOf: account.userHash, name: account.label || account.name });
	};

	// Asked first, with a backup file offered; only an explicit "Detach" detaches,
	// through the keyring's detach and its tombstone (identitySet.detach).
	const detachAccount = (userHash: string) => manage('Could not detach the account', async (stillCurrent) => {
		const account = managedAccount(userHash);
		if (!account || !$swal) return;
		const name = account.label || account.name || shortUserId(account.userHash);
		const answer = await $swal.fire({
			icon: 'warning',
			title: `Detach ${name}?`,
			text: `${name} will no longer open from ${masterName.value}, here or on your other devices. Save a backup file of it first to be able to add it again.`,
			showConfirmButton: true,
			showCancelButton: true,
			showDenyButton: true,
			denyButtonText: 'Save a backup first',
			confirmButtonText: 'Detach',
			cancelButtonText: 'Cancel',
		});
		if (!stillCurrent()) return;
		if (answer.isDenied) {
			exportAccount(userHash);
			return;
		}
		if (!answer.isConfirmed) return;
		await identitySet.detach(account.userHash);
		if (!stillCurrent()) return;
		await keyring.load();
		showStatus({ lead: '', name, tail: ' is detached.', busy: false });
	});

	return {
		open,
		busy,
		status,
		dismissStatus: () => showStatus(null),
		active,
		others,
		/** The identity of the set with this user hash, as the switcher lists it; null when none is. */
		entryOf: (userHash: string | null | undefined) => (userHash ? entries.value.find((e) => e.userHash === userHash) ?? null : null),
		pending: computed(() => personas.pending),
		masterName,
		activeIsMaster,
		loading,
		incomplete,
		online,
		masterOnly,
		canRetry: computed(() => activeIsMaster.value && ['incomplete', 'error'].includes(identitySet.state)),
		retry: () => identitySet.retry(),
		switchTo,
		createPersona,
		addAccount,
		canMakeMaster,
		makeActiveMaster,
		hiddenPersonas,
		/** Whether the master manages the identity with this user hash from here: 'persona', 'account', or null. */
		manageable: (userHash: string) => (managedPersona(userHash) ? 'persona' : managedAccount(userHash) ? 'account' : null),
		renamePersona,
		setPersonaHidden,
		exportAccount,
		detachAccount,
	};
}
