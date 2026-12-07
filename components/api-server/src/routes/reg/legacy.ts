/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { Request, Response, NextFunction, Application as ExpressApp } from 'express';

const require = createRequire(import.meta.url);
/**
 * Legacy service-register routes preserved for backward compatibility.
 * These map onto the platform (PlatformDB) and the users repository. Paths
 * below are written as the register host serves them; they are mounted
 * under `/reg`.
 */

const errors = require('errors').factory;
const { isAdminKeyInFullScope } = require('middleware/src/isAdminKey.ts');
const { lockdownRefusal } = require('business/src/admin/lockdown.ts');
const { clientIp } = require('middleware/src/clientIp.ts');
const { redactUrl } = require('utils/src/redactUrl.ts');
const { coreIdProblem } = require('platform/src/coreIdentity.ts');
const { countEmailLookup } = require('./emailLookupBudget.ts');
const { isUsableCoreUrl, usableCoreUrlOf } = require('./userCore.ts') as typeof import('./userCore.ts');
const { getLogger } = require('@pryv/boiler');
const { adminKeyAct, adminRoute, setRouteAct } = require('../../methods/helpers/adminAudit.ts') as typeof import('../../methods/helpers/adminAudit.ts');
const { isValidInvitationDescription, invitationsLimitError, MAX_DESCRIPTION_LENGTH } = require('../../methods/helpers/invitationRules.ts') as typeof import('../../methods/helpers/invitationRules.ts');

const logger = getLogger('routes:reg:admin');

/** Most invitation tokens one admin call generates. */
const MAX_INVITATIONS_PER_CALL = 1000;

type App = { config: { get (key: string): unknown } };
type UserCore = { coreId: string; username: string };
type UsersRepoLike = { usernameExists: (username: string) => Promise<boolean>; count: () => Promise<number>; getUserIdForUsername: (username: string) => Promise<string | null | undefined> };

