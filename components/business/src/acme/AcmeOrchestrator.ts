/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import { isPlatformNoAnswer } from 'storages/interfaces/platformStorage/noAnswer.ts';
const require = createRequire(import.meta.url);
/**
 * Runtime orchestrator for the Let's Encrypt integration. One of these is
 * built by the master (through `build()`, see `masterAcme.ts`) while
 * `letsEncrypt.enabled` is true, and built again when the Let's Encrypt
 * settings change (`acmeSwitch.ts`).
 *
 * Responsibilities:
 *   1. File materialization: every core (renewer or not) polls
 *      PlatformDB and writes the current cert to local disk when it
 *      rotates, then runs the caller's `onRotate(certPath, keyPath, hostname)`
 *      hook (master.js mirrors the files to `http.ssl.*` and tells its
 *      workers to hot-swap their TLS context) and the operator's
 *      `onRotateScript`.
 *   2. Renewal: only the core with `letsEncrypt.certRenewer: true`
 *      runs the renew check, for the primary host (`hostSpec.commonName`).
 *      With no stored cert it issues one straight away and retries at the
 *      fast initial cadence; once a cert is stored it checks at the renew
 *      cadence (daily) and renews when the cert expires within
 *      `renewBeforeDays`.
 *
 * This class owns the timers and their cadence. CertRenewer +
 * FileMaterializer + deriveHostnames do the work.
 */

const { CertRenewer, PlatformDBDnsWriter } = require('./CertRenewer.ts');
const { FileMaterializer, runRotateScript } = require('./FileMaterializer.ts');
const { deriveHostnames } = require('./deriveHostnames.ts');
const { checkValidityWindow, clockSkewSecondsFromConfig } = require('./certUtils.ts');
const { propagationWaiterFor } = require('./dnsPropagation.ts');

/** A row of the platform store under neither at-rest key (CertRenewer's `AtRestKeyError`, logged once there). */
type AtRestKeyErrorLike = Error & { row?: string; kind?: string; fix?: string };
function isAtRestKeyError (err: unknown): err is AtRestKeyErrorLike {
  return err instanceof Error && err.name === 'AtRestKeyError';
}
/** How often, at most, such a row is reported again (CertRenewer reports it in full once). */
const DEFAULT_AT_REST_REMINDER_MS = 3600 * 1000;

const DAY_MS = 24 * 3600 * 1000;
const DEFAULT_RENEW_INTERVAL_MS = DAY_MS;
const DEFAULT_MATERIALIZE_INTERVAL_MS = 60 * 1000;
// Before the first cert has been issued, ticks fire at a much faster
// cadence so a transient first-boot validation failure (typical cause:
// public-recursor negative-cache hangover from before this host was
// authoritative) clears within minutes instead of the renew cadence's
// 24h. Once `getCertificate(host)` returns non-null, the timer
// downshifts to the renew cadence and stays there.
const DEFAULT_INITIAL_RETRY_INTERVAL_MS = 60 * 1000;

type LogLine = (msg: string) => void;
type CertRenewerLike = {
  renew: (opts: { hostname: string; altNames: string[]; dnsWriter?: unknown; http01Store?: unknown; challengePriority?: string[] }) => Promise<{ hostname: string; expiresAt: number; [k: string]: unknown }>;
  getCertificate: (hostname: string) => Promise<{ expiresAt: number; [k: string]: unknown } | null>;
  /** Brings the stored CA account in line with the configuration (contact) without creating one. */
  reconcileAccount?: () => Promise<unknown>;
  /** Seals again under the key in effect every row still under `letsEncrypt.atRestKeyPrevious` (the renewer core). */
  resealPreviousRows?: () => Promise<unknown>;
};
type FileMaterializerLike = {
  checkOnce: () => Promise<{ rotated: boolean; reason?: string; [k: string]: unknown }>;
};
type HostSpec = { commonName: string; altNames: string[]; challenge: string };
type DnsWriterLike = unknown;
type Http01StoreLike = unknown;

