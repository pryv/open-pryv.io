/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { Logger } from '@pryv/boiler';
const require = createRequire(import.meta.url);

// In-process metadata updater (replaces the former TChannel RPC service).
// Batches series metadata updates and flushes them to the database periodically.

const { getLogger } = require('@pryv/boiler');
const { getUsersRepository } = require('business/src/users/index.ts');
const { getMall } = require('mall');
const Heap = require('heap');
const { createMallEventChangeNotifier, notifierByUserId } = require('api-server/src/methods/helpers/eventChangeNotifications.ts') as typeof import('../../api-server/src/methods/helpers/eventChangeNotifications.ts');

const STALE_LIMIT = 5 * 60; // max staleness (seconds)
const COOLDOWN_TIME = 10; // wait before flushing (seconds)
const FLUSH_INTERVAL_MS = 500; // flush check frequency

const logger = getLogger('metadata-updater');

// A flush that wrote tells the account's listeners as `events.update` would:
// the coarse signal, and the scoped one from the row as stored. Both go on the
// keyed pub/sub channels, through the broker to the API processes holding the
// socket.io connections and webhooks. Never throws.
const notifyEventChanged = notifierByUserId(createMallEventChangeNotifier(logger),
  async (userId: string) => (await getUsersRepository()).getUsernameForUserId(userId));

// `authorId`: the writing access id (plus caller id), never a token
export type UpdateRequest = {
  // The username (or an alias of it), resolved to the account id at flush.
  userId: string;
  eventId: string;
  authorId: string;
  timestamp: number;
  // deltaTimes as the series store holds them: nanoseconds after the event's time
  dataExtent: { from: number; to: number };
};

const NANOS_PER_SECOND = 1e9;

// --- PendingUpdate ---

class PendingUpdate {
  request: UpdateRequest;
  deadline: number;
  cooldown: number;

  static fromUpdateRequest (now: number, req: UpdateRequest) {
    return new PendingUpdate(now, req);
  }

  static key (id: { userId: string; eventId: string }) {
    return `${id.userId}/${id.eventId}`;
  }

  constructor (now: number, req: UpdateRequest) {
    this.request = req;
    this.deadline = now + STALE_LIMIT;
    this.cooldown = now + COOLDOWN_TIME;
    const { from, to } = req.dataExtent;
    if (from > to) throw new Error('Invalid update, from > to.');
  }

  key () {
    const r = this.request;
    return `${r.userId}/${r.eventId}`;
  }

  merge (other: PendingUpdate) {
    if (this.key() !== other.key()) throw new Error('Key mismatch in merge.');
    const ts = (e: PendingUpdate) => e.request.timestamp;
    const later = ts(other) > ts(this) ? other : this;
    this.request.authorId = later.request.authorId;
    this.request.timestamp = ts(later);
    const ext = this.request.dataExtent;
    const oExt = other.request.dataExtent;
    ext.from = Math.min(ext.from, oExt.from);
    ext.to = Math.max(ext.to, oExt.to);
    this.deadline = Math.min(this.deadline, other.deadline);
    this.cooldown = this.request.timestamp + COOLDOWN_TIME;
  }

  flushAt () {
    return Math.min(this.deadline, this.cooldown);
  }
}

// --- PendingUpdatesMap ---

class PendingUpdatesMap {
  map: Map<string, PendingUpdate>;
  heap: InstanceType<typeof Heap>;

  constructor () {
    this.map = new Map();
    this.heap = new Heap((a: PendingUpdate, b: PendingUpdate) => a.flushAt() - b.flushAt());
  }

  merge (update: PendingUpdate) {
    const key = update.key();
    if (this.map.has(key)) {
      this.map.get(key)!.merge(update);
      this.heap.updateItem(this.map.get(key));
    } else {
      this.map.set(key, update);
      this.heap.push(update);
    }
  }

  getElapsed (now: number): PendingUpdate[] {
    const elapsed: PendingUpdate[] = [];
    while (this.heap.size() > 0) {
      const head = this.heap.peek();
      if (head.flushAt() > now) break;
      const item = this.heap.pop();
      this.map.delete(item.key());
      elapsed.push(item);
    }
    return elapsed;
  }
}

// --- Flush: writes a pending update to the database ---

async function flush (update: PendingUpdate) {
  const req = update.request;
  const usersRepository = await getUsersRepository();
  const userId = await usersRepository.getUserIdForUsername(req.userId);
  const mall = await getMall();
  // The event's duration is in seconds, like every event's.
  const duration = req.dataExtent.to / NANOS_PER_SECOND;
  // Checked and written on the event as stored at write time: an update
  // landed since (a client edit, a longer duration) is kept.
  const written = await mall.events.updateWithMerge(userId, req.eventId, (stored: { duration?: number | null }) => {
    if (stored.duration != null && duration <= stored.duration) return null;
    return {
      ...stored,
      duration,
      modifiedBy: req.authorId,
      modified: req.timestamp
    };
  });
  // Once per flush that wrote (a declined merge wrote nothing).
  if (written != null) notifyEventChanged(userId, { id: req.eventId });
}

// --- MetadataUpdater: the in-process service ---

class MetadataUpdater {
  pending: PendingUpdatesMap;
  timer: NodeJS.Timeout | null;

  constructor () {
    this.pending = new PendingUpdatesMap();
    this.timer = null;
  }

  start () {
    logger.info(`Starting in-process metadata updater (flush every ${FLUSH_INTERVAL_MS}ms)`);
    this.timer = setInterval(() => this._flush(), FLUSH_INTERVAL_MS);
  }

  stop () {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async scheduleUpdate (req: { entries: UpdateRequest[] }) {
    const now = Date.now() / 1e3;
    for (const entry of req.entries) {
      const update = PendingUpdate.fromUpdateRequest(now, entry);
      this.pending.merge(update);
    }
    return {};
  }

  async _flush () {
    const now = Date.now() / 1e3;
    const updates = this.pending.getElapsed(now);
    if (updates.length === 0) return;
    logger.info(`Flushing ${updates.length} metadata updates...`);
    for (const update of updates) {
      try {
        await flush(update);
      } catch (err: unknown) {
        logger.error(`Flush error for ${update.key()}: ${(err as Error).message}`);
      }
    }
  }
}

// --- MetadataForgetter: noop when metadata updater is not configured ---

class MetadataForgetter {
  logger: Logger;

  constructor (log: Logger) {
    this.logger = log;
  }

  async scheduleUpdate () {
    this.logger.info('Metadata of events will NOT be updated; please configure the metadata update service.');
    return { deadline: Date.now() / 1e3 };
  }
}

export { MetadataUpdater, MetadataForgetter, flush };
