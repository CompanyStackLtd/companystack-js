import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  CompanyStack, AuthenticationError, NotFoundError, PermissionDeniedError, RateLimitError, ServerError, ConnectionError,
  API_VERSION, type Company, type HealthScore,
} from '../dist/esm/index.js';
import { startMockServer, type MockServer } from './mock-server.js';

let api: MockServer;
before(async () => { api = await startMockServer(); });
after(async () => { await api.close(); });

const client = (apiKey = 'cs_test', extra: Record<string, unknown> = {}) => new CompanyStack({ apiKey, baseUrl: api.url, maxRetryDelayMs: 50, ...extra });
const last = () => api.seen[api.seen.length - 1];

describe('requests', () => {
  it('sends the key, builds paths and query strings, and parses typed JSON', async () => {
    const cs = client();
    const company: Company = await cs.getCompany('00445790');
    assert.equal(company.company_name, 'TESCO PLC');
    assert.equal(last().headers.authorization, 'Bearer cs_test');
    assert.match(String(last().headers['user-agent']), /^companystack-js\//);
    await cs.searchCompanies({ q: 'tesco', postcode: 'AL7', limit: 5 });
    assert.equal(last().path, '/company/search');
    assert.deepEqual(last().query, { q: 'tesco', postcode: 'AL7', limit: '5' });
    assert.equal(cs.lastRateLimit.limit, 60);
    assert.equal(typeof API_VERSION, 'string');
  });

  it('encodes path segments', async () => {
    await client().getPscNetwork('Jane Smith/Jones');
    assert.equal(last().path, '/psc/network/Jane%20Smith%2FJones');
  });

  it('POSTs JSON bodies', async () => {
    const r = await client().runKybCheck({ company_number: '00445790', expected_name: 'Tesco PLC', reference: 'client-1' });
    assert.equal(r.outcome, 'pass');
    assert.equal(last().method, 'POST');
    assert.equal(last().headers['content-type'], 'application/json');
    assert.deepEqual(last().body, { company_number: '00445790', expected_name: 'Tesco PLC', reference: 'client-1' });
    const added = await client().addListItems(42, { items: [{ company_number: '00445790', tags: ['VIP'] }] });
    assert.deepEqual(added.added, ['00445790']);
  });

  it('returns text for CSV and sends no key to public endpoints', async () => {
    const csv = await client().exportListCsv(42);
    assert.match(csv, /^company_number,company_name\n/);
    await client().getSamplesIndex();
    assert.equal(last().headers.authorization, undefined);
  });

  it('reads COMPANYSTACK_API_KEY from the environment', async () => {
    process.env.COMPANYSTACK_API_KEY = 'cs_test';
    try {
      await new CompanyStack({ baseUrl: api.url }).getCompany('00445790');
      assert.equal(last().headers.authorization, 'Bearer cs_test');
    } finally { delete process.env.COMPANYSTACK_API_KEY; }
  });
});

describe('errors', () => {
  it('maps status codes to error classes with the body fields', async () => {
    await assert.rejects(client('').getCompany('00445790'), AuthenticationError);
    await assert.rejects(client().getCompany('99999999'), (e: unknown) => e instanceof NotFoundError && e.status === 404);
    await assert.rejects(client('cs_free').getHealthScore('00445790'), (e: unknown) => {
      if (!(e instanceof PermissionDeniedError)) return false;
      assert.equal(e.code, 'plan_upgrade_required');
      assert.equal(e.upgradeUrl, 'https://companystack.co.uk/pricing?product=api');
      return true;
    });
  });

  it('reports a connection failure', async () => {
    const cs = new CompanyStack({ apiKey: 'cs_test', baseUrl: 'http://127.0.0.1:9', maxRetries: 0 });
    await assert.rejects(cs.getCompany('00445790'), (e: unknown) => e instanceof ConnectionError && (e as ConnectionError).status === 0);
  });
});

describe('retries', () => {
  it('retries a 429 after Retry-After, for any method', async () => {
    api.failNext(429, 1, '0');
    const n = api.seen.length;
    const r = await client().runKybCheck({ company_number: '00445790' });
    assert.equal(r.outcome, 'pass');
    assert.equal(api.seen.length - n, 2);
  });

  it('gives up with RateLimitError and retryAfter when the limit persists', async () => {
    api.failNext(429, 5, '17');
    await assert.rejects(client('cs_test', { maxRetries: 1 }).getCompany('00445790'), (e: unknown) => {
      if (!(e instanceof RateLimitError)) return false;
      assert.equal((e as RateLimitError).retryAfter, 17);
      return true;
    });
    api.failNext(200, 0);
  });

  it('retries 5xx on GET but not on POST', async () => {
    api.failNext(503, 1);
    assert.equal((await client().getCompany('00445790')).company_number, '00445790');
    api.failNext(503, 1);
    await assert.rejects(client().runKybCheck({ company_number: '00445790' }), ServerError);
  });

  it('sends every write with an Idempotency-Key (its own, or the caller\'s) and no key on reads', async () => {
    await client().runKybCheck({ company_number: '00445790' });
    assert.match(String(last().headers['idempotency-key']), /^[0-9a-f-]{36}$/);
    await client().runKybCheck({ company_number: '00445790' }, { idempotencyKey: 'order-1234-check' });
    assert.equal(last().headers['idempotency-key'], 'order-1234-check');
    await client().getCompany('00445790');
    assert.equal(last().headers['idempotency-key'], undefined);
  });

  it('a write CompanyStack kept during an outage is asked for again with the same key; the error carries the key', async () => {
    api.failNext(503, 1, '0', true);
    const before = api.seen.length;
    assert.equal((await client().runKybCheck({ company_number: '00445790' })).outcome, 'pass');
    const sent = api.seen.slice(before);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].headers['idempotency-key'], sent[1].headers['idempotency-key']);
    api.failNext(503, 5, '0', true);
    const err = await client().runKybCheck({ company_number: '00445790' }, { idempotencyKey: 'order-5678-check' }).then(() => null, (e) => e);
    assert.ok(err instanceof ServerError);
    assert.equal(err.journaled, true);
    assert.equal(err.idempotencyKey, 'order-5678-check');
    api.failNext(200, 0);
  });
});