interface AcmeOrchestratorOpts {
  hostSpec: HostSpec;
  certRenewer: CertRenewerLike;
  fileMaterializer: FileMaterializerLike;
  dnsWriter: DnsWriterLike;
  http01Store?: Http01StoreLike;
  isRenewer?: boolean;
  renewBeforeDays?: number;
  renewIntervalMs?: number;
  initialRetryIntervalMs?: number;
  materializeIntervalMs?: number;
  atRestReminderMs?: number;
  log?: LogLine;
}

class AcmeOrchestrator {
  #certRenewer: CertRenewerLike;
  #fileMaterializer: FileMaterializerLike;
  #hostSpec: HostSpec;
  #isRenewer: boolean;
  #renewBeforeMs: number;
  #renewIntervalMs: number;
  #initialRetryIntervalMs: number;
  #materializeIntervalMs: number;
  #atRestReminderMs: number;
  /** When each row under neither at-rest key was last reported, by side (`materialize`, `renew`) and row. */
  #atRestReported = new Map<string, number>();
  #dnsWriter: DnsWriterLike;
  #http01Store: Http01StoreLike | undefined;
  #log: LogLine;
  #lastRefusalReason: string | null = null;
  #renewTimer: NodeJS.Timeout | null = null;
  #materializeTimer: NodeJS.Timeout | null = null;
  #currentRenewIntervalMs = 0;
  #renewInFlight = false;
  #issuing: Promise<unknown> | null = null;
  #stopped = false;
  // Counts the issuances started, so a tick can tell that one started (or ran
  // to its end) while it read the stored cert.
  #issuesStarted = 0;

  /**
   * @param opts.hostSpec           - output of deriveHostnames()
   * @param opts.certRenewer        - a CertRenewer instance
   * @param opts.fileMaterializer   - a FileMaterializer instance for hostSpec.commonName
   * @param opts.dnsWriter          - dnsWriter passed into certRenewer.renew()
   * @param [opts.http01Store]      - Http01ChallengeStore passed into certRenewer.renew(); required to renew with http-01
   * @param [opts.isRenewer=false] - if true, this core runs ACME; otherwise poll-only
   * @param [opts.renewBeforeDays=30]
   * @param [opts.renewIntervalMs=DAY_MS] - renew cadence once a cert is stored
   * @param [opts.initialRetryIntervalMs=60_000] - renew cadence while no cert is stored
   * @param [opts.materializeIntervalMs=60_000]
   * @param [opts.atRestReminderMs=3_600_000] - a row under neither at-rest key is reported again at most this often (per side: materialize, renew)
   * @param [opts.log]              - default: console.log with an `[acme] ` prefix
   */
  constructor ({
    hostSpec, certRenewer, fileMaterializer, dnsWriter, http01Store,
    isRenewer = false,
    renewBeforeDays = 30,
    renewIntervalMs = DEFAULT_RENEW_INTERVAL_MS,
    initialRetryIntervalMs = DEFAULT_INITIAL_RETRY_INTERVAL_MS,
    materializeIntervalMs = DEFAULT_MATERIALIZE_INTERVAL_MS,
    atRestReminderMs = DEFAULT_AT_REST_REMINDER_MS,
    log
  }: AcmeOrchestratorOpts = {} as AcmeOrchestratorOpts) {
    if (hostSpec == null) throw new Error('AcmeOrchestrator: hostSpec is required');
    if (certRenewer == null) throw new Error('AcmeOrchestrator: certRenewer is required');
    if (fileMaterializer == null) throw new Error('AcmeOrchestrator: fileMaterializer is required');
    if (dnsWriter == null) throw new Error('AcmeOrchestrator: dnsWriter is required');
    this.#certRenewer = certRenewer;
    this.#fileMaterializer = fileMaterializer;
    this.#hostSpec = hostSpec;
    this.#isRenewer = isRenewer;
    this.#renewBeforeMs = renewBeforeDays * DAY_MS;
    this.#renewIntervalMs = renewIntervalMs;
    this.#initialRetryIntervalMs = initialRetryIntervalMs;
    this.#materializeIntervalMs = materializeIntervalMs;
    this.#atRestReminderMs = atRestReminderMs;
    this.#dnsWriter = dnsWriter;
    this.#http01Store = http01Store;
    this.#log = log || ((msg: string) => console.log('[acme] ' + msg));
  }

