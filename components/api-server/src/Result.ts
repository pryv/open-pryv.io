/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */
import { createRequire } from 'node:module';
import type { Readable } from 'node:stream';
import type { Response } from 'express';
const require = createRequire(import.meta.url);
const commonMeta = require('./methods/helpers/setCommonMeta.ts');
const MultiStream = require('multistream');
const DrainStream = require('./methods/streams/DrainStream.ts').default;
const ArraySerializationStream = require('./methods/streams/ArraySerializationStream.ts').default;
const SingleObjectSerializationStream = require('./methods/streams/SingleObjectSerializationStream.ts').default;

const { Transform, pipeline } = require('stream');
const { pipeThrough } = require('utils');
const { getLogger } = require('@pryv/boiler');
const { APIError, factory: errorsFactory } = require('errors');

const logger = getLogger('result');

const { DummyTracing } = require('tracing');

(async () => {
  await commonMeta.loadSettings();
})();
// Result object used to store API call response body while it is processed.
// In case of events.get call, it stores multiple streams in _private.streamsArray.
// ie.: each Stream of data will be sent one after the other
// Otherwise, it works as a simple JS object.
//
// The result can be sent back to the caller using writeToHttpResponse or
// recovered as a JS object through the toObject() function.
//

/**
 * Release every source the Result was handed, for the case where there is no
 * response left to pipe them into. Destroying a registered source reaches the
 * resource holder because every wrap on the way down now forwards destroy; for
 * a concat stream it also reaches the sources still queued behind the current
 * one (see ConcatMultiStream).
 */
function destroyRegisteredSources (streamsArray: StreamDescriptor[], extra: Readable[] = []): void {
  for (const s of streamsArray) {
    try { s.stream.destroy(); } catch (err) { logger.debug('failed to destroy a registered source', err); }
  }
  for (const s of extra) {
    try { s.destroy(); } catch (err) { logger.debug('failed to destroy a serialized stream', err); }
  }
}

class Result {
  _private!: ResultPrivate;

  meta?: unknown;
  // These are used by the various methods to store the result objects.
  // Never assume these are filled in...
  // Exercise to the reader: How can we get rid of this mixed bag of things?

  accesses?: unknown;

  access?: unknown;

  accessDeletion?: unknown;

  accessDeletions?: unknown;

  relatedDeletions?: unknown;

  matchingAccess?: unknown;

  mismatchingAccess?: unknown;

  checkedPermissions?: unknown;

  error?: unknown;

  event?: unknown;

  events?: unknown;

  type?: unknown;

  name?: unknown;

  permissions?: unknown;

  results?: unknown;

  webhook?: unknown;

  webhooks?: unknown;

  webhookDeletion?: unknown;

  [key: string]: unknown;
  constructor (params: ResultOptions | undefined) {
    this._private = {
      init: false,
      first: true,
      arrayLimit: 10000,
      isStreamResult: false,
      streamsArray: [],
      onEndCallback: null,
      onSettledCallback: null,
      streamError: null,
      streamsConcatArrays: {},
      tracing: params?.tracing || new DummyTracing(),
      tracingId: null
    };
    this._private.tracingId = this._private.tracing.startSpan('apiResult');
    if (params && params.arrayLimit != null && params.arrayLimit > 0) {
      this._private.arrayLimit = params.arrayLimit;
    }
  }

  closeTracing () {
    this._private.tracing.finishSpan(this._private.tracingId!);
  }

  // Array concat stream
  addToConcatArrayStream (arrayName: string, stream: Readable) {
    if (!this._private.streamsConcatArrays[arrayName]) {
      this._private.streamsConcatArrays[arrayName] = new StreamConcatArray(this._private.tracing, this._private.tracingId!);
    }
    this._private.streamsConcatArrays[arrayName].add(stream);
    this._private.tracing.startSpan('addToConcatArrayStream:' + arrayName);
  }

  // Close
  closeConcatArrayStream (arrayName: string) {
    if (!this._private.streamsConcatArrays[arrayName]) {
      return;
    }
    this._private.tracing.finishSpan('addToConcatArrayStream:' + arrayName);
    this.addStream(arrayName, this._private.streamsConcatArrays[arrayName].getStream());
    this._private.streamsConcatArrays[arrayName].close();
  }

