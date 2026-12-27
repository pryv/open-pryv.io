/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Manages the rqlited child process lifecycle.
 * Spawned by master.js before workers start.
 *
 * Single-core: starts rqlited as a standalone node (no join).
 * Multi-core (`cluster.discoveryEnabled`): finds its peers through DNS
 * discovery on lsc.{dns.domain}.
 * DNSless multi-core member (no DNS discovery): joins through the Raft
 * addresses of `storages.engines.rqlite.joinAddresses` (written by the join
 * bundle) when its Raft data dir is empty.
 */

import type { ChildProcess } from 'child_process';
import { createRequire } from 'node:module';
import type { RqliteAuth } from './auth.ts';
const require = createRequire(import.meta.url);
const { authFilePath, authRefusedMessage, basicAuthHeader, removeAuthFile, writeAuthFile } = require('./auth.ts');

const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

let rqliteChild: ChildProcess | null = null;

/**
 * Default budget for rqlited's HTTP API to answer /readyz at boot.
 * Overridden by `storages.engines.rqlite.readyTimeoutMs`.
 */
const DEFAULT_READY_TIMEOUT_MS = 30000;

/**
 * How long `stop()` waits for rqlited to exit after SIGTERM before sending
 * SIGKILL. rqlited takes a snapshot when it closes (tens of milliseconds
 * normally, more on a large store or a slow disk); a SIGKILL in the middle of
 * it can leave the snapshot store missing data, which a later restore copies
 * into the live database. Kept above a slow snapshot and below a supervisor's
 * stop timeout (systemd units commonly use 30 s).
 */
const STOP_KILL_TIMEOUT_MS = 20000;

interface TlsConfig {
  caFile: string;
  certFile: string;
  keyFile: string;
  verifyClient?: boolean;
  verifyServerName?: string | null;
}

