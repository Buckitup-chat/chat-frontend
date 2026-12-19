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
	makeMaster: vi.fn(async (_userHash: string) => ({ status: 'signed-in' }) as { status: string }),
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
	// as the store does: by user_hash, every other persona kept
	rename: vi.fn(async (userHash: string, name: string) => {
		personas.personas = personas.personas.map((p) => (p.userHash === userHash ? { ...p, name } : p));
	}),
	setHidden: vi.fn(async (userHash: string, hidden: boolean) => {
		personas.personas = personas.personas.map((p) => (p.userHash === userHash ? { ...p, hidden } : p));
	}),
});
vi.mock('@/store/personas.store', () => ({ usePersonasStore: () => personas }));

type Added = { userHash: string; label: string; name: string; server: string; added_at: number; damaged?: string };
const keyring = reactive({
	accounts: [] as Added[],
	state: 'listed' as string,
	activate: vi.fn(async (account: Added) => actAs(account.userHash, account.name)),
	load: vi.fn(async () => {}),
});
vi.mock('@/store/keyring.store', () => ({ useKeyringStore: () => keyring }));

type Node = { kind: string; userHash: string; name: string; label?: string; owner: string; depth: number; server?: string; damaged?: string; promotable?: boolean };
const identitySet = reactive({
	nodes: [] as Node[],
	state: 'listed' as string,
	get reachedFurther(): Node[] { return this.nodes.filter((n: Node) => n.kind !== 'master' && n.depth > 1); },
	byHash(hash: string | null): Node | null { return this.nodes.find((n: Node) => n.userHash === hash) ?? null; },
	activate: vi.fn(async (node: Node) => actAs(node.userHash, node.name)),
	retry: vi.fn(async () => {}),
	detach: vi.fn(async (userHash: string) => ({ userHash, slot: 'synced' })),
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
	userPQ.makeMaster.mockReset();
	userPQ.makeMaster.mockImplementation(async (userHash: string) => { actAs(userHash, 'Work'); return { status: 'signed-in' }; });
	for (const fn of [
		userPQ.unsentWriteCount, userPQ.returnToMaster, userPQ.dismissReturnedAfterReload, personas.activate, personas.create, personas.rename, personas.setHidden,
		keyring.activate, keyring.load, identitySet.activate, identitySet.retry, identitySet.detach, mitt.emit,
	]) fn.mockClear();
	swal.fire.mockReset();
	swal.fire.mockImplementation(async () => ({ isConfirmed: false }));
	resetSwitcher();
});

afterEach(() => {
	while (mounted.length) mounted.pop()!.unmount();
});

