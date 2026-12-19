<template>
	<template v-if="open && active">
		<div class="_scrim" :class="{ _sheet: sheet }" aria-hidden="true" data-test="identity-switcher-scrim" @click="close"></div>
		<section class="identity-switcher-dialog" :class="sheet ? '_sheet' : '_popover'" role="dialog" aria-modal="true"
			aria-labelledby="identity-switcher-title" :data-placement="sheet ? 'sheet' : 'popover'" data-test="identity-switcher-dialog"
			ref="dialog" @keydown.tab="keepTabInside">
			<div v-if="sheet" class="_grab" aria-hidden="true"></div>
			<header class="_head">
				<h2 id="identity-switcher-title" class="_title">Switch identity</h2>
				<button ref="closeButton" type="button" class="_close" aria-label="Close" data-test="identity-switcher-close" @click="close">
					<i class="_icon_times" aria-hidden="true"></i>
				</button>
			</header>

			<div class="_body">
				<div v-if="!online" class="_notice" role="status" data-test="switcher-offline">
					<i class="_icon_info" aria-hidden="true"></i>
					<span>You’re offline. Showing identities saved on this device.</span>
				</div>

				<button type="button" class="_row _current" :aria-label="`${active.name}, ${active.detail}, active`" aria-current="true"
					data-test="switcher-active">
					<span class="_avatar"><Avatar :name="active.userHash" variant="bauhaus" :size="40" /></span>
					<span class="_text">
						<span class="_name">{{ active.name }}</span>
						<span class="_detail">{{ active.detail }}</span>
					</span>
					<svg class="_check" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"
						stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
				</button>

				<button v-if="canMakeMaster" type="button" class="_row _action" :disabled="busy" data-test="switcher-make-master"
					@click="makeActiveMaster">
					<span class="_tile"><i class="_icon_passkey" aria-hidden="true"></i></span>
					<span class="_text">
						<span class="_name">Make master on this device</span>
						<span class="_detail">Your passkey opens {{ active.name }} here from now on</span>
					</span>
				</button>

				<div v-if="masterOnly" class="_empty" data-test="switcher-master-only">
					<div class="_empty-text">
						<span class="_empty-title">Only your main account so far</span>
						<span class="_detail">A persona is a separate name with its own contacts and chats. Contacts won’t know it’s you. You can also bring in an account you already have.</span>
					</div>
					<div class="_empty-actions">
						<button type="button" class="btn btn-dark" :disabled="busy || !online" data-test="switcher-new-persona" @click="createPersona">
							<i class="_icon_plus" aria-hidden="true"></i>{{ online ? 'New persona' : 'New persona · needs a connection' }}
						</button>
						<button type="button" class="btn btn-outline-dark" :disabled="busy" data-test="switcher-add-account" @click="addAccount">Add account</button>
					</div>
				</div>

				<template v-else>
					<div v-if="shownOthers.length || loading || pending" class="_section">Other identities</div>

					<template v-if="loading && !shownOthers.length">
						<div v-for="width in [110, 133, 156]" :key="width" class="_row _skeleton" aria-hidden="true" data-test="switcher-skeleton">
							<span class="_sk-avatar"></span>
							<span class="_sk-lines"><span class="_sk-line" :style="{ width: `${width}px` }"></span><span class="_sk-line _short"></span></span>
						</div>
					</template>

					<template v-for="entry in shownOthers" :key="entry.userHash">
						<template v-if="entry.damaged">
							<div class="_row _damaged" role="button" tabindex="0" aria-disabled="true" :aria-expanded="explained === entry.userHash"
								:aria-label="`${entry.name}, Damaged · can’t be opened`" data-test="switcher-damaged" @click="toggleExplain(entry.userHash)"
								@keydown.enter.prevent="toggleExplain(entry.userHash)" @keydown.space.prevent="toggleExplain(entry.userHash)">
								<span class="_avatar _warn"><i class="_icon_warning" aria-hidden="true"></i></span>
								<span class="_text">
									<span class="_name _muted">{{ entry.name }}</span>
									<span class="_detail _danger">Damaged · can’t be opened</span>
								</span>
								<i class="_icon_info _trail" aria-hidden="true"></i>
							</div>
							<div v-if="explained === entry.userHash" class="_explain" data-test="switcher-damaged-why">
								Its saved keys didn’t pass the check, so it can’t be opened. If you have a backup file of this account, add it again.
								<button v-if="activeIsMaster" type="button" class="_link" data-test="switcher-add-again" @click="addAccount">Add it again</button>
							</div>
						</template>
						<div v-else class="_item">
							<button type="button" class="_row" :disabled="busy || !entry.activate"
								:aria-label="rowLabel(entry)" data-test="switcher-row" @click="switchTo(entry)">
								<span class="_avatar"><Avatar :name="entry.userHash" variant="bauhaus" :size="40" /></span>
								<span class="_text">
									<span class="_name">{{ entry.name }}</span>
									<span class="_detail">{{ entry.detail }}</span>
								</span>
								<span v-if="entry.waiting" class="_badge" data-test="switcher-waiting">
									<i class="_icon_msg_pending" aria-hidden="true"></i>{{ entry.waiting }} waiting to send
								</span>
							</button>
							<button v-if="manageable(entry.userHash)" type="button" class="_manage" :aria-label="`Manage ${entry.name}`"
								:aria-expanded="managing === entry.userHash" :disabled="busy" data-test="switcher-manage" @click="toggleManage(entry.userHash)">
								<i class="_icon_edit" aria-hidden="true"></i>
							</button>
						</div>
						<div v-if="managing === entry.userHash && manageable(entry.userHash)" class="_actions" data-test="switcher-actions">
							<template v-if="manageable(entry.userHash) === 'persona'">
								<button type="button" class="_link" :disabled="busy || !online" data-test="switcher-rename" @click="renamePersona(entry.userHash)">Rename</button>
								<button type="button" class="_link" :disabled="busy" data-test="switcher-hide" @click="setPersonaHidden(entry.userHash, true)">Hide</button>
							</template>
							<template v-else>
								<button type="button" class="_link" :disabled="busy" data-test="switcher-export" @click="exportAccount(entry.userHash)">Export backup</button>
								<button type="button" class="_link _danger" :disabled="busy" data-test="switcher-detach" @click="detachAccount(entry.userHash)">Detach</button>
							</template>
						</div>
					</template>

					<template v-if="hiddenPersonas.length">
						<div class="_section">Hidden personas</div>
						<div v-for="persona in hiddenPersonas" :key="persona.userHash" class="_row _hidden-persona" data-test="switcher-hidden-persona">
							<span class="_avatar"><Avatar :name="persona.userHash" variant="bauhaus" :size="40" /></span>
							<span class="_text">
								<span class="_name _muted">{{ persona.name }}</span>
								<span class="_detail">Persona · hidden</span>
							</span>
							<button type="button" class="_link" :disabled="busy" :aria-label="`Show ${persona.name}`" data-test="switcher-unhide"
								@click="setPersonaHidden(persona.userHash, false)">Show</button>
						</div>
					</template>

					<div v-if="pending" class="_row _pending" aria-disabled="true" data-test="switcher-pending-persona">
						<span class="_avatar"><Avatar :name="pending.userHash" variant="bauhaus" :size="40" /></span>
						<span class="_text">
							<span class="_name _muted">{{ pending.name }}</span>
							<span class="_detail">Being created · opens once the server has an owner</span>
						</span>
					</div>

					<div v-if="incomplete && online" class="_notice" role="status" data-test="switcher-incomplete">
						<i class="_icon_info" aria-hidden="true"></i>
						<span>Some identities can’t be read now, so the list may be missing some.</span>
						<button v-if="canRetry" type="button" class="_link" data-test="switcher-retry" @click="retry">Read again</button>
					</div>

					<template v-if="activeIsMaster">
						<div class="_rule"></div>
						<button type="button" class="_row _action" :disabled="busy || !online" data-test="switcher-new-persona" @click="createPersona">
							<span class="_tile"><i class="_icon_plus" aria-hidden="true"></i></span>
							<span class="_text">
								<span class="_name">New persona</span>
								<span class="_detail">{{ online ? 'A separate name with its own contacts and chats' : 'Needs a connection' }}</span>
							</span>
						</button>
						<button type="button" class="_row _action" :disabled="busy" data-test="switcher-add-account" @click="addAccount">
							<span class="_tile"><i class="_icon_device_link" aria-hidden="true"></i></span>
							<span class="_text">
								<span class="_name">Add account</span>
								<span class="_detail">From another device, a backup file or this device</span>
							</span>
						</button>
					</template>
				</template>
			</div>
		</section>
	</template>

	<div v-if="status" class="identity-switch-status" :class="{ _sheet: sheet }" role="status" data-test="identity-switch-status">
		<span class="_status-text">{{ status.lead }}<b>{{ status.name }}</b>{{ status.tail }}</span>
		<button v-if="!status.busy" type="button" class="_close _on-dark" aria-label="Dismiss" @click="dismissStatus">
			<i class="_icon_times" aria-hidden="true"></i>
		</button>
	</div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import Avatar from 'vue-boring-avatars';
