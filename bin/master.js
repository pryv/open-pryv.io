#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// Master process: manages API, HFS, and Previews workers via Node.js cluster module.
// Replaces runit-based multi-process orchestration.
//
// Usage:
//   node bin/master.js [--config <path>]
//   node bin/master.js --bootstrap <bundle-file> --bootstrap-passphrase-file <path>
//                      [--bootstrap-tls-dir <path>] [--bootstrap-config-dir <path>]
//                      [--bootstrap-ack-trust-system-ca] [--bootstrap-as-voter]
//                      [--bootstrap-clock-skew-seconds <n>] [--bootstrap-force]
//
// --bootstrap-config-dir: the server's configuration directory (`config/`,
//   `/app/config` in the image), the default. The server reads
//   bootstrap-config.yml and override-config.yml there only, so another
//   directory is refused before the bundle is read (join token unused).
//
// --bootstrap-clock-skew-seconds: before the ack, compare this host's clock
//   with the issuing core's and refuse the join (exit 1, join token not used)
//   when they differ by more than <n> seconds. Default 30; 0 disables.
//
// --bootstrap-ack-trust-system-ca: verify the ack POST against the system CA
//   store instead of pinning the cluster CA. Needed when the existing core's
//   API origin is fronted by a public/ACME cert (the normal internet-facing
//   case). The one-shot join token remains the authenticator.
//
// Join role: a joining core defaults to a NON-VOTER (safe by default). It
//   replicates the platform DB and forwards writes to the leader, but never
//   counts toward Raft quorum, so it cannot stall the cluster if it becomes
//   unreachable. Pass --bootstrap-as-voter to join as a voter instead; only do
//   this when building a >=3-voter HA cluster (two voters give a fragile 2-of-2
//   quorum where either core dying is an outage). --bootstrap-as-non-voter is
//   accepted and names the default; --bootstrap-as-voter wins when both are given.
//
// In --bootstrap mode the master decrypts the bundle, stages
// `bootstrap-config.yml` + TLS files, posts an ack to the issuing core, moves
// the staged files into place once the ack is accepted (removes them on any
// failure), then falls through into normal startup, which reads the
// freshly-written `bootstrap-config.yml` through @pryv/boiler's bootstrap-file
// slot (just below `override-config.yml`, which keeps winning).
//
// Config keys:
//   cluster.apiWorkers      : number of API workers (default: 2; unset: the CPU count, at most 4)
//   cluster.hfsWorkers      : number of HFS workers (default: 1, 0 = disabled)
//   cluster.previewsWorker  : enable previews worker (default: true)
//   migrations.autoRunOnStart : run pending DB migrations before forking workers (default: true)

const cluster = require('node:cluster');
const path = require('node:path');

const BASE_CONFIG_DIR = path.resolve(__dirname, '../config/');
const DEFAULT_TLS_DIR = '/etc/pryv/tls';

