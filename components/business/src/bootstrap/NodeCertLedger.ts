/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import fs from 'node:fs';
import path from 'node:path';
import { withFileLock, writeFileAtomic } from './fileLock.ts';
import type { IssuedNodeCert } from './ClusterCA.ts';
/**
 * The node certificates the CA holder signed, per core id, and the cores it
 * no longer signs for.
 *
 * Kept on the CA holder beside the join-token store
 * (`<directory of cluster.tokens.path>/node-certs.json`), with the same
 * cross-process lock (the CLI and the API workers both sign).
 *
 * Rules applied by `issue`:
 * - **One child key per parent certificate.** A certificate requested by the
 *   holder of a certificate (`parent`, its fingerprint) is refused when that
 *   parent already has a child issued for another key: two holders of one
 *   key, one of which is not the core (`node-cert-fork`). The same key asking
 *   again (a lost answer) gets the certificate already issued while it is
 *   fresh (no new signature, no new entry), else a new one.
 * - **One live line of certificates per core id.** Each certificate records
 *   the root it descends from, and each core its live root: the certificate
 *   of its last `join` or `reissue`. A renewal whose parent descends from
 *   another root is refused (`node-cert-superseded`): after a join or a
 *   reissue, the certificates issued before it are never renewed again.
 *   A parent unknown to the ledger (a certificate issued before it existed)
 *   is accepted as the root once per core id, only while the ledger holds
 *   nothing for that core; a second unknown certificate for the same core id
 *   is refused the same way. See `rootForRenewal`.
 * - **Denied cores** get no certificate by `renewal`, `reissue`, `holder`
 *   or a replay. A `join` (the first use of a token the operator issued)
 *   lifts an earlier deny only when its token was issued after the deny
 *   (`tokenIssuedAt`): the operator chose to add that core again with
 *   `new-core` after `remove-core` (the result carries `liftedDeny`, which
 *   the join route logs and records). A join with a token issued at or
 *   before the deny (one in flight while `remove-core` ran, before it closed
 *   the tokens) is refused `denied`, whatever the order of the two steps.
 *   A replay (`join-replay` or `reissue-replay`: the same request answered
 *   again, a lost answer) never lifts one: a core removed after its join
 *   cannot get a certificate back by sending its old request again. It is
 *   signed only while the certificate first answered to that key is the
 *   live root, and keeps that root: a replay never moves the live line.
 * - **The CA holder's own certificate** (`holder`, `init-ca-holder`) is a
 *   new live root, as a reissue: after a CA rotation or a lost TLS
 *   directory, its renewals descend from it.
 *
 * File format:
 *   {
 *     "version": 1,
 *     "cores": {
 *       "<coreId>": {
 *         "certs": [{ "fingerprint", "serial", "notAfter", "parent", "parentNotAfter", "keyHash", "issuedAt", "root", "certPem"? }],
 *         "denied": null | { "at": 1713090000000, "last"? },
 *         "removed"?: { "ips": ["203.0.113.7"] },
 *         "root": null | "<fingerprint of the live root>"
 *       }
 *     }
 *   }
 * An entry is pruned (at each write) once both it and its parent have
 * expired: while the parent can still be presented, its child must stay
 * recorded or the fork rule would forget it. A core is kept while it has a
 * root (or a deny), even with no entry left.
 */

const LEDGER_VERSION = 1;
const LEDGER_FILE = 'node-certs.json';

export interface LedgerCert {
  fingerprint: string;
  serial: string;
  notAfter: number;
  /** Fingerprint of the certificate whose holder requested this one; null for a join. */
  parent: string | null;
  /** End of the parent's validity (epoch ms), null without parent: the entry is kept until then too. */
  parentNotAfter: number | null;
  keyHash: string;
  issuedAt: number;
  /** Fingerprint of the root this certificate descends from (its own for a join or a reissue). */
  root?: string;
  /** The certificate itself (public), kept for a renewal: the same key asking again gets it back. */
  certPem?: string;
}

export interface LedgerCore {
  certs: LedgerCert[];
  /** `at`: the first deny (reported); `last`: the latest one (a join lifts the deny only with a token minted after it). */
  denied: { at: number; last?: number } | null;
  /**
   * Set by `remove-core` for a denied id it found to be a core of the
   * platform, with the IPs it had: a later run still removes its DNS record
   * and its IPs from `lsc` once its core-info row is gone. Cleared with the deny.
   */
  removed?: { ips: string[] };
  /** The live root: the certificate of the last join or reissue (or the first certificate renewed from outside the ledger). */
  root?: string | null;
}

