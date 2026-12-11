// @vitest-environment jsdom
// The active identity marker in the Contacts header and the switcher it opens
// (task-subaccounts-client.md § UI): who the app acts as, every identity of the
// set it can act as instead, the writes each left unsent, and the states of
// the list — loading, offline, damaged, the main account alone, a switch under
// way and done, and the note after a reload.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { defineComponent, h, reactive, nextTick } from 'vue';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';

const MASTER = 'u_' + 'a'.repeat(128);
const WORK = 'u_' + '0'.repeat(128);
const HOME = 'u_' + '1'.repeat(128);
const BOB = 'u_' + 'b'.repeat(128);
const EVE = 'u_' + 'e'.repeat(128);
const BOB_P = 'u_' + '2'.repeat(128);
const LEFT = 'u_' + 'f'.repeat(128);

type Left = { userHash: string; name: string; master: boolean; pendingWrites: number | null };

const userPQ = reactive({
	currentUser: null as { user_hash: string; name: string } | null,
	currentUserHash: null as string | null,
	masterUserHash: MASTER,
	activeIsMaster: true,
	isOnline: true,
	leftIdentities: [] as Left[],
	returnedAfterReload: false,
	identityBeforeReload: null as string | null,
	unsent: 0,
	unsentWriteCount: vi.fn(async () => userPQ.unsent),
	returnToMaster: vi.fn(async () => actAs(MASTER, 'Alice')),
	dismissReturnedAfterReload: vi.fn(() => { userPQ.returnedAfterReload = false; userPQ.identityBeforeReload = null; }),
	getMyUserByHash: (hash: string) => (hash === MASTER ? { user_hash: MASTER, name: 'Alice' } : undefined),
});
vi.mock('@/store/userPQ.store', () => ({ userPQStore: () => userPQ }));

type Persona = { index: number; userHash: string; name: string; created_at: number; hidden?: boolean };
const personas = reactive({
	personas: [] as Persona[],
	pending: null as (Persona & { card: string }) | null,
	get visible() { return this.personas.filter((p) => !p.hidden); },
	state: 'listed' as string,
	activate: vi.fn(async (persona: Persona) => actAs(persona.userHash, persona.name)),
	create: vi.fn(async (name: string) => ({ index: 9, userHash: 'u_9', name, created_at: 0, card: 'published', resumed: false })),
});
vi.mock('@/store/personas.store', () => ({ usePersonasStore: () => personas }));

type Added = { userHash: string; label: string; name: string; server: string; added_at: number; damaged?: string };
const keyring = reactive({
	accounts: [] as Added[],
	state: 'listed' as string,
	activate: vi.fn(async (account: Added) => actAs(account.userHash, account.name)),
});
vi.mock('@/store/keyring.store', () => ({ useKeyringStore: () => keyring }));

type Node = { kind: string; userHash: string; name: string; label?: string; owner: string; depth: number; server?: string; damaged?: string };
const identitySet = reactive({
	nodes: [] as Node[],
	state: 'listed' as string,
	get reachedFurther(): Node[] { return this.nodes.filter((n: Node) => n.kind !== 'master' && n.depth > 1); },
	byHash(hash: string | null): Node | null { return this.nodes.find((n: Node) => n.userHash === hash) ?? null; },
	activate: vi.fn(async (node: Node) => actAs(node.userHash, node.name)),
	retry: vi.fn(async () => {}),
});
vi.mock('@/store/identitySet.store', () => ({ useIdentitySetStore: () => identitySet }));
vi.mock('@/lib/keyring/keyring', () => ({
	serverLine: (server: string | null | undefined) => (server && server !== 'https://here.example' ? `from ${new URL(server).host} · on here.example` : null),
}));

const screen = reactive({ phone: true });
vi.mock('@/composables/useBreakpoint', () => ({ useBreakpoint: () => ({ lt: (bp: string) => bp === 'md' && screen.phone }) }));

vi.mock('@/store/notes.store', () => ({ useNotesStore: () => ({}) }));
vi.mock('@/components/chat/TransferDock.vue', () => ({ default: { render: () => null } }));
for (const view of ['Contacts', 'Chats', 'Rooms', 'Account']) {
	vi.doMock(`@/views/menu/views/Menu_${view}.vue`, () => ({ __esModule: true, default: { render: () => null } }));
}

const { useIdentitySwitcher, useActingAs } = await import('@/composables/useIdentitySwitcher');
const { stopLeaderElection, _setActiveSessionForTests } = await import('@/lib/data/outbox');
const { SessionFencedError } = await import('@/lib/data/sessionGuard');

