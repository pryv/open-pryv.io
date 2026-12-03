/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * A worker of the rolling restart test: answers its pid on HTTP after a short
 * boot; `RR_CRASH=1` dies before it listens. A timer keeps it alive after a
 * disconnect, as an API worker's database pools do (it then ends on SIGTERM).
 */

import http from 'node:http';

if (process.env.RR_CRASH === '1') {
  setTimeout(() => process.exit(3), 100);
} else {
  setInterval(() => {}, 60000);
  setTimeout(() => {
    http.createServer((req, res) => {
      res.setHeader('connection', 'close');
      res.end(String(process.pid));
    }).listen(Number(process.env.RR_PORT), '127.0.0.1');
  }, 300);
}
