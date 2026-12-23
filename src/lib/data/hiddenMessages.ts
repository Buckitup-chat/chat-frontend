// Messages the feed shows no row for: the gallery grant (the key to the
// sender's profile photos), the review list key (the key to the reviews a
// contact shares with their contacts, sent by pq-client's reviews module)
// and a profile-photo update. One rule for both
// readers — the feed hides them (ChatWindow), the checkpoint comparison
// names them, since they still change what a checkpoint attested.
import { isAvatarPart, isControlPart, type ContentPart } from '@buckitup/pq-client/content';

/** A feed entry, as far as hiding it goes (Page_Chat builds these). */
export interface FeedMessage {
	parts?: ContentPart[];
	/** The gate's verdict on the row: 'verified', 'waiting', 'blocked', 'invalid'. */
	_verify?: string;
	_deleted?: boolean;
	_syncStatus?: string;
	isMine?: boolean;
}

const isControlOnly = (parts: ContentPart[]): boolean => parts.length > 0 && parts.every(isControlPart);

const isReviewListKeyOnly = (parts: ContentPart[]): boolean =>
	parts.length > 0 && parts.every((part) => part.kind === 'review_list_key');

const isPhotoOnly = (parts: ContentPart[]): boolean =>
	parts.length > 0 && parts.every((part) => isAvatarPart(part) || isControlPart(part));

export const HIDDEN_MESSAGE_LABEL = {
	galleryAccess: 'Hidden message: access to profile photos',
	photoUpdate: 'Hidden message: profile photo update',
	reviewListKey: 'Hidden message: access to reviews',
} as const;

/**
 * What a message the feed hides is, in words; null for one it shows. A grant
 * or a review list key alone is never shown. A profile-photo update is hidden once it can update
 * the header — verified, still waiting on its history, or this account's
 * own — and shown while it cannot: blocked or invalid, deleted, or an own
 * send the server rejected, so the row explains itself.
 */
export const hiddenMessageLabel = (msg: FeedMessage): string | null => {
	const parts = msg.parts || [];
	if (isControlOnly(parts)) return HIDDEN_MESSAGE_LABEL.galleryAccess;
	if (isReviewListKeyOnly(parts)) return HIDDEN_MESSAGE_LABEL.reviewListKey;
	const canUpdateHeader = !msg._deleted && msg._syncStatus !== 'error'
		&& (msg._verify === 'verified' || msg._verify === 'waiting' || !!msg.isMine);
	if (canUpdateHeader && isPhotoOnly(parts)) return HIDDEN_MESSAGE_LABEL.photoUpdate;
	return null;
};

/** The feed shows no row for it. */
export const isHiddenInFeed = (msg: FeedMessage): boolean => hiddenMessageLabel(msg) !== null;
