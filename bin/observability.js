#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// CLI for managing observability configuration directly in PlatformDB.
// Works whether the master process is running or not: a rolling restart
// of cores is required for changes to take effect (workers receive the
// resolved posture from master at fork time).
//
// Usage:
//   node bin/observability.js show
//   node bin/observability.js enable
//   node bin/observability.js disable
//   node bin/observability.js set-endpoint <url>
//   node bin/observability.js set-header <name> <value>
//   node bin/observability.js clear-headers
//   node bin/observability.js set-interval <seconds>   # 60-3600, default 300
//   node bin/observability.js set-app-name <name>
//
// Telemetry is shipped over OTLP/HTTP, so the destination is a URL and
// whatever auth header that backend expects: New Relic wants `api-key`,
// others want `Authorization`. Headers are stored AES-256-GCM encrypted
// at rest (HKDF key material derived from auth.keyRoot, else auth.adminAccessKey) because
// they carry the credential; `show` never echoes their values.
// `set-header` binds the headers to the stored endpoint: it keeps the stored
// ones only when they were entered for that same endpoint (or are unbound and
// no endpoint is stored), and drops the others (printed as a count).

const path = require('path');

// Handle --help before boiler init.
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
     !require('fs').existsSync(path.resolve(process.cwd(), configFileArg)))) {
  console.error(`--config: file not found: ${configFileArg ?? '(missing <file>)'}`);
  process.exit(1);
}

require('@pryv/boiler').init({
  appName: 'observability-cli',
  baseFilesDir: path.resolve(__dirname, '../'),
  baseConfigDir: path.resolve(__dirname, '../config/'),
  extraConfigs: [{
    // stdout carries the command's output: logs go to stderr.
    scope: 'cli-logs-stderr',
    data: { logs: { console: { stderr: true } } }
  }, {
    scope: 'default-paths',
    file: path.resolve(__dirname, '../config/plugins/paths-config.js')
  }, {
    pluginAsync: require('../config/plugins/systemStreams')
  }, {
    plugin: require('../config/plugins/core-identity')
  }, ...(configFileArg != null
    ? [{ scope: 'host-config', file: path.resolve(process.cwd(), configFileArg) }]
    : [])]
});

(async () => {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.command == null) {
      printUsage(process.stderr);
      process.exit(1);
    }

    const platform = await initPlatform();

    switch (args.command) {
      case 'show':
        await runShow(platform);
        break;
      case 'enable':
        await runEnable(platform, args);
        break;
      case 'disable':
        await runDisable(platform);
        break;
      case 'set-app-name':
        await runSetAppName(platform, args);
        break;
      case 'set-endpoint':
        await runSetEndpoint(platform, args);
        break;
      case 'set-header':
        await runSetHeader(platform, args);
        break;
      case 'clear-headers':
        await runClearHeaders(platform);
        break;
      case 'set-interval':
        await runSetInterval(platform, args);
        break;
      default:
        console.error('Unknown command: ' + args.command);
        printUsage(process.stderr);
        process.exit(1);
    }

    process.exit(0);
  } catch (err) {
    console.error('Error:', err.message);
    if (process.env.DEBUG) console.error(err.stack);
    process.exit(1);
  }
})();

async function initPlatform () {
  const { getConfig } = require('@pryv/boiler');
  const config = await getConfig();
  const rqliteUrl = config.get('storages:engines:rqlite:url') || 'http://localhost:4001';
  await waitForRqlite(rqliteUrl, rqliteAuthHeader(config));
  // The storages barrel opens the user-data (baseStorage) connection before it
  // reaches PlatformDB, so this CLI cannot run without user-data credentials
  // even though it only ever touches PlatformDB rows. When that connection is
  // the thing that failed, say so plainly: the raw driver message (e.g. a SASL
  // complaint about a non-string password) reads like a PlatformDB problem and
  // sends operators looking in the wrong place.
  try {
    await require('storages').init(config);
  } catch (err) {
    throw new Error(
      'could not initialise storage engines: ' + err.message +
      '\nThis CLI only reads and writes PlatformDB, but engine start-up opens the' +
      '\nuser-data storage connection first, so it needs those credentials too.' +
      '\nCheck the baseStorage engine settings for this core (host, port, user,' +
      '\npassword) in the config this process loaded, then retry.'
    );
  }
  // The credentials are sealed under the key root: refused when it is not the platform's (never writes the row).
  await require('../components/business/src/keys/keyRootGuard.ts').keyRootBeforeTool({ kv: require('storages').platformDB, config, tool: 'bin/observability.js' });
  const { getPlatform } = require('platform');
  return await getPlatform();
}