  // Pushes stream on the streamsArray stack, FIFO.
  //
  addStream (arrayName: string, stream: Readable, isArray = true) {
    this._private.isStreamResult = true;
    this._private.streamsArray.push({ name: arrayName, stream, isArray });
  }

  // Returns true if the Result holds any streams, false otherwise.
  //
  isStreamResult () {
    return this._private.isStreamResult;
  }

  /**
   * Release every source registered on this Result, for a caller that is
   * abandoning it without writing a response.
   *
   * ⚑ A registered source is ALREADY FLOWING and already holds its resource (a
   * pooled database client, a file descriptor) from the moment the method
   * wrapped it, not from the moment the response starts. So a method that fails
   * after registering one and before the response is written leaks it unless
   * somebody destroys it. Idempotent: destroying an already-destroyed stream is
   * a no-op.
   */
  release () {
    destroyRegisteredSources(this._private.streamsArray);
    this._private.streamsArray = [];
    // ⚑ Concat streams that were ADDED but not yet closed are not in
    // `streamsArray` at all: a concat group only reaches it in
    // `closeConcatArrayStream`. `events.get` adds one stream per store and
    // closes the group after the LAST one, so a store failing part-way through
    // leaves the earlier stores' streams flowing and holding their clients with
    // nothing registered to release. Destroying the multistream reaches both
    // the current source and the ones still queued behind it.
    for (const concat of Object.values(this._private.streamsConcatArrays)) {
      try { concat.getStream().destroy(); } catch (err) { logger.debug('failed to destroy a concat stream', err); }
    }
    this._private.streamsConcatArrays = {};
  }

  // Execute the following when the result has been written to an HTTP
  // response, with how it ended: 'success', or 'aborted' when the client left
  // before a streamed response was complete. A stream that fails while read is
  // not reported here: the error handler it is handed to takes it over.
  onEnd (callback: (outcome: ResultOutcome) => void) {
    this._private.onEndCallback = callback;
  }

  /**
   * Execute the following once the result is consumed, however it is (an HTTP
   * response or `toObject`), with how it really ended. For a streamed result
   * that is only known at the end: storage can fail on the first row read, and
   * the client can leave half-way.
   */
  onSettled (callback: (outcome: ResultOutcome) => void) {
    this._private.onSettledCallback = callback;
  }

  // Hands the settled callback over once: every later consumer gets a no-op, so
  // one result reports one outcome. Captured up front because `writeSingle` and
  // `toObjectSingle` delete `_private`.
  takeSettle (): (outcome: ResultOutcome) => void {
    const callback = this._private.onSettledCallback;
    this._private.onSettledCallback = null;
    return (outcome: ResultOutcome) => {
      if (callback == null) return;
      try { callback(outcome); } catch (err) { logger.error('result onSettled callback threw', err); }
    };
  }