/** A session of `userHash` opens: the outbox token's generation moves on even for the same account. */
const newSession = (userHash: string) => {
	stopLeaderElection();
	_setActiveSessionForTests(userHash);
};
const IdentityMarker = (await import('@/components/identity/IdentityMarker.vue')).default;
const IdentityReloadNotice = (await import('@/components/identity/IdentityReloadNotice.vue')).default;
const IdentitySwitcherDialog = (await import('@/components/identity/IdentitySwitcherDialog.vue')).default;
const Menu = (await import('@/views/menu/Menu_.vue')).default;

const swal = { fire: vi.fn(async (_options: Record<string, unknown>) => ({ isConfirmed: false }) as { isConfirmed: boolean; value?: unknown }) };
const mitt = { emit: vi.fn() };
const provide = { $swal: swal, $mitt: mitt };

const Contacts = defineComponent({ render: () => h('div', [h(IdentityMarker), h(IdentityReloadNotice), h(IdentitySwitcherDialog)]) });

const mounted: VueWrapper[] = [];
const mountContacts = () => {
	const wrapper = mount(Contacts, { attachTo: document.body, global: { provide } });
	mounted.push(wrapper);
	return wrapper;
};

// The open state and the status line are shared by every user of the switcher.
const resetSwitcher = () => mount(defineComponent({
	setup() {
		const switcher = useIdentitySwitcher();
		switcher.open.value = false;
		switcher.dismissStatus();
		return () => null;
	},
}), { global: { provide } }).unmount();

function actAs(hash: string, name: string) {
	userPQ.currentUser = { user_hash: hash, name };
	userPQ.currentUserHash = hash;
	userPQ.activeIsMaster = hash === MASTER;
}

const openSwitcher = async (wrapper: VueWrapper) => {
	await wrapper.get('[data-test="identity-marker"]').trigger('click');
	await flushPromises();
	return wrapper.get('[data-test="identity-switcher-dialog"]');
};

const rowNames = (wrapper: VueWrapper) => wrapper.findAll('[data-test="switcher-row"]').map((row) => row.find('._name').text());

const work: Persona = { index: 0, userHash: WORK, name: 'Work', created_at: 1 };
const home: Persona = { index: 1, userHash: HOME, name: 'Home', created_at: 2 };
const bob: Added = { userHash: BOB, label: 'Bob', name: 'Bob', server: 'https://partner.example', added_at: 1 };
const eve: Added = { userHash: EVE, label: 'Archive 2023', name: 'Eve', server: 'https://here.example', added_at: 2, damaged: 'Its contact key is not the one its card certifies.' };

beforeEach(() => {
	actAs(MASTER, 'Alice');
	userPQ.isOnline = true;
	userPQ.leftIdentities = [];
	userPQ.returnedAfterReload = false;
	userPQ.identityBeforeReload = null;
	userPQ.unsent = 0;
	personas.personas = [work, home];
	personas.pending = null;
	personas.state = 'listed';
	keyring.accounts = [bob, eve];
	keyring.state = 'listed';
	identitySet.nodes = [
		{ kind: 'master', userHash: MASTER, name: 'Alice', owner: '', depth: 0 },
		{ kind: 'account', userHash: BOB, name: 'Bob', label: 'Bob', owner: MASTER, depth: 1, server: 'https://partner.example' },
		{ kind: 'persona', userHash: BOB_P, name: 'Bob at work', owner: BOB, depth: 2 },
	];
	identitySet.state = 'listed';
	screen.phone = true;
	newSession(MASTER);
	for (const fn of [userPQ.unsentWriteCount, userPQ.returnToMaster, userPQ.dismissReturnedAfterReload, personas.activate, personas.create, keyring.activate, identitySet.activate, identitySet.retry, mitt.emit]) fn.mockClear();
	swal.fire.mockReset();
	swal.fire.mockImplementation(async () => ({ isConfirmed: false }));
	resetSwitcher();
});

afterEach(() => {
	while (mounted.length) mounted.pop()!.unmount();
});

describe('the active identity marker', () => {
	it('names the main account plainly', () => {
		const marker = mountContacts().get('[data-test="identity-marker"]');
		expect(marker.get('[data-test="identity-marker-name"]').text()).toBe('Alice');
		expect(marker.attributes('aria-label')).toBe('Active identity: Alice. Switch identity');
		expect(marker.find('[data-test="identity-marker-kind"]').exists()).toBe(false);
		expect(marker.classes()).not.toContain('_other');
	});

	it('tints another identity and says what it is', () => {
		actAs(WORK, 'Work');
		let marker = mountContacts().get('[data-test="identity-marker"]');
		expect(marker.classes()).toContain('_other');
		expect(marker.get('[data-test="identity-marker-kind"]').text()).toBe('Persona');
		expect(marker.attributes('aria-label')).toBe('Active identity: Work, not your main account. Switch identity');

		actAs(BOB, 'Bob');
		marker = mountContacts().get('[data-test="identity-marker"]');
		expect(marker.get('[data-test="identity-marker-kind"]').text()).toBe('Added account');
	});
});

