<template>
	<div v-if="contact" class="profile-page" data-test="profile-page">
		<header class="_bar">
			<button v-if="backVisible" type="button" class="_back" :aria-label="fromChat ? 'Back to chat' : 'Back'" data-test="profile-back" @click="goBack">
				<UiIcon name="back" :size="24" />
			</button>
			<h1 class="_bar-title">Profile</h1>
		</header>

		<main class="_main">
			<section class="_identity" aria-label="Identity">
				<!-- The photo opens the person's gallery; the strip under it lists the photos it holds. -->
				<button type="button" class="_photo" :aria-label="`Open ${displayName}’s photos`" data-test="profile-photo" @click="openGallery({ senderHash: contact.user_hash })">
					<span class="_img_wrap">
						<img v-if="avatarUrl" :src="avatarUrl" alt="" />
						<Avatar v-else :name="contact.user_hash" variant="bauhaus" :size="128" />
					</span>
				</button>
				<div v-if="gallery.length > 1" class="_strip">
					<button v-for="(entry, index) in gallery.slice(0, 5)" :key="entry.avatarId" type="button" class="_thumb" :class="{ _current: index === 0 }"
						:aria-label="`Photo ${index + 1} of ${gallery.length}`" @click="openGallery({ senderHash: contact.user_hash, avatarId: entry.avatarId })">
						<img v-if="thumbUrl(entry)" :src="thumbUrl(entry)" alt="" />
					</button>
				</div>
				<div v-if="gallery.length" class="_count" data-test="profile-photo-count">
					{{ gallery.length === 1 ? '1 photo' : `${gallery.length} photos` }} in {{ displayName }}’s gallery
				</div>

				<div class="_who">
					<span class="_name">{{ displayName }}</span>
					<span class="_id">[{{ shortCode }}]</span>
					<button v-if="isContact" type="button" class="_rename" aria-label="Rename contact" title="Rename" data-test="profile-rename" @click="rename">
						<i class="_icon_edit" aria-hidden="true"></i>
					</button>
				</div>

				<span v-if="confirmed" class="_met" data-test="profile-handshake">
					<UiIcon name="shield" :size="18" />Met in person<template v-if="confirmedOn"> · {{ confirmedOn }}</template>
				</span>
				<button v-else-if="isContact" type="button" class="_not-met" aria-label="Handshake not done. Scan to confirm" data-test="profile-handshake"
					@click="openHandshake">
					<UiIcon name="qr" :size="18" />Handshake not done<UiIcon name="chevronRight" :size="16" />
				</button>
				<span v-else class="_stranger" data-test="profile-handshake">Not in your contacts</span>
				<div v-if="contact.hidden" class="_hidden-note" data-test="profile-hidden">Hidden in your list of contacts</div>
			</section>

			<div class="_actions">
				<button type="button" class="_action" data-test="profile-chat" @click="goToChat"><UiIcon name="chat" :size="22" /><span>Chat</span></button>
				<!-- No flow adds a person to a room on this version: shown, and said to be unavailable. -->
				<button type="button" class="_action" aria-disabled="true" disabled title="Adding to a room is not available yet"
					data-test="profile-add-to-room"><UiIcon name="rooms" :size="22" /><span>Add to room</span></button>
				<button v-if="isContact" type="button" class="_action" data-test="profile-hide" @click="toggleHidden">
					<UiIcon :name="contact.hidden ? 'show' : 'hide'" :size="22" /><span>{{ contact.hidden ? 'Show' : 'Hide' }}</span>
				</button>
				<button v-else type="button" class="_action" :disabled="!!adding" data-test="profile-add" @click="addToContacts">
					<UiIcon name="personAdd" :size="22" /><span>Add</span>
				</button>
			</div>

			<section v-if="isContact" class="_card">
				<label class="_note">
					<span class="_note-label">Private note · only you see this</span>
					<textarea v-model="note" rows="2" :maxlength="MAX_NOTES_LENGTH" placeholder="Add a note" data-test="profile-note" @blur="saveNote"></textarea>
				</label>
			</section>

			<section v-if="isContact" class="_card" data-test="profile-access">
				<ContactStorageAccess :user-hash="contact.user_hash" :confirmed="confirmed" :name="displayName" @handshake="openHandshake" />
			</section>
		</main>

		<GalleryViewer v-if="viewer.index.value !== null && viewer.frames.value.length" :frames="viewer.frames.value"
			:index="viewer.index.value" count-join="of" @update:index="viewer.show" @close="viewer.close" />
	</div>
</template>

<script setup>
import { onMounted, inject, computed, ref, watch } from 'vue';
import Avatar from 'vue-boring-avatars';
import { userPQStore } from '@/store/userPQ.store';
import { useAvatarsStore } from '@/store/avatars.store';
import ContactStorageAccess from '@/components/ContactStorageAccess.vue';
import GalleryViewer from '@/components/GalleryViewer.vue';
import UiIcon from '@/components/ui/UiIcon.vue';
import { usePeerGallery } from '@/composables/usePeerGallery';
import { useAddContact } from '@/composables/useAddContact';
import { useBreakpoint } from '@/composables/useBreakpoint';
import { useMenu } from '@/composables/useMenu';
import { MAX_NAME_LENGTH, MAX_NOTES_LENGTH } from '@/lib/profileFields';

