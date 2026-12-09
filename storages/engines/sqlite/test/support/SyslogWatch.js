/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
/**
 * Utility to read syslog. `SyslogWatch(stringToMatch)` returns
 * `watch(readyCallBack, done)`, which tails the system log (`syslog -w 0` on
 * macOS, `sudo tail -f /var/log/syslog` elsewhere), calls `readyCallBack`
 * after 1.5 s, then `done(null, line)` with the text from the first match of
 * `stringToMatch` to the end of its line, or `done(err)` after 5 s or when the
 * reader exits. Only tested on macOS.
 */
const { spawn } = require('child_process');

function SyslogWatch (stringToMatch) {
  return syslogWatch;

  function syslogWatch (readyCallBack, done) {
    const child = process.platform === 'darwin'
      ? spawn('syslog', ['-w', '0'])
      : spawn('sudo', ['tail', '-f', '/var/log/syslog', '-n', '0']);
    let killed = false;
    let buffer = '';
    let result = null;

    setTimeout(readyCallBack, 1500); // give a chance for syslog to process trailing requests

    setTimeout(notFound, 5000); // close and throw notFound Error

    function notFound () {
      if (killed) return;
      close('Not Found');
    }

    function handleData (from, data) {
      buffer += data;
      const pos = buffer.indexOf(stringToMatch);
      if (pos >= 0) {
        // extract the line for stringToMatch
        let end = buffer.indexOf('\n', pos);
        if (end <= 0) {
          end = buffer.length;
        }
        result = buffer.substring(pos, end);
        close();
      }
    }

    child.stderr.on('data', (data) => {
      handleData('stderr', data);
    });

    child.stdout.on('data', (data) => {
      handleData('stdout', data);
    });

    child.on('exit', function (code, signal) {
      close('child process exited with ' + `code ${code} and signal ${signal}`);
    });

    function close (msg) {
      if (killed) return;
      killed = true;
      try {
        child.kill();
      } catch (e) {
        if (e.code !== 'EPERM') throw e; // EPERM can happen (e.g. a reader run through sudo)
      }
      if (result) return done(null, result);
      done(new Error(msg));
    }
  }
}
export default SyslogWatch;
