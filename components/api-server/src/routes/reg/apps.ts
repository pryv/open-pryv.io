/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import type { Request, Response, Application as ExpressApp } from 'express';
import type { AppLike } from '../_types.ts';

/**
 * GET /apps: list applications linked to this service.
 * GET /apps/:appid: one application's metadata (404 `unknown-resource` when
 * unknown).
 * Config-based: reads config 'appList' once, when the routes are set up.
 * Served at the root of a core and under `/reg` (the register host
 * `reg.<domain>` maps its requests to `/reg/*`, see expressApp.ts).
 */

export default function (expressApp: ExpressApp, app: AppLike) {
  const appsList = (app.config.get('appList') || {}) as Record<string, Record<string, unknown>>;

  expressApp.get(['/apps', '/reg/apps'], (req: Request, res: Response) => {
    const data = Object.entries(appsList).map(([id, info]) => ({ id, ...info }));
    res.json({ apps: data });
  });

  expressApp.get(['/apps/:appid', '/reg/apps/:appid'], (req: Request, res: Response) => {
    const appid = req.params.appid as string;
    const info = appsList[appid];
    if (!info) {
      return res.status(404).json({
        error: { id: 'unknown-resource', message: 'Unknown app: ' + appid }
      });
    }
    res.json({ app: { id: appid, ...info } });
  });
}