interface RqliteOpts {
  coreId: string;
  binPath?: string;
  dataDir: string;
  httpPort?: number;
  raftPort?: number;
  dnsDomain?: string | null;
  discoveryEnabled?: boolean;
  nonVoter?: boolean;
  /**
   * `storages.engines.rqlite.bootstrapCluster`: this core may bootstrap the
   * platform's Raft cluster on its own (`-bootstrap-expect 1`) when it starts
   * as a voter with DNS discovery and an empty data dir. Set only for the
   * first start of a new multi-core platform's first core. Absent: read from
   * the configuration by `start()`; false by default.
   */
  bootstrapCluster?: boolean;
  /**
   * Set by `start()` for a voting core that must join (see `raftStartMode`):
   * the Raft addresses of the platform's other cores, passed with `-join`
   * instead of the discovery flags.
   */
  joinAddresses?: string[] | null;
  /**
   * `storages.engines.rqlite.joinAddresses`: the Raft addresses a core
   * without DNS discovery joins through when its Raft data dir is empty (see
   * `raftStartMode`). Absent: read from the configuration by `start()`.
   */
  configuredJoinAddresses?: unknown;
  coreIp?: string | null;
  /**
   * Address the HTTP API listens on (`storages.engines.rqlite.httpBindAddr`).
   * Null (default): loopback. Binding it elsewhere is an explicit opt-in and
   * logs a warning at boot (the API is plaintext, and unauthenticated unless
   * `auth` is enforced).
   */
  httpBindAddr?: string | null;
  tls?: TlsConfig | null;
  /**
   * Credentials on the HTTP API (`storages.engines.rqlite.auth`, read with
   * `readAuthConfig`). Null: none. Set: sent on this module's own calls; with
   * `enforce`, rqlited is started with `-auth` and `-join-as`.
   */
  auth?: RqliteAuth | null;
  /** The credentials file passed to `-auth` (computed by `start()`; `buildArgs` stays pure). */
  authFile?: string | null;
  readyTimeoutMs?: number;
  /**
   * A start that may go on without a leader (a core starting on its boot
   * cache): after the readiness budget, a node holding Raft state that does
   * not join and answers `/readyz?noleader` is taken as started (`start`
   * resolves `{ leader: false }`). An rqlited that exits is fatal whatever.
   */
  mayStartWithoutLeader?: boolean;
  /** Resolves `lsc.<domain>` to its IPv4 addresses (tests); `dns.promises.resolve4` by default. */
  resolveLsc?: (name: string) => Promise<string[]>;
  /**
   * File rqlited appends its stdout and stderr to. Null (default): rqlited
   * writes to the master's own stdout and stderr. Never a pipe read by the
   * master: rqlited must outlive the master's output handling, see `start()`.
   */
  logFile?: string | null;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

/** The part of `storages.engines.rqlite` that `startOptionsFromConfig` reads. */
type RqliteEngineConfig = {
  url?: string;
  binPath?: string;
  dataDir?: string;
  raftPort?: number;
  httpBindAddr?: string | null;
  tls?: TlsConfig | null;
  auth?: unknown;
  readyTimeoutMs?: number;
  logFile?: string | null;
};

/**
 * The options of `start()` for this core's rqlited, from its configuration:
 * used by the master's start and by a tool that needs the platform store of
 * a core that is not running (`bin/keys.js`).
 */
function startOptionsFromConfig (config: { get: (key: string) => unknown },
  log: (msg: string) => void, warn: (msg: string) => void): RqliteOpts {
  const { readAuthConfig } = require('./auth.ts');
  const rqliteConfig = (config.get('storages:engines:rqlite') || {}) as RqliteEngineConfig;
  const httpPort = new URL(rqliteConfig.url || 'http://localhost:4001').port || 4001;
  return {
    coreId: (config.get('core:id') as string) || 'single',
    binPath: rqliteConfig.binPath || 'bin-ext/rqlited',
    dataDir: rqliteConfig.dataDir || 'var-pryv/rqlite-data',
    httpPort: parseInt(String(httpPort)),
    raftPort: rqliteConfig.raftPort || 4002,
    dnsDomain: (config.get('dns:domain') as string | null) || null,
    // rqlited DNS-based peer discovery is opt-in. Multi-core deploys
    // set `cluster.discoveryEnabled: true`; single-core deploys leave
    // it false even when `dns.domain` is set, otherwise rqlited boots
    // into a 30 s timeout looking for peers via the embedded DNS that
    // hasn't started yet (the master starts it after rqlited).
    discoveryEnabled: config.get('cluster:discoveryEnabled') === true,
    // A non-voter core replicates the platform DB and forwards writes
    // to the leader but never counts toward quorum, so it cannot stall
    // the cluster if it goes unreachable. Recommended for the extra
    // cores of a 2-core deployment (keeps the first core a 1-of-1
    // quorum). Promote to voter only at >=3 cores.
    nonVoter: config.get('core:nonVoter') === true,
    coreIp: (config.get('core:ip') as string | null) || null,
    // The HTTP API listens on loopback unless explicitly bound elsewhere.
    httpBindAddr: rqliteConfig.httpBindAddr || null,
    tls: rqliteConfig.tls || null,
    auth: readAuthConfig(rqliteConfig.auth),
    // How long to wait for rqlited's HTTP API at boot. Nodes with a
    // large platform dataset or slow disks can need more than the
    // default; the boot fails (and the supervisor restarts the
    // container) when this budget is exceeded.
    readyTimeoutMs: rqliteConfig.readyTimeoutMs,
    // rqlited writes to the master's stdout / stderr, or appends to
    // this file when set; never to pipes the master reads.
    logFile: rqliteConfig.logFile || null,
    log,
    warn
  };
}

/** Whether something accepts connections at the host and port of `url` (the rqlited HTTP API). */
async function answersAt (url: string, timeoutMs: number = 1000): Promise<boolean> {
  const u = new URL(url);
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  return await acceptsConnections(u.hostname, port, timeoutMs);
}

/** What `ownRqlitedStartRefusal` decides on, gathered by `ownRqlitedFacts`. */
interface OwnRqlitedFacts {
  /** `storages.engines.rqlite.url` */
  url: string;
  /** The data dir, absolute. */
  dataDir: string;
  raftPort: number;
  /** Something accepts connections at `url` (the HTTP API). */
  httpAnswers: boolean;
  /** Something accepts connections on this core's Raft port. */
  raftAnswers: boolean;
  hasRaftState: boolean;
  /** `JOIN_PENDING_FILE` is in the data dir. */
  joinPending: boolean;
  /** The effective uid of this process (null: not known on this platform). */
  uid: number | null;
  /** The uid owning the data dir (null: no data dir). */
  dataDirOwner: number | null;
}

/**
 * Why a tool must not start this core's rqlited for itself, or null when it
 * may. Pure. Only a core that has run (Raft state in its data dir, no join
 * left pending) and is not running (nothing on its HTTP API nor on its Raft
 * port) is started, and only by the user owning its data dir: from an empty
 * data dir rqlited would bootstrap or join a cluster, a pending join would be
 * cleared, a second rqlited must never open a live data dir, and files created
 * by another user would stop the core's next start.
 */
function ownRqlitedStartRefusal (f: OwnRqlitedFacts): string | null {
  if (f.httpAnswers) return `the platform store answers at ${f.url}: there is nothing to start`;
  if (f.raftAnswers) {
    return `a process holds this core's Raft port ${f.raftPort}: the core is starting, or an rqlited of it is left ` +
      'running. Wait until the core answers, or stop that rqlited, then run again';
  }
  if (!f.hasRaftState) {
    return `this core's rqlited has never completed a start (no Raft state in ${f.dataDir}), and started here it ` +
      'would bootstrap or join a cluster. Start the core first, or run this on a core that has run';
  }
  if (f.joinPending) {
    return `the last start of this core never completed its join to the platform's cluster (${JOIN_PENDING_FILE} in ` +
      `${f.dataDir}). Start the core first: its start joins again`;
  }
  if (f.uid != null && f.dataDirOwner != null && f.uid !== f.dataDirOwner) {
    return `the data dir ${f.dataDir} belongs to uid ${f.dataDirOwner} and this tool runs as uid ${f.uid}: run it as ` +
      'the user the core runs as (files an rqlited of another user creates there would stop the core\'s next start)';
  }
  return null;
}

/** The facts `ownRqlitedStartRefusal` decides on, for the start options `opts` and the HTTP API at `url`. */
async function ownRqlitedFacts (opts: RqliteOpts, url: string): Promise<OwnRqlitedFacts> {
  const dataDir = path.isAbsolute(opts.dataDir) ? opts.dataDir : path.resolve(process.cwd(), opts.dataDir);
  const raftPort = opts.raftPort ?? 4002;
  const httpAnswers = await answersAt(url);
  // Raft binds loopback or all interfaces: loopback reaches it (as in `start()`).
  const raftAnswers = await acceptsConnections('127.0.0.1', raftPort);
  let dataDirOwner: number | null = null;
  try { dataDirOwner = fs.statSync(dataDir).uid; } catch { /* no data dir */ }
  return {
    url,
    dataDir,
    raftPort,
    httpAnswers,
    raftAnswers,
    hasRaftState: hasRaftState(dataDir),
    joinPending: fs.existsSync(path.join(dataDir, JOIN_PENDING_FILE)),
    uid: typeof process.geteuid === 'function' ? process.geteuid() : null,
    dataDirOwner
  };
}

/**
 * Build the argv passed to rqlited. Pure function: no side effects (throws on
 * an incomplete `tls` block or enforced `auth` without `authFile`).
 * Exported so callers can unit-test argv construction without spawning
 * a real process.
 */
function buildArgs (opts: RqliteOpts): string[] {
  const {
    coreId,
    httpPort = 4001,
    raftPort = 4002,
    dnsDomain = null,
    discoveryEnabled = false,
    nonVoter = false,
    joinAddresses = null,
    coreIp = null,
    httpBindAddr = null,
    tls = null,
    auth = null,
    authFile = null,
    dataDir
  } = opts;

  const advAddr = (coreIp || '127.0.0.1');
  // The HTTP API is plaintext (the tls block below only secures the raft
  // channel) and requires credentials only when `auth` is enforced, so it
  // listens on loopback in every mode unless the operator binds it elsewhere
  // explicitly. Peers never need it: they replicate, forward writes and answer
  // /nodes over the Raft port.
  // Multi-core: advAddr is the core's public IP which is NAT'd on EC2 and
  // most cloud VMs (the network interface doesn't actually hold that IP), so
  // Raft binds 0.0.0.0 and -raft-adv-addr tells peers the public address.
  // Single-core keeps Raft on loopback too.
  const isMultiCore = (coreIp != null);
  const httpAddr = `${formatBindHost(httpBindAddr ?? '127.0.0.1')}:${httpPort}`;
  const raftBindAddr = isMultiCore ? `0.0.0.0:${raftPort}` : `${advAddr}:${raftPort}`;

  const args: string[] = [
    '-node-id', coreId,
    '-http-addr', httpAddr,
    '-http-adv-addr', advAddr + ':' + httpPort,
    '-raft-addr', raftBindAddr
  ];
  if (isMultiCore) {
    args.push('-raft-adv-addr', `${advAddr}:${raftPort}`);
  }
  // A node must NOT remove itself from the Raft cluster on shutdown: a
  // restart (crash, upgrade, container reschedule) is not a decommission.
  // Auto-removal made multi-core clusters shrink on every restart and be
  // fragile under orchestrators. Permanent removal of a node is a deliberate
  // operator action, not a side effect of the process stopping.

  // A non-voter (read-only) node replicates the store and forwards writes to
  // the leader but does NOT count toward quorum or vote in elections. Joining
  // a new core as a non-voter means an unreachable/stranded joiner can never
  // stall the existing cluster. Promotion to voter is a deliberate operator
  // step (remove + rejoin as voter), reserved for >=3-core clusters.
  if (nonVoter) {
    args.push('-raft-non-voter');
  }

  if (joinAddresses != null) {
    // A core starting from an empty data dir that must join the platform's
    // cluster: a voting core that is not the platform's first (DNS
    // discovery), or any core without DNS discovery that has join addresses
    // configured. It joins through the other cores' Raft addresses and never
    // bootstraps a cluster of its own. rqlited exits when the join fails
    // (after its join attempts), and the boot fails with it. The Raft TLS
    // flags and `-join-as` below apply to the join as to any other start.
    if (joinAddresses.length === 0) {
      throw new Error('rqlite: no other core to join (the platform\'s other cores\' Raft addresses are needed)');
    }
    args.push('-join', joinAddresses.join(','));
  } else if (dnsDomain != null && discoveryEnabled) {
    const discoName = 'lsc.' + dnsDomain;
    args.push(
      '-disco-mode', 'dns',
      '-disco-config', JSON.stringify({ name: discoName, port: raftPort })
    );
    // rqlited requires -bootstrap-expect together with -disco-mode for
    // VOTING nodes. 1 lets the first core come up alone. A voting core
    // starting from an empty data dir with these flags (rqlite 10
    // bootstrapper) first tries to join the addresses the DNS record lists;
    // when that fails (the cluster's nodes unreachable, or the record listing
    // only the new core), one notification is enough for it to bootstrap a
    // separate one-node cluster. `start()` therefore gives these flags to an
    // empty voting core only when it may bootstrap the platform's cluster
    // (`bootstrapCluster`, see `raftStartMode`); any other empty voting core
    // gets `-join` above. Once a node holds Raft state, -bootstrap-expect is
    // ignored on restarts (raft log wins).
    // A non-voter must NOT get -bootstrap-expect: read-only nodes cannot
    // bootstrap a cluster, and rqlited terminates with an error if it sees
    // both flags together.
    if (!nonVoter) {
      args.push('-bootstrap-expect', '1');
    }
  }
  // Single-core (discoveryEnabled=false) deliberately gets neither flag:
  // rqlited auto-bootstraps a 1-node cluster on first run from an empty
  // data dir and reuses the raft log on restart.

  if (tls != null) {
    const { caFile, certFile, keyFile, verifyClient = true, verifyServerName = null } = tls;
    if (caFile == null || certFile == null || keyFile == null) {
      throw new Error('rqlite tls config requires caFile, certFile and keyFile (or set tls: null to disable)');
    }
    args.push(
      '-node-ca-cert', caFile,
      '-node-cert', certFile,
      '-node-key', keyFile
    );
    if (verifyClient) args.push('-node-verify-client');
    if (verifyServerName != null) args.push('-node-verify-server-name', verifyServerName);
  }

  // Required credentials: the HTTP API refuses a request without them
  // (`/readyz` excepted, see the credentials file), and a node joining the
  // cluster presents them to the node it joins (`-join-as`). The argv holds
  // the file path and the user name only, never the password.
  if (auth?.enforce) {
    if (authFile == null || authFile === '') {
      throw new Error('rqlite credentials are enforced but no credentials file path was given');
    }
    args.push('-auth', authFile, '-join-as', auth.username);
  }

  args.push(dataDir);
  return args;
}

type RaftStartMode = 'standalone' | 'discovery' | 'join' | 'join-configured';

/**
 * How rqlited starts its Raft node. Pure; exported for tests.
 * - `standalone`: no DNS discovery and nothing to join: rqlited bootstraps a
 *   one-node cluster on an empty data dir (single-core, the first core of a
 *   DNSless platform), or restarts from the Raft state it holds.
 * - `discovery`: DNS discovery flags (with `-bootstrap-expect 1` for a
 *   voter): a non-voter (it never bootstraps), a node that holds Raft state
 *   (the flags are ignored on a restart), or the platform's first core
 *   allowed to bootstrap the cluster (`bootstrapCluster`).
 * - `join`: a voting core with an empty data dir that may not bootstrap:
 *   `-join` to the other cores listed in `lsc.<domain>`, never a cluster of
 *   its own (with the discovery flags it would bootstrap a separate one-node
 *   cluster whenever the existing one is unreachable at that moment).
 * - `join-configured`: no DNS discovery (a DNSless multi-core member), an
 *   empty data dir and join addresses configured
 *   (`storages.engines.rqlite.joinAddresses`, written by the join bundle):
 *   `-join` to those addresses, voter or non-voter. `-join` is passed for an
 *   empty data dir only: a node holding Raft state restarts from it
 *   (`standalone`), whatever the configuration lists. What a join that never
 *   completed left in the data dir is not Raft state: `start()` clears it
 *   first (`JOIN_PENDING_FILE`), here and for `join` / `discovery` alike.
 */
function raftStartMode (opts: { dnsDomain?: string | null; discoveryEnabled?: boolean; nonVoter?: boolean; hasRaftState: boolean; bootstrapCluster?: boolean; hasJoinAddresses?: boolean }): RaftStartMode {
  if (opts.dnsDomain == null || opts.discoveryEnabled !== true) {
    if (opts.hasJoinAddresses === true && !opts.hasRaftState && opts.bootstrapCluster !== true) return 'join-configured';
    return 'standalone';
  }
  if (opts.nonVoter === true || opts.hasRaftState || opts.bootstrapCluster === true) return 'discovery';
  return 'join';
}

/**
 * Why `storages.engines.rqlite.joinAddresses` is unusable, or null. Pure;
 * used by `start()` (a malformed list stops it), exported for a boot check.
 * Null, an empty list and a list of `host:port` (IPv6 hosts in brackets) or
 * bare hosts (the Raft port is added) are accepted; a comma-separated string
 * (an environment override) is read as a list.
 */
function joinAddressesProblem (value: unknown): string | null {
  const list = joinAddressList(value);
  if (list == null) return 'storages.engines.rqlite.joinAddresses must be a list of Raft addresses (host:port), or null';
  for (const entry of list) {
    if (parseRaftAddress(entry, 4002) == null) {
      return `storages.engines.rqlite.joinAddresses: ${JSON.stringify(entry)} is not a Raft address (host:port, an IPv6 host in brackets)`;
    }
  }
  return null;
}

/** `value` as a list of strings (null and '' give an empty list), or null when it is not one. */
function joinAddressList (value: unknown): string[] | null {
  if (value == null || value === '') return [];
  if (typeof value === 'string') return value.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  if (!Array.isArray(value)) return null;
  if (!value.every((v) => typeof v === 'string')) return null;
  return value.map((s: string) => s.trim()).filter((s: string) => s.length > 0);
}

/** `entry` as `{ host, port }` (host without brackets), the Raft port added to a bare host; null when invalid. */
function parseRaftAddress (entry: string, raftPort: number): { host: string; port: number } | null {
  const text = entry.trim();
  let host: string;
  let port: string | null = null;
  const bracketed = /^\[([0-9A-Fa-f:.]+)\](?::(\d+))?$/.exec(text);
  if (bracketed != null) {
    host = bracketed[1];
    port = bracketed[2] ?? null;
  } else if ((text.match(/:/g) ?? []).length > 1) {
    // A bare IPv6 address: no port can be told apart.
    if (!/^[0-9A-Fa-f:.]+$/.test(text)) return null;
    host = text;
  } else {
    const m = /^([A-Za-z0-9.-]+)(?::(\d+))?$/.exec(text);
    if (m == null) return null;
    host = m[1];
    port = m[2] ?? null;
  }
  const portNumber = port == null ? raftPort : Number(port);
  if (host === '' || !Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) return null;
  return { host, port: portNumber };
}

/**
 * The configured join addresses as rqlited's `-join` takes them (`host:port`,
 * IPv6 in brackets), duplicates and this core's own Raft address
 * (`coreIp:raftPort`) left out. Pure; exported for tests. Throws on an
 * invalid list (see `joinAddressesProblem`).
 */
function configuredJoinTargets (value: unknown, coreIp: string | null, raftPort: number): string[] {
  const problem = joinAddressesProblem(value);
  if (problem != null) throw new Error(problem);
  const own = coreIp?.trim().replace(/^\[|\]$/g, '') ?? null;
  const out: string[] = [];
  for (const entry of joinAddressList(value) as string[]) {
    const { host, port } = parseRaftAddress(entry, raftPort)!;
    if (host === own && port === raftPort) continue;
    const formatted = (host.includes(':') ? `[${host}]` : host) + ':' + port;
    if (!out.includes(formatted)) out.push(formatted);
  }
  return out;
}

/** Why a core without DNS discovery cannot start: it must join and has nothing to join. */
function noConfiguredJoinMessage (detail: string): string {
  return `rqlite: ${detail}, so it must join the platform's Raft cluster, and it has no way to: it has no DNS discovery ` +
    '(dns.domain + cluster.discoveryEnabled) and storages.engines.rqlite.joinAddresses lists no other core. ' +
    'A core joined with a bundle of this release gets the issuing core\'s Raft address there; otherwise set it to the ' +
    'Raft address of a running core of the platform (its core.ip and storages.engines.rqlite.raftPort, e.g. 10.0.0.5:4002).';
}

/** Whether rqlited's data dir holds Raft state (rqlite's own test: its `raft.db` exists). */
function hasRaftState (dataDir: string): boolean {
  return fs.existsSync(path.join(dataDir, 'raft.db'));
}

/**
 * Written in the data dir before a start that joins the platform's cluster,
 * removed once that rqlited is ready (a node that answers ready has joined: a
 * failed join makes rqlited exit). rqlited creates `raft.db` when it opens its
 * store, before the join, and leaves it when the join fails: without this
 * marker the next start would read that as Raft state and drop `-join` (a
 * non-voter then cannot start, a voter bootstraps a separate cluster). Still
 * there at a start: the previous join never completed (failed, or the master
 * stopped before it ended), see `clearIncompleteJoin`.
 */
const JOIN_PENDING_FILE = 'join-pending';

/**
 * What rqlited keeps in its data dir: the Raft log (`raft.db`), its
 * directory of Raft state (`raft`), the SQLite store and its sidecars
 * (`db.sqlite*`), the snapshot stores (`wsnapshots`, `rsnapshots`), the
 * extensions directory (seen with rqlited 10.7.5 after a failed join:
 * `db.sqlite db.sqlite-shm db.sqlite-wal extensions raft raft.db wsnapshots`)
 * and, since rqlite 10.11, the node metrics it keeps across restarts (`metrics`).
 */
function isRqlitedEntry (name: string): boolean {
  return ['raft.db', 'raft', 'wsnapshots', 'rsnapshots', 'extensions', 'metrics', JOIN_PENDING_FILE].includes(name) || /^db\.sqlite/.test(name);
}

/**
 * Remove what an incomplete join left in `dataDir`: rqlited's own entries
 * (`isRqlitedEntry`, an empty log at most; a node that joined but was stopped
 * before the marker was removed re-replicates the platform store from the
 * leader) and the marker. Any other entry (a data dir shared with other
 * files) is left where it is. Returns the removed names. Exported for tests.
 */
function clearIncompleteJoin (dataDir: string): string[] {
  const removed: string[] = [];
  for (const name of fs.readdirSync(dataDir)) {
    if (!isRqlitedEntry(name)) continue;
    fs.rmSync(path.join(dataDir, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/**
 * The Raft addresses to join (`host:raftPort`): the addresses `lsc.<domain>`
 * lists (`records`), this core's own (`coreIp`) left out. Pure; exported for
 * tests.
 */
function joinAddressesFrom (records: string[], coreIp: string | null, raftPort: number): string[] {
  const own = coreIp?.trim().replace(/^\[|\]$/g, '') ?? null;
  return [...new Set(records)].filter((ip) => ip !== own).map((ip) => (ip.includes(':') ? `[${ip}]` : ip) + ':' + raftPort);
}

/** Why a joining core cannot start: no other core found to join. */
function noJoinTargetMessage (dnsDomain: string, detail: string): string {
  return 'rqlite: this core starts as a voter of a multi-core platform (cluster.discoveryEnabled) with an empty Raft data dir, ' +
    `so it joins the platform's cluster and never bootstraps one of its own (it would form a separate cluster): ${detail}. ` +
    `Start it once the platform's other cores are running and listed in lsc.${dnsDomain}. On the platform's first core only, ` +
    'for the first start of a new platform, set storages.engines.rqlite.bootstrapCluster: true (and remove it afterwards).';
}

/** The IPv4 addresses `name` resolves to. */
async function resolveLsc (name: string): Promise<string[]> {
  return await require('node:dns').promises.resolve4(name);
}

/** `storages.engines.rqlite.joinAddresses` from the configuration (null when unreadable). */
async function joinAddressesFromConfig (): Promise<unknown> {
  try {
    const { getConfig } = require('@pryv/boiler');
    return (await getConfig()).get('storages:engines:rqlite:joinAddresses') ?? null;
  } catch {
    return null;
  }
}

/** `storages.engines.rqlite.bootstrapCluster` from the configuration (false when unreadable). */
async function bootstrapClusterFromConfig (): Promise<boolean> {
  try {
    const { getConfig } = require('@pryv/boiler');
    return (await getConfig()).get('storages:engines:rqlite:bootstrapCluster') === true;
  } catch {
    return false;
  }
}

/** A bind address for `host:port`: an IPv6 address gets brackets. */
function formatBindHost (addr: string): string {
  if (typeof addr !== 'string' || addr.trim() === '') {
    throw new Error('storages.engines.rqlite.httpBindAddr must be an address (e.g. 127.0.0.1), or null for loopback');
  }
  const host = addr.trim();
  if (host.startsWith('[')) return host;
  if (host.includes(':')) {
    // One colon is "host:port"; IPv6 addresses have at least two.
    if (host.indexOf(':') === host.lastIndexOf(':')) {
      throw new Error(`storages.engines.rqlite.httpBindAddr takes an address without a port (got ${JSON.stringify(addr)}); the port comes from storages.engines.rqlite.url`);
    }
    return `[${host}]`;
  }
  return host;
}

/** Host to probe the local HTTP API on: loopback unless bound to one address. */
function probeHost (httpBindAddr: string | null): string {
  if (httpBindAddr == null) return '127.0.0.1';
  const host = httpBindAddr.trim().replace(/^\[|\]$/g, '');
  if (host === '0.0.0.0' || host === '::') return '127.0.0.1';
  return formatBindHost(host);
}

function isLoopbackHost (addr: string): boolean {
  const host = addr.trim().replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * Warnings to log when rqlited starts with `opts`. Pure; exported for tests.
 * - the HTTP API bound to a non-loopback address: without enforced
 *   credentials, unauthenticated read/write access to the platform database
 *   for whoever reaches it; with them, credentials sent in clear text.
 * A multi-core node without Raft TLS is not a warning but a refusal, see
 * `raftTlsProblem`.
 */
function bootWarnings (opts: Pick<RqliteOpts, 'httpBindAddr' | 'httpPort' | 'auth'>): string[] {
  const warnings: string[] = [];
  const { httpBindAddr = null, httpPort = 4001, auth = null } = opts;
  if (httpBindAddr != null && !isLoopbackHost(httpBindAddr)) {
    const where = `rqlite HTTP API listens on ${httpBindAddr}:${httpPort} (storages.engines.rqlite.httpBindAddr). `;
    if (auth?.enforce) {
      warnings.push(where + 'It is reachable from the network; it requires credentials, sent in clear text ' +
        '(no TLS on this port): make sure no host outside this machine can reach that port, or remove the setting ' +
        'to listen on loopback only.');
    } else {
      warnings.push(where + 'It is unauthenticated and gives full read and write access to the platform database: ' +
        'make sure no host outside this machine can reach that port, or remove the setting to listen on loopback only.');
    }
  }
  return warnings;
}

interface RaftTlsInput {
  /** `core.ip`: set on a multi-core node, whose Raft port listens on all interfaces. */
  coreIp?: string | null;
  /** `storages.engines.rqlite.tls` */
  tls?: TlsConfig | null;
  /** `storages.engines.rqlite.external`: this node spawns no rqlited of its own. */
  external?: boolean | null;
  /** `storages.platform.engine` (absent means rqlite). */
  platformEngine?: string | null;
}

/**
 * Why this node must not start, or null. Pure; shared by `start()`, the boot
 * config validation and `bin/check-config.js` so the three never disagree.
 *
 * A multi-core node (`core.ip` set) that runs its own rqlited binds the Raft
 * port on all interfaces; without TLS any host that reaches that port can join
 * or address the cluster, and with it read and write the platform database.
 */
function raftTlsProblem (opts: RaftTlsInput): string | null {
  const { coreIp = null, tls = null, external = null, platformEngine = null } = opts;
  if ((platformEngine ?? 'rqlite') !== 'rqlite') return null;
  if (!coreIp) return null;
  if (external === true) return null;
  if (tls != null) return null;
  return 'multi-core node (core.ip is set) without Raft TLS (storages.engines.rqlite.tls is not set): ' +
    'any host that reaches the Raft port could join or address the cluster, so the node refuses to start. ' +
    'Issue node certificates with `node bin/bootstrap.js init-ca-holder` (see SINGLE-TO-MULTIPLE.md), which sets ' +
    'storages.engines.rqlite.tls; a single-core node does not need core.ip: remove it (a dns-active ' +
    'single-core node sets dns.publicIp instead, which its A record falls back to).';
}

interface JoinCoreIpInput {
  /** `storages.engines.rqlite.joinAddresses` */
  joinAddresses?: unknown;
  /** `core.ip` */
  coreIp?: string | null;
  /** `dns.domain` */
  dnsDomain?: string | null;
  /** `cluster.discoveryEnabled` */
  discoveryEnabled?: boolean | null;
  /** `storages.engines.rqlite.external`: this node spawns no rqlited of its own. */
  external?: boolean | null;
  /** `storages.platform.engine` (absent means rqlite). */
  platformEngine?: string | null;
}

/**
 * Why this node must not start, or null: join addresses on a core without
 * DNS discovery and without `core.ip`. Without core.ip the Raft port is bound
 * and advertised on loopback, and no Raft TLS is required (see
 * `raftTlsProblem`): a join from there would be plaintext and unreachable for
 * the other cores. Pure; shared by `start()` and `bin/check-config.js`. A
 * malformed list is `joinAddressesProblem`'s.
 */
function joinWithoutCoreIpProblem (opts: JoinCoreIpInput): string | null {
  const { joinAddresses = null, coreIp = null, dnsDomain = null, discoveryEnabled = null, external = null, platformEngine = null } = opts;
  if ((platformEngine ?? 'rqlite') !== 'rqlite') return null;
  if (external === true) return null;
  if ((joinAddressList(joinAddresses) ?? []).length === 0) return null;
  if (dnsDomain != null && discoveryEnabled === true) return null;
  if (coreIp) return null;
  return 'rqlite: storages.engines.rqlite.joinAddresses is set but core.ip is not: a core that joins the platform\'s ' +
    'cluster needs core.ip (the address the other cores reach its Raft port on) and storages.engines.rqlite.tls ' +
    '(see SINGLE-TO-MULTIPLE.md); remove joinAddresses on a single core.';
}

/**
 * Whether a process accepts TCP connections on `host:port` (refused, failed or
 * no answer within `timeoutMs`: false).
 */
function acceptsConnections (host: string, port: number, timeoutMs: number = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = require('node:net').connect({ host: host.replace(/^\[|\]$/g, ''), port });
    const done = (result: boolean) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * Resolve the readiness budget from config. Accepts a number or a numeric
 * string (environment overrides arrive as strings); null / undefined fall
 * back to the default. Anything else is a config error and must fail the
 * boot loudly rather than produce a loop that never polls.
 */
function resolveReadyTimeoutMs (value: unknown): number {
  if (value == null) return DEFAULT_READY_TIMEOUT_MS;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`storages.engines.rqlite.readyTimeoutMs must be a positive number of milliseconds (got ${JSON.stringify(value)})`);
  }
  return n;
}

async function start (opts: RqliteOpts): Promise<{ leader: boolean }> {
  const {
    binPath,
    dataDir,
    tls = null,
    auth = null,
    log = console.log,
    warn = log
  } = opts;

  // Refused before anything touches the disk or spawns a process.
  const refusal = raftTlsProblem({ coreIp: opts.coreIp, tls });
  if (refusal != null) throw new Error(refusal);

  const absDataDir = path.isAbsolute(dataDir) ? dataDir : path.resolve(process.cwd(), dataDir);
  const absBinPath = path.isAbsolute(binPath) ? binPath : path.resolve(process.cwd(), binPath as string);

  fs.mkdirSync(absDataDir, { recursive: true });

  const authFile = authFilePath(absDataDir);
  const httpPort = opts.httpPort || 4001;
  const raftPort = opts.raftPort ?? 4002;
  const httpUrl = `http://${probeHost(opts.httpBindAddr ?? null)}:${httpPort}`;
  const authHeader: string | null = auth != null ? basicAuthHeader(auth) : null;
  const joinPendingFile = path.join(absDataDir, JOIN_PENDING_FILE);
  if (fs.existsSync(joinPendingFile)) {
    // The previous start joined and never became ready: what it left is not
    // Raft state of this platform's cluster. Cleared, so this start joins again.
    // Not while a process listens on this core's rqlited ports: most likely the
    // rqlited of that start, still running on these files (its master killed
    // during the join, outside a container); deleting them under it would
    // help nothing. Raft binds loopback or all interfaces: loopback reaches it.
    const held: number[] = [];
    if (await acceptsConnections(probeHost(opts.httpBindAddr ?? null), httpPort)) held.push(httpPort);
    if (await acceptsConnections('127.0.0.1', raftPort)) held.push(raftPort);
    if (held.length > 0) {
      const pid = held.includes(httpPort) ? await fetchStatusPid(httpUrl, authHeader) : null;
      throw new Error(`rqlite: the previous start of this core never completed its join to the platform's cluster (${JOIN_PENDING_FILE} ` +
        `was left in ${absDataDir}) and a process still listens on port ${held.join(' and ')}` +
        (pid != null ? ` (an rqlited, pid ${pid})` : '') +
        ': most likely the rqlited of that start, still running on the data dir ' +
        `${absDataDir}. Nothing was removed. Stop it before starting the master.`);
    }
    // Named before the removal, so a removal that fails half-way still left a line.
    const left = fs.readdirSync(absDataDir).filter(isRqlitedEntry);
    warn(`rqlited: the previous start of this core never completed its join to the platform's cluster (${JOIN_PENDING_FILE} ` +
      `was left in ${absDataDir}): removing what rqlited left there (${left.join(', ')}); this start goes on from an empty Raft data dir`);
    clearIncompleteJoin(absDataDir);
  }

  // The credentials file is written at each start (a changed password applies
  // with a restart) and removed when rqlited is not to require credentials, so
  // a stale file never outlives its configuration.
  if (auth?.enforce) {
    writeAuthFile(authFile, auth);
  } else {
    removeAuthFile(authFile);
  }

  // A voting core with an empty data dir joins the platform's cluster unless
  // it may bootstrap it (see `raftStartMode`).
  const bootstrapCluster = opts.bootstrapCluster ?? await bootstrapClusterFromConfig();
  const configuredJoin = opts.configuredJoinAddresses !== undefined ? opts.configuredJoinAddresses : await joinAddressesFromConfig();
  // Validated before the mode is chosen: a malformed list is a refusal, not "nothing to join".
  const configuredTargets = configuredJoinTargets(configuredJoin, opts.coreIp ?? null, raftPort);
  const configuredJoinListed = (joinAddressList(configuredJoin) ?? []).length > 0;
  const joinRefusal = joinWithoutCoreIpProblem({
    joinAddresses: configuredJoin,
    coreIp: opts.coreIp,
    dnsDomain: opts.dnsDomain,
    discoveryEnabled: opts.discoveryEnabled
  });
  if (joinRefusal != null) throw new Error(joinRefusal);
  const raftState = hasRaftState(absDataDir);
  const mode = raftStartMode({ ...opts, hasRaftState: raftState, bootstrapCluster, hasJoinAddresses: configuredJoinListed });
  let joinAddresses: string[] | null = null;
  if (mode === 'join-configured') {
    if (configuredTargets.length === 0) {
      throw new Error(noConfiguredJoinMessage('this core starts with an empty Raft data dir and storages.engines.rqlite.joinAddresses ' +
        'lists only its own Raft address'));
    }
    joinAddresses = configuredTargets;
    log(`rqlited: empty Raft data dir, joining the platform's cluster through ${joinAddresses.join(', ')} (storages.engines.rqlite.joinAddresses)`);
  } else if (mode === 'standalone' && opts.nonVoter === true && !raftState) {
    // rqlited would exit at once ("cannot create a new non-voting node
    // without joining it to an existing cluster"): said here, with the cause.
    if (bootstrapCluster === true && configuredJoinListed) {
      throw new Error('rqlite: this core is a non-voter (core.nonVoter) with storages.engines.rqlite.bootstrapCluster: true, ' +
        'which makes it skip storages.engines.rqlite.joinAddresses, and a non-voter cannot bootstrap a cluster: remove bootstrapCluster.');
    }
    throw new Error(noConfiguredJoinMessage('this core is a non-voter (core.nonVoter) starting with an empty Raft data dir'));
  } else if (mode === 'join') {
    const dnsDomain = opts.dnsDomain as string;
    let records: string[];
    try {
      records = await (opts.resolveLsc ?? resolveLsc)('lsc.' + dnsDomain);
    } catch (err: unknown) {
      throw new Error(noJoinTargetMessage(dnsDomain, `lsc.${dnsDomain} could not be resolved (${(err as Error)?.message ?? String(err)})`));
    }
    joinAddresses = joinAddressesFrom(records, opts.coreIp ?? null, raftPort);
    if (joinAddresses.length === 0) throw new Error(noJoinTargetMessage(dnsDomain, `lsc.${dnsDomain} lists no other core`));
    log(`rqlited: empty Raft data dir on a voting core, joining the platform's cluster through ${joinAddresses.join(', ')}`);
  }

  const args = buildArgs({ ...opts, joinAddresses, dataDir: absDataDir, authFile });

  for (const warning of bootWarnings(opts)) warn(warning);

  if (tls != null) {
    log(`rqlited TLS enabled: ca=${tls.caFile} cert=${tls.certFile} verifyClient=${tls.verifyClient !== false}`);
  }
  if (auth != null) {
    log(auth.enforce
      ? `rqlited HTTP API credentials: required (user ${auth.username})`
      : 'rqlited HTTP API credentials: sent, not required (auth.enforce: false)');
  }

  // Resolved before spawn so a bad config value never orphans a child process.
  const readyTimeoutMs = resolveReadyTimeoutMs(opts.readyTimeoutMs);

  // Whether this start joins a cluster (as opposed to bootstrapping one or
  // restarting from the Raft state it holds): only then can the join itself
  // be the cause of an exit. A voter with the discovery flags and an empty
  // data dir bootstraps (bootstrapCluster), it does not join.
  const joining = !raftState && (joinAddresses != null || (mode === 'discovery' && opts.nonVoter === true));
  if (joining) fs.writeFileSync(joinPendingFile, new Date().toISOString() + '\n', { mode: 0o600 });

  log(`Starting rqlited: ${absBinPath} ${args.join(' ')}`);

  // rqlited's output must not go through pipes read by this process. When the
  // reader is gone (the master exited, crashed, or stopped reading), the next
  // line rqlited logs kills it with SIGPIPE, and rqlited logs while it takes
  // its snapshot-on-close: dying there leaves the snapshot store missing data,
  // which a later restore copies into the live database. It therefore writes
  // straight to the master's own stdout / stderr (inherited file descriptors,
  // owned by whatever collects the master's output), or to `logFile`.
  const stdio = openOutput(opts.logFile, log);
  try {
    rqliteChild = spawn(absBinPath, args, { stdio });
  } finally {
    // The child holds its own copy of the descriptor.
    if (typeof stdio[1] === 'number') fs.closeSync(stdio[1]);
  }

  // The master can leave through `process.exit()` without running `stop()`: a
  // failed boot check after the spawn (hosted sites), the startup catch for
  // anything that throws later in the boot (migrations, DNS, ACME, fork), or an
  // uncaught exception. rqlited would then outlive the master, keep the data dir
  // open, and a restarted master would find a second rqlited on the same files
  // (rqlite is a single-writer store). Terminate it on any exit.
  const child = rqliteChild!;

  // If our own child dies before it is ready (typically: another rqlited already
  // holds the port or the data dir), fail instead of letting the readiness poll
  // report "ready" from whatever else answers on that port.
  let rejectEarlyExit: (err: Error) => void = () => {};
  const earlyExit = new Promise<never>((_resolve, reject) => { rejectEarlyExit = reject; });
  earlyExit.catch(() => {}); // settled by the race below; avoid an unhandled rejection
  const onEarlyExit = (code: number | null, signal: string | null) => {
    const output = opts.logFile != null && opts.logFile !== '' ? `rqlited's output (${opts.logFile})` : 'rqlited\'s output above';
    const causes: string[] = [];
    if (joining) {
      const target = joinAddresses != null ? `through ${joinAddresses.join(', ')}` : `through lsc.${opts.dnsDomain}`;
      causes.push(`its join to the platform's cluster ${target} failed (the cores unreachable on the Raft port, or refusing ` +
        'this node\'s certificate: this core never bootstraps a cluster of its own)');
      // A joining node without credentials is refused by a cluster that
      // requires them, and rqlited exits.
      if (auth == null) causes.push('the cluster requires credentials and this core has none (storages.engines.rqlite.auth)');
    }
    causes.push(`another process already holds port ${httpPort} or ${raftPort}, or the data dir ${absDataDir}`);
    rejectEarlyExit(new Error(`rqlited exited before becoming ready (code=${code} signal=${signal}); ${output} gives the cause. ` +
      `Likely: ${causes.join('; or ')}`));
  };
  child.on('error', (err: Error) => {
    log(`rqlited spawn error: ${err.message}`);
  });
  const onSpawnError = (err: Error) => {
    rejectEarlyExit(new Error(`rqlited could not be started: ${err.message}`));
  };
  child.once('exit', onEarlyExit);
  child.once('error', onSpawnError);
  const terminateOnExit = () => {
    if (child.exitCode == null && child.signalCode == null) {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
    }
  };
  process.once('exit', terminateOnExit);

  rqliteChild!.on('exit', (code: number | null, signal: string | null) => {
    process.removeListener('exit', terminateOnExit);
    log(`rqlited exited (code=${code} signal=${signal})`);
    rqliteChild = null;
  });

  // Wait for HTTP API to become ready. Without a leader only for a node that
  // was already part of the platform and does not join (`mayStartWithoutLeader`).
  let elapsedMs: number;
  let leader = true;
  try {
    const ready = await Promise.race([waitForStore(httpUrl, readyTimeoutMs, warn, authHeader,
      { mayStartWithoutLeader: opts.mayStartWithoutLeader === true && raftState && !joining }), earlyExit]);
    elapsedMs = ready.elapsedMs;
    leader = ready.leader;
  } finally {
    child.removeListener('exit', onEarlyExit);
    child.removeListener('error', onSpawnError);
  }
  // Readiness only proves that SOMETHING answers on the port: another rqlited
  // (an orphan of a previous master, or one started by hand) answers at once,
  // before our child has even failed to bind. Require the answering process to
  // be our own child. Our own child may answer `/readyz` before `/status`
  // (a node still applying its Raft log answers `/status` late): while the
  // pid cannot be read and our child is alive, ask again, for what is left of
  // the readiness budget (at least STATUS_PID_MIN_WAIT_MS). Refused when
  // another pid answers, when our child exits, or when no pid comes at all.
  const childAlive = () => child.exitCode == null && child.signalCode == null;
  const pidDeadline = Date.now() + Math.max(readyTimeoutMs - elapsedMs, STATUS_PID_MIN_WAIT_MS);
  let answeringPid = await fetchStatusPid(httpUrl, authHeader);
  while (answeringPid == null && childAlive() && Date.now() < pidDeadline) {
    await new Promise((resolve) => setTimeout(resolve, STATUS_PID_RETRY_MS));
    answeringPid = await fetchStatusPid(httpUrl, authHeader);
  }
  if (answeringPid !== child.pid) {
    const stillRunning = childAlive();
    if (stillRunning) {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
    }
    if (answeringPid == null && stillRunning) {
      throw new Error(`rqlited answered ${httpUrl}/readyz but its /status gave no pid within ` +
        `${formatSeconds(Math.max(readyTimeoutMs - elapsedMs, STATUS_PID_MIN_WAIT_MS))}: the rqlited answering on port ${httpPort} ` +
        `could not be confirmed as the one just started (pid ${child.pid}), which was stopped. If this node needs longer to ` +
        'start, raise storages.engines.rqlite.readyTimeoutMs; if another rqlited holds the port or the data dir ' +
        `${absDataDir}, stop it before starting the master.`);
    }
    throw new Error(`rqlited exited before becoming ready: the rqlited answering on port ${httpPort} ` +
      `(pid ${answeringPid ?? 'unknown'}) is not the one just started (pid ${child.pid}); another ` +
      `rqlited already holds the port or the data dir ${absDataDir}. Stop it before starting the master.`);
  }
  // Ready: the join (if any) is done, the data dir now holds this node's state.
  if (joining) fs.rmSync(joinPendingFile, { force: true });
  if (leader) {
    log(`rqlited HTTP API ready in ${formatSeconds(elapsedMs)}`);
  } else {
    warn(`rqlited is up without a leader after ${formatSeconds(elapsedMs)} (the other cores unreachable?): starting on the boot cache`);
  }
  return { leader };
}

/**
 * Stop the rqlited process gracefully. Resolves once rqlited has exited.
 * SIGKILL after `killTimeoutMs`, logged as an error: a kill during the
 * snapshot-on-close can leave the snapshot store incomplete.
 */
function stop (log: (msg: string) => void = console.log,
  error: (msg: string) => void = log,
  killTimeoutMs: number = STOP_KILL_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve) => {
    const child = rqliteChild;
    if (child == null) return resolve();
    if (child.pid == null) {
      // Never spawned (the binary not found): nothing to stop, and no exit to wait for.
      rqliteChild = null;
      return resolve();
    }
    log('Stopping rqlited...');
    const killTimer = setTimeout(() => {
      if (child.exitCode == null && child.signalCode == null) {
        error(`rqlited did not stop within ${formatSeconds(killTimeoutMs)}, killed: its snapshot may be incomplete`);
        child.kill('SIGKILL');
      }
    }, killTimeoutMs);
    killTimer.unref();
    child.once('exit', () => {
      clearTimeout(killTimer);
      if (rqliteChild === child) rqliteChild = null;
      resolve();
    });
    child.kill('SIGTERM');
  });
}

/**
 * Check if rqlited is running.
 */
function isRunning (): boolean {
  return rqliteChild != null && rqliteChild.exitCode == null;
}

/** How long `fetchStatusPid` waits for `/status`: a listener that accepts and never answers must not hold a start. */
const STATUS_PID_TIMEOUT_MS = 2000;
/** The least time `start` keeps asking `/status` for the pid of its own child, and the pause between two asks. */
const STATUS_PID_MIN_WAIT_MS = 5000;
const STATUS_PID_RETRY_MS = 500;

/**
 * The pid of the rqlited answering at `httpUrl` (`/status` -> `os.pid`), or
 * null when it cannot be read (also when no answer comes within `timeoutMs`).
 */
async function fetchStatusPid (httpUrl: string, authHeader: string | null = null, timeoutMs: number = STATUS_PID_TIMEOUT_MS): Promise<number | null> {
  try {
    const res = await fetch(httpUrl + '/status', { headers: authHeaders(authHeader), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const status = await res.json() as { os?: { pid?: unknown } };
    return typeof status?.os?.pid === 'number' ? status.os.pid : null;
  } catch {
    return null;
  }
}

/**
 * The stdio for rqlited: stdin ignored, stdout + stderr either inherited from
 * this process or appended to `logFile` (relative paths resolve against the
 * working directory, like `dataDir`).
 */
function openOutput (logFile: string | null | undefined, log: (msg: string) => void): ['ignore', 'inherit' | number, 'inherit' | number] {
  if (logFile == null || logFile === '') return ['ignore', 'inherit', 'inherit'];
  const absLogFile = path.isAbsolute(logFile) ? logFile : path.resolve(process.cwd(), logFile);
  // Same modes as the core's own log files (applied when created).
  fs.mkdirSync(path.dirname(absLogFile), { recursive: true, mode: 0o750 });
  const fd = fs.openSync(absLogFile, 'a', 0o640);
  log(`rqlited output: ${absLogFile}`);
  return ['ignore', fd, fd];
}

function formatSeconds (ms: number): string {
  return (ms / 1000).toFixed(1) + 's';
}

/** Request headers carrying `authHeader` when set. */
function authHeaders (authHeader: string | null | undefined): Record<string, string> {
  return authHeader != null ? { Authorization: authHeader } : {};
}

/**
 * Poll rqlite HTTP readyz endpoint until it responds OK.
 * Warns once at 50% and once at 80% of the budget so a slow start is
 * visible in the log before the boot fails. Resolves with the elapsed ms.
 * `/readyz` is open without credentials on the rqlited this module spawns;
 * `authHeader` is sent anyway (an external rqlited may require it). A 401
 * fails at once: waiting does not fix credentials.
 */
async function waitForReady (httpUrl: string, timeoutMs: number, warn: (msg: string) => void, pollIntervalMs: number = 500,
  authHeader: string | null = null): Promise<number> {
  const start = Date.now();
  const readyzUrl = httpUrl + '/readyz';
  const thresholds = [0.5, 0.8];
  let nextThreshold = 0;
  while (Date.now() - start < timeoutMs) {
    let status: number | null = null;
    try {
      const res = await fetch(readyzUrl, { headers: authHeaders(authHeader) });
      if (res.ok) return Date.now() - start;
      status = res.status;
    } catch {
      // not ready yet
    }
    if (status === 401) throw new Error(authRefusedMessage(authHeader != null) + ` (${readyzUrl})`);
    const elapsed = Date.now() - start;
    while (nextThreshold < thresholds.length && elapsed >= timeoutMs * thresholds[nextThreshold]) {
      const pct = Math.round(thresholds[nextThreshold] * 100);
      warn(`rqlited HTTP API still not ready after ${formatSeconds(elapsed)} (${pct}% of the ${timeoutMs}ms budget, storages.engines.rqlite.readyTimeoutMs)`);
      nextThreshold++;
    }
    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
  }
  throw new Error(`rqlited did not become ready within ${timeoutMs}ms (${readyzUrl}). If this node needs longer to start, raise storages.engines.rqlite.readyTimeoutMs.`);
}

/** How a readiness wait ended: `leader` false when the start may go on without one (`waitForStore`). */
type StoreReadiness = { leader: boolean; reachable: boolean; elapsedMs: number };

/** The probes of `/readyz?noleader` after the budget, and the pause between two. */
const NOLEADER_PROBES = 3;
const NOLEADER_PROBE_PAUSE_MS = 500;

/**
 * `waitForReady`, then, when the whole budget passed without a leader and
 * `mayStartWithoutLeader` is set (a core starting on its boot cache, see
 * `bin/master.js`): a node that answers `/readyz?noleader` (its store is
 * open, the other cores are out of reach) resolves `{ leader: false,
 * reachable: true }`; with `external`, an rqlited that does not answer at all
 * resolves `{ leader: false, reachable: false }` (this core does not own that
 * process, it may come back). Credentials refused (401) throw at once, as
 * any other case throws the readiness error. The whole budget is spent first:
 * a healthy cluster elects within seconds and must never be taken for a
 * store that does not answer.
 */
async function waitForStore (httpUrl: string, timeoutMs: number, warn: (msg: string) => void, authHeader: string | null,
  opts: { mayStartWithoutLeader?: boolean; external?: boolean; pollIntervalMs?: number; probePauseMs?: number } = {}): Promise<StoreReadiness> {
  const started = Date.now();
  try {
    const elapsedMs = await waitForReady(httpUrl, timeoutMs, warn, opts.pollIntervalMs, authHeader);
    return { leader: true, reachable: true, elapsedMs };
  } catch (err) {
    if (opts.mayStartWithoutLeader !== true || /\(HTTP 401\)/.test((err as Error).message)) throw err;
    let answered = false;
    for (let i = 0; i < NOLEADER_PROBES; i++) {
      let status: number | null = null;
      try {
        const res = await fetch(httpUrl + '/readyz?noleader', { headers: authHeaders(authHeader), signal: AbortSignal.timeout(2000) });
        await res.text();
        status = res.status;
      } catch { /* no answer */ }
      if (status === 401) throw new Error(authRefusedMessage(authHeader != null) + ` (${httpUrl}/readyz?noleader)`);
      if (status === 200) return { leader: false, reachable: true, elapsedMs: Date.now() - started };
      if (status != null) answered = true;
      await new Promise((resolve) => setTimeout(resolve, opts.probePauseMs ?? NOLEADER_PROBE_PAUSE_MS));
    }
    if (opts.external === true && !answered) return { leader: false, reachable: false, elapsedMs: Date.now() - started };
    throw err;
  }
}

/**
 * Wait for an external (not managed by us) rqlite instance to be ready.
 * `timeoutMs` may be undefined (config key absent) and is resolved the
 * same way as for the managed process. `opts.mayStartWithoutLeader`: see
 * `waitForStore`.
 */
async function waitForExternal (url: string, timeoutMs: number | undefined, log: (msg: string) => void, warn: (msg: string) => void = log,
  authHeader: string | null = null, opts: { mayStartWithoutLeader?: boolean } = {}): Promise<{ leader: boolean; reachable: boolean }> {
  const ready = await waitForStore(url, resolveReadyTimeoutMs(timeoutMs), warn, authHeader,
    { mayStartWithoutLeader: opts.mayStartWithoutLeader === true, external: true });
  if (ready.leader) {
    log(`External rqlited HTTP API ready in ${formatSeconds(ready.elapsedMs)}`);
  } else {
    warn(ready.reachable
      ? `the external rqlited at ${url} answers without a leader after ${formatSeconds(ready.elapsedMs)} (the other cores unreachable?): starting on the boot cache`
      : `the external rqlited at ${url} did not answer within ${formatSeconds(ready.elapsedMs)}: starting on the boot cache`);
  }
  return { leader: ready.leader, reachable: ready.reachable };
}

export {
  start, stop, isRunning, startOptionsFromConfig, answersAt, ownRqlitedFacts, ownRqlitedStartRefusal, waitForExternal,
  waitForReady, waitForStore, resolveReadyTimeoutMs, buildArgs, bootWarnings, raftTlsProblem, joinWithoutCoreIpProblem, raftStartMode,
  joinAddressesFrom, joinAddressesProblem, configuredJoinTargets, hasRaftState, clearIncompleteJoin, JOIN_PENDING_FILE,
  DEFAULT_READY_TIMEOUT_MS, STOP_KILL_TIMEOUT_MS
};
