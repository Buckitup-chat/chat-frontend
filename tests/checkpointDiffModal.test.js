// @vitest-environment jsdom
// The checkpoint diff modal shows the changes themselves: word-level diff
// for edits, struck-through content for deletes, and a jump to the message.
import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import CheckpointDiffModal from '@/components/chat/CheckpointDiffModal.vue';
import { HIDDEN_MESSAGE_LABEL } from '@/lib/data/hiddenMessages';

const M1 = 'dmsg_1';
const M2 = 'dmsg_2';

const mountWith = (changes) =>
	mount(CheckpointDiffModal, { props: { createdAt: 1788470000, changes } });

describe('CheckpointDiffModal', () => {
	it('shows an edit as an in-text word diff, both directions', () => {
		const w = mountWith([{
			type: 'MESSAGE_EDITED', messageId: M1, authorName: 'Ирина',
			oldText: 'встреча в 19:00', newText: 'встреча в 19:30',
		}]);
		expect(w.find('.cd-tag').text()).toBe('edited');
		expect(w.find('del.cd-removed').text()).toBe('19:00');
		expect(w.find('mark.cd-added').text()).toBe('19:30');
		expect(w.text()).toContain('Ирина');
	});

	it('shows what a deleted message said, struck through', () => {
		const w = mountWith([{ type: 'MESSAGE_DELETED', messageId: M1, oldText: 'это удалили' }]);
		expect(w.find('del.cd-removed').text()).toBe('это удалили');
	});

	it('shows added content and the change count', () => {
		const w = mountWith([
			{ type: 'MESSAGE_ADDED', messageId: M1, newText: 'новое сообщение' },
			{ type: 'MESSAGE_ADDED', messageId: M2, newText: '🖼 фото.jpg' },
		]);
		expect(w.text()).toContain('новое сообщение');
		expect(w.text()).toContain('🖼 фото.jpg');
		expect(w.find('.cd-sub').text()).toContain('2 changes');
	});

	it('a change row jumps to its message', async () => {
		const w = mountWith([{ type: 'MESSAGE_ADDED', messageId: M2, newText: 'x' }]);
		await w.find('.cd-change').trigger('click');
		expect(w.emitted('jump')[0]).toEqual([M2]);
	});

	it('shows a restored message and names the restoration', () => {
		const w = mountWith([{ type: 'MESSAGE_RESTORED', messageId: M1, newText: 'снова тут' }]);
		expect(w.find('.cd-tag').text()).toBe('restored');
		expect(w.text()).toContain('снова тут');
	});

	// MESSAGE_REMOVED is the one change type that means local state LOST a
	// row the checkpoint attested — it must render as that warning, not
	// disappear into a generic row.
	it('a removed message renders as missing from local state', () => {
		const w = mountWith([{ type: 'MESSAGE_REMOVED', messageId: M1 }]);
		expect(w.find('.cd-tag').text()).toBe('missing');
		expect(w.text()).toContain('was present at the checkpoint, missing from local state now');
	});

	it('says so when nothing changed', () => {
		const w = mountWith([]);
		expect(w.text()).toContain('Nothing changed.');
		expect(w.find('.cd-sub').text()).toContain('no changes');
	});

	// The overlay is position:fixed over the whole screen; the close button and the
	// backdrop are its only two exits.
	it('closes from the close button', async () => {
		const w = mountWith([]);
		await w.find('.cd-close').trigger('click');
		expect(w.emitted('close')).toHaveLength(1);
	});

	it('closes from the backdrop but not from the card body', async () => {
		const w = mountWith([]);
		await w.find('.cd-card').trigger('click');
		expect(w.emitted('close')).toBeUndefined();
		await w.find('.cd-modal').trigger('click');
		expect(w.emitted('close')).toHaveLength(1);
	});

	it('future messages collapse into one marker that jumps to the first', async () => {
		const w = mount(CheckpointDiffModal, {
			props: {
				createdAt: 1788470000,
				changes: [{ type: 'MESSAGE_EDITED', messageId: M1, oldText: 'a', newText: 'b' }],
				futureAdded: { count: 57, firstMessageId: M2, hidden: [] },
			},
		});
		const future = w.find('.cd-change._future');
		expect(future.text()).toContain('57 new messages since the checkpoint');
		// exactly two rows: the detailed past change and the single marker
		expect(w.findAll('.cd-change')).toHaveLength(2);
		expect(w.find('.cd-sub').text()).toContain('1 change to signed history · 57 new after');
		await future.trigger('click');
		expect(w.emitted('jump')[0]).toEqual([M2]);
	});
	// The feed shows no row for a gallery grant or a photo update, so the
	// report names each one, with its sender, instead of counting it as new.
	it('names each hidden message after the checkpoint, with who sent it', () => {
		const w = mount(CheckpointDiffModal, {
			props: {
				createdAt: 1788470000,
				changes: [],
				futureAdded: {
					count: 0, firstMessageId: null,
					hidden: [
						{ messageId: M1, senderHash: 'u_me', authorName: 'Me', label: HIDDEN_MESSAGE_LABEL.galleryAccess },
						{ messageId: M2, senderHash: 'u_peer', authorName: 'Ирина', label: HIDDEN_MESSAGE_LABEL.photoUpdate },
					],
				},
			},
		});
		const rows = w.findAll('[data-test="checkpoint-hidden-after"]');
		expect(rows.map((r) => [r.find('.cd-author').text(), r.find('.cd-text').text()])).toEqual([
			['Me', HIDDEN_MESSAGE_LABEL.galleryAccess],
			['Ирина', HIDDEN_MESSAGE_LABEL.photoUpdate],
		]);
		expect(w.find('.cd-change._future').exists()).toBe(false);
		expect(w.text()).not.toContain('Nothing changed.');
		expect(w.find('.cd-sub').text()).toContain('2 hidden messages after');
	});

	it('a hidden message in the signed history is named, not shown as an empty one', () => {
		const w = mountWith([{ type: 'MESSAGE_ADDED', messageId: M1, newText: '', authorName: 'Ирина', hidden: HIDDEN_MESSAGE_LABEL.photoUpdate }]);
		expect(w.find('[data-test="checkpoint-hidden"]').text()).toBe(HIDDEN_MESSAGE_LABEL.photoUpdate);
		expect(w.text()).not.toContain('…');
	});

	// The feed has no row for it, so there is nothing to jump to.
	it('a hidden message in the signed history is not a link to the feed', async () => {
		const w = mountWith([{ type: 'MESSAGE_ADDED', messageId: M1, newText: '', hidden: HIDDEN_MESSAGE_LABEL.galleryAccess }]);
		const row = w.find('.cd-change');
		expect(row.attributes('role')).toBeUndefined();
		expect(row.attributes('tabindex')).toBeUndefined();
		await row.trigger('click');
		await row.trigger('keydown.enter');
		expect(w.emitted('jump')).toBeUndefined();
	});

	it('an edit into a hidden message keeps what it said at the checkpoint', () => {
		const w = mountWith([{
			type: 'MESSAGE_EDITED', messageId: M1, oldText: 'встреча в 19:00', newText: '', hidden: HIDDEN_MESSAGE_LABEL.galleryAccess,
		}]);
		expect(w.find('[data-test="checkpoint-hidden-old"]').text()).toBe('встреча в 19:00');
		expect(w.find('[data-test="checkpoint-hidden"]').text()).toBe(HIDDEN_MESSAGE_LABEL.galleryAccess);
	});
});
