// @vitest-environment jsdom
// The minimal identity switcher (task-subaccounts-client.md § UI): who the app
// acts as, the way back to the master, the writes an identity left unsent, and
// the plain note after a reload that the app is back in the master.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { reactive, nextTick } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';

const MASTER = 'u_' + 'a'.repeat(128);
const IDENTITY = 'u_' + 'b'.repeat(128);
const OTHER = 'u_' + 'c'.repeat(128);

type Left = { userHash: string; name: string; master: boolean; pendingWrites: number | null };

const userPQ = reactive({
	currentUser: null as { user_hash: string; name: string } | null,
	currentUserHash: null as string | null,
	masterUserHash: MASTER,
	activeIsMaster: false,
	leftIdentities: [] as Left[],
	returnedAfterReload: false,
	unsent: 0,
	unsentWriteCount: vi.fn(async () => userPQ.unsent),
	returnToMaster: vi.fn(async () => {
		userPQ.currentUser = { user_hash: MASTER, name: 'Alice' };
		userPQ.currentUserHash = MASTER;
		userPQ.activeIsMaster = true;
	}),
	dismissReturnedAfterReload: vi.fn(() => { userPQ.returnedAfterReload = false; }),
	getMyUserByHash: (hash: string) => (hash === MASTER ? { user_hash: MASTER, name: 'Alice' } : undefined),
});
vi.mock('@/store/userPQ.store', () => ({ userPQStore: () => userPQ }));

const IdentitySwitcher = (await import('@/components/IdentitySwitcher.vue')).default;

const swal = { fire: vi.fn(async () => ({ isConfirmed: false })) };
const mountSwitcher = () => mount(IdentitySwitcher, { global: { provide: { $swal: swal } } });

const actAs = (hash: string, name: string) => {
	userPQ.currentUser = { user_hash: hash, name };
	userPQ.currentUserHash = hash;
	userPQ.activeIsMaster = hash === MASTER;
};

beforeEach(() => {
	actAs(IDENTITY, 'Sam');
	userPQ.leftIdentities = [];
	userPQ.returnedAfterReload = false;
	userPQ.unsent = 0;
	userPQ.returnToMaster.mockClear();
	swal.fire.mockClear();
	swal.fire.mockImplementation(async () => ({ isConfirmed: false }));
});

describe('the identity switcher', () => {
	it('shows the active identity and offers the way back to the master', async () => {
		const wrapper = mountSwitcher();
		expect(wrapper.get('[data-test="identity-active"]').text()).toContain('Sam');
		expect(wrapper.get('[data-test="identity-active-role"]').text()).toBe('An identity of Alice');
		expect(wrapper.get('[data-test="identity-row-master"]').text()).toContain('Alice');

		await wrapper.get('[data-test="identity-return-master"]').trigger('click');
		await flushPromises();
		expect(userPQ.returnToMaster).toHaveBeenCalledOnce();
		expect(swal.fire).not.toHaveBeenCalled();
		expect(wrapper.get('[data-test="identity-active-role"]').text()).toBe('Your account on this device');
		expect(wrapper.find('[data-test="identity-return-master"]').exists()).toBe(false);
	});

	it('warns before leaving an identity with unsent writes, and stays when the person declines', async () => {
		userPQ.unsent = 2;
		const wrapper = mountSwitcher();
		await wrapper.get('[data-test="identity-return-master"]').trigger('click');
		await flushPromises();
		expect(swal.fire).toHaveBeenCalledOnce();
		expect(swal.fire.mock.calls[0]).toMatchObject([{ text: expect.stringContaining('2 changes of Sam') }]);
		expect(userPQ.returnToMaster).not.toHaveBeenCalled();

		swal.fire.mockImplementation(async () => ({ isConfirmed: true }));
		await wrapper.get('[data-test="identity-return-master"]').trigger('click');
		await flushPromises();
		expect(userPQ.returnToMaster).toHaveBeenCalledOnce();
	});

	it('keeps an identity left with writes waiting marked in the list', async () => {
		actAs(MASTER, 'Alice');
		userPQ.leftIdentities = [
			{ userHash: IDENTITY, name: 'Sam', master: false, pendingWrites: 3 },
			{ userHash: OTHER, name: 'Done', master: false, pendingWrites: 0 },
		];
		const wrapper = mountSwitcher();
		const rows = wrapper.findAll('[data-test="identity-row"]');
		expect(rows.map((row) => row.text())).toEqual([expect.stringContaining('Sam')]);
		expect(rows[0].get('[data-test="identity-waiting"]').text()).toBe('Waiting to send · 3');
		expect(wrapper.find('[data-test="identity-return-master"]').exists()).toBe(false);
	});

	it('says plainly after a reload that it is back in the master', async () => {
		actAs(MASTER, 'Alice');
		userPQ.returnedAfterReload = true;
		const wrapper = mountSwitcher();
		expect(wrapper.get('[data-test="identity-returned-notice"]').text()).toContain('back in Alice');
		await wrapper.get('[data-test="identity-returned-dismiss"]').trigger('click');
		await nextTick();
		expect(wrapper.find('[data-test="identity-returned-notice"]').exists()).toBe(false);
	});
});