import { useBreakpoint } from '@/composables/useBreakpoint';
import { useIdentitySwitcher, type SwitcherEntry } from '@/composables/useIdentitySwitcher';

const $breakpoint = useBreakpoint();
const {
	open, busy, status, dismissStatus, active, others, pending, activeIsMaster, loading, incomplete, online, masterOnly,
	canRetry, retry, switchTo, createPersona, addAccount, canMakeMaster, makeActiveMaster,
	hiddenPersonas, manageable, renamePersona, setPersonaHidden, exportAccount, detachAccount,
} = useIdentitySwitcher();

// The identity whose management actions are shown: one at a time.
const managing = ref<string | null>(null);
const toggleManage = (userHash: string) => {
	managing.value = managing.value === userHash ? null : userHash;
};

// A bottom sheet on a phone, a panel by the Contacts column on a desktop.
const sheet = computed(() => $breakpoint.lt('md'));

// Offline, only what this device holds is listed: a damaged entry waits until the list is read again.
const shownOthers = computed(() => (online.value ? others.value : others.value.filter((e) => !e.damaged)));

const rowLabel = (entry: SwitcherEntry) =>
	[entry.name, entry.detail, entry.waiting ? `${entry.waiting} waiting to send` : ''].filter(Boolean).join(', ');

