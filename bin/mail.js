#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// CLI for inspecting and editing in-process mail templates in PlatformDB.
// Works whether the master process is running or not: rows replicate to the
// other cores through rqlite. This CLI sends no refresh to running workers
// (there is no periodic refresh either): they load the new version when they
// restart. Templates are Pug limited to an allowed subset
// (components/mail/src/templateValidator.ts): `set` and `seed` refuse the
// others, and `validate` reports stored rows outside it.
//
// Usage:
//   node bin/mail.js templates list
//   node bin/mail.js templates get <type> <lang> <part>
//   node bin/mail.js templates set <type> <lang> <part> --file <path>
//   node bin/mail.js templates delete <type> <lang> [part]
//   node bin/mail.js templates seed [--from <dir>]
//   node bin/mail.js templates validate
//   node bin/mail.js send-test <type> <lang> <recipient-email>

const path = require('node:path');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');
const fs = require('node:fs/promises');
const { validateMailTemplate, assertValidMailTemplate, describe } = require('../components/mail/src/templateValidator.ts');
const { effectiveTemplates, readShipped, readTemplatesDir, SHIPPED_TEMPLATES_DIR } = require('../components/mail/src/templateSet.ts');
const { mailTemplateRules, sensitiveMailTypes } = require('../components/business/src/emails/sensitiveTemplates.ts');

if (process.argv.slice(2).some(a => a === '--help' || a === '-h')) {
  printUsage(process.stdout);
  process.exit(0);
}

// A core that layers a host-config file (storage, PlatformDB settings) on top,
// as `bin/master.js --config` does: load it here too. Boiler silently skips a
// missing file: refuse instead of reading the wrong store.
const configFileArg = (() => {
  const i = process.argv.indexOf('--config');
  return i !== -1 && process.argv[i + 1] != null ? process.argv[i + 1] : null;
})();
if (process.argv.includes('--config') &&
    (configFileArg == null || configFileArg.startsWith('-') ||
     !require('node:fs').existsSync(path.resolve(process.cwd(), configFileArg)))) {
  console.error(`--config: file not found: ${configFileArg ?? '(missing <file>)'}`);
  process.exit(1);
}

require('@pryv/boiler').init({
  appName: 'mail-cli',
  baseFilesDir: path.resolve(__dirname, '../'),
  baseConfigDir: path.resolve(__dirname, '../config/'),
  extraConfigs: [{
    scope: 'default-paths',
    file: path.resolve(__dirname, '../config/plugins/paths-config.js')
  }, {
    pluginAsync: require('../config/plugins/systemStreams')
  }, {
    plugin: require('../config/plugins/core-identity')
  }, {
    // stdout carries the command's output (`templates get > file`): logs go to stderr.
    scope: 'mail-cli-logs',
    data: { logs: { console: { stderr: true } } }
  }, ...(configFileArg != null
    ? [{ scope: 'host-config', file: path.resolve(process.cwd(), configFileArg) }]
    : [])]
});

(async () => {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.command == null) {
      printUsage(process.stderr);
      await exitOnceWritten(1);
    }

    const platformDB = await initPlatformDB();

    switch (args.command) {
      case 'templates':
        await runTemplates(platformDB, args);
        break;
      case 'send-test':
        await runSendTest(platformDB, args);
        break;
      default:
        console.error('Unknown command: ' + args.command);
        printUsage(process.stderr);
        await exitOnceWritten(1);
    }
    await exitOnceWritten(0);
  } catch (err) {
    console.error('Error:', err.message);
    if (process.env.DEBUG) console.error(err.stack);
    await exitOnceWritten(1);
  }
})();

async function initPlatformDB () {
  const { getConfig } = require('@pryv/boiler');
  const config = await getConfig();
  const rqliteUrl = config.get('storages:engines:rqlite:url') || 'http://localhost:4001';
  await waitForRqlite(rqliteUrl, rqliteAuthHeader(config));
  await require('storages').init(config);
  // The configuration boot opens the platform's sealed secret rows under the
  // key root: refused when it is not the platform's (never writes the row).
  await require('../components/business/src/keys/keyRootGuard.ts').keyRootBeforeTool({ kv: require('storages').platformDB, config, tool: 'bin/mail.js' });
  // The hosts a secret template may link to: also from keys the platform store holds.
  const { getLogger } = require('@pryv/boiler');
  await require('../components/business/src/platformConfig/boot.ts').runPlatformConfigBoot({ config, logger: getLogger('mail-cli'), poll: false });
  return require('storages').platformDB;
}

// The credentials of storages.engines.rqlite.auth, when set: `/readyz` is open
// on the rqlited the master spawns, an external one may require them.
function rqliteAuthHeader (config) {
  const { readAuthConfig, basicAuthHeader } = require('../storages/engines/rqlite/src/auth.ts');
  const auth = readAuthConfig(config.get('storages:engines:rqlite:auth'));
  return auth != null ? basicAuthHeader(auth) : null;
}

