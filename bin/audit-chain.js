#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// The audit chain, offline.
//
//   node bin/audit-chain.js verify [--user <id>]... [--chain-since <ISO time>] [--pubkey <pem>]... [--anchors <file>] [--no-account-cuts] [--json] [--config <file>]
//   node bin/audit-chain.js keygen --out <file>
//   node bin/audit-chain.js checkpoint [--user <id>]... [--reanchor] [--config <file>]
//
// `verify` opens the audit store of this core's configuration READ-ONLY (it
// creates and changes nothing: no table, no migration, no scrub; on
// PostgreSQL a role holding SELECT on the audit tables suffices; on SQLite
// each file is opened read-only) and checks, per trail, every record of the
// audit chain against its hash, every link, the head, and lists the records
// outside the chain. No server needs to run: a copy of the store and a
// configuration pointing at it suffice.
//
// `keygen` writes a new Ed25519 private key (PEM, mode 600, never over an
// existing file) for `audit.chain.checkpoint.privateKeyFile` and prints its
// public key (stdout) and its key id (stderr).
//
// `checkpoint` signs the head of every trail that has records chained after
// its last checkpoint (reason `manual`), with the key of the configuration,
// and anchors it as the server does: run it from cron to sign idle trails.
// It writes to the audit store: run it as the OS user of the server.
//
// Exit: 0 nothing found / done; 1 a failure was found (verify) or a trail
// could not be signed (checkpoint); 2 the run could not complete
// (configuration, a trail that cannot be opened read-only).

const path = require('path');
const fs = require('fs');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');

const USAGE = `Usage: node bin/audit-chain.js <command> [options]

Commands:
  verify       verify the audit chain of this core's audit store, opened read-only
  keygen       write a new checkpoint key (Ed25519, PEM) and print its public key
  checkpoint   sign the head of every trail with records chained since its last checkpoint

verify options:
  --user <id>             verify this trail only (repeatable; the platform trail is "platform-trail")
  --chain-since <time>    ISO time with its zone (e.g. 2026-12-01T00:00:00Z) from which every process
                          of the core chained its records: any record outside the chain with a
                          later time, or with none, is a failure
  --pubkey <file>         a public key (PEM) the checkpoint signatures are checked against
                          (repeatable: every key the core ever signed with). The public key is
                          enough: whoever verifies needs no private key (a private key file is
                          accepted, only its public half is used)
  --anchors <file>        the anchor lines (copies of the signed checkpoints kept outside the store):
                          each must match the chain and a stored checkpoint. The file is read
                          line by line; with --user only the lines of those trails are kept,
                          else every line (memory grows with the lines kept): verify a very
                          large copy per --user, or split it by period
  --no-account-cuts       for a platform whose policy is to keep the accounts' audit trails: a
                          prune anchor stored on an account's trail is a failure (unexpected-cut),
                          and that trail is verified from its first record
  --json                  the report as JSON on stdout
  --config <file>         the configuration file of the core (as for bin/master.js)

keygen options:
  --out <file>            where to write the private key (mode 600; an existing file is never replaced)

checkpoint options:
  --user <id>             sign this trail only (repeatable)
  --reanchor              also send every signed checkpoint stored for these trails to the anchor
                          again (the anchor file and/or command): fills the holes a failed or
                          dropped anchor line left; the copy then holds duplicates, which verify
                          accepts
  --config <file>         the configuration file of the core (as for bin/master.js)

  -h, --help              this help

Exit codes: 0 nothing found or done, 1 a failure was found (verify) or a trail could not be signed
(checkpoint), 2 the run could not complete.
`;

const COMMANDS = ['verify', 'keygen', 'checkpoint'];