if (cluster.isPrimary) {
  const os = require('node:os');

  // Boiler silently skips a `--config` file it cannot find, and loads none
  // from a repeated flag or one without a file (also as `--config=<file>` or
  // the environment's `config`): the core would start on the fallback
  // configuration, with other storages. Refused before anything starts.
  require('../components/utils/src/configFileFlag.ts').checkConfigFileOrExit(process.argv.slice(2));

  (async () => {
    // BOOTSTRAP MODE: runs before @pryv/boiler.init so the
    // bootstrap-config.yml it writes is picked up (below the operator's
    // override-config.yml) by the init below. Workers (cluster.fork()) skip this block entirely.
    let bootstrapArgs;
    try {
      bootstrapArgs = parseBootstrapArgs(process.argv.slice(2));
      if (bootstrapArgs.enabled) await runBootstrap(bootstrapArgs);
    } catch (err) {
      console.error('[bootstrap] FAILED: ' + err.message);
      if (process.env.DEBUG) console.error(err.stack);
      process.exit(1);
    }

    // Minimal boiler init: just enough to read config (now including any
    // bootstrap-config.yml the bootstrap step wrote above).
    require('@pryv/boiler').init({
      appName: 'master',
      baseFilesDir: path.resolve(__dirname, '../'),
      baseConfigDir: BASE_CONFIG_DIR,
      extraConfigs: [{
        pluginAsync: require('../config/plugins/systemStreams')
      }, {
        plugin: require('../config/plugins/core-identity')
      }, {
        // `service.*` comes from `serviceInfoUrl` on any deployment that does
        // not spell it out in YAML. Master validates those fields below, so it
        // has to fetch them the same way the api-server does, otherwise it
        // reports the whole block missing and refuses to start.
        scope: 'serviceInfo',
        key: 'service',
        urlFromKey: 'serviceInfoUrl'
      }, {
        // Resolves the `REPLACE ME` path sentinels that `default-config.yml`
        // ships for the sqlite / filesystem / custom-extension directories.
        // The api-server registers this too; without it master judges those
        // sentinels unreplaced and refuses to start on a stock checkout.
        scope: 'default-paths',
        file: path.resolve(__dirname, '../config/plugins/paths-config.js')
      }, {
        // Fail master startup if required service fields are missing so
        // operators see the problem immediately rather than through
        // api-server worker crash loops.
        //
        // pluginAsync (not plugin), and registered AFTER the serviceInfo fetch
        // above, for two reasons. Sync `plugin` loads run inside boiler's
        // initSync BEFORE it loads `default-config.yml` and applies its own
        // defaults, so a sync validator judges a half-built config and reports
        // keys as missing that the defaults would have supplied. Async ones
        // drain afterwards, in registration order, so this sees the complete
        // config: defaults, serviceInfo and all. The api-server carries the
        // same note at its own registration site.
        pluginAsync: require('../config/plugins/config-validation')
      }],
      // The platform configuration's boot cache (the values this core applied
      // at its last load of the platform store), read before the logger is set
      // up and before the storages start: the keys read that early follow
      // their row, and a store that does not answer leaves the last values.
      lateSync: [(c) => { require('../components/business/src/platformConfig/bootCache.ts').loadBootCache(c); }]
    });

    const { getConfig, getLogger } = require('@pryv/boiler');
    const rqliteProcess = require('../storages/engines/rqlite/src/rqliteProcess.ts');

    const config = await getConfig();
    const logger = getLogger('master');
    // Through the logger only: its console (or, with no log target at all,
    // its stderr fallback for warnings and errors) reaches the journal.
    const log = (msg) => logger.info(msg);
    const warn = (msg) => logger.warn(msg);
    const error = (msg) => logger.error(msg);

    // engines.node is advisory only (npm does not enforce it), so a native host
    // held on an older Node would run on silently. Below 24.24.0 the runtime
    // lacks the Node.js security fixes of 2026-12-07 (HTTP/2 file handle reads,
    // TLS renegotiation and server identity checks) and 24.19 to 24.21 abort on
    // SQLite statement GC.
    const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
    if (nodeMajor < 24 || (nodeMajor === 24 && nodeMinor < 24)) {
      warn(`Node.js ${process.version} is below 24.24.0, the minimum this release supports ` +
        '(security fixes of 2026-12-07): upgrade Node and run `npm rebuild`, see INSTALL.md "Node major bumps".');
    }

    // Start rqlited when rqlite is the platform engine: master.js owns the lifecycle.
    // When `storages.engines.rqlite.external` is true, skip spawning and connect to an
    // already-running instance (useful for multi-core deployments sharing one rqlited).
    // With `storages.platform.engine: postgresql` (single-core diskless shape)
    // no rqlited runs at all: platform data lives in PostgreSQL.
    const platformEngine = config.get('storages:platform:engine') || 'rqlite';
    const rqliteConfig = config.get('storages:engines:rqlite') || {};
    const rqliteAuthModule = require('../storages/engines/rqlite/src/auth.ts');
    // The credentials file the spawned rqlited reads is written by
    // rqliteProcess.start() only; when this core spawns none (external rqlited,
    // PostgreSQL platform engine), a file left by an earlier configuration
    // would keep the password on disk for nothing: removed.
    const removeLeftoverRqliteAuthFile = () => {
      const dataDir = rqliteConfig.dataDir || 'var-pryv/rqlite-data';
      const absDataDir = path.isAbsolute(dataDir) ? dataDir : path.resolve(process.cwd(), dataDir);
      const authFile = rqliteAuthModule.authFilePath(absDataDir);
      if (rqliteAuthModule.removeAuthFile(authFile)) log(`Removed the rqlite credentials file ${authFile}: this core spawns no rqlited`);
    };
    // A start while the platform store does not answer (the other cores out of
    // reach, an external rqlited down): on the boot cache, when it carries the
    // mark of a checked start of this release with the same key settings
    // (platformConfig/bootCache.ts storeDownStartRefusal). The key root is then
    // checked as soon as the store answers (platformConfig/storeDownStart.ts).
    const storeDown = require('../components/business/src/platformConfig/storeDownStart.ts');
    let storeDownStart = false;
    if (platformEngine === 'rqlite') {
      const { storeDownStartRefusal, bootCacheState } = require('../components/business/src/platformConfig/bootCache.ts');
      const storeDownRefusal = storeDownStartRefusal(config);
      if (storeDownRefusal != null && bootCacheState().present) log(`[platform-config-cache] a start while the platform store does not answer is not possible: ${storeDownRefusal}`);
      const withRefusal = (err) => {
        if (storeDownRefusal != null && err instanceof Error) err.message += ` (this core cannot start without the platform store: ${storeDownRefusal})`;
        return err;
      };
      // Credentials on the HTTP API (storages.engines.rqlite.auth): sent on
      // every call when a password is set; required by the spawned rqlited
      // unless auth.enforce is false. An external rqlited gets them sent only.
      const { readAuthConfig, basicAuthHeader, cleartextCredentialsWarning } = rqliteAuthModule;
      const rqliteAuth = readAuthConfig(rqliteConfig.auth);
      const cleartext = cleartextCredentialsWarning(rqliteConfig.url || 'http://localhost:4001', rqliteAuth);
      if (cleartext != null) warn(cleartext);
      let ready;
      if (rqliteConfig.external) {
        removeLeftoverRqliteAuthFile();
        log(`Connecting to external rqlited at ${rqliteConfig.url || 'http://localhost:4001'}` +
          (rqliteAuth != null ? ' (sending HTTP API credentials)' : ''));
        ready = await rqliteProcess.waitForExternal(rqliteConfig.url || 'http://localhost:4001', rqliteConfig.readyTimeoutMs, log, warn,
          rqliteAuth != null ? basicAuthHeader(rqliteAuth) : null, { mayStartWithoutLeader: storeDownRefusal == null }).catch((err) => { throw withRefusal(err); });
      } else {
        // The options from this core's configuration (shared with bin/keys.js,
        // which starts the rqlited of a core that is not running).
        // A node certificate renewal cut between its renames is finished first: rqlited cannot start on a mismatched pair.
        require('../components/business/src/bootstrap/nodeCertRenewer.ts').repairBeforeStart({ config, warn });
        ready = await rqliteProcess.start({ ...rqliteProcess.startOptionsFromConfig(config, log, warn), mayStartWithoutLeader: storeDownRefusal == null })
          .catch((err) => { throw withRefusal(err); });
      }
      storeDownStart = ready.leader === false;
      if (storeDownStart) {
        storeDown.beginStoreDownStart({ warn });
        // Nothing of the master is written to the store before the key-root verdict (completeStoreDownStart registers it).
        require('../components/platform/src/index.ts').platform.holdDeferredRegistration();
      }
    } else {
      log(`Platform engine '${platformEngine}' — not starting rqlited`);
      removeLeftoverRqliteAuthFile();
    }

    // Initialise the storages barrel once, unconditionally. Every
    // downstream step (migrations, DNS server, Let's Encrypt,
    // observability) gets platform/DB handles via `require('storages')`
    // and must not be ordering-dependent on any optional block.
    await require('../storages/index.ts').init(config, storeDownStart ? { platformStoreMayNotAnswer: true, platformInitWaitMs: 3000 } : {});

    // Platform-wide configuration held in the platform store: from here on the
    // master reads the store's values too (what it read above is the floor:
    // how to reach the store, this core's identity). Reloaded on a change made
    // through this core (relayed below) and at each check; a store that does
    // not answer leaves the local values. Records the revision this master
    // starts and forks its workers on (what a restart must reach after a
    // change of a key read at boot).
    const masterPlatformConfig = await require('../components/business/src/platformConfig/master.ts').startMasterPlatformConfig({
      config, db: require('../storages/index.ts').platformDB, logger: getLogger('platform-config')
    });
    {
      // A value the boot checks require, that no file nor the boot cache gave,
      // may come from the platform store: required now that it is loaded.
      const unmet = require('../components/business/src/platformConfig/deferred.ts').settleDeferred(config,
        require('../components/business/src/platformConfig/index.ts').loadedState() != null);
      if (unmet.length > 0) throw Object.assign(new Error('Configuration is invalid: ' + unmet.join('; ')), { bootFatal: true });
    }

    // oauth.consentUrl (the files, or the platform store): not a boot-time
    // required key (OAuth has no enable flag), but the authorization flow
    // answers 500 without it. Never blocks.
    {
      const { consentUrlWarning } = require('../components/oauth2/src/consentUrlCheck.ts');
      const message = consentUrlWarning(config);
      if (message != null) warn(`[oauth] ${message}`);
    }
    {
      // oauth.issuer host vs dns.domain and the TLS this core terminates
      // (letsEncrypt.enabled may come from the platform store; bin/check-config.js
      // runs the same check). Never blocks.
      const { issuerHostWarnings } = require('../components/oauth2/src/issuerHostCheck.ts');
      for (const issuerMessage of issuerHostWarnings(config)) warn(`[oauth] ${issuerMessage}`);
    }

    // Account quotas this core's data store cannot count: said once, here. A
    // worker refuses them too, but would only be restarted, again and again.
    const quotaProblem = require('../components/business/src/limits/accountLimits.ts').quotaStoreProblem(
      (key) => config.get(key),
      require('../storages/index.ts').dataStoreModule,
      // as the workers load it (components/mall/src/index.ts)
      require('node:module').createRequire(require.resolve('../components/mall/src/index.ts'))
    );
    if (quotaProblem != null) throw Object.assign(new Error(quotaProblem), { bootFatal: true });

    // Platform DB integrity, this core's copy, read-only: a corrupted
    // primary-key index raises no error by itself (upserts duplicate keys,
    // lookups miss rows), so say it loudly at boot. Never blocks the boot.
    // Repeated periodically below (platformIntegrityMonitor).
    let bootIntegrityOk = null;
    try {
      const { describePlatformIntegrity } = require('../storages/interfaces/platformStorage/PlatformDB.ts');
      const report = await require('../storages/index.ts').platformDB.checkStoreIntegrity();
      bootIntegrityOk = report.ok;
      if (!report.ok) {
        error(`[platform-integrity] ${describePlatformIntegrity(report).join('\n  ')}`);
      }
    } catch (e) {
      warn(`[platform-integrity] check failed: ${e.message}`);
    }

    // Run pending schema migrations before starting services.
    // Each migration-capable engine (see storages/interfaces/migrations/) gets
    // its pending up() calls applied in filename order; version bumps persist
    // in that engine's schema_migrations tracking row/table.
    //
    // When `migrations.autoRunOnStart` is false the runner is still consulted
    // via `status()` so a loud WARNING surfaces any pending migrations: the
    // silent-skip footgun took down a demo deploy on 2026-05-13.
    //
    // Started without the platform store: none of it runs (the key-root check
    // comes first, and some migrations seal or hash rows under keys derived
    // from the root); the last checked start, of this same release, ran them.
    const autoRunMigrations = config.get('migrations:autoRunOnStart') ?? true;
    if (storeDownStart) {
      warn('[migrations] neither run nor announced: this core started without the platform store' +
        (autoRunMigrations ? ' (the last checked start of this release ran them)' : ' (migrations.autoRunOnStart is false: `node bin/migrate.js status` says what is pending)'));
    } else {
      const { createMigrationRunner, applyOrAnnounce } = require('../storages/interfaces/migrations/index.ts');
      const migrationRunner = await createMigrationRunner({ logger: getLogger('migrations') });
      await applyOrAnnounce({
        runner: migrationRunner,
        logger: { info: log, warn },
        autoRun: autoRunMigrations
      });
    }

    // PostgreSQL audit storage: the index of audit records by access
    // (audit_event_streams) is filled before workers serve. The migration
    // above does it too when the base storage is PostgreSQL; this also covers
    // a state reset by the schema step (a trigger found missing) and a SQLite
    // base storage with a PostgreSQL audit storage. One query once complete;
    // until it is, reads of one access's audit trail keep the slower plan.
    {
      const auditStorage = require('../storages/index.ts').auditStorage;
      if (auditStorage != null && typeof auditStorage.ensureStreamIndex === 'function' && !storeDownStart) {
        if (autoRunMigrations) {
          // A failure leaves the state incomplete, which the readers handle
          // (the slower plan): it is reported, and the next start resumes.
          try {
            await auditStorage.ensureStreamIndex({ logger: { info: log, warn, error } });
          } catch (e) {
            error(`[audit-stream-index] fill failed: ${e.message}; reads of one access's audit trail use the slower plan until a later start completes it`);
          }
        } else if (!auditStorage.streamIndex?.complete) {
          warn('[audit-stream-index] incomplete and migrations.autoRunOnStart is false: reads of one access\'s ' +
            'audit trail use the slower plan until `node bin/migrate.js up` has run');
        }
      }
    }

    // Access tokens and session ids are stored as a keyed hash plus an
    // encrypted copy. Before workers serve: refuse to start on rows protected
    // under another key (every token would be rejected; `bin/access-tokens.js
    // rekey` re-keys them), then convert the rows still in clear (a database
    // a previous image wrote to after a rollback). A no-op probe otherwise.
    // With autoRunOnStart=false, refuse to start while rows wait for the
    // conversion (every token would be rejected).
    // Started without the platform store: no key-root check (it waits for the
    // store) and no conversion; the read-only probe still refuses rows in clear.
    {
      const tokenProtection = require('../storages/interfaces/_shared/tokenProtection.ts');
      try {
        await tokenProtection.tokensAtRestAtBoot({
          tokensAtRest: require('../storages/index.ts').getTokensAtRest(),
          autoRun: storeDownStart ? false : autoRunMigrations,
          keyRootGuard: storeDownStart ? null : undefined,
          log,
          warn
        });
      } catch (err) {
        if (storeDownStart && err?.message === tokenProtection.CONVERSION_PENDING_MESSAGE) {
          throw Object.assign(new Error('access tokens at rest: access tokens or session ids are stored in clear and wait for ' +
            'their conversion, which needs the platform store: start this core once the store answers.'), { bootFatal: true });
        }
        throw err;
      }
    }

    // OAuth refresh tokens used to be stored with the raw token in the
    // platform-store key (replicated to every core). Move THIS core's rows to
    // hashed keys before workers serve /oauth2/token. Idempotent; a failure
    // is logged and retried at next boot (the legacy rows are then unusable
    // for refresh, so their clients re-authorize). These three conversions
    // write the store: not run by a start without it (the last checked start
    // of this release ran them).
    if (storeDownStart) {
      log('[oauth] the row conversions of the start are not run: this core started without the platform store');
    } else {
      try {
        const { rekeyLegacyRefreshTokens } = require('../components/oauth2/src/storage.ts');
        const moved = await rekeyLegacyRefreshTokens(
          require('../storages/index.ts').platformDB, String(config.get('core:id') ?? 'single'));
        if (moved > 0) log(`[oauth-refresh-rekey] moved ${moved} refresh-token row(s) to hashed keys`);
      } catch (e) {
        warn(`[oauth-refresh-rekey] failed: ${e.message}`);
      }

      // Refresh rows and consumed markers written before the username was
      // dropped from them still carry it: remove it from THIS core's rows, after
      // the re-key above and before workers serve /oauth2/token (a rewrite racing
      // a rotation would resurrect the consumed row). Idempotent; a failure is
      // logged and retried at next boot (rotation also rewrites rows without it).
      try {
        const { scrubUsernameFromRows } = require('../components/oauth2/src/storage.ts');
        const scrubbed = await scrubUsernameFromRows(
          require('../storages/index.ts').platformDB, String(config.get('core:id') ?? 'single'));
        if (scrubbed > 0) log(`[oauth-username-scrub] removed the username from ${scrubbed} refresh row(s)`);
      } catch (e) {
        warn(`[oauth-username-scrub] failed: ${e.message}`);
      }

      // OAuth client rows written before they carried `accountUserId` store the
      // app account's username: convert the rows of the accounts THIS core hosts
      // (the only core that resolves them, and the only one that can serve their
      // client_credentials grant). Before workers start; idempotent; a failure is
      // logged and retried at next boot (the grant still reads the old shape).
      try {
        const { migrateClientAccountIds } = require('../components/oauth2/src/storage.ts');
        const storagesBarrel = require('../storages/index.ts');
        const converted = await migrateClientAccountIds(storagesBarrel.platformDB,
          async (username) => (await storagesBarrel.usersLocalIndex.getUserId(username)) ?? null);
        if (converted > 0) log(`[oauth-client-account-migrate] converted ${converted} client row(s) to the account user id`);
      } catch (e) {
        warn(`[oauth-client-account-migrate] failed: ${e.message}`);
      }
    }

    // --- Hosted sites boot check ---
    // A site this core cannot serve stops the boot before the platform
    // registration advertises it (the embedded DNS answers a site name with the
    // cores that advertise it). The folders are checked first, without the
    // database; then no core id and no existing user may be a site name. The
    // api workers repeat the checks before they listen. A site only a row of
    // the platform store gives never stops the boot: one that fails the checks
    // is logged, the api workers leave it out, and its name is withheld (not
    // advertised on the core-info row, not taken for a site: the account that
    // holds it keeps its host).
    {
      const { hostedSitesBySource } = require('../components/business/src/platformConfig/siteSources.ts');
      const { sites } = hostedSitesBySource(config);
      let withheld = [];
      if (sites.size > 0) {
        const { checkStaticSiteFolders, hostedSitesToServe } = require('../components/api-server/src/hostedSitesIngress.ts');
        const { redactUrl } = require('../components/utils/src/redactUrl.ts');
        let problems = checkStaticSiteFolders(sites);
        let served = null;
        if (problems.length === 0 && storeDownStart) {
          // The name checks read the platform store: the workers forked now
          // serve no hosted site until they are restarted once it answers.
          warn('[hosted-sites] the site name checks need the platform store, which did not answer: no hosted site is served until it answers');
          served = { problems: [], dropped: new Map(), sites: new Map(), guardedSites: new Set() };
        } else if (problems.length === 0) {
          const { getUsersRepository } = require('../components/business/src/users/index.ts');
          const { getPlatform } = require('../components/platform/src/index.ts');
          served = await hostedSitesToServe(config, await getUsersRepository(), await getPlatform());
          problems = served.problems;
          for (const siteProblems of served.dropped.values()) {
            for (const p of siteProblems) error(`[hosted-sites] ${p} (a site of the platform store: not served on this core, its name not advertised)`);
          }
        }
        if (problems.length > 0) {
          for (const p of problems) error('[hosted-sites] ' + p);
          throw new Error('hosted sites configuration is invalid (see above)');
        }
        withheld = [...served.dropped.keys()];
        for (const site of served.sites.values()) {
          log(`[hosted-sites] ${site.name}: ${site.kind === 'static' ? 'static ' + site.root : 'proxy ' + redactUrl(site.upstream)}${served.guardedSites.has(site.name) ? ' (platform store)' : ''}`);
        }
      }
      // The master has judged the sites a row gives (none withheld when none
      // dropped): it advertises what this core serves. A write of the
      // core-info row made before this judgement (the platform's init) kept
      // the row's names as stored: written again here.
      const { withholdSiteNames } = require('../components/business/src/hostedSites.ts');
      withholdSiteNames(withheld);
      const { platform: platformSingleton, getPlatform } = require('../components/platform/src/index.ts');
      if (platformSingleton.initialized === true && !storeDownStart) {
        const platform = await getPlatform();
        await platform.registerSelf();
        await platform.refreshPlatformNames();
      }
    }

    // --- Adapter routes boot check ---
    // With a route configured no account may be named `adapter` (in dnsLess its
    // API lives under /adapter/...). Checked here so a refusal is one clear
    // line, not a worker crash loop; the api workers repeat it before they listen.
    // A route the row of the platform store names without an upstream in this
    // core's files is not served here (warned); every route served has its
    // upstream in the files, so its problems stop the boot as before.
    {
      const { parseAdapterRoutes, checkAdapterRoutesAtBoot, adapterRoutesInputFromConfig } = require('../components/business/src/adapterRoutes.ts');
      const routes = parseAdapterRoutes(config);
      for (const name of adapterRoutesInputFromConfig(config).notServedHere) {
        warn(`[adapter-routes] ${name}: named by the platform store, no upstream in this core's files: not served on this core`);
      }
      if (routes.size > 0 && storeDownStart) {
        warn('[adapter-routes] the check of the routes needs the platform store, which did not answer: no adapter route is served until it answers');
      } else if (routes.size > 0) {
        const { getUsersRepository } = require('../components/business/src/users/index.ts');
        const problems = await checkAdapterRoutesAtBoot(routes, await getUsersRepository());
        if (problems.length > 0) {
          for (const p of problems) error('[adapter-routes] ' + p);
          throw new Error('adapter routes configuration is invalid (see above)');
        }
        for (const route of routes.values()) {
          log(`[adapter-routes] ${route.name}: ${route.upstream} paths ${route.paths.join(' ')}`);
        }
      }
    }

    // --- Mail template seed ---
    // First-boot bootstrap: when `services.email.method === 'in-process'`,
    // populate PlatformDB from a Pug directory if it holds no templates yet.
    // Idempotent: subsequent boots are a no-op (the admin CLI / admin API
    // own the edit path).
    if (config.get('services:email:method') === 'in-process' && !storeDownStart) {
      try {
        const platformDB = require('../storages/index.ts').platformDB;
        const { seedIfEmpty } = require('../components/mail/src/TemplateSeeder.ts');
        const { mailTemplateRules, enabledMailTemplates } = require('../components/business/src/emails/sensitiveTemplates.ts');
        const rules = mailTemplateRules(config);
        // Empty `templatesRootDir` means "the template set bundled with the mail component".
        const bundledTemplatesDir = path.resolve(__dirname, '../components/mail/templates');
        const templatesRootDir = config.get('services:email:templatesRootDir') || bundledTemplatesDir;
        const result = await seedIfEmpty({ platformDB, templatesRootDir, rules });
        if (result.seeded) log(`Mail templates seeded (${result.count} row(s) from ${templatesRootDir})`);
        // Stored templates that are not allowed are replaced by the shipped
        // ones when mail is sent; say so at boot rather than at the first send.
        const { describe } = require('../components/mail/src/templateValidator.ts');
        const { effectiveTemplates, coverageWarnings } = require('../components/mail/src/templateSet.ts');
        const { templates, status, fallback } = await effectiveTemplates(await platformDB.getAllMailTemplates(), rules, { fillMissing: true });
        for (const { row, ok, problems, replacedBy } of status) {
          if (ok) continue;
          const instead = replacedBy != null ? `the shipped ${replacedBy} (subject and body) is sent in its place` : 'no shipped template replaces it';
          warn(`mail template ${describe(row)} is not used, ${instead}: ${problems.join('; ')} (fix it with bin/mail.js templates set; list them with bin/mail.js templates validate)`);
        }
        // The types sent from the shipped set (none stored), and the mails
        // switched on with no template at all (every send of them fails).
        for (const line of coverageWarnings(templates, fallback, enabledMailTemplates(config), rules.defaultLang)) warn(line);
      } catch (e) {
        log(`Mail template seed skipped: ${e.message}`);
      }
    }

    // --- MFA: SMS enrolments left without an active method ---
    // Typically after the legacy services.mfa.mode is removed without
    // activating methods.sms: those accounts can no longer log in. Counted
    // where the engine has a cheap cross-user query (PostgreSQL); the SQLite
    // engine keeps one file per user, so it is not counted there (each refused
    // login still logs a warning). Never blocks the boot.
    {
      const mfaLogger = getLogger('mfa');
      const { describeInactiveSmsEnrolments } = require('../components/business/src/mfa/configCheck.ts');
      const profileStorage = require('../storages/index.ts').storageLayer?.profile;
      const count = (profileStorage != null && typeof profileStorage.countSmsMfaEnrolments === 'function')
        ? () => profileStorage.countSmsMfaEnrolments()
        : null;
      const message = await describeInactiveSmsEnrolments(config.get('services:mfa'), count,
        (err) => mfaLogger.debug(`SMS enrolment count skipped: ${err && err.message}`));
      if (message != null) warn(`[mfa] ${message}`);
    }

    // --- Platform setup ---
    // A fresh platform gets its one-time setup code here, from the first core
    // that boots (see components/business/src/admin/setupBoot.ts); an existing
    // platform is recorded as already set up. Master only, before the workers
    // serve. A failure never blocks the boot: the code can be replaced later.
    // Not by a start without the store (a platform that already ran).
    if (!storeDownStart) {
      try {
        const storagesBarrel = require('../storages/index.ts');
        const coreId = String(config.get('core:id') ?? 'single');
        const { runSetupBoot, platformInUseOf } = require('../components/business/src/admin/setupBoot.ts');
        await runSetupBoot({
          db: storagesBarrel.platformDB,
          config,
          coreId,
          joining: bootstrapArgs.enabled === true,
          platformInUse: platformInUseOf(storagesBarrel, coreId),
          configDir: setupCodeDir(process.argv.slice(2)),
          log,
          warn,
          print: (text) => process.stdout.write(text)
        });
      } catch (e) {
        warn(`[setup] setup step failed: ${e.message}`);
      }
    }

    // This core's local policy on administrator grants: one line, so an
    // operator reading the boot log knows which grants count here.
    try {
      const { describeLocalPolicy, localPolicyLine } = require('../components/business/src/admin/localPolicy.ts');
      const line = `[admin] ${localPolicyLine(config)}`;
      if (describeLocalPolicy(config).problems.length > 0) warn(line);
      else log(line);
    } catch (e) {
      warn(`[admin] local policy not readable: ${e.message}`);
    }

    // Keep master alive while workers run (tcp_pubsub sockets are unref'd)
    const keepAlive = setInterval(() => {}, 60000);

    // Periodic sweep of expired access-state rows. OAuth authorization
    // codes and refresh tokens live under the PlatformDB `access-state/`
    // keyspace with a TTL (/reg/access request states do not: they are
    // core-local in cluster_kv, which expires its own entries). Expiry is
    // otherwise LAZY (delete-on-read), so a code or token that is minted and
    // then never presented again would linger as a permanent cluster
    // keyValue row: unbounded growth over the life of the cluster. This
    // runs in the master only (once per cluster), is idempotent, and is
    // best-effort (a failed sweep just retries next interval).
    const sweepIntervalMs = config.get('accessState:sweepIntervalMs') || 15 * 60 * 1000;
    const accessStateSweep = setInterval(() => {
      const storagesBarrel = require('../storages/index.ts');
      const platformDB = storagesBarrel.platformDB;
      const { revokeExpiredCodeOrphans } = require('../components/oauth2/src/orphanSweep.ts');
      // Revoke the pre-minted access behind each EXPIRED, never-exchanged OAuth
      // authorization code BEFORE the generic sweep removes the code row (see
      // orphanSweep.ts: this core deletes its own orphans from storage; legacy
      // rows are revoked over HTTP). Best-effort and capped per tick.
      const revokeOrphans = revokeExpiredCodeOrphans({
        platform: platformDB,
        coreId: String(config.get('core:id') ?? 'single'),
        resolveUsername: async (userId) => (await storagesBarrel.usersLocalIndex.getUsername(userId)) ?? null,
        // The removal the code exchange makes of the same session (only the
        // client's OAuth session access; breach-scope index tombstone, alias
        // release, notification). Required here so a load failure is a failed
        // revoke of this tick, never an exception thrown in the timer.
        revokeLocal: async (params) => {
          const { revokeOAuthSessionLocal } = require('../components/api-server/src/methods/helpers/oauthSessionRemoval.ts');
          return await revokeOAuthSessionLocal(storagesBarrel.storageLayer, params);
        }
      })
        .then((revoked) => {
          if (revoked > 0) log(`[oauth-orphan-revoke] revoked ${revoked} orphaned pre-minted access(es)`);
        })
        .catch((err) => log(`[oauth-orphan-revoke] failed: ${err.message}`));

      // Sweep AFTER the orphan-revoke pass, so the expired code rows are still
      // present when listExpiredAccessStates reads their pre-minted access
      // details (the sweep would otherwise delete them out from under it).
      revokeOrphans.finally(() => {
        platformDB.sweepExpiredAccessStates()
          .then(({ removed }) => {
            if (removed > 0) log(`[access-state-sweep] removed ${removed} expired row(s)`);
          })
          .catch((err) => log(`[access-state-sweep] failed: ${err.message}`));
      });
      // Platform-wide counters (e.g. the SMS budget per destination) whose
      // window ended: they hold destination hashes, kept no longer than needed.
      platformDB.sweepExpiredWindowedCounters()
        .then(({ removed }) => {
          if (removed > 0) log(`[counter-sweep] removed ${removed} expired counter(s)`);
        })
        .catch((err) => log(`[counter-sweep] failed: ${err.message}`));
      // Prune operator-revoke tombstones + the advisory key inventory older than
      // the max token lifetime: past it every token the revoke could have killed
      // is already expired, so the marker's job is done. Keeps the per-core-cached
      // revoked sets from growing over the cluster's life.
      // NB: uses the CURRENT absolute cap. If an operator ever DECREASES
      // oauth.refreshTokenAbsoluteTTL, a tombstone could be pruned while a chain
      // issued under the old (larger) cap is still alive; the prune floor should
      // really be the max cap ever configured. Bounded-edge; documented not fixed.
      const maxTokenTtlMs = (Number(config.get('oauth:refreshTokenAbsoluteTTL')) || 90 * 24 * 3600) * 1000;
      const oauthStorage = require('../components/oauth2/src/storage.ts');
      // Client-revoke (per-clientId epoch) tombstones.
      oauthStorage.pruneRevokedClients(platformDB, maxTokenTtlMs)
        .then((pruned) => { if (pruned > 0) log(`[revoke-tombstone-prune] removed ${pruned} stale tombstone(s)`); })
        .catch((err) => log(`[revoke-tombstone-prune] failed: ${err.message}`));
      // Revoke-by-key (per-jkt presence) tombstones.
      oauthStorage.pruneRevokedDpopKeys(platformDB, maxTokenTtlMs)
        .then((pruned) => { if (pruned > 0) log(`[revoke-key-tombstone-prune] removed ${pruned} stale tombstone(s)`); })
        .catch((err) => log(`[revoke-key-tombstone-prune] failed: ${err.message}`));
      // Advisory DPoP key-inventory rows (pick-list; no live tokens past the cap).
      oauthStorage.pruneDpopKeysSeen(platformDB, maxTokenTtlMs)
        .then((pruned) => { if (pruned > 0) log(`[dpop-key-inventory-prune] removed ${pruned} stale row(s)`); })
        .catch((err) => log(`[dpop-key-inventory-prune] failed: ${err.message}`));
      // Metadata-document client rows unused for the absolute refresh
      // lifetime plus 7 days (their sessions are all dead by then), and
      // provisional ones (never consented to) past
      // oauth.clientMetadataDocuments.unconsentedRowSeconds.
      require('../components/oauth2/src/clientMetadata.ts').pruneMetadataClients(platformDB, config)
        .then(({ pruned, provisional }) => {
          if (pruned > 0) log(`[metadata-client-prune] removed ${pruned} client row(s), ${provisional} of them never consented to`);
        })
        .catch((err) => log(`[metadata-client-prune] failed: ${err.message}`));
    }, sweepIntervalMs);
    accessStateSweep.unref(); // keepAlive holds the master; the sweep must not

    // Opt-in purge of access deletion records (with their version rows and
    // index rows) past `accesses.deletionRecords.retentionDays`; off at 0.
    // Master only, once a day. A bad value refuses the boot here: a retention
    // the operator set must not be silently dropped.
    const { startAccessDeletionRecordsPurge } = require('../components/business/src/accesses/deletionRecordsPurge.ts');
    startAccessDeletionRecordsPurge({
      config,
      accesses: require('../storages/index.ts').storageLayer.accesses,
      listUsers: async () => {
        const byName = await require('../storages/index.ts').usersLocalIndex.getAllByUsername();
        return Object.entries(byName).map(([username, id]) => ({ id, username }));
      },
      deleteIndexRow: (accessId) => require('../components/platform/src/accessIndex.ts')
        .deleteAccessIndexRow(require('../storages/index.ts').platformDB, accessId),
      logger: { warn },
      log
    });

    // Periodic platform DB integrity check, this core's copy: the same
    // read-only check as at boot. The copy can be damaged while the core runs
    // (e.g. a snapshot restore inside rqlite) and nothing else would say so.
    // ERROR at every failed check, INFO once when it passes again.
    const { startPlatformIntegrityMonitor, resolveIntervalMs } = require('../storages/interfaces/platformStorage/integrityMonitor.ts');
    const platformIntegrityMonitor = startPlatformIntegrityMonitor({
      check: () => require('../storages/index.ts').platformDB.checkStoreIntegrity(),
      intervalMs: resolveIntervalMs(config.get('storages:platform:integrityCheckIntervalMs')),
      initialOk: bootIntegrityOk,
      logger: {
        info: log,
        warn,
        error
      }
    });

    // Renewal of this core's node certificate (Raft TLS): at boot, then twice a day (business/src/bootstrap/nodeCertRenewer.ts).
    require('../components/business/src/bootstrap/nodeCertRenewer.ts').startFromConfig({ config, log, warn, error });

    // Start TCP pub/sub broker in master (workers connect as clients)
    const tcpPubsub = require('../components/messages/src/tcp_pubsub.ts');
    await tcpPubsub.init();
    log('TCP pub/sub broker started');

    // Cluster-wide ephemeral kv: master-held Map + request/response
    // IPC with workers. Used for state that must be shared across
    // workers but doesn't need persistence (single-core scope;
    // cross-core state belongs in PlatformDB instead).
    require('../components/messages/src/cluster_kv.ts').masterStart({
      log: (m) => log('[cluster_kv] ' + m)
    });

    // dns-active first-boot DNS chain bootstrap.
    // Without this block, a fresh single-core dns-active deployment ships
    // an empty embedded DNS server: parent-zone NS delegation reaches us,
    // but the apex SOA/NS answer is empty and the recursor discards the
    // delegation. acme-client's DNS-01 preflight then errors with
    // "No TXT records found for name: _acme-challenge.<domain>" before
    // the LE round-trip even starts.
    //
    // The apex SOA and NS are generated by the DNS server itself when neither
    // the platform store's `@` row nor this core's `dns.records.root` gives
    // them: NS `<coreId>.<domain>` for every core running a DNS server, SOA
    // on the first of them. Here only `A core.<domain>` lands in PlatformDB
    // via setDnsRecord('core') from `dns.publicIp` (collected by the wizard
    // or hand-set in the YAML), so the canonical API hostname resolves to
    // this host; an existing 'core' record (bin/dns-records.js, another core)
    // is left in place.
    let dnsBootstrapFatal = null;
    if (config.get('dns:active') && config.get('dns:domain')) {
      const dnsDomain = config.get('dns:domain');
      const publicIp = config.get('dns:publicIp');
      if (!publicIp) {
        dnsBootstrapFatal =
          `dns.publicIp is unset, but dns.active=true + dns.domain=${dnsDomain}. ` +
          'The embedded DNS server cannot answer the apex SOA/NS records the parent ' +
          'zone NS delegation points at. Set dns.publicIp to this host\'s public IPv4 ' +
          'address and restart.';
        log('FATAL: ' + dnsBootstrapFatal);
        log('       ACME orchestrator will NOT start (would burn the LE rate limit on a guaranteed-fail issuance).');
      } else if (storeDownStart) {
        log(`[dns-bootstrap] A core.${dnsDomain} not checked: the platform store did not answer at start`);
      } else {
        const { getPlatform } = require('../components/platform/src/index.ts');
        const bootstrapPlatform = await getPlatform();
        const existingCore = await bootstrapPlatform.getDnsRecord('core');
        if (existingCore == null) {
          if (!require('node:net').isIPv4(String(publicIp))) {
            // A configuration error, not a crash: stop with a FATAL line and no stack.
            const fatal = new Error(
              `dns.publicIp (${JSON.stringify(publicIp)}) cannot be published as A core.${dnsDomain}: not an IPv4 address. ` +
              'Set dns.publicIp to this host\'s public IPv4 address and restart.');
            fatal.bootFatal = true;
            throw fatal;
          }
          await bootstrapPlatform.setDnsRecord('core', { a: [publicIp] });
          log(`[dns-bootstrap] published A core.${dnsDomain} -> ${publicIp}`);
        } else {
          log(`[dns-bootstrap] A core.${dnsDomain} already set in PlatformDB; not overwriting`);
        }
      }
    }

    // Start DNS server if configured
    let dnsServer = null;
    if (config.get('dns:active')) {
      const { createDnsServer } = require('../components/dns-server/src/index.ts');
      const { getPlatform } = require('../components/platform/src/index.ts');
      const platform = await getPlatform();
      dnsServer = createDnsServer({
        config,
        platform,
        logger: getLogger('dns-server')
      });
      await dnsServer.start({
        port: config.get('dns:port') || 5353,
        ip: config.get('dns:ip') || '0.0.0.0',
        ip6: config.get('dns:ip6') || null
      });
      log('DNS server started');
    }

    // --- Let's Encrypt orchestrator ---
    // On every core: poll PlatformDB every minute, write rotated cert to
    // tlsDir/<host>/ on disk, invoke letsEncrypt.onRotateScript if set.
    // On the CA-holder (letsEncrypt.certRenewer: true) additionally runs
    // the daily ACME renewal loop (initial issuance + renew-when-expiring).
    //
    // `letsEncrypt.enabled`, `email`, `renewBeforeDays` and `staging` may come
    // from the platform store: the switch (acme/acmeSwitch.ts) starts, stops
    // or rebuilds the orchestrator when they change, at each load of the
    // platform configuration in this process.
    const { createMasterAcmeStart, wireMasterAcme } = require('business/src/acme/masterAcme.ts');
    const startAcme = createMasterAcmeStart({
      config,
      log,
      blockedBy: dnsBootstrapFatal,
      platformDB: async () => {
        const { getPlatform } = require('../components/platform/src/index.ts');
        const platform = await getPlatform();
        return platform._db || require('../storages/index.ts').platformDB;
      },
      dnsServer,
      onRotate: async (certPath, keyPath, hostname) => {
        // Workers' reloadTls() re-reads from `http.ssl.{certFile,keyFile}`
        // (Server.buildHttpsOptions); it does NOT use the certPath/keyPath
        // carried on the IPC message. So we land the rotated cert at the
        // configured ssl paths BEFORE the IPC fanout. The materializer
        // writes the per-host layout (`<tlsDir>/<host>/{fullchain,privkey}.pem`);
        // we mirror it to the single-path layout the workers actually read.
        // Without this, in-memory hot-swap silently re-loads the
        // placeholder and the workers serve self-signed permanently.
        try {
          const sslKeyFile = config.get('http:ssl:keyFile');
          const sslCertFile = config.get('http:ssl:certFile');
          if (sslKeyFile && sslCertFile) {
            const fs = require('node:fs');
            const path = require('node:path');
            fs.mkdirSync(path.dirname(sslKeyFile), { recursive: true });
            fs.mkdirSync(path.dirname(sslCertFile), { recursive: true });
            fs.copyFileSync(certPath, sslCertFile);
            fs.copyFileSync(keyPath, sslKeyFile);
            fs.chmodSync(sslCertFile, 0o644);
            fs.chmodSync(sslKeyFile, 0o600);
            log(`[acme] copied rotated cert ${certPath} -> ${sslCertFile}`);
          }
        } catch (err) {
          log(`[acme] failed to mirror rotated cert to ssl paths: ${err.message} (workers will still serve the OLD cert until next rotation)`);
        }
        // Broadcast to every live worker so their HTTPS servers
        // hot-swap to the rotated cert. Workers that aren't serving
        // HTTPS (hfs, previews, and api-server in http-only mode)
        // ignore the message.
        const msg = { type: 'acme:rotate', hostname, certPath, keyPath };
        for (const id in cluster.workers) {
          try { cluster.workers[id].send(msg); } catch (err) {
            log(`[acme] IPC to worker ${id} failed: ${err.message}`);
          }
        }
      }
    });
    const masterAcme = await wireMasterAcme({ config, start: startAcme, log, onLoad: masterPlatformConfig.onLoad });
    const acmeSwitch = masterAcme.acmeSwitch;

    // Track worker types for targeted restart
    const workerTypes = new Map(); // worker.id → 'api' | 'hfs' | 'previews'
    let workersRestart = null; // the rolling restart of the workers (set below)
    let stopRecheck = () => {}; // the re-check of a start without the platform store (set below)
    let apiWorkerId = 0;
    let hfsWorkerId = 0;
    // Replacements of workers that keep dying soon after they started are
    // delayed, doubling up to a cap (see workerRestartBackoff.ts).
    const { createWorkerRestartBackoff } = require('business/src/workerRestartBackoff.ts');
    const restartBackoff = createWorkerRestartBackoff();
    const workerStartedAt = new Map(); // worker.id → fork time (ms)
    cluster.on('fork', (worker) => workerStartedAt.set(worker.id, Date.now()));
    // A reply to a worker whose channel is closed (one the rolling restart
    // disconnected while it finishes its requests) must not end the master.
    const { guardWorkerErrors, createWorkerRoles } = require('business/src/workerRollingRestart.ts');
    guardWorkerErrors(cluster, warn);

    // Observability env vars workers inherit via setupPrimary.
    // Effective config comes from `Platform.getObservabilityConfig()` which
    // merges PlatformDB rows + local YAML + derives hostname. Resolving it
    // once here keeps every worker on the same posture without each one
    // querying PlatformDB at boot. `buildObservabilityEnv` returns an empty
    // object when disabled or without an endpoint: workers then stay silent.
    let observabilityEnv = {};
    try {
      const { getPlatform } = require('../components/platform/src/index.ts');
      const platform = await getPlatform();
      const obs = await platform.getObservabilityConfig();
      const { buildObservabilityEnv } = require('business/src/observability/envBuilder.ts');
      observabilityEnv = buildObservabilityEnv(obs);
      if (Object.keys(observabilityEnv).length > 0) {
        log(`[observability] telemetry enabled host=${obs.hostname} endpoint=${obs.otlp.endpoint}`);
      } else if (obs.enabled) {
        log('[observability] enabled but no endpoint configured — not activating');
      }
    } catch (err) {
      log('[observability] getObservabilityConfig FAILED: ' + err.message + ' — workers start without telemetry');
      if (process.env.DEBUG) console.error(err.stack);
    }

    // The followers below write this core's core-info row: after a start
    // without the store, installed once its key root is checked (completeStoreDownStart).
    async function followCoreInfoRows () {
      // `core.hosting` may come from a row of this core in the platform store:
      // the master writes this core's core-info row again when a load changes it.
      try {
        const { getPlatform } = require('../components/platform/src/index.ts');
        (await getPlatform()).followHostingRow();
      } catch (err) {
        warn('[core-hosting] a change of this core\'s hosting in the platform store is not followed (the core-info row keeps the hosting read at start): ' + err.message);
      }
      // The hosted site names may come from a row of the platform store: the
      // master writes the core-info row again (`sites`) when a load changes them,
      // a row site its boot checks would not serve here left out (withheld).
      try {
        const { getPlatform } = require('../components/platform/src/index.ts');
        const { getUsersRepository } = require('../components/business/src/users/index.ts');
        const { followHostedSiteNames } = require('../components/business/src/platformConfig/siteSources.ts');
        const { hostedSitesToServe } = require('../components/api-server/src/hostedSitesIngress.ts');
        const platform = await getPlatform();
        followHostedSiteNames(platform, config, {
          withheld: async () => (await hostedSitesToServe(config, await getUsersRepository(), platform)).dropped.keys()
        });
      } catch (err) {
        warn('[hosted-sites] a change of the site names in the platform store is not followed (the core-info row keeps the names read at start): ' + err.message);
      }
    }
    if (!storeDownStart) await followCoreInfoRows();

    // Read once, before the API workers are forked: each API worker is told
    // whether the previews worker runs (PRYV_PREVIEWS_WORKER), so a worker
    // forked by a restart of the workers dispatches previews as the master
    // decided at its start, not as a row of this core changed since.
    const previewsEnabled = Boolean(config.get('cluster:previewsWorker') ?? true);

    // --- API workers ---
    const configuredApiWorkers = config.get('cluster:apiWorkers');
    const numApiWorkers = (configuredApiWorkers != null)
      ? configuredApiWorkers
      : Math.min(os.cpus().length, 4);

    // Propagate CLI argv (e.g. `--config host-config.yml`) to every worker.
    // Without this, cluster.fork() runs master.js again with just argv[0,1],
    // workers fall back to NODE_ENV-based config, and deployments relying
    // on --config silently use the wrong storage engine / ports.
    // (euc1 api workers were crash-looping on Mongo).
    cluster.setupPrimary({ args: process.argv.slice(2) });

    // One API worker runs the webhooks service: every worker receives every
    // change notification and every webhook, so a service in each worker
    // would call each webhook once per worker. One API worker runs the CMC
    // retry loop and ledger pass, for the same reason. The replacement of a
    // crashed holder takes the role over, so a crash never stops them until
    // the master restarts (business/src/workerRollingRestart.ts WorkerRoles).
    const workerRoles = createWorkerRoles(['webhooks', 'cmcLoop']);
    // The retention of the accounts' audit trails, when this core sets one (files only).
    const accountTrailsRetention = require('audit/src/accountTrailsRetention.ts').accountTrailsRetentionLine(config);
    if (accountTrailsRetention != null) log(accountTrailsRetention);
    log(`Forking ${numApiWorkers} API worker(s)`);
    for (let i = 0; i < numApiWorkers; i++) {
      forkApiWorker();
    }

    // `replacing`: the worker a rolling restart replaces (it still runs until
    // its replacement listens): the replacement takes its roles at once (the
    // CMC retry loop only runs in it once the old worker ended).
    function forkApiWorker (replacing = null) {
      const id = apiWorkerId++;
      const roles = workerRoles.forFork(replacing != null ? replacing.id : null);
      const runsWebhooks = roles.includes('webhooks');
      const runsCmcLoop = roles.includes('cmcLoop');
      const worker = cluster.fork({
        PRYV_WORKER_TYPE: 'api',
        PRYV_BOILER_SUFFIX: `-w${id}`,
        PRYV_WEBHOOKS_WORKER: runsWebhooks ? '1' : '0',
        PRYV_CMC_LOOP_WORKER: runsCmcLoop ? '1' : '0',
        // The loop of the worker it replaces ends with that worker: the new
        // one starts its own after it (cmc/src/bootRetryLoop.ts).
        PRYV_CMC_LOOP_AFTER_PID: runsCmcLoop && replacing != null ? String(replacing.process.pid) : '',
        PRYV_PREVIEWS_WORKER: previewsEnabled ? '1' : '0',
        ...storeDown.storeDownWorkerEnv(),
        ...observabilityEnv
      });
      workerTypes.set(worker.id, 'api');
      workerRoles.assign(worker.id, roles);
      log(`API worker w${id} started (pid ${worker.process.pid})${runsWebhooks ? ', runs the webhooks service' : ''}${runsCmcLoop ? ', runs the CMC retry loop' : ''}`);
      return worker;
    }

    // --- HFS workers ---
    const numHfsWorkers = config.get('cluster:hfsWorkers') ?? 1;

    if (numHfsWorkers > 0) {
      log(`Forking ${numHfsWorkers} HFS worker(s)`);
      for (let i = 0; i < numHfsWorkers; i++) {
        forkHfsWorker();
      }
    } else {
      log('HFS workers disabled (cluster:hfsWorkers = 0)');
    }

    function forkHfsWorker () {
      const id = hfsWorkerId++;
      const worker = cluster.fork({
        PRYV_WORKER_TYPE: 'hfs',
        PRYV_BOILER_SUFFIX: `-hfs${id}`,
        ...storeDown.storeDownWorkerEnv(),
        ...observabilityEnv
      });
      workerTypes.set(worker.id, 'hfs');
      log(`HFS worker hfs${id} started (pid ${worker.process.pid})`);
      return worker;
    }

    // --- Previews worker ---
    let previewsWorkerId = 0;

    if (previewsEnabled) {
      forkPreviewsWorker();
    } else {
      log('Previews worker disabled (cluster:previewsWorker = false)');
    }

    function forkPreviewsWorker () {
      const id = previewsWorkerId++;
      const worker = cluster.fork({
        PRYV_WORKER_TYPE: 'previews',
        PRYV_BOILER_SUFFIX: `-prev${id}`,
        ...storeDown.storeDownWorkerEnv(),
        ...observabilityEnv
      });
      workerTypes.set(worker.id, 'previews');
      log(`Previews worker prev${id} started (pid ${worker.process.pid})`);
    }

    // --- IPC from workers (DNS record updates) ---
    // The worker already persisted the record to PlatformDB before
    // sending this IPC. Master refreshes from PlatformDB to pick it
    // up atomically (instead of trusting the IPC payload); any other
    // core in the deployment will do the same via its next periodic
    // refresh.
    if (dnsServer) {
      cluster.on('message', (worker, msg) => {
        if (msg && msg.type === 'dns:updateRecords') {
          dnsServer.refreshFromPlatform().catch((err) => {
            log('DNS refresh after IPC failed: ' + err.message);
          });
        }
      });
    }

    // What this core's DNS serves (GET /system/admin/dns/zone), after a
    // reload of the store rows when asked (POST /system/admin/dns/refresh): at
    // most one reload per second, a request within it answers the last one.
    // Without a DNS server the reply carries no zone: the worker computes it.
    const { zoneRequestHandler } = require('../components/api-server/src/methods/helpers/dnsZone.ts');
    cluster.on('message', zoneRequestHandler(dnsServer, log));

    // Relay mail-template invalidations to every sibling worker so their
    // in-process `mail` templates re-materialise from PlatformDB at once.
    // Emitted by the admin-API PUT/DELETE handlers after a successful write,
    // once the serving worker has reloaded its own
    // (see components/api-server/src/routes/system.ts).
    cluster.on('message', (worker, msg) => {
      if (msg && msg.type === 'mail:template-invalidate') {
        for (const id in cluster.workers) {
          if (cluster.workers[id] === worker) continue; // the sender refreshed itself before sending
          try { cluster.workers[id].send(msg); } catch (err) {
            log(`[mail] IPC to worker ${id} failed: ${err.message}`);
          }
        }
      }
    });

    // Relay platform-configuration changes to every sibling worker so they
    // reload the values held in the platform store at once (each also checks
    // every platform.configPollSeconds). Sent by the worker that wrote, once
    // it has reloaded its own (business/src/platformConfig/boot.ts).
    cluster.on('message', (worker, msg) => {
      if (msg && msg.type === 'platform-config:invalidate') {
        // The master's own values too.
        masterPlatformConfig.reload();
        for (const id in cluster.workers) {
          if (cluster.workers[id] === worker) continue;
          try { cluster.workers[id].send(msg); } catch (err) {
            log(`[platform-config] IPC to worker ${id} failed: ${err.message}`);
          }
        }
      }
    });

    // Rolling restart of the API and HFS workers, asked by a worker
    // (POST /system/admin/core/restart-workers): one at a time, each replaced
    // once its replacement listens (see business/src/workerRollingRestart.ts).
    // The master reloads its platform configuration first, and records the
    // revision the new workers start on once all are replaced.
    const { createRollingRestart, restartRequestHandler } = require('business/src/workerRollingRestart.ts');
    workersRestart = createRollingRestart({
      workers: () => Object.values(cluster.workers)
        .filter((w) => w != null && workerTypes.has(w.id))
        .map((w) => ({ worker: w, kind: workerTypes.get(w.id) })),
      fork: (kind, replacing) => kind === 'hfs' ? forkHfsWorker() : forkApiWorker(replacing),
      roles: workerRoles,
      // The old worker ended while its replacement booted, and the
      // replacement failed: replaced as after a crash (back-off included).
      onReplacedDied: (kind, old) => {
        const startedAt = workerStartedAt.get(old.id);
        workerStartedAt.delete(old.id);
        replaceWorker(kind, startedAt == null ? 0 : Date.now() - startedAt);
      },
      beforeRun: () => masterPlatformConfig.beforeWorkersRestart(),
      onDone: () => masterPlatformConfig.afterWorkersRestart(),
      log,
      warn
    });
    cluster.on('message', restartRequestHandler(workersRestart, log));

    // A worker that started while the platform store did not answer (under a
    // master whose start was checked) left out what needs the store (its
    // registration, the hosted sites, the adapter routes): the workers are
    // restarted once, as soon as the store answers. A start without the store
    // restarts them when its key root is checked (startStoreDownRecheck).
    let storeDownWorkers = null;
    cluster.on('message', (worker, msg) => {
      if (msg?.type !== 'store-down-worker' || storeDown.storeDownStartActive() || storeDownWorkers != null) return;
      log('[platform] a worker started while the platform store did not answer: the workers are restarted once it answers');
      let busy = false;
      storeDownWorkers = setInterval(async () => {
        if (busy) return;
        busy = true;
        try {
          await require('../components/business/src/platformConfig/index.ts').currentRev(require('../storages/index.ts').platformDB);
        } catch {
          return;
        } finally {
          busy = false;
        }
        clearInterval(storeDownWorkers);
        storeDownWorkers = null;
        restartWorkersOnce('[platform] the platform store answers: the workers are restarted once');
      }, storeDown.DEFAULT_RECHECK_MS);
      storeDownWorkers.unref();
    });

    /**
     * A rolling restart of the workers; when one is already running (or
     * cannot start yet), started again once it is over, until one starts or
     * the master stops.
     */
    function restartWorkersOnce (line) {
      log(line);
      const tryStart = () => {
        if (masterShutdown.isShuttingDown()) return;
        if (workersRestart.start().started) return;
        log('[restart-workers] a restart of the workers is running: this one starts once it is over');
        const retry = setTimeout(tryStart, storeDown.DEFAULT_RECHECK_MS);
        retry.unref?.();
      };
      tryStart();
    }

    // Lost audit records: workers report each one, any worker can ask for the
    // totals of the core (GET /system/audit-status).
    require('audit/src/lossAggregator.ts').attach(cluster);

    // Admin force-renew IPC. The api-server route
    // POST /system/admin/certs/force-renew runs in a worker; it sends
    // `acme:force-renew` to the master, which holds the
    // AcmeOrchestrator, and waits for `acme:force-renew:reply`. The master
    // answers at once: ok:false for what is known before an issuance starts
    // (no orchestrator, not the renewer core, another host name; the route
    // answers 400), otherwise the renewal runs in the background (the route
    // answers 202) and its outcome is logged and written to the platform store
    // (`renewal` of GET /system/admin/certs, on every core). The answer waits
    // for the start to be written, at most 3 s.
    const { writeForcedRenewal } = require('business/src/acme/forcedRenewalState.ts');
    const forceRenewJob = require('business/src/acme/forceRenewJob.ts').createForceRenewJob({
      log,
      core: String(config.get('core:id') ?? 'single'),
      store: { write: (state) => writeForcedRenewal(require('../storages/index.ts').platformDB, state) }
    });
    cluster.on('message', async (worker, msg) => {
      if (!msg || msg.type !== 'acme:force-renew') return;
      let answer;
      try {
        answer = forceRenewJob.start(acmeSwitch.current(), msg.hostname || undefined);
        if (answer.ok) await forceRenewJob.recorded();
      } catch (err) {
        log('[acme] force-renew request failed: ' + (err?.message ?? String(err)));
        answer = { ok: false, error: 'the forced renewal could not be started (see the certRenewer core log)' };
      }
      try { worker.send({ type: 'acme:force-renew:reply', requestId: msg.requestId, ...answer }); } catch (_) {}
    });

    // --- Shutdown ---
    // The master exits only after rqlited has exited: rqlited snapshots the
    // platform DB when it closes, and leaving first can interrupt that
    // snapshot (see components/business/src/masterShutdown.ts).
    const { createMasterShutdown } = require('business/src/masterShutdown.ts');
    const masterShutdown = createMasterShutdown({
      cluster,
      // No fork once the shutdown started; the workers the rolling restart
      // disconnected are ended and waited for like the others.
      beforeStop: () => workersRestart.stop(),
      otherWorkers: () => workersRestart.retiring(),
      stopServices: async () => {
        stopRecheck();
        clearInterval(keepAlive);
        clearInterval(accessStateSweep);
        platformIntegrityMonitor.stop();
        require('../components/business/src/platformConfig/boot.ts').stopPlatformConfigPolling();
        masterPlatformConfig.stop();
        // Stop ACME orchestrator (clears intervals, releases :80; no reload hook after this)
        // A forced renewal in progress: written as interrupted (at most 1 s, the services have 2 s).
        await forceRenewJob.interrupted(1000);
        await masterAcme.stop();
        if (dnsServer) await dnsServer.stop();
        require('../components/platform/src/index.ts').platform.stopCoreUrlRefresh();
      },
      stopRqlite: () => rqliteProcess.isRunning()
        ? rqliteProcess.stop(log, error)
        : Promise.resolve(),
      log,
      warn,
      exit: (code) => process.exit(code)
    });

    // --- Worker lifecycle ---
    cluster.on('exit', (worker, code, signal) => {
      const type = workerTypes.get(worker.id);
      workerTypes.delete(worker.id);
      if (masterShutdown.isShuttingDown()) {
        masterShutdown.onWorkerExit();
        return;
      }
      // Ended by a rolling restart (replaced, or a replacement that failed):
      // not a crash, no back-off, no replacement (its roles moved at fork,
      // or go back to the worker a failed replacement was replacing).
      if (workersRestart != null && workersRestart.handleExit(worker)) {
        // The fork time of an old worker that died while its replacement
        // booted stays for onReplacedDied (the back-off reads its uptime).
        if (!workersRestart.isBeingReplaced(worker.id)) workerStartedAt.delete(worker.id);
        log(`${type ?? 'unknown'} worker pid ${worker.process.pid} ended by the rolling restart (code=${code} signal=${signal})`);
        return;
      }
      const startedAt = workerStartedAt.get(worker.id);
      workerStartedAt.delete(worker.id);
      const uptimeMs = startedAt == null ? 0 : Date.now() - startedAt;
      // Released at once, not after the delay: the next API worker forked
      // (this one's replacement or another's) takes over the roles.
      workerRoles.move(worker.id, null);
      log(`${type ?? 'unknown'} worker pid ${worker.process.pid} died (code=${code} signal=${signal}) after ${Math.round(uptimeMs / 1000)}s`);
      replaceWorker(type, uptimeMs);
    });

    /** Forks the replacement of a dead worker of `type`, after the back-off delay. */
    function replaceWorker (type, uptimeMs) {
      const delayMs = restartBackoff.onWorkerExit(type ?? 'api', uptimeMs);
      log(`${type ?? 'unknown'} worker: ` +
        (delayMs > 0 ? `restarting in ${Math.round(delayMs / 1000)}s (it keeps dying soon after start)` : 'restarting'));
      setTimeout(() => {
        if (masterShutdown.isShuttingDown()) return;
        if (type === 'hfs') {
          forkHfsWorker();
        } else if (type === 'previews') {
          forkPreviewsWorker();
        } else {
          forkApiWorker();
        }
      }, delayMs);
    }

    // A worker leaves `cluster.workers` once it has both exited and
    // disconnected, in either order.
    cluster.on('disconnect', () => masterShutdown.onWorkerExit());

    process.on('SIGTERM', () => masterShutdown.shutdown('SIGTERM'));
    process.on('SIGINT', () => masterShutdown.shutdown('SIGINT'));

    // The boot cache's mark of a checked start: a later start while the
    // platform store does not answer needs it. Started without the store: the
    // key root is checked as soon as it answers (a match completes what was
    // deferred, then restarts the workers once; a refusal stops the core, exit 1).
    if (!storeDownStart) {
      // Only a start whose key-root check compared the root with the platform's
      // (`match`): an unreadable row is no check.
      const keyRootState = require('../storages/interfaces/_shared/tokenProtection.ts').lastKeyRootCheckState();
      if (keyRootState === 'match') {
        require('../components/business/src/platformConfig/bootCache.ts').noteCheckedStart(config);
      } else if (platformEngine === 'rqlite') {
        warn(`[platform-config-cache] no mark of a checked start written (the key-root check gave '${keyRootState}'): ` +
          'a restart while the platform store does not answer needs the store');
      }
    } else {
      startStoreDownRecheck();
    }

    function startStoreDownRecheck () {
      let stopLoadTrigger = () => {};
      const recheck = storeDown.startRecheck({
        config,
        // The table, when the store came back empty (an external rqlited restored blank): one attempt.
        prepare: () => require('../storages/index.ts').platformDB.init({ mayNotAnswer: true, waitMs: 0 }),
        check: () => require('../storages/interfaces/_shared/tokenProtection.ts').defaultKeyRootGuard(log, warn),
        logger: { info: log, warn, error },
        onRefused: async () => {
          stopLoadTrigger();
          try {
            await masterShutdown.shutdown('key-root refusal', 1);
          } catch (err) {
            error(`the orderly stop failed (${err?.message}): exiting now`);
            process.exit(1);
          }
        },
        onMatch: async (_ranMs, verified) => {
          stopLoadTrigger();
          if (verified) require('../components/business/src/platformConfig/bootCache.ts').noteCheckedStart(config);
          await completeStoreDownStart();
        }
      });
      // At the first load of the platform configuration that succeeds: the store answers.
      stopLoadTrigger = masterPlatformConfig.onLoad(() => recheck.trigger());
      stopRecheck = () => { stopLoadTrigger(); recheck.stop(); };
    }

    /** What a start without the store deferred, once its key root is checked; then the workers are restarted once. */
    async function completeStoreDownStart () {
      const { getPlatform } = require('../components/platform/src/index.ts');
      try {
        const { hostedSitesBySource } = require('../components/business/src/platformConfig/siteSources.ts');
        if (hostedSitesBySource(config).sites.size > 0) {
          const { hostedSitesToServe } = require('../components/api-server/src/hostedSitesIngress.ts');
          const { getUsersRepository } = require('../components/business/src/users/index.ts');
          const served = await hostedSitesToServe(config, await getUsersRepository(), await getPlatform());
          for (const p of served.problems) error(`[hosted-sites] ${p} (found once the platform store answered: the workers restarted now refuse to start)`);
          require('../components/business/src/hostedSites.ts').withholdSiteNames([...served.dropped.keys()]);
        }
      } catch (e) {
        warn(`[hosted-sites] the site name checks deferred at start failed: ${e.message}`);
      }
      try {
        const { parseAdapterRoutes, checkAdapterRoutesAtBoot } = require('../components/business/src/adapterRoutes.ts');
        const routes = parseAdapterRoutes(config);
        if (routes.size > 0) {
          const { getUsersRepository } = require('../components/business/src/users/index.ts');
          for (const p of await checkAdapterRoutesAtBoot(routes, await getUsersRepository())) error(`[adapter-routes] ${p} (found once the platform store answered)`);
        }
      } catch (e) {
        warn(`[adapter-routes] the check deferred at start failed: ${e.message}`);
      }
      try {
        const platform = await getPlatform();
        await platform.completeDeferredRegistration();
        await platform.refreshPlatformNames();
      } catch (e) {
        warn(`[platform] the registration deferred at start failed (tried again): ${e.message}`);
      }
      const publicIp = config.get('dns:publicIp');
      if (config.get('dns:active') && config.get('dns:domain') && publicIp && require('node:net').isIPv4(String(publicIp))) {
        try {
          const platform = await getPlatform();
          if (await platform.getDnsRecord('core') == null) {
            await platform.setDnsRecord('core', { a: [publicIp] });
            log(`[dns-bootstrap] published A core.${config.get('dns:domain')} -> ${publicIp}`);
          }
          if (dnsServer) await dnsServer.refreshFromPlatform();
        } catch (e) {
          warn(`[dns-bootstrap] deferred at start, failed: ${e.message}`);
        }
      }
      await followCoreInfoRows();
      restartWorkersOnce('[key-root] the workers started without the platform store are restarted once');
    }

    log('Master process ready');
  })().catch(async err => {
    if (err && err.bootFatal) {
      // The logger once boiler is initialised; the raw console before that.
      try {
        require('@pryv/boiler').getLogger('master').error('FATAL: ' + err.message);
      } catch {
        console.error('[master] FATAL: ' + err.message);
      }
    } else {
      console.error('Master startup failed:', err);
    }
    // Let an rqlited started by this boot finish its snapshot-on-close first.
    try {
      const rqliteProcess = require('../storages/engines/rqlite/src/rqliteProcess.ts');
      if (rqliteProcess.isRunning()) await rqliteProcess.stop((msg) => console.log(`[master] ${msg}`));
    } catch { /* exit anyway */ }
    process.exit(1);
  });
} else {
  // Worker: route to the correct server based on type
  if (process.env.PRYV_WORKER_TYPE === 'hfs') {
    require('../components/hfs-server/bin/server');
  } else if (process.env.PRYV_WORKER_TYPE === 'previews') {
    require('../components/previews-server/bin/server');
  } else {
    require('../components/api-server/bin/server');
  }
}

