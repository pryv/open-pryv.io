/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { readSetupState } from './setupState.ts';
import { readAdminConfig } from './config.ts';
import type { AdminStore } from './store.ts';

/**
 * While the platform setup is pending, registration is closed
 * (`setup.registrationWhilePending: closed`, the default). Shared by every
 * path that creates an account the way a registration does; the exemption
 * of a request carrying a setup session is the registration's own.
 */

/** The message every such path answers (403 `forbidden`). */
export const REGISTRATION_CLOSED_BY_SETUP = 'Registration opens once the platform setup is finished.';

/** True when the setup is pending and registration is not opened meanwhile. */
export async function registrationClosedBySetup (config: Parameters<typeof readAdminConfig>[0], db: Pick<AdminStore, 'getPlatformKv'>): Promise<boolean> {
  if ((await readSetupState(db as AdminStore))?.state !== 'pending') return false;
  return readAdminConfig(config).setup.registrationWhilePending !== 'open';
}
