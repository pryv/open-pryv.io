/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

// The lexer and parser `pug` itself compiles with.
import pugLex from 'pug-lexer';
import pugParse from 'pug-parser';
import { children, inspectTemplate, localClass, rawText, templatedValue } from './templateSecrets.ts';
import type { PugNode } from './templateSecrets.ts';

/**
 * Mail templates are Pug, and Pug compiles to JavaScript: a stored template
 * that carries code runs it in the API worker. Templates are therefore
 * checked against an allow-list before they are stored and before they are
 * compiled:
 *   - tags (except those that load or run external resources), text, plain
 *     HTML lines, comments, doctype, block expansion;
 *   - attributes whose value is a string literal, a boolean or a local; an
 *     `href` or `src` may also be a backtick literal whose substitutions are
 *     each one non-secret local (`https://${USERNAME}.example.com/`);
 *   - escaped interpolation `#{LOCAL}` and `= LOCAL`, and `if` / `else if` /
 *     `else` / `unless` on a local;
 *   - escaped output of one plain string literal: `= 'text'`, `= "text"`,
 *     `= \`text\``, with no `${`, `#{` or `!{` in it;
 * where a local is one identifier (`USERNAME`) that names no JavaScript
 * global. Everything else (code lines, `!{}`, `!=`, `include`, `extends`,
 * blocks, mixins, filters, loops, `case`, `&attributes`, interpolated tag
 * names, dotted paths) is refused, as is what cannot render: a void tag
 * (`br`, `img`...) with content, a source above `MAX_SOURCE_LENGTH`.
 *
 * Text may hold raw HTML, with the same tags refused and no `on...` attribute.
 * A template that prints a one-time secret must also satisfy the placement
 * rule of templateSecrets.ts.
 *
 * The `type`, `lang` and `part` of a template become directory and file
 * names: each must match `^[a-z0-9-]+$`.
 */

export const SEGMENT_PATTERN = /^[a-z0-9-]+$/;

/** Lexing and parsing cost more than linearly: a larger source is refused before. */
export const MAX_SOURCE_LENGTH = 64 * 1024;

// No dotted path: every variable given is a text, and reading a property of
// an absent one fails the render.
const LOCAL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_NAMES = new Set(['constructor', '__proto__', 'prototype', 'this', 'arguments', 'locals',
  'self', 'require', 'module', 'exports', 'process', 'global', 'globalThis']);