  // Sends the content of Result to the HttpResponse stream passed in parameters.
  //
  /**
   * @param onStreamError for a streamed result, receives an error raised while
   *   the streams are read (a store query fails on its first row, not when it
   *   is prepared). Meant to be the request's error handler: before the first
   *   byte it answers a normal JSON error; after, it can only cut the
   *   connection. Without it such an error only cuts the connection.
   */
  writeToHttpResponse (res: Response, successCode: number, onStreamError?: (err: Error) => void) {
    const rawOnEnd = this._private.onEndCallback;
    const settle = this.takeSettle();
    // The end-callback is async (it writes the audit record) and its result was
    // dropped on the floor, so a rejection inside it became an unhandled
    // rejection, which on current Node defaults takes the process down, after
    // the response has already been sent. Failures here must be logged, never
    // fatal: this runs on the success path of every audited request.
    const onEndCallBack = rawOnEnd == null
      ? null
      : (outcome: ResultOutcome) => {
          try {
            const returned = rawOnEnd(outcome) as unknown;
            if (returned != null && typeof (returned as PromiseLike<unknown>).then === 'function') {
              Promise.resolve(returned).then(null, (err: unknown) => {
                logger.error('result onEnd callback failed', err);
              });
            }
          } catch (err) {
            logger.error('result onEnd callback threw', err);
          }
        };
    if (this.isStreamResult()) {
      // The client may already be gone before we get here. Attaching 'close' to
      // a destroyed response never fires, so the callback that AUDITS the call
      // would be lost, and building the chain would throw. Release the sources
      // and run the callback by hand instead.
      if (res.destroyed) {
        destroyRegisteredSources(this._private.streamsArray);
        settle({ status: 'aborted' });
        if (onEndCallBack) { onEndCallBack({ status: 'aborted' }); }
        this.closeTracing();
        return;
      }
      const writeTracingId = this._private.tracing.startSpan('writeToHttpResponse', {}, this._private.tracingId!);
      let failure: Error | null = null;
      const onError = onStreamError == null
        ? undefined
        : (err: Error) => { failure = err; onStreamError(err); };
      const stream = this.writeStreams(res, successCode, onError);
      stream.on('close', () => {
        // Checked first: the error handler cuts a response it can no longer
        // answer, which would otherwise read as the client leaving.
        const error = failure ?? this._private.streamError;
        const outcome: ResultOutcome = error != null
          ? { status: 'failed', error }
          : res.writableFinished ? { status: 'success' } : { status: 'aborted' };
        settle(outcome);
        // A failed call is audited by the error handler it was handed to.
        if (onEndCallBack && outcome.status !== 'failed') { onEndCallBack(outcome); }
        this._private.tracing.finishSpan(writeTracingId);
        this.closeTracing();
      });
    } else {
      this.closeTracing();
      this.writeSingle(res, successCode);
      settle({ status: 'success' });
      if (onEndCallBack) { onEndCallBack({ status: 'success' }); }
    }
  }

  writeStreams (res: Response, successCode: number, onError?: (err: Error) => void) {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.statusCode = successCode;
    const streamsArray = this._private.streamsArray;
    if (!this._private.isStreamResult) { throw new Error('AF: not a stream result.'); }
    if (streamsArray.length < 1) { throw new Error('streams array empty'); }

    const streams: Readable[] = [];
    for (let i = 0; i < streamsArray.length; i++) {
      const s = streamsArray[i];
      const serializedStream = pipeThrough(s.stream, s.isArray ? new ArraySerializationStream(s.name) : new SingleObjectSerializationStream(s.name));
      streams.push(serializedStream);
    }

    // pipeline() onto an already-destroyed response throws
    // ERR_STREAM_UNABLE_TO_PIPE synchronously. writeToHttpResponse guards the
    // normal path; this keeps a direct caller from hitting it.
    if (res.destroyed) {
      destroyRegisteredSources(streamsArray, streams);
      return res;
    }

    const resultStream = new ResultStream(this._private.tracing, this._private.tracingId!);
    if (onError != null) {
      // The response is kept out of the pipeline, which would destroy it on
      // the first error: the error goes to `onError` instead, so one raised
      // before any byte was written (the head is still unsent) is answered as
      // a JSON error rather than a cut connection. Still the ONE place errors
      // on this chain are reported.
      pipeline(new MultiStream(streams), resultStream, (err: NodeJS.ErrnoException | null) => {
        if (err == null) return;
        if (res.destroyed) { // the client went away (or the error is already answered)
          logger.debug('streamed response ended early (client went away)', err.code);
          return;
        }
        resultStream.unpipe(res);
        if (!res.headersSent) res.removeHeader('Transfer-Encoding');
        onError(err instanceof APIError ? err : errorsFactory.unexpectedError(err));
      });
      resultStream.pipe(res);
      // pipe() does not stop the sources when the client goes away; this does
      // (the pipeline above then destroys every stream on the way down).
      res.on('close', () => { if (!res.writableFinished) resultStream.destroy(); });
      return res;
    }
    // The ONE place errors on this chain are reported. Inner wraps use a no-op
    // callback precisely because the same error arrives here.
    pipeline(new MultiStream(streams), resultStream, res, (err: NodeJS.ErrnoException | null) => {
      if (err == null) return;
      // A client that hangs up mid-response is ordinary traffic, not a fault.
      if (err.code === 'ERR_STREAM_PREMATURE_CLOSE') {
        logger.debug('streamed response ended early (client went away)', err.code);
        return;
      }
      this._private.streamError = err;
      logger.warn('streamed response failed', err);
    });
    return res;
  }

