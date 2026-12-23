// Which messages the feed shows no row for, and what the checkpoint report calls them.
import { describe, it, expect } from 'vitest';
import type { ContentPart } from '@buckitup/pq-client/content';
import { hiddenMessageLabel, isHiddenInFeed } from '@/lib/data/hiddenMessages';
import { GRANT } from './helpers/galleryGrant';

const removed = { kind: 'avatar_removed', avatarId: 'b'.repeat(32) } as ContentPart;
const text = { kind: 'text', text: 'hi' } as ContentPart;
const reviewKey = { kind: 'review_list_key', keyB64: 'A'.repeat(43) } as ContentPart;
const peers = (parts: ContentPart[], over = {}) => ({ parts, _verify: 'verified', isMine: false, _syncStatus: 'synced', ...over });

describe('hidden messages', () => {
	it('names a grant and a verified photo update; anything with shown content is not hidden', () => {
		expect(hiddenMessageLabel(peers([GRANT]))).toBe('Hidden message: access to profile photos');
		expect(hiddenMessageLabel(peers([removed]))).toBe('Hidden message: profile photo update');
		expect(hiddenMessageLabel(peers([removed, GRANT]))).toBe('Hidden message: profile photo update');
		expect(hiddenMessageLabel(peers([GRANT, text]))).toBe(null);
		expect(hiddenMessageLabel(peers([]))).toBe(null);
	});

	it('a photo update is hidden while it can update the header, shown while it cannot', () => {
		expect(isHiddenInFeed(peers([removed], { _verify: 'waiting' }))).toBe(true);
		expect(isHiddenInFeed(peers([removed], { _verify: 'blocked' }))).toBe(false);
		expect(isHiddenInFeed(peers([removed], { _verify: 'invalid' }))).toBe(false);
		expect(isHiddenInFeed(peers([removed], { _deleted: true }))).toBe(false);
		expect(isHiddenInFeed(peers([removed], { isMine: true, _verify: 'waiting', _syncStatus: 'syncing' }))).toBe(true);
		expect(isHiddenInFeed(peers([removed], { isMine: true, _verify: undefined, _syncStatus: 'sending' }))).toBe(true);
		expect(isHiddenInFeed(peers([removed], { isMine: true, _syncStatus: 'error' }))).toBe(false);
	});

	it('a grant alone is hidden whatever its verdict', () => {
		for (const over of [{ _verify: 'blocked' }, { _verify: 'invalid' }, { isMine: true, _syncStatus: 'error' }]) {
			expect(hiddenMessageLabel(peers([GRANT], over))).toBe('Hidden message: access to profile photos');
		}
	});

	it('a review list key alone is hidden whatever its verdict; with text it is shown', () => {
		for (const over of [{}, { _verify: 'blocked' }, { isMine: true, _syncStatus: 'error' }]) {
			expect(hiddenMessageLabel(peers([reviewKey], over))).toBe('Hidden message: access to reviews');
		}
		expect(hiddenMessageLabel(peers([reviewKey, text]))).toBe(null);
		// A malformed key decodes as unknown; still hidden.
		expect(hiddenMessageLabel(peers([{ kind: 'unknown', type: 'review_list_key', value: ['x'] } as ContentPart]))).toBe('Hidden message: access to reviews');
	});

	it('a message mixing key deliveries, or keys with a photo update, is hidden', () => {
		expect(hiddenMessageLabel(peers([GRANT, reviewKey]))).toBe('Hidden message: access to profile photos and reviews');
		for (const over of [{ _verify: 'blocked' }, { isMine: true, _syncStatus: 'error' }]) {
			expect(isHiddenInFeed(peers([GRANT, reviewKey], over))).toBe(true);
			expect(isHiddenInFeed(peers([removed, reviewKey], over))).toBe(false);
		}
		expect(hiddenMessageLabel(peers([removed, reviewKey]))).toBe('Hidden message: profile photo update');
	});
});