// Wait until rqlited's HTTP API answers. The CLI is typically run with
// `dokku enter web` right after a restart, when rqlited is still coming up
// (without this, the first PlatformDB call surfaces an opaque `fetch failed`).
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
    } catch (_) { /* not ready: fall through to retry */ }
    if (!notified) {
      console.error(`Waiting for PlatformDB (rqlited) at ${url} …`);
      notified = true;
    }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(
    `PlatformDB (rqlited) not reachable at ${url} after ${timeoutMs}ms.\n` +
    '  Hint: rqlited runs inside the web.1 container only; `dokku run` spawns\n' +
    '  a fresh container without it. Use `dokku enter <app> web` and retry\n' +
    '  once the master log shows "Startup sequence complete".'
  );
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function runShow (platform) {
  const resolution = await platform.getObservabilityResolution();
  const obs = resolution.values;
  const sent = Object.keys(obs.otlp.headers || {}).length;
  const stored = resolution.storedHeaders;
  console.log('enabled:          ' + obs.enabled);
  console.log('appName:          ' + obs.appName);
  console.log('hostname:         ' + obs.hostname);
  console.log('otlp endpoint:    ' + (obs.otlp.endpoint || '(unset)'));
  // Never a header name or value: a count and a fingerprint.
  console.log('otlp headers:     ' + (sent > 0 ? sent + ' sent by this core' : 'none sent by this core') + ' (' + resolution.origins.headers + ')');
  console.log('stored headers:   ' + (!stored.opens
    ? 'set, not opened on this core (another key root, or damaged)'
    : stored.set
      ? 'set, ' + stored.count + ' header(s), fingerprint ' + stored.fingerprint + ', ' +
        (stored.bound ? 'bound to its endpoint, ' + (stored.endpointMatches ? 'which is the one in effect here' : 'NOT the one in effect here: not sent') : 'not bound to an endpoint (set them again to bind them)')
      : 'none'));
  console.log('report interval:  ' + (obs.otlp.flushIntervalSeconds != null
    ? obs.otlp.flushIntervalSeconds + 's'
    : '300s (default)'));
  await flagStoredLocalHeaders(platform);
  console.log('');
  // What leaves the deployment, restated here so an operator can answer
  // "what does the backend see?" without reading source.
  console.log('Data sent to the backend:');
  console.log('  sent:     per-method call counts, durations and error counts');
  console.log('            (API method ids, status classes, error codes),');
  console.log('            this MACHINE hostname (never a user-facing host),');
  console.log('            worker id, service name and version, and');
  console.log('            stack traces for server-side faults');
  console.log('  NOT sent: request URLs, query parameters, request bodies,');
  console.log('            headers, usernames, event data, log messages and');
  console.log('            error messages — none of these have a representation');
  console.log('            in the emitted schema, so they cannot be sent');
  console.log('  Authoritative list: the allow-list in');
  console.log('  components/business/src/observability/schema.ts');
  console.log('');

  // Cross-reference against the boot-log [platform-config-snapshot] line.
  // Same snapshot, same hash — operators compare hashes across cores to
  // detect platform-wide config drift without inspecting the secret.
  const { snapshot, hash } = platform.getPlatformConfigSnapshot();
  console.log('platform-config-snapshot hash: ' + hash);
  console.log('platform-config-snapshot:      ' + JSON.stringify(snapshot));
  console.log('');
  console.log('Note: configuration changes require a rolling restart of all cores.');
}

/**
 * A `set-header` of an earlier release on a core whose configuration files set
 * observability.otlp.headers copied those local values into the cluster-wide
 * store. Flag the stored headers whose value equals this core's local one
 * (names only, values never printed).
 */
