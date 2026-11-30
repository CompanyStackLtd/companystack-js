/**
 * Runtime for the generated client: fetch, retries, errors and pagination.
 * Hand-written; generated.ts builds the typed methods on top of it.
 * No runtime dependencies: needs a global fetch (Node 18+, Deno, Bun, browsers).
 */

export const DEFAULT_BASE_URL = 'https://api.companystack.co.uk';
export const SDK_VERSION = '0.1.0';

export interface ClientOptions {
  /** Your API key (starts with cs_). Defaults to the COMPANYSTACK_API_KEY environment variable. */
  apiKey?: string;
  /** Defaults to https://api.companystack.co.uk. */
  baseUrl?: string;
  /**
   * Retries after a 429 or 5xx (5xx and network errors only for GET), and for a write that CompanyStack kept during an
   * outage (503 with X-Request-Journaled: true), sent again with the same Idempotency-Key. Default 2.
   */
  maxRetries?: number;
  /** Per-attempt timeout in milliseconds. Default 30,000. */
  timeoutMs?: number;
  /** Longest wait between retries in milliseconds, whatever Retry-After says. Default 60,000. */
  maxRetryDelayMs?: number;
  /** A fetch implementation (defaults to globalThis.fetch). */
  fetch?: typeof fetch;
  /** Extra headers sent with every request. */
  headers?: Record<string, string>;
}

export interface RequestOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
  /**
   * The Idempotency-Key of a write (POST, PUT, PATCH, DELETE). Every write is sent with one: this value, or a new UUID
   * made for the call. Send the same value again to repeat an action whose answer you lost: CompanyStack answers it from
   * the first time and never acts twice. The key used is on any error as `idempotencyKey`.
   */
  idempotencyKey?: string;
}

export interface RateLimitInfo {
  limit?: number;
  remaining?: number;
  /** Unix seconds */
  reset?: number;
  dailyLimit?: number;
  dailyRemaining?: number;
}

/** Any non-2xx response, or a request that never got one (status 0). */
export class CompanyStackError extends Error {
  readonly status: number;
  /** Stable machine-readable code from the body, e.g. plan_upgrade_required, rate_limited */
  readonly code?: string;
  readonly body: unknown;
  readonly headers?: Headers;
  /** Where to upgrade, on plan and quota errors */
  readonly upgradeUrl?: string;
  /** Seconds to wait, on a 429 */
  readonly retryAfter?: number;
  /** The Idempotency-Key the write was sent with: send the same request with it to get its result without acting twice */
  idempotencyKey?: string;
  /** CompanyStack kept the write during an outage (X-Request-Journaled: true) and will carry it out */
  readonly journaled?: boolean;

  constructor(message: string, init: { status: number; body?: unknown; headers?: Headers; cause?: unknown }) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = new.target.name;
    this.status = init.status;
    this.body = init.body;
    this.headers = init.headers;
    const b = (init.body && typeof init.body === 'object' ? init.body : {}) as Record<string, unknown>;
    if (typeof b.code === 'string') this.code = b.code;
    if (typeof b.upgrade_url === 'string') this.upgradeUrl = b.upgrade_url;
    const ra = Number(init.headers?.get('retry-after') ?? b.retry_after_seconds);
    if (Number.isFinite(ra) && ra > 0) this.retryAfter = ra;
    if (init.headers?.get('x-request-journaled') === 'true') this.journaled = true;
  }
}
/** 400 / 422: the request was invalid. */
export class ValidationError extends CompanyStackError {}
/** 401: missing, malformed or revoked API key. */
export class AuthenticationError extends CompanyStackError {}
/** 403: the plan does not include this endpoint (see upgradeUrl), or the key may not call it. */
export class PermissionDeniedError extends CompanyStackError {}
/** 404 */
export class NotFoundError extends CompanyStackError {}
/** 409 */
export class ConflictError extends CompanyStackError {}
/** 429: rate limit reached after the retries (see retryAfter). */
export class RateLimitError extends CompanyStackError {}
/** 5xx */
export class ServerError extends CompanyStackError {}
/** The request did not get a response (network error or timeout). */
export class ConnectionError extends CompanyStackError {}

