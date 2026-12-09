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
 * Changes are applied one at a time. A start that fails is logged by `start`
 * (which answers null); it is tried again at the next change of the settings,
 * not at every load.
 */

type ConfigReader = { get: (key: string) => unknown };

export type AcmeSettings = { enabled: boolean; email: unknown; renewBeforeDays: unknown; staging: boolean };

export type AcmeRunning<O> = {
  orchestrator: O & { stop: () => void };
  /** Releases what the start took besides the orchestrator (the http-01 challenge listener). */
  close?: () => Promise<void>;
};

export type AcmeSwitch<O> = {
  apply: () => Promise<void>;
  current: () => O | null;
  stop: () => Promise<void>;
};

/** The settings the orchestrator is built from, as the configuration gives them now. */
export function acmeSettings (config: ConfigReader): AcmeSettings {
  return {
    enabled: config.get('letsEncrypt:enabled') === true,
    email: config.get('letsEncrypt:email') ?? null,
    renewBeforeDays: config.get('letsEncrypt:renewBeforeDays') ?? null,
    staging: config.get('letsEncrypt:staging') === true
  };
}

export function createAcmeSwitch<O> ({ config, start, log }: {
  config: ConfigReader;
  start: () => Promise<AcmeRunning<O> | null>;
  log: (msg: string) => void;
}): AcmeSwitch<O> {
  let applied: string | null = null;
  let running: AcmeRunning<O> | null = null;
  let chain: Promise<void> = Promise.resolve();

  async function release (): Promise<void> {
    const was = running;
    running = null;
    if (was == null) return;
    try {
      was.orchestrator.stop();
      if (was.close != null) await was.close();
    } catch (err) {
      log('[acme] stopping the certificate orchestrator failed: ' + (err as Error).message);
    }
  }

  async function applyNow (): Promise<void> {
    const settings = acmeSettings(config);
    const key = JSON.stringify(settings);
    if (key === applied) return;
    const first = applied == null;
    applied = key;
    if (running != null) {
      await release();
      log(settings.enabled
        ? '[acme] Let\'s Encrypt settings changed: certificate orchestrator stopped, starting it again with the new settings'
        : '[acme] Let\'s Encrypt turned off: certificate orchestrator stopped');
    } else if (!first && settings.enabled) {
      log('[acme] Let\'s Encrypt turned on: starting the certificate orchestrator');
    }
    if (!settings.enabled) return;
    running = await start();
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
      chain = chain.then(release);
      return chain;
    }
  };
}
