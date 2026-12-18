/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { Application, Response, NextFunction } from 'express';
import type { PryvRequest } from './_types.ts';
import * as Paths from './Paths.ts';
import methodCallback from './methodCallback.ts';
import { contentType, setMethodId } from 'middleware';

/**
 * Operations routes reached with an administrator session: invitation
 * tokens, observability settings, DNS records. Each route has its entry in
 * `systemRoutes/invitations.ts`, `systemRoutes/observability.ts` or
 * `systemRoutes/dns.ts`; the /system gate authenticates the caller first.
 * Methods in `methods/systemAdminOps.ts`, method ids declared in
 * `audit/src/apiMethods/adminOps.ts`.
 *
 *   GET    /system/admin/invitations                invitations:read
 *   POST   /system/admin/invitations                invitations:write (scope platform), body { count?, description? }
 *   DELETE /system/admin/invitations/:id            invitations:write (scope platform)
 *   GET    /system/admin/observability              observability:read
 *   PUT    /system/admin/observability              observability:write (step-up), body: the fields to change
 *   PUT    /system/admin/observability/headers      observability:write + config:security (step-up), body { headers }: write-only,
 *                                                   bound to the stored endpoint
 *   DELETE /system/admin/observability/headers      the same permissions: remove them
 *   GET    /system/admin/dns/records                dns:read
 *   POST   /system/admin/dns/records                dns:write (step-up), body { subdomain, records, acknowledge? };
 *                                                   subdomain `@` (the bare domain) or a static entry moved to the store: dns:zone too
 *   DELETE /system/admin/dns/records/:subdomain     dns:write (step-up); `@`: dns:zone too
 *   GET    /system/admin/dns/zone                   dns:read: what this core's DNS serves
 *   POST   /system/admin/dns/refresh                dns:read: the same after a reload of the store rows (at most one per second)
 *
 * Every answer is `Cache-Control: no-store` (new invitation tokens are
 * answered once).
 *
 * A new stored endpoint is used by every core at its next start, with the
 * OTLP headers that core resolves: the method refuses it while the stored
 * headers exist (unless they are removed in the same act) or while THIS
 * core's files set headers without an endpoint. Another core whose files set
 * headers without an endpoint is not visible here: it would send them to the
 * new endpoint after its restart (set the endpoint in its files too).
 *
 * DNS records: a new record under a name the platform answers itself (a core
 * id, a service or hosted-site name, a static entry, the issuer label) and any
 * ACME challenge record (`_acme-challenge[.<name>]`) are refused here (409
 * `dns-name-reserved`); `bin/dns-records.js` and `/reg/records` stay for them.
 * A static entry of a core's files is the exception: an owner (`dns:zone`)
 * moves it to the store. The bare domain's row, MX and CAA are refused while
 * a core of an earlier release is listed (409 `dns-cores-not-ready`); a CAA
 * set that stops the platform's certificate renewal (409
 * `dns-caa-blocks-certificates`) and an NS set that delegates the zone away
 * (409 `would-lock-out`) unless acknowledged.
 */
export default function systemAdminOps (expressApp: Application, app: { systemAPI: { call: (...args: unknown[]) => unknown } }): void {
  const systemAPI = app.systemAPI;
  const admin = Paths.System + '/admin';

  function call (req: PryvRequest, res: Response, next: NextFunction, params: Record<string, unknown>, status = 200) {
    res.set('Cache-Control', 'no-store');
    systemAPI.call(req.context, params, methodCallback(res, next, status));
  }
  const body = (req: PryvRequest): Record<string, unknown> =>
    (req.body != null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

  // --- invitation tokens --- //
  expressApp.get(admin + '/invitations', setMethodId('system.invitations.list'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, {});
  });
  expressApp.post(admin + '/invitations', contentType.json, setMethodId('system.invitations.create'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, { ...body(req) }, 201);
  });
  expressApp.delete(admin + '/invitations/:id', setMethodId('system.invitations.delete'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, { id: req.params.id });
  });

  // --- observability --- //
  expressApp.get(admin + '/observability', setMethodId('system.observability.get'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, {});
  });
  expressApp.put(admin + '/observability', contentType.json, setMethodId('system.observability.set'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, { ...body(req) });
  });
  expressApp.put(admin + '/observability/headers', contentType.json, setMethodId('system.observability.setHeaders'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, { ...body(req) });
  });
  expressApp.delete(admin + '/observability/headers', setMethodId('system.observability.clearHeaders'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, {});
  });

  // --- DNS records --- //
  expressApp.get(admin + '/dns/records', setMethodId('system.dnsRecords.list'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, {});
  });
  expressApp.post(admin + '/dns/records', contentType.json, setMethodId('system.dnsRecords.set'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, { ...body(req) });
  });
  expressApp.delete(admin + '/dns/records/:subdomain', setMethodId('system.dnsRecords.delete'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, { subdomain: req.params.subdomain });
  });
  expressApp.get(admin + '/dns/zone', setMethodId('system.dnsZone.get'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, {});
  });
  expressApp.post(admin + '/dns/refresh', setMethodId('system.dnsZone.refresh'), (req: PryvRequest, res: Response, next: NextFunction) => {
    call(req, res, next, {});
  });
}
