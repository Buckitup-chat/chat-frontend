// @vitest-environment jsdom
// The identities design's screens: where a dialog or profile leads back to, how a dialog says who its
// peer is to this account, how Contacts groups by the in-person handshake, and how Server lists cards.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { reactive } from 'vue';

vi.mock('vue-boring-avatars', () => ({ default: { props: ['name', 'size'], template: '<svg :width="size" />' } }));

let user: Record<string, unknown>;
vi.mock('@/store/userPQ.store', () => ({ userPQStore: () => user }));
vi.mock('@/store/dialogs.store', () => ({
	useDialogsStore: () => ({ alertingPeers: new Set(), checkpointAlerts: new Map(), scanCheckpointAlerts: vi.fn() }),
}));
vi.mock('@/store/transfers.store', () => ({ useTransfersStore: () => ({ transferPeers: new Set() }) }));
vi.mock('@/composables/useIdentitySwitcher', async () => {
	const { ref } = await import('vue');
	return { useSwitchStatus: () => ({ switching: ref(false) }) };
});
vi.mock('@/components/identity/IdentityReloadNotice.vue', () => ({ default: { template: '<div data-test="reload-notice-slot" />' } }));
vi.mock('@/lib/data/noteDialogs', () => ({ isNoteIdentity: () => false, onNoteIdentitiesChange: () => () => {} }));
vi.mock('@/store/avatars.store', () => ({
	useAvatarsStore: () => ({ peerAvatarSrc: () => '', photoUrl: () => '', peerAvatarPhoto: () => null }),
}));

const { sectionOf, tabOf } = await import('@/views/menu/sections');
const { default: ChatWindow } = await import('@/components/chat/ChatWindow.vue');
const { default: ContactsList } = await import('@/views/contacts/Contacts_List.vue');
const { default: UsersList } = await import('@/views/users/Users_List.vue');
const { default: MenuUsers } = await import('@/views/menu/views/Menu_Users.vue');

const ME = 'u_' + 'a'.repeat(128);
const PEER = 'u_' + 'b'.repeat(128);
const hash = (c: string) => 'u_' + c.repeat(128);

beforeEach(() => {
	user = reactive({
		currentUserHash: ME,
		contacts: [],
		contactsMap: {},
		allNetworkUsers: [],
		userCardsFallback: false,
		cardShown: () => true,
		checkCardsSoon: vi.fn(),
		saveContact: vi.fn(async () => ({ status: 'synced' })),
	});
});

describe('the section a dialog or a profile belongs to', () => {
	it('keeps the list it was opened from, and lights that list\'s tab', () => {
		expect(sectionOf('contact', 'users')).toBe('users');
		expect(tabOf(sectionOf('contact', 'users'))).toBe('server');
		expect(sectionOf('chat', 'contacts')).toBe('contacts');
		expect(sectionOf('chat', 'users')).toBe('users');
	});

	it('falls back to Contacts when opened directly or from a list that holds no people', () => {
		expect(sectionOf('chat', null)).toBe('contacts');
		expect(sectionOf('contact', 'rooms')).toBe('contacts');
		expect(sectionOf('contact', 'account')).toBe('contacts');
	});

	it('shows one Server section, with Notes under Account', () => {
		expect(sectionOf('users', null)).toBe('users');
		expect(tabOf('users')).toBe('server');
		expect(sectionOf('chats', 'contacts')).toBeNull();
		expect(sectionOf('note', 'contacts')).toBe('notes');
		expect(tabOf('notes')).toBe('account');
	});
});

describe('a person\'s dialog header', () => {
	const render = (props: Record<string, unknown> = {}) => mount(ChatWindow, {
		props: { title: 'Mark', myHash: ME, peerHash: PEER, messages: [], reactions: {}, peerShortId: 'bbbbb', ...props },
	});

	it('for a contact met in person: says so, with no handshake warning', () => {
		const w = render({ peerStatus: 'confirmed' });
		expect(w.get('[data-test="peer-status"]').text()).toBe('Met in person');
		expect(w.find('[data-test="handshake-notice"]').exists()).toBe(false);
		expect(w.find('[data-test="peer-handshake"]').exists()).toBe(false);
		expect(w.find('[data-test="peer-add"]').exists()).toBe(false);
	});

	it('for a saved contact without the handshake: warns, and offers the handshake, not an Add', async () => {
		const w = render({ peerStatus: 'contact' });
		expect(w.get('[data-test="handshake-notice"]').text()).toBe('The counterparty is not confirmed by a handshake');
		expect(w.find('[data-test="peer-add"]').exists()).toBe(false);
		await w.get('[data-test="peer-handshake"]').trigger('click');
		expect(w.emitted('confirmHandshake')).toHaveLength(1);
		expect(w.emitted('addContact')).toBeUndefined();
	});

	it('for this server’s alert bot: says what it is, and asks for no handshake', () => {
		const w = render({ peerStatus: 'stranger', title: 'KeyWitnessBot_x', serverAlerts: true });
		expect(w.get('[data-test="peer-status"]').text()).toBe('Recovery alerts from your server');
		for (const part of ['handshake-notice', 'peer-add']) expect(w.find(`[data-test="${part}"]`).exists(), part).toBe(false);
	});

	it('for a bot that only has the name: the same as for anyone', () => {
		const w = render({ peerStatus: 'stranger', title: 'KeyWitnessBot_x' });
		expect(w.get('[data-test="peer-status"]').text()).toBe('Not in your contacts');
	});

	it('for someone outside the contacts: says so, and Add adds without confirming', async () => {
		const w = render({ peerStatus: 'stranger' });
		expect(w.get('[data-test="peer-status"]').text()).toBe('Not in your contacts');
		expect(w.find('[data-test="handshake-notice"]').exists()).toBe(true);
		await w.get('[data-test="peer-add"]').trigger('click');
		expect(w.emitted('addContact')).toHaveLength(1);
		expect(w.emitted('confirmHandshake')).toBeUndefined();
	});

	it('opens the peer\'s profile from their name, and shows their short ID', async () => {
		const w = render({ peerStatus: 'confirmed' });
		expect(w.get('[data-test="peer-short-id"]').text()).toBe('[bbbbb]');
		await w.get('[data-test="peer-profile"]').trigger('click');
		expect(w.emitted('openProfile')).toHaveLength(1);
	});

	it('is left to rooms and notes, which keep their own header', () => {
		expect(render({ peerStatus: null }).find('[data-test="peer-header"]').exists()).toBe(false);
		expect(render({ peerStatus: 'confirmed', peerHash: '' }).find('[data-test="peer-header"]').exists()).toBe(false);
	});
});

