// Which messages the feed shows no row for, and what the checkpoint report calls them.
import { describe, it, expect } from 'vitest';
import { AVATAR_GALLERY_ACCESS_VERSION, type ContentPart } from '@buckitup/pq-client/content';
import { hiddenMessageLabel, isControlOnlyContent, isPhotoOnlyContent } from '@/lib/data/hiddenMessages';

const grant = { kind: 'avatar_gallery_access', version: AVATAR_GALLERY_ACCESS_VERSION, galleryUuid: '01234567-89ab-cdef-0123-456789abcdef', galleryKeyB64: 'A'.repeat(43) } as ContentPart;
const removed = { kind: 'avatar_removed', avatarId: 'b'.repeat(32) } as ContentPart;
const text = { kind: 'text', text: 'hi' } as ContentPart;

describe('hidden messages', () => {
	it('a grant alone is a control message, and a photo-only one too', () => {
		expect(isControlOnlyContent([grant])).toBe(true);
		expect(isPhotoOnlyContent([grant])).toBe(true);
		expect(isControlOnlyContent([removed])).toBe(false);
		expect(isPhotoOnlyContent([removed, grant])).toBe(true);
	});

	it('names a grant and a photo update; anything with shown content is not hidden', () => {
		expect(hiddenMessageLabel([grant])).toBe('Hidden message: access to profile photos');
		expect(hiddenMessageLabel([removed])).toBe('Hidden message: profile photo update');
		expect(hiddenMessageLabel([removed, grant])).toBe('Hidden message: profile photo update');
		expect(hiddenMessageLabel([grant, text])).toBe(null);
		expect(hiddenMessageLabel([])).toBe(null);
	});
});
