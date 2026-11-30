/**
 * The `companystack` command-line tool.
 *
 *   companystack search <name>      companystack company <number>
 *   companystack officers <number>  companystack psc <number>
 *   companystack login | logout | whoami
 *
 * The API key comes from COMPANYSTACK_API_KEY, else from the config file written by
 * `companystack login` (mode 0600). A key is never accepted as a command-line
 * argument, so it does not end up in shell history or the process list.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CompanyStack } from '../generated.js';
import { CompanyStackError, ConnectionError, SDK_VERSION } from '../core.js';

export const SIGNUP_URL = 'https://companystack.co.uk/signup?product=api&utm_source=cli';
const PRICING_URL = 'https://companystack.co.uk/pricing?product=api&utm_source=cli';

export interface CliIo {
  env: Record<string, string | undefined>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Reads the key for `login` when it is not piped in; resolves to '' when there is no terminal. */
  prompt: (question: string) => Promise<string>;
  /** Text piped to stdin, or null when stdin is a terminal. */
  readStdin: () => Promise<string | null>;
  fetch?: typeof fetch;
  platform?: NodeJS.Platform;
}

const HELP = `companystack ${SDK_VERSION}: UK company data from the CompanyStack API

Usage:
  companystack search <name> [--limit N]   Find companies by name
  companystack company <number>            A company's register profile
  companystack officers <number>           Directors, secretaries and LLP members
  companystack psc <number>                Persons with significant control
  companystack login                       Save your API key (asks for it, or reads it from stdin)
  companystack logout                      Delete the saved key
  companystack whoami                      Show the plan and today's usage for the key in use

Options:
  --json        Print the API's JSON answer instead of a summary
  --help, -h    Show this help
  --version     Show the version

The API key is read from COMPANYSTACK_API_KEY, else from the file that
\`companystack login\` writes. Get a free key (no card) at:
  ${SIGNUP_URL}

The Free plan covers search, company profiles and autocomplete. Officers and
persons with significant control need the Starter plan or pay-as-you-go credits:
  ${PRICING_URL}

The data is a copy of public registers (Companies House and others) and may be
incomplete or out of date. CompanyStack is not affiliated with or endorsed by
Companies House.
`;

/** Where `login` keeps the key: %APPDATA%\\companystack on Windows, else $XDG_CONFIG_HOME/companystack or ~/.config/companystack. */
export function configDir(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string {
  if (env.COMPANYSTACK_CONFIG_DIR) return env.COMPANYSTACK_CONFIG_DIR;
  if (platform === 'win32' && env.APPDATA) return join(env.APPDATA, 'companystack');
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config');
  return join(base, 'companystack');
}

export function configFile(env: Record<string, string | undefined>, platform?: NodeJS.Platform): string {
  return join(configDir(env, platform), 'config.json');
}

function readSavedKey(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { api_key?: unknown };
    return typeof parsed.api_key === 'string' && parsed.api_key ? parsed.api_key : undefined;
  } catch {
    return undefined;
  }
}

/** Writes the key with owner-only permissions (0600; the folder 0700). chmod runs again in case the file already existed. */
function saveKey(file: string, dir: string, key: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ api_key: key }, null, 2) + '\n', { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* Windows: permissions follow the user profile folder */ }
}

/** Companies House numbers are 8 characters: digits are zero-padded (445790 → 00445790), prefixes upper-cased (sc586124 → SC586124). */
export function normaliseCompanyNumber(raw: string): string | null {
  const v = raw.trim().toUpperCase();
  if (/^\d{1,8}$/.test(v)) return v.padStart(8, '0');
  if (/^[A-Z]{2}\d{1,6}$/.test(v)) return v.slice(0, 2) + v.slice(2).padStart(6, '0');
  // Older forms with one letter and seven digits (e.g. R0000001 in Northern Ireland)
  if (/^[A-Z]\d{7}$/.test(v)) return v;
  return null;
}

