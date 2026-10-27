/**
 * Postmark's single-email API (M3.2): POST https://api.postmarkapp.com/email with the server
 * token in `X-Postmark-Server-Token`. Transactional stream only, no open or link tracking (the
 * password links must reach the member unchanged). The token and the recipient never appear in
 * logs or error codes; Postmark's own error text can name the address, so it is not kept.
 *
 * Errors: 422 + ErrorCode 406 (the address bounced or complained before) can never succeed;
 * everything else is retried by the email worker (an unverified sender domain, 300, or an
 * account still waiting for approval, 413, start working once fixed; 401, 429, 5xx, timeouts).
 */
import { EmailSendError, BaseMailer, type SendResult } from './index.js';
import type { RenderedEmail } from './templates.js';

export const POSTMARK_URL = 'https://api.postmarkapp.com/email';

export interface PostmarkOptions {
  serverToken: string;
  /** e.g. `Voyage for Good <support@voyageforgood.org>` (a verified domain, D65). */
  from: string;
  /** The transactional stream; Postmark's default one is `outbound`. */
  messageStream: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

interface PostmarkAnswer {
  ErrorCode?: number;
  MessageID?: string;
}

export class PostmarkMailer extends BaseMailer {
  constructor(private readonly options: PostmarkOptions) {
    super();
  }

  async send(to: string, email: RenderedEmail): Promise<SendResult> {
    const request = (this.options.fetch ?? fetch)(POSTMARK_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Postmark-Server-Token': this.options.serverToken,
      },
      body: JSON.stringify({
        From: this.options.from,
        To: to,
        Subject: email.subject,
        HtmlBody: email.html,
        TextBody: email.text,
        Tag: email.template,
        MessageStream: this.options.messageStream,
        TrackOpens: false,
        TrackLinks: 'None',
      }),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000),
    });
    let res: Response;
    try {
      res = await request;
    } catch {
      throw new EmailSendError(false, 'postmark_unreachable', 'Postmark could not be reached');
    }
    const answer = (await res.json().catch(() => null)) as PostmarkAnswer | null;
    const code = answer?.ErrorCode;
    if (res.ok && (code ?? 0) === 0 && answer?.MessageID) {
      return { messageId: answer.MessageID, delivery: 'sent' };
    }
    const tag = `postmark_${res.status}_${code ?? 'none'}`;
    if (res.status === 422 && code === 406) {
      throw new EmailSendError(true, tag, 'Postmark: inactive recipient (bounced or complained)');
    }
    // Our setup, not the email: a bad token (401/403, code 10), the sender not verified (300),
    // the account not approved yet (413), a wrong message stream (1235/1236).
    const config =
      res.status === 401 || res.status === 403 || [10, 300, 413, 1235, 1236].includes(code ?? -1);
    throw new EmailSendError(false, tag, `Postmark refused the email (${tag})`, config);
  }
}