  /**
   * Start the materialize timer and, on the renewer core, the renew timer;
   * runs one tick of each right away. Throws if already started.
   */
  start () {
    if (this.#renewTimer || this.#materializeTimer) {
      throw new Error('AcmeOrchestrator.start: already running');
    }
    this.#log(`starting (host=${this.#hostSpec.commonName} challenge=${this.#hostSpec.challenge} renewer=${this.#isRenewer})`);

    // HTTP-01 challenge requires an Http01ChallengeStore passed in by the
    // master process (which also runs the :80 challenge server reading
    // from it). If the operator selects http-01 (typically via
    // dnsLess.isActive=true) but the master didn't wire a store, the
    // ACME flow would silently hang at validation. Refuse loudly instead.
    if (this.#isRenewer && this.#hostSpec.challenge === 'http-01' && this.#http01Store == null) {
      const banner = '═'.repeat(70);
      this.#log(banner);
      this.#log('FATAL: HTTP-01 challenge selected but no Http01ChallengeStore wired.');
      this.#log(`host=${this.#hostSpec.commonName}`);
      this.#log('');
      this.#log('This is an internal wiring bug — the master process should have created');
      this.#log('the store + bound the challenge server on :80 before constructing the');
      this.#log('AcmeOrchestrator. Check bin/master.js letsEncrypt setup block.');
      this.#log(banner);
      // Do not start the renew loop; placeholder stays on :443.
    }

    // Always materialize: every core writes the current cert to disk.
    this.#materializeTimer = setInterval(() => {
      this.triggerMaterialize().catch(err => this.#logMaterializeError('materialize tick', err));
    }, this.#materializeIntervalMs);
    // Prime immediately so a freshly-booted core doesn't wait a minute
    // for its first cert write.
    this.triggerMaterialize().catch(err => this.#logMaterializeError('initial materialize', err));

    // Only start the renew loop if (renewer AND we have what we need for the
    // configured challenge type). http-01 needs the store; dns-01 needs the
    // writer (which is always present).
    const canRunHttp01 = this.#hostSpec.challenge !== 'http-01' || this.#http01Store != null;
    if (this.#isRenewer && canRunHttp01) {
      // Arm at the fast initial-retry cadence by default; triggerRenewCheck()
      // downshifts to renewIntervalMs the moment a stored cert is observed
      // (either because issuance just succeeded or because a previous boot
      // already obtained one).
      this.#armRenewTimer(this.#initialRetryIntervalMs);
      // The rows still under the previous at-rest key, then the CA account
      // (its contact follows letsEncrypt.email), through the single-flight:
      // a forced renew waits for them, a tick skips.
      const prepare = typeof this.#certRenewer.resealPreviousRows === 'function' || typeof this.#certRenewer.reconcileAccount === 'function';
      const first = prepare
        ? this.#withInFlight(() => this.#prepareRows()).then(() => this.triggerRenewCheck())
        : this.triggerRenewCheck();
      first.catch(err => this.#logRenewError('initial renew', err));
    }
  }

  /**
   * At the start of the renewer: every row still sealed under
   * `letsEncrypt.atRestKeyPrevious` sealed again under the key in effect,
   * whatever this core serves (a row of another hostname, the account of
   * another directory), then the CA account brought in line.
   */
  async #prepareRows () {
    if (typeof this.#certRenewer.resealPreviousRows === 'function') {
      try {
        await this.#certRenewer.resealPreviousRows();
      } catch (err) {
        this.#log('could not seal the rows under letsEncrypt.atRestKeyPrevious again (tried again at the next start): ' + (err instanceof Error ? err.message : String(err)));
      }
    }
    if (typeof this.#certRenewer.reconcileAccount === 'function') await this.#reconcileAccount();
  }

  async #reconcileAccount () {
    try {
      await this.#certRenewer.reconcileAccount!();
    } catch (err) {
      this.#log('could not check the CA account (tried again at the next issuance): ' + (err instanceof Error ? err.message : String(err)));
    }
  }

  /**
   * (Re)arm the renew timer at the given cadence: no-op if intervalMs
   * matches the active cadence, otherwise clears the current timer first.
   */
  #armRenewTimer (intervalMs: number) {
    if (this.#currentRenewIntervalMs === intervalMs && this.#renewTimer) return;
    if (this.#renewTimer) { clearInterval(this.#renewTimer); this.#renewTimer = null; }
    this.#renewTimer = setInterval(() => {
      this.triggerRenewCheck().catch(err => this.#logRenewError('renew tick', err));
    }, intervalMs);
    this.#currentRenewIntervalMs = intervalMs;
    if (intervalMs === this.#initialRetryIntervalMs) {
      this.#log(`renew tick cadence = ${Math.round(intervalMs / 1000)}s (initial retry; downshifts after first issuance)`);
    } else {
      this.#log(`renew tick cadence = ${Math.round(intervalMs / 3600000)}h (steady-state)`);
    }
  }

  // A follower core whose tick falls while the platform DB leader restarts
  // gets no answer (`503 leader not found`): expected, and the next tick heals it.
  #logMaterializeError (phase: string, err: unknown) {
    // A row under neither at-rest key: logged with the fix once; not again at every tick.
    if (isAtRestKeyError(err)) {
      this.#remindAtRestKey('materialize', phase, err);
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (isPlatformNoAnswer(err) || /\(503\).*leader not found/i.test(msg)) {
      this.#log(`${phase}: platform DB leader unavailable (restarting?), retrying on the next tick`);
      return;
    }
    this.#log(`${phase} error: ${msg}`);
  }

  // Verbose error logger for renew failures: prints the full error message
  // PLUS the most common causes for HTTP-01 / DNS-01 failures so the
  // operator doesn't have to grep through acme-client's terse "Could not
  // validate authorization" with no context.
  #logRenewError (phase: string, err: unknown) {
    if (isAtRestKeyError(err)) {
      this.#remindAtRestKey('renew', phase, err);
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    const banner = '─'.repeat(60);
    this.#log(banner);
    this.#log(`${phase} ERROR for host=${this.#hostSpec.commonName}`);
    this.#log(`challenge=${this.#hostSpec.challenge}`);
    this.#log(`message: ${msg}`);
    if (/authorization|invalid|validation|unauthorized/i.test(msg)) {
      if (this.#hostSpec.challenge === 'dns-01') {
        this.#log('Hint (DNS-01): the embedded DNS server must answer TXT queries for');
        this.#log(`  _acme-challenge.${this.#hostSpec.commonName} — check that NS records for`);
        this.#log('  the zone point at this host and 53 (UDP and TCP) is reachable from LE.');
      } else if (this.#hostSpec.challenge === 'http-01') {
        this.#log('Hint (HTTP-01): LE GETs http://' + this.#hostSpec.commonName + '/.well-known/acme-challenge/<token>');
        this.#log('  Ensure TCP/80 is published (-p 80:80) AND reachable from the public internet');
        this.#log('  (firewall / security group / NAT). For AWS: open inbound :80 to 0.0.0.0/0.');
      }
    }
    if (/rate ?limit|too many|429/i.test(msg)) {
      this.#log('Hint: LE production rate limit hit. Set letsEncrypt.staging=true temporarily,');
      this.#log('  fix the validation path, then flip staging=false once issuance succeeds.');
    }
    if (/timeout|ETIMEDOUT|ECONNREFUSED|ENOTFOUND/i.test(msg)) {
      this.#log('Hint: network reachability — verify the challenge endpoint is reachable from');
      this.#log('  the public internet (firewall, security group, NAT, DNS record).');
    }
    this.#log(banner);
    if (process.env.DEBUG) {
      this.#log(err instanceof Error && err.stack ? err.stack : '(no stack available)');
    }
  }

  /**
   * A row under neither at-rest key. CertRenewer logs it in full, with the
   * fix, the first time; this repeats a short line naming the row and the
   * fix at most once per `atRestReminderMs` for each side, so that a core
   * that no longer renews (or writes no certificate to its disk) does not go
   * silent: once a day on the renewer's daily check, once an hour while the
   * checks run every minute.
   */
  #remindAtRestKey (side: 'materialize' | 'renew', phase: string, err: AtRestKeyErrorLike) {
    const tag = side + '|' + (err.row ?? '');
    const now = Date.now();
    const last = this.#atRestReported.get(tag);
    if (last != null && now - last < this.#atRestReminderMs) return;
    this.#atRestReported.set(tag, now);
    if (last == null) return;
    const host = this.#hostSpec.commonName;
    const effect = side === 'renew'
      ? `no certificate is issued nor renewed for ${host}`
      : `the certificate of ${host} is not written to this core's disk`;
    this.#log(`ERROR: ${phase}: the ${err.kind ?? 'platform store'} row ${err.row ?? '(unknown)'} still opens neither under letsEncrypt.atRestKey ` +
      `nor under letsEncrypt.atRestKeyPrevious: ${effect}. Fix: ${err.fix ?? 'see `node bin/certificates.js status`'}.`);
  }

