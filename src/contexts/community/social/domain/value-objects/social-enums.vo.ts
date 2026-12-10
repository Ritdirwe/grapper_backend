export enum PostVisibility {
  PUBLIC = 'public',
  FOLLOWERS = 'followers',
  PRIVATE = 'private',
}

export enum LikeType {
  LIKE = 'like',
  LOVE = 'love',
  CELEBRATE = 'celebrate',
}

/** Moderation axis, independent of PostVisibility. */
export enum ContentModerationStatus {
  VISIBLE = 'visible',
  HIDDEN = 'hidden',
  REMOVED = 'removed',
}
