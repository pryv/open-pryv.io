/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * Where a one-time secret may appear in a mail template, so that rendering
 * the mail never sends it to another host. A template that names a secret
 * variable (see `isSecretName`) is a "secret template" and must satisfy:
 *   - no raw HTML: all markup goes through Pug tags and attributes of the
 *     lists below (no `<` in text, no buffered comment, a bare doctype);
 *   - a variable as attribute value only as the whole `href` of an `a`, and
 *     only a `*_LINK` or `*_URL` one;
 *   - literal `href` / `src` on an allowed host (or `mailto:`, `cid:`), no
 *     `style` that fetches;
 *   - a secret printed standing alone: white space, the start or the end of a
 *     block on each side (or closing punctuation after), never glued to text.
 *     The text alternative also prints the `href` of an `a`, at its end;
 *   - no secret in the subject.
 * The walk follows the Pug AST, where the text a reader sees is in order.
 */

export type PugNode = {
  type: string;
  val?: unknown;
  name?: string;
  line?: number;
  test?: unknown;
  buffer?: boolean;
  nodes?: PugNode[];
  block?: PugNode | null;
  consequent?: PugNode | null;
  alternate?: PugNode | null;
  attrs?: Array<{ name: string; val: unknown; line?: number }>;
  selfClosing?: boolean;
};

const SECRET_NAME = /(^|_)(TOKEN|LINK|CODE|SECRET|KEY)$/;

/**
 * True when a template variable carries a one-time secret, by its name: the
 * senders name every token, code, key, or link holding one `*_TOKEN`,
 * `*_CODE`, `*_LINK`, `*_SECRET` or `*_KEY` (or just the suffix, `CODE`), and
 * nothing else so. Plain addresses are named `*_URL`.
 */
export function isSecretName (name: string): boolean {
  return SECRET_NAME.test(name);
}

/** The variable a dotted path names, when it is a secret one. */
function secretOf (expr: unknown): string | null {
  if (typeof expr !== 'string') return null;
  return expr.trim().split('.').find(isSecretName) ?? null;
}

/** The local of a condition (`X`, `!X` or `!(X)`, see the validator). */
function conditionLocal (expr: unknown): unknown {
  return typeof expr === 'string' ? expr.replace(/^\s*!?\(?/, '').replace(/\)?\s*$/, '') : expr;
}

