/**
 * The marketing email tool (Mailchimp / Kit / Klaviyo / Brevo, REQ-WL-3/4). Not chosen yet (E1):
 * until it is, the no-op adapter is used. Website sign-ups are queued (`emailtool.add` jobs) so
 * they can be sent once a real adapter exists, and its webhook route refuses everything.
 * A real adapter = a new external service with write access: it needs the admin's approval (A5).
 */

export const EMAIL_TOOL_PROVIDERS = ['noop', 'mailchimp', 'kit', 'klaviyo', 'brevo'] as const;
export type EmailToolProvider = (typeof EMAIL_TOOL_PROVIDERS)[number];

/** An unsubscribe or resubscribe the tool told us about. */
export interface EmailToolEvent {
  email: string;
  type: 'unsubscribe' | 'resubscribe';
  occurredAt: Date;
}

export interface EmailToolAdapter {
  readonly provider: EmailToolProvider;
  /** Adds (or updates) a contact; returns the tool's contact id. */
  addContact(email: string): Promise<{ contactId: string | null }>;
  /** Checks the tool's signature on a webhook (raw body, headers). */
  verifyWebhook(rawBody: Uint8Array, headers: Headers): boolean;
  /** The events in a verified webhook body. */
  parseWebhook(rawBody: Uint8Array): EmailToolEvent[];
}

/** No tool yet: nothing is sent, nothing is accepted. */
export class NoopEmailTool implements EmailToolAdapter {
  readonly provider = 'noop' as const;

  addContact(): Promise<{ contactId: string | null }> {
    return Promise.resolve({ contactId: null });
  }

  verifyWebhook(): boolean {
    return false;
  }

  parseWebhook(): EmailToolEvent[] {
    return [];
  }
}

/** The adapter for the configured provider. Only the no-op one exists until E1 is answered. */
export function emailToolFor(provider: EmailToolProvider): EmailToolAdapter {
  if (provider !== 'noop') {
    throw new Error(`Email tool "${provider}" is not built yet (E1); use EMAILTOOL_PROVIDER=noop`);
  }
  return new NoopEmailTool();
}
