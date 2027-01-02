<template>
	<section class="ui-card _card" data-test="alert-server" :data-host="server.host">
		<div class="_head">
			<h2>{{ server.host }}</h2>
			<span v-if="server.home" class="ui-badge">Your server</span>
		</div>

		<p v-if="entry?.trouble" class="ui-small ui-secondary" data-test="alert-trouble">{{ TROUBLE_TEXT[entry.trouble] }}</p>
		<div v-if="!entry" class="ui-skeleton _skel"></div>
		<p v-else-if="entry.list && !entry.list.length" class="ui-small ui-muted" data-test="alert-none">Sends you nothing.</p>
		<div v-for="sub in entry?.list ?? []" :key="sub.id" class="_line" data-test="alert-sub">
			<span class="_text">
				<span class="ui-small">{{ KIND_TEXT[sub.kind] ?? sub.kind }}</span>
				<span v-if="Date.parse(sub.createdAt)" class="ui-caption ui-muted">since {{ dateText(Date.parse(sub.createdAt) / 1000) }}</span>
			</span>
			<button type="button" class="ui-btn _outline _sm" :disabled="!!busy" @click="remove(sub)">Remove</button>
		</div>

		<div v-for="made in secrets" :key="made.id" class="ui-notice" data-test="alert-secret">
			<p>The receiving end at <span class="_address">{{ made.address }}</span> checks each alert with this secret. It is shown only once: keep it now.</p>
			<CopyField :value="made.secret" wrap />
		</div>

		<div v-if="link" class="ui-notice" data-test="alert-telegram">
			<template v-if="link.state === 'waiting'">
				<p>Open the bot and press Start. The chat you open it from gets your alerts. The link works once, for ten minutes.</p>
				<a :href="link.url" target="_blank" rel="noopener noreferrer" class="ui-btn _block">Open Telegram</a>
				<p class="ui-caption ui-muted">Waiting for the bot…</p>
			</template>
			<p v-else>The link has expired. If you pressed Start in a chat that already gets your alerts, nothing changed.</p>
		</div>

		<template v-if="entry && entry.trouble !== 'not_a_server'">
			<form v-if="webhookOpen" class="ui-field" @submit.prevent="addWebhook()">
				<label :for="`webhook_${server.host}`">Webhook address</label>
				<div class="_add">
					<input :id="`webhook_${server.host}`" v-model="webhookUrl" type="url" placeholder="https://" autocomplete="off" />
					<button type="submit" class="ui-btn" :disabled="!isHttpsUrl(webhookUrl) || !!busy">{{ busy === 'webhook' ? 'Adding…' : 'Add' }}</button>
				</div>
			</form>
			<div class="_kinds">
				<button type="button" class="ui-btn _outline _sm" :disabled="!!busy || link?.state === 'waiting'" data-test="alert-add-telegram" @click="addTelegram()">Add Telegram</button>
				<button type="button" class="ui-btn _outline _sm" :disabled="!!busy" data-test="alert-add-webhook" @click="webhookOpen = !webhookOpen">Add webhook</button>
				<button v-if="server.home && !hasAccount" type="button" class="ui-btn _outline _sm" :disabled="!!busy" data-test="alert-add-buckitup" @click="addAccount()">Add BuckitUp message</button>
			</div>
		</template>
		<button v-if="server.added && !entry?.list?.length" type="button" class="ui-btn _outline _sm" :disabled="!!busy" data-test="alert-forget" @click="forget()">Take off the list</button>
		<p v-if="error" class="ui-notice _danger" role="alert" data-test="alert-error">{{ error }}</p>
	</section>
</template>

<script setup>
import { computed, inject, onBeforeUnmount, ref } from 'vue';
import CopyField from '@/components/recovery/backup/CopyField.vue';
import { dateText, isHttpsUrl } from '@/components/recovery/backup/backupFlow';
import { KIND_TEXT, TROUBLE_TEXT, failureText } from './alertWords';
import { useRecoveryAlertsStore } from '@/store/recoveryAlerts.store';

const POLL_MS = 4_000;

const props = defineProps({
	/** An AlertServer (alertServers.ts). */
	server: { type: Object, required: true },
});
const store = useRecoveryAlertsStore();
const $swal = inject('$swal');

const base = props.server.base;
const entry = computed(() => store.subs[base] ?? null);
const hasAccount = computed(() => !!entry.value?.list?.some((s) => s.kind === 'buckitup'));

const busy = ref(null);
const error = ref(null);
const act = async (name, work) => {
	if (busy.value) return;
	busy.value = name;
	error.value = null;
	try {
		await work();
	} catch (e) {
		console.warn(`[alerts] ${name} failed:`, e);
		error.value = failureText(e);
	} finally {
		busy.value = null;
	}
};

const webhookOpen = ref(false);
const webhookUrl = ref('');
/** The secrets of the webhooks added on this visit: { id, secret, address }. */
const secrets = ref([]);
const addWebhook = () => act('webhook', async () => {
	const address = webhookUrl.value.trim();
	const { id, secret } = await store.addWebhook(base, address);
	secrets.value = [...secrets.value, { id, secret, address }];
	webhookUrl.value = '';
	webhookOpen.value = false;
});
const addAccount = () => act('buckitup', () => store.addAccount(base));

// The chat subscribes itself by pressing Start: the list tells when it has. Each reading starts after the last one ended.
const link = ref(null);
let timer = null;
let left = false;
const waitForChat = (known, expiresAt) => {
	timer = setTimeout(async () => {
		const list = await store.readSubs(base);
		if (left) return;
		if (list?.some((s) => s.kind === 'telegram' && !known.has(s.id))) link.value = null;
		else if (Date.now() >= expiresAt) link.value = { state: 'expired' };
		else waitForChat(known, expiresAt);
	}, POLL_MS);
};
const addTelegram = () => act('telegram', async () => {
	// Read now: a chat missing from an older list would pass for the one that opens the link
	const list = await store.readSubs(base);
	if (left) return;
	if (!list) throw new Error(`${props.server.host} did not list the subscriptions.`);
	const known = new Set(list.map((s) => s.id));
	const bought = await store.buyTelegramLink(base);
	if (left) return;
	link.value = { state: 'waiting', url: bought.url };
	waitForChat(known, bought.expiresAt);
});
onBeforeUnmount(() => {
	left = true;
	clearTimeout(timer);
});

const remove = async (sub) => {
	const last = store.senders === 1 && entry.value.list.length === 1;
	const answer = await $swal.fire({
		icon: 'warning',
		title: 'Remove this alert?',
		text: last ? 'It is your last one. Nobody will alert you while you are offline.' : `${props.server.host} will not alert you this way any more.`,
		showConfirmButton: true,
		showCancelButton: true,
		confirmButtonText: 'Remove',
		cancelButtonText: 'Cancel',
	});
	if (!answer?.isConfirmed) return;
	await act('remove', async () => {
		await store.remove(base, sub.id);
		secrets.value = secrets.value.filter((made) => made.id !== sub.id);
	});
};
const forget = () => act('forget', () => store.forgetServer(base));
</script>

<style lang="scss" scoped>
@import '@/scss/variables.scss';
@import './alertCard.scss';

._line {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: var(--space-3);
}

._text {
	display: flex;
	flex-direction: column;
	min-width: 0;
}

._kinds {
	display: flex;
	flex-wrap: wrap;
	gap: var(--space-2);
}

._add {
	display: flex;
	gap: var(--space-2);

	input { flex: 1; min-width: 0; }
}

._address { overflow-wrap: anywhere; }

._skel { height: 44px; }
</style>
