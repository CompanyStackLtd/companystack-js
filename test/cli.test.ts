import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, configDir, normaliseCompanyNumber, type CliIo } from '../src/cli/run.js';
import { startMockServer, type MockServer } from './mock-server.js';

let api: MockServer;
let home: string;
before(async () => { api = await startMockServer(); home = mkdtempSync(join(tmpdir(), 'cs-cli-')); });
after(async () => { await api.close(); rmSync(home, { recursive: true, force: true }); });

function io(env: Record<string, string | undefined>, opts: { stdin?: string | null; typed?: string } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const value: CliIo = {
    env: { COMPANYSTACK_API_URL: api.url, COMPANYSTACK_CONFIG_DIR: join(home, 'cfg'), ...env },
    stdout: (t) => { out.push(t); },
    stderr: (t) => { err.push(t); },
    prompt: async () => opts.typed ?? '',
    readStdin: async () => opts.stdin ?? null,
  };
  return { io: value, out: () => out.join(''), err: () => err.join('') };
}

describe('cli: commands', () => {
  it('search prints a table and sends the query', async () => {
    const t = io({ COMPANYSTACK_API_KEY: 'cs_test' });
    assert.equal(await run(['search', 'example', 'bakery', '--limit', '3'], t.io), 0);
    assert.match(t.out(), /^NUMBER\s+NAME\s+STATUS/);
    assert.match(t.out(), /10000000\s+EXAMPLE 0 LIMITED\s+active/);
    const req = api.seen[api.seen.length - 1];
    assert.equal(req.path, '/company/search');
    assert.equal(req.query.q, 'example bakery');
    assert.equal(req.query.limit, '3');
    assert.match(t.err(), /Showing 3 of 25 matches/);
  });

  it('company normalises the number and links back to the page', async () => {
    const t = io({ COMPANYSTACK_API_KEY: 'cs_test' });
    assert.equal(await run(['company', '445790'], t.io), 0);
    assert.equal(api.seen[api.seen.length - 1].path, '/company/00445790');
    assert.match(t.out(), /Name:\s+TESCO PLC/);
    assert.match(t.out(), /https:\/\/companystack\.co\.uk\/company\/00445790/);
  });

  it('--json prints the API answer unchanged', async () => {
    const t = io({ COMPANYSTACK_API_KEY: 'cs_test' });
    assert.equal(await run(['company', '00445790', '--json'], t.io), 0);
    assert.deepEqual(JSON.parse(t.out()), { company_number: '00445790', company_name: 'TESCO PLC', company_status: 'active' });
  });

  it('officers prints names, roles and dates, never a date of birth', async () => {
    const t = io({ COMPANYSTACK_API_KEY: 'cs_test' });
    assert.equal(await run(['officers', 'sc586124'], t.io), 0);
    assert.equal(api.seen[api.seen.length - 1].path, '/officers/company/SC586124');
    assert.match(t.out(), /SMITH, Jane\s+director\s+2019-05-01/);
    assert.doesNotMatch(t.out(), /1970/);
  });

  it('psc prints the persons with significant control', async () => {
    const t = io({ COMPANYSTACK_API_KEY: 'cs_test' });
    assert.equal(await run(['psc', '00445790'], t.io), 0);
    assert.match(t.out(), /Example Holdings Ltd\s+2016-04-06\s+ownership-of-shares-75-to-100-percent/);
  });
});

describe('cli: errors say what to do', () => {
  it('no key: points to the free sign-up and login, exit 2', async () => {
    const t = io({ COMPANYSTACK_CONFIG_DIR: join(home, 'empty') });
    assert.equal(await run(['company', '00445790'], t.io), 2);
    assert.match(t.err(), /No API key\. Get a free key \(no card\) at https:\/\/companystack\.co\.uk\/signup/);
    assert.match(t.err(), /companystack login/);
  });

  it('a Free key asking for officers gets the plan and the upgrade link, exit 1', async () => {
    const t = io({ COMPANYSTACK_API_KEY: 'cs_free' });
    assert.equal(await run(['officers', '00445790'], t.io), 1);
    assert.match(t.err(), /403 plan_upgrade_required/);
    assert.match(t.err(), /Starter plan or pay-as-you-go credits: https:\/\/companystack\.co\.uk\/pricing\?product=api/);
  });

  it('404 suggests searching', async () => {
    const t = io({ COMPANYSTACK_API_KEY: 'cs_test' });
    assert.equal(await run(['company', '99999999'], t.io), 1);
    assert.match(t.err(), /companystack search <name>/);
  });

  it('401 says the key was not accepted', async () => {
    const noKeyApi = io({ COMPANYSTACK_API_KEY: 'cs_revoked' });
    assert.equal(await run(['whoami'], noKeyApi.io), 1);
    assert.match(noKeyApi.err(), /not accepted \(401\).*free key/);
  });

  it('rejects a bad company number, an unknown command and a key on the command line', async () => {
    const a = io({ COMPANYSTACK_API_KEY: 'cs_test' });
    assert.equal(await run(['company', 'tesco plc'], a.io), 2);
    assert.match(a.err(), /not a company number/);
    const b = io({ COMPANYSTACK_API_KEY: 'cs_test' });
    assert.equal(await run(['frobnicate'], b.io), 2);
    const c = io({});
    assert.equal(await run(['company', '00445790', '--api-key=cs_test'], c.io), 2);
    assert.match(c.err(), /not taken on the command line/);
  });
});

