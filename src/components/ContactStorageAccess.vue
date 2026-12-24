<template>
	<!-- The access this account grants the contact on the connected server, through its own permissions.
	     Independent of meeting in person: the state and whether it can change come from the access records alone. -->
	<div class="_storage_access" :class="{ _unavailable: !canToggle }" data-test="storage-access">
		<div class="_top">
			<div class="_text">
				<label class="_title" for="contact_storage_access">Server access</label>
				<div class="_desc">{{ description }}</div>
			</div>
			<span class="_switch">
				<input
					id="contact_storage_access"
					type="checkbox"
					role="switch"
					data-test="storage-access-toggle"
					:aria-label="canToggle ? `Server access for ${who}` : `Server access for ${who}, unavailable`"
					:checked="checked"
					:disabled="!canToggle"
					@change="onToggle"
				/>
				<span class="_track" aria-hidden="true"><span class="_knob"></span></span>
			</span>
		</div>
		<div class="_status" data-test="storage-access-status">
			<span class="_dot" :class="`_${tone}`" aria-hidden="true"></span>
			<span><span data-test="storage-access-state">{{ confirmedLabel }}</span><template v-if="hostShown"> · <span data-test="storage-access-host">{{ host }}</span></template></span>
			<template v-if="pending">
				· <span data-test="storage-access-pending">{{ pending.granted ? 'Granting…' : 'Revoking…' }}</span>
			</template>
		</div>
		<div v-if="notice" class="_notice" data-test="storage-access-notice">{{ notice }}</div>
		<div v-if="error" class="_error" data-test="storage-access-error">{{ error }}</div>
		<!-- The in-person handshake is its own step; it does not depend on, or decide, this switch. -->
		<button v-if="confirmed === false" type="button" class="_scan" data-test="storage-access-scan" @click="emit('handshake')">
			<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"
				stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="6" height="6" rx="1" /><rect x="14" y="4" width="6" height="6" rx="1" /><rect x="4" y="14" width="6" height="6" rx="1" /><path d="M14 14h2v2M20 14v2M14 20h2M18 18h2v2" /></svg>
			Scan each other’s code
		</button>
	</div>
</template>

<script setup lang="ts">
import { computed, inject, toRef } from 'vue';
import { userPQStore } from '@/store/userPQ.store';
import { useContactStorageAccess } from '@/composables/useContactStorageAccess';
import { appServer } from '@/lib/keyring/keyring';

interface SwalResult {
	isConfirmed: boolean;
}
interface Swal {
	fire: (options: Record<string, unknown>) => Promise<SwalResult>;
}
interface ContactAccessStore {
	currentUserHash: string | null;
	setContactStorageAccess: (issuerHash: string, userHash: string, granted: boolean, deviceId: string) => Promise<unknown>;
}

const props = withDefaults(defineProps<{
	userHash: string;
	/** Whether the contact was met in person; shown beside the access, never used to decide it. Null when the caller does not say. */
	confirmed?: boolean | null;
	/** The contact's name, for the description and the switch's label. */
	name?: string;
}>(), { confirmed: null, name: '' });
const emit = defineEmits<{ handshake: [] }>();

const who = computed(() => props.name || 'this contact');
const host = computed(() => {
	try {
		return new URL(appServer()).host;
	} catch {
		return '';
	}
});

const $userPQ = userPQStore() as unknown as ContactAccessStore;
const $swal = inject<Swal>('$swal');

const issuerHash = computed(() => $userPQ.currentUserHash ?? null);
const { view, error, context, stillIn, set } = useContactStorageAccess(
	issuerHash,
	toRef(props, 'userHash'),
	(issuer, subject, granted, deviceId) => $userPQ.setContactStorageAccess(issuer, subject, granted, deviceId),
);

const checked = computed(() => view.value.switchOn);
const canToggle = computed(() => view.value.canChange);
const pending = computed(() => view.value.pending);

const confirmedLabel = computed(() => {
	switch (view.value.confirmed) {
		case 'loading':
			return 'Loading…';
		case 'unavailable':
			return 'Unavailable';
		case 'granted':
			return view.value.inEffect === false ? 'Granted, not in effect' : 'Granted';
		case 'revoked':
			return 'Revoked';
		case 'not-granted':
			return 'Not granted';
		case 'partial':
			return view.value.partialScope === 'read' ? 'Partial: read only' : 'Partial: write only';
		default:
			return 'Unknown';
	}
});

// The status dot: in effect, partly or on its way, or not given.
const tone = computed(() => {
	if (view.value.pending || view.value.confirmed === 'partial' || (view.value.confirmed === 'granted' && view.value.inEffect === false)) return 'warning';
	if (view.value.confirmed === 'granted') return 'success';
	if (view.value.confirmed === 'unavailable') return 'danger';
	return 'muted';
});
// The host is named where access exists on it.
const hostShown = computed(() => !!host.value && (view.value.confirmed === 'granted' || view.value.confirmed === 'partial'));