const isLiteral = (expr: unknown): boolean => typeof expr === 'string' && /^\s*["'`]/.test(expr);
/** A quoted literal's text, escapes untouched (the placement rule refuses a backslash). */
const literalText = (expr: unknown): string => String(expr).trim().slice(1, -1);

// Tags whose both ends separate words in every rendering of the mail (the
// HTML and the text alternative made of it).
const BLOCK_TAGS = new Set(['div', 'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'pre', 'blockquote', 'table']);
// The text alternative puts nothing at their end: only their start separates
// (the renderer writes a line break before a non-inline tag).
const START_ONLY_TAGS = new Set(['li', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'center']);
const INLINE_TAGS = ['html', 'head', 'title', 'body', 'span', 'a', 'strong', 'b', 'em', 'i', 'u', 's', 'small', 'sup', 'sub', 'code', 'font', 'img'];
const ALLOWED_TAGS = new Set([...BLOCK_TAGS, ...START_ONLY_TAGS, ...INLINE_TAGS]);
const ALLOWED_ATTRIBUTES = new Set(['href', 'src', 'style', 'class', 'id', 'target', 'rel', 'title', 'alt', 'width', 'height',
  'align', 'valign', 'border', 'cellpadding', 'cellspacing', 'colspan', 'rowspan', 'bgcolor', 'color', 'face', 'size', 'dir', 'lang', 'role']);
const ALLOWED_DOCTYPE = /^(html|xml|transitional|strict|frameset|1\.1|basic|mobile)?$/i;
// One address, or several, and nothing else: the text alternative drops `mailto:`.
const MAIL_ADDRESS = /^mailto:[^\s/:?#]+@[^\s/:?#]+$/i;
const FETCHING_STYLE = /url\s*\(|image-set\s*\(|@import|expression\s*\(/i;
const TEXT_URL = /\/\/([^\s/?#"'<>\\]+)/g;
const SPACE = ' \\t\\r\\n';
const SPACE_END = new RegExp(`[${SPACE}]$`);
const CLOSING_THEN = new RegExp(`^[.,;:!?)]*([${SPACE}]|$)`);

/** True when `host` is in the list: a host name, or `.name` for a domain and its subdomains. */
export function isAllowedHost (host: string, linkHosts: readonly string[]): boolean {
  return linkHosts.some((h) => (h.startsWith('.') ? host === h.slice(1) || host.endsWith(h) : host === h));
}

function hostOf (url: string): string | null {
  if (!/^https?:\/\/[^\s\\]+$/i.test(url)) return null;
  try { return new URL(url).hostname.toLowerCase(); } catch { return null; }
}

export function children (node: PugNode): PugNode[] {
  const out = [...(node.nodes ?? [])];
  for (const child of [node.block, node.consequent, node.alternate]) if (child != null) out.push(child);
  return out;
}

/** True when a node prints some text whatever the variables are (an entity may be a blank: it does not count). */
function alwaysPrintsText (node: PugNode): boolean {
  return children(node).some((child) => {
    if (child.type === 'Text') return /[\p{L}\p{N}]/u.test(String(child.val ?? '').replace(/&[#\w]*;?/g, ''));
    return (child.type === 'Tag' || child.type === 'Block') && alwaysPrintsText(child);
  });
}

export type TemplateInspection = {
  /** The secret variables the template names. */
  secretLocals: string[];
  /** The hosts of its literal links and images, and of the addresses in its text. */
  hosts: string[];
  /** Addresses in the text of a secret template on a host that is not allowed. */
  warnings: string[];
  /** Why a secret template is refused. */
  problems: string[];
};

export function inspectTemplate (ast: PugNode, part: unknown, linkHosts: readonly string[]): TemplateInspection {
  const secrets = new Set<string>();
  const hosts = new Set<string>();
  const textHosts = new Set<string>();
  (function collect (node: PugNode): void {
    const exprs = [node.type === 'Code' ? node.val : null, node.type === 'Conditional' ? conditionLocal(node.test) : null];
    for (const attr of node.attrs ?? []) {
      if (!isLiteral(attr.val)) exprs.push(attr.val);
      else if (attr.name === 'href' || attr.name === 'src') hosts.add(hostOf(literalText(attr.val)) ?? '');
    }
    for (const expr of exprs) {
      const name = isLiteral(expr) ? null : secretOf(expr);
      if (name != null) secrets.add(name);
    }
    const text = node.type === 'Text' ? node.val : node.type === 'Code' && isLiteral(node.val) ? literalText(node.val) : null;
    if (typeof text === 'string') {
      for (const m of text.matchAll(TEXT_URL)) textHosts.add(hostOf('https://' + m[1]) ?? '');
    }
    for (const child of children(node)) collect(child);
  })(ast);
  for (const set of [hosts, textHosts]) set.delete('');
  const secretLocals = [...secrets].sort();
  const inspection: TemplateInspection = { secretLocals, hosts: [...new Set([...hosts, ...textHosts])].sort(), warnings: [], problems: [] };
  if (secretLocals.length === 0) return inspection;
  for (const host of [...textHosts].sort()) {
    if (!isAllowedHost(host, linkHosts)) inspection.warnings.push(`the text holds an address on ${JSON.stringify(host)}, which is not a host of this platform`);
  }
  inspection.problems = part === 'subject'
    ? [`a secret variable (${secretLocals.join(', ')}) is not allowed in a subject`]
    : placementProblems(ast, linkHosts);
  return inspection;
}

function placementProblems (ast: PugNode, linkHosts: readonly string[]): string[] {
  const problems: string[] = [];
  const refuse = (line: number | undefined, message: string) => { problems.push(`line ${line ?? '?'}: ${message} in a template that prints a secret variable`); };
  // `before`: what precedes may be glued to what comes next. `after`: a secret
  // was printed and nothing separated it yet.
  let before = false;
  let after = false;
  let preDepth = 0;
  let inLink = false;
  const glued = (line: number | undefined) => refuse(line, 'a secret variable next to other text (leave white space around it) is not allowed');
  const separate = () => { before = after = false; };

  function text (node: PugNode): void {
    const val = String(node.val ?? '');
    if (val === '') return;
    if (node.type === 'Text' && val.includes('<')) refuse(node.line, 'raw HTML is not allowed');
    if (after) {
      const closing = CLOSING_THEN.exec(val);
      if (closing == null) glued(node.line);
      after = closing != null && closing[1] === '';
    }
    before = !SPACE_END.test(val);
  }

  function code (node: PugNode): void {
    const secret = !isLiteral(node.val) && secretOf(node.val) != null;
    if (after || (secret && before)) glued(node.line);
    after = secret;
    before = true;
  }

  function attribute (tag: string, attr: { name: string; val: unknown; line?: number }): void {
    const { name, val, line } = attr;
    if (!ALLOWED_ATTRIBUTES.has(name) || (name === 'href' && tag !== 'a') || (name === 'src' && tag !== 'img')) {
      return refuse(line, `attribute '${name}' of '${tag}' is not allowed`);
    }
    if (typeof val !== 'string') {
      if (name === 'href') refuse(line, "a 'href' without a value is not allowed");
      return;
    }
    if (!isLiteral(val)) {
      if (name !== 'href' || !/^[A-Za-z0-9_]*_(LINK|URL)$/.test(val.trim())) {
        refuse(line, `variable ${JSON.stringify(val)} as '${name}' (only a *_LINK or *_URL variable as the href of an 'a') is not allowed`);
      }
      return;
    }
    const value = literalText(val);
    if (value.includes('\\')) return refuse(line, `a backslash in '${name}' is not allowed`);
    if (name === 'style' && FETCHING_STYLE.test(value)) return refuse(line, 'a style that loads a resource is not allowed');
    if (name === 'href' && MAIL_ADDRESS.test(value)) return;
    if (name === 'src' && /^cid:/i.test(value)) return;
    if (name === 'href' || name === 'src') {
      const host = hostOf(value);
      if (host == null || !isAllowedHost(host, linkHosts)) {
        refuse(line, `${name}=${JSON.stringify(value)} is not on a host of this platform (services.email.templateLinkHosts): it is not allowed`);
      }
    }
  }

  function tag (node: PugNode): void {
    const name = String(node.name ?? '');
    if (!ALLOWED_TAGS.has(name)) refuse(node.line, `tag '${name}' is not allowed`);
    for (const attr of node.attrs ?? []) attribute(name, attr);
    // Inside `pre` the renderer adds no line break: only `br` separates there.
    const block = BLOCK_TAGS.has(name);
    const startSeparates = (block || START_ONLY_TAGS.has(name)) && (preDepth === 0 || name === 'br');
    if (startSeparates) separate();
    // The text alternative leaves images out (see the renderer's options).
    if (name === 'img') before = true;
    // It prints the address of a link at its end: alone when the link has no
    // text, else as ` [address]`.
    const href = name === 'a' ? (node.attrs ?? []).find((attr) => attr.name === 'href') : undefined;
    const secretHref = href != null && !isLiteral(href.val) && secretOf(href.val) != null;
    const outerLink = inLink;
    if (href != null) {
      if (inLink) refuse(node.line, 'a link inside a link is not allowed');
      if (!alwaysPrintsText(node) && (after || (before && secretHref))) glued(node.line);
      inLink = true;
    }
    if (name === 'pre') preDepth++;
    for (const child of children(node)) walk(child);
    if (name === 'pre') preDepth--;
    if (startSeparates && block) separate();
    inLink = outerLink;
    if (href != null) {
      before = true;
      after = after || secretHref;
    }
  }

  function conditional (node: PugNode): void {
    const start = { before, after };
    if (node.consequent != null) walk(node.consequent);
    const then = { before, after };
    before = start.before;
    after = start.after;
    if (node.alternate != null) walk(node.alternate);
    before = before || then.before;
    after = after || then.after;
  }

  function walk (node: PugNode): void {
    switch (node.type) {
      case 'Text': return text(node);
      case 'Code': code(node); break;
      case 'Tag': return tag(node);
      case 'Conditional': return conditional(node);
      case 'Comment':
      case 'BlockComment':
        if (node.buffer === true) refuse(node.line, 'an HTML comment (use //-) is not allowed');
        return;
      case 'Doctype':
        if (!ALLOWED_DOCTYPE.test(String(node.val ?? '').trim())) refuse(node.line, 'this doctype is not allowed');
        return;
    }
    for (const child of children(node)) walk(child);
  }
  walk(ast);
  return problems;
}

/**
 * The document's text in order, the part Pug writes as it is: for the checks
 * of raw HTML in any template. A tag shows as `>` (it ends what was open), a
 * printed variable or a branch as a NUL.
 */
export function rawText (ast: PugNode): string {
  switch (ast.type) {
    case 'Text': return String(ast.val ?? '');
    case 'Doctype': return '<!doctype ' + String(ast.val ?? '') + '>';
    case 'Comment':
    case 'BlockComment':
      if (ast.buffer !== true) return '';
      return String(ast.val ?? '') + children(ast).map(rawText).join('') + '\n';
    case 'Code': return '\0' + children(ast).map(rawText).join('');
    case 'Conditional': return '\0' + children(ast).map((c) => rawText(c) + '\0').join('');
    case 'Tag': return '>' + children(ast).map(rawText).join('') + '>';
    default: return children(ast).map(rawText).join('');
  }
}