describe('opening the switcher', () => {
	it('opens from the marker, focuses it, and closes on Escape, Close or the scrim, giving focus back', async () => {
		const wrapper = mountContacts();
		const marker = wrapper.get('[data-test="identity-marker"]');
		expect(wrapper.find('[data-test="identity-switcher-dialog"]').exists()).toBe(false);
		(marker.element as HTMLElement).focus();

		const dialog = await openSwitcher(wrapper);
		expect(dialog.attributes('role')).toBe('dialog');
		expect(dialog.attributes('aria-modal')).toBe('true');
		expect(marker.attributes('aria-expanded')).toBe('true');
		expect(document.activeElement).toBe(wrapper.get('[data-test="identity-switcher-close"]').element);

		await dialog.trigger('keydown', { key: 'Escape' });
		await flushPromises();
		expect(wrapper.find('[data-test="identity-switcher-dialog"]').exists()).toBe(false);
		expect(document.activeElement).toBe(marker.element);

		await openSwitcher(wrapper);
		await wrapper.get('[data-test="identity-switcher-close"]').trigger('click');
		await nextTick();
		expect(wrapper.find('[data-test="identity-switcher-dialog"]').exists()).toBe(false);

		await openSwitcher(wrapper);
		await wrapper.get('[data-test="identity-switcher-scrim"]').trigger('click');
		await nextTick();
		expect(wrapper.find('[data-test="identity-switcher-dialog"]').exists()).toBe(false);
	});

	it('is a bottom sheet on a phone and a panel by the Contacts column on a desktop', async () => {
		let wrapper = mountContacts();
		let dialog = await openSwitcher(wrapper);
		expect(dialog.attributes('data-placement')).toBe('sheet');
		expect(dialog.classes()).toContain('_sheet');
		expect(dialog.find('._grab').exists()).toBe(true);
		wrapper.unmount();
		mounted.pop();
		resetSwitcher();

		screen.phone = false;
		wrapper = mountContacts();
		dialog = await openSwitcher(wrapper);
		expect(dialog.attributes('data-placement')).toBe('popover');
		expect(dialog.classes()).toContain('_popover');
		expect(dialog.find('._grab').exists()).toBe(false);
	});

	it('lists the active identity first and every other one of the set once, with its writes waiting', async () => {
		userPQ.leftIdentities = [
			{ userHash: HOME, name: 'Home', master: false, pendingWrites: 2 },
			{ userHash: LEFT, name: 'Imported', master: false, pendingWrites: 1 },
			{ userHash: MASTER, name: 'Alice', master: true, pendingWrites: 0 },
		];
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		const current = wrapper.get('[data-test="switcher-active"]');
		expect(current.attributes('aria-label')).toBe('Alice, Main account, active');
		expect(current.attributes('aria-current')).toBe('true');
		expect(rowNames(wrapper)).toEqual(['Work', 'Home', 'Bob', 'Bob at work', 'Imported']);
		const rows = wrapper.findAll('[data-test="switcher-row"]');
		expect(rows[1].get('[data-test="switcher-waiting"]').text()).toBe('2 waiting to send');
		expect(rows[1].attributes('aria-label')).toBe('Home, Persona, 2 waiting to send');
		expect(rows[2].find('._detail').text()).toBe('from partner.example · on here.example');
		expect(rows[3].find('._detail').text()).toBe('Persona of Bob');
		// left this session and in no list: its writes are shown, it cannot be opened from here
		expect(rows[4].attributes('disabled')).toBeDefined();
	});
});

