/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { AppLike } from '../_types.ts';
import type { Request, Response, NextFunction, Application as ExpressApp } from 'express';
const require = createRequire(import.meta.url);
/**
 * /reg/records: admin endpoints for managing runtime DNS entries.
 *
 * POST   /reg/records            upsert a record (body: { subdomain, records, acknowledge? })
 * DELETE /reg/records/:subdomain remove a record
 *
 * `@` is the bare domain's row (it replaces `dns.records.root` type by type).
 * The checks, the guards of the zone and the write are shared with the
 * administrator-session routes (`/system/admin/dns/records`):
 * methods/helpers/dnsRecords.ts.
 *
 * Auth: `auth:adminAccessKey` (BOOTSTRAP, must be identical across cores),
 * refused under `auth.adminAccessKeyScope: break-glass`.
 * A missing or wrong key answers 404, like the other admin routes. Writes of
 * the capability `dns`: a core whose `admin.lockdown` locks it answers 403;
 * the acts of `dns:zone` (`@` written or deleted, a static entry of the files
 * moved to the store) answer 403 `admin-lockdown-permission` when its
 * `permissions.refused` names that permission, and so does then a new record
 * under another name the platform answers itself (a core id, a service or
 * hosted-site name, the issuer label).
 */

const { getPlatform } = require('platform');
const { dnsRecordProblem, recordTypesOf, dnsWriteDiff, storeDnsRecord, removeDnsRecord, zoneWriteGuards, acknowledgementsOf, withoutServerFields, APEX } = require('../../methods/helpers/dnsRecords.ts') as typeof import('../../methods/helpers/dnsRecords.ts');
const errors = require('errors').factory;
const { isAdminKeyInFullScope } = require('middleware/src/isAdminKey.ts');
const { lockdownRefusal, lockdownPermissionRefusal } = require('business/src/admin/lockdown.ts') as typeof import('business/src/admin/lockdown.ts');
const { isPlatformNoAnswer } = require('storages/interfaces/platformStorage/noAnswer.ts');
const { clientIp } = require('middleware/src/clientIp.ts');
const { loneSurrogateRefusal } = require('middleware/src/refuseLoneSurrogates.ts');
const { redactUrl } = require('utils/src/redactUrl.ts');
const { getLogger } = require('@pryv/boiler');
const { adminKeyAct, adminRoute, setRouteAct } = require('../../methods/helpers/adminAudit.ts') as typeof import('../../methods/helpers/adminAudit.ts');

const logger = getLogger('routes:reg:records');

