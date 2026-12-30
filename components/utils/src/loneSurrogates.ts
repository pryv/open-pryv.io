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

// The precise test, run only on strings that hold a surrogate at all.
const LONE_SURROGATE_REGEXP = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const ANY_SURROGATE_REGEXP = /[\uD800-\uDFFF]/;
const PLAIN_KEY_REGEXP = /^[A-Za-z_$][\w$-]*$/;

/** True when `s` holds a lone UTF-16 surrogate. */
function hasLoneSurrogate (s: string): boolean {
  return ANY_SURROGATE_REGEXP.test(s) && LONE_SURROGATE_REGEXP.test(s);
}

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

/** Where `value` holds a lone surrogate (string or key, any depth), as a path like `clientData.tags[1]`, or null. */
function loneSurrogatePath (value: unknown): string | null {
  const problem = inputProblem(value, { loneSurrogates: true });
  return problem?.kind === 'loneSurrogate' ? problem.path : null;
}

/** The refusal message for a lone surrogate found at `path`. */
function loneSurrogateMessage (path: string): string {
  return `Invalid parameters: ${path} holds a lone UTF-16 surrogate (an unpaired \\uD800-\\uDFFF escape), which is not valid Unicode text.`;
}

/** `a.b[2].c` for the item `lastKey` of `frame`; a key that is not a plain name is quoted, its surrogates masked. */
function pathOf (frame: Frame, lastKey: string | number): string {
  const keys: Array<string | number> = [lastKey];
  for (let f: Frame | null = frame; f != null && f.key != null; f = f.parent) keys.push(f.key);
  let out = '';
  for (let i = keys.length - 1; i >= 0; i--) {
    const key = keys[i];
    if (typeof key === 'number') out += `[${key}]`;
    else if (PLAIN_KEY_REGEXP.test(key)) out += (out === '' ? '' : '.') + key;
    else out += '[' + JSON.stringify(key.replace(/[\uD800-\uDFFF]/g, '?')) + ']';
  }
  return out;
}

export { hasLoneSurrogate, inputProblem, loneSurrogatePath, loneSurrogateMessage };
export type { InputChecks, InputProblem };