interface LedgerData {
  version: number;
  cores: Record<string, LedgerCore>;
}

/**
 * `join` / `join-replay` and `reissue` / `reissue-replay`: a token's first
 * use and the same request answered again; `renewal`: the holder of a
 * certificate asking for the next; `holder`: the CA holder's own certificate
 * (`init-ca-holder`).
 */
export type IssueKind = 'join' | 'join-replay' | 'renewal' | 'reissue' | 'reissue-replay' | 'holder';

/** Kinds whose certificate becomes the core's live root. */
const ROOT_KINDS: ReadonlySet<IssueKind> = new Set(['join', 'reissue', 'holder']);
/** Kinds answering again a request already answered: they keep the live root. */
const REPLAY_KINDS: ReadonlySet<IssueKind> = new Set(['join-replay', 'reissue-replay']);

export type IssueResult =
  /**
   * `repeated`: the certificate already issued for that key and parent, answered again (nothing signed).
   * `liftedDeny`: a `join` for a core removed earlier (`remove-core`), with the date of that removal.
   */
  | { ok: true; cert: IssuedNodeCert; repeated?: boolean; liftedDeny?: { at: number } }
  | { ok: false; reason: 'denied' | 'node-cert-fork' | 'node-cert-superseded' };

/** A renewal is answered again with the recorded certificate while less than this share of its lifetime has passed. */
const REPEAT_WITHIN_ELAPSED = 1 / 3;

class NodeCertLedger {
  path: string;
  lockTimeoutMs: number;
  staleLockMs: number;

  /** The ledger's path for a join-token store at `tokensPath` (same directory). */
  static pathFor (tokensPath: string): string {
    return path.join(path.dirname(tokensPath), LEDGER_FILE);
  }

  /**
   * @param opts.path - the JSON file (see `pathFor`)
   * @param [opts.lockTimeoutMs=5000]
   * @param [opts.staleLockMs=30000]
   */
  constructor ({ path: filePath, lockTimeoutMs = 5000, staleLockMs = 30000 }: { path: string; lockTimeoutMs?: number; staleLockMs?: number }) {
    if (!filePath) throw new Error('NodeCertLedger: path is required');
    this.path = filePath;
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleLockMs = staleLockMs;
  }

