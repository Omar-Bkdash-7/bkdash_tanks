import type {
  AuthLogoutMessage,
  AuthLogoutResponse,
  AuthOtpRequestMessage,
  AuthOtpRequestResponse,
  AuthOtpVerifyMessage,
  AuthOtpVerifyResponse,
  AuthRefreshMessage,
  AuthRefreshResponse,
  AuthRegisterMessage,
  AuthRegisterResponse,
  AuthUserCreateMessage,
  AuthUserCreateResponse,
  AuthUserDeleteMessage,
  AuthUserDeleteResponse,
  AuthUserSetPermissionsMessage,
  AuthUserSetPermissionsResponse,
  AuthUserSetStatusMessage,
  AuthUserSetStatusResponse,
  AuthUsersListMessage,
  AuthUsersListResponse,
} from '@bkdash/contracts';

/**
 * The gateway's one door to auth (docs/tasks/m1.md M1.9): every identity
 * route is a thin translation of HTTP onto these request/reply messages, so
 * the controllers take and return CONTRACT types and never assemble a
 * payload field by field. The queue names and payload schemas live in
 * `@bkdash/contracts`, the transport in `@bkdash/messaging` — this interface
 * is the seam the unit specs fake.
 *
 * Failure semantics are the transport's, not this interface's: an auth reply
 * carrying `{ ok: false, reason }` arrives here as a normal typed value (the
 * controller decides the HTTP status), while a broken broker or a reply that
 * violates its schema throws before the controller sees it.
 */
export interface AuthRpcPort {
  register(message: AuthRegisterMessage): Promise<AuthRegisterResponse>;
  requestOtp(message: AuthOtpRequestMessage): Promise<AuthOtpRequestResponse>;
  verifyOtp(message: AuthOtpVerifyMessage): Promise<AuthOtpVerifyResponse>;
  refresh(message: AuthRefreshMessage): Promise<AuthRefreshResponse>;
  logout(message: AuthLogoutMessage): Promise<AuthLogoutResponse>;
  createUser(message: AuthUserCreateMessage): Promise<AuthUserCreateResponse>;
  deleteAccount(message: AuthUserDeleteMessage): Promise<AuthUserDeleteResponse>;
  setPermissions(
    message: AuthUserSetPermissionsMessage,
  ): Promise<AuthUserSetPermissionsResponse>;
  setStatus(message: AuthUserSetStatusMessage): Promise<AuthUserSetStatusResponse>;
  listUsers(message: AuthUsersListMessage): Promise<AuthUsersListResponse>;
}
