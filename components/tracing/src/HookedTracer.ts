/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// No-op shim. Was a wrapper that stitched async_hooks-tracked spans into the
// opentracing API; now a passthrough. Kept as an export of components/tracing/
// (`getHookerTracer`) for a future tracer; no caller imports it today.

class HookedTracer {
  tag () {}
  finish () {}
  finishOnCallBack<T> (cb: T): T { return cb; }
}

function getHookedTracer () { return new HookedTracer(); }

export { getHookedTracer };