  /**
   * Apply the ledger's rules to a certificate for `coreId` and, when they
   * allow it, call `sign` (synchronous) and record what it returns, all
   * under the lock: two requests on one parent cannot both pass.
   * A `sign` that throws records nothing.
   *
   * @param opts.coreId
   * @param opts.kind - see `IssueKind` (parent null for every kind but `renewal`)
   * @param opts.parent - fingerprint of the certificate presented (renewal), else null
   * @param [opts.parentNotAfter=null] - end of that certificate's validity (epoch ms), required with `parent`
   * @param opts.keyHash - SHA-256 (hex) of the requested public key (`checkRequest`)
   * @param [opts.tokenIssuedAt=null] - for a `join`: when its token was minted (epoch ms); a join of a
   *   denied core lifts the deny only with a token minted after it (without one: refused)
   * @param [opts.now=Date.now()]
   * @param sign - signs the certificate (e.g. `ClusterCA.signCsr`)
   */
  issue ({ coreId, kind, parent, parentNotAfter = null, keyHash, tokenIssuedAt = null, now = Date.now() }: { coreId: string; kind: IssueKind; parent: string | null; parentNotAfter?: number | null; keyHash: string; tokenIssuedAt?: number | null; now?: number }, sign: () => IssuedNodeCert): IssueResult {
    if (!coreId) throw new Error('NodeCertLedger.issue: coreId is required');
    if (!keyHash) throw new Error('NodeCertLedger.issue: keyHash is required');
    if (kind === 'renewal' && !parent) throw new Error('NodeCertLedger.issue: a renewal names its parent certificate');
    if (parent != null && !Number.isFinite(parentNotAfter)) throw new Error('NodeCertLedger.issue: parentNotAfter is required with a parent');
    return this._locked(() => {
      const data = this._load();
      prune(data, now);
      const core = data.cores[coreId] ?? { certs: [], denied: null, root: null };
      if (core.denied != null && !(kind === 'join' && tokenMintedAfter(tokenIssuedAt, core.denied.last ?? core.denied.at))) return { ok: false, reason: 'denied' } as const;
      // The root the new certificate descends from: null for a join or a reissue (its own).
      let root: string | null = null;
      if (parent != null) {
        const lineage = rootForRenewal(core, parent, keyHash);
        if ('refused' in lineage) return { ok: false, reason: lineage.refused } as const;
        const again = recordedAnswer(core, parent, keyHash, now);
        if (again != null) return { ok: true, cert: again, repeated: true } as const;
        root = lineage.root;
      } else if (REPLAY_KINDS.has(kind)) {
        const replayed = liveJoinOfKey(core, keyHash);
        if (replayed == null) return { ok: false, reason: 'node-cert-superseded' } as const;
        root = replayed;
      }
      const cert = sign();
      if (cert.keyHash !== keyHash) throw new Error('NodeCertLedger.issue: the signed certificate is not for the requested key');
      core.certs.push({
        fingerprint: cert.fingerprint,
        serial: cert.serial,
        notAfter: cert.notAfter,
        parent,
        parentNotAfter: parent == null ? null : parentNotAfter,
        keyHash,
        issuedAt: now,
        root: root ?? cert.fingerprint,
        ...(parent != null ? { certPem: cert.certPem } : {})
      });
      if (ROOT_KINDS.has(kind)) setLiveRoot(core, cert.fingerprint);
      else if (root != null && liveRootOf(core) == null) setLiveRoot(core, root);
      const lifted = kind === 'join' && core.denied != null ? { at: core.denied.at } : null;
      if (kind === 'join') {
        core.denied = null;
        delete core.removed;
      }
      data.cores[coreId] = core;
      this._save(data);
      return lifted != null ? { ok: true, cert, liftedDeny: lifted } as const : { ok: true, cert } as const;
    });
  }

  /**
   * Stop signing for `coreId` (renewals, reissues and join replays refused
   * until a join with a token minted after the latest deny). Idempotent: a
   * core denied already keeps the date of its first deny (`already: true`,
   * the date returned) and records this one as the latest.
   */
  deny (coreId: string, { now = Date.now() }: { now?: number } = {}): { at: number; already: boolean } {
    if (!coreId) throw new Error('NodeCertLedger.deny: coreId is required');
    return this._locked(() => {
      const data = this._load();
      prune(data, now);
      const core = data.cores[coreId] ?? { certs: [], denied: null };
      if (core.denied != null) {
        core.denied = { at: core.denied.at, last: Math.max(now, core.denied.last ?? core.denied.at) };
        data.cores[coreId] = core;
        this._save(data);
        return { at: core.denied.at, already: true };
      }
      core.denied = { at: now };
      data.cores[coreId] = core;
      this._save(data);
      return { at: now, already: false };
    });
  }

  /**
   * Record that the denied `coreId` is a core of this platform being removed,
   * with its IPs (merged with those recorded): see `LedgerCore.removed`.
   * Nothing for an id not denied.
   */
  noteRemoved (coreId: string, ips: readonly string[]): void {
    if (!coreId) throw new Error('NodeCertLedger.noteRemoved: coreId is required');
    this._locked(() => {
      const data = this._load();
      const core = data.cores[coreId];
      if (core?.denied == null) return;
      core.removed = { ips: [...new Set([...(core.removed?.ips ?? []), ...ips])] };
      this._save(data);
    });
  }

  /** What the ledger holds for `coreId` (expired certificates included until the next write), or null. */
  get (coreId: string): LedgerCore | null {
    return this._load().cores[coreId] ?? null;
  }

  // --- private helpers ---

  _locked<T> (work: () => T): T {
    return withFileLock(this.path, { lockTimeoutMs: this.lockTimeoutMs, staleLockMs: this.staleLockMs, label: 'NodeCertLedger' }, work);
  }

