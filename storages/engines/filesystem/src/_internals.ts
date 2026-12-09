/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import type { Logger, ConfigLike } from '@pryv/boiler';

/**
 * Engine-local internals registry.
 * Populated by the engine entry point's init() from barrel-provided values.
 * All engine files import { _internals } from './_internals.ts'.
 */

type UserLocalDirectoryLike = {
  ensureUserDirectory: (userId: string) => Promise<string>;
  ensureUserFile: (userId: string, fileName: string) => Promise<string>;
  /** The erased-account check shared by every file engine (rejects `ErasedUserError`). */
  refuseErasedAccount: (userId: string) => Promise<void>;
};

const registry: Record<string, unknown> = {};

const _internals = {
  set (name: string, value: unknown): void { registry[name] = value; },
  get userLocalDirectory (): UserLocalDirectoryLike { return registry.userLocalDirectory as UserLocalDirectoryLike; },
  get getLogger (): (name: string) => Logger { return registry.getLogger as (name: string) => Logger; },
  get config (): ConfigLike { return registry.config as ConfigLike; }
};

export { _internals };
