/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { describeAdminConfig, adminMfaRequired, portalUrl } from './config.ts';
import { deriveHostnames } from '../acme/deriveHostnames.ts';
import { describeKeyRoot } from '../keys/keyRoot.ts';
import type { KeyRootStatus } from '../keys/keyRootGuard.ts';
import { peerAuthAdminKeyWarning, sendsSignedCalls } from '../auth/peerSignature.ts';
import { readAuthConfig, missingCredentialsWarning } from 'storages/engines/rqlite/src/auth.ts';
import type { RqliteAuth } from 'storages/engines/rqlite/src/auth.ts';

/**
 * The checks summary of the setup step "Checks": read-only, from the
 * configuration and the state the caller reads (certificates, migrations).
 * It tells in particular what blocks DNS delegation and certificate issuance,
 * which is what an operator needs when the portal cannot be reached yet.
 *
 * `blocking`: setup can finish, but the platform will not serve as configured
 * until it is fixed. `warn`: worth fixing. `info`: what is configured.
 * No secret value is ever part of a check.
 */

type ConfigReader = { get: (key: string) => unknown };

export type SetupCheckStatus = 'ok' | 'info' | 'warn' | 'blocking';
export type SetupCheck = { id: string; status: SetupCheckStatus; title: string; detail: string };

export type SetupChecksInput = {
  config: ConfigReader;
  /** Certificates in the platform store (hostnames and expiry), or null when not readable. */
  certificates: Array<{ hostname?: string; expiresAt?: number }> | null;
  /** Migrations not applied yet, or null when not readable. */
  pendingMigrations: number | null;
  /**
   * How the root in effect compares with the platform store row
   * `key-root/check` (`keys/keyRootGuard.ts` `verifyKeyRoot`), null when the
   * row could not be read; not given: the row is not part of the check.
   */
  keyRootRow?: KeyRootStatus['state'] | null;
  /** The rest of that comparison (`verifyKeyRoot`): the previous root, a declared change, the side this core runs under. */
  keyRootDetail?: Pick<KeyRootStatus, 'previous' | 'change' | 'runsUnder'> | null;
  /** The purposes whose re-key of stored envelopes is open on this core (its row `key-root/envelopes/<coreId>`), by title. */
  envelopesRekeyOpen?: string[] | null;
  /**
   * When this core started while the platform store did not answer, its key
   * root not checked since (`platformConfig/storeDownStart.ts`); null or not
   * given: it did not, or it is checked.
   */
  storeDownStartSince?: number | null;
  /** The OAuth apps registered on the platform, null when not readable; not given: not part of the check. */
  oauthClients?: number | null;
  now: number;
};

/** The parts of the `key-root` check that a declared change and `auth.keyRootPrevious` give. */
function keyRootChangeParts (detail: SetupChecksInput['keyRootDetail']): Array<{ status: SetupCheckStatus; detail: string }> {
  const out: Array<{ status: SetupCheckStatus; detail: string }> = [];
  if (detail == null) return out;
  if (detail.change != null) {
    const side = detail.runsUnder === 'to' ? 'the new root' : detail.runsUnder === 'from' ? 'the previous root' : 'neither root of the change';
    out.push({
      status: 'warn',
      detail: `A change of the key root is declared: this core runs under ${side}. Finish it with \`node bin/keys.js change-root finish\` once ` +
        'every core runs under the new root and `node bin/platform-config.js secrets rekey --from-key-root-previous` has sealed the platform rows again (`node bin/keys.js change-root status` shows where it stands).'
    });
  }
  if (detail.previous === 'not-recorded') {
    out.push({
      status: 'warn',
      detail: 'auth.keyRootPrevious is not a key root this platform records (the change is finished, or the value is wrong): remove it ' +
        'once `node bin/keys.js change-root status` shows no account transfer waiting for its links mailed again.'
    });
  }
  return out;
}

const SEVERITY: Record<SetupCheckStatus, number> = { ok: 0, info: 1, warn: 2, blocking: 3 };

