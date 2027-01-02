<template>
	<FullContentBlock v-if="$userPQ.currentUser">
		<template #header>
			<div class="ui-title">Custodian node</div>
		</template>
		<template #content>
			<div class="_page">
				<p class="ui-small ui-secondary _intro">
					Your server can keep encrypted pieces of other people's backups and release them when their recovery is due. It
					starts once you endorse it.
				</p>

				<section v-if="problem" class="ui-card _card" data-test="custodian-problem">
					<p class="ui-small">{{ problemText(problem) }}</p>
					<button type="button" class="ui-btn _outline _block" @click="refresh()">Try again</button>
				</section>
				<div v-else-if="!draft" class="ui-skeleton _skel"></div>

				<template v-else>
					<section class="ui-card _card">
						<div class="_head">
							<h2>State</h2>
							<span v-if="node" class="ui-badge" :class="running ? '_success' : '_warning'" data-test="custodian-state">
								{{ running ? 'Running' : 'Stopped' }}
							</span>
						</div>
						<p v-if="node && !running" class="ui-small" data-test="custodian-down">{{ downText(node.reason) }}</p>
						<div v-for="url in tunnels" :key="url" class="_line" data-test="custodian-gateway">
							<span class="ui-small _url">{{ hostOf(url) }}</span>
							<span class="ui-badge" :class="gateways[url] && GATEWAY_STATES[gateways[url]].tone">
								{{ gateways[url] ? GATEWAY_STATES[gateways[url]].label : 'Checking…' }}
							</span>
						</div>
						<p v-if="someDown" class="ui-caption ui-muted" data-test="custodian-gateway-hint">
							The server keeps trying. If a gateway refuses it, the reason is in the server's log.
						</p>
						<button type="button" class="ui-btn _outline _sm" :disabled="!!busy" data-test="custodian-refresh" @click="refresh()">Check again</button>
					</section>

					<section class="ui-card _card">
						<div class="_head">
							<h2>KeyWitnessBot</h2>
							<span v-if="vouched !== null" class="ui-badge" :class="vouched ? '_success' : '_warning'" data-test="custodian-vouch-state">
								{{ vouched ? 'Vouched' : 'Not vouched' }}
							</span>
						</div>
						<p class="ui-small ui-secondary">
							This bot of your server, <span class="ui-mono">{{ shortUserId(draft.witness.userHash) }}</span>, alerts people when
							someone starts to recover their account. The node runs only while you vouch for the bot. The vouch lets it write
							messages on this server and nothing more.
						</p>
						<p v-if="vouched === null && node" class="ui-notice _warning">Your vouch could not be read. Check again.</p>
						<button v-if="needsVouch" type="button" class="ui-btn _block" :disabled="!!busy" data-test="custodian-vouch" @click="vouch()">
							{{ busy === 'vouch' ? 'Vouching…' : 'Vouch for the bot' }}
						</button>
						<button v-if="revocable" type="button" class="ui-btn _outline _block" :disabled="!!busy" data-test="custodian-revoke" @click="confirmRevoke()">
							{{ busy === 'revoke' ? 'Revoking…' : 'Revoke the vouch' }}
						</button>
					</section>

					<section class="ui-card _card">
						<div class="_head"><h2>Addresses</h2></div>
						<p class="ui-small ui-secondary">
							Where people's apps reach the node, tried from the first to the last. A gateway carries the calls to a server
							that has no public address. Pick two of different people, so that one alone cannot cut the node off.
						</p>
						<p v-if="!rows.length" class="ui-small ui-muted" data-test="custodian-no-urls">No address is known. Add one below.</p>
						<div v-for="row in rows" :key="row.url" class="_line" data-test="custodian-url">
							<label class="_pick">
								<input type="checkbox" :checked="row.place > 0" :disabled="!!busy || (full && !row.place)" @change="toggle(row.url)" />
								<span class="_pick_text">
									<span class="ui-small _url">{{ row.url }}</span>
									<span class="ui-caption ui-muted">{{ row.place ? `${row.place}. ` : '' }}{{ row.gateway ? 'Gateway' : 'Direct' }}</span>
								</span>
							</label>
							<button v-if="row.place > 1" type="button" class="ui-btn _outline _sm" :disabled="!!busy" :aria-label="`Move ${row.url} up`" @click="raise(row.url)">Up</button>
						</div>
						<form class="ui-field" :class="{ _invalid: typedProblem }" @submit.prevent="add()">
							<label for="custodian_address">Add an address</label>
							<div class="_add">
								<input id="custodian_address" aria-describedby="custodian_address_hint" v-model="typedUrl" placeholder="https://gateway.example" autocomplete="off" autocapitalize="none" spellcheck="false" @input="typedProblem = null" />
								<button type="submit" class="ui-btn _outline" :disabled="!typedUrl.trim() || !!busy">Add</button>
							</div>
							<span id="custodian_address_hint" class="ui-caption ui-muted">A gateway's address, or the node's own, which ends in /recovery/node.</span>
							<span v-if="typedProblem" class="_error" data-test="custodian-url-problem">{{ URL_PROBLEMS[typedProblem] }}</span>
						</form>
					</section>

					<section class="ui-card _card">
						<div class="_head"><h2>Endorsement</h2></div>
						<p class="ui-small ui-secondary">You sign exactly this, and the addresses picked above in their order.</p>
						<dl class="_facts" data-test="custodian-facts">
							<template v-for="[name, value] in facts" :key="name">
								<dt class="ui-caption ui-muted">{{ name }}</dt>
								<dd class="ui-small ui-mono">{{ value }}</dd>
							</template>
						</dl>
						<p v-if="otherNetwork" class="ui-notice _warning" data-test="custodian-other-network">
							This app makes backups on another network or contract, so it will not offer this node.
						</p>
						<p v-if="vouched === false" class="ui-notice" data-test="custodian-vouch-note">
							You also vouch for the KeyWitnessBot with this: two scopes on device {{ draft.deviceId }}, to write its messages.
						</p>
						<button type="button" class="ui-btn _block" :disabled="!!busy || !picked.length || upToDate" data-test="custodian-endorse" @click="endorse()">
							{{ endorseLabel }}
						</button>
					</section>
					<p v-if="error" class="ui-notice _danger" role="alert" data-test="custodian-error">{{ failureText(error) }}</p>
				</template>
			</div>
		</template>
	</FullContentBlock>