function parseArgs (argv) {
  const out = { command: null, users: [], chainSince: null, json: false, out: null, pubkeys: [], anchors: null, reanchor: false, noAccountCuts: false, help: false, error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v == null || v.startsWith('--')) { out.error = `${a}: a value is required`; return null; }
      return v;
    };
    if (a === '-h' || a === '--help') {
      out.help = true;
    } else if (a === '--json') {
      out.json = true;
    } else if (a === '--reanchor') {
      out.reanchor = true;
    } else if (a === '--no-account-cuts') {
      out.noAccountCuts = true;
    } else if (a === '--user') {
      const v = value();
      if (v != null) out.users.push(v);
    } else if (a === '--chain-since') {
      out.chainSince = value();
    } else if (a === '--out') {
      out.out = value();
    } else if (a === '--pubkey') {
      const v = value();
      if (v != null) out.pubkeys.push(v);
    } else if (a === '--anchors') {
      out.anchors = value();
    } else if (a === '--config') {
      value(); // read by the configuration loader below
    } else if (!a.startsWith('-') && out.command == null) {
      out.command = a;
    } else {
      out.error = out.error ?? `unknown argument: ${a}`;
    }
  }
  if (out.error == null && out.command != null) {
    const allowed = { verify: ['users', 'chainSince', 'json', 'pubkeys', 'anchors', 'noAccountCuts'], keygen: ['out'], checkpoint: ['users', 'reanchor'] }[out.command] ?? [];
    const given = { users: out.users.length > 0, chainSince: out.chainSince != null, json: out.json, out: out.out != null, pubkeys: out.pubkeys.length > 0, anchors: out.anchors != null, reanchor: out.reanchor, noAccountCuts: out.noAccountCuts };
    const flag = { users: '--user', chainSince: '--chain-since', json: '--json', out: '--out', pubkeys: '--pubkey', anchors: '--anchors', reanchor: '--reanchor', noAccountCuts: '--no-account-cuts' };
    const stray = Object.keys(given).find((k) => given[k] && !allowed.includes(k));
    if (stray != null) out.error = `${flag[stray]} is not an option of ${out.command}`;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (args.error != null || !COMMANDS.includes(args.command)) {
  process.stderr.write((args.error ?? (args.command == null ? 'a command is required' : `unknown command: ${args.command}`)) + '\n\n' + USAGE);
  process.exit(2);
}

// keygen: no configuration, no store.
if (args.command === 'keygen') {
  process.exit(keygen(args.out));
}

let chainSinceMs = null;
if (args.chainSince != null) {
  // A time without its zone is read as local time on one host and UTC on another: refused.
  if (!/T.*(Z|[+-]\d{2}(:?\d{2})?)$/i.test(args.chainSince)) {
    process.stderr.write(`--chain-since: give a date and time with its zone (Z or an offset), e.g. 2026-12-01T00:00:00Z: ${args.chainSince}\n`);
    process.exit(2);
  }
  chainSinceMs = Date.parse(args.chainSince);
  if (!Number.isFinite(chainSinceMs)) {
    process.stderr.write(`--chain-since: not a time: ${args.chainSince}\n`);
    process.exit(2);
  }
}

// --pubkey: read before anything is opened (a bad file is a usage error);
// --anchors: read as a stream before the store is opened.
const verifyInputs = { publicKeys: null, anchors: null };
try {
  if (args.pubkeys.length > 0) verifyInputs.publicKeys = readPublicKeys(args.pubkeys);
} catch (err) {
  process.stderr.write(err.message + '\n');
  process.exit(2);
}

const configFileArg = (() => {
  const i = process.argv.indexOf('--config');
  return i !== -1 && process.argv[i + 1] != null ? process.argv[i + 1] : null;
})();
if (process.argv.includes('--config') &&
    (configFileArg == null || configFileArg.startsWith('-') || !fs.existsSync(path.resolve(process.cwd(), configFileArg)))) {
  process.stderr.write(`--config: file not found: ${configFileArg ?? '(missing <file>)'}\n`);
  process.exit(2);
}

require('@pryv/boiler').init({
  appName: 'audit-chain',
  baseFilesDir: path.resolve(__dirname, '../'),
  baseConfigDir: path.resolve(__dirname, '../config/'),
  extraConfigs: [{
    // stdout carries the report: logs go to stderr.
    scope: 'cli-logs-stderr',
    data: { logs: { console: { stderr: true } } }
  }, {
    scope: 'default-paths',
    file: path.resolve(__dirname, '../config/plugins/paths-config.js')
  }, ...(args.command === 'checkpoint'
    // The whole storage layer is opened, as bin/admin.js opens it.
    ? [{
        pluginAsync: require('../config/plugins/systemStreams')
      }, {
        scope: 'default-audit-path',
        file: path.resolve(__dirname, '../config/plugins/default-path.js')
      }, {
        plugin: require('../config/plugins/core-identity')
      }]
    : []), ...(configFileArg != null
    ? [{ scope: 'host-config', file: path.resolve(process.cwd(), configFileArg) }]
    : [])]
});

(async () => {
  let store = null;
  try {
    const { getConfig, getLogger } = require('@pryv/boiler');
    const config = await getConfig();
    if (args.command === 'checkpoint') {
      await exitOnceWritten(await checkpoint(config, getLogger));
      return;
    }
    const userIdsAsked = args.users.length > 0 ? [...new Set(args.users)] : null;
    if (args.anchors != null) verifyInputs.anchors = await readAnchors(args.anchors, userIdsAsked);
    // Only the plugin loader: the storages barrel would open the base and
    // platform stores and initialise the audit storage (which writes).
    const pluginLoader = require('../storages/pluginLoader.ts');
    await pluginLoader.init(config);
    const engine = pluginLoader.getEngineFor('auditStorage');
    if (engine == null) throw usageError('no audit storage is configured (storages.audit.engine)');
    if (engine === 'postgresql') require('../storages/engines/postgresql/src/databaseUrl.ts').applyDatabaseUrl(config);
    const mod = pluginLoader.getEngineModule(engine);
    if (typeof mod.openAuditReadOnly !== 'function') throw usageError(`the audit engine "${engine}" cannot open its store read-only: nothing verified`);
    const engineConfig = config.get('storages:engines:' + engine) || {};
    store = mod.openAuditReadOnly({ ...engineConfig, getLogger });

    const { verifyAuditStore, verifyExitCode, formatAuditChainReport } = require('../storages/interfaces/auditStorage/auditChainVerify.ts');
    const userIds = userIdsAsked;
    if (userIds != null) {
      const known = new Set(await store.trails());
      const missing = userIds.filter((u) => !known.has(u));
      if (missing.length > 0) throw usageError(`no audit trail in this store for: ${missing.join(', ')}`);
    }
    const report = await verifyAuditStore(store, { userIds, chainSinceMs, noAccountCuts: args.noAccountCuts, ...verifyInputs });
    process.stdout.write(args.json ? JSON.stringify(report, null, 2) + '\n' : formatAuditChainReport(report));
    await closeQuietly(store);
    await exitOnceWritten(verifyExitCode(report));
  } catch (err) {
    await closeQuietly(store);
    // The store (not one trail) could not be opened read-only: a message, not a stack.
    const unreadable = err?.code === 'AUDIT_STORE_UNREADABLE';
    const text = err.isUsage || unreadable ? err.message + (unreadable && err.remedy ? ` (${err.remedy})` : '') : (err.stack || err.message || String(err));
    process.stderr.write('audit-chain: ' + text + '\n');
    await exitOnceWritten(2);
  }
})();

/** The public keys of `--pubkey` files (PEM; a private key file gives its public key), by key id. */
function readPublicKeys (files) {
  const { auditChainKey, auditChainKeyId } = require('../storages/interfaces/auditStorage/auditChain.ts');
  const keys = new Map();
  for (const f of files) {
    let pem;
    try {
      pem = fs.readFileSync(path.resolve(process.cwd(), f));
    } catch (err) {
      throw new Error(`--pubkey: ${f} cannot be read (${err.code ?? err.message})`);
    }
    let key;
    try {
      key = auditChainKey(pem, 'public');
    } catch (err) {
      throw new Error(`--pubkey: ${f} is ${err.message}`);
    }
    keys.set(auditChainKeyId(key), key);
  }
  return keys;
}

/**
 * The lines of an `--anchors` file, read line by line (never as one string),
 * grouped by trail; with `userIds`, only the lines of those trails are kept.
 * Blank lines are skipped; any other line that is not an anchor line refuses
 * the run (a usage error). Memory grows with the lines kept.
 */
async function readAnchors (file, userIds) {
  const readline = require('readline');
  const { parseAnchorLine } = require('../storages/interfaces/auditStorage/auditChain.ts');
  const keep = userIds == null ? null : new Set(userIds);
  const byTrail = new Map();
  const unreadable = (err) => usageError(`--anchors: ${file} cannot be read (${err?.code ?? err?.message ?? String(err)})`);
  const input = fs.createReadStream(path.resolve(process.cwd(), file), { encoding: 'utf8' });
  let streamError = null;
  try {
    await new Promise((resolve, reject) => { input.once('ready', resolve); input.once('error', reject); });
  } catch (err) {
    throw unreadable(err);
  }
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  // A read that fails after the open (a directory, an I/O error) ends the lines.
  input.on('error', (err) => { streamError = err; lines.close(); });
  let n = 0;
  try {
    for await (const line of lines) {
      if (streamError != null) break;
      n++;
      if (line.trim() === '') continue;
      let anchor;
      try {
        anchor = parseAnchorLine(line);
      } catch {
        throw usageError(`--anchors: line ${n} of ${file} is not an audit chain anchor line`);
      }
      if (keep != null && !keep.has(anchor.userId)) continue;
      const list = byTrail.get(anchor.userId);
      if (list == null) byTrail.set(anchor.userId, [anchor]);
      else list.push(anchor);
    }
  } catch (err) {
    throw err?.isUsage ? err : unreadable(err);
  } finally {
    lines.close();
    input.destroy();
  }
  if (streamError != null) throw unreadable(streamError);
  return byTrail;
}

/** Writes a new Ed25519 private key to `out` (mode 600, never over a file); prints the public key and the key id. */
function keygen (out) {
  if (out == null) {
    process.stderr.write('keygen: --out <file> is required\n\n' + USAGE);
    return 2;
  }
  const crypto = require('crypto');
  const { auditChainKeyId } = require('../storages/interfaces/auditStorage/auditChain.ts');
  const file = path.resolve(process.cwd(), out);
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  try {
    fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
    fs.chmodSync(file, 0o600);
  } catch (err) {
    process.stderr.write(err.code === 'EEXIST'
      ? `keygen: ${file} exists: refused, nothing written (an existing key is never replaced)\n`
      : `keygen: ${file} cannot be written (${err.code ?? err.message})\n`);
    return 2;
  }
  const keyId = auditChainKeyId(publicKey);
  process.stderr.write(`keygen: private key written to ${file} (mode 600). Set audit.chain.checkpoint.privateKeyFile to it ` +
    '(keep it off the database volume, in a directory only the core\'s user can write) and audit.chain.checkpoint.keyId to ' +
    `${keyId} (recommended: the core then refuses to start with any other key file).\n` +
    'keygen: the public key follows on stdout: give it to whoever verifies (verify --pubkey <file>), and keep every public key after a rotation.\n' +
    `keygen: key id ${keyId}\n`);
  process.stdout.write(publicKey.export({ type: 'spki', format: 'pem' }));
  return 0;
}

/**
 * Signs the head of each trail (all, or `--user`) that has records chained
 * after its last checkpoint: reason `manual`, anchored as the server does.
 * Returns the exit code.
 */
async function checkpoint (config, getLogger) {
  const { describeAuditChainConfig, createAuditCheckpointer } = require('../components/audit/src/auditCheckpoints.ts');
  const { hasAuditChainReads } = require('../storages/interfaces/auditStorage/AuditStorage.ts');
  const problems = describeAuditChainConfig(config).problems;
  if (problems.length > 0) throw usageError(problems.map((p) => p.message).join('; '));
  const checkpointer = createAuditCheckpointer(config, getLogger('audit-chain'));
  if (!checkpointer.signing) throw usageError('no checkpoint key is configured (audit.chain.checkpoint.privateKeyFile): the chain is hash-only, nothing to sign');
  if (args.reanchor && checkpointer.anchor == null) throw usageError('--reanchor: no anchor is configured (audit.chain.checkpoint.anchorFile, anchorCommand)');
  const { anchorLineOf } = require('../storages/interfaces/auditStorage/auditChain.ts');
  const storages = require('storages');
  await storages.init(config);
  const storage = storages.auditStorage;
  if (storage == null || typeof storage.auditChainTrails !== 'function') throw usageError('the audit storage of this core cannot chain its records');
  const all = await storage.auditChainTrails();
  let userIds = all;
  if (args.users.length > 0) {
    userIds = [...new Set(args.users)];
    const known = new Set(all);
    const missing = userIds.filter((u) => !known.has(u));
    if (missing.length > 0) throw usageError(`no audit trail in this store for: ${missing.join(', ')}`);
  }
  const counts = { signed: 0, upToDate: 0, notChained: 0, failed: 0, reanchored: 0 };
  // --reanchor: every signed checkpoint stored for the trail, sent to the anchor again (after the trail's own signing).
  const reanchor = async (trail, userId) => {
    if (!args.reanchor || typeof trail.auditCheckpoints !== 'function') return;
    for (const cp of await trail.auditCheckpoints()) {
      if (cp.signature == null) continue;
      checkpointer.anchor.push(anchorLineOf(userId, cp));
      counts.reanchored++;
    }
  };
  for (const userId of userIds) {
    // Never open (and so create the journal of) a file of the server's as another OS user.
    const owner = fileOwnerProblem(storage, userId);
    if (owner != null) {
      counts.failed++;
      process.stdout.write(`trail ${userId}: NOT SIGNED: ${owner}\n`);
      continue;
    }
    try {
      const trail = await storage.forUser(userId);
      const head = hasAuditChainReads(trail) ? await trail.auditChainHead() : null;
      if (head == null) {
        counts.notChained++;
        process.stdout.write(`trail ${userId}: not chained\n`);
        continue;
      }
      if (head.seq <= (head.lastCheckpointSeq ?? 0)) {
        counts.upToDate++;
        process.stdout.write(`trail ${userId}: up to date (checkpoint at seq ${head.lastCheckpointSeq})\n`);
        await reanchor(trail, userId);
        continue;
      }
      const cp = checkpointer.build(userId, head.seq, head.rowHash, 'manual');
      const stored = await checkpointer.store(trail, userId, cp);
      counts[stored ? 'signed' : 'upToDate']++;
      process.stdout.write(`trail ${userId}: ${stored ? 'signed' : 'up to date'} at seq ${head.seq}\n`);
      await reanchor(trail, userId);
    } catch (err) {
      counts.failed++;
      process.stdout.write(`trail ${userId}: NOT SIGNED: ${err?.message ?? String(err)}\n`);
    }
  }
  if (checkpointer.anchor != null) await checkpointer.anchor.flush();
  const { auditAnchorTrouble } = require('../components/audit/src/auditCheckpoints.ts');
  const anchorFailed = auditAnchorTrouble.file + auditAnchorTrouble.command + auditAnchorTrouble.dropped;
  process.stdout.write(`checkpoint: ${userIds.length} trails: ${counts.signed} signed, ${counts.upToDate} up to date, ` +
    `${counts.notChained} not chained, ${counts.failed} not signed; key ${checkpointer.keyId}` +
    (args.reanchor ? `; ${counts.reanchored} stored checkpoint(s) sent to the anchor again` : '') +
    (anchorFailed > 0 ? `; ${anchorFailed} anchor line(s) failed (see the log)` : '') + '\n');
  return counts.failed > 0 || anchorFailed > 0 ? 1 : 0;
}

/** SQLite: the trail's file belongs to another OS user (a message), else null. */
function fileOwnerProblem (storage, userId) {
  if (typeof storage.existingPathForUser !== 'function' || typeof process.getuid !== 'function') return null;
  let file;
  try {
    file = storage.existingPathForUser(userId);
  } catch {
    return null;
  }
  try {
    const uid = fs.statSync(file).uid;
    return uid !== process.getuid() ? `the audit file ${file} belongs to the OS user with uid ${uid}: run this command as that user` : null;
  } catch {
    return null;
  }
}

function usageError (message) {
  return Object.assign(new Error(message), { isUsage: true });
}

async function closeQuietly (store) {
  try { if (store != null) await store.close(); } catch (_e) { /* exiting */ }
}
