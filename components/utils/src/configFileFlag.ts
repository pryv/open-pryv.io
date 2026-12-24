/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * The `--config <file>` of the server (`bin/master.js`) and of the tools in
 * `bin/`: the configuration file the core is started with. Boiler reads it
 * from the arguments (as `--config <file>` or `--config=<file>`), else from the
 * environment's `config`, and loads it as the core does. But boiler silently
 * skips a file it cannot find, and loads none when the flag is repeated (it
 * then reads a list) or has no file: the process would then run on the
 * fallback configuration, i.e. act on another storage than the core's. These
 * helpers refuse those cases before boiler starts.
 */

/**
 * The problem with the configuration file given by the arguments, or by the
 * environment's `config` when the arguments give none; null when there is
 * none or the file is there.
 */
function configFileProblem (argv: readonly string[], env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string | null {
  const given: string[] = [];
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === '--config') {
      // a value starting with '-' is a flag for boiler, which then reads no file
      const next = argv[k + 1];
      if (next != null && !next.startsWith('-')) { given.push(next); k++; } else given.push('');
    } else if (a.startsWith('--config=')) {
      given.push(a.slice('--config='.length));
    } else if (a.startsWith('--config.')) {
      // boiler reads it as a key of `config`, which is then no file name
      return '--config takes a file: ' + a;
    }
  }
  if (given.length > 1) return '--config: given ' + given.length + ' times, give one file';
  const fromEnv = given.length === 0;
  const file = fromEnv ? env.config : given[0];
  // an empty `config` in the environment is no setting (boiler skips it too)
  if (file == null || (fromEnv && file === '')) return null;
  const where = fromEnv ? ' (the environment\'s config)' : '';
  if (file === '') return '--config requires a file';
  let stat;
  try {
    stat = fs.statSync(path.resolve(cwd, file));
  } catch {
    return '--config: file not found: ' + file + where;
  }
  if (!stat.isFile()) return '--config: not a file: ' + file + where;
  return null;
}

/**
 * The file the arguments give with `--config <file>` or `--config=<file>`, as
 * written; null when they give none (or a bad one: see configFileProblem).
 */
function configFileArg (argv: readonly string[]): string | null {
  for (let k = 0; k < argv.length; k++) {
    const a = argv[k];
    if (a === '--config') {
      const next = argv[k + 1];
      return next != null && !next.startsWith('-') ? next : null;
    }
    if (a.startsWith('--config=')) return a.slice('--config='.length) || null;
  }
  return null;
}

/**
 * For a tool, before boiler starts: prints the problem of its `--config`
 * (see configFileProblem) and exits with `status`, else returns the file the
 * arguments give (configFileArg), null when none.
 */
function checkConfigFileOrExit (argv: readonly string[], status: number = 1): string | null {
  const problem = configFileProblem(argv);
  if (problem != null) {
    console.error(problem);
    process.exit(status);
  }
  return configFileArg(argv);
}

export { configFileProblem, configFileArg, checkConfigFileOrExit };