  _load (): LedgerData {
    if (!fs.existsSync(this.path)) return { version: LEDGER_VERSION, cores: {} };
    let parsed: LedgerData;
    try {
      parsed = JSON.parse(fs.readFileSync(this.path, 'utf8'));
    } catch (err) {
      throw new Error(`NodeCertLedger: cannot parse ${this.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (parsed == null || parsed.version !== LEDGER_VERSION) {
      throw new Error(`NodeCertLedger: unsupported version ${parsed?.version} (expected ${LEDGER_VERSION})`);
    }
    if (parsed.cores == null || typeof parsed.cores !== 'object') {
      throw new Error(`NodeCertLedger: malformed cores field in ${this.path}`);
    }
    return parsed;
  }

  _save (data: LedgerData): void {
    writeFileAtomic(this.path, JSON.stringify(data, null, 2));
  }
}

// --- one live line of certificates per core id ---

/** The live root of `core`: the certificate of its last join or reissue, or null when none is recorded. */
function liveRootOf (core: LedgerCore): string | null {
  return core.root ?? null;
}

/** A join or a reissue (or the first renewal of a certificate the ledger never issued): from now on only its descendants renew. */
function setLiveRoot (core: LedgerCore, fingerprint: string): void {
  core.root = fingerprint;
}

/** The root `entry` descends from. */
function rootOf (entry: LedgerCert): string | null {
  return entry.root ?? (entry.parent == null ? entry.fingerprint : null);
}

/**
 * A certificate the ledger never issued (one from before it) may become the
 * root of `core` only while the ledger holds nothing for it: once per core
 * id, never after a join or a reissue.
 */
function acceptsUnknownRoot (core: LedgerCore): boolean {
  return core.certs.length === 0 && liveRootOf(core) == null;
}

/**
 * The root a renewal of `parent` for `keyHash` descends from, or why it is
 * refused: another key already renewed `parent` (`node-cert-fork`), or
 * `parent` is not of the live line (`node-cert-superseded`).
 */
function rootForRenewal (core: LedgerCore, parent: string, keyHash: string): { root: string } | { refused: 'node-cert-fork' | 'node-cert-superseded' } {
  const children = core.certs.filter((c) => c.parent === parent);
  if (children.some((c) => c.keyHash !== keyHash)) return { refused: 'node-cert-fork' };
  const known = core.certs.find((c) => c.fingerprint === parent);
  // A certificate from outside the ledger already accepted as the root has children, and is the root itself.
  const root = known != null ? rootOf(known) : children.length > 0 ? parent : null;
  if (root == null) return acceptsUnknownRoot(core) ? { root: parent } : { refused: 'node-cert-superseded' };
  return root === liveRootOf(core) ? { root } : { refused: 'node-cert-superseded' };
}

/**
 * Whether a token minted at `tokenIssuedAt` was minted after a deny of
 * `deniedAt`: only such a token (from a `new-core` run after `remove-core`)
 * may add the core again. Unknown: no.
 */
function tokenMintedAfter (tokenIssuedAt: number | null, deniedAt: number): boolean {
  return typeof tokenIssuedAt === 'number' && Number.isFinite(tokenIssuedAt) && tokenIssuedAt > deniedAt;
}

/** A join or a reissue replayed: the live root, while the entry first answered to `keyHash` (no parent) is of it; else null. */
function liveJoinOfKey (core: LedgerCore, keyHash: string): string | null {
  const live = liveRootOf(core);
  const joined = core.certs.find((c) => c.parent == null && c.keyHash === keyHash && rootOf(c) === live);
  return joined != null ? live : null;
}

/** The certificate already issued for `keyHash` as a child of `parent`, while fresh; else null. */
function recordedAnswer (core: LedgerCore, parent: string, keyHash: string, now: number): IssuedNodeCert | null {
  const child = core.certs.find((c) => c.parent === parent && c.keyHash === keyHash && typeof c.certPem === 'string' &&
    now < c.issuedAt + (c.notAfter - c.issuedAt) * REPEAT_WITHIN_ELAPSED);
  if (child == null) return null;
  return { certPem: child.certPem as string, serial: child.serial, fingerprint: child.fingerprint, notAfter: child.notAfter, keyHash: child.keyHash };
}

/** Drop the entries expired with their parent, and cores left with none, no root and no deny. */
function prune (data: LedgerData, now: number): void {
  for (const [coreId, core] of Object.entries(data.cores)) {
    core.certs = core.certs.filter((c) => Math.max(c.notAfter, c.parentNotAfter ?? 0) > now);
    if (core.certs.length === 0 && core.denied == null && liveRootOf(core) == null) delete data.cores[coreId];
  }
}

export default NodeCertLedger;
export { NodeCertLedger };
