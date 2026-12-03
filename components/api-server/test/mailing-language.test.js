/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

/**
 * The language a mail is sent in comes from account data and is a path
 * segment of the mail-service URL: anything but a language tag is replaced
 * by the default language.
 */

const assert = require('node:assert');
const nock = require('nock');
const { useNock } = require('test-helpers/src/nockScope.ts');
const { sendmail, mailLanguage } = require('api-server/src/methods/helpers/mailing.ts');

describe('[MLNG] mail language', function () {
  useNock();

  it('[MLNG1] a language tag is kept, anything else becomes the default', function () {
    for (const lang of ['en', 'fr', 'pt-BR', 'zh-Hant']) assert.strictEqual(mailLanguage(lang, 'de'), lang);
    for (const lang of ['../x', '..', 'en/../../admin', 'en?x=1', '', undefined, 7, 'a'.repeat(9)]) {
      assert.strictEqual(mailLanguage(lang, 'de'), 'de', JSON.stringify(lang));
    }
    assert.strictEqual(mailLanguage('../x'), 'en');
    assert.strictEqual(mailLanguage('../x', '../y'), 'en');
  });

  it('[MLNG2] a crafted language cannot move the mail-service request to another path', async function () {
    const paths = [];
    nock('https://mail.example.test').post(/.*/).times(2).reply(200, (uri) => { paths.push(uri); return {}; });
    const settings = { method: 'microservice', url: 'https://mail.example.test/sendmail/', key: 'k', defaultLang: 'en' };
    for (const lang of ['../../admin/x?y=', 'fr']) {
      await new Promise((resolve, reject) => sendmail(settings, 'reset-password', { email: 'a@example.com', name: 'a', type: 'to' }, {}, lang,
        (err) => (err != null ? reject(err) : resolve())));
    }
    assert.deepStrictEqual(paths, ['/sendmail/reset-password/en', '/sendmail/reset-password/fr']);
  });
});
