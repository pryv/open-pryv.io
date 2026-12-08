/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// No-op shim. Was a Jaeger-driven monkey-patcher of database method callbacks;
// now does nothing. Kept as an export of components/tracing/ (`dataBaseTracer`)
// for a future tracer; no caller imports it today.

function databaseTracer () {}
export { databaseTracer };