  writeSingle (res: Response, successCode: number) {
    delete (this as Record<string, unknown>)._private;
    res.status(successCode).json(commonMeta.setCommonMeta(this));
  }

  // Returns the content of the Result object in a JS object.
  // In case the Result contains a streamsArray, it will drain them in arrays.
  //
  toObject (callback: ToObjectCallback) {
    this.closeTracing();
    const settle = this.takeSettle();
    const settledCallback: ToObjectCallback = (err, res) => {
      settle(err != null ? { status: 'failed', error: err } : { status: 'success' });
      return callback(err, res);
    };
    if (this.isStreamResult()) {
      this.toObjectStream(settledCallback);
    } else {
      this.toObjectSingle(settledCallback);
    }
  }

  toObjectStream (callback: ToObjectCallback) {
    const _private = this._private;
    const streamsArray = _private.streamsArray;
    const resultObj: Record<string, unknown> = {};
    let i = 0;
    function nextElement (err?: unknown) {
      if (err) {
        // The elements after this one were registered and are flowing, so they
        // hold their resources; nothing will ever drain them now. Release them
        // before handing the error up, or the failure of element one leaks
        // element two's client.
        destroyRegisteredSources(streamsArray.slice(i));
        // Mapped as on the response path (`writeStreams`): a source failing
        // while read hands up the storage's own error, and a caller that
        // drains the result (a batch, socket.io, an in-process call) answers
        // what it gets. A statement stopped by the database time limit must
        // answer 503 there too, not `unexpected-error`.
        return callback(err instanceof APIError ? err : errorsFactory.unexpectedError(err));
      }
      if (i >= streamsArray.length) return callback(null, resultObj);
      const elementDef = streamsArray[i++];
      const drain = new DrainStream({ limit: _private.arrayLimit, isArray: elementDef.isArray }, (err: unknown, list: unknown) => {
        if (err) return nextElement(err);
        resultObj[elementDef.name] = list;
        nextElement();
      });
      // DrainStream reports through the callback it was given (including the
      // arrayLimit overflow), so the pipeline callback is a no-op here; what
      // matters is that hitting the limit destroys the chain and releases the
      // source instead of leaving it suspended.
      // eslint-disable-next-line @typescript-eslint/no-empty-function
      pipeline(elementDef.stream, drain, () => {});
    }
    nextElement();
  }

  toObjectSingle (callback: ToObjectCallback) {
    delete (this as Record<string, unknown>)._private;
    callback(null, this);
  }
}
// Stream that wraps the whole result in JSON curly braces before being sent to
// Http.response
/** @extends Transform */
class ResultStream extends Transform {
  isStart: boolean;
  tracing: Tracing;
  tracingId: string;
  debugString: string;
  constructor (tracing: Tracing, parentTracingId: string) {
    super({ writableObjectMode: true });
    this.isStart = true;
    this.tracing = tracing;
    this.tracingId = this.tracing.startSpan('resultStream', {}, parentTracingId);
    this.debugString = '';
  }

  _transform (data: unknown, encoding: BufferEncoding, callback: (err?: Error | null) => void) {
    if (this.isStart) {
      this.push('{');
      this.isStart = false;
      this.tracing.logForSpan(this.tracingId, { event: 'start' });
    }
    this.push(data);
    this.tracing.logForSpan(this.tracingId, { event: 'push' });
    callback();
  }

  // uncomment to debug
  // push (data) { this.debugString += data; super.push(data); }

  _flush (callback: (err?: Error | null) => void) {
    const thing = ' "meta": ' + JSON.stringify(commonMeta.setCommonMeta({}).meta);
    this.push(thing + '}');
    this.tracing.finishSpan('resultStream');

    if (this.debugString !== '') { console.log('***** RESULT DATA **********\n' + this.debugString + '\n*********************'); }
    callback();
  }
}
export default Result;
export { Result };
export type { ResultOutcome };
/**
 * A factory-mode MultiStream that also tears down the streams still WAITING to
 * become current.
 *
 * multistream's own `_destroy` reaches `_current`, and the queue only when the
 * queue is an array; driven by a factory, the streams not handed over yet are
 * out of its reach. `events.get` across several stores queues the other
 * stores' streams behind the current one and they are already flowing: each
 * can already hold its own pooled client. Without this they would be
 * abandoned on an aborted response.
 */