const explained = ref<string | null>(null);
const toggleExplain = (userHash: string) => {
	explained.value = explained.value === userHash ? null : userHash;
};

const dialog = ref<HTMLElement | null>(null);
const closeButton = ref<HTMLButtonElement | null>(null);
let returnFocus: HTMLElement | null = null;
const close = () => {
	open.value = false;
};

// aria-modal: while open, keyboard focus stays in the dialog, Escape closes it
// wherever focus is, and closing gives focus back to what opened it — the
// marker when that is gone (the reload notice dismisses itself on opening).
const focusables = () =>
	Array.from(dialog.value?.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), [tabindex="0"]') ?? []);

const keepTabInside = (event: KeyboardEvent) => {
	const items = focusables();
	if (!items.length) return;
	const first = items[0];
	const last = items[items.length - 1];
	const at = document.activeElement;
	if (event.shiftKey && (at === first || !dialog.value?.contains(at))) {
		event.preventDefault();
		last.focus();
	} else if (!event.shiftKey && (at === last || !dialog.value?.contains(at))) {
		event.preventDefault();
		first.focus();
	}
};

// A dialog over this one (the unsent-writes warning, the new persona's name) keeps its own focus and Escape.
const inOtherDialog = (target: EventTarget | null) => {
	const holder = target instanceof Element ? target.closest('[aria-modal="true"], [role="dialog"], [role="alertdialog"]') : null;
	return !!holder && holder !== dialog.value;
};

const onDocumentKeydown = (event: KeyboardEvent) => {
	if (event.key !== 'Escape' || inOtherDialog(event.target)) return;
	event.stopPropagation();
	close();
};

const onDocumentFocusIn = (event: FocusEvent) => {
	const target = event.target as Node | null;
	if (!dialog.value || !target || dialog.value.contains(target) || inOtherDialog(target)) return;
	(focusables()[0] ?? dialog.value).focus();
};

const listen = (on: boolean) => {
	if (typeof document === 'undefined') return;
	if (on) {
		document.addEventListener('keydown', onDocumentKeydown, true);
		document.addEventListener('focusin', onDocumentFocusIn);
	} else {
		document.removeEventListener('keydown', onDocumentKeydown, true);
		document.removeEventListener('focusin', onDocumentFocusIn);
	}
};

const restoreFocus = () => {
	const opener = returnFocus?.isConnected && returnFocus !== document.body ? returnFocus : null;
	const target = opener ?? document.querySelector<HTMLElement>('[data-test="identity-marker"]');
	returnFocus = null;
	target?.focus();
};

