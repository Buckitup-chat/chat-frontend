// A gallery grant content part: the key to the sender's profile photos, as
// the avatars store sends it. The feed shows no row for a message of it alone.
import { AVATAR_GALLERY_ACCESS_VERSION, type ContentPart } from '@buckitup/pq-client/content';

export const GRANT = {
	kind: 'avatar_gallery_access',
	version: AVATAR_GALLERY_ACCESS_VERSION,
	galleryUuid: '01234567-89ab-cdef-0123-456789abcdef',
	galleryKeyB64: 'A'.repeat(43),
} as ContentPart;
