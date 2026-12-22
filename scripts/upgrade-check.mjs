#!/usr/bin/env node
/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Upgrade check: the code of this checkout boots on a store written by a
 * previous release, with the configuration unchanged, runs its migrations and
 * reads the data back.
 *
 *   node scripts/upgrade-check.mjs --from <tag> [--from-dir <dir>] [--engine postgresql|sqlite] [--keep]
 *
 * 1. The previous release: `--from-dir`, a checkout of it with its
 *    node_modules installed, or else a detached worktree of `--from` in the
 *    work folder, installed with `npm ci` (slow: minutes).
 * 2. A fresh store: an empty PostgreSQL database `pryv-upgrade-check`, and
 *    every data folder (per-user files, previews, the platform's rqlite) in a
 *    new folder under the system's temporary directory.
 * 3. The previous release's `bin/master.js` boots on it (NODE_ENV development,
 *    one API worker, its own rqlited) and gets representative data: two
 *    accounts, a stream and an event, an app and a shared access, an
 *    administrator role, a platform setting, one account erased.
 * 4. It stops; this checkout's `bin/master.js` boots on the same store with the
 *    same configuration file, and every item is read back; a write is made.
 *
 * Settings, from the environment: PGHOST, PGPORT, PGUSER, PGPASSWORD (default:
 * `storages.engines.postgresql` of config/test-config.yml), RQLITED (default
 * bin-ext/rqlited of this checkout), UPGRADE_CHECK_PORT (API, default 3990),
 * UPGRADE_CHECK_RQLITE_PORT (default 4990; its Raft port is the next one),
 * UPGRADE_CHECK_BROKER_PORT (default 4994). Nothing else on the machine is
 * touched: the database and the work folder are removed at the end, unless
 * `--keep` (then their names are printed). Exit 0 when every check passed.
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN_KEY = 'upgrade-check-admin-key';
const APP_ID = 'upgrade-check';
const DATABASE = 'pryv-upgrade-check';
const STREAM = 'upgrade-check';
const PASSWORD = 'upgrade-check-passw0rd';

function parseArgs (argv) {
  const out = { from: null, fromDir: null, engine: 'postgresql', keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--from') out.from = argv[++i];
    else if (a === '--from-dir') out.fromDir = argv[++i];
    else if (a === '--engine') out.engine = argv[++i];
    else if (a === '--keep') out.keep = true;
    else throw new Error('Unknown argument: ' + a);
  }
  if (out.from == null && out.fromDir == null) throw new Error('Give --from <tag> (and optionally --from-dir <installed checkout of it>).');
  if (!['postgresql', 'sqlite'].includes(out.engine)) throw new Error('--engine is postgresql or sqlite.');
  return out;
}

function pgSettings () {
  let fromFile = {};
  try {
    const yaml = require('js-yaml');
    const doc = yaml.load(fs.readFileSync(path.join(ROOT, 'config/test-config.yml'), 'utf8'));
    fromFile = doc?.storages?.engines?.postgresql ?? {};
  } catch (_) { /* the defaults below */ }
  return {
    host: process.env.PGHOST || fromFile.host || '127.0.0.1',
    port: Number(process.env.PGPORT || fromFile.port || 5432),
    user: process.env.PGUSER || fromFile.user || 'pryv',
    password: process.env.PGPASSWORD ?? fromFile.password ?? ''
  };
}

const checks = [];
function check (name, ok, detail) {
  checks.push({ name, ok: ok === true });
  console.log((ok === true ? '  PASS ' : '  FAIL ') + name + (ok === true || detail == null ? '' : ': ' + detail));
}