async function flagStoredLocalHeaders (platform) {
  const { getConfig } = require('@pryv/boiler');
  let local = (await getConfig()).get('observability:otlp:headers');
  if (typeof local === 'string') {
    try { local = JSON.parse(local); } catch { local = null; }
  }
  if (local == null || typeof local !== 'object') return;
  const stored = await platform.getStoredObservabilityHeaders();
  const same = Object.keys(stored).filter((name) => local[name] != null && String(local[name]) === String(stored[name]));
  if (same.length === 0) return;
  // A count, never a name (a credential typed as a name must not come back).
  console.log('! stored headers equal to this core\'s local value: ' + same.length);
  console.log('  (likely copied into the cluster-wide store by `set-header` of an earlier release; every core');
  console.log('  can read them. If they are not meant to be shared: `clear-headers`, then `set-header` again');
  console.log('  for what is, and rotate that credential at the backend if other cores should not have had it)');
}

async function runEnable (platform) {
  const current = await platform.getObservabilityConfig();
  if (!current.otlp.endpoint) {
    console.error('Warning: no endpoint is set. Run `set-endpoint <URL>` first.');
    console.error('         Telemetry will not activate until an endpoint is stored.');
  }
  await platform.setObservabilityValue('enabled', true);
  console.log('observability enabled');
  console.log('Rolling restart cores to pick up the change.');
  await warnIfLocalWins(platform, 'enabled', 'observability.enabled: false');
}

/**
 * The stored value is not the one this core uses when its configuration
 * files set the same setting and the resolution rule lets them win (the OTLP
 * endpoint, headers and interval; a local `enabled: false` always): say so,
 * the write itself succeeded. Other cores are not read from here.
 */
async function warnIfLocalWins (platform, origin, setting) {
  const { origins } = await platform.getObservabilityResolution();
  if (origins[origin] !== 'local') return;
  console.error('Warning: this core\'s configuration files set ' + setting + ', which wins over the');
  console.error('         value stored in PlatformDB: this core keeps its local value after a restart.');
  console.error('         Cores whose configuration does not set it use the stored value.');
}

async function runDisable (platform) {
  await platform.setObservabilityValue('enabled', false);
  console.log('observability disabled in PlatformDB');
  console.log('Rolling restart cores to pick up the change.');
}

async function runSetEndpoint (platform, args) {
  if (!args.endpoint) throw new Error('set-endpoint: url argument is required');
  // Same rule the emitter applies at startup, so the CLI cannot be the only
  // thing standing between cleartext telemetry and the public internet.
  const { endpointRefusal } = require('business/src/observability/endpointPolicy.ts');
  const refusal = endpointRefusal(args.endpoint);
  if (refusal != null) throw new Error('set-endpoint: ' + refusal);
  await platform.setObservabilityValue('otlp-endpoint', args.endpoint);
  // Headers bound to another endpoint are not sent to this one.
  const { normalEndpoint } = require('business/src/observability/otlpHeaders.ts');
  const { opened } = await openedStoredHeaders();
  const former = opened?.form === 'v2' ? opened.endpoint : null;
  if (former != null && former !== normalEndpoint(args.endpoint)) {
    console.error('Warning: the stored headers were entered for ' + shownOrigin(former) + ': they will not be sent to the new endpoint,');
    console.error('         and the next `set-header` drops them: set again each one the new endpoint needs.');
  } else if (opened != null && former == null && Object.keys(opened.headers).length > 0) {
    console.error('Warning: the stored headers are not bound to an endpoint (still sent to it); the next `set-header` drops them:');
    console.error('         set again each one this endpoint needs, to bind them to it.');
  }
  console.log('observability OTLP endpoint set to "' + args.endpoint + '"');
  console.log('The standard OTLP/HTTP paths /v1/metrics and /v1/logs are appended to it.');
  console.log('Rolling restart cores to pick up the change.');
  await warnIfLocalWins(platform, 'endpoint', 'observability.otlp.endpoint');
}

/** The endpoint stored in PlatformDB (what the headers are bound to), or null. */
async function storedEndpoint () {
  const raw = await require('storages').platformDB.getObservabilityValue('otlp-endpoint');
  if (raw == null) return null;
  try {
    const v = JSON.parse(raw);
    return typeof v === 'string' && v !== '' ? v : null;
  } catch (_e) {
    return raw !== '' ? raw : null;
  }
}

/** The platform-trail act of a `set-header --force` during a declared change of the key root. */
const ACT_HEADERS_FORCED = 'admin.cli.observability.headersForced';

function shellTrail () {
  return require('../components/api-server/src/methods/helpers/shellActTrail.ts');
}