const description = computed(() => {
	const base = `${who.value} can use this server through your permissions while access is granted.`;
	return props.confirmed === false ? `${base} You haven’t met ${who.value} in person: scan each other’s code to confirm who they are.` : base;
});

const NOTICES: Record<string, string> = {
	unavailable: 'The access state could not be loaded from the connected device.',
	unverified: 'An access record could not be verified, so its state is not shown.',
	'no-owner': 'This device has no owner yet, so no storage access can be granted on it.',
	'grant-not-in-effect': 'Your account holds no storage access on this device, so this grant gives the contact nothing.',
	'cannot-grant': 'Your account holds no storage access on this device, so it cannot grant any.',
	'last:skipped:not-vouched': 'Your last request to grant access was not carried out: your account holds no storage access on this device to pass on.',
	'last:skipped:no-owner': 'Your last request was not carried out: this device has no owner.',
	'last:skipped:device-changed': 'Your last request was made for another device and was not applied here.',
	'last:overridden': 'Your last request was replaced by a newer change from your account.',
};

const notice = computed(() => (view.value.notice ? NOTICES[view.value.notice] ?? null : null));

const onToggle = async (event: Event) => {
	const input = event.target as HTMLInputElement;
	const granted = input.checked;
	input.checked = checked.value;
	const target = context();
	if (!canToggle.value || !target) return;
	if (!granted) {
		const answer = await $swal?.fire({
			icon: 'warning',
			title: 'Revoke storage access?',
			text: 'The storage access your account granted this contact on the connected device is withdrawn. The contact stays in your list.',
			showConfirmButton: true,
			showCancelButton: true,
			confirmButtonText: 'Revoke',
			cancelButtonText: 'Cancel',
		});
		if (!answer?.isConfirmed || !stillIn(target)) return;
	}
	await set(granted, target);
};
</script>

<style lang="scss" scoped>
._storage_access {
	text-align: left;
}

._top {
	display: flex;
	align-items: flex-start;
	gap: var(--space-3);
}

._text { flex: 1; min-width: 0; }

._title {
	display: block;
	margin: 0;
	font-size: var(--text-base);
	line-height: var(--leading-base);
	font-weight: var(--weight-medium);
}

._desc {
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
	color: var(--color-text-secondary);
}

._unavailable ._title { color: var(--color-text-secondary); }

// A native checkbox, drawn as the design's 48×28 switch.
._switch {
	position: relative;
	display: inline-flex;
	flex: none;
	width: 48px;
	height: 28px;

	input {
		position: absolute;
		inset: 0;
		z-index: 1;
		width: 100%;
		height: 100%;
		margin: 0;
		opacity: 0;
		cursor: pointer;

		&:disabled { cursor: not-allowed; }
	}
}

._track {
	position: relative;
	width: 100%;
	height: 100%;
	border-radius: var(--radius-pill);
	background: var(--color-border-strong);
	transition: background 0.15s ease;
}

._knob {
	position: absolute;
	top: 3px;
	left: 3px;
	width: 22px;
	height: 22px;
	border-radius: 50%;
	background: var(--color-bg);
	box-shadow: 0 1px 2px rgba(28, 23, 32, 0.2);
	transition: left 0.15s ease;
}

input:checked + ._track { background: var(--color-accent); }
input:checked + ._track ._knob { left: 23px; }
input:disabled + ._track { opacity: 0.4; }
input:focus-visible + ._track { outline: 2px solid var(--color-accent); outline-offset: 2px; }

._status {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	gap: 6px;
	margin-top: var(--space-2);
	font-size: var(--text-xs);
	line-height: var(--leading-xs);
	color: var(--color-text-secondary);
}

._dot {
	flex: none;
	width: 8px;
	height: 8px;
	border-radius: 50%;
	background: var(--color-border-strong);

	&._success { background: var(--color-success-solid); }
	&._warning { background: var(--color-warning-solid); }
	&._danger { background: var(--color-danger-solid); }
}

._notice, ._error {
	margin-top: var(--space-1);
	font-size: var(--text-xs);
	line-height: var(--leading-xs);
}

._notice { color: var(--color-warning); }
._error { color: var(--color-danger); }

._scan {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	gap: var(--space-2);
	width: 100%;
	height: var(--control-h);
	margin-top: var(--space-3);
	border: 1px solid var(--color-border-strong);
	border-radius: var(--radius-button);
	background: var(--color-bg);
	color: var(--color-text);
	font-family: inherit;
	font-size: var(--text-base);
	font-weight: var(--weight-medium);
	cursor: pointer;

	&:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
}
</style>
