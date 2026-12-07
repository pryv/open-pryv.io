/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { HttpHeaders } from 'business/src/types/public.ts';
import type { Server as HttpServer, IncomingMessage, ServerResponse } from 'node:http';
import type { CustomAuthFunction } from 'business/src/MethodContext.ts';
const require = createRequire(import.meta.url);
/**
 * Note: Debug tests with: DEBUG=engine,socket.io* npm test --grep="Socket"
 */
const cluster = require('node:cluster');
const { clientIp } = require('middleware/src/clientIp.ts');
const createSocketIOServer = require('socket.io');
const MethodContext = require('business').MethodContext;
const Manager = require('./Manager.ts').default;
const Paths = require('../routes/Paths.ts');
const { getLogger, getConfigSync } = require('@pryv/boiler');
const { getStorageLayer } = require('storage');
const { USERNAME_REGEXP_STR } = require('../schema/helpers.ts');
const errors = require('errors').factory;

/** Longest namespace name considered: `/<username>/<username>` fits. */
const MAX_NAMESPACE_LENGTH = 128;
/** Default of `socketIO.maxMessageBytes`: engine.io's own default, stated. */
const DEFAULT_MAX_MESSAGE_BYTES = 1e6;
const USERNAME_RE = new RegExp(USERNAME_REGEXP_STR);

/**
 * Whether `name` is a namespace a user may connect to: `/<username>`, or
 * `/<username>/<username>` (the path a client builds from a DNS-less API
 * endpoint, `https://host/<username>/`, plus the username: both segments
 * name the same account), at most MAX_NAMESPACE_LENGTH characters. Checked
 * BEFORE socket.io creates the namespace: a refused name costs an error
 * packet and retains nothing, so unauthenticated clients cannot grow the
 * worker's namespace table.
 */
function isUserNamespaceName (name: unknown): boolean {
  if (typeof name !== 'string' || name.length > MAX_NAMESPACE_LENGTH || !name.startsWith('/')) return false;
  // Checked lower-cased, as Manager.extractUsername checks it (retro-compatibility).
  const segments = name.slice(1).split('/').map((segment) => segment.toLowerCase());
  if (segments.length > 2) return false;
  if (segments.length === 2 && segments[0] !== segments[1]) return false;
  return segments.every((segment) => USERNAME_RE.test(segment));
}

