<template>
	<div class="_contacts">
		<div class="_tools">
			<label class="_search">
				<UiIcon name="search" :size="18" />
				<input v-model="search" type="search" autocomplete="off" placeholder="Search contacts" aria-label="Search contacts"
					data-test="contacts-search" />
				<button v-if="search" type="button" class="_clear" aria-label="Clear search" @click="search = ''">
					<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"
						aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
				</button>
			</label>
			<button type="button" class="_add" aria-label="Add contact" title="Add contact" data-test="contacts-add" @click="addContact">
				<UiIcon name="personAdd" :size="20" />
			</button>
		</div>
		<!-- After a reload: who the app came back as, under the search as the design places it. -->
		<IdentityReloadNotice />

		<div class="_scroll">
			<!-- A switch is under way: the list belongs to the identity being opened, shown once it is. -->
			<div v-if="switching" aria-hidden="true" data-test="contacts-switching">
				<div v-for="width in [110, 147, 184, 131, 168, 115]" :key="width" class="_row _skeleton">
					<span class="_sk-avatar"></span>
					<span class="_sk-lines"><span class="_sk-line" :style="{ width: `${width}px` }"></span><span class="_sk-line _short"></span></span>
				</div>
			</div>

			<template v-else>
				<template v-if="metInPerson.length">
					<div class="_group _met" data-test="contacts-group-met">
						<UiIcon name="shield" :size="14" />Met in person
					</div>
					<ContactRow v-for="contact in metInPerson" :key="contact.user_hash" :contact="contact"
						:selected="isSelected(contact.user_hash)" @open="select" />
				</template>

				<template v-if="notMet.length">
					<div class="_group" data-test="contacts-group-not-met">Handshake not done</div>
					<div class="_striped">
						<ContactRow v-for="contact in notMet" :key="contact.user_hash" :contact="contact"
							:selected="isSelected(contact.user_hash)" @open="select" />
					</div>
				</template>

				<div v-if="!listed.length" class="_empty" data-test="contacts-empty">
					<template v-if="search">
						<div class="_empty-title">No contacts match “{{ search }}”</div>
					</template>
					<template v-else>
						<div class="_empty-title">No contacts yet</div>
						<div class="_empty-text">Scan each other’s code when you meet, or add someone from Server.</div>
						<button type="button" class="_empty-add" @click="addContact"><UiIcon name="personAdd" :size="20" />Add contact</button>
					</template>
				</div>

				<!-- Hidden contacts stay reachable: listed apart, each opening its profile, where it can be shown again. -->
				<template v-if="hidden.length">
					<button type="button" class="_hidden-toggle" :aria-expanded="showHidden" data-test="contacts-hidden-toggle"
						@click="showHidden = !showHidden">
						{{ showHidden ? 'Hide' : 'Show' }} hidden contacts ({{ hidden.length }})
					</button>
					<template v-if="showHidden">
						<ContactRow v-for="contact in hidden" :key="contact.user_hash" :contact="contact" muted
							:selected="isSelected(contact.user_hash)" @open="(hash) => emit('profile', hash)" />
					</template>
				</template>
			</template>
		</div>
	</div>
</template>

<script setup>
import { computed, inject, ref } from 'vue';
import UiIcon from '@/components/ui/UiIcon.vue';
import ContactRow from '@/views/contacts/ContactRow.vue';
import IdentityReloadNotice from '@/components/identity/IdentityReloadNotice.vue';
import { userPQStore } from '@/store/userPQ.store';
import { useSwitchStatus } from '@/composables/useIdentitySwitcher';

const $userPQ = userPQStore();
const $mitt = inject('$mitt');
const { switching } = useSwitchStatus();

const { selected } = defineProps({
	selected: { type: Array, default: () => [] },
});

/** `select`: open the dialog with this contact; `profile`: open their profile (a hidden contact). */
const emit = defineEmits(['select', 'profile']);

const search = ref('');
const showHidden = ref(false);

const isSelected = (address) => selected.includes(address);
const select = (address) => emit('select', address);
const addContact = () => $mitt.emit('modal::open', { id: 'add_contact_handshake' });

const matches = (contact) => {
	const term = search.value.trim().toLowerCase();
	if (!term) return true;
	return [contact.name, contact.notes, contact.user_hash?.slice(2, 7)].some((value) => value && value.toLowerCase().includes(term));
};

