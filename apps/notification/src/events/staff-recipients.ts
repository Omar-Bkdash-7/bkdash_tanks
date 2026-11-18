import {
  AUTH_USERS_BY_PERMISSION_RPC,
  type AuthUsersByPermissionResponse,
} from '@bkdash/contracts';
import type { RpcClient } from '@bkdash/messaging';

/**
 * Who a staff alert goes to (docs/design/11-notification.md rule 3): the
 * people holding a permission, asked from auth rather than configured as a
 * mailing list, so hiring and role changes need no deployment. Auth returns
 * email addresses only, which is all a mail needs.
 */
export interface StaffRecipients {
  emails(permission: string): Promise<string[]>;
}

/** `auth.users.by-permission` over the broker. */
export class AuthStaffRecipients implements StaffRecipients {
  private readonly client: RpcClient;

  constructor(options: { client: RpcClient }) {
    this.client = options.client;
  }

  async emails(permission: string): Promise<string[]> {
    const response = await this.client.request<AuthUsersByPermissionResponse>(
      '',
      AUTH_USERS_BY_PERMISSION_RPC,
      { permission },
    );
    return response.ok ? response.emails : [];
  }
}
