// Which messages the feed shows no row for, and what the checkpoint report calls them.
import { describe, it, expect } from 'vitest';
import type { ContentPart } from '@buckitup/pq-client/content';
import { hiddenMessageLabel, isControlOnlyContent, isPhotoOnlyContent } from '@/lib/data/hiddenMessages';
import { GRANT } from './helpers/galleryGrant';

const removed = { kind: 'avatar_removed', avatarId: 'b'.repeat(32) } as ContentPart;
const text = { kind: 'text', text: 'hi' } as ContentPart;

describe('hidden messages', () => {
	it('a grant alone is a control message, and a photo-only one too', () => {
		expect(isControlOnlyContent([GRANT])).toBe(true);
		expect(isPhotoOnlyContent([GRANT])).toBe(true);
		expect(isControlOnlyContent([removed])).toBe(false);
		expect(isPhotoOnlyContent([removed, GRANT])).toBe(true);
	});

	it('names a grant and a photo update; anything with shown content is not hidden', () => {
		expect(hiddenMessageLabel([GRANT])).toBe('Hidden message: access to profile photos');
		expect(hiddenMessageLabel([removed])).toBe('Hidden message: profile photo update');
		expect(hiddenMessageLabel([removed, GRANT])).toBe('Hidden message: profile photo update');
		expect(hiddenMessageLabel([GRANT, text])).toBe(null);
		expect(hiddenMessageLabel([])).toBe(null);
	});
});
