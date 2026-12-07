/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = require('path').dirname(__filename);

const path = require('path');

const { getLogger } = require('@pryv/boiler');
const logger = getLogger('audit:syslog:templates');

type AuditEventLike = { type: string; content?: Record<string, unknown>; [k: string]: unknown };
type LogItem = { level: string; message: string };
type PluginFn = (userId: string, event: AuditEventLike) => LogItem;
type FormatDef = { template?: string; level?: string; plugin?: string };

class SyslogTransform {
  key: string;
  constructor (key: string) { this.key = key; }
  transform (_userId: string, _event: AuditEventLike): LogItem { throw new Error('Transform must be implemented'); }
}

/**
 * Plugin
 * Use external javascript code
 */
class Plugin extends SyslogTransform {
  plugin: PluginFn;

  constructor (key: string, format: FormatDef) {
    super(key);
    // Resolve plugin paths relative to the repository root (where the config lives)
    const rootPath = path.resolve(__dirname, '../../../../');
    this.plugin = require(path.resolve(rootPath, format.plugin!));
    logger.debug('Loaded plugin for [' + key + ']: ' + format.plugin);
  }

  transform (userId: string, event: AuditEventLike): LogItem {
    logger.debug('Using plugin ' + this.key);
    return this.plugin(userId, event);
  }
}

/**
 * Templating
 * Transform an event into a syslog message plus level
 */
class Template extends SyslogTransform {
  template: string;
  level: string;

  constructor (key: string, format: FormatDef) {
    super(key);
    this.template = format.template!;
    this.level = format.level!;
    logger.debug('Loaded template for [' + key + ']: ' + format.template);
  }

  transform (userId: string, event: AuditEventLike): LogItem {
    logger.debug('Using template ' + this.key);
    return {
      level: this.level,
      message: transformFromTemplate(this.template, userId, event)
    };
  }
}

/**
 * @typedef LogItem
 * @property {string} level - a winston syslog level: emerg, alert, crit, error, warning, notice, info, debug
 * @property {string} message
 */

/**
 * The syslog line and level of a record: the format whose key is the part of
 * its type after the family (`pryv-api` for `audit-log/pryv-api`, `test` for
 * `log/test`), else the `default` format.
 */
function logForEvent (userId: string, event: AuditEventLike): LogItem {
  const slash = event.type.indexOf('/');
  const key = slash === -1 ? event.type : event.type.slice(slash + 1);
  const format = Object.hasOwn(templates, key) ? templates[key] : templates.default;
  if (format == null) throw new Error(`No syslog format for type [${event.type}] and no "default" format`);
  return format.transform(userId, event);
}

const templates: Record<string, SyslogTransform> = Object.create(null);
function loadTemplates (templatesFromConfig: Record<string, FormatDef>) {
  for (const key of Object.keys(templatesFromConfig)) {
    const format = templatesFromConfig[key];
    if (format.template) {
      templates[key] = new Template(key, format);
    } else if (format.plugin) {
      templates[key] = new Plugin(key, format);
    } else {
      throw new Error(`Invalid syslog format [${key}] ${format}`);
    }
  }
}

export { loadTemplates, logForEvent };

// ---- utils

/**
 * Get a syslog line from a template + event + userid
 * @param template - of the form "{userid} {content.message}"
 * @param userId  - the userid
 */
function transformFromTemplate (template: string, userId: string, event: AuditEventLike): string {
  logger.debug('transformFromTemplate', template);
  const result = template.replaceAll('{userid}', String(userId));
  return result.replace(/{([^}]*)}/g, function (match: string, key: string): string {
    // A missing value keeps the placeholder; a falsy one (0, false, '') is printed.
    let res: unknown = getKey(key, event) ?? match;
    if (typeof res === 'object') {
      res = JSON.stringify(res);
    }
    return String(res);
  });
}

/**
 * getKey('foo.bar', {foo: { bar: "I want this"}}); //=> "I want this"
 */
function getKey (key: string, obj: unknown): unknown {
  return key.split('.').reduce(function (a: unknown, b: string) {
    return a == null ? undefined : (a as Record<string, unknown>)[b];
  }, obj);
}