const STRING_LITERAL = /^(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')$/;
// A backtick literal; `${` is refused separately, so it has no substitution.
const TEMPLATE_LITERAL = /^`(?:[^`\\]|\\[\s\S])*`$/;
const ATTRIBUTE_NAME = /^[A-Za-z_:][-A-Za-z0-9_:.]*$/;
// Tags whose content a renderer or a mail client would fetch or execute.
const FORBIDDEN_TAGS = new Set(['script', 'link', 'iframe', 'frame', 'frameset', 'object', 'embed', 'base', 'meta', 'form']);
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

// Token types that carry no expression.
const STRUCTURAL_TOKENS = new Set([
  'tag', 'text', 'text-html', 'newline', 'indent', 'outdent', 'eos', 'class', 'id',
  'start-attributes', 'end-attributes', 'start-pipeless-text', 'end-pipeless-text',
  'start-pug-interpolation', 'end-pug-interpolation', 'dot', 'slash', ':', 'comment',
  'doctype', 'else'
]);

type PugToken = {
  type: string;
  val?: unknown;
  name?: string;
  mustEscape?: boolean;
  buffer?: boolean;
  loc?: { start?: { line?: number } };
};

export type MailTemplateInput = { type: unknown; lang: unknown; part: unknown; pug: unknown };
/** `linkHosts`: the hosts a secret template may link to (see `isAllowedHost`); none when absent. */
export type ValidationOptions = { linkHosts?: readonly string[] };
export type ValidationResult = {
  ok: boolean;
  problems: string[];
  /** The secret variables the template names (empty: not a secret template). */
  secretLocals: string[];
  /** The hosts of its links, images (a templated host with `*` for each variable label) and text addresses. */
  hosts: string[];
  /** What an administrator should look at, not refused. */
  warnings: string[];
};

/** Why `value` cannot be a template path segment, or null. */
export function segmentProblem (name: string, value: unknown): string | null {
  if (typeof value === 'string' && SEGMENT_PATTERN.test(value)) return null;
  return `${name} ${JSON.stringify(value)} is invalid: use lowercase letters, digits and '-'`;
}

/** True when `expr` names a template local (and nothing else). */
export function isLocalName (expr: unknown): boolean {
  if (typeof expr !== 'string') return false;
  const name = expr.trim();
  if (!LOCAL_NAME.test(name) || FORBIDDEN_NAMES.has(name) || name.startsWith('pug')) return false;
  // Undeclared names resolve to globals inside a compiled template.
  return !(name in globalThis);
}

/**
 * True when `expr` (the expression of a buffered code line) is one string
 * literal and nothing else: `'...'`, `"..."` or a backtick literal, holding
 * no `${`, `#{` or `!{` (so nothing that reads as interpolation). It
 * evaluates to its own text: legacy templates write a subject as
 * `= \`Reset your password\``.
 */
export function isPlainStringLiteral (expr: unknown): boolean {
  if (typeof expr !== 'string') return false;
  const e = expr.trim();
  if (e.includes('${') || e.includes('#{') || e.includes('!{')) return false;
  return STRING_LITERAL.test(e) || TEMPLATE_LITERAL.test(e);
}

function isConditionOnLocal (expr: unknown): boolean {
  if (typeof expr !== 'string') return false;
  const e = expr.trim();
  const negated = /^!\((.*)\)$/.exec(e) ?? /^!(.*)$/.exec(e);
  return isLocalName(negated != null ? negated[1] : e);
}

/** Problems found in a Pug source, whatever its part; empty when it is allowed. */
export function pugSourceProblems (pug: unknown): string[] {
  return parseSource(pug).problems;
}

function parseSource (pug: unknown): { ast: PugNode | null; problems: string[] } {
  if (typeof pug !== 'string') return { ast: null, problems: ['template source must be a string'] };
  if (pug.length > MAX_SOURCE_LENGTH) return { ast: null, problems: [`template is too large (${pug.length} characters, ${MAX_SOURCE_LENGTH} at most)`] };
  let tokens: PugToken[];
  let ast: PugNode;
  try {
    tokens = pugLex(pug, { filename: 'template.pug' });
    // The parser consumes the array it is given.
    ast = pugParse(tokens.slice(), { filename: 'template.pug', src: pug }) as PugNode;
  } catch (err) {
    return { ast: null, problems: ['template does not parse: ' + firstLine(err)] };
  }
  const problems: string[] = [];
  for (const tok of tokens) {
    const problem = tokenProblem(tok);
    if (problem != null) problems.push(`line ${tok.loc?.start?.line ?? '?'}: ${problem}`);
  }
  problems.push(...checked(() => [...rawHtmlProblems(rawText(ast)), ...voidTagProblems(ast)], [UNCHECKABLE]));
  return { ast, problems };
}

const UNCHECKABLE = 'the template cannot be checked (nested too deep)';

/** The result of `check`, or `otherwise` when it throws (the stack, on a template nested very deep). */
function checked<T> (check: () => T, otherwise: T): T {
  try { return check(); } catch { return otherwise; }
}

/** The tag and attribute rules applied to the raw HTML of text (`raw`: see `rawText`). */
function rawHtmlProblems (raw: string): string[] {
  const problems: string[] = [];
  // A tag name cut by a variable or a branch could be completed into any name.
  if (/<\/?[A-Za-z0-9-]*\0/.test(raw)) problems.push('a raw HTML tag cut by a variable or a condition is not allowed'); // eslint-disable-line no-control-regex
  const html = raw.replaceAll('\0', '');
  for (const m of html.matchAll(/<[\s/]*([A-Za-z][A-Za-z0-9-]*)/g)) {
    if (FORBIDDEN_TAGS.has(m[1].toLowerCase())) problems.push(`tag '${m[1]}' is not allowed (raw HTML)`);
  }
  let inTag = false;
  for (const [found] of html.matchAll(/[<>]|[\s/"']on[a-z]+\s*=/gi)) {
    if (found === '<' || found === '>') inTag = found === '<';
    else if (inTag) {
      problems.push('an on... attribute is not allowed (raw HTML)');
      break;
    }
  }
  return problems;
}

/** A void tag with content: Pug fails on it at each render, not when parsing. */
function voidTagProblems (node: PugNode): string[] {
  const problems: string[] = [];
  if (node.type === 'Tag' && (node.selfClosing === true || VOID_TAGS.has(String(node.name))) &&
    (node.block?.nodes ?? []).some((n) => n.type !== 'Text' || String(n.val).trim() !== '')) {
    problems.push(`line ${node.line ?? '?'}: '${node.name}' holds no content`);
  }
  for (const child of children(node)) problems.push(...voidTagProblems(child));
  return problems;
}

function tokenProblem (tok: PugToken): string | null {
  switch (tok.type) {
    case 'tag':
      if (typeof tok.val === 'string' && FORBIDDEN_TAGS.has(tok.val.toLowerCase())) return `tag '${tok.val}' is not allowed`;
      return null;
    case 'interpolated-code':
      if (tok.mustEscape !== true) return 'unescaped interpolation !{} is not allowed';
      return isLocalName(tok.val) ? null : `interpolation of ${JSON.stringify(tok.val)} is not allowed (only a local, e.g. #{USERNAME})`;
    case 'code':
      if (tok.buffer !== true) return 'code lines are not allowed';
      if (tok.mustEscape !== true) return 'unescaped output != is not allowed';
      if (isLocalName(tok.val) || isPlainStringLiteral(tok.val)) return null;
      return `output of ${JSON.stringify(tok.val)} is not allowed (only a local or a plain string literal)`;
    case 'attribute':
      if (typeof tok.name !== 'string' || !ATTRIBUTE_NAME.test(tok.name)) return `attribute name ${JSON.stringify(tok.name)} is not allowed`;
      if (/^on/i.test(tok.name)) return `attribute ${tok.name} is not allowed`;
      if (tok.mustEscape !== true) return `unescaped attribute ${tok.name}!= is not allowed`;
      if (tok.val === true || tok.val === false) return null;
      if (typeof tok.val === 'string' && tok.val.trim().startsWith('`')) return templatedAttributeProblem(tok.name, tok.val);
      if (typeof tok.val === 'string' && (STRING_LITERAL.test(tok.val.trim()) || isLocalName(tok.val))) return null;
      return `attribute ${tok.name}=${JSON.stringify(tok.val)} is not allowed (use a string literal or a local)`;
    case 'if':
    case 'else-if':
      return isConditionOnLocal(tok.val) ? null : `condition ${JSON.stringify(tok.val)} is not allowed (only a local)`;
    default:
      if (STRUCTURAL_TOKENS.has(tok.type)) return null;
      return `'${tok.type}' is not allowed`;
  }
}

/**
 * A backtick literal is allowed as an `href` or a `src` only (a templated
 * address), its substitutions each one local (`${USERNAME}`), none a secret
 * one. Where each may stand in the address is checked with the host rule.
 */
function templatedAttributeProblem (name: string, val: string): string | null {
  const shown = `attribute ${name}=${JSON.stringify(val)}`;
  if (name !== 'href' && name !== 'src') return `${shown} is not allowed (a backtick literal is an address: href or src only)`;
  const value = templatedValue(val);
  if (value == null) return `${shown} is not allowed (in a backtick literal, only \${NAME} substitutions of one variable, no backslash)`;
  for (const piece of value) {
    if (typeof piece === 'string') continue;
    if (!isLocalName(piece.local)) return `${shown} is not allowed (${JSON.stringify(piece.local)} is not a variable)`;
    if (localClass(piece.local) === 'secret') return `${shown} is not allowed (a secret variable in an address: use the whole *_LINK variable as the href)`;
  }
  return null;
}

/** Check a template row (path segments, Pug source, where it prints secrets). */
export function validateMailTemplate (row: MailTemplateInput, opts: ValidationOptions = {}): ValidationResult {
  const problems: string[] = [];
  for (const [name, value] of [['type', row.type], ['lang', row.lang], ['part', row.part]] as const) {
    const problem = segmentProblem(name, value);
    if (problem != null) problems.push(problem);
  }
  const source = parseSource(row.pug);
  problems.push(...source.problems);
  const { ast } = source;
  const inspection = ast != null
    ? checked(() => inspectTemplate(ast, row.part, opts.linkHosts ?? []), { secretLocals: [], hosts: [], warnings: [], problems: [UNCHECKABLE] })
    : null;
  problems.push(...(inspection?.problems ?? []));
  return {
    ok: problems.length === 0,
    problems,
    secretLocals: inspection?.secretLocals ?? [],
    hosts: inspection?.hosts ?? [],
    warnings: inspection?.warnings ?? []
  };
}

/** The validation of an allowed template; throws an Error listing the problems of another. */
export function assertValidMailTemplate (row: MailTemplateInput, opts: ValidationOptions = {}): ValidationResult {
  const result = validateMailTemplate(row, opts);
  if (!result.ok) throw new Error(`mail template ${describe(row)} is not allowed: ${result.problems.join('; ')}`);
  return result;
}

/** `type/lang/part` for messages (values JSON-quoted when not segments). */
export function describe (row: { type: unknown; lang: unknown; part: unknown }): string {
  return [row.type, row.lang, row.part]
    .map((v) => (typeof v === 'string' && SEGMENT_PATTERN.test(v) ? v : JSON.stringify(v)))
    .join('/');
}

function firstLine (err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.split('\n').find((l) => l.trim() !== '') ?? message;
}
