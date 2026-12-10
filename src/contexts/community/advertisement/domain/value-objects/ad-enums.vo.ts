export enum AdStatus {
  DRAFT = 'draft',
  /** Submitted by the advertiser, awaiting staff review. Cannot deliver. */
  PENDING_REVIEW = 'pending_review',
  ACTIVE = 'active',
  PAUSED = 'paused',
  COMPLETED = 'completed',
  REJECTED = 'rejected',
}

export enum AdType {
  SPONSORED_POST = 'sponsored_post',
  BANNER = 'banner',
  SIDEBAR = 'sidebar',
}

export enum AdTargetCriteria {
  INTEREST = 'interest',
  LOCATION = 'location',
  AGE_RANGE = 'age_range',
  USER_ROLE = 'user_role',
}
