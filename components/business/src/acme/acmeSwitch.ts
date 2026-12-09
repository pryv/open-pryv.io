/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The master's certificate orchestrator follows the Let's Encrypt settings
 * it is built from (`letsEncrypt.enabled`, `email`, `renewBeforeDays`,
 * `staging`), whether they come from the files or from the platform store:
 * `apply()` runs at the master's start and after each load of the platform
 * configuration (`platformConfig/master.ts` `onLoad`). When the settings
 * differ from the ones last applied, the running orchestrator is stopped and,
 * while `enabled` is true, a new one is started with the new settings. So
 * turning certificates on or off, or changing how they are obtained, needs no
 * restart of the service.
 *
 * Changes are applied one at a time. A rebuild or a turn-off waits (up to
 * `idleWaitMs`) for an issuance in progress before it releases the http-01
 * challenge listener, so the next orchestrator does not order while the
 * previous one still does. A start that fails is logged; it is tried again at
 * the next change of the settings or at a restart, not at every load. After
 * `stop()` (shutdown, which does not wait), `apply()` does nothing.
 */

type ConfigReader = { get: (key: string) => unknown };

export type AcmeSettings = { enabled: boolean; email: unknown; renewBeforeDays: unknown; staging: boolean };

export type AcmeRunning<O> = {
  orchestrator: O & { stop: () => void; whenIdle?: () => Promise<void> };
  /** Releases what the start took besides the orchestrator (the http-01 challenge listener). */
  close?: () => Promise<void>;
};

export type AcmeSwitch<O> = {
  apply: () => Promise<void>;
  current: () => O | null;
  stop: () => Promise<void>;
};

/** How long a stop waits for an issuance in progress by default (an order's polling of the CA included). */
export const DEFAULT_IDLE_WAIT_MS = 5 * 60 * 1000;

/** The settings the orchestrator is built from, as the configuration gives them now. */
export function acmeSettings (config: ConfigReader): AcmeSettings {
  return {
    enabled: config.get('letsEncrypt:enabled') === true,
    email: config.get('letsEncrypt:email') ?? null,
    renewBeforeDays: config.get('letsEncrypt:renewBeforeDays') ?? null,
    staging: config.get('letsEncrypt:staging') === true
  };
}

const RETRY_HINT = 'a change of the Let\'s Encrypt settings or a restart of the service tries again';

export function createAcmeSwitch<O> ({ config, start, log, idleWaitMs = DEFAULT_IDLE_WAIT_MS }: {
  config: ConfigReader;
  start: () => Promise<AcmeRunning<O> | null>;
  log: (msg: string) => void;
  idleWaitMs?: number;
}): AcmeSwitch<O> {
  let applied: string | null = null;
  let running: AcmeRunning<O> | null = null;
  let stopped = false;
  let chain: Promise<void> = Promise.resolve();

  /** Waits for the orchestrator's issuance in progress, at most `idleWaitMs`. */
  async function idle (orchestrator: AcmeRunning<O>['orchestrator']): Promise<void> {
    if (typeof orchestrator.whenIdle !== 'function') return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), idleWaitMs); });
    try {
      const outcome = await Promise.race([orchestrator.whenIdle().then(() => 'idle' as const), timeout]);
      if (outcome === 'timeout') log(`[acme] an issuance still runs after ${Math.round(idleWaitMs / 1000)} s: releasing the challenge listener anyway`);
    } finally {
      clearTimeout(timer);
    }
  }

  async function release ({ wait }: { wait: boolean }): Promise<void> {
    const was = running;
    running = null;
    if (was == null) return;
    try {
      was.orchestrator.stop();
      if (wait) await idle(was.orchestrator);
      if (was.close != null) await was.close();
    } catch (err) {
      log('[acme] stopping the certificate orchestrator failed: ' + (err as Error).message);
    }
  }

  async function applyNow (): Promise<void> {
    if (stopped) return;
    const settings = acmeSettings(config);
    const key = JSON.stringify(settings);
    if (key === applied) return;
    const first = applied == null;
    applied = key;
    if (running != null) {
      await release({ wait: true });
      log(settings.enabled
        ? '[acme] Let\'s Encrypt settings changed: certificate orchestrator stopped, starting it again with the new settings'
        : '[acme] Let\'s Encrypt turned off: certificate orchestrator stopped');
    } else if (!first && settings.enabled) {
      log('[acme] Let\'s Encrypt turned on: starting the certificate orchestrator');
    }
    if (!settings.enabled || stopped) return;
    try {
      running = await start();
    } catch (err) {
      running = null;
      log('[acme] starting the certificate orchestrator failed: ' + (err as Error).message);
    }
    if (running == null) log('[acme] the certificate orchestrator is not running: ' + RETRY_HINT);
  }

  return {
    apply () {
      chain = chain.then(applyNow).catch((err: Error) => log('[acme] applying the Let\'s Encrypt settings failed: ' + err.message));
      return chain;
    },
    current () {
      return running?.orchestrator ?? null;
    },
    stop () {
      stopped = true;
      // Shutdown: an issuance in progress ends with the process.
      chain = chain.then(() => release({ wait: false }));
      return chain;
    }
  };
}