describe('the switcher as a modal dialog, by keyboard', () => {
	const focusable = (wrapper: VueWrapper) =>
		Array.from(wrapper.get('[data-test="identity-switcher-dialog"]').element.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex="0"]'));
	const press = (target: Element, key: string, shiftKey = false) =>
		target.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));

	it('wraps Tab and Shift+Tab around inside the dialog', async () => {
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		const items = focusable(wrapper);
		const [first, last] = [items[0], items[items.length - 1]];
		expect(first).toBe(wrapper.get('[data-test="identity-switcher-close"]').element);
		expect(last).toBe(wrapper.get('[data-test="switcher-add-account"]').element);

		last.focus();
		press(last, 'Tab');
		expect(document.activeElement).toBe(first);
		press(first, 'Tab', true);
		expect(document.activeElement).toBe(last);
		// between the ends the browser moves focus itself: nothing is taken over
		const middle = items[2];
		middle.focus();
		const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
		middle.dispatchEvent(tab);
		expect(tab.defaultPrevented).toBe(false);
	});

	it('brings focus back in when it lands outside while open', async () => {
		const outside = document.createElement('button');
		document.body.appendChild(outside);
		try {
			const wrapper = mountContacts();
			await openSwitcher(wrapper);
			outside.focus();
			expect(document.activeElement).toBe(wrapper.get('[data-test="identity-switcher-close"]').element);
		} finally {
			outside.remove();
		}
	});

	it('closes on Escape wherever focus is, and gives focus back to the marker', async () => {
		const wrapper = mountContacts();
		const marker = wrapper.get('[data-test="identity-marker"]').element as HTMLElement;
		marker.focus();
		await openSwitcher(wrapper);
		const row = wrapper.findAll('[data-test="switcher-row"]')[1].element as HTMLElement;
		row.focus();
		press(row, 'Escape');
		await flushPromises();
		expect(wrapper.find('[data-test="identity-switcher-dialog"]').exists()).toBe(false);
		expect(document.activeElement).toBe(marker);

		await openSwitcher(wrapper);
		press(document.body, 'Escape');
		await flushPromises();
		expect(wrapper.find('[data-test="identity-switcher-dialog"]').exists()).toBe(false);
		expect(document.activeElement).toBe(marker);
	});

	it('gives focus to the marker when what opened it is gone', async () => {
		userPQ.returnedAfterReload = true;
		userPQ.identityBeforeReload = 'u_' + '9'.repeat(128);
		const wrapper = mountContacts();
		const opener = wrapper.get('[data-test="identity-returned-switch"]');
		(opener.element as HTMLElement).focus();
		await opener.trigger('click');
		await flushPromises();
		expect(wrapper.find('[data-test="identity-returned-notice"]').exists()).toBe(false);
		await wrapper.get('[data-test="identity-switcher-close"]').trigger('click');
		await flushPromises();
		expect(document.activeElement).toBe(wrapper.get('[data-test="identity-marker"]').element);
	});

	it('leaves a dialog opened over it its own focus and Escape', async () => {
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		const over = document.createElement('div');
		over.setAttribute('role', 'dialog');
		over.setAttribute('aria-modal', 'true');
		const field = document.createElement('input');
		over.appendChild(field);
		document.body.appendChild(over);
		try {
			field.focus();
			expect(document.activeElement).toBe(field);
			press(field, 'Escape');
			await flushPromises();
			expect(wrapper.find('[data-test="identity-switcher-dialog"]').exists()).toBe(true);
		} finally {
			over.remove();
		}
	});
});

