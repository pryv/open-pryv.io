/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createAcmeSwitch } from './acmeSwitch.ts';
import type { AcmeRunning, AcmeSwitch } from './acmeSwitch.ts';
import { build as buildOrchestrator } from './AcmeOrchestrator.ts';
import { ensure as ensureSelfSignedPlaceholder } from './selfSignedPlaceholder.ts';
import { Http01ChallengeStore } from './Http01ChallengeStore.ts';
import { createHttp01Server } from './Http01Server.ts';
import { http01ListenerNeeded } from './deriveHostnames.ts';
import { atRestKeyPreviousOf } from './atRestKeys.ts';

/**
 * The master's Let's Encrypt orchestrator, as `bin/master.js` runs it:
 *
 * - `createMasterAcmeStart` gives the start the switch calls: the
 *   placeholder certificate, the http-01 challenge listener on :80 when the
 *   challenge is http-01 (released when the switch stops the orchestrator),
 *   then the orchestrator itself. It answers null (logged) when it cannot
 *   start; it never throws.
 * - `wireMasterAcme` builds the switch, applies the settings once and again
 *   after each load of the platform configuration in the master (`onLoad`),
 *   and answers the switch with a stop that removes the hook first.
 *
 * On every core the orchestrator writes the stored certificate to disk; on
 * the core with `letsEncrypt.certRenewer: true` it also issues and renews.
 */

type LogLine = (msg: string) => void;
type ConfigReader = { get: (key: string) => unknown };

export type MasterOrchestrator = {
  start: () => void;
  stop: () => void;
  whenIdle?: () => Promise<void>;
  isRenewer?: boolean;
  forceRenew?: (hostname?: string) => Promise<unknown>;
};

type Http01Listener = { listenAsync: () => Promise<unknown>; closeAsync: () => Promise<void> };

export type MasterAcmeRunning = AcmeRunning<MasterOrchestrator> & { listener: Http01Listener | null };

export type MasterAcmeStartOptions = {
  /** The master's configuration (what the placeholder certificate also reads). */
  config: NonNullable<NonNullable<Parameters<typeof ensureSelfSignedPlaceholder>[0]>['config']>;
  log: LogLine;
  /** Why the orchestrator must not start at all (the dns-active bootstrap failure), or null. */
  blockedBy?: string | null;
  /** The platform DB the orchestrator stores the account and certificates in. */
  platformDB: () => Promise<unknown>;
  dnsServer?: unknown;
  /** After each rotated certificate written to disk (the master mirrors it and tells its workers). */
  onRotate?: (certPath: string, keyPath: string, hostname: string) => Promise<void> | void;
  /** Port and address of the http-01 challenge listener (80, all interfaces). */
  http01Port?: number;
  http01Host?: string;
  /** Default: `AcmeOrchestrator.build` (injectable for tests). */
  build?: (opts: Parameters<typeof buildOrchestrator>[0]) => MasterOrchestrator;
  /** Default: `selfSignedPlaceholder.ensure` (injectable for tests). */
  ensurePlaceholder?: typeof ensureSelfSignedPlaceholder;
};

/** The decoded `letsEncrypt.atRestKey`; throws with the operator's fix when unusable. */
function atRestKeyOf (config: ConfigReader): Buffer {
  const atRestKeyB64 = config.get('letsEncrypt:atRestKey');
  if (typeof atRestKeyB64 !== 'string' || atRestKeyB64 === '' || atRestKeyB64 === 'REPLACE ME') {
    throw new Error('letsEncrypt.atRestKey is required when letsEncrypt.enabled=true (generate with `node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"`)');
  }
  const atRestKey = Buffer.from(atRestKeyB64, 'base64');
  if (atRestKey.length !== 32) {
    throw new Error(`letsEncrypt.atRestKey must decode to 32 bytes; got ${atRestKey.length}`);
  }
  return atRestKey;
}