watch(open, async (isOpen) => {
	if (isOpen) {
		returnFocus = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
		explained.value = null;
		managing.value = null;
		listen(true);
		await nextTick();
		closeButton.value?.focus();
	} else {
		listen(false);
		restoreFocus();
	}
});

onBeforeUnmount(() => listen(false));
</script>

<style lang="scss" scoped>
._scrim {
	position: fixed;
	inset: 0 0 0 72px;
	z-index: 1040;
	background: rgba(28, 23, 32, 0.32);

	&._sheet { left: 0; background: rgba(28, 23, 32, 0.42); }
}

.identity-switcher-dialog {
	position: fixed;
	z-index: 1041;
	display: flex;
	flex-direction: column;
	padding: var(--space-2);
	background: var(--color-bg);
	color: var(--color-text);

	&._popover {
		left: 80px;
		top: 64px;
		width: 380px;
		max-height: calc(100vh - 96px);
		border-radius: var(--radius-card);
		box-shadow: var(--shadow-lg), 0 0 0 1px rgba(28, 23, 32, 0.06);
	}

	&._sheet {
		left: 0;
		right: 0;
		top: 40px;
		bottom: 0;
		padding: 0 var(--space-2) calc(var(--space-4) + env(safe-area-inset-bottom));
		border-radius: var(--radius-sheet) var(--radius-sheet) 0 0;
		box-shadow: var(--shadow-lg);
	}
}

._grab {
	align-self: center;
	width: 36px;
	height: 4px;
	margin: var(--space-2) 0 var(--space-1);
	border-radius: 2px;
	background: var(--color-border-strong);
}

._head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	padding: var(--space-2) var(--space-2) var(--space-1) var(--space-3);
}

._title {
	margin: 0;
	font-size: var(--text-lg);
	line-height: var(--leading-lg);
	font-weight: var(--weight-semibold);
}

._close {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	width: 44px;
	height: 44px;
	border: 0;
	border-radius: 50%;
	background: transparent;
	color: var(--color-text-secondary);
	cursor: pointer;

	i { width: 20px; height: 20px; background-color: currentColor; }
	&:hover { background: var(--color-surface); }
	&._on-dark { width: 32px; height: 32px; color: var(--color-text-on-dark); &:hover { background: rgba(255, 255, 255, 0.12); } }
}

._body {
	flex: 1;
	min-height: 0;
	overflow-y: auto;
}

._notice {
	display: flex;
	align-items: flex-start;
	gap: 10px;
	margin: var(--space-1) var(--space-3) var(--space-2);
	padding: 10px var(--space-3);
	border-radius: var(--radius-input);
	background: var(--color-surface);
	color: var(--color-text-secondary);
	font-size: var(--text-sm);
	line-height: var(--leading-sm);

	i { flex: none; width: 20px; height: 20px; background-color: currentColor; }
}

._row {
	display: flex;
	align-items: center;
	gap: var(--space-3);
	width: 100%;
	min-height: 64px;
	padding: 10px var(--space-3);
	border: 0;
	border-radius: var(--radius-card);
	background: transparent;
	color: var(--color-text);
	text-align: left;
	font-family: inherit;
	cursor: pointer;

	&:hover:not(:disabled):not(._current):not(._skeleton) { background: var(--color-surface); }
	&:focus-visible { outline: 2px solid var(--color-accent); outline-offset: -2px; }
	&:disabled { cursor: default; opacity: 0.6; }
	&._current { background: var(--color-accent-tint); cursor: default; }
	&._damaged, &._pending { cursor: default; }
	&._damaged { cursor: pointer; }
	&._action { min-height: 60px; padding: var(--space-2) var(--space-3); }
}

._avatar {
	display: inline-flex;
	flex: none;
	align-items: center;
	justify-content: center;
	width: 40px;
	height: 40px;
	overflow: hidden;
	border-radius: 50%;

	&._warn {
		background: var(--color-danger-bg);
		i { width: 20px; height: 20px; background-color: var(--color-danger); }
	}
}

._tile {
	display: inline-flex;
	flex: none;
	align-items: center;
	justify-content: center;
	width: 40px;
	height: 40px;
	border-radius: var(--radius-input);
	background: var(--color-surface);

	i { width: 22px; height: 22px; background-color: var(--color-text); }
}

._text {
	display: flex;
	flex: 1;
	flex-direction: column;
	min-width: 0;
}

._name {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: var(--text-base);
	line-height: var(--leading-base);
	font-weight: var(--weight-medium);

	&._muted { color: var(--color-text-muted); }
}

