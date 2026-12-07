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
/* global initTests, initCore, getNewFixture, assert */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');
const cuid = require('cuid');
const { getMall } = require('mall');
const { integrity } = require('business');
const { fromCallback, ApiEndpoint } = require('utils');
const { getStorageLayer } = require('storage');

const CLI = path.resolve(__dirname, '../../../bin/cmc-scrub-credentials.js');
const RESPONSE = 'response/collector-v1';
const INVITE = 'invite/collector-v1';
const REQUEST = 'request/collector-client-v1';
const T0 = 1700000000;
// A signal a process sends itself is caught by any of its threads: time for it to arrive.
const WAIT = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);';

/**
 * [LGCC] bin/cmc-scrub-credentials.js: the legacy collector records
 * (`--legacy-collector`), and the CMC run left as it was.
 */
describe('[LGCC] bin/cmc-scrub-credentials.js --legacy-collector', function () {
  this.timeout(180000);
  let fixtures, mall, accesses, doctor, patient, tmpDir;
  const tokens = {
    live: 'live-' + cuid(),
    deleted: 'deleted-' + cuid(),
    expired: 'expired-' + cuid(),
    never: 'never-' + cuid(),
    elsewhere: 'elsewhere-' + cuid(),
    doctor: 'doctor-' + cuid(),
    copy: 'copy-' + cuid()
  };
  const ids = {};
  const accessIds = {};

  function runCli (username, args) {
    const res = spawnCli(username, args);
    assert.strictEqual(res.status, 0, res.stdout + res.stderr);
    return res.stdout;
  }
  function spawnCli (username, args, env = {}) {
    const res = spawnSync('node', [CLI, ...(username != null ? ['--user', username] : []), ...args], {
      cwd: path.resolve(__dirname, '../../../'),
      // `service.api` as an operator's file gives it (the CLI does not fetch the service information).
      env: { ...process.env, ...childStorageEngineEnv(), service__api: ApiEndpoint.build('{username}'), ...env },
      encoding: 'utf8',
      timeout: 90000
    });
    for (const [name, token] of Object.entries(tokens)) {
      assert.ok(!(res.stdout + res.stderr).includes(token), 'the output never holds a token (' + name + ')');
    }
    return res;
  }
  // The entries of a report file, which never holds a token nor an endpoint.
  function readReport (file) {
    const text = fs.readFileSync(file, 'utf8');
    for (const [name, token] of Object.entries(tokens)) assert.ok(!text.includes(token), 'the report never holds a token (' + name + ')');
    assert.ok(!text.includes('://'), 'the report never holds an endpoint');
    return text.trim().split('\n').map((l) => JSON.parse(l));
  }
  const dry = (username) => runCli(username, ['--legacy-collector', '--dry-run']);

  const localStore = () => mall.events.eventsStores.get('local');
  async function allRows (username) {
    return await localStore()._getRowsOfTypesPage(username, [RESPONSE, INVITE, REQUEST, 'note/txt', 'consent/accept-cmc'], null, 1000);
  }
  async function rowOf (username, id) {
    const row = (await allRows(username)).find((r) => r.id === id);
    assert.ok(row != null, 'row ' + id);
    return row;
  }
  function assertIntegrity (row, label) {
    if (!integrity.events.isActive) return;
    assert.strictEqual(row.integrity, integrity.events.hash({ ...row, id: row.headId ?? row.id }), label + ': integrity matches the row');
  }

  async function event (username, key, data) {
    ids[key] = cuid();
    await mall.events.create(username, { id: ids[key], time: T0, created: 1500, createdBy: 'a-old', modified: 1600, modifiedBy: 'a-old', ...data });
  }
  async function versionRow (username, key, headKey, data) {
    ids[key] = cuid();
    const version = { time: T0, created: 1500, createdBy: 'a-old', modified: 1550, modifiedBy: 'a-old', ...data };
    const hash = integrity.events.hash({ ...version, id: ids[headKey] });
    await mall.events.create(username, { ...version, id: ids[key], headId: ids[headKey], integrity: hash }, null, true);
  }

  before(async function () {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lgc-'));
    await initTests();
    await initCore();
    mall = await getMall();
    accesses = (await getStorageLayer()).accesses;
    fixtures = getNewFixture();
    doctor = 'lgd' + cuid.slug().toLowerCase();
    patient = 'lgp' + cuid.slug().toLowerCase();
    const doctorUser = await fixtures.user(doctor);
    const patientUser = await fixtures.user(patient);
    for (const suffix of ['inbox', 'archive', 'pending', 'active', 'error']) {
      await doctorUser.stream({ id: 'col-' + suffix, name: suffix + cuid.slug() });
    }
    await patientUser.stream({ id: 'app-client-dr-form', name: 'forms' });

    // The patient's accesses the doctor's records name.
    for (const name of ['live', 'deleted', 'expired']) {
      accessIds[name] = cuid();
      await patientUser.access({
        id: accessIds[name],
        token: tokens[name],
        type: 'shared',
        name,
        ...(name === 'expired' ? { expires: T0 } : {}),
        clientData: name === 'expired'
          ? null
          : { 'some-app': { version: 0, eventData: { id: 'e', type: REQUEST, content: { apiEndpoint: ApiEndpoint.build(doctor, tokens.copy) } } } }
      });
    }
    await fromCallback((cb) => accesses.snapshotHead({ id: patient, username: patient }, accessIds.live, cb));
    await fromCallback((cb) => accesses.delete({ id: patient, username: patient }, { id: accessIds.deleted }, cb));
    // The doctor's access the patient's record names.
    accessIds.doctor = cuid();
    await doctorUser.access({ id: accessIds.doctor, token: tokens.doctor, type: 'shared', name: 'public-form' });

    // Doctor: responses.
    await event(doctor, 'inbox', { type: RESPONSE, streamIds: ['col-inbox'], content: { type: 'accept', eventId: 'x1', apiEndpoint: ApiEndpoint.build(patient, tokens.live), extra: { kept: true } } });
    await event(doctor, 'archive', { type: RESPONSE, streamIds: ['col-archive'], content: { type: 'accept', eventId: 'x2', apiEndpoint: ApiEndpoint.build(patient, tokens.deleted) } });
    await versionRow(doctor, 'archiveV', 'archive', { type: RESPONSE, streamIds: ['col-inbox'], content: { type: 'accept', eventId: 'x2', apiEndpoint: ApiEndpoint.build(patient, tokens.deleted) } });
    await event(doctor, 'refuse', { type: RESPONSE, streamIds: ['col-archive'], content: { type: 'refuse', eventId: 'x3' } });
    // Doctor: invites.
    await event(doctor, 'pending', { type: INVITE, streamIds: ['col-pending'], content: { name: 'Bob', customData: {} } });
    await event(doctor, 'active', { type: INVITE, streamIds: ['col-active'], content: { name: 'Bob', customData: { u: 'https://custom-user@c.example.com/' }, apiEndpoint: ApiEndpoint.build(patient, tokens.live) } });
    await event(doctor, 'activeTrashed', { type: INVITE, streamIds: ['col-active'], trashed: true, content: { name: 'Eve', apiEndpoint: ApiEndpoint.build(patient, tokens.expired) } });
    await event(doctor, 'error', { type: INVITE, streamIds: ['col-error'], content: { name: 'Al', errorType: 'x', apiEndpoint: 'https://' + tokens.elsewhere + '@' + patient + '.elsewhere.example/' } });
    await event(doctor, 'never', { type: INVITE, streamIds: ['col-error'], content: { name: 'Zoe', apiEndpoint: ApiEndpoint.build(patient, tokens.never) } });
    await event(doctor, 'odd', { type: INVITE, streamIds: ['col-error'], content: { name: 'Odd', apiEndpoint: tokens.never + '@host.example/' } });
    // Deleted with its content kept (as the `keep-everything` deletion mode does).
    await event(doctor, 'deleted', { type: INVITE, streamIds: ['col-active'], content: { name: 'Del', apiEndpoint: ApiEndpoint.build(patient, tokens.live) }, deleted: T0 + 5 });
    // Its head became another type: only the version row is a collector record.
    await event(doctor, 'other', { type: 'note/txt', streamIds: ['col-active'], content: 'https://note-token@keep.example.com/' });
    await versionRow(doctor, 'otherV', 'other', { type: INVITE, streamIds: ['col-active'], content: { name: 'Old', apiEndpoint: ApiEndpoint.build(patient, tokens.live) } });
    // A CMC record, in the scope of the run without the option.
    await event(doctor, 'cmc', { type: 'consent/accept-cmc', streamIds: [':_cmc:apps:lgc-app'], content: { status: 'completed', capabilityUrl: 'https://cap-token@cap.example.com/' } });

    // Patient: requests.
    const accessInfo = { id: accessIds.doctor, token: tokens.doctor, type: 'shared', name: 'public-form', user: { username: doctor } };
    await event(patient, 'request', {
      type: REQUEST,
      streamIds: ['app-client-dr-form'],
      content: { apiEndpoint: ApiEndpoint.build(doctor, tokens.doctor), requesterEventId: 'r1', requesterEventData: { title: 'q' }, accessInfo, status: 'Active' }
    });
    await versionRow(patient, 'requestV', 'request', {
      type: REQUEST,
      streamIds: ['app-client-dr-form'],
      content: { apiEndpoint: ApiEndpoint.build(doctor, tokens.doctor), requesterEventId: 'r1', accessInfo, status: 'Incoming' }
    });
  });

  after(async function () {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await fixtures.clean();
  });

  it('[LGC1] a dry run counts per type, state and named access, and writes nothing', async function () {
    const before = await allRows(doctor);
    const out = dry(doctor);
    assert.match(out, /--legacy-collector: DRY-RUN \(no writes\)/);
    assert.match(out, /records seen\s+10\n/);
    assert.match(out, /records rewritten\s+7 \(would be\)/);
    assert.match(out, /version rows rewritten\s+2 \(would be\)/);
    assert.match(out, /already clean\s+2\n/);
    assert.match(out, /nothing to rewrite, not clean \(listed above\)\s+1\n/);
    assert.match(out, /apiEndpoint not understood \(left as is\)\s+1\n/);
    assert.match(out, /integrity not verifying \(kept as stored\)\s+0\n/);
    assert.ok(out.includes('account ' + doctor + '\n'));
    assert.match(out, /records 10 \(trashed 1, deleted 1\), to rewrite 7, version rows to rewrite 2\n/);
    const line = (key, records, withToken, versions, live, dead, elsewhere) => assert.ok(out.includes(key + ': ' + records + ' record(s), ' +
      withToken + ' with a token, ' + versions + ' version row(s) with a token; tokens naming an access: live ' + live + ', not live ' + dead +
      ', elsewhere ' + elsewhere + '\n'), key + '\n' + out);
    line(RESPONSE + ' [inbox]', 1, 1, 1, 1, 1, 0);
    line(RESPONSE + ' [archive]', 2, 1, 0, 0, 1, 0);
    line(INVITE + ' [pending]', 1, 0, 0, 0, 0, 0);
    // [active]: the token of `customData` names nothing on this core (elsewhere).
    line(INVITE + ' [active]', 3, 3, 1, 1, 1, 1);
    line(INVITE + ' [error]', 3, 2, 0, 0, 1, 1);
    const live = out.split('\n').filter((l) => l.includes('LIVE access'));
    assert.strictEqual(live.length, 1, out);
    assert.ok(live[0].includes(patient + '/' + accessIds.live + ' (shared), named by event(s) '), live[0]);
    for (const key of ['inbox', 'active', 'deleted', 'other']) assert.ok(live[0].includes(ids[key]), key + ': ' + live[0]);
    assert.ok(!out.includes('NOT CLEANED'), 'any field is rewritten: ' + out);
    assert.ok(out.includes('NOT UNDERSTOOD: apiEndpoint of event ' + ids.odd + ' '), out);
    assert.ok(!out.includes('clientData holds'), 'no access of the doctor holds a copy');
    assert.deepStrictEqual(await allRows(doctor), before, 'nothing written');
  });

  it('[LGC2] the dry run of the other account: the token is counted once, the accesses with a copy are listed', async function () {
    const out = dry(patient);
    assert.match(out, /records rewritten\s+1 \(would be\)/);
    assert.match(out, /version rows rewritten\s+1 \(would be\)/);
    assert.ok(out.includes(REQUEST + ' [Active]: 1 record(s), 1 with a token, 0 version row(s) with a token; tokens naming an access: live 1, not live 0, elsewhere 0\n'), out);
    assert.ok(out.includes(REQUEST + ' [Incoming]: 0 record(s), 0 with a token, 1 version row(s) with a token; tokens naming an access: live 1,'), out);
    assert.ok(out.includes('LIVE access ' + doctor + '/' + accessIds.doctor + ' (shared), named by event(s) ' + ids.request + '\n'), out);
    assert.ok(out.includes('accesses whose clientData holds a copy of a request record: 2, access rows to rewrite 2, history rows to rewrite 1\n'), out);
    assert.match(out, /access rows rewritten \(clientData copies\) 2, history rows 1 \(would be\)/);
    assert.ok(out.includes('access ' + accessIds.live + ' (shared, live), with a token, 1 version row(s)\n'), out);
    assert.ok(out.includes('access ' + accessIds.deleted + ' (shared, deleted), with a token\n'), out);
    assert.ok(!out.includes(accessIds.expired), out);
  });

  const cmcOutput = (mode, scrubbed, clean) => [
    'cmc-scrub-credentials: ' + mode,
    '  users scanned       1',
    '  records seen        1',
    '  records scrubbed    ' + scrubbed,
    '  already clean       ' + clean,
    '  skipped (unsettled) 0'
  ];
  const linesOf = (out) => out.split('\n').filter((l) => l !== '');

  it('[LGC3] the run without the option reports the CMC records only, as before', async function () {
    assert.deepStrictEqual(linesOf(runCli(doctor, ['--dry-run'])), cmcOutput('DRY-RUN (no writes)', 1, 0));
  });

  it('[LGC4] a run rewrites heads (trashed and deleted too) and version rows, keeps everything else, and a second run finds nothing', async function () {
    const before = new Map([...await allRows(doctor), ...await allRows(patient)].map((r) => [r.id, r]));
    const accessBefore = await fromCallback((cb) => accesses.exportAll({ id: patient, username: patient }, cb));
    const file = path.join(tmpDir, 'rewrite.jsonl');
    const patientFile = path.join(tmpDir, 'rewrite-patient.jsonl');
    const out = runCli(doctor, ['--legacy-collector', '--report', file]) + runCli(patient, ['--legacy-collector', '--report', patientFile]);
    const patientReport = readReport(patientFile);
    // The token of the copies names a deleted access of the doctor (none holds it); the entries of the copies follow their writes.
    assert.deepStrictEqual(patientReport.filter((e) => e.kind === 'clientDataToken').map((e) => [e.accessId, e.namedAccess.state, e.namedAccess.ownerUsername]).sort(),
      [[accessIds.deleted, 'deleted', doctor], [accessIds.live, 'deleted', doctor]].sort());
    // Once before the first write (`rewritten: null`), once after the access rows.
    assert.deepStrictEqual(patientReport.filter((e) => e.kind === 'clientData').map((e) => [e.accessId, e.holdsToken, e.rewritten]).sort(),
      [[accessIds.deleted, true, null], [accessIds.deleted, true, true], [accessIds.live, true, null], [accessIds.live, true, true]].sort());
    assert.ok(patientReport.findIndex((e) => e.kind === 'clientData' && e.rewritten === true) > patientReport.findLastIndex((e) => e.kind === 'clientDataToken'));
    const report = readReport(file);
    assert.deepStrictEqual([report[0].kind, report[0].mode], ['run', 'rewrite']);
    assert.strictEqual(report.filter((e) => e.kind === 'record').length, 10);
    assert.deepStrictEqual([report.at(-1).kind, report.at(-1).complete, report.at(-1).totals.rewritten, report.at(-1).totals.versions], ['end', true, 7, 2]);
    assert.match(out, /Run the dry run again, until it finds 0 to rewrite/);
    assert.match(out, /--legacy-collector: rewrite\n/);
    assert.match(out, /records rewritten\s+7\n/);
    assert.match(out, /LIVE access/);

    const rows = new Map([...await allRows(doctor), ...await allRows(patient)].map((r) => [r.id, r]));
    assert.deepStrictEqual([...rows.keys()].sort(), [...before.keys()].sort(), 'no row added or removed');
    const dirty = { inbox: patient, archive: patient, archiveV: patient, active: patient, activeTrashed: patient, never: patient, deleted: patient, otherV: patient, request: doctor, requestV: doctor };
    for (const [key, owner] of Object.entries(dirty)) {
      const row = rows.get(ids[key]);
      const was = before.get(ids[key]);
      const content = { ...was.content, apiEndpoint: ApiEndpoint.build(owner) };
      if (key === 'active') content.customData = { u: 'https://c.example.com/' };
      if (content.accessInfo != null) {
        content.accessInfo = { ...content.accessInfo };
        delete content.accessInfo.token;
      }
      assert.deepStrictEqual({ ...row, integrity: null }, { ...was, integrity: null, content }, key);
      assert.notStrictEqual(row.integrity, was.integrity, key + ': integrity recomputed');
      assertIntegrity(row, key);
    }
    assert.strictEqual(rows.get(ids.error).content.apiEndpoint, 'https://' + patient + '.elsewhere.example/');
    for (const key of ['refuse', 'pending', 'odd', 'other', 'cmc']) assert.deepStrictEqual(rows.get(ids[key]), before.get(ids[key]), key + ': untouched');
    assert.strictEqual((await rowOf(doctor, ids.activeTrashed)).trashed, true);
    // Of the patient's accesses only the copies in clientData (and the integrity) change: heads, history row, deleted access.
    const accessAfter = await fromCallback((cb) => accesses.exportAll({ id: patient, username: patient }, cb));
    assert.strictEqual(accessAfter.length, accessBefore.length);
    let copiesRewritten = 0;
    for (const was of accessBefore) {
      const now = accessAfter.find((a) => a.id === was.id);
      assert.deepStrictEqual({ ...now, clientData: null, integrity: null }, { ...was, clientData: null, integrity: null }, was.id + ': only clientData and integrity change');
      if (was.clientData?.['some-app'] != null) {
        copiesRewritten++;
        assert.deepStrictEqual(now.clientData, { 'some-app': { version: 0, eventData: { id: 'e', type: REQUEST, content: { apiEndpoint: ApiEndpoint.build(doctor) } } } }, was.id);
        if (integrity.accesses.isActive && was.integrity != null) {
          assert.notStrictEqual(now.integrity, was.integrity, was.id + ': integrity recomputed');
          assert.strictEqual(now.integrity, integrity.accesses.hash(now), was.id + ': integrity verifies');
        }
      } else assert.deepStrictEqual(now, was, was.id + ': untouched');
    }
    assert.strictEqual(copiesRewritten, 3, 'live head, its history row, the deleted access');
    assert.match(out, /access rows rewritten \(clientData copies\) 2, history rows 1\n/);

    for (const username of [doctor, patient]) {
      const again = dry(username);
      assert.match(again, /records rewritten\s+0 \(would be\)/);
      assert.match(again, /version rows rewritten\s+0 \(would be\)/);
      assert.match(again, /access rows rewritten \(clientData copies\) 0, history rows 0 \(would be\)/);
      assert.ok(!again.includes('LIVE access'), again);
    }
    // The copies are still listed, without a token.
    assert.ok(dry(patient).includes('access ' + accessIds.live + ' (shared, live), no token, 1 version row(s)\n'));
  });

  it('[LGCH] the accesses storage rewrites the clientData of one row by its own id, and nothing else of it', async function () {
    const owner = 'lgh' + cuid.slug().toLowerCase();
    const user = await fixtures.user(owner);
    const storagesMod = require('storages');
    const onPostgres = accesses.constructor.name === 'AccessesPG';
    async function raw (uid, id) {
      if (onPostgres) {
        const r = (await storagesMod.databasePG.query('SELECT * FROM accesses WHERE user_id = $1 AND id = $2', [uid, id])).rows[0];
        if (r == null) return null;
        const { client_data: clientData, integrity: stored, ...rest } = r;
        return { clientData, integrity: stored, rest: JSON.stringify(rest) };
      }
      const { UserBaseStorageDb } = require('storages/engines/sqlite/src/userBaseStorage/UserBaseStorageDb.ts');
      const udb = await UserBaseStorageDb.forUser(uid);
      const r = udb.db.prepare('SELECT * FROM accesses WHERE id = ?').get(id);
      if (r == null) return null;
      const { clientData, integrity: stored, ...rest } = JSON.parse(r.data);
      return { clientData, integrity: stored, rest: JSON.stringify([r.id, r.head_id, r.deleted, rest]) };
    }
    const ids = { live: cuid(), gone: cuid() };
    for (const key of Object.keys(ids)) {
      await user.access({ id: ids[key], token: key + '-' + cuid(), type: 'shared', name: key, clientData: { a: { n: 1 } } });
    }
    await fromCallback((cb) => accesses.snapshotHead({ id: owner, username: owner }, ids.live, cb));
    await fromCallback((cb) => accesses.delete({ id: owner, username: owner }, { id: ids.gone }, cb));
    const rows = await fromCallback((cb) => accesses.exportAll({ id: owner, username: owner }, cb));
    const history = rows.find((a) => a.headId === ids.live);
    assert.ok(history != null, 'a history row');
    const rewrite = (n) => (item) => ({ clientData: { a: { n } }, ...(item.integrity != null ? { integrity: integrity.accesses.hash({ ...item, clientData: { a: { n } } }) } : {}) });
    for (const [label, id, n] of [['head', ids.live, 2], ['history row', history.id, 3], ['deleted access', ids.gone, 4]]) {
      const before = await raw(owner, id);
      let seen = null;
      assert.strictEqual(await accesses._rewriteClientData({ id: owner, username: owner }, id, (item, info) => {
        seen = { item, info };
        return rewrite(n)(item);
      }), true, label);
      assert.deepStrictEqual(seen.item.clientData, { a: { n: 1 } }, label + ': the row as stored');
      assert.strictEqual(seen.info.integrityUnreadable, false, label);
      const after = await raw(owner, id);
      assert.strictEqual(after.rest, before.rest, label + ': every other column (token, modified, ...) as stored');
      assert.deepStrictEqual(after.clientData, { a: { n } }, label);
      if (before.integrity != null) {
        assert.strictEqual(String(after.integrity).startsWith('sealed:'), String(before.integrity).startsWith('sealed:'), label + ': stored form kept');
        const item = (await fromCallback((cb) => accesses.exportAll({ id: owner, username: owner }, cb))).find((a) => a.id === id);
        assert.strictEqual(item.integrity, integrity.accesses.hash(item), label + ': integrity verifies');
      }
    }
    // Null writes nothing; an unknown id, or the row of another account, is not written.
    const kept = await raw(owner, ids.live);
    assert.strictEqual(await accesses._rewriteClientData({ id: owner, username: owner }, ids.live, () => null), false);
    assert.strictEqual(await accesses._rewriteClientData({ id: owner, username: owner }, cuid(), rewrite(9)), false);
    assert.strictEqual(await accesses._rewriteClientData({ id: patient, username: patient }, ids.live, rewrite(9)), false);
    assert.deepStrictEqual(await raw(owner, ids.live), kept);
  });

  it('[LGCG] a token found in a row is removed from every field of it, each place reported, and a second run finds nothing', async function () {
    const withQuery = ApiEndpoint.build(doctor) + '?auth=' + tokens.doctor;
    await event(patient, 'reach', {
      type: REQUEST,
      streamIds: ['app-client-dr-form'],
      content: {
        type: ApiEndpoint.build(doctor, tokens.doctor),
        apiEndpoint: withQuery,
        requesterEventData: { ref: 'r-' + tokens.doctor },
        accessInfo: { id: accessIds.doctor, accessToken: tokens.doctor, user: { username: doctor } },
        unknownField: { note: 'token ' + tokens.doctor },
        status: 'Active'
      }
    });
    const before = await rowOf(patient, ids.reach);
    const dryRun = dry(patient);
    assert.match(dryRun, /records rewritten\s+1 \(would be\)/);
    assert.ok(dryRun.includes('LIVE access ' + doctor + '/' + accessIds.doctor + ' (shared), named by event(s) ' + ids.reach + '\n'), dryRun);
    assert.ok(!dryRun.includes('NOT CLEANED') && !dryRun.includes('REFUSED'), dryRun);
    const file = path.join(tmpDir, 'reach.jsonl');
    runCli(patient, ['--legacy-collector', '--report', file]);
    const places = readReport(file).filter((e) => e.kind === 'record').map((e) => [e.field, e.namedAccess.state, e.namedAccess.accessId]).sort();
    assert.deepStrictEqual(places, ['accessInfo', 'apiEndpoint', 'other', 'requesterEventData', 'type'].map((f) => [f, 'alive', accessIds.doctor]));
    const row = await rowOf(patient, ids.reach);
    assert.deepStrictEqual(row.content, {
      type: ApiEndpoint.build(doctor),
      apiEndpoint: ApiEndpoint.build(doctor) + '?auth=',
      requesterEventData: { ref: 'r-' },
      accessInfo: { id: accessIds.doctor, user: { username: doctor } },
      unknownField: { note: 'token ' },
      status: 'Active'
    });
    assert.deepStrictEqual({ ...row, content: null, integrity: null }, { ...before, content: null, integrity: null }, 'only the content and the integrity change');
    assertIntegrity(row, 'reach');
    assert.match(dry(patient), /records rewritten\s+0 \(would be\)/);
    await mall.events.delete(patient, await mall.events.getOne(patient, ids.reach));
  });

  it('[LGC7] --report: a new file of mode 0600, refused when it exists or without --legacy-collector', async function () {
    const file = path.join(tmpDir, 'before.jsonl');
    runCli(patient, ['--legacy-collector', '--dry-run', '--report', file]);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    const report = readReport(file);
    assert.deepStrictEqual(report.map((e) => e.kind), ['run', 'clientData', 'clientData', 'end']);
    assert.strictEqual(report[0].mode, 'dry-run');
    // Rewritten by [LGC4]: listed, no token left, nothing rewritten by a dry run.
    assert.deepStrictEqual(report.filter((e) => e.kind === 'clientData').map((e) => [e.accessId, e.access.state, e.holdsToken, e.rewritten]).sort(),
      [[accessIds.live, 'live', false, false], [accessIds.deleted, 'deleted', false, false]].sort());
    assert.ok(report.every((e) => e.kind !== 'clientData' || (e.account.username === patient && e.account.userId != null)));

    const before = fs.readFileSync(file, 'utf8');
    for (const [args, message] of [
      [['--legacy-collector', '--report', file], /--report: cannot create .*it exists already/],
      [['--report', path.join(tmpDir, 'other.jsonl')], /--report goes with --legacy-collector/],
      [['--legacy-collector', '--report'], /--report needs a file/],
      [['--legacy-collector', '--report', '--dry-run'], /--report needs a file/]
    ]) {
      const res = spawnCli(patient, args);
      assert.strictEqual(res.status, 1, res.stdout);
      assert.match(res.stderr, message);
    }
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    assert.deepStrictEqual(fs.readdirSync(tmpDir).filter((f) => f === 'other.jsonl'), []);
  });

  it('[LGC8] a signal stops the run: the account is in the report, the totals are printed, the exit code is not 0', async function () {
    const created = [];
    for (let i = 0; i < 5; i++) {
      created.push(cuid());
      await mall.events.create(doctor, { id: created[i], type: INVITE, streamIds: ['col-active'], time: T0, content: { name: 'S', apiEndpoint: ApiEndpoint.build(patient, tokens.live) } });
    }
    // The child signals itself when it prints the account, before its first write.
    const preload = path.join(tmpDir, 'signal.cjs');
    fs.writeFileSync(preload, `const log = console.log;
      console.log = (line, ...rest) => { log(line, ...rest); if (String(line).includes('LIVE access')) { process.kill(process.pid, process.env.LGC_SIGNAL); ${WAIT} } };`);
    for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
      const file = path.join(tmpDir, signal + '.jsonl');
      const res = spawnCli(doctor, ['--legacy-collector', '--report', file],
        { LGC_SIGNAL: signal, NODE_OPTIONS: ((process.env.NODE_OPTIONS ?? '') + ' --require ' + preload).trim() });
      assert.strictEqual(res.status, code, res.stdout + res.stderr);
      assert.match(res.stdout, /LIVE access/);
      assert.match(res.stdout, /records rewritten\s+\d+\n/);
      assert.ok(res.stdout.includes('STOPPED in account ' + doctor + ' (0 of 1 account(s) done): interrupted'), res.stdout);
      const report = readReport(file);
      assert.ok(report.some((e) => e.kind === 'record' && e.namedAccess.accessId === accessIds.live));
      assert.deepStrictEqual([report.at(-1).kind, report.at(-1).complete], ['end', false]);
    }
    runCli(doctor, ['--legacy-collector']);
    assert.match(dry(doctor), /records rewritten\s+0 \(would be\)/);
    for (const id of created) await mall.events.delete(doctor, await mall.events.getOne(doctor, id));
  });

  it('[LGC9] an error stops the run: the totals and the account reached are printed, exit code 1', async function () {
    // The report file fails at the account's entries: nothing of it may be written.
    const id = cuid();
    await mall.events.create(doctor, { id, type: INVITE, streamIds: ['col-active'], time: T0, content: { name: 'E', apiEndpoint: ApiEndpoint.build(patient, tokens.live) } });
    const preload = path.join(tmpDir, 'fail.cjs');
    fs.writeFileSync(preload, `const fs = require('fs'); const write = fs.writeFileSync;
      fs.writeFileSync = (fd, data, ...rest) => { if (String(data).includes('"kind":"record"')) throw new Error('disk full'); return write(fd, data, ...rest); };`);
    const res = spawnCli(doctor, ['--legacy-collector', '--report', path.join(tmpDir, 'fail.jsonl')],
      { NODE_OPTIONS: ((process.env.NODE_OPTIONS ?? '') + ' --require ' + preload).trim() });
    assert.strictEqual(res.status, 1, res.stdout);
    assert.ok(res.stdout.includes('STOPPED in account ' + doctor), res.stdout);
    assert.match(res.stderr, /^cmc-scrub-credentials: Error$/m);
    assert.ok(!(res.stdout + res.stderr).includes('disk full'), 'the message is not printed');
    assert.strictEqual((await rowOf(doctor, id)).content.apiEndpoint, ApiEndpoint.build(patient, tokens.live), 'not rewritten');
    await mall.events.delete(doctor, await mall.events.getOne(doctor, id));
  });

  it('[LGCE] a whole-core run stopped by an error or a signal in its second account: the first is reported and rewritten, the second is neither written nor lost', async function () {
    for (const how of ['error', 'SIGTERM']) {
      const rows = { [doctor]: cuid(), [patient]: cuid() };
      const endpoint = { [doctor]: ApiEndpoint.build(patient, tokens.live), [patient]: ApiEndpoint.build(doctor, tokens.doctor) };
      const streams = { [doctor]: 'col-active', [patient]: 'app-client-dr-form' };
      for (const username of [doctor, patient]) {
        await mall.events.create(username, { id: rows[username], type: INVITE, streamIds: [streams[username]], time: T0, content: { name: 'W', apiEndpoint: endpoint[username] } });
      }
      const preload = path.join(tmpDir, 'second-' + how + '.cjs');
      fs.writeFileSync(preload, `const fs = require('fs'); const write = fs.writeFileSync; let n = 0;
        fs.writeFileSync = (fd, data, ...rest) => {
          if (String(data).includes('"kind":"record"') && ++n === 2) {
            if ('${how}' === 'error') throw new Error('disk full');
            process.kill(process.pid, '${how}');
            ${WAIT} // delivered before the next turn
          }
          return write(fd, data, ...rest);
        };`);
      const file = path.join(tmpDir, 'second-' + how + '.jsonl');
      const res = spawnCli(null, ['--legacy-collector', '--report', file], { NODE_OPTIONS: ((process.env.NODE_OPTIONS ?? '') + ' --require ' + preload).trim() });
      assert.strictEqual(res.status, how === 'error' ? 1 : 143, res.stdout + res.stderr);
      const stoppedIn = res.stdout.match(/STOPPED in account (\S+) /)?.[1];
      assert.ok([doctor, patient].includes(stoppedIn), res.stdout);
      const first = stoppedIn === doctor ? patient : doctor;
      const named = first === doctor ? patient + '/' + accessIds.live : doctor + '/' + accessIds.doctor;
      assert.ok(res.stdout.includes('LIVE access ' + named), res.stdout);
      assert.match(res.stdout, /records rewritten\s+1\n/);
      assert.ok(!(await rowOf(first, rows[first])).content.apiEndpoint.includes('@'), 'the first account is rewritten');
      assert.strictEqual((await rowOf(stoppedIn, rows[stoppedIn])).content.apiEndpoint, endpoint[stoppedIn], 'the second is not');
      const report = readReport(file);
      assert.ok(report.some((e) => e.kind === 'record' && e.account.username === first && e.eventId === rows[first]));
      assert.deepStrictEqual([report.at(-1).kind, report.at(-1).complete, report.at(-1).accountReached], ['end', false, stoppedIn]);
      for (const username of [doctor, patient]) await mall.events.delete(username, await mall.events.getOne(username, rows[username]));
    }
  });

  it('[LGCD] an error that quotes the stored row: the token, and its first characters, appear in no output', async function () {
    const id = cuid();
    const secret = 'LEAKED' + cuid();
    const apiEndpoint = ApiEndpoint.build(patient, secret);
    await mall.events.create(doctor, { id, type: INVITE, streamIds: ['col-active'], time: T0, content: { name: 'L', apiEndpoint } });
    const store = localStore();
    const onPostgres = typeof store.db?.query === 'function';
    const clean = async (args) => {
      const file = path.join(tmpDir, cuid() + '.jsonl');
      const res = spawnCli(doctor, ['--legacy-collector', '--report', file, ...args]);
      const all = res.stdout + res.stderr + fs.readFileSync(file, 'utf8');
      assert.ok(!all.includes('LEAKED'), all);
      assert.strictEqual(res.status, 1, all);
      assert.ok(res.stdout.includes('STOPPED in account ' + doctor), all);
      assert.ok(res.stdout.includes(id), 'the row is named: ' + all);
      return res;
    };
    if (onPostgres) {
      // The column is JSONB, so a stored row always parses: the error quoting
      // it is one the database raises on the write.
      const fn = 'lgc_' + cuid.slug();
      await store.db.query(`CREATE FUNCTION ${fn}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION '%', OLD.content::text USING DETAIL = OLD.content::text; END $$ LANGUAGE plpgsql`, []);
      try {
        await store.db.query(`CREATE TRIGGER ${fn} BEFORE UPDATE ON events FOR EACH ROW WHEN (OLD.id = '${id}') EXECUTE FUNCTION ${fn}()`, []);
        const res = await clean([]);
        assert.match(res.stderr, /\[P0001\]/);
      } finally {
        await store.db.query(`DROP FUNCTION ${fn}() CASCADE`, []);
      }
    } else {
      const { db } = await store.storage.forUser(doctor);
      const content = db.prepare('SELECT content FROM events WHERE eventid = ?').get(id).content;
      // Not JSON, starting with the token: what the parse error quotes.
      db.prepare('UPDATE events SET content = ? WHERE eventid = ?').run(secret + ' ' + content, id);
      try {
        assert.throws(() => JSON.parse(secret + ' ' + content), /LEAKED/, 'the parse error does quote it');
        for (const args of [[], ['--dry-run']]) assert.match((await clean(args)).stderr, /UnreadableRowError/);
      } finally {
        db.prepare('UPDATE events SET content = ? WHERE eventid = ?').run(content, id);
      }
    }
    assert.strictEqual((await rowOf(doctor, id)).content.apiEndpoint, apiEndpoint, 'not rewritten');
    await mall.events.delete(doctor, await mall.events.getOne(doctor, id));
  });

  it('[LGC6] the run without the option rewrites the CMC record and touches no legacy record', async function () {
    const id = cuid();
    await mall.events.create(doctor, { id, type: INVITE, streamIds: ['col-active'], time: T0, content: { name: 'C', apiEndpoint: ApiEndpoint.build(patient, tokens.never) } });
    const before = (await allRows(doctor)).filter((r) => r.id !== ids.cmc);
    assert.deepStrictEqual(linesOf(runCli(doctor, [])), cmcOutput('rewrite', 1, 0));
    assert.deepStrictEqual((await rowOf(doctor, ids.cmc)).content, { status: 'completed', capabilityUrl: 'https://cap.example.com/' });
    assert.deepStrictEqual((await allRows(doctor)).filter((r) => r.id !== ids.cmc), before);
    assert.deepStrictEqual(linesOf(runCli(doctor, [])), cmcOutput('rewrite', 0, 1));
    await mall.events.delete(doctor, await mall.events.getOne(doctor, id));
  });

  it('[LGC5] a stored integrity that does not verify is kept and counted', async function () {
    const id = cuid();
    const bogus = 'EVENT:0:sha256-bogus';
    await mall.events.create(doctor, { id, type: INVITE, streamIds: ['col-active'], time: T0, content: { name: 'B', apiEndpoint: ApiEndpoint.build(patient, tokens.never) }, integrity: bogus, created: 1, createdBy: 'a', modified: 1, modifiedBy: 'a' }, null, true);
    try {
      const out = runCli(doctor, ['--legacy-collector']);
      assert.match(out, /integrity not verifying \(kept as stored\)\s+1\n/);
      assert.ok(out.includes('integrity of event ' + id + ' does not verify: kept as stored'), out);
      const row = await rowOf(doctor, id);
      assert.strictEqual(row.content.apiEndpoint, ApiEndpoint.build(patient));
      assert.strictEqual(row.integrity, bogus);
    } finally {
      await mall.events.delete(doctor, await mall.events.getOne(doctor, id));
    }
  });

  it('[LGCF] an output longer than a pipe holds reaches a slow reader whole, the totals last, the status kept', async function () {
    const owner = 'lgf' + cuid.slug().toLowerCase();
    await (await fixtures.user(owner)).stream({ id: 'col-error', name: 'error' + cuid.slug() });
    const count = 800;
    const odd = [];
    for (let i = 0; i < count; i += 50) {
      await Promise.all(Array.from({ length: Math.min(50, count - i) }, async () => {
        const id = cuid();
        odd.push(id);
        await mall.events.create(owner, { id, time: T0, created: 1500, createdBy: 'a-old', modified: 1600, modifiedBy: 'a-old', type: INVITE, streamIds: ['col-error'], content: { name: 'Odd', apiEndpoint: 'odd-' + i + '@host.example/' } });
      }));
    }
    const res = spawnSync('sh', ['-c', '{ node "$0" --user "$1" --legacy-collector --dry-run; echo "status $?" >&3; } | (sleep 1; cat)', CLI, owner], {
      cwd: path.resolve(__dirname, '../../../'),
      env: { ...process.env, ...childStorageEngineEnv(), service__api: ApiEndpoint.build('{username}') },
      encoding: 'utf8',
      timeout: 90000,
      maxBuffer: 1e8,
      stdio: ['ignore', 'pipe', 'pipe', 'pipe']
    });
    assert.ok(res.stdout.length > 64 * 1024, 'the output is longer than a pipe holds: ' + res.stdout.length);
    for (const id of odd) assert.ok(res.stdout.includes('NOT UNDERSTOOD: apiEndpoint of event ' + id + ' '), id);
    assert.match(res.stdout, /integrity not verifying \(kept as stored\)\s+0\n/);
    assert.strictEqual(res.output[3], 'status 0\n', res.stderr);
  });
});
