import type { ContentfulStatusCode } from 'hono/utils/http-status';

/** Machine-readable error codes, so Kirill can design each error state (REQ-CHK-7, 04 §5). */
export type ErrorCode =
  | 'VALIDATION'
  | 'NOT_FOUND'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'INVALID_CREDENTIALS'
  | 'INVALID_LINK'
  | 'PASSWORD_NOT_SET'
  | 'RATE_LIMITED'
  | 'CARD_DECLINED'
  | 'STATE_NOT_ELIGIBLE'
  | 'UNDER_21'
  | 'ALREADY_MEMBER'
  | 'LOGIN_REQUIRED'
  | 'ENROLLMENT_CLOSED'
  | 'CHECKOUT_IN_PROGRESS'
  | 'PAYMENT_UNCONFIRMED'
  | 'PAYMENT_PROVIDER_ERROR'
  /** The membership can't do this now (e.g. change plan while a payment is past due). */
  | 'MEMBERSHIP_STATE'
  | 'INTERNAL';

export interface ErrorBody {
  error: { code: ErrorCode; message: string; field?: string };
}

/** An expected error. Its message is shown to the member, so it must never contain PII. */
export class ApiError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: ErrorCode,
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  toBody(): ErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.field === undefined ? {} : { field: this.field }),
      },
    };
  }
}
