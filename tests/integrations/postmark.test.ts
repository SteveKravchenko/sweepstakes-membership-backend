/**
 * The Postmark sender (M3.2, D66) against a fake fetch: the documented request (POST /email,
 * X-Postmark-Server-Token, transactional stream, no tracking), and which answers give up
 * (406: the address bounced before) or retry (everything else). The token and the recipient
 * never appear in an error. No real request is ever made.
 */
import { describe, expect, it } from 'vitest';
import { EmailSendError } from '../../src/integrations/mail';
import { POSTMARK_URL, PostmarkMailer } from '../../src/integrations/mail/postmark';
import { renderCardUpdated } from '../../src/integrations/mail/templates';

const TOKEN = 'fake-server-token-for-tests';
const TO = 'test.member@example.com';
const EMAIL = renderCardUpdated({
  firstName: 'Avery',
  brand: 'Visa',
  last4: '1111',
  accountUrl: 'https://voyageforgood.org/account',
});

interface Call {
  url: string;
  init: RequestInit;
}

function postmark(answer: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fakeFetch = ((url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
      init: init ?? {},
    });
    return Promise.resolve(answer());
  }) as typeof fetch;
  const mailer = new PostmarkMailer({
    serverToken: TOKEN,
    from: 'Voyage for Good <support@voyageforgood.org>',
    messageStream: 'outbound',
    fetch: fakeFetch,
  });
  return { mailer, calls };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function failure(answer: () => Response | Promise<Response>): Promise<EmailSendError> {
  const { mailer } = postmark(answer);
  const error = await mailer.send(TO, EMAIL).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(EmailSendError);
  const e = error as EmailSendError;
  for (const text of [e.message, e.code]) {
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(TO);
  }
  return e;
}

describe('PostmarkMailer', () => {
  it('sends the documented request and returns the message id', async () => {
    const { mailer, calls } = postmark(() =>
      json(200, { To: TO, MessageID: 'pm-123', ErrorCode: 0, Message: 'OK' }),
    );
    expect(await mailer.send(TO, EMAIL)).toEqual({ messageId: 'pm-123', delivery: 'sent' });
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe(POSTMARK_URL);
    expect(url).toBe('https://api.postmarkapp.com/email');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Postmark-Server-Token': TOKEN,
    });
    expect(JSON.parse(init.body as string)).toEqual({
      From: 'Voyage for Good <support@voyageforgood.org>',
      To: TO,
      Subject: EMAIL.subject,
      HtmlBody: EMAIL.html,
      TextBody: EMAIL.text,
      Tag: 'card_updated',
      MessageStream: 'outbound',
      TrackOpens: false,
      TrackLinks: 'None',
    });
  });

  it('an address that bounced before (422 / 406) is given up; nothing else is', async () => {
    const bounced = await failure(() =>
      json(422, {
        ErrorCode: 406,
        Message: `You tried to send to recipient(s) that have been marked as inactive: ${TO}`,
      }),
    );
    expect(bounced).toMatchObject({ permanent: true, code: 'postmark_422_406' });

    // An unverified sender domain (300) or an account still waiting for approval (413) start
    // working once fixed: retried.
    for (const code of [300, 413]) {
      expect(
        await failure(() => json(422, { ErrorCode: code, Message: `Invalid 'To' address: ${TO}` })),
      ).toMatchObject({
        permanent: false,
        code: `postmark_422_${code}`,
      });
    }
    expect(await failure(() => json(401, { ErrorCode: 10, Message: 'Bad token' }))).toMatchObject({
      permanent: false,
      code: 'postmark_401_10',
    });
    expect(await failure(() => json(503, {}))).toMatchObject({ permanent: false });
    expect(await failure(() => new Response('<html>oops</html>', { status: 500 }))).toMatchObject({
      permanent: false,
      code: 'postmark_500_none',
    });
    // A 200 that isn't a success is not taken as sent.
    expect(await failure(() => json(200, { ErrorCode: 1, Message: 'odd' }))).toMatchObject({
      permanent: false,
    });
  });

  it('a network failure or a timeout is retried', async () => {
    const e = await failure(() => Promise.reject(new TypeError('fetch failed')));
    expect(e).toMatchObject({ permanent: false, code: 'postmark_unreachable' });
  });

  it('password emails go through the same request (welcome = set-password link)', async () => {
    const { mailer, calls } = postmark(() => json(200, { MessageID: 'pm-9', ErrorCode: 0 }));
    await mailer.sendPasswordLink({
      to: TO,
      firstName: 'Avery',
      kind: 'set',
      url: 'https://voyageforgood.org/reset-password#token=abc.def',
      expiresIn: '7 days',
    });
    const body = JSON.parse(calls[0]!.init.body as string) as { Tag: string; TextBody: string };
    expect(body.Tag).toBe('password_set');
    expect(body.TextBody).toContain('\nhttps://voyageforgood.org/reset-password#token=abc.def\n');
  });
});
