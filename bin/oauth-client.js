#!/usr/bin/env node

/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// OAuth2 client CLI (curated registration mode): app-account promotion,
// registry clients, and the operator's review of developer and
// metadata-document clients.
//
// This is the only operator-CLI path for OAuth client
// registration. The HTTP POST /oauth2/register endpoint (RFC 7591
// dynamic registration in `mode: open`) is intentionally deferred.
//
// `create` is promotion-only: the user account must already exist
// (created via the regular /reg/users flow). The CLI exits 1 with a
// clear error if the username doesn't resolve.
//
// Usage (main commands; `--help` prints them all with their flags):
//   node bin/oauth-client.js create <username> [--client-id <opaque-id>] [--redirect-uri <uri>]... [--scope <s>] [--name <s>] [--logo-uri <s>] [--client-uri <s>] [--application-type web|native]
//   node bin/oauth-client.js list
//   node bin/oauth-client.js show <clientId>
//   node bin/oauth-client.js update <clientId> [--redirect-uri <uri>]... [--scope <s>] ...
//   node bin/oauth-client.js revoke <clientId> --yes
//   node bin/oauth-client.js revoke-key <jkt> --yes
//   node bin/oauth-client.js unrevoke-key <jkt> --yes
//   node bin/oauth-client.js list-revoked-keys
//   node bin/oauth-client.js list-keys [<clientId>]
//   node bin/oauth-client.js purge-grants <clientId> --yes
//   node bin/oauth-client.js unbind <clientId> [--force]
//   node bin/oauth-client.js validate <clientId> --digest <review digest>
//   node bin/oauth-client.js unvalidate <clientId>
//   node bin/oauth-client.js reject-submission <clientId> --digest <submission digest> --reason <text>
// Every command takes `--config <file>`, the configuration file the core is started with.

const path = require('path');
const { exitOnceWritten } = require('../components/utils/src/exitOnceWritten.ts');

// The program runs only when this file is executed (see the end of the file);
// the command functions are exported for tests, run against a fake platform.
function main () {
  const argv = process.argv.slice(2);
  if (argv.some((a) => a === '--help' || a === '-h')) {
    printUsage(process.stdout);
    process.exit(0);
  }
  const problem = configFileProblem(argv, process.env);
  if (problem != null) {
    console.error(problem);
    process.exit(1);
  }
  initBoiler();
  run();
}

// A core started with `--config <file>` runs this tool with the same file:
// boiler loads it as the core does (below override-config.yml, the arguments
// and the environment), but silently skips a file it cannot find, and loads
// none when the flag is repeated (it then reads a list). Refuse those before
// boiler starts, for every command, instead of acting on another core's
// storage. `--config=<file>` and the environment's `config` are the same flag.
function configFileProblem (argv, env) {
  const given = [];
  for (let k = 0; k < argv.length; k++) {
    if (argv[k] === '--config') {
      // a value starting with '-' is a flag for boiler, which then reads no file
      const next = argv[k + 1];
      if (next != null && !next.startsWith('-')) { given.push(next); k++; } else given.push('');
    } else if (argv[k].startsWith('--config=')) {
      given.push(argv[k].slice('--config='.length));
    }
  }
  if (given.length > 1) return '--config: given ' + given.length + ' times, give one file';
  const file = given.length === 1 ? given[0] : env.config;
  if (file == null || (given.length === 0 && file === '')) return null;
  if (file === '') return '--config requires a file';
  if (!require('node:fs').existsSync(path.resolve(process.cwd(), file))) return '--config: file not found: ' + file;
  return null;
}

function initBoiler () {
  require('@pryv/boiler').init({
    appName: 'oauth-client',
    baseFilesDir: path.resolve(__dirname, '../'),
    baseConfigDir: path.resolve(__dirname, '../config/'),
    extraConfigs: [{
      // stdout carries the command's output: logs go to stderr.
      scope: 'cli-logs-stderr',
      data: { logs: { console: { stderr: true } } }
    }, {
      scope: 'default-paths',
      file: path.resolve(__dirname, '../config/plugins/paths-config.js')
    }, {
      pluginAsync: require('../config/plugins/systemStreams')
    }, {
      // the purge records what it deletes
      scope: 'default-audit-path',
      file: path.resolve(__dirname, '../config/plugins/default-path.js')
    }, {
      plugin: require('../config/plugins/core-identity')
    }]
  });
}