const $userPQ = userPQStore();
const $avatars = useAvatarsStore();
const $swal = inject('$swal');
const $route = inject('$route');
const $router = inject('$router');
const $swalModal = inject('$swalModal');
const $mitt = inject('$mitt');
const $breakpoint = useBreakpoint();
const { open: openMenu } = useMenu();
const { adding, addContact } = useAddContact();

onMounted(async () => {
	if (!contact.value) {
		return $router.push({ name: 'account_info' });
	}
});

const contact = computed(() => {
	let c = $userPQ.contacts.find((e) => e.user_hash === $route.params.address);
	if (!c) {
		c = $userPQ.getUserByHash($route.params.address);
	}
	return c;
});

const isContact = computed(() => !!$userPQ.contacts.find((e) => e.user_hash === $route.params.address));
// Met in person: what the QR handshake recorded on the stored contact, nothing else.
const confirmed = computed(() => isContact.value && contact.value?.confirmed === true);
const shortCode = computed(() => contact.value?.user_hash?.slice(2, 7) ?? '');
const displayName = computed(() => contact.value?.name || shortCode.value);

const confirmedOn = computed(() => {
	const at = contact.value?.confirmedAt;
	if (!confirmed.value || typeof at !== 'number') return '';
	const date = new Date(at * 1000);
	const sameYear = date.getFullYear() === new Date().getFullYear();
	return date.toLocaleDateString('en-GB', sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' });
});

const { avatarUrl, viewer, openGallery, peerGallery } = usePeerGallery({ peerHash: computed(() => contact.value?.user_hash ?? null) });
const gallery = computed(() => peerGallery?.value ?? []);
const thumbUrl = (entry) => $avatars.photoUrl(entry.photo, contact.value?.user_hash) || '';

// Opened from a dialog's header (query `from=chat`), Back returns to that dialog; otherwise to the list beside it.
const fromChat = computed(() => $route.query?.from === 'chat');
const backVisible = computed(() => fromChat.value || $breakpoint.lt('md'));
const goBack = () => {
	if (fromChat.value) $router.push({ name: 'chat', params: { address: contact.value.user_hash } });
	else openMenu();
};

const goToChat = () => {
	$router.push({ name: 'chat', params: { address: contact.value.user_hash } });
};

const openHandshake = () => $mitt.emit('modal::open', { id: 'add_contact_handshake' });

const addToContacts = () => addContact(contact.value.user_hash, contact.value.name || '');

const note = ref('');
watch(() => contact.value?.notes, (value) => { note.value = value ?? ''; }, { immediate: true });

async function updateContact(fields) {
	await $userPQ.saveContact(contact.value.user_hash, { ...contact.value, ...fields });
}

const saveNote = async () => {
	const next = note.value.slice(0, MAX_NOTES_LENGTH);
	if (!isContact.value || next === (contact.value.notes ?? '')) return;
	try {
		await updateContact({ notes: next });
	} catch (e) {
		note.value = contact.value.notes ?? '';
		$swal.fire({ icon: 'error', title: 'The note was not saved', text: e?.message ?? String(e) });
	}
};

const rename = async () => {
	const { isConfirmed, value } = await $swal.fire({
		title: 'Rename contact', input: 'text', inputValue: contact.value.name || '',
		inputAttributes: { maxlength: String(MAX_NAME_LENGTH) },
		showConfirmButton: true, showCancelButton: true, confirmButtonText: 'Rename',
	});
	const name = typeof value === 'string' ? value.trim().slice(0, MAX_NAME_LENGTH) : '';
	if (!isConfirmed || !name || name === contact.value.name) return;
	try {
		await updateContact({ name });
	} catch (e) {
		$swal.fire({ icon: 'error', title: 'The contact was not renamed', text: e?.message ?? String(e) });
	}
};

const listedContacts = computed(() => {
	return $userPQ.contacts.filter((contact) => !contact.hidden);
});

const toggleHidden = async () => {
	let hide;
	if (!contact.value.hidden) {
		if (!(await $swalModal.value.open({ id: 'delete_contact' }))) return;
		hide = true;
	}

	await $userPQ.saveContact(contact.value.user_hash, {
		...contact.value,
		hidden: !contact.value.hidden
	});

	if (hide) {
		if (listedContacts.value.length) {
			$router.push({ name: 'contact', params: { address: listedContacts.value[0].user_hash } });
		} else {
			if (window.history.length > 1) {
				$router.go(-1);
			} else {
				$router.push({ name: 'home' });
			}
		}
	}
};
</script>

<style lang="scss" scoped>
@import '@/scss/variables.scss';
@import '@/scss/breakpoints.scss';

.profile-page {
	display: flex;
	flex-direction: column;
	width: 100%;
	height: 100%;
	overflow-y: auto;
	background: var(--color-surface);
	color: var(--color-text);
}

._bar {
	display: flex;
	flex: none;
	align-items: center;
	gap: var(--space-2);
	min-height: 60px;
	padding: var(--space-2) var(--space-3);

	@include media-breakpoint-up(md) { padding: var(--space-3) var(--space-6); }
}

._back {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	width: 44px;
	height: 44px;
	padding: 0;
	border: 0;
	border-radius: 50%;
	background: transparent;
	color: var(--color-text);
	cursor: pointer;

	&:hover { background: rgba(28, 23, 32, 0.06); }
	&:focus-visible { outline: 2px solid var(--color-accent); outline-offset: -2px; }
}

._bar-title {
	margin: 0;
	font-size: var(--text-xl);
	line-height: var(--leading-xl);
	font-weight: var(--weight-semibold);
}

._main {
	display: flex;
	flex-direction: column;
	gap: var(--space-3);
	width: 100%;
	max-width: 480px;
	margin: 0 auto;
	padding: 0 var(--space-4) var(--space-4);
}

._identity {
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 10px;
	padding-top: var(--space-1);
	text-align: center;
}

._photo {
	padding: 0;
	border: 0;
	border-radius: 50%;
	background: transparent;
	cursor: pointer;

	&:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 4px; }
}

