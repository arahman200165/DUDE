import type { AgentHubBootstrapError, AgentHubEnrollError } from '@dude-devtools/contracts';

export type HubManagerErrorCode =
  | AgentHubEnrollError
  | AgentHubBootstrapError
  | 'enrollment-revoked'
  | 'owner-not-signed-in'
  | 'owner-session-expired'
  | 'tls-untrusted'
  | 'untrusted-tls'
  | 'authority-changed'
  | 'invalid-url'
  | 'hub-unreachable'
  | 'not-trusted'
  | 'owner-recovery-failed'
  | 'notifications-unavailable';

/** A typed, user-presentable failure of the Hub connection layer. The message never carries credentials. */
export class HubManagerError extends Error {
  constructor(readonly code: HubManagerErrorCode, message: string) {
    super(message);
    this.name = 'HubManagerError';
  }
}