async function run () {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.command == null) {
      printUsage(process.stderr);
      await exitOnceWritten(1);
    }

    const platform = await initPlatform();
    const {
      persistClient, removeClient, getClient,
      revokeDpopKey, unrevokeDpopKey, listRevokedDpopKeys, listDpopKeysSeen,
      computeThumbprint,
    } = require('oauth2');

    switch (args.command) {
      case 'create':
        await runCreate(platform, args, persistClient, getClient);
        break;
      case 'show':
        await runShow(platform, args, getClient, computeThumbprint);
        break;
      case 'list':
        await runList(platform, getClient, args);
        break;
      case 'check-metadata':
        await runCheckMetadata(platform, args);
        break;
      case 'refresh-metadata':
        await runRefreshMetadata(platform, args, getClient);
        break;
      case 'template-from':
        await runTemplateFrom(platform, args, getClient);
        break;
      case 'update':
        await runUpdate(platform, args, getClient, persistClient);
        break;
      case 'revoke':
        await runRevoke(platform, args, removeClient);
        break;
      case 'revoke-key':
        await runRevokeKey(platform, args, revokeDpopKey);
        break;
      case 'unrevoke-key':
        await runUnrevokeKey(platform, args, unrevokeDpopKey);
        break;
      case 'list-revoked-keys':
        await runListRevokedKeys(platform, listRevokedDpopKeys);
        break;
      case 'list-keys':
        await runListKeys(platform, args, listDpopKeysSeen, listRevokedDpopKeys);
        break;
      case 'rotate-secret':
        await runRotateSecret(platform, args, getClient, persistClient);
        break;
      case 'create-registry':
        await runCreateRegistry(platform, args, persistClient, getClient);
        break;
      case 'suspend':
      case 'resume':
        await runSetStatus(platform, args, getClient, persistClient);
        break;
      case 'purge-grants':
        await runPurgeGrants(platform, args, cliEnv.purgeClientGrants);
        break;
      case 'unbind':
        await runUnbind(platform, args);
        break;
      case 'bind':
        await runBind(platform, args, getClient);
        break;
      case 'validate':
      case 'unvalidate':
        await runValidate(platform, args, getClient, persistClient);
        break;
      case 'reject-submission':
        await runRejectSubmission(platform, args);
        break;
      default:
        console.error('Unknown command: ' + args.command);
        printUsage(process.stderr);
        await exitOnceWritten(1);
    }

    await exitOnceWritten(0);
  } catch (err) {
    console.error('Error: ' + (err.message ?? err));
    if (process.env.DEBUG === '1') console.error(err.stack);
    await exitOnceWritten(1);
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function runCreate (platform, args, persistClient, getClient) {
  checkFlags(args, 'create', CREATE_FLAGS);
  const username = args.positional[0];
  if (!username) throw new Error('create: <username> required');

  // The client row stores the account's user id, which only its home core
  // can resolve (the local users index): create runs on that core.
  const accountUserId = await localUserId(username);
  if (accountUserId == null) {
    const hostingCore = await hostingCoreOf(username);
    const { getConfig } = require('@pryv/boiler');
    const selfCore = String((await getConfig()).get('core:id') ?? 'single');
    if (hostingCore != null && hostingCore === selfCore) {
      throw new Error(
        'create: the platform maps user "' + username + '" to THIS core, but its local index\n' +
        'does not know it (user-core drift). Run bin/reconcile-user-cores.js, then retry.'
      );
    }
    if (hostingCore != null) {
      throw new Error(
        'create: user "' + username + '" is hosted on core "' + hostingCore + '", not this one.\n' +
        'Run this command on that core: the client record stores the account\'s user id,\n' +
        'which only its home core can resolve.'
      );
    }
    throw new Error(
      'create: user "' + username + '" not found.\n' +
      'Promotion-only: create the user via /reg/users first, then re-run this command.\n' +
      'operator policy: register the user first, then promote it.'
    );
  }

  if (!args.flags['redirect-uri'] || args.flags['redirect-uri'].length === 0) {
    throw new Error('create: at least one --redirect-uri is required');
  }

  // The client_id defaults to the app account's username, which keeps every
  // existing deployment working. An operator whose platform hashes usernames
  // passes an opaque one instead: the id is a key in the replicated platform
  // store (the client row, its revocation tombstone, the DPoP keys seen) and
  // travels on the wire, so with the default the username does too, whatever
  // the platform's PII mode.
  const givenId = args.flagsScalar['client-id'];
  if (givenId === true) throw new Error('create: --client-id requires a value');
  const clientId = givenId ?? username;
  const idError = oauthStorage().clientIdError(clientId);
  if (idError != null) {
    throw new Error('create: ' + (givenId != null
      ? idError.replace('client_id', '--client-id')
      : idError + ' (the account name is used as the client_id; pass --client-id <opaque-id>)'));
  }
  if (givenId != null) {
    if (await getClient(platform, clientId) != null) {
      throw new Error('create: client "' + clientId + '" already exists; pick another --client-id or revoke it first');
    }
    // An id that is also a username is that account's default client_id: the
    // client would block `create <that-user>`, or be taken for that account's.
    if (clientId !== username && (await localUserId(clientId) != null || await hostingCoreOf(clientId) != null)) {
      throw new Error(
        'create: "' + clientId + '" is an account name on this platform; a client_id must not be one.\n' +
        'Pick an id no username can take (usernames are lowercase letters, digits and "-",\n' +
        'so any id with an uppercase letter, a "." or a "~" is safe).'
      );
    }
  } else {
    // Re-running create on an existing client is how an operator rewrites a
    // record, but doing it on a row pointing at a DIFFERENT account would
    // hand that account's client to this one.
    const existing = await getClient(platform, clientId);
    if (existing != null && typeof existing.accountUserId === 'string' &&
        existing.accountUserId.length > 0 && existing.accountUserId !== accountUserId) {
      throw new Error('create: client "' + clientId + '" already exists and points at another account; revoke it first');
    }
  }
  const grantTypes = (args.flags['grant-type'] && args.flags['grant-type'].length > 0)
    ? args.flags['grant-type']
    : ['authorization_code', 'refresh_token'];
  const jwks = resolveJwks(args); // undefined when neither --jwks-file nor --jwks-json given
  const jwksUri = resolveJwksUri(args, jwks, 'create');
  const signingAlgs = parseSigningAlgs(args);
  if (signingAlgs != null && jwks == null && jwksUri == null) {
    throw new Error('create: --signing-alg needs a key set (--jwks-file, --jwks-json or --jwks-uri)');
  }
  const lifetimes = definedOnly(lifetimeFieldsFromFlags(args, 'create'));
  const logoUri = await logoUriFromFlags(args, 'create');
  const regions = await regionsFromFlags(args, 'create');

  await persistClient(platform, {
    clientId,
    redirectUris: args.flags['redirect-uri'],
    scope: scopeTokens(args.flags.scope ?? []),
    // The client name is stored in the replicated row and shown on the
    // consent screen. Defaulting it to the username would put back exactly
    // what an opaque client_id was chosen to keep out, so with one the id is
    // the better default; an operator naming the app passes --name.
    clientName: args.flagsScalar['name'] ?? (givenId != null ? clientId : username),
    clientUri: args.flagsScalar['client-uri'],
    logoUri: logoUri ?? undefined,
    ...(regions != null && regions.length > 0 ? { regions } : {}),
    grantTypes,
    applicationType: args.flagsScalar['application-type'] === 'native' ? 'native' : 'web',
    accountUserId,
    cmcOffers: parseCmcOffers(args.flags['cmc-offer']),
    ...(jwks != null ? { jwks } : {}),
    ...(jwksUri != null ? { jwksUri } : {}),
    ...(signingAlgs != null && signingAlgs.length > 0 ? { tokenEndpointAuthSigningAlgs: signingAlgs } : {}),
    ...lifetimes,
  });

  console.log('OK   client created: ' + clientId);
  if (givenId == null) {
    console.log('     note: client_id is the account username, so it is stored in the platform');
    console.log('           and sent on the wire. Use --client-id <opaque-id> to avoid that.');
  } else if (args.flagsScalar['name'] == null) {
    console.log('     note: client_name defaults to the client_id (--name sets what the');
    console.log('           consent screen shows).');
  }
  console.log('     redirect_uris: ' + args.flags['redirect-uri'].join(', '));
  console.log('     grant_types:   ' + grantTypes.join(', '));
  console.log('     account:       ' + username + ' (user id ' + accountUserId + ')');
  if (regions != null && regions.length > 0) console.log('     regions:       ' + regions.join(', '));
  printCmcOffersNote(parseCmcOffers(args.flags['cmc-offer']));
}

// A registry client has no app account: the operator registers it directly,
// on any core. Its scope is the MAXIMUM scope set in the grammar of the OAuth
// extension installed on the cores (customExtensions:oauthExtension).
async function runCreateRegistry (platform, args, persistClient, getClient) {
  checkFlags(args, 'create-registry', CREATE_REGISTRY_FLAGS);
  const clientId = args.positional[0];
  if (!clientId) throw new Error('create-registry: <clientId> required');
  const idError = oauthStorage().clientIdError(clientId);
  if (idError != null) throw new Error('create-registry: ' + idError);
  if (await getClient(platform, clientId) != null) {
    throw new Error('create-registry: client "' + clientId + '" already exists; revoke it first');
  }
  if (await cliEnv.localUserId(clientId) != null || await cliEnv.hostingCoreOf(clientId) != null) {
    throw new Error('create-registry: "' + clientId + '" is an account name on this platform; a client_id must not be one');
  }
  if (!args.flags['redirect-uri'] || args.flags['redirect-uri'].length === 0) {
    throw new Error('create-registry: at least one --redirect-uri is required');
  }
  if (!args.flags.scope || args.flags.scope.length === 0) {
    throw new Error('create-registry: at least one --scope is required (the maximum scope set)');
  }
  const authMethod = authMethodFlag(args, 'create-registry') ?? 'none';
  const jwks = resolveJwks(args);
  const jwksUri = resolveJwksUri(args, jwks, 'create-registry');
  if (authMethod === 'private_key_jwt' && jwks == null && jwksUri == null) {
    throw new Error('create-registry: --auth-method private_key_jwt needs --jwks-file, --jwks-json or --jwks-uri');
  }
  // A key set is a credential at /token whatever the method says: only with private_key_jwt.
  if ((jwks != null || jwksUri != null) && authMethod !== 'private_key_jwt') {
    throw new Error('create-registry: --jwks-file / --jwks-json / --jwks-uri go with --auth-method private_key_jwt (this client uses ' + authMethod + ')');
  }
  const signingAlgs = parseSigningAlgs(args);
  if (signingAlgs != null && authMethod !== 'private_key_jwt') {
    throw new Error('create-registry: --signing-alg goes with --auth-method private_key_jwt');
  }
  const lifetimes = definedOnly(lifetimeFieldsFromFlags(args, 'create-registry'));
  const fields = registryFieldsFromFlags(args, 'create-registry');
  const profile = definedOnly(profileFieldsFromFlags(args, 'create-registry'));
  const logoUri = await logoUriFromFlags(args, 'create-registry');
  const regions = await regionsFromFlags(args, 'create-registry');
  let secret = null;
  if (authMethod === 'client_secret_basic') {
    const { mintSecret } = require('oauth2/src/clientSecret.ts');
    secret = await mintSecret();
  }
  const grantTypes = (args.flags['grant-type'] && args.flags['grant-type'].length > 0)
    ? args.flags['grant-type']
    : ['authorization_code', 'refresh_token'];
  const audiences = args.flags.audience ?? [];
  const anyAudience = args.flagsScalar['any-audience'] === true;
  if (audiences.length === 0 && !anyAudience) {
    throw new Error('create-registry: at least one --audience is required, or --any-audience to register the client for any audience explicitly');
  }
  if (audiences.length > 0 && anyAudience) {
    throw new Error('create-registry: --audience and --any-audience exclude each other');
  }
  const allowInsecureRedirect = parseBooleanFlag(args, 'allow-insecure-redirect', 'create-registry') === true;
  // No default: an operator must never register a client as public by accident.
  const subjectType = args.flagsScalar['subject-type'];
  if (!SUBJECT_TYPES.includes(subjectType)) {
    throw new Error('create-registry: --subject-type public|pairwise is required (no default)' +
      (typeof subjectType === 'string' ? ', got "' + subjectType + '"' : '') + '. ' + SUBJECT_TYPES_HELP);
  }
  const allowFeatures = parseAllowFeatures(args);
  // The resource-server role: token introspection needs an authenticating client.
  const canIntrospect = parseBooleanFlag(args, 'can-introspect', 'create-registry') === true;
  if (canIntrospect && authMethod === 'none') {
    throw new Error('create-registry: --can-introspect needs a confidential client (--auth-method client_secret_basic or private_key_jwt)');
  }
  // The resource-server role of token exchange: an authenticating client, and
  // the audiences whose tokens it may exchange.
  const canExchange = parseBooleanFlag(args, 'can-exchange', 'create-registry') === true;
  if (canExchange && authMethod === 'none') {
    throw new Error('create-registry: --can-exchange needs a confidential client (--auth-method client_secret_basic or private_key_jwt)');
  }
  if (canExchange && anyAudience) {
    throw new Error('create-registry: --can-exchange needs --audience (the audiences whose tokens it may exchange), not --any-audience');
  }
  // The shared-access exchange role: an authenticating client, the resources
  // its sessions are issued for, and their lifetime.
  const canExchangeAccess = parseBooleanFlag(args, 'can-exchange-access', 'create-registry') === true;
  const accessExchangeTTL = parseAccessExchangeTTL(args, 'create-registry');
  checkAccessExchangeRole({
    canExchangeAccess,
    accessExchangeTTL: accessExchangeTTL ?? undefined,
    tokenEndpointAuthMethod: authMethod,
    anyAudience,
    allowedAudiences: audiences,
  }, 'create-registry', false);
  // Bound to one account (named with bind): client_credentials on its grant.
  const accountBinding = parseBooleanFlag(args, 'account-binding', 'create-registry') === true;
  await persistClient(platform, {
    clientId,
    kind: 'registry',
    redirectUris: args.flags['redirect-uri'],
    scope: scopeTokens(args.flags.scope),
    clientName: args.flagsScalar.name ?? clientId,
    clientUri: args.flagsScalar['client-uri'],
    logoUri: logoUri ?? undefined,
    ...profile,
    ...(regions != null && regions.length > 0 ? { regions } : {}),
    policyUri: fields.policyUri,
    tosUri: fields.tosUri,
    contacts: fields.contacts ?? [],
    registeredBy: process.env.USER ?? 'operator',
    registeredAt: Date.now(),
    status: 'active',
    grantTypes,
    tokenEndpointAuthMethod: authMethod,
    allowedAudiences: audiences,
    ...(anyAudience ? { anyAudience: true } : {}),
    ...(allowInsecureRedirect ? { allowInsecureRedirect: true } : {}),
    tokenResponseExtras: fields.tokenResponseExtras ?? {},
    launchTypes: fields.launchTypes ?? [],
    subjectType,
    ...(allowFeatures != null && allowFeatures.length > 0 ? { allowFeatures } : {}),
    ...(canIntrospect ? { canIntrospect: true } : {}),
    ...(canExchange ? { canExchange: true } : {}),
    ...(canExchangeAccess ? { canExchangeAccess: true } : {}),
    ...(accessExchangeTTL != null ? { accessExchangeTTL } : {}),
    ...(accountBinding ? { accountBinding: true } : {}),
    ...(secret != null ? { clientSecretHash: secret.hash } : {}),
    ...(jwks != null ? { jwks } : {}),
    ...(jwksUri != null ? { jwksUri } : {}),
    ...(signingAlgs != null && signingAlgs.length > 0 ? { tokenEndpointAuthSigningAlgs: signingAlgs } : {}),
    ...lifetimes,
  });
  console.log('OK   registry client created: ' + clientId);
  if (canIntrospect) console.log('     introspection: allowed (resource-server role)');
  if (canExchange) console.log('     token exchange: allowed for the tokens issued for ' + audiences.join(', '));
  if (canExchangeAccess) printAccessExchange({ canExchangeAccess, accessExchangeTTL, allowedAudiences: audiences });
  if (accountBinding) printAccountBinding({ accountBinding, clientId });
  console.log('     redirect_uris: ' + args.flags['redirect-uri'].join(', '));
  console.log('     grant_types:   ' + grantTypes.join(', '));
  console.log('     auth method:   ' + authMethod);
  if (authMethod === 'private_key_jwt') {
    console.log('     keys:          ' + (jwksUri != null ? jwksUri : 'inline, ' + jwks.keys.length + ' key(s)') +
      '; algorithms: ' + (signingAlgs != null && signingAlgs.length > 0 ? signingAlgs.join(', ') : '(any that fits the keys)'));
  }
  printLifetimes(lifetimes);
  printCeilings(profile);
  if (regions != null && regions.length > 0) console.log('     regions:       ' + regions.join(', '));
  console.log('     audiences:     ' + (anyAudience ? '(any audience)' : audiences.join(', ')));
  console.log('     subject type:  ' + describeSubjectType(subjectType));
  printDefaultForbids({ allowFeatures: allowFeatures ?? [] });
  if (allowInsecureRedirect) console.log('     WARN plain-http redirect URIs allowed on non-loopback hosts');
  if (secret != null) {
    console.log('     client_secret: ' + secret.plaintext);
    console.log('     (shown once: store it now)');
  }
}

async function runSetStatus (platform, args, getClient, persistClient) {
  if (!args.positional[0]) throw new Error(args.command + ': <clientId> required');
  const clientId = cliClientKey(args.positional[0]);
  const status = args.command === 'suspend' ? 'suspended' : 'active';
  const { setClientStatus, ClientReviewError } = require('oauth2/src/clientReview.ts');
  // Only the status changes, written as is (without the registration rules).
  // Approving a change is a decision of its own: resume does not take it, and
  // a change made while suspended goes live only once approved.
  let outcome;
  try {
    outcome = await setClientStatus(platform, clientId, { status, by: cliActor() });
  } catch (err) {
    if (!(err instanceof ClientReviewError)) throw err;
    if (err.code === 'unknown-client') throw new Error(args.command + ': no client "' + clientId + '"');
    if (err.code === 'needs-approval' && err.data.status === 'review') {
      throw new Error('resume: client "' + clientId + '" is under review (its redirect URIs, keys or scope changed); ' +
        'approve it with update ' + clientId + ' --approve');
    }
    if (err.code === 'needs-approval') {
      const unapproved = err.data.fields;
      throw new Error('resume: changes to ' + (unapproved.length > 0 ? unapproved.join(', ') : 'vetted fields') + ' of "' + clientId +
        '" were not approved; approve them with update ' + clientId + ' --approve, then resume');
    }
    throw err;
  }
  const existing = outcome.before;
  console.log('OK   client ' + clientId + ' is ' + status + (outcome.changed ? '' : ' (unchanged)'));
  // A client metadata document row no consent reached yet.
  if (existing.origin === 'metadata-document' && existing.metadata?.firstConsentAt == null && existing.metadata?.operatorRefreshedAt == null) {
    console.log(status === 'suspended'
      ? 'NOTE this client is provisional (no consent yet): kept while suspended; to keep its host out for good add it to\n' +
        '     oauth.clientMetadataDocuments.deniedHosts'
      : 'NOTE provisional again: pruned after oauth.clientMetadataDocuments.unconsentedRowSeconds unless a consent or\n' +
        '     refresh-metadata pins it');
  }
  if (status === 'suspended') printPurgeHint(clientId);
}

// The grants of a client outlive its suspension or revocation (each is
// deleted lazily at the user's next consent): the operator's step to end them now.
function printPurgeHint (clientId) {
  console.log();
  console.log('NEXT: to end the grants, sessions and refresh chains this client holds now (each');
  console.log('      user then consents afresh), run on EACH core of the platform:');
  console.log('        node bin/oauth-client.js purge-grants ' + clientId + ' --yes');
}

/**
 * A registry row written before the logo rules (https, no user information
 * nor fragment) may carry a logo they now refuse (and the consent screen
 * never shows): it is removed so the row stays writable. Returns the removed
 * URI, or null.
 */
function dropUnservableLogo (row) {
  if (row.kind !== 'registry' || row.logoUri == null) return null;
  const { logoUriProblem } = require('oauth2/src/clientRegistry.ts');
  if (logoUriProblem(row.logoUri) == null) return null;
  const dropped = row.logoUri;
  delete row.logoUri;
  return dropped;
}

/** A status change appended to the row's trail (bounded, oldest out). */
function withStatusChange (row, change) {
  const { MAX_STATUS_LOG } = require('oauth2/src/clientRegistry.ts');
  const log = [...(Array.isArray(row.statusLog) ? row.statusLog : []), { at: Date.now(), by: cliActor(), ...change }];
  return { ...row, statusLog: log.slice(-MAX_STATUS_LOG) };
}

async function runPurgeGrants (platform, args, purgeClientGrants) {
  checkFlags(args, 'purge-grants', PURGE_FLAGS);
  if (!args.positional[0]) throw new Error('purge-grants: <clientId> required');
  const clientId = cliClientKey(args.positional[0]);
  if (!isYes(args)) {
    throw new Error('purge-grants: refuses to run without --yes (it deletes every grant, session and refresh chain of "' +
      clientId + '" on this core; each user must consent again)');
  }
  const counts = await purgeClientGrants(clientId);
  // The accounts counted against the client's maxGrants (platform-wide rows):
  // given back, each account consenting again is counted again.
  const released = await require('oauth2/src/clientValidation.ts').releaseLevelGrants(platform, clientId);
  console.log('OK   purged on this core: ' + clientId);
  if (released > 0) console.log('     accounts released from maxGrants (platform-wide): ' + released);
  console.log('     grants deleted:        ' + counts.grants);
  console.log('     sessions deleted:      ' + counts.sessions);
  console.log('     accesses deleted:      ' + counts.accesses + ' (grants, sessions and what they created)');
  console.log('     accounts concerned:    ' + counts.accounts);
  // The chains of the deleted sessions end with them; these had no session left.
  console.log('     other refresh tokens ended:  ' + counts.refreshTokens);
  console.log();
  console.log('NOTE: this core only; run it on every core of the platform. A deleted CMC data-grant');
  console.log('      sends its counterparty no revoke notice (its reach ends all the same).');
}

const PURGE_FLAGS = { values: [], booleans: ['yes'], own: [] };

// Release the account a client registered with an account binding serves:
// until bind names another one, no account can consent to it, and the former
// account's refresh tokens and code exchanges are refused. Refused while the bound account
// still holds a live grant of the client (checked on its home core), unless
// --force.
async function runUnbind (platform, args) {
  checkFlags(args, 'unbind', UNBIND_FLAGS);
  if (!args.positional[0]) throw new Error('unbind: <clientId> required');
  const clientId = cliClientKey(args.positional[0]);
  const force = parseBooleanFlag(args, 'force', 'unbind') === true;
  const binding = await oauthStorage().getClientBinding(platform, clientId);
  if (binding == null) throw new Error('unbind: no account is bound to client "' + clientId + '"; nothing done');
  if (!force) {
    const live = await cliEnv.liveRegistryGrant(clientId, binding.userId);
    if (live == null) {
      throw new Error('unbind: the bound account (user id ' + binding.userId + ', bound on core ' + binding.coreId + ') is not hosted on\n' +
        'this core: run unbind on its home core (it checks the account holds no live grant of the client), or pass --force');
    }
    if (live) {
      throw new Error('unbind: the bound account (user id ' + binding.userId + ') still holds a live grant of "' + clientId + '".\n' +
        'Pass --force to release it all the same: no further client_credentials session is issued to it, its refresh\n' +
        'tokens are refused from then on, and the sessions already issued end within their lifetime');
    }
  }
  if (!await oauthStorage().deleteClientBinding(platform, clientId, binding)) {
    throw new Error('unbind: the binding of "' + clientId + '" changed meanwhile; nothing done (show it and retry)');
  }
  await cliEnv.auditUnbound(clientId, binding.userId);
  console.log('OK   binding released: ' + clientId + ' (was user id ' + binding.userId + ', core ' + binding.coreId + ')');
  console.log('     no account can consent to this client until bind names one.');
  if (force) {
    console.log('     --force: what still lives for the former account, and for how long:');
    console.log('       - client_credentials sessions: none issued any more; those issued end within their lifetime');
    console.log('         (five minutes at most);');
    console.log('       - refresh tokens and unexchanged codes: refused from now on (invalid_grant), on every core;');
    console.log('       - sessions already issued by a consent or a refresh: they end within the client\'s access-token');
    console.log('         lifetime (see show);');
    console.log('       - its grant (the consent) stays on the account until it is purged.');
    console.log();
    console.log('NEXT STEP: remove its grant and sessions on the former account\'s home core (core ' + binding.coreId + '):');
    console.log('     node bin/oauth-client.js purge-grants ' + clientId + ' --yes');
  }
}

const UNBIND_FLAGS = { values: [], booleans: ['force'], own: [] };

// Bind a client registered with an account binding to the account the
// operator names: the one way to bind it (no account can consent before; any
// other account is refused after). First writer wins: refused when the client is
// bound to another account, nothing done when it is bound to this one. Runs on
// the account's home core (the binding stores its user id).
async function runBind (platform, args, getClient) {
  checkFlags(args, 'bind', BIND_FLAGS);
  if (!args.positional[0]) throw new Error('bind: <clientId> required');
  const username = args.flagsScalar.username;
  if (typeof username !== 'string' || username.length === 0) throw new Error('bind: --username <name> required');
  const clientId = cliClientKey(args.positional[0]);
  const client = await getClient(platform, clientId);
  if (client == null) throw new Error('bind: no client "' + clientId + '" (see list); nothing done');
  if (client.kind !== 'registry' || client.accountBinding !== true) {
    throw new Error('bind: client "' + clientId + '" is not registered with --account-binding (update it first); nothing done');
  }
  const userId = await cliEnv.localUserId(username);
  if (userId == null) {
    const hostingCore = await cliEnv.hostingCoreOf(username);
    throw new Error(hostingCore != null
      ? 'bind: user "' + username + '" is hosted on core "' + hostingCore + '": run bind on that core (the binding stores the account\'s user id)'
      : 'bind: user "' + username + '" not found on this core; nothing done');
  }
  const coreId = String((await cliEnv.config()).get('core:id') ?? 'single');
  const { binding, created } = await oauthStorage().bindClientIfAbsent(platform, clientId, { userId, coreId, boundAt: Date.now() });
  if (binding.userId !== userId) {
    throw new Error('bind: client "' + clientId + '" is bound to another account (user id ' + binding.userId + ', core ' + binding.coreId +
      '); release it with unbind first; nothing done');
  }
  if (!created) {
    console.log('OK   client ' + clientId + ' already bound to ' + username + ' (user id ' + userId + '); nothing changed');
    return;
  }
  await cliEnv.auditBound(clientId, userId);
  console.log('OK   client bound: ' + clientId + ' serves ' + username + ' (user id ' + userId + ', core ' + coreId + ')');
  console.log('     only this account can consent to it; its consent gives the grant client_credentials reads.');
}

const BIND_FLAGS = { values: ['username'], booleans: [], own: [] };

/**
 * The account-binding lines of a create or an update. `binding`: the client's
 * stored binding, when it has one (the next step is then already done).
 */
function printAccountBinding (row, indent = '     ', binding = null) {
  console.log(indent + 'account binding: ' + (row.accountBinding === true
    ? 'serves the account named with bind (client_credentials on its grant); no account can consent before; unbind releases it'
    : 'withdrawn'));
  if (row.accountBinding === true && binding != null) {
    console.log(indent + 'bound to user id ' + binding.userId + ' (core ' + binding.coreId + '): no bind needed');
  } else if (row.accountBinding === true) {
    console.log(indent + 'NEXT STEP: name the account, on its home core:');
    console.log(indent + '      node bin/oauth-client.js bind ' + row.clientId + ' --username <name>');
  }
}

async function runShow (platform, args, getClient, computeThumbprint) {
  if (!args.positional[0]) throw new Error('show: <clientId> required');
  const clientId = cliClientKey(args.positional[0]);
  const client = await getClient(platform, clientId);
  if (!client) {
    console.error('NOT FOUND: ' + clientId);
    await exitOnceWritten(2);
  }
  // Never print full key material for the inline JWK Set: replace it with a
  // per-key RFC 7638 thumbprint summary (kid, if any). The public coordinates
  // are not secret, but an operator wants a stable fingerprint to compare
  // against, not raw curve points.
  const view = { ...client };
  // The secret's hash is offline-guessable: say only that one is set.
  if (client.clientSecretHash != null) view.clientSecretHash = '(set)';
  if (client.previousSecretHash != null) view.previousSecretHash = '(set)';
  if (client.jwks != null && Array.isArray(client.jwks.keys)) {
    view.jwks = {
      keys: client.jwks.keys.map((k) => ({
        ...(k && k.kid != null ? { kid: k.kid } : {}),
        ...(k && typeof k.kty === 'string' ? { kty: k.kty } : {}),
        ...(k && typeof k.crv === 'string' ? { crv: k.crv } : {}),
        ...(k && typeof k.alg === 'string' ? { alg: k.alg } : {}),
        thumbprint: safeThumbprint(computeThumbprint, k),
      })),
    };
  }
  console.log(JSON.stringify(view, null, 2));
  if (client.origin === 'metadata-document') printMetadataClient(client);
  await printValidation(platform, client);
  if (typeof client.previousSecretExpiresAt === 'number') {
    console.log('previous secret: ' + (client.previousSecretExpiresAt > Date.now()
      ? 'accepted until ' + new Date(client.previousSecretExpiresAt).toISOString()
      : 'expired ' + new Date(client.previousSecretExpiresAt).toISOString() + ' (refused)'));
  }
  if (client.tokenEndpointAuthMethod === 'private_key_jwt' || client.jwks != null || client.jwksUri != null) {
    console.log('assertion algorithms: ' + (Array.isArray(client.tokenEndpointAuthSigningAlgs) && client.tokenEndpointAuthSigningAlgs.length > 0
      ? client.tokenEndpointAuthSigningAlgs.join(', ') + ' (pinned)'
      : 'any of ' + require('oauth2/src/jwks.ts').CLIENT_ASSERTION_ALGS.join(', ') + ' that fits a key of the set'));
  }
  printLifetimes(client, '');
  if (client.status === 'review') {
    const last = (Array.isArray(client.statusLog) ? client.statusLog : []).filter((e) => e?.to === 'review').pop();
    let since = '';
    if (last != null) {
      since = ' since ' + new Date(last.at).toISOString();
      if (Array.isArray(last.fields)) since += ' (' + last.fields.join(', ') + ' changed)';
    }
    console.log('status: review' + since + ': refused at /authorize, the consent, /token and introspection; ' +
      'approve it with update ' + clientId + ' --approve');
  }
  if (Array.isArray(client.regions) && client.regions.length > 0) {
    console.log('regions: ' + client.regions.join(', ') + ' (refused on the cores of any other region)');
  }
  if (client.logoUri != null) {
    const { logoAllowed } = require('oauth2/src/clientRegistry.ts');
    if (!logoAllowed(client.logoUri, await cliEnv.logoHosts())) {
      console.log('logoUri: not served (not an https URL on a host of oauth.logoHosts)');
    }
  }
  if (client.kind === 'registry') {
    printCeilings(client, '');
    if (client.canExchange === true) {
      console.log('can exchange:   yes (audiences: ' + (client.allowedAudiences ?? []).join(', ') + ')');
    }
    if (client.canExchangeAccess === true) {
      console.log('can exchange access: yes (sessions issued for ' + (client.allowedAudiences ?? []).join(', ') +
        '; lifetime ' + (client.accessExchangeTTL != null ? client.accessExchangeTTL + ' s' : 'its access-token lifetime') + ')');
    }
    if (client.subjectType == null) {
      console.log('subjectType: unset, reads as public (set it with update --subject-type)');
    }
    printDefaultForbids(client, '');
    // The binding is its own platform key: shown with the row, flag or not.
    const binding = await oauthStorage().getClientBinding(platform, clientId);
    if (client.accountBinding === true || binding != null) {
      console.log('account binding: ' + (client.accountBinding === true ? 'yes' : 'withdrawn') + '; ' + (binding != null
        ? 'bound to user id ' + binding.userId + ' (core ' + binding.coreId + ', since ' + new Date(binding.boundAt).toISOString() + ')'
        : 'not bound yet: no account can consent until bind names one'));
    }
  }
  // Derived, not stored: the row carries the account's user id only.
  if (typeof client.accountUserId === 'string' && client.accountUserId.length > 0) {
    const name = await localUsername(client.accountUserId);
    console.log('account username (resolved on this core): ' +
      (name ?? '(account hosted on another core, or deleted)'));
  } else if (oauthStorage().legacyAccountUsername(client) != null) {
    console.log('LEGACY: the row still carries accountUsername; the master boot of the account\'s');
    console.log('        home core converts it to accountUserId (or run `update` on that core).');
  }
}

// The client's level (its badge on the consent screen), computed as the core
// computes it: a metadata-document client's from oauth.clientMetadataDocuments
// (the config is read for those only), a developer's from its review and its
// publisher's row.
async function validationOf (platform, client) {
  const { resolveClientValidation } = require('oauth2/src/clientValidation.ts');
  const config = client.origin === 'metadata-document' ? await cliEnv.config() : null;
  return resolveClientValidation(platform, config, client);
}

function originOf (client) {
  return client.origin ?? 'operator';
}

async function printValidation (platform, client) {
  const v = await validationOf(platform, client);
  console.log('origin: ' + originOf(client) + (client.origin === 'developer' ? ' (owner ' + client.owner?.userId + ')' : ''));
  let why;
  if (client.origin === 'metadata-document') why = 'from oauth.clientMetadataDocuments.mode';
  else if (client.origin !== 'developer') why = 'registered by the operator';
  else if (v.level === 'appValidated') why = 'app review passed ' + new Date(v.validatedAt).toISOString();
  else if (client.validation?.app != null) why = 'app review no longer matches its fields: validate it again';
  else why = v.level === 'publisherValidated' ? 'its publisher is validated' : 'not reviewed';
  console.log('validation level: ' + v.level + ' (' + why + ')');
  if (client.origin === 'developer') {
    const { validationDigest } = require('oauth2/src/clientValidation.ts');
    const digest = validationDigest(client);
    console.log('review digest:    ' + digest + '  (validate ' + client.clientId + ' --digest <this> approves the row as shown)');
    printSubmission(client, digest);
  }
}

// A submission the developer's client waits with (`pending`): its content is a
// draft event of the owner's account, read and approved on the owner's home
// core (administration route or portal); the CLI shows it and may reject it.
function printSubmission (client, rowDigest) {
  const p = client.pending;
  if (p == null) return;
  console.log('submission:       waiting since ' + new Date(p.submittedAt).toISOString() + ' (by ' + p.by + ', draft event ' + p.eventId + ')');
  console.log('                  digest ' + p.digest + (p.digest === rowDigest
    ? ' (its content is the row\'s: validate approves it)'
    : ' (its content is not live: approve it on the owner\'s home core, POST /system/admin/oauth/clients/<id>/submission/approve)'));
  console.log('                  reject it with reject-submission ' + client.clientId + ' --digest ' + p.digest + ' --reason <text>');
}

const REJECT_FLAGS = { values: ['digest', 'reason'], booleans: [], own: [] };

// Reject the submission of a developer's client: its review request taken off
// (`pending` cleared, a `reject` entry with the reason), the row otherwise
// untouched; the digest is the one show printed (a newer submission is refused).
// The CLI leaves no notice in the account and sends no mail (the account's
// home core does that for the routes).
async function runRejectSubmission (platform, args) {
  checkFlags(args, 'reject-submission', REJECT_FLAGS);
  if (!args.positional[0]) throw new Error('reject-submission: <clientId> required');
  const clientId = cliClientKey(args.positional[0]);
  const reason = args.flagsScalar?.reason;
  const { reviewReasonProblem } = require('oauth2/src/clientValidation.ts');
  const problem = reviewReasonProblem(reason);
  if (problem != null) throw new Error('reject-submission: --reason ' + problem);
  const { rejectSubmission, ClientReviewError } = require('oauth2/src/clientReview.ts');
  try {
    // (A digest starting with "--" reads as a flag: it may also follow the client id alone, as for validate.)
    const digest = typeof args.flagsScalar?.digest === 'string' ? args.flagsScalar.digest : args.positional[1];
    await rejectSubmission(platform, clientId, { digest, by: cliActor(), note: reason });
  } catch (err) {
    if (!(err instanceof ClientReviewError)) throw err;
    if (err.code === 'unknown-client') throw new Error('reject-submission: no client "' + clientId + '"');
    if (err.code === 'digest-required') {
      throw new Error('reject-submission: --digest <digest> required: the submission digest show ' + clientId + ' prints');
    }
    if (err.code === 'stale-digest') {
      throw new Error('reject-submission: the submission of "' + clientId + '" changed since the digest given: read it again with show');
    }
    throw new Error('reject-submission: "' + clientId + '" ' + err.message);
  }
  console.log('OK   submission of ' + clientId + ' rejected (the live row is unchanged)');
}

// The identity the CLI acts under, as written in a row's statusLog and its
// app review (`cli:` keeps it apart from an account id or `admin-key`, which
// the administration routes write).
function cliActor () {
  return ('cli:' + (process.env.USER ?? 'operator')).slice(0, 128);
}

// Operator app review of a developer's client: `validate` records it (the
// digest of the reviewed fields as they stand), `unvalidate` withdraws it. A
// later change of a reviewed field drops the App Validated level until the
// next `validate`. An operator's own client is App Validated by rule; a
// metadata-document client's level follows the configuration.
async function runValidate (platform, args, getClient, persistClient) {
  const command = args.command;
  if (!args.positional[0]) throw new Error(command + ': <clientId> required');
  const clientId = cliClientKey(args.positional[0]);
  const { approveClient, withdrawReview, ClientReviewError } = require('oauth2/src/clientReview.ts');
  // The operator approves the row it reviewed: the digest `show` printed
  // must still be the row's (a change in between is refused, not approved
  // unseen). Changes a client is held for are approved by update --approve.
  // (A digest starting with "--" reads as a flag: it may also follow the client id alone.)
  const given = typeof args.flagsScalar?.digest === 'string' ? args.flagsScalar.digest : args.positional[1];
  let outcome;
  try {
    outcome = command === 'validate'
      ? await approveClient(platform, clientId, { digest: given, by: cliActor(), approveChanges: false })
      : await withdrawReview(platform, clientId, { by: cliActor() });
  } catch (err) {
    if (!(err instanceof ClientReviewError)) throw err;
    if (err.code === 'unknown-client') throw new Error(command + ': no client "' + clientId + '"');
    if (err.code === 'not-applicable') throw new Error(command + ': "' + clientId + '" ' + err.message);
    if (err.code === 'digest-required') {
      throw new Error('validate: --digest <digest> required: review the client with show ' + clientId + ', then pass the review digest it prints');
    }
    if (err.code === 'stale-digest') {
      throw new Error('validate: the client "' + clientId + '" changed since the review digest given (now ' + err.data.digest + '): review it again with show');
    }
    throw err;
  }
  if (!outcome.changed) {
    console.log('OK   client ' + clientId + ' has no app review (unchanged)');
    return;
  }
  const v = await validationOf(platform, outcome.client);
  console.log('OK   client ' + clientId + (command === 'validate' ? ' validated' : ' review withdrawn') + ': level ' + v.level);
}

// Compute a key's RFC 7638 thumbprint for display; never throw out of `show`.
function safeThumbprint (computeThumbprint, jwk) {
  let key;
  try {
    key = require('oauth2/src/jwks.ts').validatePublicJwk(jwk);
  } catch (_e) {
    return '(unrecognized key)';
  }
  try {
    return computeThumbprint(key);
  } catch (_e) {
    return '(thumbprint error)';
  }
}

// One line per client: `<clientId>  <kind>  <status>  <subjectType|->
// <origin>  <validation level>`, so `list | grep public` is the audit of the
// public registry clients. A developer's client adds `owner:<userId>` to its
// origin; a metadata-document client shows `[provisional ]metadata-document
// <url>` in its place. `--origin metadata-document` lists those only,
// `--host <h>` those of one host.
async function runList (platform, getClient, args = { flags: {}, flagsScalar: {}, positional: [] }) {
  const origin = args.flagsScalar?.origin;
  const host = args.flagsScalar?.host;
  if (origin != null && origin !== 'metadata-document') throw new Error('list: --origin takes metadata-document');
  if (host != null && (typeof host !== 'string' || origin == null)) throw new Error('list: --host <host> goes with --origin metadata-document');
  const ids = await oauthStorage().listClientIds(platform);
  if (ids.length === 0) {
    console.log('(no clients registered)');
    return;
  }
  for (const id of ids) {
    const c = await getClient(platform, id);
    if (c == null) continue;
    if (origin != null && c.origin !== origin) continue;
    if (host != null && metadataHostOfRow(c) !== host.toLowerCase()) continue;
    const kind = c.kind ?? 'app-account';
    const subject = kind === 'registry' ? (c.subjectType ?? '-') : '-';
    const level = (await validationOf(platform, c)).level;
    console.log(id + '  ' + kind + '  ' + (c.status ?? 'active') + '  ' + subject +
      (c.origin === 'metadata-document'
        ? '  ' + (c.metadata?.firstConsentAt == null && c.metadata?.operatorRefreshedAt == null ? 'provisional ' : '') +
          'metadata-document ' + c.metadataUrl
        : '  ' + originOf(c) + (c.origin === 'developer' ? ' owner:' + c.owner?.userId : '')) +
      '  ' + level);
  }
}

function metadataHostOfRow (row) {
  try { return new URL(row.metadataUrl).hostname; } catch { return null; }
}

// A client named by its metadata document URL is stored under a derived key.
function cliClientKey (raw) {
  return require('oauth2/src/clientMetadataId.ts').clientKeyOf(String(raw));
}

// The commands that edit what an operator registered do not apply to a
// metadata-document client: its document and the template decide.
function refuseMetadataClientId (command, raw) {
  const { isMetadataClientKey, isMetadataClientUrl } = require('oauth2/src/clientMetadataId.ts');
  if (isMetadataClientKey(raw) || isMetadataClientUrl(raw)) {
    throw new Error(command + ': "' + raw + '" is a metadata-document client: edit its document, or the template ' +
      '(oauth.clientMetadataDocuments.client); refresh it with refresh-metadata');
  }
}

// The client authentication method of a metadata-document client and the
// document member it was read from (why a row is confidential).
function authMethodLine (row) {
  const from = {
    singular: 'from token_endpoint_auth_method',
    plural: 'from token_endpoint_auth_methods_supported',
    default: 'the document names none',
  }[row.metadata?.authMethodSource] ?? 'source not recorded';
  return 'method: ' + row.tokenEndpointAuthMethod + ', ' + from;
}

// What `show` adds for a metadata-document client.
function printMetadataClient (client) {
  const m = client.metadata ?? {};
  const at = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : '-');
  console.log('metadata document: ' + client.metadataUrl);
  console.log('     host:          ' + (metadataHostOfRow(client) ?? '-'));
  console.log('     fetched:       ' + at(m.fetchedAt) + '; reused without a fetch until ' + at(m.expiresAt));
  console.log('     last used:     ' + at(m.lastUsedAt));
  console.log('     first consent: ' + (m.firstConsentAt != null ? at(m.firstConsentAt) : '-') +
    (m.operatorRefreshedAt != null ? '; refreshed by the operator ' + at(m.operatorRefreshedAt) : ''));
  if (m.firstConsentAt == null && m.operatorRefreshedAt == null) {
    console.log('     provisional:   no consent yet; deleted (no tombstone) past oauth.clientMetadataDocuments.unconsentedRowSeconds');
  }
  console.log('     ' + authMethodLine(client));
  console.log('     reach:         the template (oauth.clientMetadataDocuments.client), applied at each fetch');
}