describe('switching identities', () => {
	it('says it is switching, closes, and says who the app is now', async () => {
		let finish!: () => void;
		personas.activate.mockImplementationOnce((persona: Persona) => new Promise<void>((resolve) => {
			finish = () => { actAs(persona.userHash, persona.name); resolve(); };
		}));
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		await wrapper.findAll('[data-test="switcher-row"]')[0].trigger('click');
		await flushPromises();
		expect(personas.activate).toHaveBeenCalledWith(work);
		expect(wrapper.find('[data-test="identity-switcher-dialog"]').exists()).toBe(false);
		expect(wrapper.get('[data-test="identity-switch-status"]').text()).toBe('Switching to Work…');

		finish();
		await flushPromises();
		expect(wrapper.get('[data-test="identity-switch-status"]').text()).toBe('You’re now Work');
		expect(wrapper.get('[data-test="identity-marker-name"]').text()).toBe('Work');
		expect(swal.fire).not.toHaveBeenCalled();
	});

	it('goes back to the main account, an added account, or one reached further, each the way it opens', async () => {
		actAs(WORK, 'Work');
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		expect(rowNames(wrapper)).toEqual(['Alice', 'Home', 'Bob', 'Bob at work']);
		await wrapper.findAll('[data-test="switcher-row"]')[0].trigger('click');
		await flushPromises();
		expect(userPQ.returnToMaster).toHaveBeenCalledOnce();

		await openSwitcher(wrapper);
		await wrapper.findAll('[data-test="switcher-row"]').find((row) => row.text().includes('Bob at work'))!.trigger('click');
		await flushPromises();
		expect(identitySet.activate).toHaveBeenCalledWith(expect.objectContaining({ userHash: BOB_P }));

		await openSwitcher(wrapper);
		await wrapper.findAll('[data-test="switcher-row"]').find((row) => row.find('._name').text() === 'Bob')!.trigger('click');
		await flushPromises();
		expect(keyring.activate).toHaveBeenCalledWith(bob);
	});

	it('warns before leaving unsent writes, stays when declined, and says where they went when not', async () => {
		userPQ.unsent = 2;
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		await wrapper.findAll('[data-test="switcher-row"]')[0].trigger('click');
		await flushPromises();
		expect(swal.fire.mock.calls[0][0]).toMatchObject({ text: expect.stringContaining('2 changes of Alice') });
		expect(personas.activate).not.toHaveBeenCalled();
		expect(wrapper.find('[data-test="identity-switcher-dialog"]').exists()).toBe(true);

		swal.fire.mockImplementation(async () => ({ isConfirmed: true }));
		await wrapper.findAll('[data-test="switcher-row"]')[0].trigger('click');
		await flushPromises();
		expect(personas.activate).toHaveBeenCalledWith(work);
		expect(wrapper.get('[data-test="identity-switch-status"]').text())
			.toBe('You’re now Work. 2 changes from Alice will send when you switch back.');
	});

	it('shows a refusal and drops the status line', async () => {
		keyring.activate.mockRejectedValueOnce(new Error('keys did not open'));
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		await wrapper.findAll('[data-test="switcher-row"]').find((row) => row.find('._name').text() === 'Bob')!.trigger('click');
		await flushPromises();
		expect(swal.fire).toHaveBeenCalledWith(expect.objectContaining({ icon: 'error', title: 'Could not switch', text: 'keys did not open' }));
		expect(wrapper.find('[data-test="identity-switch-status"]').exists()).toBe(false);
		expect(wrapper.get('[data-test="identity-marker-name"]').text()).toBe('Alice');
	});
});

describe('one switch at a time', () => {
	it('ignores a second selection made while the unsent-write check of the first is pending', async () => {
		let releaseCheck!: (count: number) => void;
		const held = new Promise<number>((resolve) => { releaseCheck = resolve; });
		userPQ.unsentWriteCount.mockImplementation(() => held);
		try {
			let switcher!: ReturnType<typeof useIdentitySwitcher>;
			const probe = mount(defineComponent({ setup() { switcher = useIdentitySwitcher(); return () => null; } }), { global: { provide } });
			mounted.push(probe);
			const status = mountContacts();
			const [workEntry, homeEntry] = switcher.others.value;
			expect([workEntry.name, homeEntry.name]).toEqual(['Work', 'Home']);

			const first = switcher.switchTo(workEntry);
			const second = switcher.switchTo(homeEntry);
			expect(switcher.busy.value).toBe(true);

			releaseCheck(0);
			expect(await Promise.all([first, second])).toEqual([true, false]);
			await flushPromises();
			expect(personas.activate).toHaveBeenCalledOnce();
			expect(personas.activate).toHaveBeenCalledWith(work);
			expect(userPQ.unsentWriteCount).toHaveBeenCalledOnce();
			expect(status.get('[data-test="identity-switch-status"]').text()).toBe('You’re now Work');
			expect(switcher.busy.value).toBe(false);
		} finally {
			userPQ.unsentWriteCount.mockImplementation(async () => userPQ.unsent);
		}
	});
});