export default function (expressApp: ExpressApp, app: AppLike) {
  function isAuthorized (req: Request): boolean {
    if (isAdminKeyInFullScope(req.headers.authorization, app.config)) return true;
    // Never the headers: a near-miss key would land in the log.
    logger.warn('Unauthorized attempt to access an admin route', { url: redactUrl(req.url), ip: clientIp(req) });
    return false;
  }

  // An authorized write is an administration act: recorded in the platform trail, done or refused.
  expressApp.post('/reg/records', adminKeyAct('system.reg.records.set', app.config), adminRoute(), async (req: Request, res: Response, next: NextFunction) => {
    if (!isAuthorized(req)) return next(errors.unknownResource());
    const locked = lockdownRefusal(app.config, 'dns');
    if (locked != null) return next(locked);
    // Outside the API call dispatcher: its lone-surrogate check, after the
    // admin-key check (an unauthenticated caller keeps getting 404).
    const inputRefusal = loneSurrogateRefusal(req);
    if (inputRefusal != null) return next(inputRefusal);

    // Express 4 does not observe a rejected async handler: every step that
    // may throw stays inside a try, so a failure answers instead of hanging.
    let subdomain = '';
    let records: Record<string, unknown> = {};
    let acknowledged: string[] = [];
    try {
      const body: unknown = req.body;
      if (body == null || typeof body !== 'object' || Array.isArray(body)) {
        return res.status(400).json({
          error: { id: 'invalid-parameters', message: 'The body must be an object' }
        });
      }
      const given = body as { subdomain?: unknown; records?: unknown; acknowledge?: unknown };
      // The bare domain's `updatedAt` is the server's: a client's value is never read nor recorded.
      const givenRecords = withoutServerFields(given.subdomain, given.records);
      // The name and the kinds of record, not their values.
      if (typeof given.subdomain === 'string' && given.subdomain !== '') {
        setRouteAct(res, { target: { subdomain: given.subdomain.slice(0, 256) }, diff: { recordTypes: recordTypesOf(givenRecords) } });
      }
      const problem = dnsRecordProblem(given.subdomain, givenRecords);
      if (problem != null) {
        return res.status(400).json({ error: { id: 'invalid-parameters', message: problem } });
      }
      const ack = acknowledgementsOf(given.acknowledge);
      if (typeof ack === 'string') return res.status(400).json({ error: { id: 'invalid-parameters', message: ack } });
      acknowledged = ack;
      subdomain = given.subdomain as string;
      records = givenRecords as Record<string, unknown>;
    } catch (err) {
      return next(err);
    }

    try {
      const platform = await getPlatform();
      // Public DNS data for the bare domain: its records before and after. A
      // new record under a static entry of a core's files moves it to the store.
      const before = await platform.getDnsRecord(subdomain);
      let adopted = false;
      let routed = false;
      if (subdomain !== APEX && before == null) {
        await platform.refreshPlatformNames();
        adopted = platform.isStaticEntryName(subdomain);
        routed = platform.isNameRoutedByPlatform(subdomain);
      }
      setRouteAct(res, { target: { subdomain: subdomain.slice(0, 256) }, diff: dnsWriteDiff({ subdomain, records, before, acknowledged, adopted }) });
      // Under a refused dns:zone, no new row hides a name the platform answers
      // itself either (a core id, a service or hosted-site name, the issuer
      // label): the administration routes refuse those to everyone.
      if (subdomain === APEX || adopted || routed) {
        const zoneLocked = lockdownPermissionRefusal(app.config, 'dns:zone');
        if (zoneLocked != null) return next(zoneLocked);
      }
      const { refusal, warnings } = await zoneWriteGuards(platform, app.config, subdomain, records, acknowledged);
      if (refusal != null) {
        return res.status(refusal.httpStatus).json({ error: { id: refusal.id, message: refusal.message, ...(refusal.data != null ? { data: refusal.data } : {}) } });
      }
      const stored = await storeDnsRecord(platform, subdomain, records);
      if (stored === 'held') {
        return res.status(409).json({
          error: { id: 'item-already-exists', message: `An account holds the name '${subdomain}': a record under it would take that account's host` }
        });
      }
      if (warnings.length > 0) return res.status(200).json({ subdomain, records, status: 'ok', warnings });
    } catch (err) {
      // The platform database did not answer: 503 with Retry-After (error middleware).
      if (isPlatformNoAnswer(err)) return next(err);
      const message = err instanceof Error ? err.message : String(err);
      return res.status(500).json({
        error: { id: 'unexpected-error', message: 'Failed to persist DNS record: ' + message }
      });
    }
    res.status(200).json({ subdomain, records, status: 'ok' });
  });

  expressApp.delete('/reg/records/:subdomain', adminKeyAct('system.reg.records.delete', app.config), adminRoute(), async (req: Request, res: Response, next: NextFunction) => {
    if (!isAuthorized(req)) return next(errors.unknownResource());
    const locked = lockdownRefusal(app.config, 'dns');
    if (locked != null) return next(locked);
    const inputRefusal = loneSurrogateRefusal(req);
    if (inputRefusal != null) return next(inputRefusal);

    const { subdomain } = req.params;
    if (!subdomain || typeof subdomain !== 'string') {
      return res.status(400).json({
        error: { id: 'invalid-parameters', message: 'Missing or invalid subdomain' }
      });
    }
    setRouteAct(res, { target: { subdomain: subdomain.slice(0, 256) } });

    try {
      const platform = await getPlatform();
      if (subdomain === APEX) {
        setRouteAct(res, { target: { subdomain: APEX }, diff: { before: await platform.getDnsRecord(APEX), after: null } });
        const zoneLocked = lockdownPermissionRefusal(app.config, 'dns:zone');
        if (zoneLocked != null) return next(zoneLocked);
      }
      if (await removeDnsRecord(platform, subdomain) === 'unknown') {
        return res.status(404).json({
          error: { id: 'unknown-resource', message: `No DNS record for subdomain '${subdomain}'` }
        });
      }
    } catch (err) {
      if (isPlatformNoAnswer(err)) return next(err);
      const message = err instanceof Error ? err.message : String(err);
      return res.status(500).json({
        error: { id: 'unexpected-error', message: 'Failed to delete DNS record: ' + message }
      });
    }
    res.status(200).json({ subdomain, status: 'deleted' });
  });
}