const listed = computed(() => $userPQ.contacts.filter((contact) => !contact.hidden && matches(contact)));
const hidden = computed(() => $userPQ.contacts.filter((contact) => contact.hidden && matches(contact)));
// Grouped by the in-person handshake the contact flow records (userPQ.confirmContact): nothing else marks a contact as met.
const metInPerson = computed(() => listed.value.filter((contact) => contact.confirmed === true));
const notMet = computed(() => listed.value.filter((contact) => contact.confirmed !== true));
</script>

<style lang="scss" scoped>
._contacts {
	display: flex;
	flex: 1;
	flex-direction: column;
	min-height: 0;
}

._tools {
	display: flex;
	flex: none;
	gap: var(--space-2);
	padding: var(--space-1) var(--space-4) var(--space-2);
	background: var(--color-surface);

	@media (min-width: 768px) { background: var(--color-bg); }
}

._search {
	display: flex;
	flex: 1;
	align-items: center;
	gap: var(--space-2);
	min-width: 0;
	height: 40px;
	margin: 0;
	padding: 0 14px;
	border: 1px solid var(--color-border);
	border-radius: var(--radius-pill);
	background: var(--color-bg);
	color: var(--color-text-muted);

	&:focus-within { border-color: var(--color-accent); }

	input {
		flex: 1;
		min-width: 0;
		border: 0;
		outline: 0;
		background: transparent;
		color: var(--color-text);
		font-family: inherit;
		font-size: var(--text-base);

		&::-webkit-search-cancel-button { display: none; }
	}
}

._clear, ._add {
	display: inline-flex;
	flex: none;
	align-items: center;
	justify-content: center;
	padding: 0;
	cursor: pointer;

	&:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
}

._clear { width: 24px; height: 24px; border: 0; border-radius: 50%; background: transparent; color: var(--color-text-muted); }

._add {
	width: 40px;
	height: 40px;
	border: 1px solid var(--color-border);
	border-radius: 50%;
	background: var(--color-bg);
	color: var(--color-text);

	&:hover { border-color: var(--color-border-strong); }
}

._scroll {
	flex: 1;
	min-height: 0;
	overflow-y: auto;
	padding-bottom: var(--space-4);
	background: var(--color-bg);
}

._group {
	display: flex;
	align-items: center;
	gap: 6px;
	padding: var(--space-4) var(--space-4) var(--space-1);
	font-size: var(--text-xs);
	line-height: var(--leading-xs);
	font-weight: var(--weight-medium);
	letter-spacing: 0.06em;
	text-transform: uppercase;
	color: var(--color-text-muted);

	&._met { padding-top: var(--space-3); color: var(--color-accent); }
}

._striped {
	background: repeating-linear-gradient(135deg, #f6f4f7 0px, #f6f4f7 12px, #efecf1 12px, #efecf1 24px);
}

._row {
	display: flex;
	align-items: center;
	gap: var(--space-3);
	min-height: 88px;
	padding: var(--space-2) var(--space-4);
}

._sk-avatar { flex: none; width: 48px; height: 48px; border-radius: 50%; background: #ebe7ee; }
._sk-lines { display: flex; flex-direction: column; gap: var(--space-2); }
._sk-line { height: 14px; border-radius: var(--radius-xs); background: #ebe7ee; &._short { width: 60px; height: 12px; background: #f1eef3; } }

._empty {
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: var(--space-2);
	padding: var(--space-10) var(--space-6);
	text-align: center;
}

._empty-title { font-size: var(--text-base); line-height: var(--leading-base); font-weight: var(--weight-semibold); }
._empty-text { font-size: var(--text-sm); line-height: var(--leading-sm); color: var(--color-text-secondary); }

._empty-add {
	display: inline-flex;
	align-items: center;
	gap: var(--space-2);
	height: var(--control-h);
	margin-top: var(--space-2);
	padding: 0 var(--space-4);
	border: 0;
	border-radius: var(--radius-button);
	background: var(--color-ink);
	color: var(--color-text-on-dark);
	font-family: inherit;
	font-size: var(--text-base);
	font-weight: var(--weight-medium);
	cursor: pointer;
}

._hidden-toggle {
	display: block;
	margin: var(--space-3) var(--space-4) var(--space-1);
	padding: 0;
	border: 0;
	background: none;
	color: var(--color-text-secondary);
	font-family: inherit;
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
	text-decoration: underline;
	cursor: pointer;
}
</style>