describe('an action chosen in a session that ended before it ran', () => {
	/** A promise the test resolves itself. */
	const held = <T,>() => {
		let release!: (value: T) => void;
		const promise = new Promise<T>((resolve) => { release = resolve; });
		return { promise, release };
	};
	const probe = () => {
		let switcher!: ReturnType<typeof useIdentitySwitcher>;
		mounted.push(mount(defineComponent({ setup() { switcher = useIdentitySwitcher(); return () => null; } }), { global: { provide } }));
		return switcher;
	};
	afterEach(() => {
		userPQ.unsentWriteCount.mockImplementation(async () => userPQ.unsent);
	});

	it('drops a switch when another account signs in during the unsent-write check', async () => {
		const check = held<number>();
		userPQ.unsentWriteCount.mockImplementation(() => check.promise);
		const wrapper = mountContacts();
		const switcher = probe();
		const switching = switcher.switchTo(switcher.others.value[0]);

		newSession(BOB);
		actAs(BOB, 'Bob');
		check.release(0);

		expect(await switching).toBe(false);
		await flushPromises();
		expect(personas.activate).not.toHaveBeenCalled();
		expect(swal.fire).not.toHaveBeenCalled();
		expect(wrapper.find('[data-test="identity-switch-status"]').exists()).toBe(false);
		expect(switcher.busy.value).toBe(false);
		expect(wrapper.get('[data-test="identity-marker-name"]').text()).toBe('Bob');
	});

	it('drops it when the same account signs in again while the warning is open, even if the person confirms', async () => {
		userPQ.unsent = 2;
		const answer = held<{ isConfirmed: boolean }>();
		swal.fire.mockImplementationOnce(() => answer.promise);
		const wrapper = mountContacts();
		const switcher = probe();
		const switching = switcher.switchTo(switcher.others.value[0]);
		await flushPromises();
		expect(swal.fire).toHaveBeenCalledOnce();

		newSession(MASTER);
		answer.release({ isConfirmed: true });

		expect(await switching).toBe(false);
		await flushPromises();
		expect(personas.activate).not.toHaveBeenCalled();
		expect(swal.fire).toHaveBeenCalledOnce();
		expect(wrapper.find('[data-test="identity-switch-status"]').exists()).toBe(false);

		// the session open now switches normally
		swal.fire.mockImplementation(async () => ({ isConfirmed: true }));
		expect(await switcher.switchTo(switcher.others.value[0])).toBe(true);
		expect(personas.activate).toHaveBeenCalledOnce();
		expect(wrapper.get('[data-test="identity-switch-status"]').text()).toContain('You’re now Work');
	});

	it('says nothing when the manager fences the activation itself', async () => {
		personas.activate.mockRejectedValueOnce(new SessionFencedError('The account was closed or signed in again while the identity was opening.'));
		const wrapper = mountContacts();
		const switcher = probe();
		expect(await switcher.switchTo(switcher.others.value[0])).toBe(false);
		await flushPromises();
		expect(swal.fire).not.toHaveBeenCalled();
		expect(wrapper.find('[data-test="identity-switch-status"]').exists()).toBe(false);
	});

	it('still shows any other refusal of the session open now', async () => {
		personas.activate.mockRejectedValueOnce(new Error('keys did not open'));
		const switcher = probe();
		mountContacts();
		expect(await switcher.switchTo(switcher.others.value[0])).toBe(false);
		expect(swal.fire).toHaveBeenCalledWith(expect.objectContaining({ title: 'Could not switch', text: 'keys did not open' }));
	});

	it('creates no persona named in a session that ended while the name was asked', async () => {
		const prompt = held<{ isConfirmed: boolean; value: string }>();
		swal.fire.mockImplementationOnce(() => prompt.promise);
		const switcher = probe();
		const creating = switcher.createPersona();
		newSession(MASTER);
		prompt.release({ isConfirmed: true, value: 'Travel' });
		await creating;
		await flushPromises();
		expect(personas.create).not.toHaveBeenCalled();
		expect(swal.fire).toHaveBeenCalledOnce();
		expect(switcher.busy.value).toBe(false);
	});

	it('shows nothing of a creation whose session ended while it ran, outcome or refusal', async () => {
		swal.fire.mockImplementation(async () => ({ isConfirmed: true, value: 'Travel' }));
		const switcher = probe();

		const made = held<{ index: number; userHash: string; name: string; created_at: number; card: string; resumed: boolean }>();
		personas.create.mockImplementationOnce(() => made.promise);
		let creating = switcher.createPersona();
		await flushPromises();
		newSession(BOB);
		made.release({ index: 9, userHash: 'u_9', name: 'Travel', created_at: 0, card: 'awaiting', resumed: false });
		await creating;

		let refuse!: (e: Error) => void;
		const failing = new Promise<never>((_, reject) => { refuse = reject; });
		personas.create.mockImplementationOnce(() => failing);
		creating = switcher.createPersona();
		await flushPromises();
		newSession(BOB);
		refuse(new Error('slot write refused'));
		await creating;
		await flushPromises();

		// only the two name prompts: no "waiting for the server" note, no error
		expect(swal.fire).toHaveBeenCalledTimes(2);
		expect(swal.fire.mock.calls.every(([options]) => options.title === 'New persona')).toBe(true);
	});

	it('the reload notice\'s switch back is dropped too, and the new session\'s notice stays', async () => {
		userPQ.returnedAfterReload = true;
		userPQ.identityBeforeReload = WORK;
		const check = held<number>();
		userPQ.unsentWriteCount.mockImplementation(() => check.promise);
		const wrapper = mountContacts();
		await wrapper.get('[data-test="identity-returned-switch-back"]').trigger('click');
		newSession(MASTER);
		check.release(0);
		await flushPromises();
		expect(personas.activate).not.toHaveBeenCalled();
		expect(userPQ.dismissReturnedAfterReload).not.toHaveBeenCalled();
		expect(wrapper.find('[data-test="identity-returned-notice"]').exists()).toBe(true);
		expect(wrapper.find('[data-test="identity-switch-status"]').exists()).toBe(false);
		expect(swal.fire).not.toHaveBeenCalled();
	});
});

