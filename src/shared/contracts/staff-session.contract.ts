/** Set only by the server after validating a durable MFA-authenticated session. */
export const VERIFIED_STAFF_SESSION = Symbol('verified-staff-session');
export const STAFF_SESSION_AUTHENTICATOR = Symbol('staff-session-authenticator');

export interface VerifiedStaffContext {
  userId: string;
  roles: string[];
  permissions: string[];
  accessRevision: number;
  sessionVersion: number;
  requiresMfa: boolean;
  mfaRequired?: boolean;
  mfaEnrolled?: boolean;
  sessionId?: string;
  mfaVerifiedAt?: string | null;
  accessGeneration?: number;
}

export interface StaffSessionAuthenticator {
  authenticateAccessToken(token: string): Promise<VerifiedStaffContext>;
}
