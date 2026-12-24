// @vitest-environment jsdom
// The dot on the Server list: it appears for peers the store flags, the scan
// is kicked off on open, and it does not collide with the transfer marker.
import { afterEach, describe, it, expect, vi } from 'vitest';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

const PEER_A = 'u_' + 'a'.repeat(128);
const PEER_B = 'u_' + 'b'.repeat(128);

const scanCheckpointAlerts = vi.fn();
let alerting = new Set();
let alertEntries = new Map();
let transferPeers = new Set();

vi.mock('@/store/userPQ.store', () => ({
	userPQStore: () => ({
		allNetworkUsers: [
			{ user_hash: PEER_A, name: 'Ирина' },
			{ user_hash: PEER_B, name: 'Пётр' },
		],
		currentUserHash: 'u_' + 'f'.repeat(128),
		cardShown: () => true,
		contacts: [],
	}),
}));
vi.mock('@/store/dialogs.store', () => ({
	useDialogsStore: () => ({ alertingPeers: alerting, checkpointAlerts: alertEntries, scanCheckpointAlerts }),
}));
// Contacts' photos are not what this file tests; their store pulls in the
// vault library, which only loads in a browser.
const checkPeerGallery = vi.fn(async () => null);
vi.mock('@/store/avatars.store', () => ({ useAvatarsStore: () => ({ contactAvatarSrc: () => '', peerAvatarSrc: () => '', checkPeerGallery }) }));
vi.mock('@/store/transfers.store', () => ({
	useTransfersStore: () => ({ transferPeers }),
}));

const UsersList = (await import('@/views/users/Users_List.vue')).default;
enableAutoUnmount(afterEach);

const mountList = () => {
	setActivePinia(createPinia());
	return mount(UsersList, {
		props: { selected: [] },
		global: { stubs: { SyncStatus: true } },
	});
};

const rows = '[data-test="server-row"]';
const checkpoint = '[data-test="server-row-checkpoint"]';

describe('checkpoint alerts on Server', () => {
	it('scans the listed peers when the list opens', () => {
		scanCheckpointAlerts.mockClear();
		mountList();
		expect(scanCheckpointAlerts).toHaveBeenCalledWith([PEER_A, PEER_B]);
	});

	it('reads no contact\'s photo when the list opens: it draws what is cached', () => {
		checkPeerGallery.mockClear();
		mountList();
		expect(checkPeerGallery).not.toHaveBeenCalled();
	});

	it('marks only the dialogs that moved', () => {
		alerting = new Set([PEER_B]);
		const w = mountList();
		const dots = w.findAll(checkpoint);
		expect(dots).toHaveLength(1);
		expect(w.findAll(rows)[1].find(checkpoint).exists()).toBe(true);
		expect(w.findAll(rows)[0].find(checkpoint).exists()).toBe(false);
	});

	it('shows nothing when no checkpoint has moved', () => {
		alerting = new Set();
		expect(mountList().findAll(checkpoint)).toHaveLength(0);
	});

	// The dot's entire purpose is the payload: it opens the dialog ALREADY
	// asking for this alert's comparison, and it must not double-fire the
	// row's plain select underneath (.stop).
	it('tapping the dot selects the peer with that checkpoint, once', async () => {
		const CP_ID = 'dmsg_0192aaaa-0000-7000-8000-0000000000ff';
		alerting = new Set([PEER_A]);
		alertEntries = new Map([[PEER_A, { changed: true, messageId: CP_ID }]]);
		const w = mountList();
		await w.get(checkpoint).trigger('click');
		expect(w.emitted('select')).toEqual([[PEER_A, CP_ID]]);
		alertEntries = new Map();
	});

	it('sits alongside the transfer marker rather than replacing it', () => {
		alerting = new Set([PEER_A]);
		transferPeers = new Set([PEER_A]);
		const row = mountList().findAll(rows)[0];
		expect(row.find('[data-test="server-row-transfer"]').exists()).toBe(true);
		expect(row.find(checkpoint).exists()).toBe(true);
		transferPeers = new Set();
	});
});