describe('the switcher\'s states', () => {
	it('marks a damaged account, never opens it, and explains why on a tap', async () => {
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		const damaged = wrapper.get('[data-test="switcher-damaged"]');
		expect(damaged.attributes('aria-disabled')).toBe('true');
		expect(damaged.attributes('aria-label')).toBe('Archive 2023, Damaged · can’t be opened');
		expect(wrapper.find('[data-test="switcher-damaged-why"]').exists()).toBe(false);

		await damaged.trigger('click');
		expect(wrapper.get('[data-test="switcher-damaged-why"]').text()).toContain('didn’t pass the check');
		expect(keyring.activate).not.toHaveBeenCalled();
		await wrapper.get('[data-test="switcher-add-again"]').trigger('click');
		expect(mitt.emit).toHaveBeenCalledWith('modal::open', { id: 'keyring_add' });
	});

	it('shows placeholders while the identities are read', async () => {
		personas.state = 'loading';
		personas.personas = [];
		keyring.accounts = [];
		identitySet.nodes = [];
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		expect(wrapper.findAll('[data-test="switcher-skeleton"]')).toHaveLength(3);
		expect(wrapper.find('[data-test="switcher-master-only"]').exists()).toBe(false);
		expect(wrapper.get('[data-test="switcher-active"]').text()).toContain('Alice');
	});

	it('offline: lists what this device holds, without damaged entries, and asks for a connection to create', async () => {
		userPQ.isOnline = false;
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		expect(wrapper.get('[data-test="switcher-offline"]').text()).toBe('You’re offline. Showing identities saved on this device.');
		expect(wrapper.find('[data-test="switcher-damaged"]').exists()).toBe(false);
		expect(rowNames(wrapper)).toEqual(['Work', 'Home', 'Bob', 'Bob at work']);
		const create = wrapper.get('[data-test="switcher-new-persona"]');
		expect(create.attributes('disabled')).toBeDefined();
		expect(create.text()).toContain('Needs a connection');
		expect(wrapper.get('[data-test="switcher-add-account"]').attributes('disabled')).toBeUndefined();
	});

	it('the main account alone: says what a persona is and offers both ways to add one', async () => {
		personas.personas = [];
		keyring.accounts = [];
		identitySet.nodes = [identitySet.nodes[0]];
		swal.fire.mockImplementation(async () => ({ isConfirmed: true, value: ' Travel ' }));
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		expect(wrapper.get('[data-test="switcher-master-only"]').text()).toContain('Only your main account so far');
		expect(wrapper.find('[data-test="switcher-row"]').exists()).toBe(false);

		await wrapper.get('[data-test="switcher-new-persona"]').trigger('click');
		await flushPromises();
		expect(personas.create).toHaveBeenCalledWith('Travel');

		await wrapper.get('[data-test="switcher-add-account"]').trigger('click');
		await nextTick();
		expect(mitt.emit).toHaveBeenCalledWith('modal::open', { id: 'keyring_add' });
		expect(wrapper.find('[data-test="identity-switcher-dialog"]').exists()).toBe(false);
	});

	it('offers creating and adding only to the main account, whose slots they are', async () => {
		actAs(WORK, 'Work');
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		expect(wrapper.find('[data-test="switcher-new-persona"]').exists()).toBe(false);
		expect(wrapper.find('[data-test="switcher-add-account"]').exists()).toBe(false);
		expect(wrapper.find('[data-test="switcher-master-hint"]').exists()).toBe(false);
	});

	it('says when the list was read short, and offers the main account to read it again', async () => {
		identitySet.state = 'incomplete';
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		expect(wrapper.get('[data-test="switcher-incomplete"]').text()).toContain('can’t be read now');
		await wrapper.get('[data-test="switcher-retry"]').trigger('click');
		expect(identitySet.retry).toHaveBeenCalledOnce();
	});

	it('lists a persona still being created, not yet to open', async () => {
		personas.pending = { index: 3, userHash: 'u_3', name: 'Travel', created_at: 4, card: 'awaiting' };
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		expect(wrapper.get('[data-test="switcher-pending-persona"]').text()).toContain('Being created');
	});
});