export default function (expressApp: ExpressApp, app: App) {
  const domain = app.config.get('dns:domain') as string;

  // Lazy-loaded dependencies (avoid circular requires at module load)
  let _usersRepository: UsersRepoLike | undefined;
  async function getUsersRepository (): Promise<UsersRepoLike> {
    if (!_usersRepository) {
      const { getUsersRepository: getRepo } = require('business/src/users/index.ts');
      _usersRepository = await getRepo();
    }
    return _usersRepository!;
  }

  function getPlatformDB () {
    return require('storages').platformDB;
  }

  // --- Admin auth middleware (same as system routes) ---
  function checkAdmin (req: Request, _res: Response, next: NextFunction) {
    if (!isAdminKeyInFullScope(req.headers.authorization, app.config)) {
      // Never the headers: a near-miss key would land in the log.
      logger.warn('Unauthorized attempt to access an admin route', { url: redactUrl(req.url), ip: clientIp(req) });
      return next(errors.unknownResource());
    }
    next();
  }

  // A write of `capability`: refused when this core's admin.lockdown locks it
  // (after checkAdmin, so a caller without the key still gets 404).
  function unlessLocked (capability: string) {
    return function lockdownCheck (_req: Request, _res: Response, next: NextFunction) {
      next(lockdownRefusal(app.config, capability) ?? undefined);
    };
  }

  // =====================================================================
  // Email → username lookups
  // =====================================================================

  /**
   * Resolve the cleartext username owning `email`, handling hashed mode.
   *
   * In `cleartext` mode PlatformDB hands back the cleartext username
   * directly. In `hashed` mode it hands back the HMAC username token; the
   * cleartext only exists on the user's HOME core (in its local,
   * non-replicated user index). So:
   *  - single-core / home-is-this-core → reverse-resolve the token locally.
   *  - home is another core → return a redirect to it; that core runs the
   *    same resolution against its own local index.
   *
   * Returns one of:
   *  - `{ username }`: resolved here
   *  - `{ redirect: url }`: home core is elsewhere (slash-terminated url;
   *    throws 503 when the platform has no usable url for it)
   *  - `{ notFound: true }`: no user owns this email (or token not
   *    resolvable locally even though it should be)
   */
  async function resolveUsernameByEmail (email: string):
  Promise<{ username?: string; redirect?: string; notFound?: boolean }> {
    const { getPlatform } = require('platform');
    const platform = await getPlatform();
    // `getUniqueValueOwner` hashes `email` internally in hashed mode and
    // returns the row VALUE (cleartext username, or HMAC username token); in
    // cleartext mode it finds the address in any case, as hashed mode does.
    const usernameOrToken = await platform.getUniqueValueOwner('email', email);
    if (usernameOrToken == null) return { notFound: true };

    if (!platform.piiModeIsHashed) return { username: usernameOrToken };

    // Hashed mode: usernameOrToken is the HMAC username token.
    if (!platform.isSingleCore) {
      const homeCoreId = await platform.getUserCoreByPreHashedUsername(usernameOrToken);
      if (homeCoreId == null) return { notFound: true };
      if (homeCoreId !== platform.coreId) {
        return { redirect: usableCoreUrl(platform, homeCoreId) };
      }
    }
    const username = await platform.resolveLocalUsernameFromToken(usernameOrToken);
    if (username == null) return { notFound: true };
    return { username };
  }

  /**
   * GET /:email/username: get username from email. Returns { username },
   * a 307 redirect to the user's home core (hashed multi-core), or 404
   * `unknown-email`; 429 past the per-address email-lookup budget; 503
   * `api-unavailable` when the home core has no known address.
   *
   * The 307 carries a `Location` header AND a JSON body (`{ server }`) so
   * non-redirect-following clients can act on it. The home core resolves
   * the HMAC username token back to cleartext from its in-region local
   * index: cleartext usernames never cross Raft.
   */
  expressApp.get('/reg/:email/username', countEmailLookup(), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const email = String(req.params.email);
      const r = await resolveUsernameByEmail(email);
      if (r.notFound) {
        return res.status(404).json({ error: { id: 'unknown-email', message: 'Unknown email' } });
      }
      if (r.redirect != null) {
        const target = r.redirect + 'reg/' + encodeURIComponent(email) + '/username';
        return res.status(307).location(target).json({ server: r.redirect });
      }
      res.json({ username: r.username });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /:email/uid: deprecated alias, returns { uid }. Same redirect/
   * resolve behaviour and budget as /:email/username above.
   */
  expressApp.get('/reg/:email/uid', countEmailLookup(), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const email = String(req.params.email);
      const r = await resolveUsernameByEmail(email);
      if (r.notFound) {
        return res.status(404).json({ error: { id: 'unknown-email', message: 'Unknown email' } });
      }
      if (r.redirect != null) {
        const target = r.redirect + 'reg/' + encodeURIComponent(email) + '/uid';
        return res.status(307).location(target).json({ server: r.redirect });
      }
      res.json({ uid: r.username });
    } catch (err) {
      next(err);
    }
  });

  // =====================================================================
  // Server/core discovery (legacy /:uid/server)
  // =====================================================================

  /**
   * GET /:uid/server: redirect (302) to the core hosting this user, 404
   * `unknown-user`, or 503 `api-unavailable` when that core has no known
   * address.
   */
  expressApp.get('/reg/:uid/server', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const username = req.params.uid as string;
      // Prefer PlatformDB (rqlite, replicated) over per-core usersLocalIndex:
      // in multi-core mode, a user's local index entry only exists on their home
      // core, so any core that is NOT the user's home would 404 even though
      // it can legitimately redirect them.
      const coreUrl = await getCoreUrlForUser(username);
      if (coreUrl == null) {
        return res.status(404).json({
          error: { id: 'unknown-user', message: 'Unknown user' }
        });
      }
      // coreUrl is slash-terminated (Platform.coreIdToUrl convention).
      res.redirect(coreUrl + '?username=' + username);
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /:uid/server: JSON response with server and alias, 404
   * `unknown-user`, or 503 `api-unavailable` as for GET.
   */
  expressApp.post('/reg/:uid/server', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const username = req.params.uid as string;
      const coreUrl = await getCoreUrlForUser(username);
      if (coreUrl == null) {
        return res.status(404).json({
          error: { id: 'unknown-user', message: 'Unknown user' }
        });
      }
      const alias = domain ? username + '.' + domain : username;
      res.json({ server: coreUrl, alias });
    } catch (err) {
      next(err);
    }
  });

  // =====================================================================
  // Admin: individual user details
  // =====================================================================

  /**
   * GET /admin/users/:username: get user details (admin key).
   * A read of an account's data: recorded in the platform trail as
   * `system.reg.users.get` (and in the account's trail as
   * `account.readByAdmin` when it is on this core), as `system.getUserInfo` is.
   */
  expressApp.get('/reg/admin/users/:username', checkAdmin, adminKeyAct('system.reg.users.get', app.config), adminRoute(), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const username = req.params.username as string;
      setRouteAct(res, { target: { username: String(username).slice(0, 256) } });
      const usersRepo = await getUsersRepository();
      if (!await usersRepo.usernameExists(username)) {
        return res.status(404).json({
          error: { id: 'unknown-user', message: 'User not found' }
        });
      }
      const userId = await usersRepo.getUserIdForUsername(username.toLowerCase()).catch(() => null);
      if (typeof userId === 'string') setRouteAct(res, { targetUserId: userId, targetAction: 'account.readByAdmin' });
      const { getPlatform } = require('platform');
      const platform = await getPlatform();
      const systemStreams = require('business/src/system-streams/index.ts');
      const userInfo: Record<string, unknown> = { username };

      // Collect indexed fields via Platform (mode-aware: hashes username
      // key in hashed mode, identity in cleartext). Field VALUES on
      // indexed fields stay cleartext in both modes.
      for (const field of systemStreams.indexedFieldNames) {
        const value = await platform.getUserIndexedField(username, field);
        if (value != null) userInfo[field] = value;
      }

      res.json(userInfo);
    } catch (err) {
      next(err);
    }
  });

  // =====================================================================
  // Admin: servers (cores) management
  // =====================================================================

  /**
   * GET /admin/servers: list cores with user counts.
   * Maps to the multi-core PlatformDB.
   */
  expressApp.get('/reg/admin/servers', checkAdmin, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { getPlatform } = require('platform');
      const platform = await getPlatform();
      const cores = await platform.getAllCoreInfos();
      const allUserCores = await getPlatformDB().getAllUserCores();

      const servers: Record<string, { userCount: number }> = {};
      for (const core of cores) {
        const coreUrl = platform.coreIdToUrl(core.id);
        const userCount = allUserCores.filter((uc: UserCore) => uc.coreId === core.id).length;
        servers[coreUrl] = { userCount };
      }

      // Single-core fallback: count all users
      if (Object.keys(servers).length === 0) {
        const usersRepo = await getUsersRepository();
        const count = await usersRepo.count();
        const url = platform.coreUrl || app.config.get('dnsLess:publicUrl') || 'localhost';
        servers[url] = { userCount: count };
      }

      res.json({ servers });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /admin/servers/:serverName/users: list users on a specific core.
   * `serverName` names one core exactly: its id, its url (as listed by
   * GET /admin/servers, with or without the final slash) or the host of that
   * url; anything else answers an empty list.
   * A read of account data (their names): recorded in the platform trail,
   * with the core asked and how many accounts were answered.
   */
  expressApp.get('/reg/admin/servers/:serverName/users', checkAdmin, adminKeyAct('system.reg.servers.users.list', app.config), adminRoute(), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const serverName = req.params.serverName;
      setRouteAct(res, { target: { core: String(serverName).slice(0, 256) } });
      const { getPlatform } = require('platform');
      const platform = await getPlatform();
      const allUserCores = await getPlatformDB().getAllUserCores();

      // The core this serverName names exactly (id, url or host of the url):
      // a fragment shared by several core urls must not pick the first one.
      const cores = await platform.getAllCoreInfos();
      const matchingCore = cores.find((c: { id: string }) =>
        c.id === serverName || coreUrlNames(platform.coreIdToUrl(c.id), String(serverName))
      );

      if (!matchingCore) {
        setRouteAct(res, { result: { count: 0 } });
        return res.json({ users: [] });
      }

      const users = allUserCores
        .filter((uc: UserCore) => uc.coreId === matchingCore.id)
        .map((uc: UserCore) => ({ username: uc.username }));

      setRouteAct(res, { result: { count: users.length } });
      res.json({ users });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /admin/servers/:src/rename/:dst: rename server (migrate users).
   * Moves every user-to-core mapping and external-id row of `src` to `dst`,
   * a core the platform knows (400 otherwise).
   */
  expressApp.get('/reg/admin/servers/:srcServerName/rename/:dstServerName', checkAdmin, adminKeyAct('system.reg.servers.rename', app.config), adminRoute(), unlessLocked('cores'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const srcName = req.params.srcServerName;
      const dstName = req.params.dstServerName;
      setRouteAct(res, { target: { srcCore: String(srcName).slice(0, 256), dstCore: String(dstName).slice(0, 256) } });
      const dstProblem = coreIdProblem(dstName);
      if (dstProblem != null) return next(errors.invalidParametersFormat(dstProblem));
      const { getPlatform } = require('platform');
      const platform = await getPlatform();
      // The users are moved to a core the platform knows: a typo would
      // otherwise leave every user of the source core unroutable.
      if ((await platform.getCoreInfo(dstName)) == null) {
        return next(errors.invalidParametersFormat('unknown core ' + JSON.stringify(dstName)));
      }
      // getAllUserCores returns mappings with `username` in PlatformDB
      // storage form (HMAC token in hashed mode). Re-writing must skip
      // the hashing layer to avoid double-hashing: use the
      // *ByPreHashedUsername variant.
      const allUserCores = await platform.getAllUserCores();

      let count = 0;
      for (const uc of allUserCores) {
        if (uc.coreId === srcName) {
          await platform.setUserCoreByPreHashedUsername(uc.username, dstName);
          count++;
        }
      }
      // The external ids held on the source core follow its accounts.
      const externalIds = await platform.moveCoreRows('ext-id/', srcName, dstName);

      setRouteAct(res, { result: { count, externalIds } });
      res.json({ count, externalIds });
    } catch (err) {
      next(err);
    }
  });

  // =====================================================================
  // Admin: invitations
  // =====================================================================

  /**
   * GET /admin/invitations: list all invitation tokens.
   * Recorded in the platform trail as `system.reg.invitations.list`, with how
   * many were listed, never a token.
   */
  expressApp.get('/reg/admin/invitations', checkAdmin, adminKeyAct('system.reg.invitations.list', app.config), adminRoute(), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { getPlatform } = require('platform');
      const platform = await getPlatform();
      const invitations = await platform.getAllInvitationTokens();
      setRouteAct(res, { result: { count: invitations.length } });
      res.json({ invitations });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /admin/invitations/post: generate new invitation tokens.
   * Query params: count (an integer from 1 to MAX_INVITATIONS_PER_CALL,
   * default 1), message (optional description: at most 500 characters,
   * no control characters). At most MAX_INVITATION_ROWS rows stored (409
   * `invitations-limit`), as on /system/admin/invitations.
   */
  expressApp.get('/reg/admin/invitations/post', checkAdmin, adminKeyAct('system.reg.invitations.create', app.config), adminRoute(), unlessLocked('invitations'), async (req: Request, res: Response, next: NextFunction) => {
    try {
      const count = req.query.count == null || req.query.count === '' ? 1 : Number(req.query.count);
      if (!Number.isInteger(count) || count < 1 || count > MAX_INVITATIONS_PER_CALL) {
        return next(errors.invalidParametersFormat('count must be an integer from 1 to ' + MAX_INVITATIONS_PER_CALL));
      }
      const message = req.query.message == null ? '' : req.query.message;
      // The rules of /system/admin/invitations: the description, the stored rows.
      if (!isValidInvitationDescription(message)) {
        return next(errors.invalidParametersFormat('message must be a text of at most ' + MAX_DESCRIPTION_LENGTH + ' characters, without control characters'));
      }
      // How many, never the tokens (nor the description: free text).
      setRouteAct(res, { diff: { count } });
      const { getPlatform } = require('platform');
      const platform = await getPlatform();
      // Two creations at once may both pass: the count is read first.
      const limitError = invitationsLimitError((await platform.getAllInvitationTokens()).length, count);
      if (limitError != null) return next(limitError);
      const data = await platform.generateInvitationTokens(count, 'admin', message);
      res.json({ data });
    } catch (err) {
      next(err);
    }
  });

  // =====================================================================
  // Helper
  // =====================================================================

  /**
   * The base URL of the core `coreId`, slash-terminated, for a redirect or a
   * `server` answer. Throws 503 `api-unavailable` when the platform has no
   * usable address for it (`usableCoreUrlOf`: no url, or this core's own url
   * for another core, which would send the client back here in a loop).
   */
  function usableCoreUrl (platform: { coreId: string; coreIdToUrl: (id: string) => string }, coreId: string): string {
    const url = usableCoreUrlOf(platform, coreId);
    if (url == null) {
      logger.warn('no usable url for core ' + JSON.stringify(coreId) + ' (set `core.url` on that core, or `dns.domain` platform-wide)');
      throw errors.apiUnavailable('The core hosting this account has no known address: retry later.');
    }
    return url;
  }

  /**
   * Does `name` name the core whose url is `coreUrl`: the url itself (with or
   * without the final slash) or its host, case aside? Never a part of it.
   */
  function coreUrlNames (coreUrl: string, name: string): boolean {
    if (!isUsableCoreUrl(coreUrl) || name.length === 0) return false;
    const wanted = name.toLowerCase().replace(/\/$/, '');
    if (coreUrl.toLowerCase().replace(/\/$/, '') === wanted) return true;
    return new URL(coreUrl).host.toLowerCase() === wanted;
  }

  async function getCoreUrlForUser (username: string) {
    const { getPlatform } = require('platform');
    const platform = await getPlatform();

    if (!platform.isSingleCore) {
      const coreId = await platform.getUserCore(username);
      if (coreId != null) {
        return usableCoreUrl(platform, coreId);
      }
      // Multi-core + no user-core mapping → unknown user.
      return null;
    }
    // Single-core: verify the user actually exists before claiming to host
    // them, otherwise `/reg/:uid/server` would return the local URL for
    // any arbitrary username, shadowing the 404 the route is supposed to
    // produce for unknown users.
    const usersRepo = await getUsersRepository();
    if (!await usersRepo.usernameExists(username)) {
      return null;
    }
    return platform.coreUrl || app.config.get('dnsLess:publicUrl') || 'http://localhost:3000';
  }
}