/** The part of the `key-root` check that the platform store row gives. */
function keyRootRowPart (state: KeyRootStatus['state'] | null): { status: SetupCheckStatus; detail: string } | null {
  switch (state) {
    case 'match': return { status: 'ok', detail: 'The platform store row key-root/check matches the key root in effect.' };
    case 'mismatch': return {
      status: 'blocking',
      detail: 'The key root in effect is not the one the platform store row key-root/check records: a core with this configuration ' +
        'refuses to start, and the command-line tools refuse to run (`node bin/keys.js status` shows the state).'
    };
    case 'absent': return { status: 'warn', detail: 'The platform store has no key-root/check row: the next core start records the key root in effect.' };
    case 'unreadable': return {
      status: 'warn',
      detail: 'The platform store row key-root/check is not readable (written by a later release, or damaged): the key root is not checked at start.'
    };
    case 'no-root': return null;
    case null: return { status: 'warn', detail: 'The platform store row key-root/check could not be read.' };
    default: return null;
  }
}

const DAY_MS = 24 * 3600 * 1000;

function str (v: unknown): string | null {
  return typeof v === 'string' && v !== '' && v !== 'REPLACE ME' ? v : null;
}

function isHttps (url: string | null): boolean {
  return url != null && url.toLowerCase().startsWith('https://');
}

