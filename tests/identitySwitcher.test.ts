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

type Persona = { index: number; userHash: string; name: string; created_at: number; hidden?: boolean };
const PERSONA_HASH = (index: number) => 'u_' + String(index).repeat(128).slice(0, 128);
const personas = reactive({
	personas: [] as Persona[],
	pending: null as (Persona & { card: string }) | null,
	get visible() { return this.personas.filter((p) => !p.hidden); },
	get hidden() { return this.personas.filter((p) => p.hidden); },
	state: 'listed' as string,
	error: null as string | null,
	activate: vi.fn(async (persona: Persona) => {
		userPQ.currentUser = { user_hash: persona.userHash, name: persona.name };
		userPQ.currentUserHash = persona.userHash;
		userPQ.activeIsMaster = false;
	}),
	create: vi.fn(async (name: string) => ({ index: 9, userHash: PERSONA_HASH(9), name, created_at: 0, card: 'published', resumed: false })),
	rename: vi.fn(async () => ({})),
	setHidden: vi.fn(async () => {}),
});
vi.mock('@/store/personas.store', () => ({ usePersonasStore: () => personas }));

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
	personas.personas = [];
	personas.state = 'listed';
	for (const fn of [personas.activate, personas.create, personas.rename, personas.setHidden]) fn.mockClear();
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

describe('personas in the switcher', () => {
	const work: Persona = { index: 0, userHash: PERSONA_HASH(0), name: 'Work', created_at: 1 };
	const home: Persona = { index: 1, userHash: PERSONA_HASH(1), name: 'Home', created_at: 2 };
	const old: Persona = { index: 2, userHash: PERSONA_HASH(2), name: 'Old', created_at: 3, hidden: true };

	beforeEach(() => {
		actAs(MASTER, 'Alice');
		personas.personas = [work, home, old];
	});

	it('lists the visible personas and switches to one, warning first about unsent writes', async () => {
		userPQ.unsent = 1;
		const wrapper = mountSwitcher();
		expect(wrapper.findAll('[data-test="persona-row"]').map((r) => r.text())).toEqual([expect.stringContaining('Work'), expect.stringContaining('Home')]);

		await wrapper.findAll('[data-test="persona-switch"]')[0].trigger('click');
		await flushPromises();
		expect(swal.fire).toHaveBeenCalledOnce();
		expect(personas.activate).not.toHaveBeenCalled();

		swal.fire.mockImplementation(async () => ({ isConfirmed: true }));
		await wrapper.findAll('[data-test="persona-switch"]')[0].trigger('click');
		await flushPromises();
		expect(personas.activate).toHaveBeenCalledWith(work);
		// acting as it now: marked, no switch button on it, the way back to the master offered
		expect(wrapper.get('[data-test="persona-active"]').text()).toContain('Acting as this persona');
		expect(wrapper.findAll('[data-test="persona-switch"]')).toHaveLength(1);
		expect(wrapper.find('[data-test="identity-return-master"]').exists()).toBe(true);
	});

	it('creates, renames, hides and shows personas while the master is active', async () => {
		const wrapper = mountSwitcher();
		await wrapper.get('[data-test="persona-new-name"]').setValue('  Travel ');
		await wrapper.get('[data-test="persona-new"]').trigger('submit');
		await flushPromises();
		expect(personas.create).toHaveBeenCalledWith('  Travel ');

		swal.fire.mockImplementation(async () => ({ isConfirmed: true, value: ' Office ' }));
		await wrapper.findAll('[data-test="persona-rename"]')[0].trigger('click');
		await flushPromises();
		expect(personas.rename).toHaveBeenCalledWith(0, 'Office');

		await wrapper.findAll('[data-test="persona-hide"]')[1].trigger('click');
		await flushPromises();
		expect(personas.setHidden).toHaveBeenCalledWith(1, true);

		expect(wrapper.find('[data-test="persona-hidden-row"]').exists()).toBe(false);
		await wrapper.get('[data-test="personas-show-hidden"]').trigger('click');
		expect(wrapper.get('[data-test="persona-hidden-row"]').text()).toContain('Old');
		await wrapper.get('[data-test="persona-unhide"]').trigger('click');
		await flushPromises();
		expect(personas.setHidden).toHaveBeenCalledWith(2, false);
	});

	it('offers no creation, rename or hide while another identity is active: the slot is the master\'s', () => {
		actAs(work.userHash, 'Work');
		const wrapper = mountSwitcher();
		expect(wrapper.findAll('[data-test="persona-row"]')).toHaveLength(2);
		expect(wrapper.find('[data-test="persona-new"]').exists()).toBe(false);
		expect(wrapper.find('[data-test="persona-rename"]').exists()).toBe(false);
		expect(wrapper.find('[data-test="persona-hide"]').exists()).toBe(false);
		expect(wrapper.find('[data-test="personas-show-hidden"]').exists()).toBe(false);
	});

	it('shows a persona\'s waiting writes on its own row, not as a row of its own', () => {
		userPQ.leftIdentities = [{ userHash: home.userHash, name: 'Home', master: false, pendingWrites: 2 }];
		const wrapper = mountSwitcher();
		expect(wrapper.findAll('[data-test="identity-row"]')).toHaveLength(0);
		const homeRow = wrapper.findAll('[data-test="persona-row"]')[1];
		expect(homeRow.get('[data-test="identity-waiting"]').text()).toBe('Waiting to send · 2');
	});

	it('says when the list is cut short by the server', () => {
		personas.state = 'incomplete';
		expect(mountSwitcher().get('[data-test="personas-incomplete"]').text()).toContain('could not be checked');
	});
});