// check-metadata <url>: fetch and validate the document now (no cache, no
// budget), print the client row it would give, write nothing.
async function runCheckMetadata (platform, args) {
  const url = args.positional[0];
  if (!url) throw new Error('check-metadata: <url> required');
  const config = await cliEnv.config();
  const meta = require('oauth2/src/clientMetadata.ts');
  const { clientMetadataSettings } = require('oauth2/src/clientMetadataConfig.ts');
  const settings = clientMetadataSettings(config);
  if (settings.mode === 'off') {
    console.log('NOTE oauth.clientMetadataDocuments is off on this core (mode: off, or the block has problems): such a client');
    console.log('     is refused here, and the template is not in force: the reach printed below is empty.');
  }
  const refused = meta.clientIdUrlProblem(url, settings.mode === 'off' ? { ...settings, mode: 'any' } : settings, config);
  if (refused != null) throw new Error('check-metadata: ' + refused.detail + ' (' + refused.reason + ')');
  const checked = await meta.fetchAndCheckClientMetadata(url, settings);
  if (!checked.ok) throw new Error('check-metadata: document ' + checked.kind + ': ' + checked.detail);
  const row = meta.buildMetadataClientRow(url, checked.fields, settings, null, Date.now());
  console.log('OK   document valid: ' + url);
  console.log('     ' + authMethodLine(row));
  if (checked.ignored.length > 0) console.log('     members ignored: ' + checked.ignored.join(', '));
  if (checked.dropped.length > 0) console.log('     dropped (not on the document\'s host, or malformed): ' + checked.dropped.join(', '));
  const { metadata: _m, updatedAt: _u, registeredAt: _r, ...shown } = row;
  console.log(JSON.stringify(shown, null, 2));
}

