/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const {
  validateMailTemplate, pugSourceProblems, segmentProblem, isLocalName, isPlainStringLiteral, MAX_SOURCE_LENGTH
} = require('../src/templateValidator.ts');

const BUNDLED = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../templates');

function bundledRows () {
  const rows = [];
  for (const type of fs.readdirSync(BUNDLED)) {
    for (const lang of fs.readdirSync(path.join(BUNDLED, type))) {
      for (const file of fs.readdirSync(path.join(BUNDLED, type, lang))) {
        if (!file.endsWith('.pug')) continue;
        rows.push({ type, lang, part: file.replace(/\.pug$/, ''), pug: fs.readFileSync(path.join(BUNDLED, type, lang, file), 'utf8') });
      }
    }
  }
  return rows;
}

describe('[MTVA] mail template validator', () => {
  it('[MTVA1] accepts every template shipped with the mail component', () => {
    const rows = bundledRows();
    assert.ok(rows.length >= 16, 'the bundled set is found: ' + rows.length);
    for (const row of rows) {
      const { ok, problems } = validateMailTemplate(row);
      assert.ok(ok, `${row.type}/${row.lang}/${row.part}: ${problems.join('; ')}`);
    }
  });

  it('[MTVA2] accepts tags, text, literal and local attributes, escaped interpolation of locals and conditionals on locals', () => {
    const src = [
      'doctype html',
      '//- a comment',
      'h1.title#main Hello #{USERNAME}, #{NAME}',
      'p= USERNAME',
      'p',
      '  a(href=VERIFY_LINK target="_blank" rel=\'noopener\' download) link',
      '  | text #[strong #{EMAIL}]',
      'if SHOW_CODE',
      '  code #{CODE}',
      'else if OTHER',
      '  p other',
      'else',
      '  p none',
      'unless HIDE',
      '  p shown',
      'ul',
      '  li: a(href=ITEM_URL) item',
      'p.',
      '  plain block text',
      'br  ',
      '<b>inline html</b>'
    ].join('\n');
    assert.deepStrictEqual(pugSourceProblems(src), []);
  });

  const FORBIDDEN = {
    'unbuffered code line': '- var x = 1\np= x',
    'unescaped interpolation': 'p !{USERNAME}',
    'unescaped output': 'p!= USERNAME',
    'expression output': 'p= USERNAME.toUpperCase()',
    'global in interpolation': 'p #{process.env.SECRET}',
    'global root in output': 'p= Function',
    'call in interpolation': 'p #{USERNAME()}',
    'prototype walk': 'p #{USERNAME.constructor.constructor}',
    include: 'include /etc/passwd',
    extends: 'extends layout',
    block: 'block content\n  p x',
    'mixin definition': 'mixin m\n  p x',
    'mixin call': '+m',
    filter: ':markdown\n  # x',
    'each loop': 'each v in LIST\n  p= v',
    'while loop': 'while X\n  p x',
    case: 'case X\n  when 1\n    p one',
    '&attributes': 'div&attributes(ATTRS)',
    'interpolated tag name': '#{TAG} x',
    'attribute expression': "a(href=LINK + '?x=1') x",
    'unescaped attribute': 'a(href!=LINK) x',
    'template-literal attribute': 'a(href=`${process.env.X}`) x', // eslint-disable-line no-template-curly-in-string
    'condition with a call': 'if check()\n  p x',
    'condition with a global': 'if process.env.X\n  p x',
    'script tag': 'script alert(1)',
    'link tag': 'link(rel="stylesheet" href="/etc/passwd")',
    'syntax error': 'p(href="x"',
    // What would fail at each render only.
    'dotted path in interpolation': 'p #{USERNAME.a.b}',
    'dotted path in output': 'p= USERNAME.length',
    'dotted path as an attribute': 'a(href=user.LINK) x',
    'dotted path in a condition': 'if A.b.c\n  p x',
    'void tag with text': 'br x',
    'void tag with a tag': 'p\n  img(src="x"): b x',
    'void tag with output': 'hr= NAME',
    'self-closed tag with content': 'p/\n  | x'
  };
  for (const [label, src] of Object.entries(FORBIDDEN)) {
    it(`[MTVA3] refuses: ${label}`, () => {
      const problems = pugSourceProblems(src);
      assert.ok(problems.length > 0, `${label} must be refused: ${JSON.stringify(src)}`);
    });
  }

  it('[MTVA4] refuses type / lang / part segments outside ^[a-z0-9-]+$', () => {
    const good = { type: 'welcome-email', lang: 'en', part: 'html', pug: 'p Hi' };
    assert.deepStrictEqual(validateMailTemplate(good), { ok: true, problems: [], secretLocals: [], hosts: [], warnings: [] });
    for (const [key, value] of [['type', '../../etc'], ['type', 'a/b'], ['lang', 'EN'], ['lang', '..'],
      ['part', 'html.pug'], ['part', ''], ['type', 'x%2Fy'], ['lang', null]]) {
      const { ok, problems } = validateMailTemplate({ ...good, [key]: value });
      assert.strictEqual(ok, false, `${key}=${JSON.stringify(value)}`);
      assert.match(problems[0], new RegExp('^' + key + ' '));
    }
    assert.strictEqual(segmentProblem('lang', 'pt-br'), null);
  });

  it('[MTV8] a template nested very deep is answered, never a throw', () => {
    for (const depth of [100, 1000, 3000, 10000]) {
      for (const open of ['b: ', 'if A\n']) {
        const src = open === 'b: ' ? open.repeat(depth) + 'b x' : Array.from({ length: Math.min(depth, 2000) }, (_, i) => ' '.repeat(i) + 'if A').join('\n');
        assert.strictEqual(typeof validateMailTemplate({ type: 't', lang: 'en', part: 'html', pug: src }).ok, 'boolean');
      }
    }
  });

  it('[MTV9] a template above the size bound is refused before it is parsed', () => {
    const src = '| x\n'.repeat(MAX_SOURCE_LENGTH / 4);
    assert.deepStrictEqual(pugSourceProblems(src), []);
    const problems = pugSourceProblems(src + 'p(');
    assert.strictEqual(problems.length, 1);
    assert.match(problems[0], /too large/);
  });

  it('[MTVA6] accepts escaped output of one plain string literal', () => {
    for (const src of ['= `Reset your password`', "= 'Welcome'", '= "Bienvenue"', "p= 'it\\'s'", 'p\n  = `Hello`']) {
      assert.deepStrictEqual(pugSourceProblems(src), [], src);
    }
    for (const lit of ['`Reset your password`', "'Welcome'", '"Bienvenue"', "  'x'  "]) assert.ok(isPlainStringLiteral(lit), lit);
    assert.strictEqual(require('pug').render('= `Reset <your> password`'), 'Reset &lt;your&gt; password', 'renders as escaped text');
  });

  const STILL_FORBIDDEN = {
    'backtick literal with a substitution': '= `Hi ${USERNAME}`', // eslint-disable-line no-template-curly-in-string
    'escaped substitution in a backtick literal': '= `Hi \\${USERNAME}`', // eslint-disable-line no-template-curly-in-string
    'literal concatenated with a local': "= 'a' + b",
    'two literals concatenated': "= 'a' + 'b'",
    'parenthesised literal': "= ('a')",
    'literal with a method call': "= 'a'.concat(USERNAME)",
    'literal holding #{}': "= 'Hi #{USERNAME}'",
    'literal holding !{}': '= "Hi !{USERNAME}"',
    'unescaped literal output': "!= 'x'",
    'unbuffered code': '- var a = 1',
    'unescaped interpolation': 'p !{x}',
    'interpolation of a literal': "p #{'x'}",
    include: 'include x',
    'markdown filter': ':markdown\n  # x'
  };
  for (const [label, src] of Object.entries(STILL_FORBIDDEN)) {
    it(`[MTVA7] still refuses: ${label}`, () => {
      const problems = pugSourceProblems(src);
      assert.ok(problems.length > 0, `${label} must be refused: ${JSON.stringify(src)}`);
    });
  }

  it('[WEL05] the welcome mail shows the verify link only when VERIFY_LINK is set (en, fr)', () => {
    const pug = require('pug');
    const link = 'https://app.example.com/verify-email?verifyToken=t0k&username=ada';
    for (const [lang, label] of [['en', 'Verify my email address'], ['fr', 'Vérifier mon adresse email']]) {
      const render = pug.compileFile(path.join(BUNDLED, 'welcome-email', lang, 'html.pug'));
      const withLink = render({
        USERNAME: 'ada', EMAIL: 'ada@example.com', VERIFY_LINK: link, VERIFY_URL: 'https://app.example.com/verify-email', VERIFY_TOKEN: 't0k'
      });
      assert.ok(withLink.includes('href="' + link.replace(/&/g, '&amp;') + '"'), lang + ': ' + withLink);
      assert.ok(withLink.includes(label), lang);
      assert.ok(withLink.includes('<code>t0k</code>') && withLink.includes('href="https://app.example.com/verify-email"'),
        lang + ': the paste fallback is shown');
      const without = render({ USERNAME: 'ada', EMAIL: 'ada@example.com' });
      assert.ok(!without.includes('verify-email') && !without.includes(label), lang + ': ' + without);
      assert.ok(without.includes('ada@example.com'), lang);
    }
  });

  it('[WEL08] the welcome and verify-email mails print the short code only when VERIFY_CODE is set, else the long token (en, fr)', () => {
    const pug = require('pug');
    const base = {
      USERNAME: 'ada',
      EMAIL: 'ada@example.com',
      VERIFY_LINK: 'https://app.example.com/verify-email?verifyToken=t0k&username=ada',
      VERIFY_URL: 'https://app.example.com/verify-email',
      VERIFY_TOKEN: 't0k'
    };
    for (const type of ['welcome-email', 'verify-email']) {
      for (const lang of ['en', 'fr']) {
        const file = path.join(BUNDLED, type, lang, 'html.pug');
        const { ok, problems } = validateMailTemplate({ type, lang, part: 'html', pug: fs.readFileSync(file, 'utf8') });
        assert.ok(ok, `${type}/${lang}: ${problems.join('; ')}`);
        const render = pug.compileFile(file);
        const withCode = render({ ...base, VERIFY_CODE: 'K7QM-2XRD' });
        assert.ok(withCode.includes('K7QM-2XRD'), `${type}/${lang}: ${withCode}`);
        assert.ok(!withCode.includes('<code>t0k</code>'), `${type}/${lang}: the long token is not printed beside the code`);
        const withoutCode = render(base);
        assert.ok(!withoutCode.includes('K7QM'), `${type}/${lang}`);
        assert.ok(withoutCode.includes('<code>t0k</code>'), `${type}/${lang}: the long token is printed without a code`);
      }
    }
  });

  it('[ADCLN] the auto-deletion confirmation names the support and its reason when an administrator made the change (en, fr)', () => {
    const pug = require('pug');
    const base = { USERNAME: 'ada', SCHEDULED: 'true', TRIGGER_INACTIVITY: 'true', INACTIVITY_DAYS: '365', DEADLINE: 'some day', DAYS_LEFT: '365', BY_OPERATOR: '', OPERATOR_REASON: '' };
    const texts = {
      en: { by: 'The support of your platform changed', ask: 'If you did not ask for this', self: 'If you did not make this change' },
      fr: { by: 'Le support de votre plateforme a modifié', ask: 'Si vous n\'avez pas demandé ce changement', self: 'Si vous n\'êtes pas à l\'origine de ce changement' }
    };
    for (const [lang, t] of Object.entries(texts)) {
      const render = pug.compileFile(path.join(BUNDLED, 'account-deletion-scheduled', lang, 'html.pug'));
      const byOperator = render({ ...base, BY_OPERATOR: 'true', OPERATOR_REASON: 'back from <hospital>' });
      assert.ok(byOperator.includes(t.by), lang + ': ' + byOperator);
      assert.ok(byOperator.includes('back from &lt;hospital&gt;'), lang + ': the reason, escaped');
      assert.ok(byOperator.includes(t.ask) && !byOperator.includes(t.self), lang + ': ' + byOperator);
      const byHolder = render(base);
      assert.ok(!byHolder.includes(t.by) && byHolder.includes(t.self) && !byHolder.includes(t.ask), lang + ': ' + byHolder);
      assert.ok(render({ ...base, BY_OPERATOR: undefined, OPERATOR_REASON: undefined }).includes(t.self), lang + ': without the variables (an earlier sender)');
    }
  });

  it('[MTVA5] a local is one identifier that names no global', () => {
    for (const ok of ['USERNAME', 'CODE_MAX_AGE_MINUTES', 'token']) assert.ok(isLocalName(ok), ok);
    for (const bad of ['process', 'globalThis', 'require', 'this', 'locals', 'pug_mixins', 'Buffer', 'URL', 'user.name', 'constructor', 'a.__proto__',
      'a.prototype', 'a[0]', 'a b', '1a', '']) {
      assert.ok(!isLocalName(bad), bad);
    }
  });
});
