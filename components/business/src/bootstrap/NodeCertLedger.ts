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
 *   again is signed again. A parent unknown to the ledger (issued before it
 *   existed) has no children yet: its first child is accepted and recorded.
 * - **Denied cores** get no certificate by `renewal`, `reissue` or
 *   `join-replay`. A `join` (the first use of a token the operator issued)
 *   is never refused here and lifts an earlier deny: the operator chose to
 *   add that core again with `new-core` after `remove-core` (the result
 *   carries `liftedDeny`, which the join route logs and records; `remove-core`
 *   closed every token of the removed core, so only a token issued after it
 *   can do this). A `join-replay` (the same join request answered
 *   again, a lost answer) never lifts one: a core removed after its join
 *   cannot get a certificate back by sending its old request again.
 *
 * File format:
 *   {
 *     "version": 1,
 *     "cores": {
 *       "<coreId>": {
 *         "certs": [{ "fingerprint", "serial", "notAfter", "parent", "parentNotAfter", "keyHash", "issuedAt" }],
 *         "denied": null | { "at": 1713090000000 }
 *       }
 *     }
 *   }
 * An entry is pruned (at each write) once both it and its parent have
 * expired: while the parent can still be presented, its child must stay
 * recorded or the fork rule would forget it.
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
}

export interface LedgerCore {
  certs: LedgerCert[];
  denied: { at: number } | null;
}

interface LedgerData {
  version: number;
  cores: Record<string, LedgerCore>;
}

export type IssueKind = 'join' | 'join-replay' | 'renewal' | 'reissue';

export type IssueResult =
  /** `liftedDeny`: a `join` for a core removed earlier (`remove-core`), with the date of that removal. */
  | { ok: true; cert: IssuedNodeCert; liftedDeny?: { at: number } }
  | { ok: false; reason: 'denied' | 'node-cert-fork' };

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
   * @param opts.kind - `join` or `join-replay` (parent null), `renewal` or `reissue`
   * @param opts.parent - fingerprint of the certificate presented (renewal), else null
   * @param [opts.parentNotAfter=null] - end of that certificate's validity (epoch ms), required with `parent`
   * @param opts.keyHash - SHA-256 (hex) of the requested public key (`checkRequest`)
   * @param [opts.now=Date.now()]
   * @param sign - signs the certificate (e.g. `ClusterCA.signCsr`)
   */
  issue ({ coreId, kind, parent, parentNotAfter = null, keyHash, now = Date.now() }: { coreId: string; kind: IssueKind; parent: string | null; parentNotAfter?: number | null; keyHash: string; now?: number }, sign: () => IssuedNodeCert): IssueResult {
    if (!coreId) throw new Error('NodeCertLedger.issue: coreId is required');
    if (!keyHash) throw new Error('NodeCertLedger.issue: keyHash is required');
    if (kind === 'renewal' && !parent) throw new Error('NodeCertLedger.issue: a renewal names its parent certificate');
    if (parent != null && !Number.isFinite(parentNotAfter)) throw new Error('NodeCertLedger.issue: parentNotAfter is required with a parent');
    return this._locked(() => {
      const data = this._load();
      prune(data, now);
      const core = data.cores[coreId] ?? { certs: [], denied: null };
      if (kind !== 'join' && core.denied != null) return { ok: false, reason: 'denied' } as const;
      if (parent != null && core.certs.some((c) => c.parent === parent && c.keyHash !== keyHash)) {
        return { ok: false, reason: 'node-cert-fork' } as const;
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
        issuedAt: now
      });
      const lifted = kind === 'join' && core.denied != null ? { at: core.denied.at } : null;
      if (kind === 'join') core.denied = null;
      data.cores[coreId] = core;
      this._save(data);
      return lifted != null ? { ok: true, cert, liftedDeny: lifted } as const : { ok: true, cert } as const;
    });
  }

  /**
   * Stop signing for `coreId` (renewals, reissues and join replays refused
   * until a join). Idempotent: a core denied already keeps the date of its
   * first deny (`already: true`). Returns that date.
   */
  deny (coreId: string, { now = Date.now() }: { now?: number } = {}): { at: number; already: boolean } {
    if (!coreId) throw new Error('NodeCertLedger.deny: coreId is required');
    return this._locked(() => {
      const data = this._load();
      prune(data, now);
      const core = data.cores[coreId] ?? { certs: [], denied: null };
      if (core.denied != null) {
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

/** Drop the entries expired with their parent, and cores left with none and no deny. */
function prune (data: LedgerData, now: number): void {
  for (const [coreId, core] of Object.entries(data.cores)) {
    core.certs = core.certs.filter((c) => Math.max(c.notAfter, c.parentNotAfter ?? 0) > now);
    if (core.certs.length === 0 && core.denied == null) delete data.cores[coreId];
  }
}

export default NodeCertLedger;
export { NodeCertLedger };