function errorFor(status: number, body: unknown, headers: Headers): CompanyStackError {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const message = `${status} ${typeof b.error === 'string' ? b.error : typeof body === 'string' && body ? body.slice(0, 200) : 'request failed'}`;
  const init = { status, body, headers };
  if (status === 400 || status === 422) return new ValidationError(message, init);
  if (status === 401) return new AuthenticationError(message, init);
  if (status === 403) return new PermissionDeniedError(message, init);
  if (status === 404) return new NotFoundError(message, init);
  if (status === 409) return new ConflictError(message, init);
  if (status === 429) return new RateLimitError(message, init);
  if (status >= 500) return new ServerError(message, init);
  return new CompanyStackError(message, init);
}

export interface Operation {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  query?: object;
  body?: unknown;
  responseType?: 'json' | 'text' | 'arrayBuffer' | 'none';
  /** false for public endpoints (no key sent) */
  auth?: boolean;
}

/** A new Idempotency-Key (a UUID): crypto.randomUUID where there is one (Node 19+, browsers, Deno, Bun). */
function newKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16);
    return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason); return; }
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

function envKey(): string | undefined {
  const g = globalThis as { process?: { env?: Record<string, string | undefined> } };
  return g.process?.env?.COMPANYSTACK_API_KEY;
}

export class CompanyStackCore {
  readonly baseUrl: string;
  /** Rate-limit headers from the most recent response. */
  lastRateLimit: RateLimitInfo = {};
  protected readonly apiKey?: string;
  protected readonly maxRetries: number;
  protected readonly timeoutMs: number;
  protected readonly maxRetryDelayMs: number;
  protected readonly fetchImpl: typeof fetch;
  protected readonly extraHeaders: Record<string, string>;

  constructor(options: ClientOptions = {}) {
    this.apiKey = options.apiKey ?? envKey();
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.maxRetries = options.maxRetries ?? 2;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? 60_000;
    const f = options.fetch ?? globalThis.fetch;
    if (!f) throw new Error('No fetch available: pass options.fetch (Node 18+ has one built in).');
    this.fetchImpl = f.bind(globalThis);
    this.extraHeaders = options.headers ?? {};
  }

  /** Encode one path segment. */
  protected segment(value: string | number): string {
    return encodeURIComponent(String(value));
  }

  protected buildUrl(op: Operation): string {
    const url = new URL(this.baseUrl + op.path);
    for (const [k, v] of Object.entries((op.query ?? {}) as Record<string, unknown>)) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    return url.toString();
  }

  /** Delay before retry `attempt` (0-based): Retry-After when given, else exponential backoff with jitter. */
  protected retryDelayMs(attempt: number, retryAfter: string | null): number {
    const seconds = Number(retryAfter);
    const ms = Number.isFinite(seconds) && seconds >= 0 && retryAfter !== null
      ? seconds * 1000
      : Math.min(8000, 500 * 2 ** attempt) * (0.75 + Math.random() * 0.5);
    return Math.min(ms, this.maxRetryDelayMs);
  }

  protected async request<T>(op: Operation, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      Accept: op.responseType === 'text' ? 'text/*' : op.responseType === 'arrayBuffer' ? '*/*' : 'application/json',
      ...this.extraHeaders,
      ...options.headers,
    };
    if (op.auth !== false && this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (op.body !== undefined) headers['Content-Type'] = 'application/json';
    // User-Agent is a forbidden header in browsers; send it only where it can be set
    if (typeof (globalThis as { window?: unknown }).window === 'undefined') headers['User-Agent'] = `companystack-js/${SDK_VERSION}`;
    const url = this.buildUrl(op);
    const maxRetries = options.maxRetries ?? this.maxRetries;
    const idempotent = op.method === 'GET';
    // Every write carries an Idempotency-Key (the caller's, or one made for this call and kept for its retries): a write
    // CompanyStack lists as keyed is carried out once however often it is sent, and is kept through an outage
    let idempotencyKey: string | undefined;
    if (!idempotent) {
      const given = Object.entries(headers).find(([k]) => k.toLowerCase() === 'idempotency-key');
      idempotencyKey = given?.[1] ?? options.idempotencyKey ?? newKey();
      if (!given) headers['Idempotency-Key'] = idempotencyKey;
    }
    const withKey = <E extends CompanyStackError>(err: E): E => { if (idempotencyKey) err.idempotencyKey = idempotencyKey; return err; };

    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs);
      const signal = options.signal ? anySignal([options.signal, timeout]) : timeout;
      let res: Response;
      try {
        res = await this.fetchImpl(url, { method: op.method, headers, body: op.body === undefined ? undefined : JSON.stringify(op.body), signal });
      } catch (err) {
        if (options.signal?.aborted) throw err;
        if (idempotent && attempt < maxRetries) { await sleep(this.retryDelayMs(attempt, null), options.signal); continue; }
        throw withKey(new ConnectionError(`Could not reach ${this.baseUrl}: ${err instanceof Error ? err.message : String(err)}`, { status: 0, cause: err }));
      }
      this.recordRateLimit(res.headers);

