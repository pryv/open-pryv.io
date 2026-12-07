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
 *     lists below (no `<` in text, no buffered comment, only a named
 *     doctype such as `doctype html`);
 *   - a variable as attribute value only as the whole `href` of an `a`, and
 *     only a `*_LINK` or `*_URL` one;
 *   - literal `href` / `src` on an allowed host (or `mailto:`, `cid:`), no
 *     `style` that fetches; a templated one (a backtick literal holding
 *     `${NAME}`, see `templatedLinkProblems`) on an allowed host whatever the
 *     values, with no secret in it;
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

/**
 * True when `host` is in the list: a host name, `.name` for a domain and its
 * subdomains, or `*.name` for one label then the domain. `host` may hold `*`
 * labels (a templated host, any label there): only a domain entry, or a
 * wildcard one for a first `*` label, allows those.
 */
export function isAllowedHost (host: string, linkHosts: readonly string[]): boolean {
  const dot = host.indexOf('.');
  return linkHosts.some((h) => {
    if (h.startsWith('*.')) return dot > 0 && host.slice(dot + 1) === h.slice(2);
    if (h.startsWith('.')) return host === h.slice(1) || host.endsWith(h);
    return host === h;
  });
}

/** The host of an address, as the URL parser reads it; never with `*`, which stands for a variable label in a templated host. */
function parsedHost (url: string): string | null {
  if (!/^https?:\/\/[^\s\\]+$/i.test(url)) return null;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.includes('*') ? null : host;
  } catch { return null; }
}

/**
 * The host of a literal `href` / `src`: letters, digits, `-` and `.` only (an
 * IDN is in its `xn--` form here), not `$`, `{`, `}`, which the parser takes
 * in a host and Pug prints as they are.
 */
function hostOf (url: string): string | null {
  const host = parsedHost(url);
  return host != null && /^[a-z0-9.-]+$/.test(host) ? host : null;
}

/**
 * The class of a template variable, for a templated link:
 *   - `secret`: a one-time secret (`isSecretName`), never in such a link;
 *   - `label`: a value the core always gives as one DNS label (the username,
 *     by the platform's username rule), so it may be a whole label of the
 *     host;
 *   - `plain`: any other variable, its value unknown (an address may hold
 *     `@`, `/` or `#`), so in the path, the query or the fragment only.
 */
export type LocalClass = 'secret' | 'label' | 'plain';
const LABEL_LOCALS = new Set(['USERNAME']);

export function localClass (name: string): LocalClass {
  if (isSecretName(name)) return 'secret';
  return LABEL_LOCALS.has(name) ? 'label' : 'plain';
}

type LinkPart = 'host' | 'path' | 'query' | 'fragment';
// Which classes may stand in each part of a templated link. A one-time key
// handed out for a link (a class of its own, with a name `isSecretName` does
// not match) would be listed for `query` alone.
const CLASSES_IN: Readonly<Record<LinkPart, ReadonlySet<LocalClass>>> = {
  host: new Set(['label']),
  path: new Set(['label', 'plain']),
  query: new Set(['label', 'plain']),
  fragment: new Set(['label', 'plain'])
};

/** A backtick literal as its text pieces and its `${NAME}` substitutions. */
export type TemplatedValue = Array<string | { local: string }>;

/**
 * The pieces of `expr` when it is a backtick literal whose substitutions are
 * all `${NAME}` (one identifier), with no backslash and no backtick inside;
 * null otherwise (a string literal, a variable, or a backtick literal holding
 * anything else: refused by the validator).
 */
export function templatedValue (expr: unknown): TemplatedValue | null {
  if (typeof expr !== 'string') return null;
  const e = expr.trim();
  if (!/^`[^`\\]*`$/.test(e)) return null;
  const body = e.slice(1, -1);
  const pieces: TemplatedValue = [];
  let last = 0;
  for (const m of body.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
    pieces.push(body.slice(last, m.index), { local: m[1] });
    last = m.index + m[0].length;
  }
  pieces.push(body.slice(last));
  return pieces.some((p) => typeof p === 'string' && p.includes('${')) ? null : pieces;
}

const substitutions = (value: TemplatedValue): string[] => value.flatMap((p) => (typeof p === 'string' ? [] : [p.local]));

/**
 * The host of a templated link, each substitution in it as a `*` label, when
 * the link is `http(s)://` then a host of letters, digits, `-` and `.` (no
 * user, no port, nothing encoded) whose substitutions are whole labels; with
 * the problems found on the way.
 */