/**
 * Where the one-time setup code file goes: the folder of the `--config` file
 * when one is given, else the base config folder.
 */
function setupCodeDir (argv) {
  const file = require('../components/utils/src/configFileFlag.ts').configFileArg(argv);
  return file != null ? path.dirname(path.resolve(file)) : BASE_CONFIG_DIR;
}

// ---------------------------------------------------------------------------
// Bootstrap-mode helpers (only invoked from the primary block above)
// ---------------------------------------------------------------------------

function parseBootstrapArgs (argv) {
  const out = { enabled: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--bootstrap') { out.enabled = true; out.bundlePath = argv[++i]; } else if (a === '--bootstrap-passphrase-file') { out.passphraseFile = argv[++i]; } else if (a === '--bootstrap-tls-dir') { out.tlsDir = argv[++i]; } else if (a === '--bootstrap-config-dir') { out.configDir = argv[++i]; } else if (a === '--bootstrap-ack-trust-system-ca') { out.trustSystemCa = true; } else if (a === '--bootstrap-as-voter') { out.asVoter = true; } else if (a === '--bootstrap-as-non-voter') { out.asNonVoter = true; } else if (a === '--bootstrap-clock-skew-seconds') { out.clockSkewSeconds = argv[++i]; } else if (a === '--bootstrap-force') { out.force = true; }
  }
  if (out.enabled) {
    if (!out.bundlePath) throw new Error('--bootstrap requires <bundle-file>');
    if (!out.passphraseFile) throw new Error('--bootstrap requires --bootstrap-passphrase-file');
    out.tlsDir = out.tlsDir || DEFAULT_TLS_DIR;
    out.configDir = out.configDir || BASE_CONFIG_DIR;
    // The master and its workers read bootstrap-config.yml (and the
    // override-config.yml the join checks for conflicts) from the base config
    // directory only: a join written elsewhere would spend the join token and
    // start without the bundle's settings. Refused before anything is read.
    if (!sameDirectory(out.configDir, BASE_CONFIG_DIR)) {
      throw new Error('--bootstrap-config-dir must be the server\'s configuration directory (' + BASE_CONFIG_DIR + '): ' +
        'the server reads bootstrap-config.yml and override-config.yml there only. Nothing done, the join token is unused.');
    }
    if (out.clockSkewSeconds != null) {
      const seconds = Number(out.clockSkewSeconds);
      if (out.clockSkewSeconds === '' || !Number.isFinite(seconds) || seconds < 0) {
        throw new Error('--bootstrap-clock-skew-seconds requires a number of seconds >= 0');
      }
      out.clockSkewSeconds = seconds;
    }
  }
  return out;
}