async function runSetHeader (platform, args) {
  if (!args.headerName) throw new Error('set-header: name argument is required');
  if (!args.headerValue) throw new Error('set-header: value argument is required');
  // Bound to the stored endpoint: a core whose endpoint in effect is another one does not send them.
  const endpoint = await storedEndpoint();
  // From the stored headers (a local value of this core is never copied into the store), and only
  // those entered for this same endpoint: a credential entered for another backend is never bound
  // again to this one (nor unbound). The others are dropped, counted, never named.
  const { normalEndpoint } = require('business/src/observability/otlpHeaders.ts');
  const { set, opened } = await openedStoredHeaders();
  let headers = {};
  let dropped = 0;
  if (opened != null) {
    const enteredFor = opened.form === 'v2' ? opened.endpoint : null;
    if (enteredFor === normalEndpoint(endpoint)) headers = { ...opened.headers };
    else dropped = Object.keys(opened.headers).length;
  }
  headers[args.headerName] = args.headerValue;
  // The headers row is sealed under the key root: during a change, the cores still under the other root cannot open it.
  // Refused unless --force; a forced write is recorded in the platform trail.
  const guard = require('../components/business/src/keys/keyRootGuard.ts');
  const duringChange = await guard.keyRootChangeDeclared(require('storages').platformDB);
  let plan = null;
  if (duringChange) {
    if (!args.force) throw new Error('set-header refused (' + guard.KEY_ROOT_CHANGE_WRITE_REFUSED_ID + '): ' + guard.keyRootChangeWriteMessage('the OTLP headers', 'repeat with --force'));
    plan = shellTrail().shellTrailPlan(require('@pryv/boiler').getConfigSync(), ACT_HEADERS_FORCED);
    if (plan != null && plan.problem != null) throw new Error('set-header refused: the record of this forced write cannot be written to the platform trail (' + plan.problem + '): nothing done');
  }
  await platform.setObservabilityHeaders(headers, endpoint);
  console.log('observability OTLP header stored (AES-256-GCM encrypted at rest, ' + Object.keys(headers).length + ' header(s) in all)');
  if (duringChange) {
    console.error('Warning: the OTLP headers ' + guard.KEY_ROOT_CHANGE_FORCED_WARNING);
    if (plan != null) {
      await shellTrail().writeShellRecord(plan, 'observability-cli', {
        target: {}, diff: { headers: { count: Object.keys(headers).length } }, force: true, keyRootChangeDeclared: true
      });
    }
  }
  if (dropped > 0) {
    console.error('Warning: ' + dropped + ' stored header(s) entered for ' + (endpoint == null ? 'an endpoint' : 'another endpoint') +
      ' were dropped, not ' + (endpoint == null ? 'kept unbound' : 'bound to this one') + ': set again each one this endpoint needs.');
  } else if (set && opened == null) {
    console.error('Warning: the stored headers do not open on this core (another key root, or damaged): they were replaced.');
  }
  if (endpoint == null) {
    console.error('Warning: no endpoint is stored: the headers are not bound to one, they go to whatever endpoint each core uses.');
    console.error('         Set the endpoint (`set-endpoint <url>`), then set the headers again to bind them.');
  } else {
    console.log('Bound to the stored endpoint ' + shownOrigin(endpoint) + ': not sent by a core whose endpoint in effect is another one.');
  }
  console.log('Rolling restart cores to pick up the change.');
  await warnIfLocalWins(platform, 'headers', 'observability.otlp.headers');
}

/**
 * The stored headers row: whether one is set, and opened with this core's key
 * root (null: none, or it does not open here, a key root that cannot be read
 * included). Never prints a name or a value.
 */
async function openedStoredHeaders () {
  const { getConfig } = require('@pryv/boiler');
  const { headersKeys, openHeadersWithAny } = require('business/src/observability/otlpHeaders.ts');
  const stored = await require('storages').platformDB.getObservabilityValue('otlp-headers');
  const set = typeof stored === 'string' && stored !== '';
  if (!set) return { set, opened: null };
  // Under this core's root, or its previous one while a change of root is in progress.
  return { set, opened: openHeadersWithAny(headersKeys(await getConfig()), stored)?.opened ?? null };
}

/** The origin of a URL (no user-info, path, query), as printed. */
function shownOrigin (url) {
  try {
    return new URL(url).origin;
  } catch (_e) {
    return '(not a URL)';
  }
}

