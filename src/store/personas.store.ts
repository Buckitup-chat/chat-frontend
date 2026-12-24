// The master's personas as the switcher shows them (task-subaccounts-client.md
// § Personas, § UI): names, indexes and hashes, never a key. Read while the
// master is active and kept while another identity is, so the switcher can
// still list them; dropped when the master changes or the session ends.
import { defineStore } from 'pinia';
import { computed, ref, watch } from 'vue';
import { EncryptionManagerPQ } from '@/libs/EncryptionManagerPQ';
import { userPQStore } from '@/store/userPQ.store';
import { onOutboxChange } from '@/lib/data/outbox';

export interface PersonaView {
	index: number;
	/** The derivation: 1 for a v1 persona, 2 for one with a seed of its own. */
	version?: 1 | 2;
	userHash: string;
	name: string;
	created_at: number;
	hidden?: boolean;
}

/** How the list was read: from the slot, recovered from cards, cut short, or not at all. */
export type PersonasState = 'idle' | 'loading' | 'listed' | 'recovered' | 'incomplete' | 'unavailable' | 'error';

/** A creation whose card the server does not hold yet: not listed, and not openable, until it does. */
export type PendingPersona = PersonaView & { card: 'awaiting' | 'unconfirmed' };

type Loaded = { state: 'listed' | 'recovered' | 'incomplete' | 'unavailable'; personas: PersonaView[]; pending: PendingPersona | null };
type Manager = {
	loadPersonas(): Promise<Loaded>;
	createPersona(name: string): Promise<PersonaView & { card: 'published' | 'awaiting'; resumed: boolean }>;
	renamePersona(userHash: string, name: string): Promise<PersonaView & { card: 'published' | 'awaiting' }>;
	setPersonaHidden(userHash: string, hidden: boolean): Promise<PersonaView>;
};

export const usePersonasStore = defineStore('personas', () => {
	const $userPQ = userPQStore();
	const em = () => EncryptionManagerPQ.getInstance() as unknown as Manager;

	const personas = ref<PersonaView[]>([]);
	const pending = ref<PendingPersona | null>(null);
	const state = ref<PersonasState>('idle');
	const error = ref<string | null>(null);
	let loadedFor: string | null = null;
	let generation = 0;

	const visible = computed(() => personas.value.filter((p) => !p.hidden).sort((a, b) => a.index - b.index));
	const hidden = computed(() => personas.value.filter((p) => p.hidden).sort((a, b) => a.index - b.index));

	const reset = () => {
		generation++;
		personas.value = [];
		pending.value = null;
		state.value = 'idle';
		error.value = null;
		loadedFor = null;
	};

	// A result for another master, or from before a reset, is not shown. The
	// manager answers one read at a time, in order, so of the same master's
	// reads the one that finishes last is the newest, and each is shown.
	const current = (master: string | null, at: number) => at === generation && $userPQ.masterUserHash === master;

	// `quiet`: a refresh of a list already shown, which keeps it on screen while it runs.
	const load = async ({ quiet = false }: { quiet?: boolean } = {}) => {
		const master = $userPQ.masterUserHash;
		if (!master || !$userPQ.activeIsMaster) return;
		const at = generation;
		if (!quiet) state.value = 'loading';
		error.value = null;
		try {
			const loaded = await em().loadPersonas();
			if (!current(master, at)) return;
			personas.value = loaded.personas;
			pending.value = loaded.pending;
			state.value = loaded.state;
			loadedFor = master;
		} catch (e) {
			if (!current(master, at)) return;
			state.value = 'error';
			error.value = (e as Error)?.message ?? String(e);
		}
	};

	// By user hash: a v1 and a v2 persona may share an index, and each stays listed.
	const put = (persona: PersonaView) => {
		personas.value = [...personas.value.filter((p) => p.userHash !== persona.userHash), persona];
	};

	const create = async (name: string) => {
		const master = $userPQ.masterUserHash;
		const created = await em().createPersona(name);
		if ($userPQ.masterUserHash === master) {
			const view: PersonaView = { index: created.index, version: created.version, userHash: created.userHash, name: created.name, created_at: created.created_at };
			if (created.card === 'awaiting') {
				pending.value = { ...view, card: 'awaiting' };
			} else {
				pending.value = null;
				put(view);
			}
		}
		return created;
	};

	/** Renames the persona with user hash `userHash`. */
	const rename = async (userHash: string, name: string) => {
		const master = $userPQ.masterUserHash;
		const renamed = await em().renamePersona(userHash, name);
		const known = personas.value.find((p) => p.userHash === userHash);
		if ($userPQ.masterUserHash === master && known) put({ ...known, name: renamed.name });
		return renamed;
	};

	/** Hides the persona with user hash `userHash`, or shows it again. */
	const setHidden = async (userHash: string, hide: boolean) => {
		const master = $userPQ.masterUserHash;
		await em().setPersonaHidden(userHash, hide);
		const known = personas.value.find((p) => p.userHash === userHash);
		if ($userPQ.masterUserHash === master && known) {
			const next: PersonaView = { ...known };
			if (hide) next.hidden = true;
			else delete next.hidden;
			put(next);
		}
	};

	const activate = (persona: PersonaView) => $userPQ.activatePersona(persona.index, persona.name, persona.version ?? 1);

	// While a creation waits and the master is active, the master's outbox
	// says when something of it settled — the persona's card going out among
	// them: the list is read again then, quietly, one read at a time. Reading
	// it takes the creation up (EncryptionManagerPQ.loadPersonas), so a card
	// the server now holds makes the persona listed and selectable.
	let stopWatchingOutbox: (() => void) | null = null;
	let refreshing = false;
	let refreshAgain = false;
	const refresh = async () => {
		if (refreshing) {
			refreshAgain = true;
			return;
		}
		refreshing = true;
		try {
			do {
				refreshAgain = false;
				if (pending.value && $userPQ.activeIsMaster) await load({ quiet: true });
			} while (refreshAgain);
		} finally {
			refreshing = false;
		}
	};
	watch(() => [pending.value !== null, $userPQ.activeIsMaster, $userPQ.masterUserHash] as const, ([waiting, isMaster, master]) => {
		stopWatchingOutbox?.();
		stopWatchingOutbox = null;
		if (!waiting || !isMaster || !master) return;
		stopWatchingOutbox = onOutboxChange((userHash) => {
			if (userHash === master) void refresh();
		});
	}, { immediate: true });

	// Reset before loading for a new master; keep the list while another identity is active.
	watch([() => $userPQ.masterUserHash, () => $userPQ.activeIsMaster], ([master, isMaster], [previousMaster]) => {
		if (master !== previousMaster && master !== loadedFor) reset();
		if (isMaster && master !== loadedFor && state.value !== 'loading') void load();
	}, { immediate: true });

	return { personas, pending, visible, hidden, state, error, load, create, rename, setHidden, activate, reset };
});