/** Whether two paths name the same directory (symbolic links followed where the path exists). */
function sameDirectory (a, b) {
  const fs = require('node:fs');
  const real = (p) => {
    try {
      return fs.realpathSync(path.resolve(p));
    } catch (_e) {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

async function runBootstrap (args) {
  const { consumer } = require('business/src/bootstrap/index.ts');
  console.log('[bootstrap] starting --bootstrap from ' + args.bundlePath);
  const result = await consumer.consume({
    bundlePath: args.bundlePath,
    passphraseFile: args.passphraseFile,
    configDir: args.configDir,
    tlsDir: args.tlsDir,
    trustSystemCa: args.trustSystemCa === true,
    // Default to non-voter join (safe by default). --bootstrap-as-voter opts
    // into a voting node for >=3-core HA clusters.
    asNonVoter: args.asVoter !== true,
    // Join although override-config.yml sets keys the bundle provides (they keep winning).
    force: args.force === true,
    // Undefined keeps the consumer's default (30 s); 0 disables the check.
    clockSkewSeconds: args.clockSkewSeconds,
    log: (m) => console.log('[bootstrap] ' + m)
  });
  console.log(result.alreadyApplied === true
    // The bundle was applied by an earlier start: the other --bootstrap-* options are not used again.
    ? '[bootstrap] bundle already applied by an earlier start: starting as ' + result.coreId
    : '[bootstrap] joined cluster as ' + result.coreId);
  console.log('[bootstrap] bootstrap-config: ' + result.configPath);
  if (result.previousGeneratedOverrideBackup != null) {
    console.log('[bootstrap] the override-config.yml written by an earlier --bootstrap was moved to ' + result.previousGeneratedOverrideBackup +
      ': copy back into override-config.yml any setting you had added there');
  }
  console.log('[bootstrap] continuing into normal startup ...');
}