describe('cli: login', () => {
  it('checks the key, then saves it with 0600 permissions; later commands use it', async () => {
    const cfg = join(home, 'login-ok');
    const t = io({ COMPANYSTACK_CONFIG_DIR: cfg }, { stdin: 'cs_test_0123456789\n' });
    t.io.fetch = (input, init) => {
      const h = new Headers(init?.headers);
      // The mock knows cs_test; any well-formed key maps to it here
      h.set('Authorization', 'Bearer cs_test');
      return fetch(input, { ...init, headers: h });
    };
    assert.equal(await run(['login'], t.io), 0);
    const file = join(cfg, 'config.json');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).api_key, 'cs_test_0123456789');
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(statSync(cfg).mode & 0o777, 0o700);
    }
    assert.match(t.out(), /Plan: starter/);
    assert.doesNotMatch(t.out() + t.err(), /cs_test_0123456789/, 'the key is never printed');

    // The saved key is sent when COMPANYSTACK_API_KEY is not set
    const next = io({ COMPANYSTACK_CONFIG_DIR: cfg });
    await run(['company', '00445790'], next.io);
    assert.equal(api.seen[api.seen.length - 1].headers.authorization, 'Bearer cs_test_0123456789');

    const out = io({ COMPANYSTACK_CONFIG_DIR: cfg });
    assert.equal(await run(['logout'], out.io), 0);
    assert.equal(existsSync(file), false);
  });

  it('tightens permissions on an existing file', async () => {
    if (process.platform === 'win32') return;
    const cfg = join(home, 'login-existing');
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, 'config.json'), '{}', { mode: 0o644 });
    const t = io({ COMPANYSTACK_CONFIG_DIR: cfg }, { typed: 'cs_free_abcdefghij' });
    t.io.fetch = (input, init) => { const h = new Headers(init?.headers); h.set('Authorization', 'Bearer cs_free'); return fetch(input, { ...init, headers: h }); };
    assert.equal(await run(['login'], t.io), 0);
    assert.equal(statSync(join(cfg, 'config.json')).mode & 0o777, 0o600);
  });

  it('saves nothing when the key is refused or malformed', async () => {
    const cfg = join(home, 'login-bad');
    const bad = io({ COMPANYSTACK_CONFIG_DIR: cfg }, { stdin: 'cs_revoked\n' });
    assert.equal(await run(['login'], bad.io), 2, 'too short to be a key');
    const refused = io({ COMPANYSTACK_CONFIG_DIR: cfg }, { stdin: 'cs_revokedkey123\n' });
    refused.io.fetch = (input, init) => { const h = new Headers(init?.headers); h.set('Authorization', 'Bearer cs_revoked'); return fetch(input, { ...init, headers: h }); };
    assert.equal(await run(['login'], refused.io), 1);
    assert.match(refused.err(), /Nothing was saved/);
    assert.equal(existsSync(join(cfg, 'config.json')), false);
  });
});

describe('cli: helpers and the built bin', () => {
  it('normalises company numbers', () => {
    assert.equal(normaliseCompanyNumber('445790'), '00445790');
    assert.equal(normaliseCompanyNumber(' sc586124 '), 'SC586124');
    assert.equal(normaliseCompanyNumber('SC1234'), 'SC001234');
    assert.equal(normaliseCompanyNumber('tesco'), null);
    assert.equal(normaliseCompanyNumber('TESCO PLC'), null);
    assert.equal(normaliseCompanyNumber('R0000001'), 'R0000001');
  });

  it('uses the platform config folder', () => {
    assert.equal(configDir({ XDG_CONFIG_HOME: '/x' }, 'linux'), join('/x', 'companystack'));
    assert.equal(configDir({ HOME: '/home/a' }, 'darwin'), join('/home/a', '.config', 'companystack'));
    assert.equal(configDir({ APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'win32'), join('C:\\Users\\a\\AppData\\Roaming', 'companystack'));
  });

  it('runs as an executable (the package bin) against the API', async () => {
    const bin = fileURLToPath(new URL('../dist/esm/cli/main.js', import.meta.url));
    assert.ok(statSync(bin).mode & 0o100, 'bin is executable');
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
    assert.equal(pkg.bin.companystack, 'dist/esm/cli/main.js');
    const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
      execFile(process.execPath, [bin, 'company', '00445790', '--json'], { env: { ...process.env, COMPANYSTACK_API_KEY: 'cs_test', COMPANYSTACK_API_URL: api.url } }, (e, so) => (e ? reject(e) : resolve({ stdout: so })));
    });
    assert.equal(JSON.parse(stdout).company_name, 'TESCO PLC');
    const help = await new Promise<string>((resolve) => execFile(process.execPath, [bin, '--help'], (_e, so) => resolve(so)));
    assert.match(help, /companystack search <name>/);
  });
});
