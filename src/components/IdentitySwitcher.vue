<template>
	<div v-if="active" class="identity-switcher" data-test="identity-switcher">
		<div v-if="$userPQ.returnedAfterReload" class="_notice" role="status" data-test="identity-returned-notice">
			<span>The page was reloaded, so you are back in {{ masterName }}.</span>
			<button type="button" class="_link" data-test="identity-returned-dismiss" @click="$userPQ.dismissReturnedAfterReload()">OK</button>
		</div>

		<div class="_active" data-test="identity-active">
			<div class="ui-small ui-secondary">Acting as</div>
			<div class="ui-title-sm _name">{{ active.name }}</div>
			<div class="ui-small ui-secondary" data-test="identity-active-role">
				{{ $userPQ.activeIsMaster ? 'Your account on this device' : `An identity of ${masterName}` }}
			</div>
			<div v-if="activeServerLine" class="ui-small ui-secondary" data-test="identity-active-server">{{ activeServerLine }}</div>
		</div>

		<ul v-if="rows.length" class="_list">
			<li v-for="row in rows" :key="row.userHash" class="_row" :data-test="row.master ? 'identity-row-master' : 'identity-row'">
				<div class="_text">
					<div class="_row-name">{{ row.name || shortUserId(row.userHash) }}</div>
					<div v-if="row.pendingWrites" class="ui-small _waiting" data-test="identity-waiting">
						Waiting to send · {{ row.pendingWrites }}
					</div>
				</div>
				<button v-if="row.master" type="button" class="btn btn-dark btn-sm" :disabled="busy"
					data-test="identity-return-master" @click="returnToMaster">Return</button>
			</li>
		</ul>

		<section v-if="$userPQ.masterUserHash" class="_personas" data-test="personas">
			<div class="ui-small ui-secondary _heading">Personas of {{ masterName }}</div>
			<div v-if="personas.state === 'loading'" class="ui-small ui-secondary" data-test="personas-loading">Reading your personas…</div>
			<div v-else-if="personas.state === 'incomplete'" class="ui-small _waiting" data-test="personas-incomplete">
				Some personas could not be checked: the server did not answer. Open this again when you are online.
			</div>
			<div v-else-if="personas.state === 'unavailable'" class="ui-small _waiting" data-test="personas-unavailable">
				Your personas cannot be read now. Open this again when you are online.
			</div>
			<div v-else-if="personas.state === 'error'" class="ui-small _waiting" data-test="personas-error">{{ personas.error }}</div>
			<div v-else-if="personas.state === 'recovered' && personas.visible.length" class="ui-small ui-secondary" data-test="personas-recovered">
				Your personas were found again from their cards.
			</div>

			<div v-if="personas.pending" class="ui-small _waiting" data-test="persona-pending">
				{{ personas.pending.name }} is being created: its card goes out once the server has an owner, and it can be opened after that.
			</div>

			<ul v-if="personas.visible.length" class="_list">
				<li v-for="persona in personas.visible" :key="persona.index" class="_row" data-test="persona-row">
					<div class="_text">
						<div class="_row-name">{{ persona.name || shortUserId(persona.userHash) }}</div>
						<div v-if="persona.userHash === $userPQ.currentUserHash" class="ui-small ui-secondary" data-test="persona-active">Acting as this persona</div>
						<div v-else-if="waitingOf(persona.userHash)" class="ui-small _waiting" data-test="identity-waiting">
							Waiting to send · {{ waitingOf(persona.userHash) }}
						</div>
					</div>
					<button v-if="persona.userHash !== $userPQ.currentUserHash" type="button" class="btn btn-dark btn-sm" :disabled="busy"
						data-test="persona-switch" @click="switchTo(persona)">Switch</button>
					<template v-if="$userPQ.activeIsMaster">
						<button type="button" class="btn btn-outline-dark btn-sm" :disabled="busy" data-test="persona-rename" @click="rename(persona)">Rename</button>
						<button type="button" class="btn btn-outline-dark btn-sm" :disabled="busy" data-test="persona-hide" @click="setHidden(persona, true)">Hide</button>
					</template>
				</li>
			</ul>

			<template v-if="$userPQ.activeIsMaster">
				<button v-if="personas.hidden.length" type="button" class="_link ui-small" data-test="personas-show-hidden" @click="showHidden = !showHidden">
					{{ showHidden ? 'Hide hidden personas' : `Show hidden (${personas.hidden.length})` }}
				</button>
				<ul v-if="showHidden" class="_list">
					<li v-for="persona in personas.hidden" :key="persona.index" class="_row" data-test="persona-hidden-row">
						<div class="_text"><div class="_row-name ui-secondary">{{ persona.name || shortUserId(persona.userHash) }}</div></div>
						<button type="button" class="btn btn-outline-dark btn-sm" :disabled="busy" data-test="persona-unhide" @click="setHidden(persona, false)">Show</button>
					</li>
				</ul>

				<form class="_new" data-test="persona-new" @submit.prevent="create">
					<input v-model="newName" class="form-control form-control-sm" maxlength="64" placeholder="New persona's name" data-test="persona-new-name" />
					<button type="submit" class="btn btn-dark btn-sm" :disabled="busy || !newName.trim()" data-test="persona-create">New persona</button>
				</form>
			</template>
		</section>

		<section v-if="$userPQ.masterUserHash" class="_personas" data-test="keyring">
			<div class="ui-small ui-secondary _heading">Accounts added to {{ masterName }}</div>
			<div v-if="keyring.state === 'unavailable'" class="ui-small _waiting" data-test="keyring-unavailable">
				Your added accounts cannot be read now. Open this again when you are online.
			</div>
			<div v-else-if="keyring.state === 'error'" class="ui-small _waiting" data-test="keyring-error">{{ keyring.error }}</div>

			<ul v-if="keyring.accounts.length" class="_list">
				<li v-for="account in keyring.accounts" :key="account.userHash" class="_row" data-test="keyring-row">
					<div class="_text">
						<div class="_row-name">{{ account.label || account.name || shortUserId(account.userHash) }}</div>
						<div v-if="serverLine(account.server)" class="ui-small ui-secondary" data-test="keyring-server-line">{{ serverLine(account.server) }}</div>
						<div v-if="account.damaged" class="ui-small _waiting" data-test="keyring-damaged">Damaged: {{ account.damaged }}</div>
						<div v-else-if="account.userHash === $userPQ.currentUserHash" class="ui-small ui-secondary" data-test="keyring-active">Acting as this account</div>
						<div v-else-if="waitingOf(account.userHash)" class="ui-small _waiting" data-test="identity-waiting">
							Waiting to send · {{ waitingOf(account.userHash) }}
						</div>
						<div v-if="!account.damaged && account.noGuardianKeys" class="ui-small ui-secondary" data-test="keyring-no-guardian">No guardian keys</div>
					</div>
					<button v-if="account.damaged && $userPQ.activeIsMaster" type="button" class="btn btn-outline-dark btn-sm" :disabled="busy"
						data-test="keyring-add-again" @click="openAddAccount">Add again</button>
					<button v-else-if="!account.damaged && account.userHash !== $userPQ.currentUserHash" type="button" class="btn btn-dark btn-sm" :disabled="busy"
						data-test="keyring-switch" @click="switchToAccount(account)">Switch</button>
				</li>
			</ul>

			<button v-if="$userPQ.activeIsMaster" type="button" class="btn btn-outline-dark btn-sm align-self-start ms-3" data-test="keyring-add" @click="openAddAccount">
				Add account
			</button>
		</section>
	</div>