// refresh-metadata <url|key>: fetch the document now (no cache, no budget)
// and rewrite the client row; prints what changed.
async function runRefreshMetadata (platform, args, getClient) {
  const raw = args.positional[0];
  if (!raw) throw new Error('refresh-metadata: <url|key> required');
  let url = raw;
  if (require('oauth2/src/clientMetadataId.ts').isMetadataClientKey(raw)) {
    const row = await getClient(platform, raw);
    if (row == null || row.origin !== 'metadata-document') throw new Error('refresh-metadata: no metadata-document client "' + raw + '"');
    url = row.metadataUrl;
  }
  const config = await cliEnv.config();
  const outcome = await require('oauth2/src/clientMetadata.ts').refreshMetadataClient(platform, config, url);
  if (!outcome.ok) throw new Error('refresh-metadata: ' + outcome.reason + ': ' + outcome.detail);
  console.log('OK   ' + (outcome.created ? 'created' : 'refreshed') + ': ' + outcome.client.clientId + '  ' + url);
  console.log('     changed: ' + (outcome.changedFields.length > 0 ? outcome.changedFields.join(', ') : '(nothing)'));
}

// template-from <clientId>: the oauth.clientMetadataDocuments.client block
// that grants a metadata-document client what this registry client may be
// granted (scope, audiences, launch types, subject type, ceiling, lifetimes,
// regions), so the two cannot drift by hand. YAML (flow style), to paste.
async function runTemplateFrom (platform, args, getClient) {
  const clientId = args.positional[0];
  if (!clientId) throw new Error('template-from: <clientId> required');
  const row = await getClient(platform, clientId);
  if (row == null) throw new Error('template-from: client "' + clientId + '" not found');
  if (row.kind !== 'registry' || row.origin === 'metadata-document') {
    throw new Error('template-from: "' + clientId + '" is not a registry client registered by the operator');
  }
  if (row.anyAudience === true || !Array.isArray(row.allowedAudiences) || row.allowedAudiences.length === 0) {
    throw new Error('template-from: "' + clientId + '" has no audience list; a template needs one (the resource URLs of this core)');
  }
  const { MAX_SYNTH_ENTRIES } = require('oauth2/src/scopeGrammar.ts');
  const q = (v) => JSON.stringify(v);
  const lines = [
    'oauth:',
    '  clientMetadataDocuments:',
    '    client:',
    '      scope: ' + q((row.scope ?? []).join(' ')),
    '      allowedAudiences: ' + q(row.allowedAudiences),
    '      launchTypes: ' + q(row.launchTypes ?? []),
    '      subjectType: ' + (row.subjectType === 'pairwise' ? 'pairwise' : 'public'),
    '      maxEntries: ' + (Number.isInteger(row.maxEntries) ? row.maxEntries : MAX_SYNTH_ENTRIES),
    '      offlineAccessAllowed: ' + (row.offlineAccessAllowed !== false),
    '      accessTokenTTL: ' + (row.accessTokenTTL ?? 'null'),
    '      refreshTokenTTL: ' + (row.refreshTokenTTL ?? 'null'),
    '      refreshTokenAbsoluteTTL: ' + (row.refreshTokenAbsoluteTTL ?? 'null'),
    '      regions: ' + q(row.regions ?? []),
  ];
  console.log(lines.join('\n'));
  if (row.subjectType == null) console.error('WARN "' + clientId + '" has no subject type (reads as public, as the template above): check it');
  console.error('NOTE allowedAudiences: a per-user entry ({username} as the first host label) is valid on every core; ' +
    'an exact entry names one core\'s resource URL');
}

const SUBJECT_TYPES = ['public', 'pairwise'];
const SUBJECT_TYPES_HELP = 'public: the subject is the user\'s stable id, an alias only when the app asks for a ' +
  'pseudonym. pairwise: always an alias, one per user and client.';

function describeSubjectType (subjectType) {
  return subjectType === 'pairwise' ? 'pairwise (always an alias)' : 'public (stable user id)';
}

// What the grants of a registry client may not do, unless allowed on the row.
function printDefaultForbids (client, indent = '     ') {
  const { defaultForbiddenFeatures } = require('oauth2/src/clientRegistry.ts');
  const forbidden = defaultForbiddenFeatures(client);
  console.log(indent + 'features forbidden on its grants: ' + (forbidden.length > 0 ? forbidden.join(', ') : '(none)') +
    (Array.isArray(client.allowFeatures) && client.allowFeatures.length > 0 ? ' (allowed: ' + client.allowFeatures.join(', ') + ')' : ''));
}

// `--allow-feature <name>` (repeatable): null when absent; `none` clears the list.
function parseAllowFeatures (args) {
  const values = args.flags['allow-feature'];
  if (values == null) {
    if (args.flagsScalar['allow-feature'] === true) throw new Error('--allow-feature requires a feature name');
    return null;
  }
  if (values.length === 1 && values[0] === 'none') return [];
  return [...new Set(values)];
}

// `--access-exchange-ttl <seconds>` (at most 90 days), `none` (update: back
// to the access-token lifetime) → seconds, 'none', or null when absent.
function parseAccessExchangeTTL (args, command) {
  const v = args.flagsScalar['access-exchange-ttl'];
  if (v == null) return null;
  if (v === 'none') {
    if (command !== 'update') throw new Error(command + ': --access-exchange-ttl takes a positive number of seconds');
    return 'none';
  }
  const { MAX_ACCESS_EXCHANGE_TTL } = require('oauth2/src/clientLifetimes.ts');
  if (!/^[1-9][0-9]*$/.test(v) || Number(v) > MAX_ACCESS_EXCHANGE_TTL) {
    throw new Error(command + ': --access-exchange-ttl takes a positive number of seconds, at most ' + MAX_ACCESS_EXCHANGE_TTL + ' (90 days)' +
      (command === 'update' ? ', or none' : ''));
  }
  return Number(v);
}

// The rules of the shared-access exchange role, on the row as it will be
// written. `withdrawHint`: say how to withdraw it (update, role kept).
function checkAccessExchangeRole (row, command, withdrawHint) {
  const hint = withdrawHint ? '; or withdraw the role with --can-exchange-access false' : '';
  if (row.accessExchangeTTL != null && row.canExchangeAccess !== true) {
    throw new Error(command + ': --access-exchange-ttl goes with --can-exchange-access');
  }
  if (row.canExchangeAccess !== true) return;
  if (row.tokenEndpointAuthMethod !== 'client_secret_basic' && row.tokenEndpointAuthMethod !== 'private_key_jwt') {
    throw new Error(command + ': --can-exchange-access needs a confidential client (--auth-method client_secret_basic or private_key_jwt)' + hint);
  }
  if (row.anyAudience === true || !Array.isArray(row.allowedAudiences) || row.allowedAudiences.length === 0) {
    throw new Error(command + ': --can-exchange-access needs --audience (the resources its sessions are issued for), not --any-audience' + hint);
  }
}

function printAccessExchange (row) {
  console.log('     access exchange: ' + (row.canExchangeAccess === true
    ? 'allowed, read-only sessions issued for ' + (row.allowedAudiences ?? []).join(', ') + ', lifetime ' +
      (row.accessExchangeTTL != null ? row.accessExchangeTTL + ' s' : 'its access-token lifetime') + ' at most'
    : 'withdrawn'));
}

// A boolean flag: bare (true), or `true` / `false`; anything else is refused.
function parseBooleanFlag (args, name, command) {
  const v = args.flagsScalar[name];
  if (v == null) return null;
  if (v === true || v === 'true') return true;
  if (v === 'false') return false;
  throw new Error(command + ': --' + name + ' takes no value, or true / false (got "' + v + '")');
}

// The flags a command reads. `values` need a value (refused bare), `booleans`
// take none (or true / false), `own` are checked by the command itself.
// Anything else is refused: a mistyped flag must not report success.
const COMMON_VALUES = [
  'redirect-uri', 'scope', 'grant-type', 'name', 'client-uri', 'logo-uri', 'jwks-file', 'jwks-json', 'jwks-uri', 'signing-alg',
  'access-token-ttl', 'refresh-token-ttl', 'refresh-token-absolute-ttl', 'region',
];
const COMMON_BOOLEANS = ['offline-access'];
const APP_ACCOUNT_VALUES = ['application-type', 'cmc-offer'];
const REGISTRY_VALUES = [
  'audience', 'policy-uri', 'tos-uri', 'contact', 'extra', 'launch-type', 'auth-method',
  'localized-name', 'description', 'localized-description', 'software-id', 'max-entries', 'access-exchange-ttl',
];
const CREATE_FLAGS = {
  values: [...COMMON_VALUES, ...APP_ACCOUNT_VALUES],
  booleans: [...COMMON_BOOLEANS],
  own: ['client-id'],
};
const CREATE_REGISTRY_FLAGS = {
  values: [...COMMON_VALUES, ...REGISTRY_VALUES],
  booleans: [...COMMON_BOOLEANS, 'any-audience', 'allow-insecure-redirect', 'can-introspect', 'can-exchange', 'can-exchange-access', 'account-binding'],
  own: ['subject-type', 'allow-feature'],
};
const UPDATE_FLAGS = {
  values: [...COMMON_VALUES, ...REGISTRY_VALUES, ...APP_ACCOUNT_VALUES],
  booleans: [...COMMON_BOOLEANS, 'any-audience', 'allow-insecure-redirect', 'yes', 'can-introspect', 'can-exchange', 'can-exchange-access', 'approve',
    'account-binding'],
  own: ['subject-type', 'allow-feature', 'client-id'],
};
// Flags that only mean something on a registry row.
const REGISTRY_ONLY_FLAGS = [...REGISTRY_VALUES, 'any-audience', 'allow-insecure-redirect', 'subject-type', 'allow-feature', 'approve', 'can-exchange',
  'can-exchange-access', 'account-binding'];

