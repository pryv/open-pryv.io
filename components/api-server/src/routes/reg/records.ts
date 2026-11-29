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
 * /reg/records — admin endpoints for managing runtime DNS entries.
 *
 * POST   /reg/records            upsert a record (body: { subdomain, records })
 * DELETE /reg/records/:subdomain remove a record
 *
 * The checks and the write are shared with the administrator-session routes
 * (`/system/admin/dns/records`): methods/helpers/dnsRecords.ts.
 *
 * Auth: `auth:adminAccessKey` (BOOTSTRAP, must be identical across cores),
 * refused under `auth.adminAccessKeyScope: break-glass`.
 * A missing or wrong key answers 404, like the other admin routes. Writes of
 * the capability `dns`: a core whose `admin.lockdown` locks it answers 403.
 */

const { getPlatform } = require('platform');
const { dnsRecordProblem, recordTypesOf, storeDnsRecord, removeDnsRecord } = require('../../methods/helpers/dnsRecords.ts') as typeof import('../../methods/helpers/dnsRecords.ts');
const errors = require('errors').factory;
const { isAdminKeyInFullScope } = require('middleware/src/isAdminKey.ts');
const { lockdownRefusal } = require('business/src/admin/lockdown.ts');
const { isPlatformNoAnswer } = require('storages/interfaces/platformStorage/noAnswer.ts');
const { clientIp } = require('middleware/src/clientIp.ts');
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

    // Express 4 does not observe a rejected async handler: every step that
    // may throw stays inside a try, so a failure answers instead of hanging.
    let subdomain = '';
    let records: Record<string, unknown> = {};
    try {
      const body: unknown = req.body;
      if (body == null || typeof body !== 'object' || Array.isArray(body)) {
        return res.status(400).json({
          error: { id: 'invalid-parameters', message: 'The body must be an object' }
        });
      }
      const given = body as { subdomain?: unknown; records?: unknown };
      // The name and the kinds of record, not their values.
      if (typeof given.subdomain === 'string' && given.subdomain !== '') {
        setRouteAct(res, { target: { subdomain: given.subdomain.slice(0, 256) }, diff: { recordTypes: recordTypesOf(given.records) } });
      }
      const problem = dnsRecordProblem(given.subdomain, given.records);
      if (problem != null) {
        return res.status(400).json({ error: { id: 'invalid-parameters', message: problem } });
      }
      subdomain = given.subdomain as string;
      records = given.records as Record<string, unknown>;
    } catch (err) {
      return next(err);
    }

    try {
      const stored = await storeDnsRecord(await getPlatform(), subdomain, records);
      if (stored === 'held') {
        return res.status(409).json({
          error: { id: 'item-already-exists', message: `An account holds the name '${subdomain}': a record under it would take that account's host` }
        });
      }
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

    const { subdomain } = req.params;
    if (!subdomain || typeof subdomain !== 'string') {
      return res.status(400).json({
        error: { id: 'invalid-parameters', message: 'Missing or invalid subdomain' }
      });
    }
    setRouteAct(res, { target: { subdomain: subdomain.slice(0, 256) } });

    try {
      if (await removeDnsRecord(await getPlatform(), subdomain) === 'unknown') {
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