class ConcatMultiStream extends MultiStream {
  owner: StreamConcatArray;

  constructor (factory: unknown, options: unknown, owner: StreamConcatArray) {
    super(factory, options);
    this.owner = owner;
  }

  _destroy (err: Error | null, callback: (err?: Error | null) => void) {
    const pending = this.owner.streamsToAdd.splice(0);
    for (const stream of pending) {
      try { stream.destroy(); } catch (e) { logger.debug('failed to destroy a pending concat source', e); }
    }
    super._destroy(err, callback);
  }
}

class StreamConcatArray {
  streamsToAdd: Readable[];

  nextFactoryCallBack: ((err: unknown, stream: Readable | null) => void) | null;

  multistream: Readable;

  isClosed: boolean;

  tracing: Tracing;

  tracingName: string;
  constructor (tracing: Tracing, parentTracingId: string) {
    // streams added but not yet handed to the multistream
    this.streamsToAdd = [];
    this.nextFactoryCallBack = null;
    this.isClosed = false;
    this.tracing = tracing;
    this.tracingName = this.tracing.startSpan('streamConcat', {}, parentTracingId);
    const streamConcact = this;
    function factory (callback: (err: unknown, stream: Readable | null) => void) {
      streamConcact.nextFactoryCallBack = callback;
      streamConcact._next();
    }
    // `multistream` is untyped CJS, so extending it gives TypeScript a base of
    // `any` and the subclass does not structurally satisfy Readable. It is one
    // at runtime; the cast says so once, here.
    this.multistream = new ConcatMultiStream(factory, { objectMode: true }, this) as unknown as Readable;
  }

  /**
   * @private
   */
  _next () {
    if (!this.nextFactoryCallBack) { return; }
    if (this.streamsToAdd.length > 0) {
      const nextStream = this.streamsToAdd.shift()!;
      this.tracing.logForSpan(this.tracingName, { event: 'shiftStream' });
      this.nextFactoryCallBack(null, nextStream);
      this.nextFactoryCallBack = null;
      return;
    }
    if (this.isClosed) {
      this.tracing.finishSpan(this.tracingName);
      this.nextFactoryCallBack(null, null);
      this.nextFactoryCallBack = null;
    }
  }

  getStream () {
    return this.multistream;
  }

  add (readableStream: Readable) {
    this.tracing.logForSpan(this.tracingName, { event: 'addStream' });
    this.streamsToAdd.push(readableStream);
  }

  close () {
    this.isClosed = true;
    this._next();
  }
}

type ResultOptions = {
  arrayLimit?: number;
  tracing?: Tracing;
};
type StreamDescriptor = {
  name: string;
  stream: Readable;
  isArray: boolean;
};
type APIResult = Record<string, unknown>;

interface Tracing {
  startSpan: (name: string, opts?: Record<string, unknown>, parentId?: string) => string;
  finishSpan: (id: string) => void;
  logForSpan: (id: string, info: Record<string, unknown>) => void;
}

interface ResultPrivate {
  init: boolean;
  first: boolean;
  arrayLimit: number;
  isStreamResult: boolean;
  streamsArray: StreamDescriptor[];
  onEndCallback: ((outcome: ResultOutcome) => void) | null;
  onSettledCallback: ((outcome: ResultOutcome) => void) | null;
  // a failure of the streamed response when no error handler was given
  streamError: Error | null;
  streamsConcatArrays: Record<string, StreamConcatArray>;
  tracing: Tracing;
  tracingId: string | null;
}
/** How a consumed result ended. */
type ResultOutcome =
  | { status: 'success' }
  | { status: 'failed'; error: unknown }
  | { status: 'aborted' };
type ToObjectCallback = (err?: Error | null, res?: APIResult | null) => unknown;