</template>

<script setup lang="ts">
import { computed, inject, ref } from 'vue';
import { userPQStore } from '@/store/userPQ.store';
import { usePersonasStore, type PersonaView } from '@/store/personas.store';
import { useKeyringStore } from '@/store/keyring.store';
import { serverLine, type KeyringView } from '@/lib/keyring/keyring';
import { shortUserId } from '@/lib/shortUserId';

type Swal = { fire: (options: Record<string, unknown>) => Promise<{ isConfirmed?: boolean; value?: unknown }> };
type LeftIdentity = { userHash: string; name: string; master: boolean; pendingWrites: number | null };

const $userPQ = userPQStore();
const personas = usePersonasStore();
const keyring = useKeyringStore();
const $mitt = inject<{ emit: (event: string, data?: unknown) => void } | null>('$mitt', null);
const $swal = inject<Swal | null>('$swal', null);
const busy = ref(false);
const newName = ref('');
const showHidden = ref(false);
const active = computed(() => $userPQ.currentUser as { user_hash: string; name?: string } | null);

const masterName = computed(() => {
	const master = $userPQ.masterUserHash;
	if (!master) return 'your account';
	if (active.value?.user_hash === master) return active.value.name || shortUserId(master);
	const local = $userPQ.getMyUserByHash(master) as { name?: string } | undefined;
	return local?.name || shortUserId(master);
});

// The master, whenever another identity is active, and every identity left
// this session that still has writes waiting: they go out once it is active again.
const rows = computed<LeftIdentity[]>(() => {
	const left = $userPQ.leftIdentities as LeftIdentity[];
	const master = $userPQ.masterUserHash;
	const list: LeftIdentity[] = [];
	if (master && !$userPQ.activeIsMaster) {
		list.push(left.find((entry) => entry.userHash === master) ?? { userHash: master, name: masterName.value, master: true, pendingWrites: null });
	}
	// A persona's waiting writes show on its own row below.
	const personaHashes = new Set([...personas.personas.map((p) => p.userHash), ...keyring.accounts.map((a) => a.userHash)]);
	for (const entry of left) {
		if (entry.userHash !== master && entry.userHash !== $userPQ.currentUserHash && entry.pendingWrites && !personaHashes.has(entry.userHash)) list.push(entry);
	}
	return list;
});