async function resetDatabase (pg, create) {
  const { Client } = require('pg');
  const client = new Client({ ...pg, password: pg.password || undefined, database: 'postgres' });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS "${DATABASE}" WITH (FORCE)`);
    if (create) await client.query(`CREATE DATABASE "${DATABASE}"`);
  } finally {
    await client.end();
  }
}

function deepMerge (target, source) {
  for (const [k, v] of Object.entries(source)) {
    if (v != null && typeof v === 'object' && !Array.isArray(v) && target[k] != null && typeof target[k] === 'object' && !Array.isArray(target[k])) deepMerge(target[k], v);
    else target[k] = v;
  }
  return target;
}

/**
 * The development profile of this checkout (a `--config` file stands in for
 * it, so it is merged in), with every port and data folder of the check.
 */
function configFor ({ work, pg, engine, port, rqlitePort, brokerPort, rqlited }) {
  const yaml = require('js-yaml');
  const development = yaml.load(fs.readFileSync(path.join(ROOT, 'config/development-config.yml'), 'utf8'));
  return deepMerge(development, {
    services: { email: { sendWelcome: false, sendResetPassword: false, sendVerifyEmail: false } },
    http: { ip: '127.0.0.1', port },
    dnsLess: { isActive: true, publicUrl: `http://127.0.0.1:${port}/` },
    auth: { adminAccessKey: ADMIN_KEY, keyRoot: ADMIN_KEY, trustedApps: APP_ID + '@*', passwordResetPageURL: 'http://127.0.0.1/reset-password' },
    cluster: { apiWorkers: 1, hfsWorkers: 0, previewsWorker: false },
    tcpBroker: { port: brokerPort },
    logs: {
      console: { active: true, level: 'info' },
      file: { active: true, path: path.join(work, 'logs/core.log') },
      fileSync: { active: true, path: path.join(work, 'logs/core-sync.log'), level: 'warn' }
    },
    'user-account': { delete: ['adminToken'] },
    storages: {
      base: { engine },
      // The PostgreSQL series engine needs a PostgreSQL base.
      series: { engine },
      managed: { sqlite: { path: path.join(work, 'managed-users') } },
      engines: {
        postgresql: { host: pg.host, port: pg.port, user: pg.user, password: pg.password, database: DATABASE },
        sqlite: { path: path.join(work, 'users') },
        filesystem: { previewsDirPath: path.join(work, 'previews') },
        rqlite: {
          url: `http://localhost:${rqlitePort}`,
          raftPort: rqlitePort + 1,
          dataDir: path.join(work, 'rqlite-data'),
          binPath: rqlited,
          logFile: path.join(work, 'rqlite.log')
        }
      }
    }
  });
}

async function request (base, method, p, body, headers = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch (_) { json = text; }
  return { status: res.status, body: json };
}

/** Boots `bin/master.js` of `tree`; resolves once the API answers, rejects if the master exits first. */
async function startMaster (tree, configPath, base, logPath) {
  const out = fs.openSync(logPath, 'a');
  // Configuration only from the files: no `a__b` override from the caller's environment.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.includes('__')));
  const child = spawn(process.execPath, ['bin/master.js', '--config', configPath], {
    cwd: tree,
    env: { ...env, NODE_ENV: 'development' },
    stdio: ['ignore', out, out]
  });
  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    if (exited != null) throw new Error('the master exited (' + JSON.stringify(exited) + ') before serving: see ' + logPath);
    try {
      const r = await fetch(base + 'reg/service/info');
      if (r.status === 200) return child;
    } catch (_) { /* not listening yet */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  child.kill('SIGKILL');
  throw new Error('the master did not serve within 180 s: see ' + logPath);
}

async function stopMaster (child) {
  if (child == null || child.exitCode != null || child.signalCode != null) return;
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
  await gone;
  clearTimeout(timer);
}

async function portFree (port) {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) });
    return false;
  } catch (err) {
    return err?.cause?.code === 'ECONNREFUSED';
  }
}

