/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * For the command-line tools: exits with `status` once everything printed was
 * handed to the system. Writes to a pipe are asynchronous, and `process.exit`
 * drops what is still queued: a long output (`tool ... | jq`) would be cut at
 * about 64 KB. A tool that opened the storages cannot just be left to end,
 * they keep the process alive. Never resolves: `await` it like `process.exit`.
 */
async function exitOnceWritten (status: number): Promise<never> {
  const written = (stream: NodeJS.WriteStream) => new Promise<void>((resolve) => {
    // a reader that went away (`| head`): nothing more to write
    stream.on('error', () => resolve());
    stream.write('', () => resolve());
  });
  await Promise.all([written(process.stdout), written(process.stderr)]);
  return process.exit(status);
}

export { exitOnceWritten };
