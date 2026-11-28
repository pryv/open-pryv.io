/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Credentials on the rqlite HTTP API (`storages.engines.rqlite.auth`).
 *
 * With a password set, the core sends HTTP basic credentials on every call to
 * its platform database; with `enforce` (the default) the rqlited it spawns
 * also requires them (`-auth <file>`, `-join-as <username>`). A follower
 * forwards a request, with the caller's credentials, to the leader, which
 * checks them against its own file: every core of a platform holds the same
 * password, and every core sends it before any core requires it
 * (`enforce: false` on every core first).
 */

import fs from 'node:fs';
import path from 'node:path';

export interface RqliteAuth {
  username: string;
  password: string;
  /** The spawned rqlited requires the credentials (ignored with `external: true`). */
  enforce: boolean;
}

const CONFIG_PATH = 'storages.engines.rqlite.auth';
const DEFAULT_USERNAME = 'pryv';
const USERNAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/**
 * The credentials configured at `storages.engines.rqlite.auth`, or null when
 * no password is set (no credentials sent, rqlited started without `-auth`).
 * Throws, naming the config path, on a value of the wrong shape. `enforce`
 * also accepts the strings `true` / `false` (an environment override).
 */
export function readAuthConfig (raw: unknown): RqliteAuth | null {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${CONFIG_PATH} must be an object with a password (got ${JSON.stringify(raw)})`);
  }
  const { password, username, enforce } = raw as Record<string, unknown>;
  if (password == null || password === '') return null;
  if (typeof password !== 'string') {
    throw new Error(`${CONFIG_PATH}.password must be a string`);
  }
  if (CONTROL_CHAR_RE.test(password)) {
    throw new Error(`${CONFIG_PATH}.password must not contain a control character (line breaks included)`);
  }
  const name = (username == null || username === '') ? DEFAULT_USERNAME : username;
  if (typeof name !== 'string' || !USERNAME_RE.test(name)) {
    throw new Error(`${CONFIG_PATH}.username must match [A-Za-z0-9_-]{1,64} (got ${JSON.stringify(username)})`);
  }
  let enforced: boolean;
  if (enforce == null) enforced = true;
  else if (enforce === true || enforce === 'true') enforced = true;
  else if (enforce === false || enforce === 'false') enforced = false;
  else throw new Error(`${CONFIG_PATH}.enforce must be true or false (got ${JSON.stringify(enforce)})`);
  return { username: name, password, enforce: enforced };
}

/**
 * What to tell the operator when rqlite answers 401 (directly, or forwarded
 * from the leader by a follower). `sent`: this core sent credentials.
 */
export function authRefusedMessage (sent: boolean): string {
  const fix = 'Every core must hold the same password; a core that does not send it yet must get it ' +
    '(auth.enforce: false) before any core requires it.';
  return sent
    ? 'rqlite refused the credentials (HTTP 401): storages.engines.rqlite.auth on this core does not match what ' +
      'the platform database requires. ' + fix
    : 'rqlite requires credentials (HTTP 401) and this core sends none: storages.engines.rqlite.auth.password is ' +
      'not set on this core. ' + fix;
}

/** The `Authorization` header value for these credentials. */
export function basicAuthHeader (auth: Pick<RqliteAuth, 'username' | 'password'>): string {
  return 'Basic ' + Buffer.from(auth.username + ':' + auth.password, 'utf8').toString('base64');
}

/**
 * Where the credentials file of the rqlited using `absDataDir` is written: a
 * sibling of the data directory (the directory itself belongs to rqlited).
 */
export function authFilePath (absDataDir: string): string {
  return absDataDir.replace(/[/\\]+$/, '') + '.auth.json';
}

/** The content of the credentials file: the core's user, and `/readyz` open to anyone. */
export function authFileContent (auth: Pick<RqliteAuth, 'username' | 'password'>): string {
  return JSON.stringify([
    { username: auth.username, password: auth.password, perms: ['all'] },
    { username: '*', perms: ['ready'] }
  ], null, 2) + '\n';
}

/**
 * Write the credentials file (mode 0600, through a temporary file and a
 * rename, so rqlited never reads a partial file). Written at each start, so a
 * changed configuration is applied by a restart.
 */
export function writeAuthFile (filePath: string, auth: Pick<RqliteAuth, 'username' | 'password'>): void {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.rmSync(tmpPath, { force: true });
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, authFileContent(auth));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // The mode given to open() is reduced by the umask; 0600 is the intent.
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* best effort */ }
    throw new Error(`cannot write the rqlite credentials file ${filePath}: ${(err as Error).message}`);
  }
}

/** Remove a credentials file left by an earlier start (no error when absent). */
export function removeAuthFile (filePath: string): void {
  fs.rmSync(filePath, { force: true });
}