async function waitForRqlite (url, authHeader = null, timeoutMs = 30000) {
  const readyzUrl = url.replace(/\/$/, '') + '/readyz';
  const deadline = Date.now() + timeoutMs;
  let notified = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(readyzUrl, { headers: authHeader != null ? { Authorization: authHeader } : {} });
      if (res.ok) return;
    } catch (_) { /* retry */ }
    if (!notified) {
      console.error(`Waiting for PlatformDB (rqlited) at ${url} …`);
      notified = true;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(`PlatformDB (rqlited) not reachable at ${url} after ${timeoutMs}ms.`);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function runTemplates (platformDB, args) {
  const sub = args.subcommand;
  switch (sub) {
    case 'list': return await runList(platformDB);
    case 'get': return await runGet(platformDB, args);
    case 'set': return await runSet(platformDB, args);
    case 'delete': return await runDelete(platformDB, args);
    case 'seed': return await runSeed(platformDB, args);
    case 'validate': return await runValidate(platformDB);
    default:
      throw new Error('templates: unknown subcommand "' + (sub || '') + '" (expected list|get|set|delete|seed|validate)');
  }
}

async function runList (platformDB) {
  const rows = await platformDB.getAllMailTemplates();
  if (rows.length === 0) {
    console.log('(no templates — PlatformDB has zero mail-template rows)');
    return;
  }
  rows.sort((a, b) => (a.type + a.lang + a.part).localeCompare(b.type + b.lang + b.part));
  const header = ['type', 'lang', 'part', 'len'];
  console.log(header.join('\t'));
  for (const row of rows) {
    console.log([row.type, row.lang, row.part, row.pug.length].join('\t'));
  }
}

async function runGet (platformDB, args) {
  requirePositional(args, ['type', 'lang', 'part'], 'templates get');
  const pug = await platformDB.getMailTemplate(args.type, args.lang, args.part);
  if (pug == null) {
    console.error(`templates get: no row for ${args.type}/${args.lang}/${args.part}`);
    await exitOnceWritten(3);
  }
  process.stdout.write(pug);
  if (!pug.endsWith('\n')) process.stdout.write('\n');
}

async function runSet (platformDB, args) {
  requirePositional(args, ['type', 'lang', 'part'], 'templates set');
  if (!args.file) throw new Error('templates set: --file <path> is required');
  const pug = await fs.readFile(args.file, 'utf8');
  const { secretLocals, hosts, warnings } = assertValidMailTemplate({ type: args.type, lang: args.lang, part: args.part, pug }, await templateRules());
  await platformDB.setMailTemplate(args.type, args.lang, args.part, pug);
  console.log(`set ${args.type}/${args.lang}/${args.part} (${pug.length} byte(s))`);
  if (secretLocals.length > 0) console.log(`secret template: it prints ${secretLocals.join(', ')}`);
  if (hosts.length > 0) console.log(`hosts it links to or names: ${hosts.join(', ')}`);
  for (const warning of warnings) console.log(`WARNING: ${warning}`);
  console.log('Running workers keep the previous version until they restart (on every core).');
}

async function templateRules () {
  return mailTemplateRules(await require('@pryv/boiler').getConfig());
}

// Report-only: the stored templates that are not allowed (not used for
// sending), what is sent in their place, the types sent from the shipped set
// because the store has none for them, the ones to review (a mail that
// carries a one-time secret, whose template is not the shipped one), and the
// addresses of other hosts in the text of a secret template.
async function runValidate (platformDB) {
  const config = await require('@pryv/boiler').getConfig();
  const rules = mailTemplateRules(config);
  const sensitive = sensitiveMailTypes(config);
  const { status, fallback } = await effectiveTemplates(await platformDB.getAllMailTemplates(), rules, { fillMissing: true });
  const invalid = status.filter((s) => !s.ok);
  for (const { row, problems } of invalid) console.log(`INVALID ${describe(row)}: ${problems.join('; ')}`);
  for (const { row, inUse, replacedBy } of status) {
    if (!inUse && replacedBy != null) console.log(`REPLACED ${describe(row)}: the shipped ${replacedBy} is sent in its place`);
  }
  for (const { type, lang, from } of fallback) {
    console.log(`SHIPPED-FALLBACK ${type}/${lang}: not in the platform store, the shipped ${from} is sent (store your own with templates set)`);
  }
  for (const { row, inUse, secretLocals } of status) {
    if (!inUse || !(sensitive.has(row.type) || secretLocals.length > 0)) continue;
    if (await readShipped(row.type, row.lang, row.part, rules) !== row.pug) console.log(`DIFFERS ${describe(row)}: not the shipped template of a mail that carries a secret, review it`);
  }
  for (const { row, warnings } of status) for (const warning of warnings) console.log(`HOST ${describe(row)}: ${warning}`);
  console.log(`${status.length} template row(s) checked, ${invalid.length} invalid.`);
  if (invalid.length > 0) {
    console.log('Invalid rows are not used for sending: fix them with `templates set` (or delete them).');
    await exitOnceWritten(2);
  }
}

async function runDelete (platformDB, args) {
  requirePositional(args, ['type', 'lang'], 'templates delete');
  await platformDB.deleteMailTemplate(args.type, args.lang, args.part || undefined);
  const scope = args.part ? `${args.type}/${args.lang}/${args.part}` : `${args.type}/${args.lang}/* (both parts)`;
  console.log(`deleted ${scope}`);
}

async function runSeed (platformDB, args) {
  const root = args.from
    ? path.resolve(args.from)
    : SHIPPED_TEMPLATES_DIR;
  try { await fs.access(root); } catch (_) {
    throw new Error(`templates seed: directory not readable at ${root}`);
  }
  const rules = await templateRules();
  let count = 0;
  for (const { type, lang, part, pug } of await readTemplatesDir(root)) {
    const { ok, problems } = validateMailTemplate({ type, lang, part, pug }, rules);
    if (!ok) {
      console.error(`not seeding ${describe({ type, lang, part })}: ${problems.join('; ')}`);
      continue;
    }
    await platformDB.setMailTemplate(type, lang, part, pug);
    count++;
  }
  console.log(`seeded ${count} row(s) from ${root}`);
  console.log('NOTE: this subcommand overwrites existing rows. The master start seeds only a PlatformDB holding no template row (services.email.method: in-process).');
}

async function runSendTest (platformDB, args) {
  requirePositional(args, ['type', 'lang', 'recipient'], 'send-test');
  const { getConfig } = require('@pryv/boiler');
  const config = await getConfig();
  const smtp = config.get('services:email:smtp');
  const from = config.get('services:email:from');
  if (!smtp || !smtp.host) throw new Error('send-test: services.email.smtp.host is required in config');

  const mail = require('../components/mail/src/index.ts');
  await mail.init({
    getAllMailTemplates: platformDB.getAllMailTemplates.bind(platformDB),
    smtp,
    from,
    defaultLang: config.get('services:email:defaultLang') || 'en',
    rules: () => mailTemplateRules(config)
  });
  const result = await mail.send({
    type: args.type,
    lang: args.lang,
    recipient: { name: args.recipient, email: args.recipient },
    substitutions: mail.sendTestSubstitutions(args.recipient)
  });
  await mail.close();
  console.log(`send-test ok → ${args.recipient}`);
  if (process.env.DEBUG && result.result) console.log(JSON.stringify(result.result, null, 2));
}

// ---------------------------------------------------------------------------
// Parse + help
// ---------------------------------------------------------------------------

function parseArgs (argv) {
  const args = { command: null, positional: [] };
  // Extract flags first (--file <path>, --from <dir>) and leave positional.
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--file') { args.file = argv[++i]; continue; }
    if (a === '--from') { args.from = argv[++i]; continue; }
    if (a === '--config') { i++; continue; } // file consumed by boiler at init
    positional.push(a);
  }
  args.command = positional[0];
  switch (args.command) {
    case 'templates':
      args.subcommand = positional[1];
      [args.type, args.lang, args.part] = positional.slice(2);
      break;
    case 'send-test':
      [args.type, args.lang, args.recipient] = positional.slice(1);
      break;
  }
  return args;
}

