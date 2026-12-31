<template>
	<!-- Who alerts the owner while they are offline, and the recoveries going on now. -->
	<section class="ui-card _card" data-test="alerts-live">
		<div class="_head"><h2>Recoveries now</h2></div>
		<div v-for="round in store.live" :key="round.eventId" class="ui-notice _danger" data-test="alert-round">
			<p class="ui-small">{{ alertText(round, now).title }}. {{ alertText(round, now).body }}</p>
			<p class="ui-caption ui-mono _id">{{ round.eventId }}</p>
		</div>
		<p v-if="store.live.length" class="ui-caption ui-muted">Every server you subscribed on sends its own message. The same event has the same ID in all of them.</p>
		<p v-else class="ui-small ui-secondary" data-test="alerts-reading">{{ readingText }}</p>
	</section>

	<p v-if="store.coverage === 'none'" class="ui-notice _warning" role="status" data-test="alerts-none">
		Nobody will alert you while you are offline. Add an alert on a server below.
	</p>
	<p v-else-if="store.coverage === 'unknown'" class="ui-notice _warning" role="status" data-test="alerts-unknown">
		No alert was found, but not every server answered. Check again later.
	</p>
	<p v-else-if="store.senders === 1" class="ui-notice" data-test="alerts-single">
		Only one server alerts you. If it is down for the whole waiting period, you hear nothing. Add an alert on a second one.
	</p>

	<AlertServerCard v-for="server in store.servers" :key="server.base" :server="server" />

	<section class="ui-card _card">
		<div class="_head"><h2>Another server</h2></div>
		<p class="ui-small ui-secondary">Any BuckitUp server can alert you. It learns the address your backup is registered from, not who you are.</p>
		<form class="ui-field" :class="{ _invalid: problem }" @submit.prevent="add()">
			<label for="alert_server">Server address</label>
			<div class="_add">
				<input id="alert_server" v-model="typed" placeholder="https://chat.example" autocomplete="off" autocapitalize="none" spellcheck="false" @input="problem = null" />
				<button type="submit" class="ui-btn _outline" :disabled="!typed.trim() || adding">{{ adding ? 'Checking…' : 'Add' }}</button>
			</div>
			<span v-if="problem" class="_error" data-test="alert-server-problem">{{ problem }}</span>
		</form>
	</section>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AlertServerCard from './AlertServerCard.vue';
import { ADD_SERVER_TEXT } from './alertWords';
import { alertText } from '@/lib/recovery/rounds';
import { useRecoveryAlertsStore } from '@/store/recoveryAlerts.store';
import errorMessage from '@/utils/errorMessage';

const store = useRecoveryAlertsStore();

onMounted(() => store.openScreen());
onBeforeUnmount(() => store.closeScreen());

const now = ref(Math.floor(Date.now() / 1000));
watch(() => store.live, () => (now.value = Math.floor(Date.now() / 1000)));

const readingText = computed(() => ({
	answered: 'No one is recovering your account.',
	catching_up: 'The servers are still reading the network, so they cannot tell yet. This updates by itself.',
	silent: 'No server could tell. This updates by itself.',
})[store.reading] ?? 'Checking…');

const typed = ref('');
const problem = ref(null);
const adding = ref(false);
const add = async () => {
	adding.value = true;
	problem.value = null;
	try {
		const why = await store.addServer(typed.value);
		if (why) problem.value = ADD_SERVER_TEXT[why];
		else typed.value = '';
	} catch (e) {
		problem.value = errorMessage(e);
	} finally {
		adding.value = false;
	}
};
</script>

<style lang="scss" scoped>
@import '@/scss/variables.scss';
@import './alertCard.scss';

._id { overflow-wrap: anywhere; }

._add {
	display: flex;
	gap: var(--space-2);

	input { flex: 1; min-width: 0; }
}
</style>