interface Parsed { command?: string; args: string[]; json: boolean; help: boolean; version: boolean; limit?: number; error?: string }

function parse(argv: string[]): Parsed {
  const out: Parsed = { args: [], json: false, help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--version' || a === '-v') out.version = true;
    else if (a === '--limit' || a.startsWith('--limit=')) {
      const raw = a === '--limit' ? argv[++i] : a.slice('--limit='.length);
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > 100) out.error = '--limit takes a whole number from 1 to 100.';
      else out.limit = n;
    } else if (a === '--api-key' || a.startsWith('--api-key=') || a === '--key' || a.startsWith('--key=')) {
      out.error = 'For safety the key is not taken on the command line. Run `companystack login` or set COMPANYSTACK_API_KEY.';
    } else if (a.startsWith('-') && a !== '-') out.error = `Unknown option ${a}. See \`companystack --help\`.`;
    else if (!out.command) out.command = a;
    else out.args.push(a);
  }
  return out;
}

const date = (v: unknown) => (typeof v === 'string' && v ? v.slice(0, 10) : '');
const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));

function table(rows: string[][]): string {
  if (!rows.length) return '';
  const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => (r[c] ?? '').length)));
  return rows.map((r) => r.map((cell, c) => (c === r.length - 1 ? cell : cell.padEnd(widths[c]))).join('  ').trimEnd()).join('\n') + '\n';
}

/** A plain sentence for each kind of failure, saying what to do next. */
export function explainError(e: unknown): string {
  if (e instanceof ConnectionError) return `Could not reach the CompanyStack API (${e.message}). Check your connection and try again.`;
  if (!(e instanceof CompanyStackError)) return e instanceof Error ? e.message : String(e);
  const body = (e.body && typeof e.body === 'object' ? e.body : {}) as Record<string, unknown>;
  const said = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : '';
  switch (e.status) {
    case 401:
      return `The API key was not accepted (401). Check it, or get a free key at ${SIGNUP_URL} and run \`companystack login\`.`;
    case 402: {
      const url = typeof body.manage_url === 'string' ? body.manage_url : 'https://companystack.co.uk/dashboard/billing';
      return e.code === 'insufficient_credits'
        ? `Not enough prepaid credits for this call (402). Nothing was charged. Buy credits at ${url}.`
        : `${said || 'Payment needed'} (402${e.code ? ` ${e.code}` : ''}). See ${url}.`;
    }
    case 403:
      if (e.code === 'plan_upgrade_required') {
        return `Your API plan does not include this (403 plan_upgrade_required). Officers and persons with significant control need the Starter plan or pay-as-you-go credits: ${e.upgradeUrl ?? PRICING_URL}`;
      }
      return `${said || 'Not allowed'} (403${e.code ? ` ${e.code}` : ''}).${e.upgradeUrl ? ` See ${e.upgradeUrl}` : ''}`;
    case 404:
      return 'Not found (404). Check the company number, or find it with `companystack search <name>`.';
    case 429:
      return `Rate limit reached (429).${e.retryAfter ? ` Try again in ${e.retryAfter} seconds.` : ''} Plans with higher limits: ${e.upgradeUrl ?? PRICING_URL}`;
    default:
      return `${said || e.message} (${e.status}${e.code ? ` ${e.code}` : ''}).`;
  }
}

function printSearch(body: Record<string, unknown>, io: CliIo): void {
  const results = Array.isArray(body.results) ? (body.results as Record<string, unknown>[]) : [];
  if (!results.length) { io.stdout('No companies found.\n'); return; }
  io.stdout(table([
    ['NUMBER', 'NAME', 'STATUS', 'INCORPORATED'],
    ...results.map((c) => [str(c.company_number), str(c.company_name), str(c.company_status), date(c.date_of_creation)]),
  ]));
  const total = typeof body.total === 'number' ? body.total : results.length;
  if (total > results.length) io.stderr(`Showing ${results.length} of ${total}${body.total_capped ? '+' : ''} matches.${body.paging_limited ? ' The Free plan returns the first page only.' : ''}\n`);
}