function requirePositional (args, names, cmd) {
  for (const name of names) {
    if (args[name] == null || args[name] === '') {
      throw new Error(`${cmd}: <${name}> is required`);
    }
  }
}

function printUsage (stream) {
  stream.write('Usage:\n');
  stream.write('  node bin/mail.js templates list\n');
  stream.write('  node bin/mail.js templates get <type> <lang> <part>\n');
  stream.write('  node bin/mail.js templates set <type> <lang> <part> --file <path>\n');
  stream.write('  node bin/mail.js templates delete <type> <lang> [part]\n');
  stream.write('  node bin/mail.js templates seed [--from <dir>]   (default: the bundled template set)\n');
  stream.write('  node bin/mail.js templates validate   (report-only: rows not allowed, replaced, types sent from the shipped set, to review; exit 2 when one is not allowed)\n');
  stream.write('  node bin/mail.js send-test <type> <lang> <recipient-email>\n');
  stream.write('\n');
  stream.write('<part> is "html" or "subject" (without the .pug suffix).\n');
  stream.write('The seed subcommand OVERWRITES existing rows. For empty-only seeding, rely on\n');
  stream.write('the master start: with services.email.method: in-process, it seeds from\n');
  stream.write('services.email.templatesRootDir (unset: the bundled set) only when PlatformDB\n');
  stream.write('holds no mail-template row at all.\n');
  stream.write('\n');
  stream.write('On a core that layers a host-config file, add --config <file>.\n');
}
