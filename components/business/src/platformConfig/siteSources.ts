/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getLogger } from '@pryv/boiler';
import { describeHostedSites, hostedSitesInputFromConfig, hostedSiteNames, rowSiteNames, advertisesSiteNames, withholdSiteNames } from '../hostedSites.ts';
import type { HostedSite } from '../hostedSites.ts';
import { onScopeLoaded } from './index.ts';

/**
 * Where this core's hosted sites come from, for the readers that treat a
 * site of a row of the platform store apart from the files' sites: the boot
 * checks (a site of the files that cannot be served stops the boot, one that
 * only a row gives is left out, logged), and the hosted sites' ingress (an
 * upstream a row gives is fetched through the guarded lookup). A row only
 * adds sites (siteRows.ts): every site this core serves is either the files'
 * or a row's. See siteRows.ts.
 */

type SitesConfig = { get: (key: string) => unknown; getLocal?: (key: string) => unknown };

/**
 * This core's hosted sites (throws one Error listing every problem, as
 * `parseHostedSites`) and, among them, those its own values do not give as
 * they are (`rowOnly`): the sites a row of the platform store (or the boot
 * cache) gives. Decided by value, from one read of the configuration (no
 * await between the reads): a site is the files' only when this core's own
 * values give the very same site; anything else, a reader without
 * `getLocal` included, counts as a row's (fail-closed: its upstream is
 * fetched through the guarded lookup).
 */
export function hostedSitesBySource (config: SitesConfig): { sites: Map<string, HostedSite>; rowOnly: Set<string> } {
  const input = hostedSitesInputFromConfig(config);
  const { sites, problems } = describeHostedSites(input);
  if (problems.length > 0) throw new Error('Invalid hostedSites configuration: ' + problems.join('; '));
  const own = typeof config.getLocal === 'function'
    ? describeHostedSites({ ...input, hostedSites: config.getLocal('hostedSites') }).sites
    : new Map<string, HostedSite>();
  const rowOnly = new Set([...sites].filter(([name, site]) => !isDeepStrictEqual(site, own.get(name))).map(([name]) => name));
  return { sites, rowOnly };
}

type UsersLookup = { usernameExistsOnPlatform: (username: string) => Promise<boolean> };
type CoresLookup = { getAllCoreInfos: () => Promise<Array<{ id?: string }>> };

/**
 * Boot check for static sites: the folder must exist and hold `index.html`.
 * Returns one message per failing site (empty when all are servable).
 */
export function checkStaticSiteFolders (sites: Map<string, HostedSite>): string[] {
  const problems: string[] = [];
  for (const site of sites.values()) {
    if (site.kind !== 'static') continue;
    let ok = false;
    try { ok = fs.statSync(path.join(site.root, 'index.html')).isFile(); } catch { ok = false; }
    if (!ok) problems.push(`hostedSites.${site.name}.static: ${site.root} does not exist or holds no index.html`);
  }
  return problems;
}

/**
 * Every boot check a hosted site needs: servable folders, no core of the
 * platform whose id is a site name (the site would take over
 * `<coreId>.<domain>`), and no existing user holding a site name (it would
 * take over that user's subdomain). Returns one message per problem (empty
 * when the core may start).
 */
export async function checkHostedSitesAtBoot (sites: Map<string, HostedSite>, usersRepository: UsersLookup, platform: CoresLookup): Promise<string[]> {
  const problems = checkStaticSiteFolders(sites);
  const coreIds = new Set((await platform.getAllCoreInfos()).map((core) => String(core.id ?? '').toLowerCase()));
  for (const name of sites.keys()) {
    if (coreIds.has(name)) {
      problems.push(`hostedSites.${name}: "${name}" is the id of a core of this platform; pick another site name`);
    }
  }
  for (const name of sites.keys()) {
    if (await usersRepository.usernameExistsOnPlatform(name)) {
      problems.push(`hostedSites.${name}: a user named "${name}" already exists; rename that user or pick another site name`);
    }
  }
  return problems;
}

/**
 * The boot checks of `checkHostedSitesAtBoot` with the sites only a row of
 * the platform store gives (`storeOnly`) judged one by one: such a site that
 * fails them is left out on this core (`dropped`, with its problems), never
 * stops the boot; the problems of the files' sites do (`problems`).
 */
export async function checkHostedSitesWithRows (
  sites: Map<string, HostedSite>, storeOnly: ReadonlySet<string>, usersRepository: UsersLookup, platform: CoresLookup
): Promise<{ problems: string[]; dropped: Map<string, string[]> }> {
  const own = new Map([...sites].filter(([name]) => !storeOnly.has(name)));
  const problems = own.size > 0 ? await checkHostedSitesAtBoot(own, usersRepository, platform) : [];
  const dropped = new Map<string, string[]>();
  for (const [name, site] of sites) {
    if (!storeOnly.has(name)) continue;
    const siteProblems = await checkHostedSitesAtBoot(new Map([[name, site]]), usersRepository, platform);
    if (siteProblems.length > 0) dropped.set(name, siteProblems);
  }
  return { problems, dropped };
}

/**
 * The hosted sites this core serves, from one read of the configuration
 * (`hostedSitesBySource`: which site a row of the platform store gives is
 * decided by value, in the same read as the sites): the boot checks run on
 * each (`checkHostedSitesWithRows`). `problems`: those of the files' sites
 * (the caller stops the boot); `dropped`: the sites only a row gives that
 * fail them, left out of `sites` (the caller withholds their names);
 * `guardedSites`: the row sites served, fetched through the guarded lookup.
 * Used by the master and the API workers, by the master after each load,
 * and by the HFS and previews workers (`withholdUnservedSiteNames`).
 */
