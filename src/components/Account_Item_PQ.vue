<template>
  <div class="_account" ref="root">
    <div class="_avatar">
      <!-- A row that is not a person (Notes, a note) shows its icon in the circle. -->
      <span v-if="icon" class="_avatar_icon"><i :class="`_icon_${icon}`"></i></span>
      <template v-else>
        <Avatar :name="acc.user_hash" variant="bauhaus" v-if="acc.user_hash && !avatarSrc" />
        <img loading="lazy" :src="avatarSrc" v-if="avatarSrc" @error="(event) => (event.target.src = defaultAvatar)" />
      </template>
    </div>
    <div class="_info">
      <div class="d-flex">
        <div class="_name _checking" v-if="checking">…</div>
        <div class="_name" v-else-if="acc.name">
          <span v-if="acc.highlightedName" v-html="acc.highlightedName"></span>

          <span v-else>{{ acc.name }}</span>
        </div>
        <div class="_pubk" v-if="shortCode">[{{ shortCode }}]</div>
      </div>

        <div class="_notes" v-if="acc.notes">
          <span v-if="acc.highlightedNotes" v-html="acc.highlightedNotes"></span>
          <span v-else>{{ acc.notes }}</span>
        </div>
    </div>
  </div>
</template>

<style lang="scss" scoped>
@import '@/scss/variables.scss';
@import '@/scss/breakpoints.scss';

._account {
  display: flex;
  align-items: center;

  ._avatar {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 2.5rem;
    width: 2.5rem;
    border-radius: 50%;
    overflow: hidden;
    margin-right: 0.6rem;
    flex-shrink: 0; // Prevents shrinking when text overflows

    ._avatar_icon {
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      height: 100%;
      background: var(--color-accent-tint);

      i { width: 1.25rem; height: 1.25rem; background-color: var(--color-accent); }
    }

    img,
    svg {
      height: 100%;
      width: 100%;
      border-radius: 30rem;
      object-fit: cover;
    }
  }

  ._info {
    flex-grow: 1; // Allows it to expand within the container
    min-width: 0; // Ensures text truncation works

    ._name._checking {
      color: var(--color-text-muted);
    }

    ._name {
      font-weight: 500;
      font-size: 0.9rem;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 100%; // Ensures truncation works properly
      display: block; // Ensures proper alignment
    }

    ._pubk {
      font-weight: 400;
      font-size: 0.9rem;
      color: $grey_dark;
      margin-left: 0.4rem;
    }

    ._notes {
      color: $grey_dark2;
      font-size: 0.85rem;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 100%; // Ensures truncation works properly
      display: block; // Ensures proper alignment
    }
  }
}
</style>

<script setup>
import { userPQStore } from '@/store/userPQ.store';


import Avatar from 'vue-boring-avatars';
import { computed, ref, onMounted, onBeforeUnmount, watchEffect } from 'vue';
import { useAvatarsStore } from '@/store/avatars.store';

const defaultAvatar = '/img/profile.webp';
const $userPQ = userPQStore();
const $avatars = useAvatarsStore();

const { account, icon, verify } = defineProps({
  account: { type: Object },
  /** An icon name (icons.scss) shown instead of a person's picture. */
  icon: { type: String, default: '' },
  /** A directory card: its name shows once the card is verified, checked when on screen. */
  verify: { type: Boolean, default: false },
});

const acc = computed(() => account);

const root = ref(null);
const onScreen = ref(typeof IntersectionObserver === 'undefined');
let observer = null;
onMounted(() => {
  if (onScreen.value || !root.value) return;
  observer = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    onScreen.value = true;
    observer?.disconnect();
    observer = null;
  });
  observer.observe(root.value);
});
onBeforeUnmount(() => observer?.disconnect());
const checking = computed(() => verify && !$userPQ.cardShown(acc.value));
watchEffect(() => {
  if (checking.value && onScreen.value && acc.value?.user_hash) $userPQ.checkCardsSoon(acc.value.user_hash);
});

// A local account keeps its picture as a data URL. A list of network cards
// carries no photos: a contact's comes from the cache its dialog left next to
// the contact.
const avatarSrc = computed(() => {
  if (typeof acc.value?.avatar === 'string') return acc.value.avatar;
  const hash = acc.value?.user_hash;
  return $avatars.peerAvatarSrc(hash, { fetch: onScreen.value, fallback: acc.value?.avatar ?? $userPQ.contactsMap?.[hash]?.avatar });
});

const shortCode = computed(() => {
  if (acc.value.user_hash) return acc.value.user_hash.slice(2, 7);
});
</script>