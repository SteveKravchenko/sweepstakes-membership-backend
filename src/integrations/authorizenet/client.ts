/**
 * Low-level Authorize.Net JSON API client (docs/08-authorize-net-reference.md §1).
 *
 * - The API converts JSON to XML, so ELEMENT ORDER MATTERS. Callers build bodies in XSD order;
 *   this client only adds `merchantAuthentication` (always first).
 * - Responses may start with a UTF-8 BOM and may or may not be wrapped in a root key.
 * - A network error, timeout, non-200 status, or unreadable body means the OUTCOME IS
 *   UNKNOWN: for a charge, that is never "not charged" (08 §13). It throws
 *   GatewayUnknownOutcomeError, which callers must handle without charging again.
 * - Credentials are never logged or put in errors.
 */

export const ANET_ENDPOINTS = {
  sandbox: 'https://apitest.authorize.net/xml/v1/request.api',
  production: 'https://api.authorize.net/xml/v1/request.api',
} as const;

export type AnetEnvironment = keyof typeof ANET_ENDPOINTS;

/** The REST API (webhook management, 08 §10): HTTP Basic auth with the same credentials. */
export const ANET_REST_ENDPOINTS = {
  sandbox: 'https://apitest.authorize.net/rest/v1/',
  production: 'https://api.authorize.net/rest/v1/',
} as const satisfies Record<AnetEnvironment, string>;

export interface AnetClientOptions {
  environment: AnetEnvironment;
  apiLoginId: string;
  transactionKey: string;
  /** Default 25 s: under our function limit, above the usual response time (08 §1). */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** We don't know whether Authorize.Net acted on the request. */
export class GatewayUnknownOutcomeError extends Error {
  override name = 'GatewayUnknownOutcomeError';
  constructor(
    readonly method: string,
    reason: string,
  ) {
    super(`Authorize.Net ${method}: outcome unknown (${reason})`);
  }
}

export interface AnetMessage {
  code: string;
  text: string;
}

export interface AnetResponse {
  resultCode: 'Ok' | 'Error';
  messages: AnetMessage[];
  body: Record<string, unknown>;
}

export class AuthorizeNetClient {
  readonly #endpoint: string;
  readonly #restEndpoint: string;
  readonly #auth: { name: string; transactionKey: string };
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: AnetClientOptions) {
    this.#endpoint = ANET_ENDPOINTS[options.environment];
    this.#restEndpoint = ANET_REST_ENDPOINTS[options.environment];
    this.#auth = { name: options.apiLoginId, transactionKey: options.transactionKey };
    this.#timeoutMs = options.timeoutMs ?? 25_000;
    this.#fetch = options.fetch ?? fetch;
  }

  /**
   * Calls `<method>Request` with `fields` (already in XSD order, `refId` first if used).
   * Returns the parsed response; throws GatewayUnknownOutcomeError when we can't tell.
   */
  async call(method: string, fields: Record<string, unknown>): Promise<AnetResponse> {
    const body = JSON.stringify({
      [`${method}Request`]: { merchantAuthentication: this.#auth, ...fields },
    });

    let response: Response;
    try {
      response = await this.#fetch(this.#endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      const reason = (error as Error).name === 'TimeoutError' ? 'timeout' : 'network error';
      throw new GatewayUnknownOutcomeError(method, reason);
    }
    if (response.status !== 200) {
      throw new GatewayUnknownOutcomeError(method, `HTTP ${response.status}`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(stripBom(await response.text()));
    } catch {
      throw new GatewayUnknownOutcomeError(method, 'unreadable response');
    }
    return parseEnvelope(method, parsed);
  }

  /** A read-only REST GET (e.g. `webhooks`). Throws GatewayUnknownOutcomeError on any problem. */
  async restGet(path: string): Promise<unknown> {
    const credentials = Buffer.from(`${this.#auth.name}:${this.#auth.transactionKey}`).toString(
      'base64',
    );
    let response: Response;
    try {
      response = await this.#fetch(`${this.#restEndpoint}${path}`, {
        method: 'GET',
        headers: { Authorization: `Basic ${credentials}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      const reason = (error as Error).name === 'TimeoutError' ? 'timeout' : 'network error';
      throw new GatewayUnknownOutcomeError(`rest:${path}`, reason);
    }
    if (response.status !== 200) {
      throw new GatewayUnknownOutcomeError(`rest:${path}`, `HTTP ${response.status}`);
    }
    try {
      return JSON.parse(stripBom(await response.text())) as unknown;
    } catch {
      throw new GatewayUnknownOutcomeError(`rest:${path}`, 'unreadable response');
    }
  }
}

const BYTE_ORDER_MARK = 0xfeff;

/** Authorize.Net JSON responses can start with a UTF-8 byte order mark (08 §1). */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === BYTE_ORDER_MARK ? text.slice(1) : text;
}

export function parseEnvelope(method: string, parsed: unknown): AnetResponse {
  if (!isObject(parsed)) throw new GatewayUnknownOutcomeError(method, 'unexpected response');
  // Some responses are wrapped in `<method>Response`, some are not (08 §1).
  const wrapped = parsed[`${method}Response`];
  const body = isObject(wrapped) ? wrapped : parsed;
  const messages = body.messages;
  if (!isObject(messages)) throw new GatewayUnknownOutcomeError(method, 'no messages');
  const resultCode = messages.resultCode === 'Ok' ? 'Ok' : 'Error';
  return {
    resultCode,
    messages: listOf(messages.message, 'message').map((m) => ({
      code: str(isObject(m) ? m.code : undefined),
      text: str(isObject(m) ? m.text : undefined),
    })),
    body,
  };
}

// ---------------------------------------------------------------------------
// Tolerant readers: JSON lists may be arrays, `{ item: [...] }`, or a single object (08 §1).
// ---------------------------------------------------------------------------

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `value` as a list; unwraps `{ [inner]: … }` and single items. */
export function listOf(value: unknown, inner?: string): unknown[] {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value;
  if (inner && isObject(value) && inner in value) return listOf(value[inner]);
  return [value];
}

/** A string field, accepting numbers (some fields come back as numbers). */
export function str(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
}