function printCompany(c: Record<string, unknown>, io: CliIo): void {
  const accounts = (c.accounts ?? {}) as Record<string, unknown>;
  const cs = (c.confirmation_statement ?? {}) as Record<string, unknown>;
  const sic = Array.isArray(c.sic_codes) ? (c.sic_codes as Record<string, unknown>[]).map((s) => `${str(s.code)} ${str(s.description)}`.trim()) : [];
  const fresh = (c.data_freshness ?? {}) as Record<string, unknown>;
  const lines: Array<[string, string]> = [
    ['Name', str(c.company_name)],
    ['Number', str(c.company_number)],
    ['Status', str(c.company_status)],
    ['Type', str(c.company_type)],
    ['Incorporated', date(c.date_of_creation)],
    ['Dissolved', date(c.dissolution_date)],
    ['Registered office', str(c.registered_office_address)],
    ['SIC codes', sic.join('; ')],
    ['Accounts next due', `${date(accounts.next_due)}${accounts.overdue === true ? ' (overdue)' : ''}`],
    ['Confirmation statement next due', `${date(cs.next_due)}${cs.overdue === true ? ' (overdue)' : ''}`],
    ['Register data as at', date(fresh.last_updated)],
  ];
  const kept = lines.filter(([, v]) => v);
  const w = Math.max(...kept.map(([k]) => k.length));
  io.stdout(kept.map(([k, v]) => `${(k + ':').padEnd(w + 1)}  ${v}`).join('\n') + '\n');
  io.stdout(`https://companystack.co.uk/company/${str(c.company_number)}\n`);
}

function printOfficers(body: Record<string, unknown>, io: CliIo): void {
  const items = Array.isArray(body.items) ? (body.items as Record<string, unknown>[]) : [];
  if (!items.length) { io.stdout('No officers on record.\n'); return; }
  io.stdout(table([
    ['NAME', 'ROLE', 'APPOINTED', 'RESIGNED'],
    ...items.map((o) => [str(o.name), str(o.officer_role), date(o.appointed_on), date(o.resigned_on)]),
  ]));
}

function printPsc(body: Record<string, unknown>, io: CliIo): void {
  const items = Array.isArray(body.items) ? (body.items as Record<string, unknown>[]) : [];
  if (!items.length) { io.stdout('No persons with significant control on record.\n'); }
  else {
    io.stdout(table([
      ['NAME', 'NOTIFIED', 'CEASED', 'NATURE OF CONTROL'],
      ...items.map((p) => [str(p.name), date(p.notified_on), date(p.ceased_on), Array.isArray(p.natures_of_control) ? p.natures_of_control.join(', ') : '']),
    ]));
  }
  const st = (body.statements ?? {}) as Record<string, unknown>;
  if (typeof st.note === 'string' && st.note) io.stdout(`${st.note}\n`);
}