/** `socketIO.maxMessageBytes`, read when the server is set up. */
function maxMessageBytes (): number {
  try {
    const value = getConfigSync().get('socketIO:maxMessageBytes');
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  } catch { /* config not ready: keep the default */ }
  return DEFAULT_MAX_MESSAGE_BYTES;
}
type SocketLike = {
  nsp: { name: string; emit (event: string, ...args: unknown[]): unknown };
  handshake: {
    query: Record<string, string | undefined>;
    headers: HttpHeaders;
    address?: string;
  };
  methodContext?: unknown;
  disconnect?: (close?: boolean) => unknown;
  once (event: string, listener: () => void): unknown;
  // The engine.io connection carrying the socket.
  conn: { readyState: string };
};
// Initializes the SocketIO subsystem.
//
async function setupSocketIO (server: HttpServer, api: { call: (...args: unknown[]) => unknown }, customAuthStepFn: CustomAuthFunction) {
  const logger = getLogger('socketIO');
  const storageLayer = await getStorageLayer();
  const io = createSocketIOServer({
    cors: {
      origin: true,
      methods: 'GET,POST',
      credentials: true
    },
    allowEIO3: true, // for compatibility with v2 clients
    // Force WebSocket transport when running in cluster mode.
    // HTTP long-polling breaks with cluster round-robin scheduling because
    // successive requests land on different workers that don't share session state.
    // WebSocket connections are long-lived and stay on the same worker.
    ...(cluster.isWorker ? { transports: ['websocket'] } : {}),
    // A namespace is released once its last socket leaves, including a
    // socket refused at the handshake, so namespaces do not accumulate.
    cleanupEmptyChildNamespaces: true,
    // Largest message (and polling payload) accepted; past it the
    // connection is closed.
    maxHttpBufferSize: maxMessageBytes()
  }).listen(server, {
    path: Paths.SocketIO
  });
  // Engine.IO answers its HTTP requests itself, ahead of the express app, so
  // the API's `nosniff` middleware never sees them. Set the header before
  // Engine.IO handles the request: this covers the polling handshake and
  // polls as well as Engine.IO's own error answers (unknown transport, bad
  // handshake, unknown session), which skip its 'headers' event.
  const socketIOPathPrefix = Paths.SocketIO.replace(/\/$/, '') + '/';
  server.prependListener('request', (req: IncomingMessage, res: ServerResponse) => {
    if (req.url != null && req.url.startsWith(socketIOPathPrefix)) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
    }
  });
  // Manages socket.io connections and delivers method calls to the api.
  const manager = new Manager(logger, io, api, storageLayer, customAuthStepFn);

  // Operator client-revoke reaches ALREADY-OPEN sockets. A socket authenticates
  // once at handshake and then dispatches messages without re-auth, so the
  // per-request revoke check never fires for it. This per-worker timer
  // periodically revalidates every connection (re-reads its access from
  // storage and re-runs every expansion check, the revoke check included;
  // disconnects on failure), bounding a revoked client's
  // socket lifetime to ~clientRevokeCheckSeconds instead of the connection's
  // full life. revalidateConnections is fire-and-forget per connection. The
  // sweep does not keep personal sessions alive (calls on the socket do). Its
  // interval stays within 5 s and 300 s (the boot check warns above 300 s).
  const { getConfigSync } = require('@pryv/boiler');
  let revokeSweepSeconds = 30;
  try {
    const configured = Number(getConfigSync().get('oauth:clientRevokeCheckSeconds'));
    if (Number.isFinite(configured) && configured > 0) revokeSweepSeconds = Math.min(configured, 300);
  } catch { /* keep default */ }
  const revokeSweep = setInterval(() => {
    try { manager.revalidateConnections(); } catch (err: unknown) {
      logger.warn('client-revoke socket sweep failed', err);
    }
  }, Math.max(5, revokeSweepSeconds) * 1000);
  revokeSweep.unref(); // must not keep the worker alive
  // Dynamic namespaces are created on demand, only for user namespace names;
  // when connected the socket is passed to the Manager.
  const dynamicNamespace = io.of((name: string, _auth: unknown, next: (err: Error | null, allow: boolean) => void) => {
    next(null, isUserNamespaceName(name));
  }).on('connect', (socket: SocketLike) => {
    (async () => {
      // The account the handshake authenticated, by its canonical username
      // (the namespace may name it by an alias).
      const username = (socket.methodContext as { user?: { username?: unknown } } | undefined)?.user?.username;
      if (typeof username !== 'string' || username === '') throw new Error('socket connected without an authenticated account');
      const nameSpaceContext = await manager.ensureInitNamespace(socket.nsp, username);
      nameSpaceContext.onConnect(socket);
    })().catch((err: unknown) => {
      logger.error('socket.io: connection setup failed', err);
      // A socket without handlers would stay open answering nothing.
      try { socket.disconnect?.(true); } catch { /* already gone */ }
    });
  });
  // Handshake authentication: the `auth` query parameter's access for the
  // namespace's account, then a connection slot.
  dynamicNamespace.use(async (socket: SocketLike, next: (err: unknown, success?: boolean) => void) => {
    try {
      const nsName = socket.nsp.name;
      const query = socket.handshake.query;
      const userName = manager.extractUsername(nsName);
      if (userName == null) { throw new Error(`Invalid resource "${nsName}".`); }
      if (query.auth == null) { throw new Error("Missing 'auth' parameter with a valid access token."); }
      const contextSource = {
        name: 'socket.io',
        // engine.io records the peer at handshake time; the handshake's own socket
        // may already be closed when a later call is audited.
        ip: clientIp({ headers: socket.handshake.headers, socket: { remoteAddress: socket.handshake.address } })
      };
      const context = new MethodContext(contextSource, userName, query.auth, customAuthStepFn);
      // Resolve the account (an alias to its canonical username)
      await context.init();
      // Load access
      await context.retrieveExpandedAccess(storageLayer);
      const release = manager.reserveConnectionSlot(context.access.id, context.user.id);
      if (release == null) {
        const refused = errors.tooManyRequests('Too many connections are open with this access or account on this server. Close one and retry.');
        // A refused socket.io client receives the error's `message` and
        // `data` only: carry the error id in `data`.
        refused.data = { id: refused.id, message: refused.message };
        return next(refused, false);
      }
      // The slot is given back on the socket's disconnect (also when the
      // connection setup fails, as that disconnects it). A socket that never
      // connects emits no disconnect: socket.io drops it when its transport
      // closed during the steps above, so give the slot back here in that
      // case. From here on nothing yields to I/O before socket.io connects
      // the socket, so the transport cannot close in between.
      if (socket.conn.readyState !== 'open') {
        release();
        throw new Error('The connection closed during the handshake.');
      }
      socket.once('disconnect', release);
      // attach context to socket for further usage.
      socket.methodContext = context;
      next(null, true);
    } catch (err) {
      next(err, false);
    }
  });
  // register wildcard to all namespaces
  dynamicNamespace.use(require('socketio-wildcard')());
  return { io, manager };
}
export default setupSocketIO;
export { setupSocketIO, isUserNamespaceName };
