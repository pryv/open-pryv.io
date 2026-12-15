/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { getLogger, isStoreScope } from '@pryv/boiler';
import { hostedSiteNames } from '../hostedSites.ts';
import { onScopeLoaded } from './index.ts';

/**
 * Where this core's hosted sites and adapter routes come from, for the
 * readers that treat a row of the platform store apart from the files: the
 * boot checks (a site or route of the files that cannot be served stops the
 * boot, one that only a row gives is left out, logged), and the hosted
 * sites' ingress (an upstream a row gives is fetched through the guarded
 * lookup). See siteRows.ts.
 */

type SourceReader = {
  getLocal?: (key: string) => unknown;
  getScopeAndValue?: (key: string) => { scope: string; value: unknown } | null;
};

/**
 * The names among `names` (of `root`: `hostedSites` or `adapterRoutes`)
 * that this core's own values do not hold: a row of the platform store (or
 * the boot cache) alone gives them. Empty for a reader without `getLocal`.
 */
export function storeOnlyNames (config: SourceReader, root: 'hostedSites' | 'adapterRoutes', names: Iterable<string>): Set<string> {
  const getLocal = config.getLocal;
  if (typeof getLocal !== 'function') return new Set();
  return new Set([...names].filter((name) => getLocal.call(config, root + ':' + name) === undefined));
}

/**
 * The hosted sites among `names` whose upstream (`proxy`) a row of the
 * platform store (or the boot cache) gives: the ingress fetches them through
 * the guarded lookup.
 */
export function storeProxyNames (config: SourceReader, names: Iterable<string>): Set<string> {
  const scopeOf = config.getScopeAndValue;
  if (typeof scopeOf !== 'function') return new Set();
  return new Set([...names].filter((name) => {
    const found = scopeOf.call(config, 'hostedSites:' + name + ':proxy');
    return found != null && isStoreScope(found.scope);
  }));
}

type Republisher = {
  coreId: string;
  getCoreInfo: (coreId: string) => Promise<{ sites?: unknown } | null>;
  registerSelf: () => Promise<void>;
};

/**
 * Follows the hosted site names when a row of the platform store changes
 * them: after each load of the configuration scope in this process, reads
 * this core's core-info row as stored and writes it again
 * (`registerSelf`) when its `sites` differ from the names this process now
 * reads, so the embedded DNS of every core answers a new site name with this
 * core and every core reserves it as a username. The API workers serve a
 * new site after their restart (the key's `appliesAt`). Called by the
 * process that registers the core for good (the master); one check at a
 * time. Answers the removal of the listener.
 */
export function followHostedSiteNames (platform: Republisher, config: { get: (key: string) => unknown }): () => void {
  const logger = getLogger('hosted-sites');
  let running: Promise<void> | null = null;
  return onScopeLoaded(() => {
    if (running != null) return;
    const names = hostedSiteNames(config).sort();
    running = (async () => {
      const info = await platform.getCoreInfo(platform.coreId);
      // No row: the core was removed from the platform meanwhile, not this listener's to undo.
      if (info == null) return;
      const stored = Array.isArray(info.sites) ? info.sites.map(String).sort() : [];
      if (JSON.stringify(stored) === JSON.stringify(names)) return;
      await platform.registerSelf();
      logger.info(`[hosted-sites] the site names of this core are now ${JSON.stringify(names)} (its core-info row held ${JSON.stringify(stored)}): the row is written again`);
    })()
      .catch((err: Error) => logger.warn('[hosted-sites] the core-info row was not checked or written again (the next load retries): ' + err.message))
      .finally(() => { running = null; });
    return running;
  });
}
