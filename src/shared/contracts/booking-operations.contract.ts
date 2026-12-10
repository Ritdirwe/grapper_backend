import type { BookingStatus } from '@contexts/marketplace/booking/domain/value-objects/booking-enums.vo';

export const BOOKING_OPERATIONS_CONTRACT = Symbol('BOOKING_OPERATIONS_CONTRACT');

export interface AdminBookingStatusTransition {
  /** Only moderation interventions are accepted here; completion/payment bypasses are rejected. */
  status: BookingStatus.CANCELLED | BookingStatus.DISPUTED;
  reason: string;
  expectedVersion: number;
}

export interface AdminBookingActor {
  userId: string;
  requestId?: string;
}

export interface BookingSummary {
  id: string;
  bookingId: string;
  referenceCode?: string;
  status: string;
  version: number;
  amount?: string;
  currency?: string;
  createdAt: string;
  updatedAt: string;
  customerId?: string;
  providerId?: string;
  serviceId?: string;
  serviceTitle?: string;
  customerName?: string;
  customerEmail?: string;
  providerName?: string;
  providerEmail?: string;
  cancelledAt?: string | null;
  cancellationReason?: string | null;
  cancelledBy?: string | null;
  completedAt?: string | null;
}

export interface BookingTransactionProjection {
  id: string;
  reference: string;
  type: string;
  amount: string;
  currency: string;
  status: string;
  gateway: string;
  orderId?: string | null;
  bookingId?: string | null;
  createdAt: string;
  paidAt?: string | null;
}

export interface AdminBookingDetail extends BookingSummary {
  /** Distinct from bookingId: order aggregate ids referenced by transactions. */
  orderIds: string[];
  transactions: BookingTransactionProjection[];
  /** Server-computed staff interventions permitted from the current state. */
  allowedActions: Array<BookingStatus.CANCELLED | BookingStatus.DISPUTED>;
}

export interface BookingTimelineEntry {
  kind: string;
  id: string;
  status?: string | null;
  summary: string;
  createdAt: string;
}

export interface BookingEvidenceEntry {
  kind: 'booking_file' | 'milestone_evidence';
  id: string;
  milestoneId?: string | null;
  uploadedBy?: string | null;
  originalName?: string | null;
  mimeType?: string | null;
  createdAt: string;
}

export interface BookingPage<T> {
  data: T[];
  meta: { page: number; limit: number; total: number; totalPages: number };
}

export interface AdminBookingOperationsContract {
  getDetail(bookingId: string): Promise<AdminBookingDetail>;
  getTimeline(bookingId: string, page?: number, limit?: number): Promise<BookingPage<BookingTimelineEntry>>;
  listEvidence(bookingId: string, page?: number, limit?: number): Promise<BookingPage<BookingEvidenceEntry>>;
  transitionStatus(
    bookingId: string,
    transition: AdminBookingStatusTransition,
    actor: AdminBookingActor,
  ): Promise<{ id: string; status: string; version: number }>;
}
