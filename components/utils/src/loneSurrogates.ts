/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Checks on the shape and text of API input, in one walk.
 *
 * Lone UTF-16 surrogates: a JSON `\uXXXX` escape can put a high surrogate
 * not followed by a low one, or a low surrogate not preceded by a high one,
 * into a JavaScript string. Such a string is not valid Unicode text:
 * PostgreSQL's jsonb refuses its escape, and text columns store U+FFFD in its
 * place, so the stored value would differ from the one an event's integrity
 * was computed on. Input holding one is refused before any method runs.
 */

// `String.prototype.isWellFormed` (ES2024, native since Node 20) is false
// exactly when a string holds a lone surrogate. The TypeScript lib this
// project builds with predates it, hence the lookup; the regular expression
// gives the same answers where it is missing.
const nativeIsWellFormed: unknown = Reflect.get(String.prototype, 'isWellFormed');
const LONE_SURROGATE_REGEXP = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const PLAIN_KEY_REGEXP = /^[A-Za-z_$][\w$-]*$/;

/** True when `s` holds a lone UTF-16 surrogate. */
const hasLoneSurrogate: (s: string) => boolean = typeof nativeIsWellFormed === 'function'
  ? (s) => !(nativeIsWellFormed as (this: string) => boolean).call(s)
  : (s) => LONE_SURROGATE_REGEXP.test(s);

/**
 * The nesting bound of the checks made outside the API call dispatcher (the
 * dispatcher's own is `limits.json.maxDepth`, whose default this is).
 */
const DEFAULT_MAX_DEPTH = 64;
/** At most this many code units of one key are shown in a refusal message. */
const MAX_KEY_SHOWN = 64;
/** At most this many trailing keys of a path are shown. */
const MAX_SEGMENTS_SHOWN = 8;
/** At most this many characters of a path are shown. */
const MAX_PATH_SHOWN = 200;

type InputChecks = {
  /** Most nesting levels of objects and arrays (the root is level 1); 0 = no limit. */
  maxDepth?: number;
  /** Most keys of any one object; 0 = no limit. */
  maxObjectKeys?: number;
  /** Refuse a lone surrogate in any string or object key. */
  loneSurrogates?: boolean;
};

type InputProblem =
  | { kind: 'depth' }
  | { kind: 'keys' }
  | { kind: 'loneSurrogate'; path: string };

type Frame = { node: unknown; depth: number; parent: Frame | null; key: string | number | null };