describe('pagination', () => {
  it('walks offset pages until the total', async () => {
    const names: string[] = [];
    const n = api.seen.length;
    for await (const c of client().iterateSearchCompanies({ q: 'example', limit: 10 })) names.push(c.company_name);
    assert.equal(names.length, 25);
    assert.deepEqual(api.seen.slice(n).map((s) => s.query.offset), ['0', '10', '20']);
  });

  it('stops after one page when the plan ignores offset (Free)', async () => {
    const got = [];
    for await (const c of client('cs_free').iterateSearchCompanies({ q: 'example' })) got.push(c);
    assert.equal(got.length, 10);
  });

  it('honours maxItems', async () => {
    const got = [];
    for await (const c of client().iterateSearchCompanies({ q: 'example', limit: 10 }, { maxItems: 12 })) got.push(c);
    assert.equal(got.length, 12);
  });

  it('follows next_cursor until has_more is false', async () => {
    const ids: string[] = [];
    for await (const e of client().iterateListChanges({ limit: 3 })) ids.push(e.id!);
    assert.deepEqual(ids, ['chg_1', 'chg_2', 'chg_3', 'chg_4', 'chg_5', 'chg_6', 'chg_7']);
  });
});

describe('packaging', () => {
  it('loads from CommonJS too', async () => {
    const require = createRequire(import.meta.url);
    const cjs = require('../dist/cjs/index.js');
    const cs = new cjs.CompanyStack({ apiKey: 'cs_test', baseUrl: api.url });
    const h: HealthScore = await cs.getHealthScore('00445790');
    assert.equal(h.grade, 'A');
    assert.ok(new cjs.NotFoundError('x', { status: 404 }) instanceof cjs.CompanyStackError);
  });
});