// Flags every command takes: `--config <file>`, the configuration file the
// core is started with (boiler loads it, see configFileProblem()).
const GLOBAL_VALUES = ['config'];

function checkFlags (args, command, known) {
  const values = [...GLOBAL_VALUES, ...known.values];
  for (const name of [...Object.keys(args.flags), ...Object.keys(args.flagsScalar)]) {
    if (!values.includes(name) && !known.booleans.includes(name) && !known.own.includes(name)) {
      throw new Error(command + ': unknown flag --' + name);
    }
    if (values.includes(name) && args.flagsScalar[name] === true) {
      throw new Error(command + ': --' + name + ' requires a value');
    }
  }
}

// `--scope` values: one value may hold several space-separated tokens.
function scopeTokens (values) {
  return values.flatMap((s) => s.split(/\s+/).filter((t) => t !== ''));
}

const AUTH_METHODS = ['none', 'client_secret_basic', 'private_key_jwt'];

function authMethodFlag (args, command) {
  const method = args.flagsScalar['auth-method'];
  if (method != null && !AUTH_METHODS.includes(method)) {
    throw new Error(command + ': --auth-method must be none, client_secret_basic or private_key_jwt');
  }
  return method ?? null;
}

// `--extra key=value` values: true, false and numbers are stored as such.
function parseExtras (values, command) {
  const extras = {};
  for (const kv of values) {
    const eq = kv.indexOf('=');
    if (eq <= 0) throw new Error(command + ': --extra expects key=value, got "' + kv + '"');
    const raw = kv.slice(eq + 1);
    extras[kv.slice(0, eq)] = raw === 'true' ? true : raw === 'false' ? false : (/^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw);
  }
  return extras;
}

/**
 * The descriptive registry fields given on the command line, parsed the same
 * way by create-registry and update; absent flags are left out. `none` clears
 * a field (as for --allow-feature): undefined for a URI, empty for a list.
 */
function registryFieldsFromFlags (args, command) {
  const fields = {};
  for (const [flag, key] of [['policy-uri', 'policyUri'], ['tos-uri', 'tosUri']]) {
    const v = args.flagsScalar[flag];
    if (v != null) fields[key] = v === 'none' ? undefined : v;
  }
  const isClear = (values) => values.length === 1 && values[0] === 'none';
  for (const [flag, key] of [['contact', 'contacts'], ['launch-type', 'launchTypes']]) {
    const values = args.flags[flag];
    if (values != null) fields[key] = isClear(values) ? [] : values;
  }
  if (args.flags.extra != null) {
    fields.tokenResponseExtras = isClear(args.flags.extra) ? {} : parseExtras(args.flags.extra, command);
  }
  return fields;
}

/**
 * The registry profile from the flags (create-registry and update; absent
 * flags left out, `none` maps to undefined, which clears on update):
 * localized name, description (a text, or one per language), software id,
 * entry ceiling. Shapes are checked again on write.
 */
function profileFieldsFromFlags (args, command) {
  const fields = {};
  const isClear = (values) => values.length === 1 && values[0] === 'none';
  const names = args.flags['localized-name'];
  if (names != null) fields.name = isClear(names) ? undefined : parseLocalized(names, 'localized-name', command);
  const description = args.flagsScalar.description;
  const descriptions = args.flags['localized-description'];
  if (description != null && descriptions != null) {
    throw new Error(command + ': --description and --localized-description exclude each other');
  }
  if (description != null) fields.description = description === 'none' ? undefined : description;
  if (descriptions != null) fields.description = isClear(descriptions) ? undefined : parseLocalized(descriptions, 'localized-description', command);
  const softwareId = args.flagsScalar['software-id'];
  if (softwareId != null) fields.softwareId = softwareId === 'none' ? undefined : softwareId;
  const maxEntries = args.flagsScalar['max-entries'];
  if (maxEntries != null) {
    if (maxEntries === 'none') {
      fields.maxEntries = undefined;
    } else {
      if (!/^[1-9][0-9]*$/.test(maxEntries)) throw new Error(command + ': --max-entries takes a positive number, or none');
      fields.maxEntries = Number(maxEntries);
    }
  }
  return fields;
}

// `<lang>=<text>` values → `{ <lang>: text }` (a language given twice is refused).
function parseLocalized (values, flag, command) {
  const texts = {};
  for (const v of values) {
    const eq = v.indexOf('=');
    if (eq <= 0) throw new Error(command + ': --' + flag + ' expects <language>=<text>, got "' + v + '"');
    const lang = v.slice(0, eq);
    if (Object.hasOwn(texts, lang)) throw new Error(command + ': --' + flag + ' gives "' + lang + '" twice');
    texts[lang] = v.slice(eq + 1);
  }
  return texts;
}

/**
 * `--logo-uri`: undefined when absent, null for `none` (cleared on update),
 * else the URI, which must be https on a host of `oauth.logoHosts` (the
 * consent screen shows no other logo).
 */
async function logoUriFromFlags (args, command) {
  const v = args.flagsScalar['logo-uri'];
  if (v == null) return undefined;
  if (v === 'none') return null;
  const { logoUriProblem, logoAllowed } = require('oauth2/src/clientRegistry.ts');
  const problem = logoUriProblem(v);
  if (problem != null) throw new Error(command + ': --logo-uri: ' + problem);
  const hosts = await cliEnv.logoHosts();
  if (!logoAllowed(v, hosts)) {
    throw new Error(command + ': --logo-uri: host "' + new URL(v).host + '" is not in oauth.logoHosts (' +
      (hosts.length > 0 ? hosts.join(', ') : 'empty: no logo is accepted') + ')');
  }
  return v;
}

/**
 * `--region <key>` (repeatable): null when absent, [] for `none`. A region
 * this platform's `hostings` does not declare is refused (the client would
 * be refused on every core).
 */
async function regionsFromFlags (args, command) {
  const values = args.flags.region;
  if (values == null) return null;
  if (values.length === 1 && values[0] === 'none') return [];
  const regions = [...new Set(values)];
  const known = await cliEnv.platformRegions();
  const unknown = regions.filter((r) => !known.includes(r));
  if (unknown.length > 0) {
    throw new Error(command + ': --region ' + unknown.join(', ') + ': not a region of this platform (' + known.join(', ') + ')');
  }
  return regions;
}

// The entry ceiling of a registry client (own, or the platform bound).
function printCeilings (row, indent = '     ') {
  const { MAX_SYNTH_ENTRIES } = require('oauth2/src/scopeGrammar.ts');
  console.log(indent + 'max entries:   ' + (row.maxEntries != null
    ? row.maxEntries + ' per authorization'
    : MAX_SYNTH_ENTRIES + ' per authorization (platform bound)'));
}

// A copy with object keys in sorted order and undefined members dropped (for comparison).
function sortedKeys (v) {
  if (Array.isArray(v)) return v.map(sortedKeys);
  if (v == null || typeof v !== 'object') return v;
  return Object.fromEntries(Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => [k, sortedKeys(v[k])]));
}

function isYes (args) {
  return args.flagsScalar.yes === true || args.flagsScalar.yes === 'true';
}