      // A 429 is refused before the request is processed, so any method can be retried; a write CompanyStack kept
      // (X-Request-Journaled) is asked for again with its key, which returns its result once it has been carried out
      const kept = idempotencyKey !== undefined && res.headers.get('x-request-journaled') === 'true';
      const retryable = res.status === 429 || kept || (idempotent && res.status >= 500 && res.status !== 501);
      if (retryable && attempt < maxRetries) {
        await res.body?.cancel().catch(() => {});
        await sleep(this.retryDelayMs(attempt, res.headers.get('retry-after')), options.signal);
        continue;
      }

      if (!res.ok) {
        const text = await res.text();
        let body: unknown = text;
        try { body = text ? JSON.parse(text) : null; } catch { /* keep text */ }
        throw withKey(errorFor(res.status, body, res.headers));
      }
      if (op.responseType === 'none') { await res.body?.cancel().catch(() => {}); return undefined as T; }
      if (op.responseType === 'text') return (await res.text()) as T;
      if (op.responseType === 'arrayBuffer') return (await res.arrayBuffer()) as T;
      const text = await res.text();
      return (text ? JSON.parse(text) : null) as T;
    }
  }

  private recordRateLimit(h: Headers) {
    const n = (name: string) => { const v = h.get(name); return v === null ? undefined : Number(v); };
    if (h.get('x-ratelimit-limit') === null) return;
    this.lastRateLimit = {
      limit: n('x-ratelimit-limit'), remaining: n('x-ratelimit-remaining'), reset: n('x-ratelimit-reset'),
      dailyLimit: n('x-ratelimit-daily-limit'), dailyRemaining: n('x-ratelimit-daily-remaining'),
    };
  }

  /** Walk an offset-paginated endpoint. */
  protected async *paginateOffset<T>(
    fetchPage: (params: Record<string, unknown>) => Promise<Record<string, unknown>>,
    params: object,
    shape: { items: string; total?: string; defaultLimit?: number },
    maxItems = Infinity,
  ): AsyncGenerator<T> {
    const p0 = params as Record<string, unknown>;
    let offset = Number(p0.offset ?? 0);
    let yielded = 0;
    for (;;) {
      const page = await fetchPage({ ...params, offset });
      const items = (page[shape.items] as T[] | undefined) ?? [];
      const served = page.offset === undefined ? offset : Number(page.offset);
      // The server did not honour offset (the Free plan returns the first page again): stop, without repeating it
      if (served !== offset) return;
      for (const item of items) {
        if (yielded >= maxItems) return;
        yield item;
        yielded++;
      }
      const limit = Number(page.limit ?? p0.limit ?? shape.defaultLimit ?? items.length);
      const total = shape.total ? Number(page[shape.total]) : NaN;
      if (!items.length || items.length < limit) return;
      offset += items.length;
      if (Number.isFinite(total) && offset >= total) return;
    }
  }

  /** Walk a cursor-paginated endpoint (next_cursor / has_more). */
  protected async *paginateCursor<T>(
    fetchPage: (params: Record<string, unknown>) => Promise<Record<string, unknown>>,
    params: object,
    shape: { items: string },
    maxItems = Infinity,
  ): AsyncGenerator<T> {
    let cursor = (params as Record<string, unknown>).cursor as string | undefined;
    let yielded = 0;
    for (;;) {
      const page = await fetchPage({ ...params, cursor });
      for (const item of (page[shape.items] as T[] | undefined) ?? []) {
        if (yielded >= maxItems) return;
        yield item;
        yielded++;
      }
      const next = page.next_cursor as string | null | undefined;
      if (!page.has_more || !next || next === cursor) return;
      cursor = next;
    }
  }
}

function anySignal(signals: AbortSignal[]): AbortSignal {
  const any = (AbortSignal as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (any) return any(signals);
  const controller = new AbortController();
  for (const s of signals) {
    if (s.aborted) { controller.abort(s.reason); break; }
    s.addEventListener('abort', () => controller.abort(s.reason), { once: true });
  }
  return controller.signal;
}
