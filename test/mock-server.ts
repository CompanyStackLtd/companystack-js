/**
 * A stand-in for the CompanyStack API, enough to exercise the client:
 * auth, paging (offset and cursor), retries (429 / 503), errors and non-JSON responses.
 *
 * Keys: cs_test (paid), cs_free (Free: search ignores offset, Starter endpoints 403),
 * cs_revoked (GET /auth/usage answers 401).
 * Behaviour switches (per server): failNext(status, times, retryAfter).
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Seen { method: string; path: string; query: Record<string, string>; headers: Record<string, string | string[] | undefined>; body: unknown }

export interface MockServer {
  url: string;
  seen: Seen[];
  failNext(status: number, times: number, retryAfter?: string, journaled?: boolean): void;
  close(): Promise<void>;
}

const COMPANIES = Array.from({ length: 25 }, (_, i) => ({
  company_number: String(10000000 + i), company_name: `EXAMPLE ${i} LIMITED`, company_status: 'active',
}));
const CHANGES = Array.from({ length: 7 }, (_, i) => ({ id: `chg_${i + 1}`, company_number: String(10000000 + i), change_type: 'added' }));

export async function startMockServer(): Promise<MockServer> {
  const seen: Seen[] = [];
  let failure: { status: number; times: number; retryAfter?: string; journaled?: boolean } | null = null;

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://mock');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : undefined;
    const query = Object.fromEntries(url.searchParams);
    seen.push({ method: req.method ?? 'GET', path: url.pathname, query, headers: req.headers, body });
    const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'X-RateLimit-Limit': '60', 'X-RateLimit-Remaining': '59', 'X-RateLimit-Reset': '1790000000', ...headers });
      res.end(JSON.stringify(payload));
    };

    if (url.pathname === '/samples/index.json') return send(200, { schema: 1, companies: [] });

    if (failure && failure.times > 0) {
      failure.times--;
      const { status, retryAfter, journaled } = failure;
      return send(status, status === 429
        ? { error: 'Rate limit exceeded', code: 'rate_limited', limit: 60, window: 'minute', retry_after_seconds: Number(retryAfter ?? 1), upgrade_url: 'https://companystack.co.uk/pricing?product=api' }
        : { error: 'Companies House is not responding right now.', code: 'upstream_unavailable' },
      { ...(retryAfter !== undefined ? { 'Retry-After': retryAfter } : {}), ...(journaled ? { 'X-Request-Journaled': 'true' } : {}) });
    }

    const key = req.headers.authorization?.replace(/^Bearer /, '');
    if (!key) return send(401, { error: 'Authentication required' });
    const free = key === 'cs_free';

    let m: RegExpMatchArray | null;
    if (url.pathname === '/company/search') {
      const limit = Math.min(Number(query.limit ?? 20), free ? 10 : 100);
      const offset = free ? 0 : Number(query.offset ?? 0);
      return send(200, { total: COMPANIES.length, total_capped: false, limit, offset, query: query.q, results: COMPANIES.slice(offset, offset + limit) });
    }
    if ((m = url.pathname.match(/^\/company\/([A-Z0-9]+)$/))) {
      if (m[1] === '99999999') return send(404, { error: 'Company not found' });
      return send(200, { company_number: m[1], company_name: 'TESCO PLC', company_status: 'active' });
    }
    if (url.pathname === '/auth/usage') {
      if (key === 'cs_revoked') return send(401, { error: 'Invalid or revoked API key' });
      return send(200, { success: true, plan: free ? 'free' : 'starter', today: { calls: 2, limit: free ? 1000 : 10000, remaining: 998 } });
    }
    if ((m = url.pathname.match(/^\/(officers|psc)\/company\/([A-Z0-9]+)$/))) {
      if (free) return send(403, { error: 'This endpoint needs the Starter API plan or above', code: 'plan_upgrade_required', current_plan: 'free', required_plan: 'starter', upgrade_url: 'https://companystack.co.uk/pricing?product=api' });
      if (m[1] === 'officers') return send(200, { company_number: m[2], total_results: 1, items: [{ name: 'SMITH, Jane', officer_role: 'director', appointed_on: '2019-05-01', resigned_on: null, date_of_birth: { month: 4, year: 1970 } }] });
      return send(200, { company_number: m[2], total: 1, active: 1, items: [{ name: 'Example Holdings Ltd', natures_of_control: ['ownership-of-shares-75-to-100-percent'], notified_on: '2016-04-06', ceased_on: null }] });
    }
    if (url.pathname.startsWith('/intelligence/health/')) {
      if (free) return send(403, { error: 'This endpoint needs the Starter API plan or above', code: 'plan_upgrade_required', current_plan: 'free', required_plan: 'starter', upgrade_url: 'https://companystack.co.uk/pricing?product=api' });
      return send(200, { overall_score: 85, grade: 'A', risk_level: 'very_low' });
    }
    if (url.pathname === '/kyb/check' && req.method === 'POST') {
      return send(200, { check_id: 'kyb_3f9a1c0d5e7b2a4c6d8e0f12', company_number: body.company_number, outcome: 'pass', reason_codes: [], checks: [], checked_at: '2026-09-30T10:00:00.000Z' });
    }
    if (url.pathname === '/changes') {
      const start = query.cursor ? Number(Buffer.from(query.cursor, 'base64url').toString()) : 0;
      const limit = Number(query.limit ?? 3);
      const data = CHANGES.slice(start, start + limit);
      const next = start + data.length;
      return send(200, { data, next_cursor: Buffer.from(String(next)).toString('base64url'), has_more: next < CHANGES.length });
    }
    if ((m = url.pathname.match(/^\/lists\/(\d+)\/export\.csv$/))) {
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8' });
      return res.end('company_number,company_name\n00445790,TESCO PLC\n');
    }
    if ((m = url.pathname.match(/^\/lists\/(\d+)\/items$/)) && req.method === 'POST') {
      return send(201, { added: body.items.map((i: { company_number: string }) => i.company_number), updated: [], already_on_list: [], not_found: [], over_limit: [] });
    }
    if ((m = url.pathname.match(/^\/psc\/network\/(.+)$/))) {
      return send(200, { search_name: decodeURIComponent(m[1]).toUpperCase(), companies: [] });
    }
    return send(404, { error: 'Not found' });
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    failNext(status, times, retryAfter, journaled) { failure = { status, times, retryAfter, journaled }; },
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}