async function runUpdate (platform, args, getClient, persistClient) {
  const clientId = args.positional[0];
  if (!clientId) throw new Error('update: <clientId> required');
  // Silently ignoring it would report success on a migration that did not
  // happen: the id keys the record, so it cannot be rewritten in place.
  if (args.flagsScalar['client-id'] != null) {
    throw new Error(
      'update: client_id cannot be changed; revoke this client and create it again\n' +
      'with --client-id (its existing tokens and refresh chains die with the revoke).'
    );
  }
  refuseMetadataClientId('update', clientId);
  checkFlags(args, 'update', UPDATE_FLAGS);
  const existing = await getClient(platform, clientId);
  if (!existing) throw new Error('update: client "' + clientId + '" not found');
  for (const flag of REGISTRY_ONLY_FLAGS) {
    if ((args.flags[flag] != null || args.flagsScalar[flag] != null) && existing.kind !== 'registry') {
      throw new Error('update: --' + flag + ' applies to registry clients only');
    }
  }

  const merged = {
    ...existing,
    redirectUris: args.flags['redirect-uri'] ?? existing.redirectUris,
    scope: args.flags.scope != null ? scopeTokens(args.flags.scope) : existing.scope,
    clientName: args.flagsScalar['name'] ?? existing.clientName,
    clientUri: args.flagsScalar['client-uri'] ?? existing.clientUri,
    grantTypes: args.flags['grant-type'] ?? existing.grantTypes,
    applicationType: args.flagsScalar['application-type'] === 'native'
      ? 'native'
      : (args.flagsScalar['application-type'] === 'web' ? 'web' : existing.applicationType),
    cmcOffers: args.flags['cmc-offer'] != null
      ? parseCmcOffers(args.flags['cmc-offer'])
      : existing.cmcOffers,
  };
  const profileFields = profileFieldsFromFlags(args, 'update');
  for (const [key, value] of Object.entries({ ...registryFieldsFromFlags(args, 'update'), ...profileFields })) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  // `--logo-uri none` clears the logo.
  const logoUri = await logoUriFromFlags(args, 'update');
  if (logoUri === null) delete merged.logoUri;
  else if (logoUri !== undefined) merged.logoUri = logoUri;
  const droppedLogo = dropUnservableLogo(merged);
  const regions = await regionsFromFlags(args, 'update');
  if (regions != null) {
    if (regions.length > 0) merged.regions = regions;
    else delete merged.regions;
  }
  // The subject type: a legacy registry row without one is repaired on its
  // first update; changing the mode a client's grants see needs --yes.
  let subjectNote = null;
  const wantedSubject = args.flagsScalar['subject-type'];
  if (existing.kind === 'registry') {
    if (wantedSubject == null && existing.subjectType == null) {
      throw new Error('update: this client has no subject type; pass --subject-type public|pairwise');
    }
    if (wantedSubject != null) {
      if (!SUBJECT_TYPES.includes(wantedSubject)) {
        throw new Error('update: --subject-type must be public or pairwise' +
          (typeof wantedSubject === 'string' ? ', got "' + wantedSubject + '"' : ''));
      }
      // A row without a subject type reads as public.
      const effective = existing.subjectType ?? 'public';
      if (wantedSubject !== effective && !isYes(args)) {
        throw new Error('update: changing the subject type of "' + clientId + '" from ' + effective + ' to ' +
          wantedSubject + ' affects every future consent; re-run with --yes');
      }
      merged.subjectType = wantedSubject;
      if (wantedSubject !== effective) subjectNote = { from: effective, to: wantedSubject };
    }
  }
  if (args.flags.audience != null) {
    merged.allowedAudiences = args.flags.audience;
    delete merged.anyAudience;
  }
  if (args.flagsScalar['any-audience'] != null) {
    if (args.flags.audience != null) throw new Error('update: --audience and --any-audience exclude each other');
    if (parseBooleanFlag(args, 'any-audience', 'update') === true) {
      merged.anyAudience = true;
      merged.allowedAudiences = [];
    } else {
      delete merged.anyAudience;
    }
  }
  if (args.flagsScalar['allow-insecure-redirect'] != null) {
    // `--allow-insecure-redirect false` withdraws the permission.
    if (parseBooleanFlag(args, 'allow-insecure-redirect', 'update') === true) merged.allowInsecureRedirect = true;
    else delete merged.allowInsecureRedirect;
  }
  const allowFeatures = parseAllowFeatures(args);
  if (allowFeatures != null) {
    if (allowFeatures.length > 0) merged.allowFeatures = allowFeatures;
    else delete merged.allowFeatures;
  }
  // Not read any more: apiEndpoint follows the grant (sent unless aliased).
  delete merged.omitApiEndpoint;
  // Replace the key set only when --jwks-file / --jwks-json / --jwks-uri is
  // given (inline and by reference exclude each other); otherwise keep it.
  const jwks = resolveJwks(args);
  const jwksUri = resolveJwksUri(args, jwks, 'update');
  if (jwks != null) {
    merged.jwks = jwks;
    delete merged.jwksUri;
  }
  if (jwksUri != null) {
    merged.jwksUri = jwksUri;
    delete merged.jwks;
  }
  const signingAlgs = parseSigningAlgs(args);
  if (signingAlgs != null) {
    if (signingAlgs.length > 0) merged.tokenEndpointAuthSigningAlgs = signingAlgs;
    else delete merged.tokenEndpointAuthSigningAlgs;
  }
  const lifetimeFields = lifetimeFieldsFromFlags(args, 'update');
  for (const [key, value] of Object.entries(lifetimeFields)) {
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  const secret = existing.kind === 'registry'
    ? await updateAuthMethod(existing, merged, args, jwks != null || jwksUri != null, signingAlgs != null && signingAlgs.length > 0)
    : null;
  // `--can-introspect` (bare / true / false): the resource-server role.
  const canIntrospect = parseBooleanFlag(args, 'can-introspect', 'update');
  if (canIntrospect === true) {
    const confidential = (typeof merged.clientSecretHash === 'string' && merged.clientSecretHash.length > 0) || hasKeys(merged);
    if (!confidential) throw new Error('update: --can-introspect needs a confidential client (a secret or a key set on file)');
    merged.canIntrospect = true;
  } else if (canIntrospect === false) {
    delete merged.canIntrospect;
  }
  // `--can-exchange` (bare / true / false): the token exchange role. Checked
  // on the row as it will be written (auth method and audiences included).
  const canExchange = parseBooleanFlag(args, 'can-exchange', 'update');
  if (canExchange === true) merged.canExchange = true;
  else if (canExchange === false) delete merged.canExchange;
  if (merged.canExchange === true) {
    if (merged.tokenEndpointAuthMethod !== 'client_secret_basic' && merged.tokenEndpointAuthMethod !== 'private_key_jwt') {
      throw new Error('update: --can-exchange needs a confidential client (--auth-method client_secret_basic or private_key_jwt)' +
        (canExchange == null ? '; or withdraw the role with --can-exchange false' : ''));
    }
    if (merged.anyAudience === true || !Array.isArray(merged.allowedAudiences) || merged.allowedAudiences.length === 0) {
      throw new Error('update: --can-exchange needs --audience (the audiences whose tokens it may exchange), not --any-audience' +
        (canExchange == null ? '; or withdraw the role with --can-exchange false' : ''));
    }
  }
  // `--can-exchange-access` (bare / true / false) and `--access-exchange-ttl`
  // (seconds, or none): the shared-access exchange role, checked on the row
  // as it will be written. Withdrawing the role drops its lifetime too.
  const canExchangeAccess = parseBooleanFlag(args, 'can-exchange-access', 'update');
  const accessExchangeTTL = parseAccessExchangeTTL(args, 'update');
  if (canExchangeAccess === true) merged.canExchangeAccess = true;
  else if (canExchangeAccess === false) {
    delete merged.canExchangeAccess;
    if (accessExchangeTTL == null) delete merged.accessExchangeTTL;
  }
  if (accessExchangeTTL === 'none') delete merged.accessExchangeTTL;
  else if (accessExchangeTTL != null) merged.accessExchangeTTL = accessExchangeTTL;
  checkAccessExchangeRole(merged, 'update', canExchangeAccess == null);
  // `--account-binding` (bare / true / false): checked with the whole row by
  // the registry rules (private_key_jwt, one fixed audience). Withdrawing it
  // keeps the binding (show, unbind).
  const accountBinding = parseBooleanFlag(args, 'account-binding', 'update');
  if (accountBinding === true) merged.accountBinding = true;
  else if (accountBinding === false) delete merged.accountBinding;
  // A row written before accountUserId: convert it when the account is on this
  // core (same operation as the master-boot migration), so this whole-row write
  // does not re-install the old field after the boot converted it.
  const row = (await oauthStorage().convertClientAccount(merged, localUserId)) ?? merged;
  // The vetting: a change of what the client was vetted on puts it under review.
  const vetting = vettingChange(existing, row, args);
  if (vetting != null && vetting.to !== (existing.status ?? 'active')) row.status = vetting.to;
  // Nothing changed (e.g. the same --subject-type again): no write, so the
  // row's version (and every consent in flight for it) stays as it is.
  const { updatedAt: _before, ...existingRest } = existing;
  const { updatedAt: _after, ...rowRest } = row;
  if (vetting?.entry == null && JSON.stringify(sortedKeys(existingRest)) === JSON.stringify(sortedKeys(rowRest))) {
    console.log('OK   client unchanged: ' + clientId);
    return;
  }
  await persistClient(platform, vetting?.entry != null ? withStatusChange(row, vetting.entry) : row);
  console.log('OK   client updated: ' + clientId);
  if (args.flags['cmc-offer'] != null) printCmcOffersNote(row.cmcOffers);
  if (droppedLogo != null) console.log('     logoUri cleared: ' + droppedLogo + ' (not https: never served)');
  if (vetting?.entry != null) printVetting(clientId, vetting);
  if (existing.kind === 'registry') {
    const { narrowedGrantFields } = require('oauth2/src/clientRegistry.ts');
    const narrowed = narrowedGrantFields(existing, row);
    if (narrowed.length > 0) {
      console.log('     live grants:   keep what they were given (' + narrowed.join(', ') + ' narrowed); to end them on each core:');
      console.log('        node bin/oauth-client.js purge-grants ' + clientId + ' --yes');
    }
  }
  if (row !== merged) console.log('     converted the account reference to the user id');
  if (existing.kind === 'registry' && wantedSubject != null) {
    console.log('     subject type:  ' + describeSubjectType(merged.subjectType));
  }
  if (row.tokenEndpointAuthMethod !== existing.tokenEndpointAuthMethod) {
    console.log('     auth method:   ' + row.tokenEndpointAuthMethod + ' (was ' + (existing.tokenEndpointAuthMethod ?? '(unset)') + ')');
  }
  // Introspection refuses a public caller at run time; say so rather than
  // leave a role that silently does nothing.
  if (row.canIntrospect === true && !(typeof row.clientSecretHash === 'string' && row.clientSecretHash.length > 0) && !hasKeys(row)) {
    console.log('     WARN introspection role kept on a public client: refused until it has a secret or a key set ' +
      '(--can-introspect false withdraws it)');
  }
  if (canExchange != null) {
    console.log('     token exchange: ' + (row.canExchange === true
      ? 'allowed for the tokens issued for ' + (row.allowedAudiences ?? []).join(', ')
      : 'withdrawn'));
  }
  if (canExchangeAccess != null || accessExchangeTTL != null) printAccessExchange(row);
  if (accountBinding != null) {
    printAccountBinding(row, '     ', await oauthStorage().getClientBinding(platform, row.clientId ?? existing.clientId));
  }
  // The flags that widen what the client may do, echoed as create-registry does.
  if (args.flags.audience != null || args.flagsScalar['any-audience'] != null) {
    console.log('     audiences:     ' + (row.anyAudience === true ? '(any audience)' : (row.allowedAudiences ?? []).join(', ')));
  }
  if (args.flagsScalar['allow-insecure-redirect'] != null) {
    console.log(row.allowInsecureRedirect === true
      ? '     WARN plain-http redirect URIs allowed on non-loopback hosts'
      : '     plain-http redirect URIs refused on non-loopback hosts');
  }
  if (args.flags['allow-feature'] != null) printDefaultForbids(row);
  if (Object.keys(lifetimeFields).length > 0) printLifetimes(row);
  if (Object.hasOwn(profileFields, 'maxEntries')) printCeilings(row);
  if (regions != null) console.log('     regions:       ' + (regions.length > 0 ? regions.join(', ') : '(every region)'));
  if (secret != null) {
    console.log('     client_secret: ' + secret.plaintext);
    console.log('     (shown once: store it now)');
  }
  if (subjectNote != null) {
    console.log();
    console.log('NOTE: existing grants keep their current subject and their sessions keep');
    console.log('      working; each user sees the change of identity mode, and must');
    console.log('      acknowledge it, at their next consent (' + subjectNote.from + ' to ' + subjectNote.to + ').');
  }
}

/**
 * The vetting outcome of an update of a registry client, or null (other
 * kinds). A change of a vetted field (`VETTED_FIELDS`: where its codes and
 * tokens land, how it authenticates, what it reaches, for how long) moves an
 * active client to `review` (refused everywhere until approved) unless the
 * operator approves it in the same command (`--approve`); `--approve` alone
 * approves a client under review. A suspended client stays suspended: its
 * trail records the change, which `resume` refuses until `--approve`
 * approves it (the client staying suspended). Each such change is an entry
 * of the row's status trail.
 */
function vettingChange (existing, row, args) {
  if (existing.kind !== 'registry') return null;
  const { changedVettedFields } = require('oauth2/src/clientRegistry.ts');
  const approve = parseBooleanFlag(args, 'approve', 'update') === true;
  const fields = changedVettedFields(existing, row);
  const from = existing.status ?? 'active';
  const withFields = fields.length > 0 ? { fields } : {};
  if (approve) {
    // A suspended client stays suspended: the approval covers the changes
    // recorded meanwhile, so that `resume` may put it back.
    if (from === 'suspended') {
      if (fields.length === 0 && unapprovedChanges(existing) == null) return { to: from, entry: null };
      return { to: from, entry: { from, to: from, reason: 'approve', ...withFields } };
    }
    if (from === 'active' && fields.length === 0) return { to: from, entry: null };
    return { to: 'active', entry: { from, to: 'active', reason: 'approve', ...withFields } };
  }
  if (fields.length === 0) return { to: from, entry: null };
  const to = from === 'active' ? 'review' : from;
  return { to, entry: { from, to, reason: 'review', ...withFields } };
}

/**
 * The vetted fields changed and not approved since (the `review` entries of
 * the trail after its last `approve`), or null when there are none.
 */
function unapprovedChanges (row) {
  return require('oauth2/src/clientReview.ts').unapprovedChanges(row);
}

function printVetting (clientId, vetting) {
  const fields = vetting.entry.fields ?? [];
  const what = fields.length > 0 ? fields.join(', ') + ' changed' : 'no change';
  if (vetting.entry.reason === 'approve') {
    console.log('     status:        ' + vetting.to + ' (approved; ' + what + ')' + (vetting.to === 'suspended' ? ': resume it to put it back in service' : ''));
  } else if (vetting.to === 'review') {
    console.log('     status:        review (' + what + '): /authorize, the consent, /token and introspection');
    console.log('                    refuse this client until approved: update ' + clientId + ' --approve');
  } else {
    console.log('     status:        ' + vetting.to + ' (' + what + '; recorded' + (vetting.to === 'suspended' ? ': approve it with update ' + clientId + ' --approve before resume' : '') + ')');
  }
}

/**
 * `update --auth-method` on a registry row: the credentials on file follow the
 * method (authentication at /token keys on them), so a change drops the ones
 * of the old method. A new client_secret_basic mints a secret (returned, to be
 * printed once); a move to none needs --yes. Mutates `merged`.
 */
async function updateAuthMethod (existing, merged, args, keysGiven, algsGiven) {
  const from = existing.tokenEndpointAuthMethod ?? '(unset)';
  const to = authMethodFlag(args, 'update') ?? from;
  if (keysGiven && to !== 'private_key_jwt') {
    throw new Error('update: --jwks-file / --jwks-json / --jwks-uri go with --auth-method private_key_jwt (this client uses ' + to + ')');
  }
  if (algsGiven && to !== 'private_key_jwt') {
    throw new Error('update: --signing-alg goes with --auth-method private_key_jwt (this client uses ' + to + ')');
  }
  if (to === from) return null;
  merged.tokenEndpointAuthMethod = to;
  if (to === 'none') {
    if (!isYes(args)) {
      throw new Error('update: changing the client authentication of "' + existing.clientId + '" from ' + from +
        ' to none makes it a public client (its refresh tokens are then redeemed without client authentication); re-run with --yes');
    }
    dropSecrets(merged);
    dropKeys(merged);
    return null;
  }
  if (to === 'private_key_jwt') {
    if (merged.jwks == null && merged.jwksUri == null) {
      throw new Error('update: --auth-method private_key_jwt needs --jwks-file, --jwks-json or --jwks-uri');
    }
    dropSecrets(merged);
    return null;
  }
  const { mintSecret } = require('oauth2/src/clientSecret.ts');
  const secret = await mintSecret();
  dropSecrets(merged);
  merged.clientSecretHash = secret.hash;
  dropKeys(merged);
  return secret;
}

// The credentials of one method, dropped when the client moves to another.
function dropSecrets (row) {
  delete row.clientSecretHash;
  delete row.previousSecretHash;
  delete row.previousSecretExpiresAt;
}

function dropKeys (row) {
  delete row.jwks;
  delete row.jwksUri;
  delete row.tokenEndpointAuthSigningAlgs;
}

// A key set on file, inline or by reference.
function hasKeys (row) {
  return (row.jwks != null && Array.isArray(row.jwks.keys) && row.jwks.keys.length > 0) ||
    (typeof row.jwksUri === 'string' && row.jwksUri.length > 0);
}

async function runRevoke (platform, args, removeClient) {
  const raw = args.positional[0];
  if (!raw) throw new Error('revoke: <clientId> required');
  if (!isYes(args)) {
    throw new Error('revoke: refuses to run without --yes (operator-revoke is a footgun)');
  }
  const clientId = cliClientKey(raw);
  const existing = await oauthStorage().getClient(platform, clientId);
  // A mistyped id would write a tombstone for an id nobody uses and report success.
  if (existing == null) throw new Error('revoke: no client "' + clientId + '" (see list); nothing done');
  await removeClient(platform, clientId);
  // The accounts counted against the client's maxGrants: a new registration starts from none.
  await require('oauth2/src/clientValidation.ts').releaseLevelGrants(platform, clientId);
  console.log('OK   client revoked: ' + clientId);
  console.log('     every code, refresh token, session and consent issued for this client before now is void.');
  if (existing?.origin === 'metadata-document') {
    console.log();
    console.log('NOTE: a metadata-document client (' + existing.metadataUrl + '): the URL may register again');
    console.log('      (the next authorization naming it creates the client again) and will be asked for a new');
    console.log('      consent. To keep it out, add its host to oauth.clientMetadataDocuments.deniedHosts');
    console.log('      (or remove it from allowedHosts).');
  }
  console.log();
  console.log('NOTE: the client row is removed (no new grants, refresh dies) AND a');
  console.log('      cluster-wide revoke tombstone is written. Every core stops the');
  console.log('      app\'s LIVE access tokens within oauth.clientRevokeCheckSeconds');
  console.log('      (default 30s) — read locally from PlatformDB, no cross-core bus.');
  console.log('      Re-registering the same client id does NOT clear the tombstone:');
  console.log('      tokens minted before the revoke stay dead, tokens of the new');
  console.log('      registration are honoured.');
  if (await oauthStorage().getClientBinding(platform, clientId) != null) {
    console.log();
    console.log('NOTE: the client\'s account binding is kept: a registration under the same id serves');
    console.log('      the same account. Release it with: node bin/oauth-client.js unbind ' + clientId);
  }
  printPurgeHint(clientId);
}

// --- Operator revoke-by-DPoP-key (RFC 9449 sender-constrained tokens) --- //
//
// Revokes a specific key thumbprint (jkt), not a whole client: use it to kill a
// single leaked device/session key. Presence (blocklist) semantics: every
// token bound to the key dies regardless of when it was minted, and the key can
// neither mint nor rotate new tokens.

async function runRevokeKey (platform, args, revokeDpopKey) {
  const jkt = args.positional[0];
  if (!jkt) throw new Error('revoke-key: <jkt> required (the RFC 7638 thumbprint of the key)');
  if (!isYes(args)) {
    throw new Error('revoke-key: refuses to run without --yes (operator-revoke is a footgun)');
  }
  await revokeDpopKey(platform, jkt); // throws on a malformed (non-43-char-base64url) jkt
  console.log('OK   DPoP key revoked: ' + jkt);
  console.log();
  console.log('NOTE: a cluster-wide revoke tombstone is written. Every core stops');
  console.log('      LIVE DPoP-bound tokens on this key within');
  console.log('      oauth.dpop.keyRevokeCheckSeconds (default 30s) — read locally');
  console.log('      from PlatformDB, no cross-core bus. The key can neither mint');
  console.log('      nor rotate new tokens. Reverse with:');
  console.log('        node bin/oauth-client.js unrevoke-key ' + jkt + ' --yes');
}

async function runUnrevokeKey (platform, args, unrevokeDpopKey) {
  const jkt = args.positional[0];
  if (!jkt) throw new Error('unrevoke-key: <jkt> required');
  if (!isYes(args)) {
    throw new Error('unrevoke-key: refuses to run without --yes');
  }
  await unrevokeDpopKey(platform, jkt); // throws on a malformed jkt
  console.log('OK   DPoP key un-revoked: ' + jkt);
  console.log('     Pre-expiry tokens bound to this key resume within the cache TTL.');
}

async function runListRevokedKeys (platform, listRevokedDpopKeys) {
  const list = await listRevokedDpopKeys(platform);
  if (list.length === 0) { console.log('(no revoked DPoP keys)'); return; }
  list.sort((a, b) => b.revokedAt - a.revokedAt);
  for (const { jkt, revokedAt } of list) {
    console.log(jkt + '  revoked ' + new Date(revokedAt).toISOString());
  }
}

// Operator pick-list: every DPoP key thumbprint seen bound for a client, most
// recently used first, flagged REVOKED where a tombstone exists. Advisory data
// (the seen-inventory) joined with authoritative revoke tombstones.
async function runListKeys (platform, args, listDpopKeysSeen, listRevokedDpopKeys) {
  const clientId = args.positional[0]; // optional filter
  const seen = await listDpopKeysSeen(platform, clientId);
  if (seen.length === 0) {
    console.log(clientId ? '(no DPoP keys seen for ' + clientId + ')' : '(no DPoP keys seen)');
    return;
  }
  const revoked = new Set((await listRevokedDpopKeys(platform)).map((e) => e.jkt));
  seen.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  for (const { clientId: cid, jkt, firstSeenAt, lastSeenAt } of seen) {
    console.log(
      jkt +
      '  ' + cid +
      '  first=' + new Date(firstSeenAt).toISOString() +
      '  last=' + new Date(lastSeenAt).toISOString() +
      (revoked.has(jkt) ? '  REVOKED' : '')
    );
  }
}

async function runRotateSecret (platform, args, getClient, persistClient) {
  const clientId = args.positional[0];
  if (!clientId) throw new Error('rotate-secret: <clientId> required');
  if (args.flagsScalar['client-id'] != null) {
    throw new Error('rotate-secret: client_id cannot be changed here; name the client as the argument');
  }
  refuseMetadataClientId('rotate-secret', clientId);
  checkFlags(args, 'rotate-secret', ROTATE_SECRET_FLAGS);
  const windowSeconds = parsePreviousValidFor(args);
  const existing = await getClient(platform, clientId);
  if (!existing) throw new Error('rotate-secret: client "' + clientId + '" not found');
  // A secret on such a client would make it confidential by a method it is
  // not registered for (authentication at /token keys on the credentials on file).
  const method = existing.tokenEndpointAuthMethod;
  if (method === 'none' || method === 'private_key_jwt') {
    throw new Error('rotate-secret: client "' + clientId + '" authenticates with ' + method + ', which uses no secret; ' +
      'to switch it to a secret, run update ' + clientId + ' --auth-method client_secret_basic');
  }

  const { mintSecret } = require('oauth2/src/clientSecret.ts');
  const { plaintext, hash } = await mintSecret();

  // The secret replaced stays valid for the window asked (none by default:
  // a rotation after a leak must end the old secret at once). A second
  // rotation within a window ends the older secret.
  const row = { ...existing, clientSecretHash: hash };
  delete row.previousSecretHash;
  delete row.previousSecretExpiresAt;
  const keepPrevious = windowSeconds > 0 && typeof existing.clientSecretHash === 'string' && existing.clientSecretHash.length > 0;
  if (keepPrevious) {
    row.previousSecretHash = existing.clientSecretHash;
    row.previousSecretExpiresAt = Date.now() + windowSeconds * 1000;
  }
  const droppedLogo = dropUnservableLogo(row);
  await persistClient(platform, row);

  console.log('OK   client_secret rotated for: ' + clientId);
  if (droppedLogo != null) console.log('     logoUri cleared: ' + droppedLogo + ' (not https: never served)');
  console.log();
  console.log('client_id:     ' + clientId);
  console.log('client_secret: ' + plaintext);
  console.log();
  console.log('SHOWN ONCE. Store it now in the consuming app. The hash is');
  console.log('persisted; the plaintext is never written to disk or logs.');
  if (keepPrevious) {
    console.log('The previous secret is still accepted until ' + new Date(row.previousSecretExpiresAt).toISOString() +
      ' (then refused).');
  } else {
    console.log('The previous secret is refused from now on. Re-run with --previous-valid-for <seconds>');
    console.log('to keep the replaced secret valid while the app switches (30 days at most).');
  }
}

const ROTATE_SECRET_FLAGS = { values: ['previous-valid-for'], booleans: [], own: [] };

// `--previous-valid-for <seconds>`: 0 (the default) to 30 days.
function parsePreviousValidFor (args) {
  const v = args.flagsScalar['previous-valid-for'];
  if (v == null) return 0;
  if (!/^(0|[1-9][0-9]*)$/.test(v)) throw new Error('rotate-secret: --previous-valid-for takes a number of seconds');
  const seconds = Number(v);
  if (seconds > 30 * 24 * 3600) throw new Error('rotate-secret: --previous-valid-for is 30 days (2592000 seconds) at most');
  return seconds;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function initPlatform () {
  const { getConfig } = require('@pryv/boiler');
  const config = await getConfig();
  const storages = require('storages');
  await storages.init(config);
  // purge-grants reads and deletes accesses, sealed under the key root:
  // refused when it is not the platform's (never writes the row).
  await require('../components/business/src/keys/keyRootGuard.ts').keyRootBeforeTool({ kv: storages.platformDB, config, tool: 'bin/oauth-client.js' });
  // Use the raw PlatformDB directly: the Platform.ts wrapper exposes only a
  // curated subset of methods.
  return storages.platformDB;
}

// `--cmc-offer <name>=<capabilityUrl>` values → cmcOffers map.
// Deep validation (name grammar, URL shape, scope consistency) happens
// in persistClient; this only splits on the first '='.
function parseCmcOffers (values) {
  if (values == null || values.length === 0) return undefined;
  const offers = {};
  for (const v of values) {
    const eq = v.indexOf('=');
    if (eq < 1) throw new Error('--cmc-offer expects <name>=<capabilityUrl>, got: ' + v);
    offers[v.slice(0, eq)] = { capabilityUrl: v.slice(eq + 1) };
  }
  return offers;
}

// Several offers: each must be published on its own scope stream. An offer's
// scope stream is known only once the offer is read through its capability,
// which registration does not do, so this is a reminder, not a check: two
// offers of one app on one scope stream are one consent relationship, and
// authorizing one ends the grant and sessions of the other.
function printCmcOffersNote (cmcOffers) {
  if (cmcOffers == null || Object.keys(cmcOffers).length < 2) return;
  console.log('     note: publish each cmc offer on its own scope stream (:_cmc:apps:<scope>);');
  console.log('           offers sharing one end each other\'s consent and sessions when authorized.');
}

// --jwks-file <path> | --jwks-json <json> → the inline public JWK Set object,
// or undefined when neither is given. Mutually exclusive. Only parses JSON here;
// deep validation (EC P-256 / P-384 or RSA public keys, no private member, a kid
// on each key of a set of several) happens in persistClient → validatePublicJwkSet.
function resolveJwks (args) {
  const file = args.flagsScalar['jwks-file'];
  const json = args.flagsScalar['jwks-json'];
  const hasFile = typeof file === 'string' && file.length > 0;
  const hasJson = typeof json === 'string' && json.length > 0;
  if (hasFile && hasJson) {
    throw new Error('--jwks-file and --jwks-json are mutually exclusive');
  }
  if (!hasFile && !hasJson) return undefined;
  let raw;
  if (hasFile) {
    const fs = require('fs');
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      throw new Error('--jwks-file: cannot read "' + file + '": ' + (err.message ?? err));
    }
  } else {
    raw = json;
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error('--jwks-' + (hasFile ? 'file' : 'json') + ': not valid JSON: ' + (err.message ?? err));
  }
}

// --jwks-uri <https-url> → the key set by reference, or undefined. Excludes an
// inline set given in the same command. Deep checks in persistClient.
function resolveJwksUri (args, jwks, command) {
  const uri = args.flagsScalar['jwks-uri'];
  if (uri == null) return undefined;
  if (jwks != null) throw new Error(command + ': --jwks-uri excludes --jwks-file / --jwks-json');
  return uri;
}

// --signing-alg <alg> (multi) → the pinned algorithms, null when absent, []
// for "none" (clears the list on update).
function parseSigningAlgs (args) {
  const values = args.flags['signing-alg'];
  if (values == null) return null;
  if (values.length === 1 && values[0] === 'none') return [];
  const { CLIENT_ASSERTION_ALGS } = require('oauth2/src/jwks.ts');
  const unknown = values.filter((a) => !CLIENT_ASSERTION_ALGS.includes(a));
  if (unknown.length > 0) {
    throw new Error('--signing-alg must be one of ' + CLIENT_ASSERTION_ALGS.join(', ') + ' (got ' + unknown.join(', ') + ')');
  }
  return [...new Set(values)];
}

const LIFETIME_FLAGS = [
  ['access-token-ttl', 'accessTokenTTL'],
  ['refresh-token-ttl', 'refreshTokenTTL'],
  ['refresh-token-absolute-ttl', 'refreshTokenAbsoluteTTL'],
];

// The client's lifetimes and offline access from the flags: an absent flag is
// left out, `none` (or `--offline-access true`, the default) maps to
// undefined (the field is removed on update).
function lifetimeFieldsFromFlags (args, command) {
  const fields = {};
  for (const [flag, key] of LIFETIME_FLAGS) {
    const v = args.flagsScalar[flag];
    if (v == null) continue;
    if (v === 'none') {
      fields[key] = undefined;
      continue;
    }
    if (!/^[1-9][0-9]*$/.test(v)) throw new Error(command + ': --' + flag + ' takes a positive number of seconds, or none');
    fields[key] = Number(v);
  }
  const offline = parseBooleanFlag(args, 'offline-access', command);
  if (offline != null) fields.offlineAccessAllowed = offline ? undefined : false;
  return fields;
}

function definedOnly (fields) {
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
}

// The lifetimes a client row carries (each is clamped at use to the platform's).
function printLifetimes (row, indent = '     ') {
  const own = LIFETIME_FLAGS.filter(([, key]) => row[key] != null).map(([flag, key]) => flag.replace(/-/g, ' ') + ' ' + row[key] + ' s');
  if (own.length > 0) console.log(indent + 'lifetimes:     ' + own.join(', ') + ' (each capped by this platform\'s oauth settings)');
  if (row.offlineAccessAllowed === false) console.log(indent + 'offline access: withheld (no refresh token)');
}

// The oauth2 storage helpers (client row shape), loaded after boiler init.
function oauthStorage () {
  return require('../components/oauth2/src/storage.ts');
}

// User id of a username (or alias) on THIS core's local index, or null.
async function localUserId (username) {
  const { getUsersLocalIndex } = require('storage');
  const usersIndex = await getUsersLocalIndex();
  return (await usersIndex.getUserId(username)) ?? null;
}

// Canonical username of a user id on THIS core's local index, or null.
async function localUsername (userId) {
  const { getUsersLocalIndex } = require('storage');
  const usersIndex = await getUsersLocalIndex();
  return (await usersIndex.getUsername(userId)) ?? null;
}

// On a multi-core platform, the id of the core hosting `username`; null when
// single-core or unknown. Only called once the local lookup failed; the
// platform (which registers this core at init) is only loaded on multi-core.
async function hostingCoreOf (username) {
  const { getConfig } = require('@pryv/boiler');
  const config = await getConfig();
  if (config.get('core:isSingleCore') !== false) return null;
  try {
    const { getPlatform } = require('platform');
    const platform = await getPlatform();
    return (await platform.getUserCore(username)) ?? null;
  } catch (err) {
    console.error('WARN: could not ask the platform where "' + username + '" is hosted: ' + (err.message ?? err));
    return null;
  }
}

function parseArgs (argv) {
  // The repeatable flags: each value is appended to `flags[name]`; any other
  // flag with a value goes to `flagsScalar`, and a bare flag is `true` there.
  const MULTI_FLAGS = ['redirect-uri', 'scope', 'grant-type', 'cmc-offer', 'audience', 'contact', 'extra', 'launch-type', 'allow-feature', 'signing-alg',
    'region', 'localized-name', 'localized-description'];
  const result = { command: null, positional: [], flags: {}, flagsScalar: {} };
  let i = 0;
  result.command = argv[i++] ?? null;
  while (i < argv.length) {
    const arg = argv[i++];
    if (arg.startsWith('--config=')) {
      // the form boiler also reads (main() checks the file)
      result.flagsScalar.config = arg.slice('--config='.length);
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const val = (i < argv.length && !argv[i].startsWith('--')) ? argv[i++] : true;
      if (val === true) {
        result.flagsScalar[key] = true;
      } else {
        if (MULTI_FLAGS.includes(key)) {
          if (!result.flags[key]) result.flags[key] = [];
          result.flags[key].push(val);
        } else {
          result.flagsScalar[key] = val;
        }
      }
    } else {
      result.positional.push(arg);
    }
  }
  return result;
}

function printUsage (stream) {
  stream.write(
    'OAuth2 client management CLI (app-account and registry clients)\n\n' +
    'Usage:\n' +
    '  node bin/oauth-client.js create <username> [--client-id <opaque-id>] --redirect-uri <uri> [more flags]\n' +
    '  node bin/oauth-client.js show <clientId>\n' +
    '  node bin/oauth-client.js list\n' +
    '  node bin/oauth-client.js update <clientId> [flags]\n' +
    '  node bin/oauth-client.js revoke <clientId> --yes\n' +
    '  node bin/oauth-client.js revoke-key <jkt> --yes\n' +
    '  node bin/oauth-client.js unrevoke-key <jkt> --yes\n' +
    '  node bin/oauth-client.js list-revoked-keys\n' +
    '  node bin/oauth-client.js list-keys [<clientId>]\n' +
    '  node bin/oauth-client.js rotate-secret <clientId> [--previous-valid-for <seconds>]\n' +
    '  node bin/oauth-client.js create-registry <clientId> --redirect-uri <uri> --scope <s> --subject-type public|pairwise\n' +
    '      (--audience <url> | --any-audience) [flags]\n' +
    '  node bin/oauth-client.js suspend|resume <clientId>\n' +
    '  node bin/oauth-client.js purge-grants <clientId> --yes\n' +
    '  node bin/oauth-client.js unbind <clientId> [--force]\n' +
    '  node bin/oauth-client.js bind <clientId> --username <name>\n' +
    '  node bin/oauth-client.js validate <clientId> --digest <review digest from show>\n' +
    '  node bin/oauth-client.js unvalidate <clientId>\n' +
    '  node bin/oauth-client.js reject-submission <clientId> --digest <submission digest from show> --reason <text>\n' +
    '  node bin/oauth-client.js list --origin metadata-document [--host <host>]\n' +
    '  node bin/oauth-client.js check-metadata <url>\n' +
    '  node bin/oauth-client.js refresh-metadata <url|key>\n' +
    '  node bin/oauth-client.js template-from <clientId>\n\n' +
    'Every command takes --config <file>: the configuration file the core is\n' +
    'started with (or --config=<file>, given once; a missing file is refused).\n\n' +
    'Metadata-document clients (oauth.clientMetadataDocuments): a client named by\n' +
    'the https URL of its client metadata document is stored under a derived key\n' +
    '(url~...); show, revoke, suspend, resume and purge-grants take the URL or the\n' +
    'key; update and rotate-secret refuse such a client (its document and the\n' +
    'template decide). check-metadata fetches and validates a document and prints\n' +
    'the client it gives, writing nothing; refresh-metadata fetches it now and\n' +
    'rewrites the client; template-from prints the oauth.clientMetadataDocuments\n' +
    '.client block that grants such clients what a registry client may be granted.\n\n' +
    'Status: active, suspended (suspend / resume) or review. On update, a change of\n' +
    'a registry client\'s vetted fields (--redirect-uri, --scope, the key set, --auth-method,\n' +
    '--signing-alg, --grant-type, --launch-type, --audience, --any-audience, --allow-feature,\n' +
    '--can-introspect, --can-exchange, --can-exchange-access, --account-binding, the lifetimes, --offline-access) moves an active client to\n' +
    'review, unless --approve is given; "update <id> --approve" approves a client\n' +
    'under review, or the changes made to a suspended one (resume refuses until then).\n' +
    'A client suspended or under review gets no redirect from /authorize (HTML 400) and\n' +
    'is refused at the consent, /token, introspection and the data API.\n' +
    'Every change is kept in its statusLog.\n' +
    'Validation level (the badge on the consent screen; show and list print it):\n' +
    'appValidated for a client the operator registered; for a developer\'s client\n' +
    '(origin developer), appValidated while its app review stands, else\n' +
    'publisherValidated when its owner is a validated publisher, else nonValidated;\n' +
    'for a metadata-document client, publisherValidated under allowList, else\n' +
    'nonValidated. validate records the app review of a developer\'s client as\n' +
    'show printed it (--digest: refused if the row changed since; a later change of\n' +
    'a reviewed field drops it); unvalidate withdraws it. A developer\'s client is\n' +
    'served only while oauth.clientRegistration.mode is delegated. show prints the\n' +
    'submission a developer\'s client waits with (its content is a draft event of\n' +
    'the owner\'s account: approve it on the owner\'s home core, through the\n' +
    'administration route); reject-submission takes it off (the row is unchanged),\n' +
    'and validate clears it when its content is the row\'s.\n' +
    'purge-grants deletes, on THIS core, every grant of the client (CMC data-grants of\n' +
    'an app-account client included) with its sessions, what they created, their\n' +
    'aliases and refresh chains (each user consents again); run it on each core,\n' +
    'e.g. after revoke or suspend. It reads every refresh token row of this core:\n' +
    'it may take a while on a large platform.\n' +
    'bind names, on the account\'s home core, the account a client registered with\n' +
    '--account-binding serves: the one way to bind it, no account can consent before\n' +
    '(refused when it is bound to another account; nothing changes when it is bound\n' +
    'to this one). unbind releases the account it serves: no account can consent until\n' +
    'a bind names one. Refused while that account holds a live grant of the client\n' +
    '(checked on its home core), unless --force: no further client_credentials session\n' +
    'is then issued to it (those issued end within five minutes), its refresh tokens\n' +
    'are refused at once, its other sessions end within the client\'s access-token\n' +
    'lifetime, and its grant is left: run purge-grants on its home core next. show\n' +
    'prints the bound account (user id and core).\n\n' +
    'Flags (create-registry; on update too, registry clients only): a client with\n' +
    'no app account; --scope is its maximum scope set in the grammar of the\n' +
    'installed OAuth extension. On update, a repeatable flag replaces the stored\n' +
    'list, and "none" clears --extra, --contact, --launch-type, --policy-uri and\n' +
    '--tos-uri. An unknown flag is refused.\n' +
    '  --auth-method none|client_secret_basic|private_key_jwt   (default none;\n' +
    '                            --jwks-file / --jwks-json / --jwks-uri and --signing-alg\n' +
    '                            go with private_key_jwt only; the\n' +
    '                            secret is printed once; on update, a change drops the\n' +
    '                            credentials of the old method, a new secret is minted\n' +
    '                            for client_secret_basic, and none needs --yes)\n' +
    '  --audience <url>          (multi; also on update) resource values the client may\n' +
    '                            request (aud or resource; else invalid_target); at least\n' +
    '                            one, unless --any-audience;\n' +
    '                            https://{username}.<host>/... names each account\'s own\n' +
    '                            address: at consent the label must be the signed-in\n' +
    '                            account\'s username\n' +
    '  --any-audience            (also on update) register the client explicitly for any\n' +
    '                            audience (no list check: a well-formed aud / resource is\n' +
    '                            stored and answered as introspection aud)\n' +
    '  --allow-insecure-redirect (also on update; "false" withdraws it) accept plain-http\n' +
    '                            redirect URIs on a non-loopback host (refused otherwise;\n' +
    '                            reported at every core boot)\n' +
    '  --extra <key>=<value>     (multi) static extra field of every token response\n' +
    '  --launch-type <s>         (multi)   --contact <s> (multi)\n' +
    '  --policy-uri <uri>  --tos-uri <uri>\n' +
    '  --subject-type public|pairwise   REQUIRED (no default; also on update, where a\n' +
    '                            change needs --yes) the subject the app sees: public,\n' +
    '                            the user\'s stable id (an alias only when the app asks\n' +
    '                            for a pseudonym); pairwise, always an alias, one per\n' +
    '                            user and client; an aliased session is used at its\n' +
    '                            alias only\n' +
    '  --allow-feature <name>    (multi; also on update, "none" clears) a feature its\n' +
    '                            grants may use: webhooks, secretSharing, accessCreation\n' +
    '                            (each forbidden on its grants otherwise)\n' +
    '  --can-introspect          (also on update, any client; "false" withdraws it) the\n' +
    '                            resource-server role: may call /oauth2/introspect.\n' +
    '                            Confidential clients only (a secret or a key set)\n' +
    '  --can-exchange            (also on update; "false" withdraws it) the resource-server\n' +
    '                            role of token exchange (RFC 8693): may exchange at /token\n' +
    '                            a token issued for one of its --audience values for a\n' +
    '                            session of its own. Needs --auth-method client_secret_basic\n' +
    '                            or private_key_jwt and --audience (not --any-audience)\n' +
    '  --can-exchange-access     (also on update; "false" withdraws it) may exchange at\n' +
    '                            /token the token of a shared access it holds for a\n' +
    '                            read-only session of that account, issued for one of its\n' +
    '                            --audience values. Same needs as --can-exchange\n' +
    '  --access-exchange-ttl <s> (also on update; "none" clears) the lifetime of those\n' +
    '                            sessions, at most 7776000 (90 days), never past the\n' +
    '                            access\'s own expiry; default: its access-token lifetime\n' +
    '  --account-binding         (also on update; "false" withdraws it) the client serves\n' +
    '                            one account, the first that consents (any other is\n' +
    '                            refused), and may then obtain by client_credentials a\n' +
    '                            session of at most five minutes under that account\'s\n' +
    '                            grant, issued for its one --audience. Needs --auth-method\n' +
    '                            private_key_jwt, exactly one --audience without\n' +
    '                            {username}, and --grant-type authorization_code plus\n' +
    '                            client_credentials\n' +
    '  --localized-name <lang>=<text>   (multi; "none" clears) the name per language\n' +
    '                            (--name stays the plain fallback); shown on the\n' +
    '                            consent screen, before sign-in too\n' +
    '  --description <text> | --localized-description <lang>=<text> (multi)\n' +
    '                            what the app does, one text or one per language\n' +
    '                            ("none" clears)\n' +
    '  --software-id <s>         the software this registration is of (RFC 7591)\n' +
    '  --max-entries <n>         ceiling on the permission entries one authorization\n' +
    '                            may request (default and maximum: 1000)\n' +
    '  --approve                 (update only) approve the change made in the same\n' +
    '                            command, or a client under review\n\n' +
    'Flags (create / update):\n' +
    '  --client-id <opaque-id>   (create only) the client_id to register, instead of\n' +
    '                            the account username. 4-64 chars of A-Z a-z 0-9 . ~ -\n' +
    '                            Use it where the username must not reach the platform\n' +
    '                            store or the wire (hashed-PII deployments)\n' +
    '  --redirect-uri <uri>      (multi-valued; at least one required on create)\n' +
    '  --scope <scope-token>     (multi-valued; space-separated tokens in one value are\n' +
    '                            split; e.g. cmc:<offer-name>, paired with --cmc-offer)\n' +
    '  --grant-type <name>       (multi-valued; default authorization_code,refresh_token)\n' +
    '  --name <human-name>       client_name shown on the consent screen\n' +
    '  --client-uri <uri>        client_uri shown on the consent screen\n' +
    '  --logo-uri <uri>          logo_uri shown on the consent screen: https, on a host\n' +
    '                            listed in oauth.logoHosts ("none" clears on update)\n' +
    '  --region <key>            (multi; "none" clears on update) the regions of this\n' +
    '                            platform (hostings) whose cores serve the client;\n' +
    '                            refused on the cores of any other (default: all)\n' +
    '  --application-type web|native\n' +
    '  --jwks-file <path>        inline public JWK Set (private_key_jwt client auth):\n' +
    '                            EC P-256 (ES256), EC P-384 (ES384) or RSA of 2048 bits\n' +
    '                            or more (RS384) PUBLIC keys; a key with private members\n' +
    '                            is rejected; several keys need a distinct "kid" each\n' +
    '  --jwks-json <json>        same, as an inline JSON string (mutually exclusive\n' +
    '                            with --jwks-file)\n' +
    '  --jwks-uri <https-url>    the key set by reference instead (excludes the two\n' +
    '                            above): fetched by the core, https only, no redirect,\n' +
    '                            private addresses refused, cached 5 minutes\n' +
    '  --signing-alg <alg>       (multi; "none" clears on update) pin the algorithms\n' +
    '                            the client\'s assertions may use: ES256, ES384, RS256, RS384\n' +
    '                            (default: any that fits a key of its set)\n' +
    '  --access-token-ttl <s>  --refresh-token-ttl <s>  --refresh-token-absolute-ttl <s>\n' +
    '                            this client\'s token lifetimes in seconds ("none" clears\n' +
    '                            on update); never longer than the oauth settings of the\n' +
    '                            platform, which cap them at use\n' +
    '  --offline-access true|false   false: no refresh token is issued to or redeemed\n' +
    '                            by this client (default true)\n' +
    '  --cmc-offer <name>=<capabilityUrl>\n' +
    '                            (multi-valued) register a consent-offer reference for\n' +
    '                            granular scope: the app account publishes an open-link\n' +
    '                            consent/request-cmc offer, then registers its capability\n' +
    '                            URL here; clients request it as scope "cmc:<name>"\n' +
    '                            (add the token to --scope as well)\n\n' +
    'Notes:\n' +
    '  - create requires the user to ALREADY exist on THIS core (promotion-only;\n' +
    '    run it on the account\'s home core).\n' +
    '  - revoke requires --yes (operator footgun protection).\n' +
    '  - create, create-registry and update refuse an unknown flag.\n' +
    '  - rotate-secret is refused on a client whose auth method uses no secret\n' +
    '    (none, private_key_jwt): switch it with update --auth-method.\n' +
    '  - rotate-secret --previous-valid-for <seconds> keeps the replaced secret valid\n' +
    '    that long (30 days at most; default 0: refused at once, as after a leak).\n' +
    '  - show prints the client secret as "(set)", never its hash.\n' +
    '  - HTTP `POST /oauth2/register` (RFC 7591 mode:open) is intentionally deferred.\n'
  );
}

// The logo allow-list (`oauth.logoHosts`) and the regions of this platform
// (`hostings`; `default` when it declares none): the platform store's value
// where it holds one, as the running core reads it, else the config files'.
async function configLogoHosts () {
  const { getConfig } = require('@pryv/boiler');
  const { logoHostsFromConfig } = require('oauth2/src/clientRegistry.ts');
  const { readerWith } = require('business/src/platformConfig/index.ts');
  return logoHostsFromConfig(await readerWith(await getConfig(), require('storages').platformDB));
}

async function configRegions () {
  const { getConfig } = require('@pryv/boiler');
  const { readerWith } = require('business/src/platformConfig/index.ts');
  // The platform store's row where this core applies one (it replaces the files' hierarchy whole).
  const regions = (await readerWith(await getConfig(), require('storages').platformDB)).get('hostings')?.regions;
  return regions != null && typeof regions === 'object' ? Object.keys(regions) : ['default'];
}

// The purge runs this core's account teardown (api-server), loaded on use.
async function purgeOnThisCore (clientId) {
  // Each access deleted leaves its record in the account's audit trail.
  // The purge is done also when the audit cannot be opened: it is said, not refused.
  try {
    const { getConfig } = require('@pryv/boiler');
    if ((await getConfig()).get('audit:active')) await require('audit').default.init();
  } catch (err) {
    console.error('Warning: the audit could not be opened, the deletions are not recorded in the accounts\' audit trails: ' + err.message);
  }
  const { purgeClientGrants } = require('api-server/src/methods/helpers/oauthGrantPurge.ts');
  return await purgeClientGrants(clientId);
}

// Account-name lookups, config reads and the purge, replaceable by tests (no
// users index nor config there).
const cliEnv = {
  localUserId: (u) => localUserId(u),
  hostingCoreOf: (u) => hostingCoreOf(u),
  logoHosts: () => configLogoHosts(),
  platformRegions: () => configRegions(),
  purgeClientGrants: (clientId) => purgeOnThisCore(clientId),
  liveRegistryGrant: (clientId, userId) => require('api-server/src/methods/helpers/oauthGrantPurge.ts').hasLiveRegistryGrant(clientId, userId),
  auditUnbound: (clientId, userId) => auditBinding('oauth.client.account_unbound', { clientId, boundUserId: userId, source: 'operator' }),
  auditBound: (clientId, userId) => auditBinding('oauth.client.account_bound', { clientId, userId, source: 'operator' }),
  config: async () => await require('@pryv/boiler').getConfig(),
};

// An operator bound or released an account binding: a binding is recorded in
// the account's trail (it is on this core), a release on the platform trail
// (user-less: the account may be another core's). Not recording it is said,
// never fatal.
async function auditBinding (event, payload) {
  try {
    const { getConfig } = require('@pryv/boiler');
    if ((await getConfig()).get('audit:active')) await require('audit').default.init();
    await require('oauth2/src/audit.ts').audit(event, payload);
  } catch (err) {
    console.error('Warning: the change could not be recorded in the audit trail: ' + err.message);
  }
}

module.exports = {
  parseArgs,
  runCreate,
  runCreateRegistry,
  runUpdate,
  runShow,
  runList,
  runSetStatus,
  runRotateSecret,
  runRevoke,
  runRevokeKey,
  runUnrevokeKey,
  printUsage,
  runPurgeGrants,
  runUnbind,
  runBind,
  runValidate,
  runRejectSubmission,
  runCheckMetadata,
  runRefreshMetadata,
  runTemplateFrom,
  cliEnv,
};

if (require.main === module) main();
