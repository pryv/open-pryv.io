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

/**
 * [DAUD] `bin/admin.js delegation audit-delegates` (methods/helpers/delegationAudit.ts):
 * the active delegation relationships of this core's accounts, each with the
 * verdict on its delegate account; report only, or `--apply`.
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

const path = require('path');
const { spawnSync } = require('child_process');
const { childStorageEngineEnv } = require('test-helpers');

const CLI = path.resolve(__dirname, '../../../bin/admin.js');

function runCli (args) {
  const res = spawnSync('node', [CLI, ...args], {
    cwd: path.resolve(__dirname, '../../../'),
    env: { ...process.env, ...childStorageEngineEnv() },
    encoding: 'utf8',
    timeout: 60000,
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

describe('[DAUD] delegation audit-delegates', function () {
  this.timeout(120_000);

  let fixtures, usersRepository, mall, delegation, verifier, audit;

  before(async function () {
    await initTests();
    await initCore();
    await require('api-server/src/methods/delegations.ts').default(global.app.api);
    fixtures = getNewFixture();
    usersRepository = await require('business/src/users/index.ts').getUsersRepository();
    mall = await require('api-server/src/methods/helpers/cmcMall.ts').buildMallForCmc();
    delegation = require('delegation');
    audit = require('api-server/src/methods/helpers/delegationAudit.ts');
    const config = await require('@pryv/boiler').getConfig();
    const sessions = (await require('storage').getStorageLayer()).sessions;
    verifier = require('api-server/src/methods/helpers/delegationVerify.ts').createDelegationVerifier({
      mall,
      platform: await require('platform').getPlatform(),
      usersRepository,
      thisCoreId: config.get('core:id') ?? null,
      fetch: require('business/src/outbound/peerFetch.ts').peerFetch,
      destroySession: (token) => new Promise((resolve, reject) => sessions.destroy(token, (err) => err != null ? reject(err) : resolve())),
      logger: require('@pryv/boiler').getLogger('test:daud'),
    });
  });

  after(async function () {
    if (fixtures != null) { try { await fixtures.clean(); } catch (_e) { /* best-effort */ } }
  });

  async function makeActor (prefix, username) {
    const name = username ?? (prefix + cuid().slice(-8));
    const token = cuid();
    const u = await fixtures.user(name);
    await u.access({ token, type: 'personal' });
    await u.session(token);
    return { username: name, token, id: await usersRepository.getUserIdForUsername(name), delegationsPath: '/' + name + '/delegations' };
  }
  async function attachActive (controlled, delegate) {
    const inv = await coreRequest.post(controlled.delegationsPath + '/attach-request').set('Authorization', controlled.token).send({ delegateUsername: delegate.username });
    assert.strictEqual(inv.status, 201, JSON.stringify(inv.body));
    const acc = await coreRequest.post(delegate.delegationsPath + '/controlled/' + controlled.username + '/accept').set('Authorization', delegate.token).send({});
    assert.strictEqual(acc.status, 200, JSON.stringify(acc.body));
    return acc.body.delegation.relId;
  }
  async function anchorOf (controlled, relId) {
    return await delegation.store.findAnchorByRelId(mall, controlled.id, relId);
  }
  async function patch (controlled, relId, { stripId = false, age = true } = {}) {
    const anchor = await anchorOf(controlled, relId);
    const p = {};
    if (age) p.activatedAt = anchor.content.activatedAt - 3600;
    if (stripId) p.delegate = { username: anchor.content.delegate.username, hostSlug: anchor.content.delegate.hostSlug };
    await delegation.store.updateAnchorContent(mall, controlled.id, anchor, p);
  }
  async function controlMarkers (actor) {
    const accesses = await mall.accesses.get(actor.id, {});
    return accesses.filter((a) => a.clientData?.delegation?.kind === 'control').length;
  }

  /**
   * An owner with three delegates: one live without its id recorded, one
   * replaced by a new account of its name, one whose record is missing within
   * the grace after activation (undecided).
   */
  async function seed () {
    const owner = await makeActor('daudo');
    const live = await makeActor('daudl');
    const replaced = await makeActor('daudr');
    const recent = await makeActor('daudn');
    const relLive = await attachActive(owner, live);
    const relReplaced = await attachActive(owner, replaced);
    const relRecent = await attachActive(owner, recent);
    await patch(owner, relLive, { stripId: true });
    await patch(owner, relReplaced);
    await usersRepository.deleteOne(replaced.id, replaced.username);
    await makeActor(null, replaced.username);
    await delegation.store.deleteMirror(mall, recent.id, await delegation.store.findMirrorByRelId(mall, recent.id, relRecent));
    return { owner, live, replaced, recent, relLive, relReplaced, relRecent };
  }

  function byRel (rows) {
    return Object.fromEntries(rows.map((r) => [r.relId, [r.verdict, r.reason, r.action, r.hasId]]));
  }

  it('[DAUD1] the report lists the verdicts and writes nothing', async function () {
    const s = await seed();
    const before = JSON.stringify([await anchorOf(s.owner, s.relLive), await anchorOf(s.owner, s.relReplaced), await anchorOf(s.owner, s.relRecent)].map((a) => a.content));
    const { rows, summary } = await audit.auditDelegates({ mall, accounts: { [s.owner.username]: s.owner.id }, verifier });
    assert.deepStrictEqual(byRel(rows), {
      [s.relLive]: ['ok', 'holds-relationship', 'none', false],
      [s.relReplaced]: ['gone', 'no-relationship', 'none', true],
      [s.relRecent]: ['unknown', 'within-grace', 'none', true],
    });
    assert.deepStrictEqual([summary.ok, summary.gone, summary.unknown], [1, 1, 1]);
    assert.strictEqual(audit.exitCodeOf(summary), 3);
    const after = JSON.stringify([await anchorOf(s.owner, s.relLive), await anchorOf(s.owner, s.relReplaced), await anchorOf(s.owner, s.relRecent)].map((a) => a.content));
    assert.strictEqual(after, before, 'nothing written');
    assert.strictEqual(await controlMarkers(s.owner), 3);
  });

  it('[DAUD2] --apply: the live one gets its id, the replaced one is retired, the undecided one is untouched', async function () {
    const s = await seed();
    const { rows, summary } = await audit.auditDelegates({ mall, accounts: { [s.owner.username]: s.owner.id }, verifier, apply: true });
    assert.deepStrictEqual(byRel(rows), {
      [s.relLive]: ['ok', 'holds-relationship', 'backfilled', false],
      [s.relReplaced]: ['gone', 'no-relationship', 'retired', true],
      [s.relRecent]: ['unknown', 'within-grace', 'none', true],
    });
    assert.deepStrictEqual([summary.retired, summary.backfilled], [1, 1]);
    assert.strictEqual(audit.exitCodeOf(summary), 3);
    assert.strictEqual((await anchorOf(s.owner, s.relLive)).content.delegate.userId, s.live.id);
    assert.strictEqual((await anchorOf(s.owner, s.relReplaced)).content.status, 'stale');
    assert.strictEqual((await anchorOf(s.owner, s.relRecent)).content.status, 'active');
    assert.strictEqual(await controlMarkers(s.owner), 2, 'the retired relationship\'s control access is gone, the others stay');
    // A second run finds nothing gone: the retired one is no longer active.
    const again = await audit.auditDelegates({ mall, accounts: { [s.owner.username]: s.owner.id }, verifier, apply: true });
    assert.strictEqual(again.summary.gone, 0);
  });

  it('[DAUD3] the shell command: report by default (exit 3, nothing changed), JSON rows without a token; options of other commands refused', async function () {
    const s = await seed();
    const res = runCli(['delegation', 'audit-delegates', '--username', s.owner.username, '--json']);
    assert.strictEqual(res.status, 3, res.stdout + res.stderr);
    const lines = res.stdout.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepStrictEqual(lines.at(-1).summary.gone, 1);
    assert.deepStrictEqual(byRel(lines.slice(0, -1)), {
      [s.relLive]: ['ok', 'holds-relationship', 'none', false],
      [s.relReplaced]: ['gone', 'no-relationship', 'none', true],
      [s.relRecent]: ['unknown', 'within-grace', 'none', true],
    });
    assert.strictEqual((await anchorOf(s.owner, s.relReplaced)).content.status, 'active', 'report only');
    const applied = runCli(['delegation', 'audit-delegates', '--username', s.owner.username, '--apply']);
    assert.strictEqual(applied.status, 3, applied.stdout + applied.stderr);
    assert.match(applied.stdout, /retired 1, account ids recorded 1/);
    // Credentials were retired: the running core is told (its workers drop
    // them from their cache and stop their webhooks), or the operator is told
    // it was not, as after `accesses revoke`.
    assert.match(applied.stdout, /Running core: (told \(its workers drop the access from their cache|not told \(.*restart it to apply the revocation at once)/);
    assert.strictEqual((await anchorOf(s.owner, s.relReplaced)).content.status, 'stale');
    // Nothing retired: nothing to tell.
    const noop = runCli(['delegation', 'audit-delegates', '--username', s.owner.username, '--apply', '--json']);
    const summaryLine = JSON.parse(noop.stdout.trim().split('\n').at(-1));
    assert.strictEqual(summaryLine.summary.retired, 0, noop.stdout);
    assert.strictEqual(summaryLine.runningCore, undefined);
    assert.strictEqual(runCli(['cmc', 'audit-peers', '--apply']).status, 2);
    assert.strictEqual(runCli(['delegation', 'audit-delegates', '--max-hosts', '3']).status, 2);
    assert.strictEqual(runCli(['delegation', 'audit-delegates', '--username', 'daud-nobody-' + cuid().slice(-6)]).status, 1);
  });
});
