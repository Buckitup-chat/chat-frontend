// Messages the feed shows no row for, told by their content: the gallery
// grant (the key to the sender's profile photos) and a profile-photo update.
// The feed hides them (ChatWindow); the checkpoint comparison names them,
// since they still change what a checkpoint attested.
import { isAvatarPart, isControlPart, type ContentPart } from '@buckitup/pq-client/content';

/** Only control parts: the gallery grant. */
export const isControlOnlyContent = (parts: ContentPart[]): boolean =>
	parts.length > 0 && parts.every(isControlPart);

/** Only profile-photo parts, with or without control parts. */
export const isPhotoOnlyContent = (parts: ContentPart[]): boolean =>
	parts.length > 0 && parts.every((part) => isAvatarPart(part) || isControlPart(part));

export const HIDDEN_MESSAGE_LABEL = {
	galleryAccess: 'Hidden message: access to profile photos',
	photoUpdate: 'Hidden message: profile photo update',
} as const;

/** What a hidden message is, in words; null for one the feed shows. */
export const hiddenMessageLabel = (parts: ContentPart[]): string | null => {
	if (isControlOnlyContent(parts)) return HIDDEN_MESSAGE_LABEL.galleryAccess;
	if (isPhotoOnlyContent(parts)) return HIDDEN_MESSAGE_LABEL.photoUpdate;
	return null;
};