._detail {
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
	color: var(--color-text-secondary);

	&._danger { color: var(--color-danger); }
}

._check { flex: none; color: var(--color-accent); }

._trail { flex: none; width: 20px; height: 20px; background-color: var(--color-text-muted); }

._section {
	padding: var(--space-3) var(--space-3) var(--space-1);
	font-size: var(--text-xs);
	line-height: var(--leading-xs);
	font-weight: var(--weight-medium);
	letter-spacing: 0.06em;
	text-transform: uppercase;
	color: var(--color-text-muted);
}

._badge {
	display: inline-flex;
	flex: none;
	align-items: center;
	gap: var(--space-1);
	padding: 2px var(--space-2);
	border-radius: var(--radius-pill);
	background: var(--color-warning-bg);
	color: var(--color-warning);
	font-size: var(--text-xs);
	line-height: var(--leading-xs);
	font-weight: var(--weight-medium);

	i { width: 14px; min-width: 14px; height: 14px; background-color: currentColor; }
}

._explain {
	margin: 0 var(--space-3) var(--space-2) 64px;
	padding: 10px var(--space-3);
	border-radius: var(--radius-input);
	background: var(--color-surface);
	color: var(--color-text-secondary);
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
}

._item {
	display: flex;
	align-items: center;

	._row { flex: 1; min-width: 0; }
}

._manage {
	display: inline-flex;
	flex: none;
	align-items: center;
	justify-content: center;
	width: 40px;
	height: 40px;
	border: 0;
	border-radius: 50%;
	background: transparent;
	cursor: pointer;

	&:hover:not(:disabled) { background: var(--color-surface); }
	&:focus-visible { outline: 2px solid var(--color-accent); outline-offset: -2px; }
	&:disabled { cursor: default; opacity: 0.6; }
	i { width: 20px; height: 20px; background-color: var(--color-text-muted); }
}

._actions {
	display: flex;
	gap: var(--space-4);
	margin: 0 var(--space-3) var(--space-2) 64px;
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
}

._hidden-persona { cursor: default; }

._link {
	padding: 0;
	border: 0;
	background: none;
	color: var(--color-accent);
	font-weight: var(--weight-medium);
	text-decoration: underline;
	cursor: pointer;
}

._rule {
	height: 1px;
	margin: var(--space-2) var(--space-3);
	background: var(--color-border);
}

._empty {
	display: flex;
	flex-direction: column;
	gap: var(--space-2);
}

._empty-text {
	display: flex;
	flex-direction: column;
	gap: var(--space-2);
	margin: var(--space-3) var(--space-3) var(--space-2);
	padding: var(--space-5) var(--space-4);
	border-radius: var(--radius-card);
	background: var(--color-surface);
}

._empty-title {
	font-size: var(--text-base);
	line-height: var(--leading-base);
	font-weight: var(--weight-semibold);
}

._empty-actions {
	display: flex;
	flex-direction: column;
	gap: var(--space-2);
	padding: var(--space-2) var(--space-3);

	.btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--space-2); height: 44px; }
	i { width: 20px; height: 20px; background-color: currentColor; }
}

._skeleton { cursor: default; }
._sk-avatar { flex: none; width: 40px; height: 40px; border-radius: 50%; background: #ebe7ee; }
._sk-lines { display: flex; flex-direction: column; gap: var(--space-2); }
._sk-line { height: 14px; border-radius: var(--radius-xs); background: #ebe7ee; &._short { width: 84px; height: 12px; background: #f1eef3; } }

.identity-switch-status {
	position: fixed;
	left: 88px;
	bottom: var(--space-6);
	z-index: 1042;
	display: flex;
	align-items: flex-start;
	gap: 10px;
	max-width: 420px;
	padding: var(--space-3) var(--space-2) var(--space-3) var(--space-4);
	border-radius: var(--radius-input);
	background: var(--color-ink);
	color: var(--color-text-on-dark);
	box-shadow: var(--shadow-md);
	font-size: var(--text-sm);
	line-height: var(--leading-sm);

	&._sheet {
		left: var(--space-4);
		right: var(--space-4);
		bottom: calc(76px + env(safe-area-inset-bottom));
		max-width: none;
	}

	b { font-weight: var(--weight-semibold); }
}

._status-text { flex: 1; align-self: center; padding-right: var(--space-2); }
</style>
