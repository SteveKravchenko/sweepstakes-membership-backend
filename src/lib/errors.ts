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
  /** Account actions need a confirmed email (D42): the member uses the emailed link first. */
  | 'EMAIL_NOT_VERIFIED'
  /** Account-page action without a live (active or past due) membership. */
  | 'NO_ACTIVE_MEMBERSHIP'
  /** Card update: no stored card profile to update (support has to look). */
  | 'NO_STORED_CARD'
  /** Card update: the card details (Accept.js nonce) were refused; enter them again. */
  | 'CARD_DATA_INVALID'
  /** Card update: no answer from Authorize.Net; trying again is harmless. */
  | 'CARD_UPDATE_UNCONFIRMED'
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