async function runSetInterval (platform, args) {
  const seconds = Number(args.seconds);
  if (!Number.isFinite(seconds) || seconds < 60 || seconds > 3600) {
    throw new Error('set-interval: expected a number of seconds between 60 and 3600 (got "' +
      (args.seconds || '') + '")');
  }
  await platform.setObservabilityValue('otlp-flush-interval', String(Math.round(seconds)));
  console.log('observability reporting interval set to ' + Math.round(seconds) + 's');
  console.log('');
  console.log('This is a privacy control: it sets how finely activity is observable.');
  console.log('Error reports are grouped per interval and stamped at its boundary, so a');
  console.log('longer interval reduces the residual chance that a single report on a');
  console.log('low-traffic instance correlates to a single user. Shorter means faster');
  console.log('alerting. Default 300s.');
  console.log('Rolling restart cores to pick up the change.');
  await warnIfLocalWins(platform, 'flushIntervalSeconds', 'observability.otlp.flushIntervalSeconds');
}

async function runClearHeaders (platform) {
  await platform.setObservabilityHeaders({}, null);
  console.log('observability OTLP headers cleared');
  console.log('Rolling restart cores to pick up the change.');
  await warnIfLocalWins(platform, 'headers', 'observability.otlp.headers');
}

async function runSetAppName (platform, args) {
  if (!args.appName) throw new Error('set-app-name: name argument is required');
  await platform.setObservabilityValue('app-name', args.appName);
  console.log('observability app name set to "' + args.appName + '"');
  console.log('Rolling restart cores to pick up the change.');
}

// ---------------------------------------------------------------------------
// Parse + help
// ---------------------------------------------------------------------------

function parseArgs (argv) {
  const args = { command: null };
  // `--config <file>` is read by boiler at init: its file is not a positional.
  const positional = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--config');
  args.command = positional[0];

  switch (args.command) {
    case 'set-app-name':
      args.appName = positional[1];
      break;
    case 'set-endpoint':
      args.endpoint = positional[1];
      break;
    case 'set-header':
      args.headerName = positional[1];
      args.headerValue = positional[2];
      args.force = argv.includes('--force');
      break;
    case 'set-interval':
      args.seconds = positional[1];
      break;
  }
  return args;
}

function printUsage (stream) {
  stream.write('Usage:\n');
  stream.write('  observability show\n');
  stream.write('  observability enable\n');
  stream.write('  observability disable\n');
  stream.write('  observability set-endpoint <url>\n');
  stream.write('  observability set-header <name> <value> [--force]\n');
  stream.write('  observability clear-headers\n');
  stream.write('  observability set-interval <seconds>   # 60-3600, default 300\n');
  stream.write('  observability set-app-name <name>\n');
  stream.write('\n');
  stream.write('Telemetry ships over OTLP/HTTP: set the backend base URL with\n');
  stream.write('set-endpoint, and whatever auth header it expects with set-header\n');
  stream.write('(e.g. "api-key" for New Relic, "Authorization" elsewhere).\n');
  stream.write('Headers are stored AES-256-GCM encrypted in PlatformDB and are\n');
  stream.write('never echoed back. Changes require a rolling restart of all cores.\n');
  stream.write('set-header binds the headers to the stored endpoint; it keeps the stored\n');
  stream.write('headers entered for that same endpoint and drops the others (set them again).\n');
  stream.write('While a change of the key root is declared, set-header is refused (the cores\n');
  stream.write('still under the other root could not open the headers); --force writes them\n');
  stream.write('anyway, recorded in the platform trail.\n');
  stream.write('\n');
  stream.write('A core whose configuration files set observability.otlp.endpoint, .headers\n');
  stream.write('or .flushIntervalSeconds keeps that local value over the stored one, and a\n');
  stream.write('local observability.enabled: false always wins; the commands warn when this\n');
  stream.write('core is in that case.\n');
  stream.write('\n');
  stream.write('Before this release, set-header on such a core copied its local headers into\n');
  stream.write('the store, readable by every core: `show` flags a stored header whose value\n');
  stream.write('equals this core\'s local one. Remove them with clear-headers, set-header again\n');
  stream.write('what is meant to be shared, and rotate a credential other cores should not hold.\n');
  stream.write('\n');
  stream.write('On a core that layers a host-config file, add --config <file>.\n');
}
