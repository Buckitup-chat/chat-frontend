<template>
	<!-- One card on the server. Its name shows once the card is verified, checked when the row comes on screen;
	     nothing here says anyone was met in person. -->
	<div class="server-row" :class="{ _selected: selected }" data-test="server-row" :data-user-hash="user.user_hash">
		<button type="button" class="_open" :aria-label="verified ? `Open chat with ${name}` : 'Open chat, card not verified yet'"
			:aria-current="selected ? 'true' : undefined" data-test="server-row-open" @click="emit('open', user.user_hash)">
			<PeerAvatar :user-hash="user.user_hash" :size="40" @visible="check" />
			<span class="_text">
				<span class="_name" :class="{ _checking: !verified }">{{ verified ? name : '…' }}</span>
				<span class="_id">{{ shortCode }}</span>
			</span>
		</button>
		<span v-if="transferring" class="_transfer" data-test="server-row-transfer" title="Transfer in progress">Transfer</span>
		<button v-if="checkpointAlert" type="button" class="_checkpoint" aria-label="Open checkpoint comparison"
			title="Changed since the checkpoint you signed" data-test="server-row-checkpoint" @click="emit('checkpoint', user.user_hash)">
			<span></span>
		</button>
		<span v-if="contact" class="_in" data-test="server-row-contact">In contacts</span>
		<button v-else type="button" class="_add" :disabled="!verified || adding" :aria-label="verified ? `Add ${name} to contacts` : 'Add to contacts, card not verified yet'"
			data-test="server-row-add" @click="emit('add', user)">
			<UiIcon name="personAdd" :size="20" />
		</button>
	</div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import PeerAvatar from '@/components/PeerAvatar.vue';
import UiIcon from '@/components/ui/UiIcon.vue';
import { userPQStore } from '@/store/userPQ.store';

interface CardLike {
	user_hash: string;
	name?: string;
}

const props = defineProps<{
	user: CardLike; selected?: boolean; contact?: boolean; adding?: boolean;
	transferring?: boolean; checkpointAlert?: boolean;
}>();
const emit = defineEmits<{ open: [userHash: string]; add: [user: CardLike]; checkpoint: [userHash: string] }>();

const $userPQ = userPQStore() as unknown as { cardShown: (card: CardLike) => boolean; checkCardsSoon: (userHash: string) => void };

const verified = computed(() => $userPQ.cardShown(props.user));
const shortCode = computed(() => props.user.user_hash.slice(2, 7));
const name = computed(() => props.user.name || shortCode.value);

// Lazy verification: a card is checked the first time its row is on screen, never the whole directory up front.
const check = () => {
	if (!verified.value) $userPQ.checkCardsSoon(props.user.user_hash);
};
</script>

<style lang="scss" scoped>
.server-row {
	display: flex;
	align-items: center;
	gap: var(--space-3);
	min-height: 64px;
	padding: var(--space-1) var(--space-4);

	&._selected { background: var(--color-accent-tint); }
}

._open {
	display: flex;
	flex: 1;
	align-items: center;
	gap: var(--space-3);
	min-width: 0;
	padding: 0;
	border: 0;
	background: transparent;
	color: var(--color-text);
	text-align: left;
	font-family: inherit;
	cursor: pointer;

	&:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; border-radius: var(--radius-xs); }
}

._text {
	display: flex;
	flex: 1;
	align-items: baseline;
	gap: var(--space-2);
	min-width: 0;
}

._name {
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: var(--text-base);
	line-height: var(--leading-base);

	&._checking { color: var(--color-text-muted); }
}

._id {
	flex: none;
	font-family: var(--font-mono);
	font-size: var(--text-xs);
	line-height: var(--leading-xs);
	color: var(--color-text-muted);
}

._add {
	display: inline-flex;
	flex: none;
	align-items: center;
	justify-content: center;
	width: 40px;
	height: 40px;
	padding: 0;
	border: 1px solid var(--color-border);
	border-radius: var(--radius-input);
	background: var(--color-bg);
	color: var(--color-text);
	cursor: pointer;

	&:hover:not(:disabled) { border-color: var(--color-border-strong); }
	&:disabled { opacity: 0.4; cursor: default; }
	&:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
}

._in {
	flex: none;
	font-size: var(--text-xs);
	line-height: var(--leading-xs);
	color: var(--color-text-muted);
}

._transfer {
	flex: none;
	color: var(--color-accent);
	font-size: var(--text-xs);
}

._checkpoint {
	display: grid;
	flex: none;
	place-items: center;
	width: 32px;
	height: 40px;
	border: 0;
	border-radius: var(--radius-input);
	background: transparent;
	cursor: pointer;

	span {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--color-accent);
	}

	&:focus-visible { outline: 2px solid var(--color-accent); outline-offset: -2px; }
}
</style>
