/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * [LGCR] The run of `bin/cmc-scrub-credentials.js --legacy-collector` over
 * accounts, with stores in memory: what is reported, when, and what is written.
 */

const assert = require('node:assert/strict');
const { runLegacyCollectorScrub, describeError } = require('../src/legacyCollectorRun.ts');

const INVITE = 'invite/collector-v1';
const REQUEST = 'request/collector-client-v1';
const API = 'https://host.example.com/{username}/';
const own = (username, token) => 'https://' + (token != null ? token + '@' : '') + 'host.example.com/' + username + '/';

describe('[LGCR] cmc/legacyCollectorRun', () => {
  /**
   * @param world `{ accounts: { <username>: { rows, accesses } }, ... }`; every
   *   step (report, print, write) is pushed to `log`, in order.
   */
  function setup (world, { dryRun = false, pageSize = 2, overrides = {} } = {}) {
    const log = [];
    const usernames = Object.keys(world);
    const accountOf = (userId) => world[userId.replace(/^id-/, '')];
    const deps = {
      events: {
        _getRowsOfTypesPage: async (userId, types, afterId, limit) => accountOf(userId).rows
          .filter((r) => types.includes(r.type) && (afterId == null || r.id > afterId))
          .sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit).map((r) => structuredClone(r)),
        _rewriteRowContent: async (userId, rowId, rewrite) => {
          const row = accountOf(userId).rows.find((r) => r.id === rowId);
          if (row == null) return false;
          const next = rewrite(structuredClone(row));
          if (next == null) return false;
          log.push({ write: rowId });
          row.content = next.content;
          row.integrity = next.integrity;
          return true;
        }
      },
      findAccessByToken: async (owner, token) => (accountOf(owner.id).accesses ?? []).find((a) => a.token === token && a.deleted == null && a.headId == null) ?? null,
      allAccesses: async (owner, onUnreadable) => {
        for (let i = 0; i < (accountOf(owner.id).unreadable ?? 0); i++) onUnreadable();
        return (accountOf(owner.id).accesses ?? []).filter((a) => a.unreadable !== true);
      },
      resolveName: async (name) => (usernames.includes(name) ? { userId: 'id-' + name } : undefined),
      getUsername: async (userId) => userId.replace(/^id-/, ''),
      hashEvent: (event) => 'hash:' + event.id + ':' + JSON.stringify(event.content),
      rewriteAccessClientData: async (owner, rowId, rewrite) => {
        const a = (accountOf(owner.id).accesses ?? []).find((x) => x.id === rowId);
        if (a == null || a.unreadable === true) return false;
        const next = rewrite(structuredClone(a), { integrityUnreadable: a.integrityUnreadable === true });
        if (next == null) return false;
        log.push({ writeAccess: rowId });
        a.clientData = next.clientData;
        if (a.integrity != null && a.integrityUnreadable !== true && next.integrity !== undefined) a.integrity = next.integrity;
        return true;
      },
      hashAccess: (access) => 'ahash:' + (access.headId ?? access.id) + ':' + JSON.stringify(access.clientData ?? null),
      endpointConfig: { api: API },
      print: (line) => log.push({ print: line }),
      report: (entries) => log.push({ report: entries }),
      ...overrides
    };
    const params = { users: usernames.map((username) => ({ userId: 'id-' + username, username })), dryRun, pageSize };
    return { log, deps, run: () => runLegacyCollectorScrub(deps, params) };
  }
  const invite = (id, apiEndpoint, extra = {}) => {
    const row = { id, type: INVITE, streamIds: ['c-active'], content: { name: 'n', apiEndpoint }, ...extra };
    return { ...row, integrity: 'hash:' + (row.headId ?? row.id) + ':' + JSON.stringify(row.content) };
  };
  const out = (log) => log.filter((l) => l.print != null).map((l) => l.print).join('\n');
  const entries = (log) => log.filter((l) => l.report != null).flatMap((l) => l.report);
  const patient = (token = 'tok-pat-0001') => ({ rows: [], accesses: [{ id: 'acc-p', type: 'shared', token }] });

  it('[LGR1] an account is reported, then printed, before its first write; a dry run writes nothing', async () => {
    const world = () => ({ doc: { rows: [invite('e1', own('pat', 'tok-pat-0001')), invite('v1', own('pat', 'tok-pat-0001'), { headId: 'e1' })] }, pat: patient() });
    const { log, run } = setup(world());
    const { complete, totals } = await run();
    assert.equal(complete, true);
    const at = (test) => log.findIndex(test);
    const reported = at((l) => l.report?.some((e) => e.kind === 'record'));
    const printed = at((l) => l.print?.includes('LIVE access pat/acc-p'));
    const written = at((l) => l.write != null);
    assert.ok(reported >= 0 && reported < printed && printed < written, JSON.stringify({ reported, printed, written }));
    assert.deepEqual([totals.rewritten, totals.versions, totals.changed], [1, 1, 0]);
    const dry = setup(world(), { dryRun: true });
    await dry.run();
    assert.ok(!dry.log.some((l) => l.write != null));
    assert.deepEqual(entries(dry.log), entries(log), 'the same entries, dry run or not (one run end included)');
  });

  it('[LGR2] an error in the second account: the first one is printed and written, the totals and the account reached too', async () => {
    const world = { doc: { rows: [invite('e1', own('pat', 'tok-pat-0001'))] }, doc2: { rows: [invite('e2', own('pat', 'tok-pat-0001'))] }, pat: patient() };
    const { log, deps, run } = setup(world);
    const page = deps.events._getRowsOfTypesPage;
    deps.events._getRowsOfTypesPage = async (userId, ...args) => {
      if (userId === 'id-doc2') throw new Error('storage gone');
      return page(userId, ...args);
    };
    const { complete, error, totals } = await run();
    assert.equal(complete, false);
    assert.equal(error.message, 'storage gone');
    assert.equal(totals.rewritten, 1);
    assert.match(out(log), /LIVE access pat\/acc-p/);
    assert.match(out(log), /records rewritten {6}1\n/);
    assert.match(out(log), /STOPPED in account doc2 \(1 of 3 account\(s\) done\): Error \(user id id-doc2\)\. Run again/);
    const end = entries(log).at(-1);
    assert.deepEqual([end.kind, end.complete, end.accountReached, end.totals.rewritten], ['end', false, 'doc2', 1]);
  });

  it('[LGR3] an error while resolving or reporting an account: none of its rows is written', async () => {
    for (const broken of ['findAccessByToken', 'allAccesses', 'report']) {
      const world = { doc: { rows: [invite('e1', own('pat', 'tok-pat-0001'))] }, pat: patient() };
      const { log, deps, run } = setup(world);
      const before = deps[broken];
      let failed = false;
      deps[broken] = (...args) => {
        if (failed) return before(...args);
        failed = true;
        throw new Error('broken');
      };
      const { complete } = await run();
      assert.equal(complete, false, broken);
      assert.ok(!log.some((l) => l.write != null), broken + ': nothing written');
    }
  });

  it('[LGR4] a stop request ends the run between two rows, with the totals so far', async () => {
    const rows = ['e1', 'e2', 'e3'].map((id) => invite(id, own('pat', 'tok-pat-0001')));
    let stop = false;
    const { log, run } = setup({ doc: { rows }, pat: patient() }, { overrides: { shouldStop: () => stop } });
    const push = log.push.bind(log);
    log.push = (l) => { if (l.write === 'e2') stop = true; return push(l); };
    const { complete, error, totals } = await run();
    assert.equal(complete, false);
    assert.equal(error, undefined);
    assert.equal(totals.rewritten, 2);
    assert.match(out(log), /STOPPED in account doc \(0 of 2 account\(s\) done\): interrupted/);
  });

  it('[LGR5] the row is rewritten as stored at write time; one that took a token not reported is left', async () => {
    const rows = [invite('e1', own('pat', 'tok-pat-0001')), invite('e2', own('pat', 'tok-pat-0001')), invite('e3', own('pat', 'tok-pat-0001'))];
    const { log, run } = setup({ doc: { rows }, pat: patient() });
    const push = log.push.bind(log);
    let changed = false;
    log.push = (l) => {
      if (!changed && l.report?.some((e) => e.kind === 'record')) {
        changed = true; // written by the core after the read
        rows[0].content = { name: 'renamed', apiEndpoint: own('pat', 'tok-pat-0001'), chat: { x: 1 } };
        rows[1].content = { name: 'n', apiEndpoint: own('pat', 'tok-new-0002') };
        rows[2].type = 'note/txt';
      }
      return push(l);
    };
    const { totals } = await run();
    assert.deepEqual(rows[0].content, { name: 'renamed', apiEndpoint: own('pat'), chat: { x: 1 } });
    assert.equal(rows[1].content.apiEndpoint, own('pat', 'tok-new-0002'), 'left for the next run');
    assert.equal(rows[2].content.apiEndpoint, own('pat', 'tok-pat-0001'), 'no longer a collector record');
    assert.deepEqual([totals.rewritten, totals.changed], [1, 1]);
    assert.match(out(log), /changed meanwhile, left for the next run +1\n/);
  });

  it('[LGR6] every place the records give for a token is tried, and live wins over elsewhere, whatever the order', async () => {
    // In one record: the endpoint names another host, accessInfo names the account.
    const content = { apiEndpoint: 'https://tok-pat-0001@other.example.org/', accessInfo: { id: 'acc-p', token: 'tok-pat-0001', user: { username: 'pat' } }, status: 'Active' };
    const request = { id: 'r1', type: REQUEST, streamIds: ['s'], content };
    const a = setup({ doc: { rows: [request] }, pat: patient() }, { dryRun: true });
    await a.run();
    assert.match(out(a.log), /live 1, not live 0, elsewhere 0/);
    // Two records naming the token through different hosts, in both orders.
    const foreign = 'https://tok-pat-0001@other.example.org/nobody/';
    for (const [first, second] of [[foreign, own('pat', 'tok-pat-0001')], [own('pat', 'tok-pat-0001'), foreign]]) {
      const b = setup({ doc: { rows: [invite('e1', first), invite('e2', second)] }, pat: patient() }, { dryRun: true });
      await b.run();
      assert.match(out(b.log), /live 1, not live 0, elsewhere 0/);
    }
  });

  it('[LGR7] report entries: place, named access by state, host and account only when elsewhere, never a token nor an endpoint', async () => {
    const tokens = { alive: 'tok-alive-01', expired: 'tok-expired-02', gone: 'tok-gone-03', away: 'tok-away-04', del: 'tok-del-05' };
    const copy = { k: { eventData: { type: REQUEST, content: { apiEndpoint: own('doc', tokens.del) } } } };
    const world = {
      doc: {
        rows: [
          invite('e1', own('pat', tokens.alive)), invite('e1v', own('pat', tokens.alive), { headId: 'e1' }),
          invite('e2', own('pat', tokens.expired), { trashed: true }), invite('e3', own('pat', tokens.gone)),
          invite('e4', 'https://' + tokens.away + '@eve.other.example/'),
          { id: 'e5', type: REQUEST, streamIds: ['s'], content: { apiEndpoint: own('pat', tokens.del), accessInfo: { id: 'acc-del:3', token: tokens.del, user: { username: 'pat' } } } }
        ]
      },
      pat: {
        rows: [],
        accesses: [
          { id: 'acc-live', type: 'shared', token: tokens.alive, clientData: copy },
          { id: 'h1', headId: 'acc-live', type: 'shared', clientData: copy },
          { id: 'acc-exp', type: 'app', token: tokens.expired, expires: 1000 },
          { id: 'acc-del', type: 'shared', deleted: 2000 }
        ]
      }
    };
    const { log, run } = setup(world, { dryRun: true });
    await run();
    const all = entries(log);
    const text = JSON.stringify(all) + out(log);
    for (const t of Object.values(tokens)) assert.ok(!text.includes(t), 'no token');
    assert.ok(!text.includes('https://'), 'no endpoint');
    const of = (eventId, row = 'current', field = 'apiEndpoint') => all.find((e) => e.kind === 'record' && e.eventId === eventId && e.row === row && e.field === field);
    assert.deepEqual(of('e1'), {
      kind: 'record',
      account: { userId: 'id-doc', username: 'doc' },
      type: INVITE,
      eventId: 'e1',
      row: 'current',
      eventState: 'active',
      recordState: 'active',
      field: 'apiEndpoint',
      namedAccess: { state: 'alive', accessId: 'acc-live', type: 'shared', ownerUserId: 'id-pat', ownerUsername: 'pat' },
      clientDataCopy: true
    });
    assert.equal(of('e1', 'version').namedAccess.accessId, 'acc-live');
    assert.equal(of('e2').eventState, 'trashed');
    assert.deepEqual([of('e2').namedAccess.state, of('e2').namedAccess.accessId, of('e2').clientDataCopy], ['expired', 'acc-exp', false]);
    assert.deepEqual([of('e3').namedAccess.state, of('e3').namedAccess.accessId, of('e3').clientDataCopy], ['deleted', null, null]);
    assert.deepEqual(of('e4').namedAccess, { state: 'elsewhere', host: 'eve.other.example', account: 'eve' });
    for (const field of ['apiEndpoint', 'accessInfo.token']) {
      assert.deepEqual([of('e5', 'current', field).namedAccess.state, of('e5', 'current', field).namedAccess.accessId], ['deleted', 'acc-del'], field);
    }
    const copies = all.filter((e) => e.kind === 'clientData');
    assert.deepEqual(copies.map((e) => [e.account.username, e.accessId, e.row, e.versionRows, e.holdsToken, e.access.state]),
      [['pat', 'acc-live', 'current', 1, true, 'live']]);
    assert.equal(all.at(-1).kind, 'end');
  });

  it('[LGR9] an error is printed as its name, its code and the row: never its message', async () => {
    assert.equal(describeError(Object.assign(new Error('quotes tok-secret'), { name: 'DatabaseError', code: '23514', detail: 'tok-secret' })), 'DatabaseError [23514]');
    assert.equal(describeError(Object.assign(new SyntaxError('tok-secret is not valid JSON'), { rowId: 'row1' })), 'SyntaxError, row row1');
    for (const odd of [null, undefined, 'tok-secret', { name: 'tok secret', code: 'a b' }, Object.assign(new Error('x'), { name: 'n\n', code: {} })]) assert.equal(describeError(odd), 'Error');
    const { log, deps, run } = setup({ doc: { rows: [invite('e1', own('pat', 'tok-pat-0001'))] }, pat: patient() });
    deps.events._rewriteRowContent = async () => { throw new SyntaxError('tok-pat-0001'); };
    await run();
    assert.match(out(log), /STOPPED in account doc \(0 of 2 account\(s\) done\): SyntaxError \(user id id-doc, writing row e1\)\. Run again/);
    assert.ok(!JSON.stringify(log).includes('tok-pat'));
  });

  it('[LGRA] a row whose tokens changed in number is left, and one the finder does not account for is refused', async () => {
    const { takeLegacyCollector } = require('../src/legacyCollectorScrub.ts');
    const rows = [invite('e1', own('pat', 'tok-pat-0001')), invite('e2', own('pat', 'tok-pat-0001'))];
    const { log, run } = setup({ doc: { rows }, pat: patient() }, {
      overrides: {
        // A finder that misses the token of e2.
        take: (type, content) => {
          const taken = takeLegacyCollector(type, content);
          return content.name === 'missed' ? { ...taken, found: [] } : taken;
        }
      }
    });
    rows[1].content.name = 'missed';
    const push = log.push.bind(log);
    let changed = false;
    log.push = (l) => {
      if (!changed && l.report?.some((e) => e.kind === 'record')) {
        changed = true; // the same token, once more
        rows[0].content = { ...rows[0].content, apiEndpoint: own('pat', 'tok-pat-0001') + '?again=' + own('pat', 'tok-pat-0001') };
      }
      return push(l);
    };
    const { totals } = await run();
    assert.ok(!log.some((l) => l.write != null), 'nothing written');
    assert.deepEqual([totals.rewritten, totals.changed, totals.refused, totals.left], [0, 1, 1, 1]);
    assert.match(out(log), /LEFT: event e1 changed since it was reported/);
    assert.match(out(log), /REFUSED: event e2: the tokens found/);
    assert.match(out(log), /refused, tokens do not account for the change +1\n/);
    assert.ok(entries(log).some((e) => e.kind === 'refused' && e.eventId === 'e2'));
    assert.ok(!JSON.stringify(log).includes('tok-pat'));
  });

  it('[LGRB] an access elsewhere is named by its account for the record\'s own endpoint only', async () => {
    const detail = 'POST https://tok-hook-01@hooks.example.org/s3cretpath0001/x failed';
    const rows = [
      { id: 'r1', type: REQUEST, streamIds: ['s'], content: { deactivatedDetail: detail, accessInfo: { clientData: { u: 'https://tok-info-02@info.example.org/s3cretpath0002/' } } } },
      invite('e1', 'see https://tok-text-03@text.example.org/s3cretpath0003/'),
      invite('e2', 'https://tok-away-04@away.example.org/eve/?next=https://tok-next-05@next.example.org/s3cretpath0005/')
    ];
    const { log, run } = setup({ doc: { rows } }, { dryRun: true });
    await run();
    const named = entries(log).filter((e) => e.kind === 'record').map((e) => [e.field, e.namedAccess.host, e.namedAccess.account]);
    assert.deepEqual(named.sort(), [
      ['accessInfo', 'info.example.org', null],
      ['apiEndpoint', 'away.example.org', 'eve'],
      ['apiEndpoint', 'next.example.org', null],
      ['apiEndpoint', 'text.example.org', null],
      ['deactivatedDetail', 'hooks.example.org', null]
    ]);
    assert.ok(!JSON.stringify(log).includes('s3cretpath'));
  });

  it('[LGRC] a report that fails at its end keeps what stopped the run, and is an error of a complete one', async () => {
    for (const stopped of [true, false]) {
      const { log, deps, run } = setup({ doc: { rows: [invite('e1', own('pat', 'tok-pat-0001'))] }, pat: patient() }, { overrides: { shouldStop: () => stopped } });
      const report = deps.report;
      deps.report = (list) => {
        if (list[0].kind === 'end') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        report(list);
      };
      const { complete, error } = await run();
      assert.equal(complete, false);
      assert.equal(error?.code, stopped ? undefined : 'ENOSPC');
      assert.match(out(log), /The end of the report was not written: Error \[ENOSPC\]/);
      assert.equal(/STOPPED in account doc .*interrupted/.test(out(log)), stopped);
    }
  });

  it('[LGRD] clientDataCopy is null when the row of the named access cannot be read', async () => {
    const world = { doc: { rows: [invite('e1', own('pat', 'tok-pat-0001'))] }, pat: { rows: [], accesses: [{ id: 'acc-p', type: 'shared', token: 'tok-pat-0001', unreadable: true }], unreadable: 1 } };
    const { log, run } = setup(world, { dryRun: true });
    await run();
    const [entry] = entries(log).filter((e) => e.kind === 'record');
    assert.deepEqual([entry.namedAccess.state, entry.namedAccess.accessId, entry.clientDataCopy], ['alive', 'acc-p', null]);
  });

  it('[LGR8] what is left and what cannot be checked is counted apart from what is clean', async () => {
    const { takeLegacyCollector } = require('../src/legacyCollectorScrub.ts');
    const world = {
      doc: {
        rows: [
          invite('e1', own('pat')), invite('e2', 'tok@host.example.com/pat/'), invite('e3', 'https://to ken@host.example.com/pat/'),
          { ...invite('e4', own('pat')), content: { name: 'n', customData: { u: own('pat', 'custom') } } },
          { ...invite('e5', own('pat')), content: { name: 'kept', customData: { u: own('pat', 'custom') } } }
        ]
      },
      pat: { rows: [], accesses: [], unreadable: 2 }
    };
    // A finder that leaves e5 as it is: its field is reported, not cleaned.
    const take = (type, content) => content?.name === 'kept' ? { cleaned: null, found: [], changed: 0, explained: 0 } : takeLegacyCollector(type, content);
    const { log, run } = setup(world, { overrides: { take } });
    const { totals } = await run();
    assert.deepEqual([totals.seen, totals.rewritten, totals.clean, totals.left, totals.notUnderstood, totals.unreadable], [5, 1, 1, 3, 2, 2]);
    assert.deepEqual(world.doc.rows[3].content, { name: 'n', customData: { u: own('pat') } }, 'any field is rewritten');
    assert.match(out(log), /account pat\n {6}2 access row\(s\) not checked/, 'reported for an account with nothing else');
    assert.deepEqual(entries(log).filter((e) => e.kind !== 'end').map((e) => [e.kind, e.eventId, e.field]).sort(),
      [['notCleaned', 'e5', 'customData'], ['notUnderstood', 'e2', 'apiEndpoint'], ['notUnderstood', 'e3', 'apiEndpoint'], ['record', 'e4', 'customData']]);
  });

  describe('[LGRK] copies in accesses\' clientData', () => {
    const copy = (content) => ({ version: 0, eventData: { id: 'r', type: REQUEST, content } });
    const ahash = (id, clientData) => 'ahash:' + id + ':' + JSON.stringify(clientData);
    const withIntegrity = (a) => ({ ...a, integrity: ahash(a.headId ?? a.id, a.clientData) });
    // pat holds a request record naming doc's access, and copies of requests in its own accesses' clientData.
    function world () {
      const recordToken = 'tok-doc-000001';
      const copyToken = 'tok-copy-00002';
      const request = { id: 'r1', type: REQUEST, streamIds: ['s'], content: { apiEndpoint: own('doc', recordToken), status: 'Active' } };
      const cd = {
        'app-a': copy({ apiEndpoint: own('doc', copyToken), note: 'see ' + recordToken }),
        nested: { more: [copy({ apiEndpoint: own('doc'), requesterEventData: { ref: 'x-' + recordToken } })] },
        other: { kept: 'https://keep-0003@k.example.com/' }
      };
      return {
        recordToken,
        copyToken,
        cd,
        accounts: {
          pat: {
            rows: [request],
            accesses: [
              withIntegrity({ id: 'acc-live', type: 'shared', token: 'own-1', clientData: cd }),
              withIntegrity({ id: 'h1', headId: 'acc-live', type: 'shared', clientData: { k: copy({ apiEndpoint: own('doc', copyToken) }) } }),
              withIntegrity({ id: 'acc-del', type: 'shared', deleted: 2000, clientData: { k: copy({ apiEndpoint: own('doc', recordToken) }) } }),
              { ...withIntegrity({ id: 'acc-bad', type: 'app', token: 'own-2', clientData: { k: copy({ apiEndpoint: own('doc', copyToken) }) } }), integrity: 'bogus' },
              withIntegrity({ id: 'acc-none', type: 'app', token: 'own-3', clientData: { k: copy({ apiEndpoint: own('doc') }) } }),
              // Its only token: one of the records', as text.
              withIntegrity({ id: 'acc-text', type: 'app', token: 'own-4', clientData: { k: copy({ apiEndpoint: own('doc'), note: 'see ' + recordToken }) } })
            ]
          },
          doc: { rows: [], accesses: [{ id: 'acc-doc', type: 'shared', token: recordToken }, { id: 'acc-doc2', type: 'shared', token: copyToken }] }
        }
      };
    }

    it('[LGRL] a dry run counts the access rows to rewrite (head, history) and names what the copies\' tokens name', async () => {
      const w = world();
      const before = structuredClone(w.accounts.pat.accesses);
      const { log, run } = setup(w.accounts, { dryRun: true });
      const { totals } = await run();
      assert.deepEqual(w.accounts.pat.accesses, before, 'nothing written');
      assert.deepEqual([totals.accessHeads, totals.accessVersions, totals.rewritten, totals.refused], [4, 1, 1, 0]);
      assert.match(out(log), /access rows rewritten \(clientData copies\) 4, history rows 1 \(would be\)/);
      assert.match(out(log), /access rows to rewrite 4, history rows to rewrite 1/);
      assert.match(out(log), /strings with a token cut out as text +3 \(would be\)/);
      assert.match(out(log), /LIVE access doc\/acc-doc2 \(shared\), named by the clientData of access\(es\) acc-live, acc-bad/);
      assert.match(out(log), /integrity of access acc-bad does not verify: kept as stored/);
      const all = entries(log);
      assert.deepEqual(all.filter((e) => e.kind === 'clientDataToken').map((e) => [e.accessId, e.namedAccess.accessId]).sort(),
        [['acc-bad', 'acc-doc2'], ['acc-del', 'acc-doc'], ['acc-live', 'acc-doc2']]);
      assert.deepEqual(all.filter((e) => e.kind === 'clientData').map((e) => [e.accessId, e.holdsToken, e.rewritten]).sort(),
        [['acc-bad', true, false], ['acc-del', true, false], ['acc-live', true, false], ['acc-none', false, false], ['acc-text', true, false]]);
      for (const t of [w.recordToken, w.copyToken]) assert.ok(!JSON.stringify(log).includes(t), 'no token');
    });

    it('[LGRM] a rewrite cleans every copy (head, history row, deleted access), copies first, integrity recomputed or kept, a second run finds nothing', async () => {
      const w = world();
      const { log, run } = setup(w.accounts);
      const { totals, complete } = await run();
      assert.equal(complete, true);
      assert.deepEqual([totals.accessHeads, totals.accessVersions, totals.rewritten, totals.changed, totals.refused], [4, 1, 1, 0, 0]);
      const [live, hist, del, bad, none, text] = w.accounts.pat.accesses;
      assert.deepEqual(text.clientData, { k: copy({ apiEndpoint: own('doc'), note: 'see ' }) }, 'a copy holding only a record\'s token as text');
      assert.deepEqual(live.clientData, {
        'app-a': copy({ apiEndpoint: own('doc'), note: 'see ' }),
        nested: { more: [copy({ apiEndpoint: own('doc'), requesterEventData: { ref: 'x-' } })] },
        other: { kept: 'https://keep-0003@k.example.com/' }
      }, 'the record\'s token goes from the copies too; nothing outside a copy changes');
      assert.deepEqual(hist.clientData, { k: copy({ apiEndpoint: own('doc') }) });
      assert.deepEqual(del.clientData, { k: copy({ apiEndpoint: own('doc') }) });
      for (const a of [live, hist, del]) assert.equal(a.integrity, ahash(a.headId ?? a.id, a.clientData), a.id + ': integrity recomputed');
      assert.equal(bad.integrity, 'bogus', 'a stored integrity that does not verify is kept');
      assert.deepEqual(bad.clientData, { k: copy({ apiEndpoint: own('doc') }) });
      assert.equal(none.integrity, ahash('acc-none', none.clientData), 'untouched');
      assert.equal(live.token, 'own-1');
      const firstAccess = log.findIndex((l) => l.writeAccess != null);
      const firstEvent = log.findIndex((l) => l.write != null);
      assert.ok(firstAccess >= 0 && firstAccess < firstEvent, 'the copies are rewritten before the records');
      const all = entries(log);
      // Before the first write (`rewritten: null`), then once the access rows are processed.
      assert.deepEqual(all.filter((e) => e.kind === 'clientData').map((e) => e.rewritten), [null, null, null, null, null, true, true, true, false, true]);
      const finalAt = log.findIndex((l) => l.report?.some((e) => e.kind === 'clientData' && e.rewritten !== null));
      assert.ok(finalAt > log.findLastIndex((l) => l.writeAccess != null), 'the final entries follow the access writes');
      assert.deepEqual(all.filter((e) => e.kind === 'clientData' && e.rewritten !== null).map((e) => [e.accessId, e.rewritten]).sort(),
        [['acc-bad', true], ['acc-del', true], ['acc-live', true], ['acc-none', false], ['acc-text', true]]);
      const again = setup(w.accounts, { dryRun: true });
      const second = await again.run();
      assert.deepEqual([second.totals.accessHeads, second.totals.accessVersions, second.totals.rewritten], [0, 0, 0]);
      assert.ok(entries(again.log).filter((e) => e.kind === 'clientData').every((e) => e.holdsToken === false));
    });

    it('[LGRN] a copy that took a token not reported is left; a stop between two access rows writes nothing more', async () => {
      const w = world();
      const { log, run } = setup(w.accounts);
      const push = log.push.bind(log);
      let changed = false;
      log.push = (l) => {
        if (!changed && l.report?.some((e) => e.kind === 'clientDataToken')) {
          changed = true;
          w.accounts.pat.accesses[0].clientData['app-a'].eventData.content.apiEndpoint = own('doc', 'tok-new-000009');
        }
        return push(l);
      };
      const { totals } = await run();
      assert.equal(totals.changed, 1);
      assert.match(out(log), /LEFT: clientData of access acc-live changed since it was reported/);
      assert.equal(w.accounts.pat.accesses[0].clientData['app-a'].eventData.content.apiEndpoint, own('doc', 'tok-new-000009'));
      assert.ok(entries(log).some((e) => e.kind === 'clientData' && e.accessId === 'acc-live' && e.rewritten === false));

      let stop = false;
      const w2 = world();
      const s = setup(w2.accounts, { overrides: { shouldStop: () => stop } });
      const push2 = s.log.push.bind(s.log);
      s.log.push = (l) => { if (l.writeAccess != null) stop = true; return push2(l); };
      const stopped = await s.run();
      assert.equal(stopped.complete, false);
      assert.equal(s.log.filter((l) => l.writeAccess != null).length, 1);
      assert.ok(!s.log.some((l) => l.write != null), 'the records keep their tokens for the next run');
      // The account's accesses with a copy are in the report all the same, with what was rewritten.
      const final = entries(s.log).filter((e) => e.kind === 'clientData' && e.rewritten !== null);
      assert.deepEqual(final.map((e) => [e.accessId, e.rewritten]).sort(),
        [['acc-bad', false], ['acc-del', false], ['acc-live', false], ['acc-none', false], ['acc-text', false]]);
    });

    it('[LGRO] an access row whose stored integrity does not open keeps it and is counted', async () => {
      const w = world();
      Object.assign(w.accounts.pat.accesses[2], { integrityUnreadable: true });
      const { log, run } = setup(w.accounts);
      const { totals } = await run();
      assert.equal(w.accounts.pat.accesses[2].integrity, ahash('acc-del', world().accounts.pat.accesses[2].clientData));
      assert.match(out(log), /integrity of access acc-del does not open: kept as stored/);
      assert.equal(totals.unverified, 2);
    });
  });

  it('[LGRE] a token found in a record is removed from every field of that row, the places reported, never the token', async () => {
    const tok = 'tok-pat-0001';
    const content = { name: 'n', apiEndpoint: own('pat', tok), customData: { note: 'shared ' + tok }, extra: tok };
    const rows = [invite('e1', own('pat')), { ...invite('e1'), id: 'e2', content }];
    rows[1].integrity = 'hash:e2:' + JSON.stringify(content);
    const { log, run } = setup({ doc: { rows }, pat: patient(tok) });
    const { totals } = await run();
    assert.deepEqual(rows[1].content, { name: 'n', apiEndpoint: own('pat'), customData: { note: 'shared ' } });
    assert.equal(rows[1].integrity, 'hash:e2:' + JSON.stringify(rows[1].content), 'integrity recomputed');
    assert.deepEqual([totals.rewritten, totals.refused, totals.left], [1, 0, 0]);
    const places = entries(log).filter((e) => e.kind === 'record').map((e) => [e.field, e.namedAccess.state]).sort();
    assert.deepEqual(places, [['apiEndpoint', 'alive'], ['customData', 'alive'], ['other', 'alive']]);
    assert.ok(!JSON.stringify(log).includes(tok));
    // Nothing left: a second run rewrites nothing.
    const again = setup({ doc: { rows }, pat: patient(tok) }, { dryRun: true });
    assert.equal((await again.run()).totals.rewritten, 0);
  });
});