const waitingOf = (userHash: string): number => ($userPQ.leftIdentities as LeftIdentity[]).find((e) => e.userHash === userHash)?.pendingWrites ?? 0;

const failed = (title: string, e: unknown) => $swal?.fire({ icon: 'error', title, text: (e as Error)?.message ?? String(e) });

// One action at a time; a refusal is shown, never swallowed.
const act = async (title: string, run: () => Promise<unknown>) => {
	if (busy.value) return;
	busy.value = true;
	try {
		await run();
	} catch (e) {
		failed(title, e);
	} finally {
		busy.value = false;
	}
};

const switchTo = async (persona: PersonaView) => {
	if (busy.value || !(await confirmLeaving())) return;
	await act('Could not switch', () => personas.activate(persona));
};

const create = () => act('Could not create the persona', async () => {
	const created = await personas.create(newName.value);
	newName.value = '';
	if (created.resumed) $swal?.fire({ icon: 'info', title: 'An earlier persona was finished', text: `${created.name} was being created when it stopped; it is ready now. Create the next one again.` });
	else if (created.card === 'awaiting') $swal?.fire({ icon: 'info', title: 'Persona waiting for the server', text: `${created.name}'s card goes out once the server has an owner. It is listed, and can be opened, after that.` });
});

const rename = async (persona: PersonaView) => {
	if (busy.value || !$swal) return;
	const { isConfirmed, value } = await $swal.fire({
		title: 'Rename persona', input: 'text', inputValue: persona.name, showCancelButton: true, confirmButtonText: 'Rename',
		text: 'Contacts see the new name on this persona\'s card.',
	});
	const name = typeof value === 'string' ? value.trim() : '';
	if (!isConfirmed || !name || name === persona.name) return;
	await act('Could not rename the persona', () => personas.rename(persona.index, name));
};

const setHidden = (persona: PersonaView, hide: boolean) =>
	act(hide ? 'Could not hide the persona' : 'Could not show the persona', () => personas.setHidden(persona.index, hide));

const switchToAccount = async (account: KeyringView) => {
	if (busy.value || !(await confirmLeaving())) return;
	await act('Could not switch', () => keyring.activate(account));
};

const openAddAccount = () => $mitt?.emit('modal::open', { id: 'keyring_add' });

// Where the active identity lives, when it is an added account of another server.
const activeServerLine = computed(() => serverLine(keyring.byHash($userPQ.currentUserHash)?.server));

const confirmLeaving = async (): Promise<boolean> => {
	let unsent = 0;
	try {
		unsent = await $userPQ.unsentWriteCount();
	} catch {
		unsent = 0;
	}
	if (!unsent || !$swal) return true;
	const { isConfirmed } = await $swal.fire({
		icon: 'warning',
		title: 'Some changes are not sent yet',
		text: `${unsent} change${unsent === 1 ? '' : 's'} of ${active.value?.name ?? 'this identity'} wait on this device. They are sent when you switch back to it.`,
		showCancelButton: true,
		confirmButtonText: 'Switch anyway',
	});
	return !!isConfirmed;
};

const returnToMaster = async () => {
	if (busy.value || !(await confirmLeaving())) return;
	busy.value = true;
	try {
		await $userPQ.returnToMaster();
	} catch (e) {
		$swal?.fire({ icon: 'error', title: 'Could not switch', text: (e as Error)?.message ?? String(e) });
	} finally {
		busy.value = false;
	}
};
</script>

<style lang="scss" scoped>
.identity-switcher {
	display: flex;
	flex-direction: column;
	gap: var(--space-2);
	margin-bottom: var(--space-3);
}

._notice {
	display: flex;
	align-items: center;
	gap: var(--space-2);
	padding: var(--space-2) var(--space-3);
	border-radius: var(--radius-card);
	background: #e8f1fb;
	color: #1f4a7a;
	font-size: 13px;
}

._link {
	border: none;
	background: none;
	color: inherit;
	font-weight: 600;
	cursor: pointer;
}

._active {
	padding: var(--space-2) var(--space-3);
}

._name {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

._list {
	list-style: none;
	margin: 0;
	padding: 0;
}

._row {
	display: flex;
	align-items: center;
	gap: var(--space-2);
	padding: var(--space-2) var(--space-3);
}

._text {
	flex: 1;
	min-width: 0;
}

._row-name {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}

._personas {
	display: flex;
	flex-direction: column;
	gap: var(--space-2);
}

._heading {
	padding: 0 var(--space-3);
}

._new {
	display: flex;
	gap: var(--space-2);
	padding: 0 var(--space-3);
}

._waiting {
	color: var(--color-warning, #a15c00);
}
</style>