/** Runs one command and returns the exit code: 0 done, 1 the API refused or failed, 2 a usage or set-up problem. */
export async function run(argv: string[], io: CliIo): Promise<number> {
  const p = parse(argv);
  if (p.error) { io.stderr(`${p.error}\n`); return 2; }
  if (p.version) { io.stdout(`${SDK_VERSION}\n`); return 0; }
  if (p.help || !p.command || p.command === 'help') { io.stdout(HELP); return p.command || p.help ? 0 : 2; }

  const file = configFile(io.env, io.platform);
  const dir = configDir(io.env, io.platform);

  if (p.command === 'logout') {
    if (existsSync(file)) { rmSync(file); io.stdout(`Deleted ${file}.\n`); }
    else io.stdout('No saved key.\n');
    if (io.env.COMPANYSTACK_API_KEY) io.stderr('COMPANYSTACK_API_KEY is still set in this shell.\n');
    return 0;
  }

  if (p.command === 'login') {
    const piped = await io.readStdin();
    const key = (piped ?? (await io.prompt(`Paste your CompanyStack API key (get a free one at ${SIGNUP_URL}): `))).trim();
    if (!key) { io.stderr(`No key given. Get a free key at ${SIGNUP_URL}, then run \`companystack login\` again.\n`); return 2; }
    if (!/^cs_[A-Za-z0-9_-]{8,}$/.test(key)) { io.stderr('That does not look like a CompanyStack API key (they start with cs_). Nothing was saved.\n'); return 2; }
    const client = new CompanyStack({ apiKey: key, fetch: io.fetch, maxRetries: 1, baseUrl: io.env.COMPANYSTACK_API_URL || undefined });
    try {
      const usage = (await client.getUsage()) as Record<string, unknown>;
      saveKey(file, dir, key);
      io.stdout(`Key saved to ${file} (readable by you only). Plan: ${str(usage.plan) || 'unknown'}.\n`);
      return 0;
    } catch (e) {
      io.stderr(`${explainError(e)} Nothing was saved.\n`);
      return 1;
    }
  }

  const known = ['search', 'company', 'officers', 'psc', 'whoami'];
  if (!known.includes(p.command)) { io.stderr(`Unknown command "${p.command}". See \`companystack --help\`.\n`); return 2; }

  const apiKey = io.env.COMPANYSTACK_API_KEY || readSavedKey(file);
  if (!apiKey) {
    io.stderr(`No API key. Get a free key (no card) at ${SIGNUP_URL}, then run \`companystack login\` or set COMPANYSTACK_API_KEY.\n`);
    return 2;
  }
  const client = new CompanyStack({ apiKey, fetch: io.fetch, baseUrl: io.env.COMPANYSTACK_API_URL || undefined });

  let number: string | null = null;
  if (p.command !== 'search' && p.command !== 'whoami') {
    if (p.args.length !== 1) { io.stderr(`Usage: companystack ${p.command} <company number>\n`); return 2; }
    number = normaliseCompanyNumber(p.args[0]);
    if (!number) { io.stderr(`"${p.args[0]}" is not a company number (8 characters, such as 00445790 or SC586124).\n`); return 2; }
  }

  try {
    let body: unknown;
    switch (p.command) {
      case 'search': {
        const q = p.args.join(' ').trim();
        if (!q) { io.stderr('Usage: companystack search <name>\n'); return 2; }
        body = await client.searchCompanies({ q, limit: p.limit ?? 10 });
        if (!p.json) printSearch(body as Record<string, unknown>, io);
        break;
      }
      case 'company':
        body = await client.getCompany(number!);
        if (!p.json) printCompany(body as unknown as Record<string, unknown>, io);
        break;
      case 'officers':
        body = await client.listOfficers(number!);
        if (!p.json) printOfficers(body as unknown as Record<string, unknown>, io);
        break;
      case 'psc':
        body = await client.listPersonsWithSignificantControl(number!);
        if (!p.json) printPsc(body as unknown as Record<string, unknown>, io);
        break;
      case 'whoami': {
        body = await client.getUsage();
        const u = body as Record<string, unknown>;
        const today = (u.today ?? {}) as Record<string, unknown>;
        if (!p.json) io.stdout(`Plan: ${str(u.plan)}. Today: ${str(today.calls)} of ${str(today.limit)} requests used. Key from ${io.env.COMPANYSTACK_API_KEY ? 'COMPANYSTACK_API_KEY' : file}.\n`);
        break;
      }
    }
    if (p.json) io.stdout(JSON.stringify(body, null, 2) + '\n');
    return 0;
  } catch (e) {
    io.stderr(`${explainError(e)}\n`);
    return 1;
  }
}
