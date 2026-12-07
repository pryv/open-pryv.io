/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const winston = require('winston');
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- the property read loads winston-syslog, which registers its transport
require('winston-syslog').Syslog; // Exposes `winston.transports.Syslog` (ugly, but it's the recommended way)

const { getConfig, getLogger } = require('@pryv/boiler');
const logger = getLogger('audit:syslog');

const templates = require('./templating.ts');

type WinstonLoggerLike = {
  log: (item: unknown) => void;
  add: (transport: unknown) => void;
};

type WinstonFormat = unknown;

type SyslogFormatOptions = {
  format?: { color?: boolean; time?: boolean; align?: boolean };
};

/**
 * The syslog mirror of the audit records. A format's `level` is one of
 * winston's syslog levels: emerg, alert, crit, error, warning, notice, info,
 * debug.
 */
class Syslog {
  syslogger?: WinstonLoggerLike;

  async init (): Promise<void> {
    if (this.syslogger) {
      throw new Error('Syslog logger was already initialized');
    }

    const config = await getConfig();
    const options = config.get('audit:syslog:options');
    const templateSetings = config.get('audit:syslog:formats');
    // templates
    templates.loadTemplates(templateSetings);

    // the syslog logger
    const syslogger: WinstonLoggerLike = winston.createLogger({
      levels: winston.config.syslog.levels,
      format: generateFormat(options.format)
    });
    // uncomment the following line to get syslog output to console
    // syslogger.add(new winston.transports.Console());
    const syslogTransport = new winston.transports.Syslog(options);
    // The transport's underlying unix-dgram socket emits 'error' on first send
    // when the configured socket path (default /dev/log) doesn't exist,
    // common in containerized deploys with no syslog daemon. Without a
    // listener, Writable.emit('error', err) throws synchronously, crashing
    // the api-server worker on the first audited request. Best-effort
    // observability instead of a load-bearing path.
    syslogTransport.on('error', (err: unknown) => logger.warn('audit syslog dropped', err));
    syslogger.add(syslogTransport);

    this.syslogger = syslogger;
    logger.debug('Initialized');
  }

  /**
   * Sends a record to syslog, as its format (templating.ts) renders it.
   */
  eventForUser (userId: string, event: unknown): void {
    logger.debug('eventForUser', userId);
    const logItem = templates.logForEvent(userId, event);
    if (logItem != null) {
      this.syslogger?.log(logItem);
    }
  }
}

export default Syslog;
export { Syslog };

/**
 * The winston format of the syslog lines: the rendered message as is.
 * `options` (`audit:syslog:options.format`) is not used.
 */
function generateFormat (options: SyslogFormatOptions['format']): WinstonFormat {
  const formats: WinstonFormat[] = [];
  function printf (info: { message: string }): string {
    return info.message;
  }
  formats.push(winston.format.printf(printf));
  return winston.format.combine(...formats);
}
