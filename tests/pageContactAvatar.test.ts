// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { reactive, h, type Component } from 'vue';
import { setActivePinia, createPinia } from 'pinia';

const ME = 'u_' + 'a'.repeat(128);
const PEER = 'u_' + 'b'.repeat(128);
const UUID = '0b7e3a52-9c1d-4f6e-8a2b-3c4d5e6f7a8b';
const KEY = 'K'.repeat(42) + 'w';

type Photo = { kind: 'image'; fileId: string; thumbHashB64: string; mimeType: string };
type Entry = { avatarId: string; photo: Photo };
type Check = { peer: string; force?: boolean; fresh?: boolean; resolve: (value: unknown) => void };
type Follow = { peer: string; grant: unknown; onChange: () => void; stopped: boolean };

const checks: Check[] = [];
const follows: Follow[] = [];
const fullSize = reactive(new Set<string>());
let user: Record<string, unknown>;

vi.mock('@/store/userPQ.store', () => ({ userPQStore: () => user }));
vi.mock('@/lib/avatars/peerGallery', () => ({
	isDisplayable: (state: { state: string }) => ['gallery', 'empty', 'deleted'].includes(state.state),
}));
vi.mock('@/store/avatars.store', () => ({
	useAvatarsStore: () => ({
		photoUrl: (photo: Photo) => (fullSize.has(photo.fileId) ? `full:${photo.fileId}` : ''),
		peerAvatarSrc: (_peer: string, { fallback }: { fallback?: { id: string } } = {}) => (fallback ? `thumb96:${fallback.id}` : ''),
		peerAvatarPhoto: () => null,
		ownGallery: [],
		checkPeerGallery: (peer: string, opts: object) => new Promise((resolve) => { checks.push({ peer, ...opts, resolve }); }),
		followPeer: (peer: string, grant: unknown, onChange: () => void) => {
			const follow = { peer, grant, onChange, stopped: false };
			follows.push(follow);
			return () => { follow.stopped = true; };
		},
	}),
}));

const { default: PageContact } = await import('@/views/contacts/Page_Contact.vue');
const { INITIAL_CHECK_DELAY_MS, FOLLOW_DEBOUNCE_MS } = await import('@/composables/usePeerGallery');

const id = (c: string) => c.repeat(32);
const photo = (n: number): Photo => ({ kind: 'image', fileId: `f_${n}`, thumbHashB64: '', mimeType: 'image/jpeg' });
const entry = (c: string, n: number): Entry => ({ avatarId: id(c), photo: photo(n) });
const grant = { ownerHash: PEER, galleryUuid: UUID, galleryKeyB64: KEY };
const answerGallery = (check: Check, ...entries: Entry[]) => check.resolve({ grant, state: { state: 'gallery', entries } });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const slotStub = (name: string): Component => ({ name, setup: (_p, { slots }) => () => h('div', [slots.header?.(), slots.content?.()]) });

let router = { push: vi.fn(), go: vi.fn() };
let mitt = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
const mountPage = (query: Record<string, string> = {}) => mount(PageContact, {
	attachTo: document.body,
	global: {
		provide: {
			$swal: { fire: vi.fn() },
			$route: { params: { address: PEER }, query },
			$router: router,
			$swalModal: { value: { open: vi.fn() } },
			$mitt: mitt,
		},
		mocks: { $filters: { txHashShort: (v: string) => v.slice(0, 8) }, $mitt: { emit: vi.fn() } },
		directives: { tooltip: {} },
		stubs: { FullContentBlock: slotStub('FullContentBlock'), ContactStorageAccess: true },
	},
});

const avatarImg = (w: ReturnType<typeof mountPage>) => w.find('._img_wrap img');

beforeEach(() => {
	setActivePinia(createPinia());
	router = { push: vi.fn(), go: vi.fn() };
	mitt = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
	checks.length = 0;
	follows.length = 0;
	fullSize.clear();
	user = reactive({
		currentUserHash: ME,
		contacts: [{ user_hash: PEER, name: 'Peer', notes: '', avatar: { id: id('z') } }],
		contactsMap: { [PEER]: { user_hash: PEER, avatar: { id: id('z') } } },
		getUserByHash: () => null,
	});
});