  /**
   * Clears the timers; a renew check that has not started its issuance yet
   * does nothing afterwards. An issuance in progress runs to its end
   * (`whenIdle`).
   */
  stop () {
    this.#stopped = true;
    if (this.#renewTimer) { clearInterval(this.#renewTimer); this.#renewTimer = null; }
    if (this.#materializeTimer) { clearInterval(this.#materializeTimer); this.#materializeTimer = null; }
  }

  /**
   * Resolves once no issuance (nor account check) is in progress on this
   * instance, whatever its outcome: what a rebuild waits for before the
   * challenge listener is released and the next orchestrator orders.
   */
  async whenIdle (): Promise<void> {
    while (this.#issuing != null) {
      try { await this.#issuing; } catch { /* its caller reports it */ }
    }
  }

  /**
   * True when this core runs the ACME renew loop. Read by the master's
   * `acme:force-renew` IPC handler, which replies `ok: false` on a
   * non-renewer core (the admin route then answers 400).
   */
  get isRenewer () {
    return this.#isRenewer;
  }

  /** The certificate name this core renews (the only `hostname` `forceRenew` takes). */
  get commonName () {
    return this.#hostSpec.commonName;
  }

  /**
   * Issue a new cert immediately, ignoring the stored cert's expiresAt.
   * Materializes the result on this core right away; other cores pick it
   * up on their next materialize tick.
   *
   * Use cases: admin-triggered rotation (key compromise, brand-new cert
   * testing, debugging). Throws when called on a non-renewer core.
   *
   * @param [hostname] - the core's primary hostname, the default. Another
   *   hostname is refused: its certificate would be read by nothing.
   */
  async forceRenew (hostname?: string) {
    if (!this.#isRenewer) {
      throw new Error('AcmeOrchestrator.forceRenew: not the certRenewer core');
    }
    const target = this.#hostSpec.commonName;
    if (hostname != null && hostname !== target) {
      throw new Error(`AcmeOrchestrator.forceRenew: "${hostname}" is not this platform's certificate name ("${target}"); omit the hostname`);
    }
    this.#log(`forceRenew: ${target} (skipping expiry check)`);
    // Through the same single-flight as the renew ticks: it waits for an
    // issuance in progress, and the ticks skip while it runs.
    return this.#withInFlight(() => this.#issue());
  }

  /**
   * One materialize tick: poll PlatformDB, write to disk if changed. Run by
   * the materialize timer, at start and after each issuance; public for tests.
   */
  async triggerMaterialize () {
    const result = await this.#fileMaterializer.checkOnce();
    if (result.rotated) {
      this.#log(`materialized ${this.#hostSpec.commonName}: ${result.reason}`);
    } else if (result.reason?.startsWith('validity-') && result.reason !== this.#lastRefusalReason) {
      // logged on change only: the tick runs every minute
      this.#log(`not materialized ${this.#hostSpec.commonName}: ${result.reason}`);
    }
    this.#lastRefusalReason = result.reason?.startsWith('validity-') ? result.reason : null;
    return result;
  }

  /**
   * One renewer tick: check the stored cert's expiresAt and renew if
   * it's within `renewBeforeDays`. Also issues the initial cert when
   * none is stored yet. No-op when this core is not the renewer.
   */
  async triggerRenewCheck ({ now = Date.now() } = {}) {
    if (!this.#isRenewer) return { skipped: true, reason: 'not-renewer' };
    if (this.#stopped) return { skipped: true, reason: 'stopped' };
    // Single-flight: the initial-retry cadence (60s) can fire a tick
    // while the immediate start()-side issuance is still walking the
    // LE order; without this guard two issuances run concurrently,
    // burning quota + producing confusing logs (success of one + a
    // stale error of the other on the same boot). The tick is cheap;
    // a no-op until the in-flight call settles is the right shape.
    if (this.#renewInFlight) return { skipped: true, reason: 'in-flight' };
    const hostname = this.#hostSpec.commonName;
    const issuesBefore = this.#issuesStarted;
    const stored = await this.#certRenewer.getCertificate(hostname);
    // A forced renew may have started during that read: the reading is then
    // stale and issuing on it would order the same names twice in a row.
    // Nothing interleaves between this test and the start in #withInFlight.
    if (this.#renewInFlight || this.#issuesStarted !== issuesBefore) {
      return { skipped: true, reason: 'in-flight' };
    }
    if (this.#stopped) return { skipped: true, reason: 'stopped' };

    if (stored == null) {
      this.#log(`no cert for ${hostname} — issuing initial`);
      return this.#withInFlight(() => this.#issue());
    }
    // A stored cert exists: the initial-retry cadence is no longer
    // helpful; downshift to the steady-state renew cadence.
    this.#armRenewTimer(this.#renewIntervalMs);
    const daysLeft = Math.round((stored.expiresAt - now) / DAY_MS);
    if (stored.expiresAt - now > this.#renewBeforeMs) {
      return { skipped: true, reason: 'not-yet-due', daysLeft };
    }
    this.#log(`${hostname} expires in ${daysLeft} day(s) — renewing`);
    return this.#withInFlight(() => this.#issue());
  }

  /**
   * Runs one issuance at a time: waits for the one in progress (whatever its
   * outcome), then runs `work` with `#renewInFlight` set.
   */
  async #withInFlight<T> (work: () => Promise<T>): Promise<T> {
    while (this.#issuing != null) {
      try { await this.#issuing; } catch { /* its caller reports it */ }
    }
    this.#issuesStarted++;
    const run = work();
    this.#issuing = run;
    this.#renewInFlight = true;
    try {
      return await run;
    } finally {
      this.#issuing = null;
      this.#renewInFlight = false;
    }
  }

  async #issue () {
    const result = await this.#certRenewer.renew({
      hostname: this.#hostSpec.commonName,
      altNames: this.#hostSpec.altNames,
      dnsWriter: this.#dnsWriter,
      http01Store: this.#http01Store,
      challengePriority: [this.#hostSpec.challenge]
    });
    this.#log(`issued ${result.hostname} (expires ${new Date(result.expiresAt).toISOString()})`);
    // Trigger an immediate materialize so the new cert lands on disk on
    // THIS core right away (other cores pick it up on their next tick).
    await this.triggerMaterialize();
    return { renewed: true, ...result };
  }
}

interface BuildOpts {
  config: { get: (key: string) => unknown };
  platformDB: unknown;
  atRestKey: unknown;
  atRestKeyPrevious?: Buffer | null;
  dnsServer?: unknown;
  http01Store?: unknown;
  onRotate?: (certPath: string, keyPath: string, hostname: string) => Promise<void> | void;
  acmeLib?: unknown;
  log?: LogLine;
}

/**
 * Build an AcmeOrchestrator from the runtime wiring `bin/master.js` has.
 * Saves the master process from knowing the construction order of
 * CertRenewer / FileMaterializer / PlatformDBDnsWriter. Reads the
 * `letsEncrypt.*` settings (email, staging, directoryUrl, renewBeforeDays,
 * tlsDir, certRenewer, onRotateScript) and `cluster.clockSkewSeconds`.
 * Throws when `config` is missing or the hostnames cannot be derived.
 *
 * @param opts.config             - @pryv/boiler config
 * @param opts.platformDB
 * @param opts.atRestKey          - 32-byte key (decoded `letsEncrypt.atRestKey`)
 * @param [opts.atRestKeyPrevious] - 32-byte key (decoded `letsEncrypt.atRestKeyPrevious`): the rows it opens are rewritten under `atRestKey` on the renewer core
 * @param [opts.dnsServer]       - when provided, the DNS-01 TXT writer forces an immediate refreshFromPlatform() after each PlatformDB write so LE validators see the challenge record without waiting for the DnsServer's periodic refresh tick. Without it, LE often times out on "No TXT records found".
 * @param [opts.http01Store]      - Http01ChallengeStore served by the master's port-80 challenge server
 * @param [opts.onRotate]         - called after each successful on-disk write (see FileMaterializer), before `onRotateScript`; its errors are logged
 * @param [opts.acmeLib]          - default: require('acme-client'); injectable for tests
 * @param [opts.log]
 */
function build (opts: BuildOpts = {} as BuildOpts) {
  const { config, platformDB, atRestKey, atRestKeyPrevious = null, dnsServer, http01Store, onRotate, acmeLib, log } = opts;
  if (config == null) throw new Error('AcmeOrchestrator.build: config is required');

  const hostSpec = deriveHostnames(config);
  // Optional ACME contact: unset (or the REPLACE ME placeholder) registers the account without one
  const configuredEmail = config.get('letsEncrypt:email');
  const email = typeof configuredEmail === 'string' && configuredEmail !== '' && configuredEmail !== 'REPLACE ME'
    ? configuredEmail
    : null;
  const renewBeforeDays = (config.get('letsEncrypt:renewBeforeDays') ?? 30) as number;
  const tlsDir = (config.get('letsEncrypt:tlsDir') || 'var-pryv/tls') as string;
  const isRenewer = !!config.get('letsEncrypt:certRenewer');
  const onRotateScript = (config.get('letsEncrypt:onRotateScript') || null) as string | null;
  const directoryUrl = directoryUrlFromConfig(config);

  const clockSkewSeconds = clockSkewSecondsFromConfig(config.get('cluster:clockSkewSeconds'));

  // Only the renewer core writes the rows: it is the one that rewrites a row
  // found under the previous key; the others read it until then.
  const certRenewer = new CertRenewer({
    platformDB, atRestKey, atRestKeyPrevious, writer: isRenewer, email, directoryUrl, acmeLib, log
  });

  const fileMaterializer = new FileMaterializer({
    certRenewer,
    tlsDir,
    hostname: hostSpec.commonName,
    validateCert: clockSkewSeconds > 0
      ? (pem: string) => checkValidityWindow(pem, { skewMs: clockSkewSeconds * 1000 })
      : () => ({ ok: true }),
    onRotate: async (certPath: string, keyPath: string, hostname: string) => {
      if (typeof onRotate === 'function') {
        try { await onRotate(certPath, keyPath, hostname); } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          (log || console.log)('[acme] onRotate (caller) failed: ' + message);
        }
      }
      if (onRotateScript) {
        try {
          const r = await runRotateScript({ scriptPath: onRotateScript, hostname, certPath, keyPath });
          (log || console.log)(`[acme] onRotateScript ${onRotateScript} exit=${r.exitCode}`);
          if (r.stderr) (log || console.log)('[acme] onRotateScript stderr: ' + r.stderr.trim());
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          (log || console.log)('[acme] onRotateScript spawn failed: ' + message);
        }
      }
    },
    log
  });

  const dnsWriter = new PlatformDBDnsWriter({ platformDB, dnsServer, waitForPropagation: propagationWaiterFor(config, log) });

  return new AcmeOrchestrator({
    hostSpec,
    certRenewer,
    fileMaterializer,
    dnsWriter,
    http01Store,
    isRenewer,
    renewBeforeDays,
    log
  });
}

/**
 * The ACME directory in use: `letsEncrypt.directoryUrl`, else Let's
 * Encrypt's staging directory when `letsEncrypt.staging` is on, else its
 * production directory.
 */
function directoryUrlFromConfig (config: { get (key: string): unknown }): string {
  return (config.get('letsEncrypt:directoryUrl') ||
    (config.get('letsEncrypt:staging')
      ? 'https://acme-staging-v02.api.letsencrypt.org/directory'
      : 'https://acme-v02.api.letsencrypt.org/directory')) as string;
}

export { AcmeOrchestrator, build, directoryUrlFromConfig, DAY_MS };
