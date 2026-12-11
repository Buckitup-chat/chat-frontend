// @vitest-environment jsdom
// Who writes in a chat (task-subaccounts-client.md § UI): the header's "You"
// button and the composer name the identity the app acts as, ring one that is
// not the main account, and the button asks for the identity switcher.
import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import ChatWindow from '@/components/chat/ChatWindow.vue';

vi.mock('vue-boring-avatars', () => ({ default: { template: '<span />' } }));

const MASTER = 'u_' + 'a'.repeat(128);
const WORK = 'u_' + '0'.repeat(128);

const render = (actingAs: { userHash: string; name: string; master: boolean } | null) =>
	mount(ChatWindow, {
		props: { title: 'Lena', reactions: {}, messages: [], actingAs: actingAs ?? undefined },
		global: { stubs: { Avatar: true } },
	});

describe('the identity a chat is written as', () => {
	it('names the main account in the header and the composer, without a ring', () => {
		const w = render({ userHash: MASTER, name: 'Arko', master: true });
		const you = w.get('[data-test="chat-acting-as"]');
		expect(you.attributes('aria-label')).toBe('You: Arko. Switch identity');
		expect(you.text()).toBe('You');
		expect(you.classes()).not.toContain('_other');
		const composer = w.get('[data-test="chat-composer"]');
		expect(composer.attributes('placeholder')).toBe('Message as Arko…');
		expect(composer.attributes('aria-label')).toBe('Message as Arko');
		expect(w.get('.composer-avatar').classes()).not.toContain('_other');
	});

	it('rings another identity in both places', () => {
		const w = render({ userHash: WORK, name: 'Work', master: false });
		expect(w.get('[data-test="chat-acting-as"]').attributes('aria-label')).toBe('You: Work. Switch identity');
		expect(w.get('[data-test="chat-acting-as"]').classes()).toContain('_other');
		expect(w.get('[data-test="chat-composer"]').attributes('placeholder')).toBe('Message as Work…');
		expect(w.get('.composer-avatar').classes()).toContain('_other');
	});

	it('asks for the switcher from the header', async () => {
		const w = render({ userHash: WORK, name: 'Work', master: false });
		await w.get('[data-test="chat-acting-as"]').trigger('click');
		expect(w.emitted('switchIdentity')).toHaveLength(1);
	});

	it('shows neither while no identity is given', () => {
		const w = render(null);
		expect(w.find('[data-test="chat-acting-as"]').exists()).toBe(false);
		expect(w.find('.composer-avatar').exists()).toBe(false);
		expect(w.get('[data-test="chat-composer"]').attributes('placeholder')).toBe('Type a message...');
	});
});