describe('the active identity marker', () => {
	// Ring: the main account's picture at 32px; any other identity's at 28px inside the accent ring.
	const markerAvatarSize = (marker: ReturnType<ReturnType<typeof mountContacts>['get']>) =>
		marker.get('[data-test="identity-marker-avatar"] svg').attributes('width');

	it('names the main account plainly', () => {
		const marker = mountContacts().get('[data-test="identity-marker"]');
		expect(marker.get('[data-test="identity-marker-name"]').text()).toBe('Alice');
		expect(marker.attributes('aria-label')).toBe('Active identity: Alice. Switch identity');
		expect(marker.classes()).not.toContain('_other');
		expect(markerAvatarSize(marker)).toBe('32');
	});

	it('rings another identity and says in its name that it is not the main account', () => {
		actAs(WORK, 'Work');
		let marker = mountContacts().get('[data-test="identity-marker"]');
		expect(marker.classes()).toContain('_other');
		expect(markerAvatarSize(marker)).toBe('28');
		expect(marker.get('[data-test="identity-marker-name"]').text()).toBe('Work');
		expect(marker.attributes('aria-label')).toBe('Active identity: Work, not your main account. Switch identity');

		actAs(BOB, 'Bob');
		marker = mountContacts().get('[data-test="identity-marker"]');
		expect(marker.classes()).toContain('_other');
		expect(marker.attributes('aria-label')).toBe('Active identity: Bob, not your main account. Switch identity');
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
		expect(swal.fire.mock.calls[0][0]).toMatchObject({
			text: expect.stringContaining('2 changes of Alice'), showConfirmButton: true, confirmButtonText: 'Switch anyway',
		});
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
		expect(swal.fire.mock.calls.every(([options]) => options.title === 'New persona' && options.showConfirmButton === true)).toBe(true);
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
		expect(wrapper.findAll('[data-test="switcher-skeleton"]')).toHaveLength(4);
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

describe('making an identity the master on this device', () => {
	const makeMasterRow = (wrapper: VueWrapper) => wrapper.find('[data-test="switcher-make-master"]');
	const confirmMaster = () => swal.fire.mockImplementation(async (options: Record<string, unknown>) =>
		({ isConfirmed: String(options.title ?? '').includes('the master on this device') }));

	it('is offered only while one of the master\'s personas is active, and online', async () => {
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		expect(makeMasterRow(wrapper).exists()).toBe(false);
		actAs(LEFT, 'Left');
		await flushPromises();
		expect(makeMasterRow(wrapper).exists()).toBe(false);
		actAs(WORK, 'Work');
		await flushPromises();
		expect(makeMasterRow(wrapper).text()).toContain('Make master on this device');
		userPQ.isOnline = false;
		await flushPromises();
		expect(makeMasterRow(wrapper).exists()).toBe(false);
	});

	it('is offered for an added account of the set, here or reached further, and never for a damaged one', async () => {
		identitySet.nodes.push({ kind: 'account', userHash: LEFT, name: 'Carol', label: 'Carol', owner: BOB, depth: 2, server: 'https://partner.example' });
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		for (const [hash, name, offered] of [[BOB, 'Bob', true], [LEFT, 'Carol', true], [BOB_P, 'Bob at work', false], [EVE, 'Eve', false]] as const) {
			actAs(hash, name);
			await flushPromises();
			expect([name, makeMasterRow(wrapper).exists()]).toEqual([name, offered]);
		}
	});

	it('makes an added account the master by its user_hash, after the same question', async () => {
		actAs(BOB, 'Bob');
		confirmMaster();
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		await makeMasterRow(wrapper).trigger('click');
		await flushPromises();
		expect(swal.fire).toHaveBeenCalledWith(expect.objectContaining({ title: 'Make Bob the master on this device?' }));
		expect(userPQ.makeMaster.mock.calls).toEqual([[BOB]]);
	});

	it('asks first, and changes nothing when declined', async () => {
		actAs(WORK, 'Work');
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		await makeMasterRow(wrapper).trigger('click');
		await flushPromises();
		expect(swal.fire).toHaveBeenCalledWith(expect.objectContaining({
			title: 'Make Work the master on this device?', showConfirmButton: true, confirmButtonText: 'Make master',
		}));
		expect(userPQ.makeMaster).not.toHaveBeenCalled();
	});

	it('makes the active persona the master by its user_hash, of two at the same index, and says so', async () => {
		const workV2: Persona = { index: 0, userHash: 'u_' + '3'.repeat(128), name: 'Work', created_at: 3 };
		personas.personas = [work, workV2, home];
		actAs(workV2.userHash, 'Work');
		confirmMaster();
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		await makeMasterRow(wrapper).trigger('click');
		await flushPromises();
		expect(userPQ.makeMaster.mock.calls).toEqual([[workV2.userHash]]);
		expect(wrapper.get('[data-test="identity-switch-status"]').text()).toBe('Work is now the master on this device.');
	});

	it('shows a refusal and drops the status line', async () => {
		actAs(WORK, 'Work');
		confirmMaster();
		userPQ.makeMaster.mockImplementation(async () => { throw new Error('This account cannot be the master: its keys do not check out.'); });
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		await makeMasterRow(wrapper).trigger('click');
		await flushPromises();
		expect(swal.fire).toHaveBeenLastCalledWith(expect.objectContaining({ icon: 'error', title: 'Could not make it the master' }));
		expect(wrapper.find('[data-test="identity-switch-status"]').exists()).toBe(false);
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

describe('managing the master\'s personas and added accounts from the switcher', () => {
	const WORK_V2 = 'u_' + '3'.repeat(128);
	const office: Persona = { index: 0, userHash: WORK_V2, name: 'Office', created_at: 3 };
	const rowOf = (wrapper: VueWrapper, name: string) => wrapper.findAll('._item').find((item) => item.find('._name').text() === name)!;
	const manageOf = (wrapper: VueWrapper, name: string) => rowOf(wrapper, name).find('[data-test="switcher-manage"]');
	const openActions = async (wrapper: VueWrapper, name: string) => {
		await manageOf(wrapper, name).trigger('click');
		await flushPromises();
		return wrapper.get('[data-test="switcher-actions"]');
	};

	it('renames and hides the persona chosen by its user_hash, of a v1 and a v2 at the same index, and lists both after each edit', async () => {
		personas.personas = [work, office, home];
		swal.fire.mockImplementation(async (options) => ({ isConfirmed: options.title === 'Rename persona', value: 'Desk' }));
		const wrapper = mountContacts();
		await openSwitcher(wrapper);

		await (await openActions(wrapper, 'Office')).get('[data-test="switcher-rename"]').trigger('click');
		await flushPromises();
		expect(swal.fire).toHaveBeenCalledWith(expect.objectContaining({ title: 'Rename persona', inputValue: 'Office', showConfirmButton: true }));
		expect(personas.rename.mock.calls).toEqual([[WORK_V2, 'Desk']]);
		expect(rowNames(wrapper)).toEqual(['Work', 'Desk', 'Home', 'Bob', 'Bob at work']);

		await (await openActions(wrapper, 'Work')).get('[data-test="switcher-hide"]').trigger('click');
		await flushPromises();
		expect(personas.setHidden.mock.calls).toEqual([[WORK, true]]);
		expect(rowNames(wrapper)).toEqual(['Desk', 'Home', 'Bob', 'Bob at work']);
		expect(wrapper.findAll('[data-test="switcher-hidden-persona"]').map((r) => r.find('._name').text())).toEqual(['Work']);

		await wrapper.get('[data-test="switcher-unhide"]').trigger('click');
		await flushPromises();
		expect(personas.setHidden.mock.calls).toEqual([[WORK, true], [WORK, false]]);
		expect(rowNames(wrapper)).toEqual(['Work', 'Desk', 'Home', 'Bob', 'Bob at work']);
		expect(personas.personas.map((p) => [p.userHash, p.name, p.hidden ?? false])).toEqual([[WORK, 'Work', false], [WORK_V2, 'Desk', false], [HOME, 'Home', false]]);
	});

	it('renames nothing when the name is cancelled or left as it was', async () => {
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		const rename = async () => {
			await wrapper.get('[data-test="switcher-rename"]').trigger('click');
			await flushPromises();
		};
		await openActions(wrapper, 'Work');
		swal.fire.mockImplementation(async () => ({ isConfirmed: false, value: 'Other' }));
		await rename();
		swal.fire.mockImplementation(async () => ({ isConfirmed: true, value: ' Work ' }));
		await rename();
		expect(personas.rename).not.toHaveBeenCalled();
	});

	it('offers management only on the master, for its own personas and the added accounts whose entries open', async () => {
		identitySet.nodes.push({ kind: 'account', userHash: LEFT, name: 'Carol', label: 'Carol', owner: BOB, depth: 2, server: 'https://partner.example' });
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		const managed = () => wrapper.findAll('._item').filter((item) => item.find('[data-test="switcher-manage"]').exists()).map((item) => item.find('._name').text());
		// not Eve (damaged), nor what Bob leads to: his persona and Carol
		expect(managed()).toEqual(['Work', 'Home', 'Bob']);
		expect(rowNames(wrapper)).toEqual(['Work', 'Home', 'Bob', 'Bob at work', 'Carol']);
		const bobActions = await openActions(wrapper, 'Bob');
		expect(bobActions.findAll('button').map((b) => b.text())).toEqual(['Export backup', 'Detach']);
		const workActions = await openActions(wrapper, 'Work');
		expect(workActions.findAll('button').map((b) => b.text())).toEqual(['Rename', 'Hide']);

		actAs(WORK, 'Work');
		await flushPromises();
		expect(wrapper.find('[data-test="switcher-manage"]').exists()).toBe(false);
		expect(wrapper.find('[data-test="switcher-actions"]').exists()).toBe(false);
		expect(wrapper.find('[data-test="switcher-hidden-persona"]').exists()).toBe(false);
	});

	it('exports an added account through the backup-file export, by its user_hash', async () => {
		const wrapper = mountContacts();
		await openSwitcher(wrapper);
		await (await openActions(wrapper, 'Bob')).get('[data-test="switcher-export"]').trigger('click');
		await flushPromises();
		expect(mitt.emit.mock.calls).toEqual([['modal::open', { id: 'account_backup_local', exportOf: BOB, name: 'Bob' }]]);
		expect(identitySet.detach).not.toHaveBeenCalled();
	});

	describe('detaching an added account', () => {
		const detach = async (answer: { isConfirmed?: boolean; isDenied?: boolean }) => {
			swal.fire.mockImplementation(async () => answer as { isConfirmed: boolean });
			const wrapper = mountContacts();
			await openSwitcher(wrapper);
			await (await openActions(wrapper, 'Bob')).get('[data-test="switcher-detach"]').trigger('click');
			await flushPromises();
			return wrapper;
		};

		it('asks first, offering a backup file, and detaches only on the explicit Detach', async () => {
			const wrapper = await detach({ isConfirmed: true });
			expect(swal.fire.mock.calls).toEqual([[expect.objectContaining({
				icon: 'warning', title: 'Detach Bob?', confirmButtonText: 'Detach', showConfirmButton: true,
				showDenyButton: true, denyButtonText: 'Save a backup first', showCancelButton: true,
			})]]);
			expect(identitySet.detach.mock.calls).toEqual([[BOB]]);
			expect(keyring.load).toHaveBeenCalledTimes(1);
			expect(wrapper.get('[data-test="identity-switch-status"]').text()).toBe('Bob is detached.');
		});

		it('detaches nothing when cancelled', async () => {
			await detach({ isConfirmed: false });
			expect(identitySet.detach).not.toHaveBeenCalled();
			expect(keyring.load).not.toHaveBeenCalled();
			expect(mitt.emit).not.toHaveBeenCalled();
		});

		it('opens the backup-file export instead, and detaches nothing, when the backup is chosen', async () => {
			await detach({ isConfirmed: false, isDenied: true });
			expect(mitt.emit.mock.calls).toEqual([['modal::open', { id: 'account_backup_local', exportOf: BOB, name: 'Bob' }]]);
			expect(identitySet.detach).not.toHaveBeenCalled();
		});

		it('shows a refused detach', async () => {
			identitySet.detach.mockImplementationOnce(async () => { throw new Error('The added accounts cannot be read now, so nothing was changed.'); });
			await detach({ isConfirmed: true });
			expect(swal.fire).toHaveBeenLastCalledWith(expect.objectContaining({ icon: 'error', title: 'Could not detach the account' }));
		});
	});

	describe('a persona reached through an added account', () => {
		const makeMasterRow = (wrapper: VueWrapper) => wrapper.find('[data-test="switcher-make-master"]');

		it('is offered as the master only when the set\'s read verified its keys and lineage, and is made it by its user_hash', async () => {
			actAs(BOB_P, 'Bob at work');
			const wrapper = mountContacts();
			await openSwitcher(wrapper);
			expect(makeMasterRow(wrapper).exists()).toBe(false);

			identitySet.nodes = identitySet.nodes.map((n) => (n.userHash === BOB_P ? { ...n, promotable: true } : n));
			await flushPromises();
			swal.fire.mockImplementation(async (options) => ({ isConfirmed: String(options.title ?? '').includes('the master on this device') }));
			await makeMasterRow(wrapper).trigger('click');
			await flushPromises();
			expect(swal.fire).toHaveBeenCalledWith(expect.objectContaining({ title: 'Make Bob at work the master on this device?' }));
			expect(userPQ.makeMaster.mock.calls).toEqual([[BOB_P]]);
		});

		it('is not offered offline, nor while the master is active', async () => {
			identitySet.nodes = identitySet.nodes.map((n) => (n.userHash === BOB_P ? { ...n, promotable: true } : n));
			const wrapper = mountContacts();
			await openSwitcher(wrapper);
			expect(makeMasterRow(wrapper).exists()).toBe(false);
			actAs(BOB_P, 'Bob at work');
			userPQ.isOnline = false;
			await flushPromises();
			expect(makeMasterRow(wrapper).exists()).toBe(false);
		});
	});
});