function isPlainObject (value: unknown): value is Record<string, unknown> {
  if (value == null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The first problem found in `value`, or null. Walks plain objects and arrays
 * only (buffers and other objects are left alone), once, without recursion,
 * so the check itself cannot run out of stack.
 */
function inputProblem (value: unknown, checks: InputChecks): InputProblem | null {
  const maxDepth = checks.maxDepth ?? 0;
  const maxObjectKeys = checks.maxObjectKeys ?? 0;
  const surrogates = checks.loneSurrogates === true;
  if (maxDepth <= 0 && maxObjectKeys <= 0 && !surrogates) return null;
  if (typeof value === 'string') {
    return surrogates && hasLoneSurrogate(value) ? { kind: 'loneSurrogate', path: '(root)' } : null;
  }
  const stack: Frame[] = [{ node: value, depth: 1, parent: null, key: null }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    const node = frame.node;
    let keys: string[] | null = null;
    if (Array.isArray(node)) {
      // nothing more to know before the depth check
    } else if (isPlainObject(node)) {
      keys = Object.keys(node);
      if (maxObjectKeys > 0 && keys.length > maxObjectKeys) return { kind: 'keys' };
    } else {
      continue;
    }
    if (maxDepth > 0 && frame.depth > maxDepth) return { kind: 'depth' };
    const depth = frame.depth + 1;
    if (keys == null) {
      const items = node as unknown[];
      for (let i = 0; i < items.length; i++) {
        const child = items[i];
        if (typeof child === 'string') {
          if (surrogates && hasLoneSurrogate(child)) return { kind: 'loneSurrogate', path: pathOf(frame, i) };
        } else if (child != null && typeof child === 'object') {
          stack.push({ node: child, depth, parent: frame, key: i });
        }
      }
    } else {
      const object = node as Record<string, unknown>;
      for (const key of keys) {
        if (surrogates && hasLoneSurrogate(key)) return { kind: 'loneSurrogate', path: pathOf(frame, key) };
        const child = object[key];
        if (typeof child === 'string') {
          if (surrogates && hasLoneSurrogate(child)) return { kind: 'loneSurrogate', path: pathOf(frame, key) };
        } else if (child != null && typeof child === 'object') {
          stack.push({ node: child, depth, parent: frame, key });
        }
      }
    }
  }
  return null;
}

/**
 * The check of the routes and transports outside the API call dispatcher: a
 * lone surrogate anywhere, or nesting deeper than `maxDepth` levels.
 */
function boundedInputProblem (value: unknown, maxDepth = DEFAULT_MAX_DEPTH): InputProblem | null {
  return inputProblem(value, { loneSurrogates: true, maxDepth });
}

/**
 * Where `value` holds a lone surrogate (string or key, at most `maxDepth`
 * levels deep), as a path like `clientData.tags[1]`, or null; deeper input
 * gives null here: use `inputRefusalMessage` to refuse both.
 */
function loneSurrogatePath (value: unknown, maxDepth = DEFAULT_MAX_DEPTH): string | null {
  const problem = boundedInputProblem(value, maxDepth);
  return problem?.kind === 'loneSurrogate' ? problem.path : null;
}

/** The refusal message for a lone surrogate found at `path`. */
function loneSurrogateMessage (path: string): string {
  return `Invalid parameters: ${path} holds a lone UTF-16 surrogate (an unpaired \\uD800-\\uDFFF escape), which is not valid Unicode text.`;
}

/** The refusal message for parameters nested deeper than `maxDepth` levels. */
function depthMessage (maxDepth: number): string {
  return `Invalid parameters: the parameters are nested more than ${maxDepth} levels deep.`;
}

/**
 * What a request's input outside the dispatcher is refused for (a lone
 * surrogate, or more than `maxDepth` levels of nesting), as the message of
 * the 400 answer, or null.
 */
function inputRefusalMessage (value: unknown, maxDepth = DEFAULT_MAX_DEPTH): string | null {
  const problem = boundedInputProblem(value, maxDepth);
  if (problem == null) return null;
  return problem.kind === 'loneSurrogate' ? loneSurrogateMessage(problem.path) : depthMessage(maxDepth);
}

/**
 * `a.b[2].c` for the item `lastKey` of `frame`, bounded and printable ASCII
 * only, as it goes into answers, logs and audit records: the last
 * MAX_SEGMENTS_SHOWN keys (`...` before them when there are more), each at
 * most MAX_KEY_SHOWN code units, at most MAX_PATH_SHOWN characters in all. A
 * key that is not a plain name is quoted, every character of it outside
 * printable ASCII shown as `?`.
 */
function pathOf (frame: Frame, lastKey: string | number): string {
  const keys: Array<string | number> = [lastKey];
  let more = false;
  for (let f: Frame | null = frame; f != null && f.key != null; f = f.parent) {
    if (keys.length === MAX_SEGMENTS_SHOWN) { more = true; break; }
    keys.push(f.key);
  }
  let out = more ? '...' : '';
  for (let i = keys.length - 1; i >= 0; i--) {
    const key = keys[i];
    if (typeof key === 'number') { out += `[${key}]`; continue; }
    const shown = key.length > MAX_KEY_SHOWN ? key.slice(0, MAX_KEY_SHOWN) + '...' : key;
    if (PLAIN_KEY_REGEXP.test(key)) out += (out === '' || out === '...' ? '' : '.') + shown;
    else out += '[' + JSON.stringify(shown.replace(/[^\x20-\x7e]/g, '?')) + ']';
  }
  return out.length > MAX_PATH_SHOWN ? '...' + out.slice(out.length - (MAX_PATH_SHOWN - 3)) : out;
}

export { hasLoneSurrogate, inputProblem, boundedInputProblem, loneSurrogatePath, loneSurrogateMessage, depthMessage, inputRefusalMessage, DEFAULT_MAX_DEPTH };
export type { InputChecks, InputProblem };