</template>

<script setup>
import { computed, inject, ref } from 'vue';
import FullContentBlock from '@/components/FullContentBlock.vue';
import {
	GATEWAY_STATES, URL_PROBLEMS, downText, failureText, problemText,
} from '@/components/recovery/custodian/custodianWords';
import { useCustodianNode } from '@/composables/useCustodianNode';
import { MAX_URLS, isGatewayUrl } from '@/lib/recovery/custodian';
import { maybeRecoveryDeployment } from '@/lib/recovery/deployments';
import { syncedServerNode } from '@/lib/recovery/nodeDirectory';
import { shortUserId } from '@/lib/shortUserId';
import { userPQStore } from '@/store/userPQ.store';

const $userPQ = userPQStore();
const $swal = inject('$swal');

const {
	draft, problem, node, vouched, revocable, gateways, endorsed, offered, picked, changed, busy, error,
	refresh, endorse, vouch, revoke, toggle, raise, addUrl,
} = useCustodianNode(
	syncedServerNode(ELECTRIC_API_URL, location.origin),
	computed(() => $userPQ.currentUserHash ?? null),
	(userHash) => $userPQ.custodianSession(userHash),
);

const running = computed(() => node.value?.state === 'running');
const hostOf = (url) => new URL(url).host;

const tunnels = computed(() => (running.value ? node.value.urls.filter(isGatewayUrl) : []));
const someDown = computed(() => tunnels.value.some((url) => gateways.value[url] && gateways.value[url] !== 'connected'));

// Before the first endorsement the vouch goes with it, unless a part of it stands already
const needsVouch = computed(() => vouched.value === false && (!!endorsed.value || revocable.value));

const full = computed(() => picked.value.length >= MAX_URLS);

/** The picked addresses in their order, then the rest. */
const rows = computed(() => [...picked.value, ...offered.value.filter((url) => !picked.value.includes(url))].map((url) => ({
	url,
	place: picked.value.indexOf(url) + 1,
	gateway: isGatewayUrl(url),
})));

const facts = computed(() => [
	['Node', draft.value.nodeId],
	['Network', draft.value.chain],
	['Contract', draft.value.contract],
	['Endorsed by', $userPQ.currentUserHash],
]);

const deployment = maybeRecoveryDeployment();
const otherNetwork = computed(() => !!deployment
	&& (draft.value.chain !== `eip155:${deployment.chainId}` || draft.value.contract !== deployment.secretRecovery.toLowerCase()));

// An endorsement the node does not count, after a change of network for one, can be made again as it is
const upToDate = computed(() => !!endorsed.value && !changed.value && node.value?.reason !== 'not_endorsed');
const endorseLabel = computed(() => {
	if (busy.value === 'endorse') return 'Endorsing…';
	return endorsed.value ? 'Endorse the new addresses' : 'Endorse the node';
});

const typedUrl = ref('');
const typedProblem = ref(null);
const add = () => {
	typedProblem.value = addUrl(typedUrl.value);
	if (!typedProblem.value) typedUrl.value = '';
};

const confirmRevoke = async () => {
	const answer = await $swal?.fire({
		icon: 'warning',
		title: 'Stop the node?',
		text: 'Without your vouch for the KeyWitnessBot the node stops. It takes no new shares and releases none, even to someone who is recovering their account now. The shares stay, and a new vouch starts the node again.',
		showConfirmButton: true,
		showCancelButton: true,
		confirmButtonText: 'Revoke and stop',
		cancelButtonText: 'Cancel',
	});
	if (answer?.isConfirmed) await revoke();
};
</script>

<style lang="scss" scoped>
@import '@/scss/variables.scss';
@import '@/scss/breakpoints.scss';

._page {
	display: flex;
	flex-direction: column;
	gap: var(--space-4);
	width: 100%;
	max-width: 30rem;

	@include media-breakpoint-up(md) {
		max-width: 36rem;
	}

	p { margin: 0; }
}

._card {
	display: flex;
	flex-direction: column;
	gap: var(--space-3);
	padding: var(--space-4);

	@include media-breakpoint-up(md) {
		padding: var(--space-5);
	}
}

._head {
	display: flex;
	align-items: center;
	gap: var(--space-2);

	h2 {
		flex: 1;
		margin: 0;
		font-size: var(--text-lg);
		line-height: var(--leading-lg);
		font-weight: var(--weight-medium);
	}
}

._line {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: var(--space-3);
}

._pick {
	display: flex;
	align-items: flex-start;
	gap: var(--space-2);
	min-width: 0;
	cursor: pointer;

	input { flex-shrink: 0; margin-top: 3px; }
}

._pick_text {
	display: flex;
	flex-direction: column;
	min-width: 0;
}

._url { overflow-wrap: anywhere; }

._add {
	display: flex;
	gap: var(--space-2);

	input { flex: 1; min-width: 0; }
}

._facts {
	margin: 0;

	dd {
		margin: 0 0 var(--space-2);
		overflow-wrap: anywhere;
	}
}

._skel { height: 160px; }
</style>
