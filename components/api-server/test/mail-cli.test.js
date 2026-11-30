/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
/* global initTests, initCore, assert */

const path = require('path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');
const cuid = require('cuid');

const CLI = path.resolve(__dirname, '../../../bin/mail.js');
const REPO_ROOT = path.resolve(__dirname, '../../../');

function runCli (args, extraEnv = {}) {
  const res = spawnSync('node', [CLI, ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...childStorageEngineEnv(), ...extraEnv },
    encoding: 'utf8',
    timeout: 30000
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

describe('[MAILCLI] bin/mail.js CLI', () => {
  let platformDB;

  before(async function () {
    this.timeout(30000);
    await initTests();
    await initCore();
    platformDB = require('storages').platformDB;
  });

  async function cleanup () {
    const rows = await platformDB.getAllMailTemplates();
    for (const r of rows) {
      await platformDB.deleteMailTemplate(r.type, r.lang, r.part);
    }
  }

  afterEach(async () => { await cleanup(); });

  it('[MCL01] --help prints usage and exits 0', () => {
    const res = runCli(['--help']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /Usage:/);
    assert.match(res.stdout, /templates list/);
    assert.match(res.stdout, /send-test/);
  });

  it('[MCL02] templates list on empty PlatformDB reports "(no templates ...)"', () => {
    const res = runCli(['templates', 'list']);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /no templates/);
  });

  it('[MCL03] templates set writes a Pug source and get returns it', async () => {
    const type = 'welcome-' + cuid();
    const tmpFile = path.join(os.tmpdir(), 'pryv-mailcli-' + cuid() + '.pug');
    const src = '| Hello from MAILCLI ' + cuid();
    await fs.writeFile(tmpFile, src, 'utf8');

    const setRes = runCli(['templates', 'set', type, 'en', 'subject', '--file', tmpFile]);
    assert.strictEqual(setRes.status, 0, setRes.stderr);
    assert.match(setRes.stdout, new RegExp('set ' + type + '/en/subject'));

    const getRes = runCli(['templates', 'get', type, 'en', 'subject']);
    assert.strictEqual(getRes.status, 0, getRes.stderr);
    assert.ok(getRes.stdout.includes(src), 'stdout should contain the original source');

    await fs.unlink(tmpFile);
  });

  it('[MCL04] templates list after write shows the new row in tab-separated shape', async () => {
    const type = 'list-' + cuid();
    await platformDB.setMailTemplate(type, 'fr', 'html', 'p bonjour');
    const listRes = runCli(['templates', 'list']);
    assert.strictEqual(listRes.status, 0, listRes.stderr);
    assert.match(listRes.stdout, /type\tlang\tpart\tlen/);
    assert.match(listRes.stdout, new RegExp(type + '\\tfr\\thtml\\t\\d+'));
  });

  it('[MCL05] templates delete removes the targeted row only', async () => {
    const type = 'del-' + cuid();
    await platformDB.setMailTemplate(type, 'en', 'subject', 'S');
    await platformDB.setMailTemplate(type, 'en', 'html', 'H');
    const delRes = runCli(['templates', 'delete', type, 'en', 'subject']);
    assert.strictEqual(delRes.status, 0, delRes.stderr);
    assert.strictEqual(await platformDB.getMailTemplate(type, 'en', 'subject'), null);
    assert.strictEqual(await platformDB.getMailTemplate(type, 'en', 'html'), 'H');
  });

  it('[MCL06] templates delete without part wipes both html + subject for that lang', async () => {
    const type = 'del-lang-' + cuid();
    await platformDB.setMailTemplate(type, 'en', 'subject', 'S');
    await platformDB.setMailTemplate(type, 'en', 'html', 'H');
    await platformDB.setMailTemplate(type, 'fr', 'html', 'HF');
    const delRes = runCli(['templates', 'delete', type, 'en']);
    assert.strictEqual(delRes.status, 0, delRes.stderr);
    assert.strictEqual(await platformDB.getMailTemplate(type, 'en', 'subject'), null);
    assert.strictEqual(await platformDB.getMailTemplate(type, 'en', 'html'), null);
    assert.strictEqual(await platformDB.getMailTemplate(type, 'fr', 'html'), 'HF');
  });

  it('[MCL07] templates seed --from overwrites rows from disk', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mail-seed-cli-'));
    const type = 'seed-' + cuid();
    const writeAt = async (rel, content) => {
      const full = path.join(dir, rel);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, content, 'utf8');
    };
    await writeAt(type + '/en/subject.pug', '| from-disk');
    await writeAt(type + '/en/html.pug', 'p disk html');

    // pre-existing row — seed should overwrite it (matches the CLI contract).
    await platformDB.setMailTemplate(type, 'en', 'subject', 'legacy');

    const res = runCli(['templates', 'seed', '--from', dir]);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.match(res.stdout, /seeded 2 row/);
    assert.strictEqual(await platformDB.getMailTemplate(type, 'en', 'subject'), '| from-disk');

    await fs.rm(dir, { recursive: true, force: true });
  });

  it('[MCL10] templates get prints only the template on stdout, logs go to stderr', async () => {
    const type = 'welcome-' + cuid();
    const tmpFile = path.join(os.tmpdir(), 'pryv-mailcli-' + cuid() + '.pug');
    const src = 'p Hello from MAILCLI ' + cuid();
    await fs.writeFile(tmpFile, src, 'utf8');
    try {
      assert.strictEqual(runCli(['templates', 'set', type, 'en', 'html', '--file', tmpFile]).status, 0);
      // Console logs forced on: a `get > file` backup must still hold the template alone.
      const getRes = runCli(['templates', 'get', type, 'en', 'html'], { LOGS: 'debug' });
      assert.strictEqual(getRes.status, 0, getRes.stderr);
      assert.strictEqual(getRes.stdout, src + '\n');
      assert.ok(getRes.stderr.length > 0, 'the logs are on stderr');
    } finally {
      await fs.unlink(tmpFile);
    }
  });

  it('[MCL08] templates get on missing row exits non-zero with a diagnostic', () => {
    const type = 'missing-' + cuid();
    const res = runCli(['templates', 'get', type, 'en', 'subject']);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /no row for/);
  });

  it('[MCL09] templates set without --file is rejected', () => {
    const res = runCli(['templates', 'set', 'welcome', 'en', 'subject']);
    assert.notStrictEqual(res.status, 0);
    assert.match(res.stderr, /--file <path> is required/);
  });

  it('[MCLI7] templates seed without --from seeds the bundled set', async () => {
    const res = runCli(['templates', 'seed']);
    assert.strictEqual(res.status, 0, res.stderr);
    const rows = await platformDB.getAllMailTemplates();
    // 16 template types (welcome-email, reset-password, verify-email,
    // email-challenge, mfa-change, external-id-released,
    // account-deletion-scheduled, account-deletion-reminder,
    // account-deletion-blocked, account-transfer-named, -claim, -started,
    // -cancelled, -lapsed, -completed, oauth-review-decision) x 2 languages x 2 parts.
    assert.strictEqual(rows.length, 64);
  });
});