describe('Contacts', () => {
	const render = () => mount(ContactsList, { global: { provide: { $mitt: { emit: vi.fn() } } } });

	it('groups the visible contacts by the in-person handshake, and leaves hidden ones out of the groups', () => {
		user.contacts = [
			{ user_hash: hash('1'), name: 'Iana', confirmed: true, confirmedAt: 1 },
			{ user_hash: hash('2'), name: 'Mark' },
			{ user_hash: hash('3'), name: 'Hidden', confirmed: true, hidden: true },
		];
		const w = render();
		const met = w.get('[data-test="contacts-group-met"]');
		const rows = w.findAll('[data-test="contact-row"]').map((r) => r.attributes('aria-label'));
		expect(met.text()).toBe('Met in person');
		expect(w.get('[data-test="contacts-group-not-met"]').text()).toBe('Handshake not done');
		expect(rows).toEqual(['Open chat with Iana', 'Open chat with Mark']);
		expect(w.get('[data-test="contacts-hidden-toggle"]').text()).toContain('(1)');
	});

	it('shows the after-reload notice under the search, above the groups', () => {
		user.contacts = [{ user_hash: hash('1'), name: 'Iana', confirmed: true }];
		const html = render().html();
		const at = (needle: string) => html.indexOf(needle);
		expect(at('data-test="reload-notice-slot"')).toBeGreaterThan(at('data-test="contacts-search"'));
		expect(at('data-test="reload-notice-slot"')).toBeLessThan(at('data-test="contacts-group-met"'));
	});

	it('opens the dialog from a row, by the contact\'s user hash', async () => {
		user.contacts = [{ user_hash: hash('2'), name: 'Mark' }];
		const w = render();
		await w.get('[data-test="contact-row"]').trigger('click');
		expect(w.emitted('select')).toEqual([[hash('2')]]);
	});
});

describe('Server', () => {
	it('opens a dialog directly by user hash from the Server menu', async () => {
		user.allNetworkUsers = [{ user_hash: PEER, name: 'Mark' }];
		const push = vi.fn();
		const w = mount(MenuUsers, { global: { provide: { $route: { name: 'users' }, $router: { push } } } });
		await w.get('[data-test="server-row-open"]').trigger('click');
		expect(push).toHaveBeenCalledExactlyOnceWith({ name: 'chat', params: { address: PEER } });
		w.unmount();
	});

	it('lists two people of the same name apart, each added by their own user hash', async () => {
		user.allNetworkUsers = [
			{ user_hash: hash('6'), name: 'Daria' },
			{ user_hash: hash('7'), name: 'Daria' },
			{ user_hash: ME, name: 'Me' },
		];
		const w = mount(UsersList, { global: { provide: { $swal: { fire: vi.fn() } } } });
		const rows = w.findAll('[data-test="server-row"]');
		expect(rows.map((r) => r.attributes('data-user-hash'))).toEqual([hash('6'), hash('7')]);
		expect(w.get('[data-test="server-count"]').text()).toBe('2');
		expect(w.text()).not.toContain('Met in person');
		await rows[1].get('[data-test="server-row-add"]').trigger('click');
		await flushPromises();
		expect(user.saveContact).toHaveBeenCalledWith(hash('7'), { name: 'Daria', notes: '', hidden: false });
	});

	it('names a card, and lets it be added, only once it is verified', async () => {
		user.cardShown = () => false;
		user.allNetworkUsers = [{ user_hash: hash('6'), name: 'Daria' }];
		const w = mount(UsersList, { global: { provide: { $swal: { fire: vi.fn() } } } });
		const row = w.get('[data-test="server-row"]');
		expect(row.text()).not.toContain('Daria');
		expect(row.get('[data-test="server-row-add"]').attributes('disabled')).toBeDefined();
		await row.get('[data-test="server-row-add"]').trigger('click');
		expect(user.saveContact).not.toHaveBeenCalled();
	});
});