async function seed (base) {
  const admin = { authorization: ADMIN_KEY };
  const stamp = Date.now().toString(36);
  const kept = { username: 'upgk' + stamp, email: 'upgk' + stamp + '@upgrade-check.example' };
  const erased = { username: 'upge' + stamp, email: 'upge' + stamp + '@upgrade-check.example' };
  // A fresh platform registers nobody until its setup is finished (a release
  // before platform setup, roles or platform settings answers 404: that item
  // is left out, and said so).
  const absent = [];
  const finish = await request(base, 'POST', 'system/setup/finish', null, admin);
  if (finish.status === 404) absent.push('setup');
  else if (finish.status !== 200) throw new Error('setup finish: ' + finish.status + ' ' + JSON.stringify(finish.body));
  for (const u of [kept, erased]) {
    const r = await request(base, 'POST', 'users', { appId: APP_ID, username: u.username, password: PASSWORD, email: u.email, language: 'en' });
    if (r.status !== 201) throw new Error('registration: ' + r.status + ' ' + JSON.stringify(r.body));
    u.token = new URL(r.body.apiEndpoint).username;
  }
  const as = (u) => ({ authorization: u.token });
  const steps = [
    ['stream', 'POST', kept.username + '/streams', { id: STREAM, name: 'Upgrade check' }, as(kept)],
    ['event', 'POST', kept.username + '/events', { streamIds: [STREAM], type: 'note/txt', content: 'written before the upgrade' }, as(kept)],
    ['app access', 'POST', kept.username + '/accesses', { type: 'app', name: 'upgrade-check-app', permissions: [{ streamId: STREAM, level: 'read' }] }, as(kept)],
    ['shared access', 'POST', kept.username + '/accesses', { type: 'shared', name: 'upgrade-check-shared', permissions: [{ streamId: STREAM, level: 'read' }] }, as(kept)]
  ];
  for (const [name, method, p, body, headers] of steps) {
    const r = await request(base, method, p, body, headers);
    if (r.status !== 201) throw new Error(name + ': ' + r.status + ' ' + JSON.stringify(r.body));
    if (name === 'event') kept.eventId = r.body.event.id;
    if (name === 'app access') kept.appToken = r.body.access.token;
    if (name === 'shared access') kept.sharedToken = r.body.access.token;
  }
  const users = await request(base, 'GET', 'system/admin/users', null, admin);
  kept.id = (users.body.users || []).find((u) => u.username === kept.username)?.id;
  if (kept.id == null) throw new Error('the account is not listed: ' + JSON.stringify(users.body));
  const role = await request(base, 'PUT', 'system/admin/roles/' + encodeURIComponent(kept.id), { role: 'app-reviewer', scope: 'platform' }, admin);
  if (role.status === 404) absent.push('role');
  else if (role.status !== 200) throw new Error('role grant: ' + role.status + ' ' + JSON.stringify(role.body));
  const setting = await request(base, 'PUT', 'system/admin/platform-config/service.name', { value: 'Upgrade check ' + stamp }, admin);
  if (setting.status === 404) absent.push('setting');
  else if (setting.status !== 200) throw new Error('platform setting: ' + setting.status + ' ' + JSON.stringify(setting.body));
  kept.serviceName = 'Upgrade check ' + stamp;
  const del = await request(base, 'DELETE', 'users/' + erased.username, null, admin);
  if (del.status !== 200) throw new Error('erasure: ' + del.status + ' ' + JSON.stringify(del.body));
  if (absent.length > 0) console.log('  not in the previous release, left out: ' + absent.join(', '));
  return { kept, erased, absent };
}