export async function hostedSitesToServe (
  config: SitesConfig, usersRepository: UsersLookup, platform: CoresLookup
): Promise<{ sites: Map<string, HostedSite>; guardedSites: Set<string>; problems: string[]; dropped: Map<string, string[]> }> {
  const { sites, rowOnly } = hostedSitesBySource(config);
  if (sites.size === 0) return { sites, guardedSites: new Set(), problems: [], dropped: new Map() };
  const { problems, dropped } = await checkHostedSitesWithRows(sites, rowOnly, usersRepository, platform);
  for (const name of dropped.keys()) sites.delete(name);
  const guardedSites = new Set([...rowOnly].filter((name) => sites.has(name)));
  return { sites, guardedSites, problems, dropped };
}

/**
 * For a process that serves no site but reads their names (the HFS and
 * previews workers: their username-rewriters skip a site name): runs the
 * judgement of `hostedSitesToServe` and withholds the names it drops
 * (`withholdSiteNames`), so the rewriter gives such a host to the account
 * that holds it, as the API workers do. Fails closed toward the account:
 * when the checks cannot run, every site a row gives is withheld (the
 * rewriter reads its host as an account's; this process serves no site
 * anyway). `deps` is only called when a row gives a site. Answers the
 * withheld names.
 */
export async function withholdUnservedSiteNames (
  config: SitesConfig,
  deps: () => Promise<{ usersRepository: UsersLookup; platform: CoresLookup }>,
  logger: { warn: (msg: string) => void } = getLogger('hosted-sites')
): Promise<string[]> {
  const rows = rowSiteNames(config);
  let withheld: string[] = [];
  if (rows.size > 0) {
    try {
      const { usersRepository, platform } = await deps();
      withheld = [...(await hostedSitesToServe(config, usersRepository, platform)).dropped.keys()];
    } catch (err) {
      withheld = [...rows];
      logger.warn('[hosted-sites] the sites of the platform store were not checked here, their names are read as accounts\' hosts: ' + (err as Error).message);
    }
  }
  // For the username-rewriters only: never what this core advertises (a fail-closed judgement would drop every row site).
  withholdSiteNames(withheld, { advertise: false });
  return withheld;
}

type Republisher = {
  coreId: string;
  getCoreInfo: (coreId: string) => Promise<{ sites?: unknown } | null>;
  registerSelf: () => Promise<void>;
  /** Reads the names of every core again (this process's own included). */
  refreshPlatformNames?: () => Promise<void>;
};

/**
 * Reads this core's core-info row as stored and writes it again
 * (`registerSelf`, then the names of every core read again) when its `sites`
 * differ from the names this process reads (`hostedSiteNames`: the withheld
 * ones left out). For a process whose judgement decides what the core
 * advertises (the master's follower, an API worker after its checks): a
 * stale name (a site removed from the files, a deleted row) leaves the row
 * even without a master. No row (the core removed from the platform
 * meanwhile): nothing written. Answers what was written, or null.
 */
export async function republishSiteNames (platform: Republisher, config: { get: (key: string) => unknown }): Promise<{ names: string[]; stored: string[] } | null> {
  const names = hostedSiteNames(config).sort();
  const info = await platform.getCoreInfo(platform.coreId);
  if (info == null) return null;
  const stored = Array.isArray(info.sites) ? info.sites.map(String).sort() : [];
  if (JSON.stringify(stored) === JSON.stringify(names)) return null;
  await platform.registerSelf();
  if (typeof platform.refreshPlatformNames === 'function') await platform.refreshPlatformNames();
  return { names, stored };
}

type FollowOptions = {
  /**
   * The site names this core does not serve, judged again after each load
   * (the boot checks of the sites a row gives): this process withholds them
   * (`withholdSiteNames`) before it compares the names. Not given: the
   * names withheld so far stay (none when this process has not judged
   * them: it writes its names as they are).
   */
  withheld?: () => Promise<Iterable<string>>;
};

/**
 * Follows the hosted site names when a row of the platform store changes
 * them: after each load of the configuration scope in this process, judges
 * the withheld names again (`opts.withheld`), reads this core's core-info row
 * as stored and writes it again (`registerSelf`) when its `sites` differ
 * from the names this process now reads (`hostedSiteNames`: the withheld
 * ones left out), so the embedded DNS of every core answers a new site name
 * with this core and every core reserves it as a username, and a name this
 * core does not serve is not advertised. The API workers serve a new site
 * after their restart (the key's `appliesAt`). Called by the process that
 * registers the core for good (the master); one check at a time, and a load
 * that lands during a check runs one more once it ends. Answers the removal
 * of the listener.
 */
export function followHostedSiteNames (platform: Republisher, config: { get: (key: string) => unknown }, opts: FollowOptions = {}): () => void {
  const logger = getLogger('hosted-sites');
  let running: Promise<void> | null = null;
  let again = false;

  async function check (): Promise<void> {
    if (opts.withheld != null) withholdSiteNames(await opts.withheld());
    else if (!advertisesSiteNames()) withholdSiteNames([]);
    const out = await republishSiteNames(platform, config);
    if (out != null) logger.info(`[hosted-sites] the site names of this core are now ${JSON.stringify(out.names)} (its core-info row held ${JSON.stringify(out.stored)}): the row is written again`);
  }

  return onScopeLoaded(() => {
    if (running != null) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        try {
          await check();
        } catch (err) {
          logger.warn('[hosted-sites] the core-info row was not checked or written again (the next load retries): ' + (err as Error).message);
        }
      } while (again);
    })().finally(() => { running = null; });
    return running;
  });
}