function templatedLink (value: TemplatedValue): { host: string | null; problems: string[] } {
  const problems: string[] = [];
  const scheme = /^https?:\/\//i.exec(typeof value[0] === 'string' ? value[0] : '');
  if (scheme == null) return { host: null, problems: ['a templated address starts with https:// (or http://) written out'] };
  let part: LinkPart = 'host';
  let host = '';
  // The host's written-out characters are ASCII letters, digits, `-` and
  // `.`, checked before lower-casing (which maps some other characters to
  // ASCII ones); `*` is a variable's label, never written out.
  let written = true;
  for (const [i, piece] of value.entries()) {
    if (typeof piece !== 'string') {
      const cls = localClass(piece.local);
      if (!CLASSES_IN[part].has(cls)) {
        problems.push(cls === 'secret'
          ? `the secret variable ${piece.local} is not allowed in it`
          : `the variable ${piece.local} is not allowed in its ${part}${part === 'host' ? ' (only USERNAME, as a whole label)' : ''}`);
      }
      if (part === 'host') host += '*';
      continue;
    }
    for (const c of i === 0 ? piece.slice(scheme[0].length) : piece) {
      if (part === 'host') {
        if (c === '/' || c === '?' || c === '#') part = c === '/' ? 'path' : c === '?' ? 'query' : 'fragment';
        else {
          written &&= /^[a-zA-Z0-9.-]$/.test(c);
          host += c.toLowerCase();
        }
      } else if (c === '#') part = 'fragment';
      else if (c === '?' && part === 'path') part = 'query';
    }
  }
  if (!written || host === '') {
    problems.push('its host must be letters, digits, \'-\' and \'.\' only (no user, port or encoded character)');
  } else if (host.split('.').some((label) => label === '' || (label.includes('*') && label !== '*'))) {
    problems.push('a variable in its host must be a whole label (`https://${USERNAME}.example.com`)'); // eslint-disable-line no-template-curly-in-string
  } else if (host.split('.').at(-1) === '*') {
    problems.push('the last label of its host must be written out');
  }
  return { host: problems.length === 0 ? host : null, problems };
}

/**
 * Why a templated `href` / `src` of a secret template is refused (empty: it is
 * allowed): `http(s)://` and a host written out but for whole labels given by
 * `USERNAME`, so that the host, `*` for those labels, is allowed (a domain
 * entry, or a `*.domain` one for a first label); any non-secret variable in
 * the path, the query and the fragment; no secret anywhere.
 */
export function templatedLinkProblems (value: TemplatedValue, linkHosts: readonly string[]): string[] {
  const { host, problems } = templatedLink(value);
  if (host != null && !isAllowedHost(host, linkHosts)) {
    problems.push(`its host ${JSON.stringify(host)} is not a host of this platform (services.email.templateLinkHosts)`);
  }
  return problems;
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
  /** The hosts of its links and images (a templated host with `*` for each variable label), and of the addresses in its text. */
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
      const templated = templatedValue(attr.val);
      if (templated != null) {
        for (const name of substitutions(templated)) if (isSecretName(name)) secrets.add(name);
        if (attr.name === 'href' || attr.name === 'src') hosts.add(templatedLink(templated).host ?? '');
      } else if (!isLiteral(attr.val)) exprs.push(attr.val);
      else if (attr.name === 'href' || attr.name === 'src') hosts.add(hostOf(literalText(attr.val)) ?? '');
    }
    for (const expr of exprs) {
      const name = isLiteral(expr) ? null : secretOf(expr);
      if (name != null) secrets.add(name);
    }
    const text = node.type === 'Text' ? node.val : node.type === 'Code' && isLiteral(node.val) ? literalText(node.val) : null;
    if (typeof text === 'string') {
      for (const m of text.matchAll(TEXT_URL)) textHosts.add(parsedHost('https://' + m[1]) ?? '');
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
    // A templated address is `http(s)://` only: a `mailto:` or `cid:` one is
    // refused here, never read as the literal it is not.
    const templated = templatedValue(val);
    if (templated != null && (name === 'href' || name === 'src')) {
      for (const problem of templatedLinkProblems(templated, linkHosts)) refuse(line, `${name}=${val.trim()}: ${problem}`);
      return;
    }
    if (name === 'href' && MAIL_ADDRESS.test(value)) return;
    if (name === 'src' && /^cid:/i.test(value)) return;
    if (name === 'href' || name === 'src') {
      const host = hostOf(value);
      if (host == null || !isAllowedHost(host, linkHosts)) {
        // Pug prints `#{...}` and `${...}` of a quoted attribute as they are.
        const hint = /[#$]\{/.test(value) ? ' (to put a variable in an address, write it as a backtick literal: `https://${USERNAME}.example.com`)' : ''; // eslint-disable-line no-template-curly-in-string
        refuse(line, `${name}=${JSON.stringify(value)} is not on a host of this platform (services.email.templateLinkHosts): it is not allowed${hint}`);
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