async function verify (base, data, logPath) {
  const admin = { authorization: ADMIN_KEY };
  const { kept, erased } = data;
  const log = fs.readFileSync(logPath, 'utf8');
  const ran = /Running pending schema migrations/.test(log) && /(No pending migrations\.|Applied \d+ migration\(s\)\.)/.test(log);
  check('migrations ran at boot', ran, 'no migration lines in ' + logPath);
  const applied = log.match(/Applied (\d+) migration\(s\)\./);
  console.log('    migrations applied at this boot: ' + (applied ? applied[1] : 0));
  const status = await request(base, 'GET', 'system/migrations-status', null, admin);
  check('no pending migration', status.status === 200 && JSON.stringify(status.body).match(/"pending":\s*0\b/) != null, JSON.stringify(status.body));

  const absent = new Set(data.absent);
  // A store written before platform setup existed is a platform in service: setup is recorded done.
  const setup = await request(base, 'GET', 'system/setup/status');
  check('platform setup ' + (absent.has('setup') ? 'recorded done on an older store' : 'still finished'), setup.status === 200 && JSON.stringify(setup.body).includes('"ready"'), setup.status + ' ' + JSON.stringify(setup.body));
  if (!absent.has('setting')) {
    const info = await request(base, 'GET', 'reg/service/info');
    check('platform setting (service.name) served', info.body?.name === kept.serviceName, JSON.stringify(info.body?.name));
    const setting = await request(base, 'GET', 'system/admin/platform-config/service.name', null, admin);
    check('platform setting row read', setting.status === 200 && JSON.stringify(setting.body).includes(kept.serviceName), setting.status + ' ' + JSON.stringify(setting.body));
  }

  const login = await request(base, 'POST', kept.username + '/auth/login', { username: kept.username, password: PASSWORD, appId: APP_ID });
  check('sign-in with the password set before', login.status === 200 && typeof login.body.token === 'string', login.status + ' ' + JSON.stringify(login.body));
  const personal = await request(base, 'GET', kept.username + '/access-info', null, { authorization: kept.token });
  check('personal token issued before still valid', personal.status === 200 && personal.body.type === 'personal', personal.status + ' ' + JSON.stringify(personal.body));
  const events = await request(base, 'GET', kept.username + '/events?streams[]=' + STREAM, null, { authorization: kept.appToken });
  const ev = (events.body.events || []).find((e) => e.id === kept.eventId);
  check('event read with the app access', events.status === 200 && ev?.content === 'written before the upgrade', events.status + ' ' + JSON.stringify(events.body));
  const shared = await request(base, 'GET', kept.username + '/events?streams[]=' + STREAM, null, { authorization: kept.sharedToken });
  check('event read with the shared access', shared.status === 200 && (shared.body.events || []).some((e) => e.id === kept.eventId), shared.status + ' ' + JSON.stringify(shared.body));
  const accesses = await request(base, 'GET', kept.username + '/accesses', null, { authorization: kept.token });
  const names = (accesses.body.accesses || []).map((a) => a.name);
  check('accesses listed', accesses.status === 200 && names.includes('upgrade-check-app') && names.includes('upgrade-check-shared'), JSON.stringify(names));
  if (!absent.has('role')) {
    const role = await request(base, 'GET', 'system/admin/roles/' + encodeURIComponent(kept.id), null, admin);
    check('administrator role read', role.status === 200 && JSON.stringify(role.body).includes('app-reviewer'), role.status + ' ' + JSON.stringify(role.body));
  }
  const users = await request(base, 'GET', 'system/admin/users', null, admin);
  const listed = (users.body.users || []).map((u) => u.username);
  check('accounts listed (kept, not the erased one)', listed.includes(kept.username) && !listed.includes(erased.username), JSON.stringify(listed));
  const lookup = await request(base, 'POST', 'system/admin/erasures/lookup', { username: erased.username }, admin);
  check('erasure ledger row found', lookup.status === 200 && lookup.body.erased === true, lookup.status + ' ' + JSON.stringify(lookup.body));
  const write = await request(base, 'POST', kept.username + '/events', { streamIds: [STREAM], type: 'note/txt', content: 'written after the upgrade' }, { authorization: kept.token });
  check('write after the upgrade', write.status === 201, write.status + ' ' + JSON.stringify(write.body));
}