describe('Page_Contact: the contact\'s photo', () => {
	it('draws the current photo at full size, the 96px thumbnail only while it loads', async () => {
		const w = mountPage();
		await flushPromises();
		expect(avatarImg(w).attributes('src')).toBe(`thumb96:${id('z')}`);
		await wait(INITIAL_CHECK_DELAY_MS + 10);
		answerGallery(checks[0], entry('a', 1));
		await flushPromises();
		expect(avatarImg(w).attributes('src')).toBe(`thumb96:${id('z')}`);
		fullSize.add('f_1');
		await flushPromises();
		expect(avatarImg(w).attributes('src')).toBe('full:f_1');
		w.unmount();
	});

	it('a tap on the photo opens the gallery viewer on all the peer\'s photos', async () => {
		fullSize.add('f_1');
		fullSize.add('f_2');
		const w = mountPage();
		await wait(INITIAL_CHECK_DELAY_MS + 10);
		answerGallery(checks[0], entry('b', 2), entry('a', 1));
		await flushPromises();
		expect(document.querySelector('.lightbox-count')).toBeNull();
		await avatarImg(w).trigger('click');
		expect(checks[1]).toMatchObject({ peer: PEER, force: true, fresh: true });
		answerGallery(checks[1], entry('b', 2), entry('a', 1));
		await flushPromises();
		expect(document.querySelector('.lightbox-count')?.textContent?.trim()).toBe('1 of 2');
		w.unmount();
	});

	it('a grant arriving in the dialog, then a gallery change, update the photo without a reload', async () => {
		fullSize.add('f_1');
		fullSize.add('f_2');
		const w = mountPage();
		await wait(INITIAL_CHECK_DELAY_MS + 10);
		checks[0].resolve(null);
		await flushPromises();
		expect(follows.map((f) => f.grant)).toEqual([null]);
		follows[0].onChange();
		await wait(FOLLOW_DEBOUNCE_MS + 10);
		answerGallery(checks[1], entry('a', 1));
		await flushPromises();
		expect(avatarImg(w).attributes('src')).toBe('full:f_1');
		expect(follows[1]).toMatchObject({ grant, stopped: false });
		follows[1].onChange();
		await wait(FOLLOW_DEBOUNCE_MS + 10);
		answerGallery(checks[2], entry('b', 2), entry('a', 1));
		await flushPromises();
		expect(avatarImg(w).attributes('src')).toBe('full:f_2');
		w.unmount();
		expect(follows[1].stopped).toBe(true);
	});
});

describe('Page_Contact: the profile around the photo', () => {
	const contactWith = (fields: Record<string, unknown>) => {
		(user.contacts as Record<string, unknown>[])[0] = { user_hash: PEER, name: 'Peer', notes: '', ...fields };
	};

	it('opened from a dialog\'s header, leads back to that dialog', async () => {
		const w = mountPage({ from: 'chat' });
		const back = w.get('[data-test="profile-back"]');
		expect(back.attributes('aria-label')).toBe('Back to chat');
		await back.trigger('click');
		expect(router.push).toHaveBeenCalledWith({ name: 'chat', params: { address: PEER } });
		w.unmount();
	});

	it('shows a handshake done in person with its date, and offers no handshake then', () => {
		contactWith({ confirmed: true, confirmedAt: Date.UTC(2026, 10, 12, 12) / 1000 });
		const w = mountPage();
		const label = w.get('[data-test="profile-handshake"]');
		expect(label.element.tagName).toBe('SPAN');
		expect(label.text()).toMatch(/^Met in person · 12 Nov/);
		w.unmount();
	});

	it('for a contact saved without the handshake, offers the in-person scan', async () => {
		const w = mountPage();
		const cta = w.get('[data-test="profile-handshake"]');
		expect(cta.text()).toBe('Handshake not done');
		await cta.trigger('click');
		expect(mitt.emit).toHaveBeenCalledWith('modal::open', { id: 'add_contact_handshake' });
		w.unmount();
	});

	it('shows Add to room as unavailable: no flow adds a person to a room', () => {
		const w = mountPage();
		expect(w.get('[data-test="profile-add-to-room"]').attributes('disabled')).toBeDefined();
		w.unmount();
	});
});