describe('after a reload', () => {
	const reloadedFrom = (userHash: string | null) => {
		userPQ.returnedAfterReload = true;
		userPQ.identityBeforeReload = userHash;
	};

	it('names the identity it left and switches straight back to it', async () => {
		reloadedFrom(WORK);
		const wrapper = mountContacts();
		const notice = wrapper.get('[data-test="identity-returned-notice"]');
		expect(notice.text()).toContain('You’re back as Alice');
		expect(notice.get('[data-test="identity-returned-text"]').text()).toBe('You were Work before the reload.');
		await notice.get('[data-test="identity-returned-switch-back"]').trigger('click');
		await flushPromises();
		expect(personas.activate).toHaveBeenCalledWith(work);
		expect(wrapper.get('[data-test="identity-marker-name"]').text()).toBe('Work');
		expect(wrapper.find('[data-test="identity-returned-notice"]').exists()).toBe(false);
	});

	it('keeps the notice when the switch back is declined', async () => {
		reloadedFrom(WORK);
		userPQ.unsent = 1;
		const wrapper = mountContacts();
		await wrapper.get('[data-test="identity-returned-switch-back"]').trigger('click');
		await flushPromises();
		expect(personas.activate).not.toHaveBeenCalled();
		expect(wrapper.find('[data-test="identity-returned-notice"]').exists()).toBe(true);
	});

	it('never offers to open a damaged identity it left', async () => {
		reloadedFrom(EVE);
		const wrapper = mountContacts();
		expect(wrapper.get('[data-test="identity-returned-text"]').text()).toContain('Archive 2023 before the reload. It can’t be opened now');
		expect(wrapper.find('[data-test="identity-returned-switch-back"]').exists()).toBe(false);
		expect(wrapper.find('[data-test="identity-returned-switch"]').exists()).toBe(false);
	});

	it('offers the switcher when the identity it left is no longer listed, or not read yet', async () => {
		reloadedFrom('u_' + '9'.repeat(128));
		const wrapper = mountContacts();
		expect(wrapper.get('[data-test="identity-returned-text"]').text()).toBe('The identity you were before the reload is not in your list now.');
		expect(wrapper.find('[data-test="identity-returned-switch-back"]').exists()).toBe(false);

		personas.state = 'loading';
		await nextTick();
		expect(wrapper.get('[data-test="identity-returned-text"]').text()).toBe('The page was reloaded while you were another identity.');
		await wrapper.get('[data-test="identity-returned-switch"]').trigger('click');
		await flushPromises();
		expect(userPQ.dismissReturnedAfterReload).toHaveBeenCalledOnce();
		expect(wrapper.find('[data-test="identity-switcher-dialog"]').exists()).toBe(true);
	});

	it('goes away when dismissed', async () => {
		reloadedFrom(WORK);
		const wrapper = mountContacts();
		await wrapper.get('[data-test="identity-returned-dismiss"]').trigger('click');
		await nextTick();
		expect(wrapper.find('[data-test="identity-returned-notice"]').exists()).toBe(false);
		expect(wrapper.find('[data-test="identity-switcher-dialog"]').exists()).toBe(false);
	});
});

describe('from a chat', () => {
	it('gives the chat who the app acts as, and opens the same switcher', async () => {
		actAs(WORK, 'Work');
		let fromChat!: ReturnType<typeof useActingAs>;
		const chat = mount(defineComponent({ setup() { fromChat = useActingAs(); return () => null; } }), { global: { provide } });
		mounted.push(chat);
		expect(fromChat.actingAs.value).toEqual({ userHash: WORK, name: 'Work', master: false });
		const wrapper = mountContacts();
		fromChat.openSwitcher();
		await flushPromises();
		expect(wrapper.get('[data-test="switcher-active"]').attributes('aria-label')).toBe('Work, Persona, active');
	});
});

describe('where the marker sits', () => {
	const mountMenu = (name: string) => {
		const wrapper = mount(Menu, {
			attachTo: document.body,
			global: { provide: { ...provide, $route: { name } }, stubs: { RouterLink: { template: '<a><slot /></a>' } } },
		});
		mounted.push(wrapper);
		return wrapper;
	};

	it('in the Contacts header, beside its title, and in no other section', async () => {
		const contacts = mountMenu('contacts');
		const head = contacts.get('._head');
		expect(head.get('h1').text()).toBe('Contacts');
		expect(head.find('[data-test="identity-marker"]').exists()).toBe(true);

		for (const name of ['chats', 'rooms', 'account']) {
			expect(mountMenu(name).find('[data-test="identity-marker"]').exists()).toBe(false);
		}
	});
});