._img_wrap {
	display: inline-flex;
	width: 128px;
	height: 128px;
	overflow: hidden;
	border-radius: 50%;
	background: var(--color-border);

	img, :deep(svg) { width: 100%; height: 100%; object-fit: cover; }
}

._strip { display: flex; gap: 10px; }

._thumb {
	width: 44px;
	height: 44px;
	padding: 0;
	overflow: hidden;
	border: 0;
	border-radius: 50%;
	background: var(--color-border);
	cursor: pointer;

	&._current { box-shadow: 0 0 0 2px var(--color-bg), 0 0 0 4px var(--color-accent); }
	&:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 4px; }
	img { width: 100%; height: 100%; object-fit: cover; }
}

._count {
	font-size: var(--text-xs);
	line-height: var(--leading-xs);
	color: var(--color-text-muted);
}

._who {
	display: flex;
	align-items: baseline;
	justify-content: center;
	gap: var(--space-2);
	max-width: 100%;
	margin-top: var(--space-1);
}

._name {
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	font-size: var(--text-xl);
	line-height: var(--leading-xl);
	font-weight: var(--weight-semibold);
}

._id {
	flex: none;
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
	color: var(--color-text-muted);
}

._rename {
	align-self: center;
	display: inline-flex;
	flex: none;
	align-items: center;
	justify-content: center;
	width: 32px;
	height: 32px;
	padding: 0;
	border: 0;
	border-radius: 50%;
	background: transparent;
	cursor: pointer;

	i { width: 18px; height: 18px; background-color: var(--color-text-muted); }
	&:hover { background: rgba(28, 23, 32, 0.06); }
	&:focus-visible { outline: 2px solid var(--color-accent); }
}

._met, ._not-met, ._stranger {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	height: 28px;
	padding: 0 10px;
	border-radius: var(--radius-pill);
	font-size: var(--text-sm);
	line-height: var(--leading-sm);
	font-weight: var(--weight-medium);
}

._met {
	background: var(--color-accent-tint);
	color: var(--color-accent-dark);

	:deep(svg) { color: var(--color-accent); }
}

._not-met {
	padding-right: var(--space-2);
	border: 0;
	background: var(--color-danger-bg);
	color: var(--color-danger);
	font-family: inherit;
	cursor: pointer;

	&:focus-visible { outline: 2px solid var(--color-danger); outline-offset: 2px; }
}

._stranger { background: var(--color-bg); color: var(--color-text-secondary); box-shadow: var(--shadow-sm); }

._hidden-note { font-size: var(--text-sm); line-height: var(--leading-sm); color: var(--color-danger); }

._actions { display: flex; gap: var(--space-2); }

._action {
	display: flex;
	flex: 1;
	flex-direction: column;
	align-items: center;
	gap: 6px;
	padding: 10px 0;
	border: 0;
	border-radius: var(--radius-card);
	background: var(--color-bg);
	box-shadow: var(--shadow-sm);
	color: var(--color-text);
	font-family: inherit;
	font-size: var(--text-xs);
	line-height: var(--leading-xs);
	cursor: pointer;

	&:hover:not(:disabled) { background: #fbfafc; }
	&:disabled { color: var(--color-text-muted); cursor: not-allowed; :deep(svg) { opacity: 0.5; } }
	&:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
}

._card {
	padding: 14px var(--space-4);
	border-radius: var(--radius-card);
	background: var(--color-bg);
	box-shadow: var(--shadow-sm);
}

._note {
	display: flex;
	flex-direction: column;
	gap: var(--space-1);
	margin: 0;

	textarea {
		resize: none;
		padding: var(--space-2) var(--space-3);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-input);
		color: var(--color-text);
		font-family: inherit;
		font-size: var(--text-base);
		line-height: var(--leading-base);

		&:focus { border-color: var(--color-accent); outline: 0; }
	}
}

._note-label {
	font-size: var(--text-xs);
	line-height: var(--leading-xs);
	color: var(--color-text-secondary);
}
</style>
