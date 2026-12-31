/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * CMC plugin: the check of JSON this core fetches from a peer.
 *
 * Request input is refused at the API when it holds text that cannot be
 * stored as sent (`utils.loneSurrogates`: a lone UTF-16 surrogate, a NUL
 * character), but what this core reads from another server (the offer behind
 * a capability URL, the answer to a delivery, a peer's `access-info`) reaches
 * the plugin past that guard, and parts of it are written through the mall:
 * an access name, `clientData`, stream ids. A JSON `\uXXXX` escape can put
 * either there: PostgreSQL's jsonb refuses both, a PostgreSQL text column
 * stores U+FFFD for a lone surrogate and refuses a NUL, SQLite keeps them. So
 * a peer answer is checked whole, once, where it is parsed, and one that holds
 * such text (or is nested deeper than any core answers) is not used.
 */

import { loneSurrogates } from 'utils';

/**
 * Nesting bound of a peer answer: twice the API input bound
 * (`limits.json.maxDepth`, 64 by default), since an answer wraps content
 * that was itself up to that deep when written (`{ events: [{ content }] }`,
 * `{ accesses: [{ clientData }] }`).
 */
const PEER_JSON_MAX_DEPTH = 2 * loneSurrogates.DEFAULT_MAX_DEPTH;

/**
 * Why `value` (a parsed peer answer) may not be used, in printable ASCII
 * with a bounded path (`events[0].content.requesterMeta.appId holds a lone
 * UTF-16 surrogate, which is not valid Unicode text`), or null when it may.
 */
function peerJsonProblem (value: unknown): string | null {
  const problem = loneSurrogates.boundedInputProblem(value, PEER_JSON_MAX_DEPTH);
  if (problem == null) return null;
  if (problem.kind === 'loneSurrogate') {
    return problem.path + ' holds a lone UTF-16 surrogate, which is not valid Unicode text';
  }
  if (problem.kind === 'nul') {
    return problem.path + ' holds a NUL character (U+0000), which cannot be stored';
  }
  return 'it is nested more than ' + PEER_JSON_MAX_DEPTH + ' levels deep';
}

export { peerJsonProblem, PEER_JSON_MAX_DEPTH };
