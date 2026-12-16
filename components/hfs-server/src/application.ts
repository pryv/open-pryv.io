/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { ConfigLike } from '@pryv/boiler';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = require('path').dirname(__filename);

const path = require('path');
const { getConfig, getLogger } = require('@pryv/boiler').init({
  appName: 'hfs-server',
  baseFilesDir: path.resolve(__dirname, '../../../'),
  baseConfigDir: path.resolve(__dirname, '../../../config/'),
  extraConfigs: [
    {
      scope: 'serviceInfo',
      key: 'service',
      urlFromKey: 'serviceInfoUrl'
    },
    {
      scope: 'defaults-paths',
      file: path.resolve(__dirname, '../../../config/plugins/paths-config.js')
    },
    {
      pluginAsync: require('../../../config/plugins/systemStreams')
    }
  ],
  // The platform configuration's boot cache, before the logger and the storages (platformConfig/bootCache.ts).
  lateSync: [(c: unknown) => { require('business/src/platformConfig/bootCache.ts').loadBootCache(c); }]
});
// Load configuration file, set up execution context and start the server.
const Context = require('./context.ts').default;
const Server = require('./server.ts').default;
const setCommonMeta = require('api-server/src/methods/helpers/setCommonMeta.ts');
const accountStreams = require('business/src/system-streams/index.ts');

interface LoggerLike {
  info: (msg: string) => void;
  debug: (msg: string) => void;
  error: (msg: string) => void;
}

// Tracing shim. See components/tracing/src/Tracing.ts for the rationale;
// this layer preserves the architectural slot.
class NoopSpan {
  operationName: string;
  constructor (name: string) { this.operationName = name; }
  setTag () {}
  log () {}
  finish () {}
}
class NoopTracer {
  startSpan (name: string) { return new NoopSpan(name); }
  inject () {}
}

/**
 * The judgement of the sites a row of the platform store gives, as the API
 * workers make it (siteSources.ts `withholdUnservedSiteNames`), before the
 * username-rewriter reads the site names.
 */
async function withholdSiteNamesHere (config: ConfigLike): Promise<void> {
  const { withholdUnservedSiteNames } = require('business/src/platformConfig/siteSources.ts');
  const withheld: string[] = await withholdUnservedSiteNames(config, async () => ({
    usersRepository: await require('business/src/users/index.ts').getUsersRepository(),
    platform: await require('platform').getPlatform()
  }), getLogger('hosted-sites'));
  if (withheld.length > 0) getLogger('hosted-sites').info('sites of the platform store not served on this core, their hosts read as accounts\': ' + withheld.join(', '));
}

async function createContext (config: ConfigLike) {
  const storages = require('storages');
  await storages.init(config);
  // Platform-wide values held in the platform store, before any is read, then
  // checked every platform.configPollSeconds: `service.eventTypes` is read at
  // boot only, but the session lifetime (`auth.sessionMaxAge`) is read at
  // each use of a personal token here too.
  await require('business/src/platformConfig/boot.ts').runPlatformConfigBoot({ config, logger: getLogger('platform-config') });
  // The access cache read `caching.*` when its module was loaded, before this
  // load: it takes the loaded values (a row of this core) once, here.
  await require('cache').default.loadConfiguration();
  // A site of the platform store whose name an account holds is not served on
  // this core: the username-rewriter (hostToPath) gives that host to the account.
  await withholdSiteNamesHere(config);
  const influx = storages.seriesConnection;
  if (!influx) {
    throw new Error('Series storage not available.');
  }

  const tracer = new NoopTracer();
  // The platform store's value first when there is one, then the local one.
  const typeRepoUpdateUrl = require('business/src/platformConfig/index.ts').eventTypesSources(config);
  const context = new Context(influx, tracer, typeRepoUpdateUrl, config);
  await context.init();
  context.startMetadataUpdater();
  return context;
}
// The HF application holds references to all subsystems and ties everything
// together.
//

class Application {
  logger!: LoggerLike;

  context!: unknown;

  server!: { start: () => Promise<void> };

  config!: ConfigLike;
  async init () {
    this.logger = getLogger('application');
    this.config = await getConfig();
    await accountStreams.init();
    await setCommonMeta.loadSettings();
    this.context = await createContext(this.config);
    this.server = new Server(this.config, this.context);
  }

  async start () {
    await this.server.start();
    return this;
  }

  async run () {
    await this.init();
    await this.start();
  }
}
export default Application;
export { Application };