export function setupChecks (input: SetupChecksInput): SetupCheck[] {
  const { config } = input;
  const checks: SetupCheck[] = [];
  const add = (id: string, status: SetupCheckStatus, title: string, detail: string) => checks.push({ id, status, title, detail });

  // --- configuration of administration --- //
  const adminProblems = describeAdminConfig(config).problems;
  if (adminProblems.length > 0) {
    add('config', 'blocking', 'Administration configuration', adminProblems.map((p) => p.message).join('; '));
  } else {
    add('config', 'ok', 'Administration configuration', 'portal, setup and administrator session keys are valid.');
  }

  // --- topology and public address --- //
  const dnsLess = config.get('dnsLess:isActive') === true;
  const publicUrl = str(config.get('dnsLess:publicUrl'));
  const domain = str(config.get('dns:domain'));
  const coreUrl = str(config.get('core:url'));
  if (dnsLess) {
    if (publicUrl == null) {
      add('topology', 'blocking', 'Public address', 'dnsLess is on but dnsLess.publicUrl is not set: apps and the portal cannot address this platform.');
    } else {
      add('topology', isHttps(publicUrl) ? 'ok' : 'warn', 'Public address',
        `dnsLess: the API is served at ${publicUrl}` + (isHttps(publicUrl) ? '.' : ' (not HTTPS: browsers and apps expect HTTPS in production).'));
    }
  } else if (domain == null) {
    add('topology', 'blocking', 'Public address', 'Neither dnsLess.publicUrl (dnsLess) nor dns.domain is set: the platform has no public address.');
  } else {
    add('topology', 'info', 'Public address', `DNS topology: accounts are served at https://<username>.${domain}/` + (coreUrl != null ? `, this core at ${coreUrl}.` : '.'));
  }

  // --- DNS delegation (DNS topology) --- //
  if (!dnsLess && domain != null) {
    if (config.get('dns:active') === true) {
      // The master stops the boot DNS bootstrap (no `core.<domain>` record)
      // and does not start certificate issuance without dns.publicIp, even
      // when core.ip is set.
      const publicIp = str(config.get('dns:publicIp'));
      if (publicIp == null) {
        add('dns', 'blocking', 'DNS delegation', 'The embedded DNS server is on but dns.publicIp is not set: core.' + domain + ' is not published and certificate issuance is skipped (core.ip does not replace it).');
      } else {
        add('dns', 'info', 'DNS delegation',
          `At the registrar of ${domain}, the NS records must name this core's DNS server (glue address ${publicIp}); until the delegation is in place, ${domain} and its subdomains do not resolve and the DNS-01 certificate cannot be issued.`);
      }
      const port = Number(config.get('dns:port'));
      if (Number.isFinite(port) && port !== 53) {
        add('dns-port', 'warn', 'DNS port', `dns.port is ${port}: resolvers query port 53, so port 53 (UDP and TCP) of the public address must reach it (for example a Docker mapping 53:${port}).`);
      }
    } else {
      add('dns', 'info', 'DNS delegation', `DNS is served outside this core: ${domain} and *.${domain} must resolve to this core (or the proxy in front of it).`);
    }
  }

  // --- certificates --- //
  if (config.get('letsEncrypt:enabled') === true) {
    let derived: { commonName: string; challenge: string } | null = null;
    try {
      derived = deriveHostnames(config) as { commonName: string; challenge: string };
    } catch (err) {
      add('certificates', 'blocking', 'Certificates', `letsEncrypt is on but no hostname can be derived from the topology: ${(err as Error).message}`);
    }
    const atRestKey = config.get('letsEncrypt:atRestKey');
    if (typeof atRestKey !== 'string' || atRestKey === '' || atRestKey === 'REPLACE ME') {
      add('certificates-key', 'blocking', 'Certificate storage key', 'letsEncrypt.atRestKey is not set: certificates cannot be stored.');
    }
    if (derived != null) {
      const certs = input.certificates;
      const how = derived.challenge === 'dns-01'
        ? 'issued with a DNS-01 challenge, which needs the DNS delegation above to work'
        : 'issued with an HTTP-01 challenge, which needs port 80 of this host reachable from the internet';
      if (certs == null) {
        add('certificates', 'warn', 'Certificates', `${derived.commonName}: ${how}; the certificate list could not be read.`);
      } else if (certs.length === 0) {
        add('certificates', 'warn', 'Certificates', `No certificate issued yet for ${derived.commonName} (${how}).`);
      } else {
        const soonest = Math.min(...certs.map((c) => typeof c.expiresAt === 'number' ? c.expiresAt : Infinity));
        const days = Number.isFinite(soonest) ? Math.round((soonest - input.now) / DAY_MS) : null;
        add('certificates', days != null && days < 7 ? 'warn' : 'ok', 'Certificates',
          `${certs.length} certificate(s) stored` + (days != null ? `, the first expiring in ${days} day(s).` : '.'));
      }
    }
  } else {
    add('certificates', 'info', 'Certificates', 'letsEncrypt is off: TLS is terminated by this core\'s http.ssl settings or by a proxy in front of it.');
  }

  // --- migrations --- //
  if (input.pendingMigrations == null) {
    add('migrations', 'warn', 'Storage migrations', 'The migration status could not be read.');
  } else if (input.pendingMigrations > 0) {
    add('migrations', 'warn', 'Storage migrations', `${input.pendingMigrations} migration(s) not applied yet (see GET /system/migrations-status).`);
  } else {
    add('migrations', 'ok', 'Storage migrations', 'The storage schema is up to date.');
  }

  // --- first administrator --- //
  add('mfa', 'info', 'Second factor', adminMfaRequired(config)
    ? 'MFA is on: the first administrator signs in with a second factor (TOTP, enabled during setup if needed).'
    : 'MFA is off for administrators: they sign in with a password only.');
  const cfg = describeAdminConfig(config).value;
  add('registration', 'info', 'Registration while setup is pending', cfg.setup.registrationWhilePending === 'closed'
    ? 'Closed: only the first administrator\'s account can be created, from this setup.'
    : 'Open: anyone can register before setup is finished.');
  const portal = portalUrl(config);
  add('portal', portal != null ? 'ok' : 'info', 'Administration portal', portal != null
    ? `Configured at ${portal} (${cfg.portal.site != null ? `hosted site '${cfg.portal.site}'` : 'outside the platform, portal.url'}).`
    : 'No portal configured (portal.site and portal.url are null): this built-in page and the command line cover setup.');
  // --- sign-in pages: settings of the platform store a new install leaves to the portal --- //
  // (bin/init.js in floor mode writes none of them; a row or a file line sets them.)
  // An empty consent page is also how OAuth authorization is kept off: with
  // no OAuth app registered and no client metadata documents, that is info.
  const oauthUnused = input.oauthClients === 0 && !['allowList', 'any'].includes(String(config.get('oauth:clientMetadataDocuments:mode')));
  const pages: Array<{ key: string; status: SetupCheckStatus; effect: string }> = [
    { key: 'access:defaultAuthUrl', status: 'warn', effect: 'access requests answer no sign-in page address (authUrl null), so apps cannot open the sign-in popup' },
    oauthUnused
      ? { key: 'oauth:consentUrl', status: 'info', effect: 'the OAuth authorization flow is off (no OAuth app is registered yet; leave it empty to keep it off)' }
      : { key: 'oauth:consentUrl', status: 'warn', effect: 'the OAuth authorization flow answers 500 (no consent page; leave it empty only to keep OAuth authorization off)' },
    { key: 'service:account', status: 'info', effect: 'the portal, the apps and the mails have no account app to link to' }
  ];
  const unset = pages.filter((p) => str(config.get(p.key)) == null);
  if (unset.length === 0) {
    add('sign-in-pages', 'ok', 'Sign-in pages', 'access.defaultAuthUrl, oauth.consentUrl and service.account are set.');
  } else {
    const status = unset.reduce((worst, p) => SEVERITY[p.status] > SEVERITY[worst] ? p.status : worst, 'ok' as SetupCheckStatus);
    add('sign-in-pages', status, 'Sign-in pages',
      unset.map((p) => `${p.key.replace(/:/g, '.')} is not set: ${p.effect}.`).join(' ') +
      ' Set them in the portal (Platform configuration, Sign-in pages and apps), with their pages on your auth UI (app-web-user-account: /auth, /oauth2-authorize and its base URL).');
  }
  add('admin-key', 'info', 'Admin key scope', cfg.adminAccessKeyScope === 'break-glass'
    ? 'break-glass: the admin key reaches only the break-glass routes; administration goes through administrator sessions.'
    : 'full: the admin key still authenticates every /system route (auth.adminAccessKeyScope).');

  // --- cluster credentials: the rqlite HTTP API, the core-to-core calls --- //
  const credentialParts: string[] = [];
  let rqliteAuth: RqliteAuth | null = null;
  let rqliteAuthReadable = true;
  try {
    rqliteAuth = readAuthConfig(config.get('storages:engines:rqlite:auth'));
  } catch {
    // A shape the boot refuses (checkRqliteAuth): not a running core's state.
    rqliteAuthReadable = false;
  }
  const rqliteMissing = rqliteAuthReadable ? missingCredentialsWarning(config.get('storages:platform:engine'), rqliteAuth) : null;
  if (rqliteMissing != null) credentialParts.push(rqliteMissing);
  const peerAdminKey = peerAuthAdminKeyWarning(config);
  if (peerAdminKey != null) credentialParts.push(peerAdminKey);
  if (credentialParts.length > 0) {
    add('cluster-credentials', 'warn', 'Cluster credentials', credentialParts.join(' '));
  } else if (config.get('storages:platform:engine') === 'rqlite' && rqliteAuth != null) {
    add('cluster-credentials', 'ok', 'Cluster credentials', 'Credentials are set on the rqlite HTTP API (storages.engines.rqlite.auth)' +
      (sendsSignedCalls(config) ? '; the core-to-core calls are signed (cluster.peerAuth).' : '.'));
  }

  // --- key root: the configuration, then the platform store row --- //
  const keyRoot = describeKeyRoot(config);
  const parts: Array<{ status: SetupCheckStatus; detail: string }> = [];
  // A problem refuses the start of a core (auth.keyRoot not set, among others): blocking.
  if (keyRoot.problems.length > 0) parts.push({ status: 'blocking', detail: keyRoot.problems.join(' ') });
  if (keyRoot.source === 'keyRoot' && keyRoot.warnings.length === 0 && keyRoot.problems.length === 0) {
    parts.push({ status: 'ok', detail: 'auth.keyRoot is set and differs from the admin key.' });
  } else if (keyRoot.warnings.length > 0) {
    parts.push({ status: 'warn', detail: keyRoot.warnings.join(' ') });
  }
  if (parts.length > 0 && input.keyRootRow !== undefined) {
    const row = keyRootRowPart(input.keyRootRow);
    if (row != null) parts.push(row);
    parts.push(...keyRootChangeParts(input.keyRootDetail));
  }
  if (input.storeDownStartSince != null) {
    parts.push({
      status: 'blocking',
      detail: `This core started on its boot cache while the platform store did not answer (${new Date(input.storeDownStartSince).toISOString()}): ` +
        'its key root is not checked against the platform. It is checked the moment the store answers, and the core stops then ' +
        'if its key root is not the platform\'s. Bring the platform store back (the other cores, or the external rqlited).'
    });
  }
  for (const title of input.envelopesRekeyOpen ?? []) {
    parts.push({
      status: 'warn',
      detail: `A re-key of the ${title} is open on this core: run \`node bin/keys.js rekey-envelopes run\`, then remove the previous key once ` +
        '`node bin/keys.js rekey-envelopes status` shows every core done.'
    });
  }
  if (parts.length > 0) {
    const status = parts.reduce((worst, p) => SEVERITY[p.status] > SEVERITY[worst] ? p.status : worst, 'ok' as SetupCheckStatus);
    add('key-root', status, 'Key root', parts.map((p) => p.detail).join(' '));
  }
  return checks;
}
