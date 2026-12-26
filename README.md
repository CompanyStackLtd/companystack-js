# CompanyStack for JavaScript and TypeScript: Companies House data, with filed accounts as figures

The client for the [CompanyStack API](https://companystack.co.uk/docs?utm_source=npm) (CoIntel™ by CompanyStack): UK company data from Companies House. It covers company search and profiles, officers, persons with significant control, filing history, financials parsed from filed accounts, health scores, KYB checks, the register change feed and your company lists.

**Who uses it.** Developers adding UK company checks to a product or a back office: customer and supplier onboarding (KYB), credit control, CRM enrichment and watching companies for changes.

- Typed: requests and the core responses (`Company`, `HealthScore`, `FinancialHistory`, `KybCheckResult`…) are TypeScript types generated from the OpenAPI spec.
- Zero runtime dependencies, built on `fetch`. Works in Node 18+, Deno and Bun, as ESM or CommonJS.
- Retries a 429 after `Retry-After`, and retries 5xx and network errors on reads.
- Async iterators for paginated endpoints: search, filings, list items, the change feed, KYB checks and prospects.

## Install

```bash
npm install companystack
```

## Quick start

Get an API key (it starts with `cs_`) by [signing up free](https://companystack.co.uk/signup?product=api&utm_source=npm): no card, 1,000 requests a day on the Free plan. Then set it in `COMPANYSTACK_API_KEY`, or pass `apiKey`.

```ts
import { CompanyStack } from 'companystack';

const cs = new CompanyStack(); // reads COMPANYSTACK_API_KEY

const { results } = await cs.searchCompanies({ q: 'tesco', limit: 5 });
for (const c of results) console.log(c.company_number, c.company_name, c.company_status);

const tesco = await cs.getCompany('00445790');
console.log(tesco.accounts?.next_due);
```

That prints (read on 26 December 2026):

```text
00445790 TESCO PLC active
08629715 TESCO CORPORATE TREASURY SERVICES PLC active
07251526 TESCO PROPERTY FINANCE 3 PLC active
07455552 TESCO PROPERTY FINANCE 4 PLC active
07004310 TESCO PROPERTY FINANCE 2 PLC active
2027-08-26
```

CommonJS works too: `const { CompanyStack } = require('companystack');`

Use it on a server. Your key is a secret, and the API does not accept browser requests from other websites.

## Command line

The package includes a `companystack` command. Run it without installing:

```bash
npx companystack login                 # paste your key; it is checked, then saved for you only (file mode 0600)
npx companystack search tesco
npx companystack company 00445790
npx companystack officers 00445790     # Starter plan or pay-as-you-go credits
npx companystack psc 00445790          # Starter plan or pay-as-you-go credits
npx companystack company 00445790 --json
```

```text
$ npx companystack company 445790
Name:                             TESCO PLC
Number:                           00445790
Status:                           active
...
https://companystack.co.uk/company/00445790
```

The key comes from `COMPANYSTACK_API_KEY`, else from the file `companystack login` writes (`~/.config/companystack/config.json`, or `%APPDATA%\companystack\config.json` on Windows). The command never takes a key as an argument, so it stays out of your shell history. `echo "$KEY" | npx companystack login` works in scripts. `companystack whoami` shows the plan and today's usage; `companystack logout` deletes the saved key.

Errors say what to do: no key points you to the free sign-up, and a Free key asking for officers or persons with significant control gets the upgrade link. Exit codes: 0 done, 1 the API refused or failed, 2 a usage or set-up problem.

## Examples

```ts
// Officers and beneficial owners (Starter plan and above)
const officers = await cs.listOfficers('00445790');
const pscs = await cs.listPersonsWithSignificantControl('00445790');

// Financials from filed accounts. Money values are whole pounds (GBP) as filed, not pence.
const history = await cs.getFinancialHistory('06450847');
for (const p of history.periods) console.log(p.balance_sheet_date, p.net_assets, p.turnover);

// Health score: a rules-based 0–100 indicator (not a credit rating)
const score = await cs.getHealthScore('06450847');
console.log(score.overall_score, score.grade, score.risk_level);

// KYB check. Each call uses quota and stores a record on your account.
const check = await cs.runKybCheck({ company_number: '06450847', expected_name: 'Club Free Spirit Limited', reference: 'client-42' });
console.log(check.outcome, check.reason_codes);

// Every search result, fetching pages as you go
for await (const c of cs.iterateSearchCompanies({ q: 'bakery', town: 'LEEDS' }, { maxItems: 200 })) {
  console.log(c.company_name);
}

// The change feed: keep the cursor and resume from it next time
const page = await cs.listChanges({ types: 'added,dissolved', postcode: 'LS' });
const cursor = page.next_cursor;

// Your lists
const { lists } = await cs.listLists();
await cs.addListItems(42, { items: [{ company_number: '00445790', custom_ref: 'CL-0042' }] });
```

Every endpoint in the [API reference](https://api.companystack.co.uk/docs) has a method named after its `operationId`.

## Errors

Every failure throws a subclass of `CompanyStackError`, which carries `status`, `code`, `body`, `upgradeUrl` and `retryAfter`:

| Class | When |
| --- | --- |
| `AuthenticationError` | 401: the key is missing, malformed or revoked |
| `PermissionDeniedError` | 403: your plan does not include the endpoint (`code === 'plan_upgrade_required'`; see `upgradeUrl`) |
| `NotFoundError` | 404 |
| `ValidationError` | 400 or 422 |
| `ConflictError` | 409 |
| `RateLimitError` | 429 after the retries; `retryAfter` gives the seconds to wait |
| `ServerError` | 5xx |
| `ConnectionError` | No response (network error or timeout; `status` is 0) |

```ts
import { PermissionDeniedError, RateLimitError } from 'companystack';

try {
  await cs.getHealthScore('00445790');
} catch (e) {
  if (e instanceof PermissionDeniedError) console.log('Upgrade at', e.upgradeUrl);
  else if (e instanceof RateLimitError) console.log('Try again in', e.retryAfter, 'seconds');
  else throw e;
}
```

## Configuration

```ts
new CompanyStack({
  apiKey: 'cs_…',            // default: COMPANYSTACK_API_KEY
  baseUrl: 'https://api.companystack.co.uk',
  timeoutMs: 30_000,         // per attempt
  maxRetries: 2,             // 429 on any method; 5xx and network errors on GET
  maxRetryDelayMs: 60_000,   // cap on Retry-After waits
  fetch: customFetch,        // e.g. a proxy-aware fetch
});
```

Each method also takes `{ signal, headers, timeoutMs, maxRetries }` as its last argument. After each call, `cs.lastRateLimit` holds the rate-limit headers. What each plan includes, and its limits, is on the [pricing page](https://companystack.co.uk/pricing?product=api&utm_source=npm).

## Development

`src/generated.ts` is generated from the [OpenAPI specification](https://api.companystack.co.uk/openapi.json) and is replaced on each release, so send changes to `src/core.ts` (the runtime) or open an issue.

```bash
npm install
npm test          # builds ESM and CJS, then runs the tests against a local mock server (no network, no key)
```

## Pricing

Free API plan: £0, 1,000 requests a day, 30 a minute, no card: search (first page, up to 10 results), autocomplete and full company profiles. Starter: £29/month or £288/year, adding officers, owners (PSC), filing history, filed accounts and health scores. Pay as you go, without a monthly plan: prepaid credits from £10 (1,000 credits), used only for calls your plan does not include. Current prices and limits: [companystack.co.uk/pricing](https://companystack.co.uk/pricing?product=api).

## Other ways to use the same data

- In code: the [Python client](https://github.com/CompanyStackLtd/companystack-python) and the JavaScript and TypeScript client (this repository) cover the whole API, including figures from filed accounts, health scores, KYB checks and the register change feed.
- In an assistant: the [MCP server](https://github.com/CompanyStackLtd/companystack-mcp) for Claude, Cursor and other MCP clients.
- In an agent framework: [LangChain tools](https://github.com/CompanyStackLtd/langchain-companystack), [CrewAI tools](https://github.com/CompanyStackLtd/crewai-companystack) and a [Composio toolkit](https://github.com/CompanyStackLtd/composio-companystack).
- Without code: [n8n nodes](https://github.com/CompanyStackLtd/n8n-nodes-companystack) and [Clay recipes](https://github.com/CompanyStackLtd/companystack-clay).
- How this differs from the Companies House API: [the comparison](https://companystack.co.uk/compare/companies-house).

## About the data

The data is a copy of public registers (Companies House and the others listed at [companystack.co.uk/data-sources](https://companystack.co.uk/data-sources)), as CompanyStack holds them, and can be incomplete or out of date. Register details and accounts figures are the company's own filings, shown as filed: CompanyStack does not audit or verify them. Health scores and KYB results are indicators that support your own checks, not credit ratings or advice.

Contains public sector information licensed under the [Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/). CompanyStack is not affiliated with or endorsed by Companies House.

## Licence

MIT