async function main () {
  const args = parseArgs(process.argv.slice(2));
  const port = Number(process.env.UPGRADE_CHECK_PORT || 3990);
  const rqlitePort = Number(process.env.UPGRADE_CHECK_RQLITE_PORT || 4990);
  const brokerPort = Number(process.env.UPGRADE_CHECK_BROKER_PORT || 4994);
  const rqlited = path.resolve(process.env.RQLITED || path.join(ROOT, 'bin-ext/rqlited'));
  const pg = pgSettings();
  const base = `http://127.0.0.1:${port}/`;
  for (const p of [port, rqlitePort, rqlitePort + 1, brokerPort]) {
    if (!(await portFree(p))) throw new Error('port ' + p + ' is in use: set UPGRADE_CHECK_PORT / UPGRADE_CHECK_RQLITE_PORT / UPGRADE_CHECK_BROKER_PORT');
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pryv-upgrade-check-'));
  fs.mkdirSync(path.join(work, 'logs'), { recursive: true });
  let fromTree = args.fromDir != null ? path.resolve(args.fromDir) : null;
  let addedWorktree = false;
  let child = null;
  try {
    if (fromTree == null) {
      fromTree = path.join(work, 'from');
      console.log(`previous release: worktree of ${args.from} in ${fromTree}, npm ci (log ${work}/npm-ci.txt)`);
      execFileSync('git', ['-C', ROOT, 'worktree', 'add', '--detach', fromTree, args.from], { stdio: 'ignore' });
      addedWorktree = true;
      const npmLog = fs.openSync(path.join(work, 'npm-ci.txt'), 'w');
      try {
        execFileSync('npm', ['ci'], { cwd: fromTree, stdio: ['ignore', npmLog, npmLog] });
      } finally {
        fs.closeSync(npmLog);
      }
    }
    const describe = (tree) => execFileSync('git', ['-C', tree, 'describe', '--tags', '--always'], { encoding: 'utf8' }).trim();
    console.log(`from ${describe(fromTree)} (${fromTree}) to ${describe(ROOT)} (${ROOT}), engine ${args.engine}, PostgreSQL ${pg.host}:${pg.port}, work ${work}`);

    await resetDatabase(pg, true);
    const configPath = path.join(work, 'upgrade-config.yml');
    // JSON is YAML.
    fs.writeFileSync(configPath, JSON.stringify(configFor({ work, pg, engine: args.engine, port, rqlitePort, brokerPort, rqlited }), null, 2));

    const beforeLog = path.join(work, 'master-from.log');
    child = await startMaster(fromTree, configPath, base, beforeLog);
    const data = await seed(base);
    console.log('  seeded on the previous release: accounts, stream, event, app and shared access, role, platform setting, an erasure');
    await stopMaster(child);
    child = null;
    check('previous release stopped, its rqlited too', await portFree(rqlitePort), 'rqlite port ' + rqlitePort + ' still answers');

    const afterLog = path.join(work, 'master-to.log');
    child = await startMaster(ROOT, configPath, base, afterLog);
    check('this checkout boots on the store', true);
    await verify(base, data, afterLog);
  } finally {
    await stopMaster(child);
    if (!args.keep) {
      await resetDatabase(pg, false).catch((err) => console.error('database not dropped: ' + err.message));
      if (addedWorktree) {
        try { execFileSync('git', ['-C', ROOT, 'worktree', 'remove', '--force', fromTree], { stdio: 'ignore' }); } catch (_) { /* reported below */ }
      }
      fs.rmSync(work, { recursive: true, force: true });
    } else {
      console.log(`kept: database ${DATABASE}, work folder ${work}` + (addedWorktree ? ', worktree ' + fromTree : ''));
    }
  }
  const failed = checks.filter((c) => !c.ok);
  console.log(failed.length === 0 ? `UPGRADE-CHECK OK (${checks.length} checks)` : `UPGRADE-CHECK FAILED (${failed.length} of ${checks.length})`);
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error('UPGRADE-CHECK ERROR: ' + (err?.message ?? err));
  process.exitCode = 2;
});