export function createMasterAcmeStart (opts: MasterAcmeStartOptions): () => Promise<MasterAcmeRunning | null> {
  const { config, log, blockedBy = null, platformDB, dnsServer, onRotate, http01Port = 80, http01Host = '0.0.0.0' } = opts;
  return async function startAcme () {
    if (blockedBy) {
      log('[acme] skipping orchestrator start: the dns-active bootstrap FATAL above means DNS-01 cannot succeed.');
      return null;
    }
    // First-boot race: workers do `fs.readFileSync(http.ssl.keyFile)` at
    // boot. If ACME hasn't issued yet, that ENOENTs and the cluster
    // restart-loops. Pre-stage a 1-day self-signed cert at the configured
    // paths so workers can boot HTTPS; the real cert hot-swaps via
    // setSecureContext when ACME completes.
    try {
      const ensurePlaceholder = opts.ensurePlaceholder ?? ensureSelfSignedPlaceholder;
      const placeholder = ensurePlaceholder({ config, log });
      if (placeholder.written) {
        log(`[acme] placeholder cert in place at ${placeholder.certFile}`);
      } else if (placeholder.restored) {
        log(`[acme] real LE cert restored at ${placeholder.certFile} from ${placeholder.source}`);
      }
    } catch (err) {
      log('[acme] placeholder cert generation FAILED: ' + (err as Error).message + ' (workers may crash on first boot until ACME completes)');
    }
    let http01Server: Http01Listener | null = null;
    try {
      const atRestKey = atRestKeyOf(config);
      // During a rotation: the former key, for the rows still sealed under it.
      const atRestKeyPrevious = atRestKeyPreviousOf((key) => config.get(key), atRestKey);
      if (atRestKeyPrevious != null) {
        log('[acme] letsEncrypt.atRestKeyPrevious is set: rows sealed under it are read, and rewritten under letsEncrypt.atRestKey by the certRenewer core');
      }
      const db = await platformDB();

      // HTTP-01 challenge support: when the topology resolves to http-01
      // (typically `dnsLess.isActive: true`), bind a tiny HTTP server on :80
      // that serves /.well-known/acme-challenge/<token> from an in-memory
      // store, which the renewer writes into. DNS-01 mode leaves :80 unbound,
      // so a reverse proxy can hold it whatever the start order.
      const http01Store = new Http01ChallengeStore();
      if (http01ListenerNeeded(config)) {
        try {
          const server = createHttp01Server({ store: http01Store, port: http01Port, host: http01Host, log: (m: string) => log('[acme] ' + m) });
          http01Server = server;
          const address = await server.listenAsync();
          log(`[acme] http-01 challenge server listening on :${address?.port ?? http01Port}`);
        } catch (err) {
          http01Server = null;
          log(`[acme] http-01 server failed to bind :${http01Port}: ` + (err as Error).message);
          log(`[acme]   (http-01 challenges will fail until port ${http01Port} is free for this process)`);
        }
      } else {
        log('[acme] dns-01 challenge: port 80 not bound (no http-01 challenge server needed)');
      }

      const build = opts.build ?? buildOrchestrator;
      const orchestrator = build({
        config,
        platformDB: db,
        atRestKey,
        atRestKeyPrevious,
        dnsServer,
        http01Store,
        onRotate,
        log: (m: string) => log(m.startsWith('[acme]') ? m : '[acme] ' + m)
      });
      orchestrator.start();
      log('Let\'s Encrypt orchestrator started');
      const listener = http01Server;
      return { orchestrator, listener, close: listener == null ? undefined : () => listener.closeAsync() };
    } catch (err) {
      log('Let\'s Encrypt orchestrator FAILED to start: ' + (err as Error).message);
      if (http01Server != null) await http01Server.closeAsync().catch(() => {});
      // Not fatal: an operator fixes the letsEncrypt settings without a restart.
      return null;
    }
  };
}

export async function wireMasterAcme ({ config, start, log, onLoad, idleWaitMs }: {
  config: ConfigReader;
  start: () => Promise<AcmeRunning<MasterOrchestrator> | null>;
  log: LogLine;
  /** The master's reload hooks (`MasterPlatformConfig.onLoad`); answers the removal. */
  onLoad: (hook: () => unknown) => () => void;
  idleWaitMs?: number;
}): Promise<{ acmeSwitch: AcmeSwitch<MasterOrchestrator>; stop: () => Promise<void> }> {
  const acmeSwitch = createAcmeSwitch<MasterOrchestrator>({ config, start, log, ...(idleWaitMs != null ? { idleWaitMs } : {}) });
  await acmeSwitch.apply();
  // Reload hooks of what the master owns: after each load of the platform
  // configuration (a check, or a change relayed from a worker).
  const removeHook = onLoad(() => acmeSwitch.apply());
  return {
    acmeSwitch,
    async stop () {
      removeHook();
      await acmeSwitch.stop();
    }
  };
}
