/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

const path = require('path');

const REG_PATH = '/reg';
// Default UI assets (login button, CSS, icons) when `service.assets` is not
// set: the core serves none itself, so point at the public Pryv set rather
// than at a path nothing answers. Operators set their own for their branding.
const DEFAULT_ASSETS_DEFINITIONS = 'https://pryv.github.io/assets-pryv.me/index.json';

// The scope of the default UI assets: added after the files, the environment,
// the service information and the platform store, which all win over it.
const DEFAULTS_SCOPE = 'service-defaults';

/**
 * Sets only the leaves it derives (`service.api`, `service.register`,
 * `service.access`) in the configuration's memory scope, never the whole
 * `service` object: a copy of the other `service.*` values there would hide
 * the values held in the platform store (the memory scope outranks it). The
 * default assets go in a scope below the files, the environment, the service
 * information and the platform store.
 */
async function publicUrlToService (config) {
  const isDnsLess = config.get('dnsLess:isActive');
  const publicUrl = config.get('dnsLess:publicUrl');
  const existing = config.get('service') || {};
  if (isDnsLess && publicUrl != null) {
    // dnsLess: all endpoints on the same URL with username in path
    setDerived(config, existing, {
      api: buildUrl(publicUrl, '/{username}/'),
      register: buildUrl(publicUrl, path.join(REG_PATH, '/')),
      access: buildUrl(publicUrl, path.join(REG_PATH, '/access/'))
    });
  } else {
    // Multi-core: api uses {username}.{domain}, and reg/access use the
    // distribution-reserved subdomains `reg.{domain}` / `access.{domain}`
    // (the embedded DNS resolves both to all available cores — see
    // DnsServer.RESERVED_SERVICE_NAMES). This keeps /service/info
    // symmetric across cores and matches the v1 Pryv.io URL shape.
    // Without dns.domain: path-style on the core's own URL (see below).
    const coreUrl = config.get('core:url');
    const dnsDomain = config.get('dns:domain');
    if (coreUrl && !dnsDomain) {
      // No dns.domain, so no per-user subdomain: every endpoint is on this
      // core's URL with the username in the path, as in the dnsLess branch
      // above. This is a DNSless multi-core member (`core.url` set, no
      // `dnsLess` key: core-identity.js), or a single core whose
      // `dnsLess.isActive` comes from the shipped default (this plugin runs
      // before default-config.yml is loaded: the branch above does not see
      // it). A value the operator's files set is kept; with `serviceInfoUrl`
      // the service information fetched from it provides them, as before.
      if (config.get('serviceInfoUrl')) return;
      setDerived(config, existing, {
        api: buildUrl(coreUrl, '/{username}/'),
        register: buildUrl(coreUrl, path.join(REG_PATH, '/')),
        access: buildUrl(coreUrl, path.join(REG_PATH, '/access/'))
      }, { keepSet: true });
    } else if (coreUrl && dnsDomain) {
      const regUrl = 'https://reg.' + dnsDomain + '/';
      const accessUrl = 'https://access.' + dnsDomain + '/access/';
      // register/access URLs don't carry the `/reg/` path prefix —
      // expressApp.js maps reg.{domain}/<path> → /reg/<path> internally
      // in multi-core mode, so clients see a clean root-based URL.
      //
      setDerived(config, existing, {
        api: 'https://{username}.' + dnsDomain + '/',
        register: regUrl,
        access: accessUrl
      });
    }
  }
}

/** `keepSet`: a leaf `existing` already holds (the operator's files) is not overwritten. */
function setDerived (config, existing, derived, { keepSet = false } = {}) {
  for (const [name, value] of Object.entries(derived)) {
    if (keepSet && typeof existing[name] === 'string' && existing[name] !== '') continue;
    config.set('service:' + name, value);
  }
  if (existing.assets != null) return;
  if (typeof config.replaceScopeConfig === 'function') {
    config.replaceScopeConfig(DEFAULTS_SCOPE, { service: { assets: { definitions: DEFAULT_ASSETS_DEFINITIONS } } });
  } else {
    config.set('service:assets:definitions', DEFAULT_ASSETS_DEFINITIONS); // a minimal configuration object
  }
}

function buildUrl (url, path) {
  return decodeURI(new URL(path, url).href);
}

module.exports = {
  load: publicUrlToService,
  DEFAULT_ASSETS_DEFINITIONS,
  DEFAULTS_SCOPE
};
