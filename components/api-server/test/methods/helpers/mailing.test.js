/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const nock = require('nock');
const { useNock } = require('test-helpers/src/nockScope.ts');
const mailing = require('../../../src/methods/helpers/mailing.ts');

describe('[MAIL] Mailing helper methods', () => {
  useNock();

  const template = 'welcome';
  const recipient = {
    name: 'bob',
    email: 'bobo@test.com',
    type: 'to'
  };
  const lang = 'en';
  const substitutions = {
    name: recipient.name,
    email: recipient.email
  };

  it('[HGVD] should throw an error if mailing method is invalid', () => {
    const emailSettings = {
      method: 'invalid',
      url: 'https://127.0.0.1:9000/sendmail',
      key: 'v3ryStrongK3y'
    };

    mailing.sendmail(emailSettings, template, recipient, substitutions, lang, (err) => {
      assert.ok(err != null);
    });
  });

  it('[OKQ2] should throw an error if mailing method is missing', () => {
    const emailSettings = {
      url: 'https://127.0.0.1:9000/sendmail',
      key: 'v3ryStrongK3y'
    };

    mailing.sendmail(emailSettings, template, recipient, substitutions, lang, (err) => {
      assert.ok(err != null);
    });
  });

  describe('[ML01] using Mandrill', () => {
    const baseURL = 'https://mandrillapp.local';
    const path = '/messages/send';
    const emailSettings = {
      method: 'mandrill',
      url: baseURL + path,
      key: 'v3ryStrongK3y'
    };

    describe('[ML02] validating request body', () => {
      let requestBody;
      before((done) => {
        nock(baseURL)
          .post(path)
          .reply(200, (uri, req) => {
            requestBody = req;
          });
        mailing.sendmail(emailSettings, template, recipient, substitutions, lang, done);
      });

      it('[GU60] should not be empty', () => {
        assert.ok(requestBody != null);
      });

      it('[8JJU] should contain a valid auth key', () => {
        assert.strictEqual(requestBody.key, emailSettings.key);
      });

      it('[G906] should contain a valid recipient', () => {
        assert.deepStrictEqual(requestBody.message.to, [recipient]);
      });

      it('[KBE0] should contain a valid substitution of variables', () => {
        assert.deepStrictEqual(requestBody.message.global_merge_vars, [
          { name: 'name', content: recipient.name },
          { name: 'email', content: recipient.email }
        ]);
      });

      it('[2ABY] should contain valid tags', () => {
        assert.deepStrictEqual(requestBody.message.tags, [template]);
      });
    });
  });

  describe('[ML03] using Microservice', () => {
    const baseURL = 'https://127.0.0.1:9000/sendmail/';
    const path = '/' + template + '/' + lang;
    const emailSettings = {
      method: 'microservice',
      url: baseURL,
      key: 'v3ryStrongK3y'
    };

    describe('[ML04] validating request body', () => {
      let requestBody;
      before((done) => {
        nock(baseURL)
          .post(path)
          .reply(200, (uri, req) => {
            requestBody = req;
          });
        mailing.sendmail(emailSettings, template, recipient, substitutions, lang, done);
      });

      it('[LHCB] should not be empty', () => {
        assert.ok(requestBody != null);
      });

      it('[9UEU] should contain a valid auth key', () => {
        assert.strictEqual(requestBody.key, emailSettings.key);
      });

      it('[1Y6K] should contain a valid recipient', () => {
        assert.strictEqual(requestBody.to.name, recipient.name);
        assert.strictEqual(requestBody.to.email, recipient.email);
      });

      it('[UT8M] should contain a valid substitution of variables', () => {
        assert.deepStrictEqual(requestBody.substitutions, substitutions);
      });
    });
  });

  describe('[ML06] mail-service failures do not leak internal detail to the client', () => {
    const baseURL = 'https://mail.internal.example.com';
    const path = '/' + template + '/' + lang;
    const emailSettings = {
      method: 'microservice',
      url: baseURL + '/',
      key: 'v3ryStrongK3y'
    };

    function assertGenericError (err, leakedFragments) {
      assert.ok(err != null, 'expected an error');
      const msg = err.message || String(err);
      assert.match(msg, /Sending email failed\. Please try again later or contact support\./);
      for (const fragment of ['mail.internal.example.com', ...leakedFragments]) {
        assert.ok(!msg.includes(fragment), `client-facing message must not contain "${fragment}", got: ${msg}`);
      }
    }

    it('[MLE1] upstream error payload is not forwarded', (done) => {
      nock(baseURL).post(path).reply(401, { error: 'Invalid API key for provider acme-mail' });
      mailing.sendmail(emailSettings, template, recipient, substitutions, lang, (err) => {
        assertGenericError(err, ['Invalid API key', 'acme-mail']);
        done();
      });
    });

    it('[MLE2] upstream HTTP status is not forwarded on bodyless failures', (done) => {
      nock(baseURL).post(path).reply(503);
      mailing.sendmail(emailSettings, template, recipient, substitutions, lang, (err) => {
        assertGenericError(err, ['503', 'HTTP']);
        done();
      });
    });

    it('[MLE3] transport-level failure detail is not forwarded', (done) => {
      nock(baseURL).post(path).replyWithError({ message: 'connect ECONNREFUSED 10.0.0.7:8080', code: 'ECONNREFUSED' });
      mailing.sendmail(emailSettings, template, recipient, substitutions, lang, (err) => {
        assertGenericError(err, ['ECONNREFUSED', '10.0.0.7']);
        done();
      });
    });
  });

  describe('[MLTO] an HTTP send without an answer ends as a logged failure', () => {
    let savedTimeout;
    before(() => {
      savedTimeout = mailing._internal.httpTimeoutMs;
      mailing._internal.httpTimeoutMs = 150;
    });
    after(() => {
      mailing._internal.httpTimeoutMs = savedTimeout;
    });
    // The delayed reply of an aborted request must never fire in a later test.
    afterEach(() => {
      nock.abortPendingRequests();
      nock.cleanAll();
    });

    it('[MLTO0] the ceiling is bounded by default', () => {
      assert.ok(Number.isFinite(savedTimeout) && savedTimeout > 0 && savedTimeout <= 60 * 1000, 'got ' + savedTimeout);
    });

    for (const [code, method, baseURL, path] of [
      ['MLTO1', 'mandrill', 'https://mandrillapp-timeout.local', '/messages/send'],
      ['MLTO2', 'microservice', 'https://mail-timeout.internal.example.com', '/' + template + '/' + lang]
    ]) {
      it(`[${code}] ${method}: a service that does not answer fails the send within the ceiling`, (done) => {
        nock(baseURL).post(path).delay(5000).reply(200, {});
        const url = method === 'mandrill' ? baseURL + path : baseURL + '/';
        const started = Date.now();
        mailing.sendmail({ method, url, key: 'k' }, template, recipient, substitutions, lang, (err, res) => {
          try {
            const elapsed = Date.now() - started;
            assert.ok(err != null, 'expected a failure, got ' + JSON.stringify(res));
            assert.match(err.message, /Sending email failed\. Please try again later or contact support\./);
            assert.strictEqual(mailing.isLoggedMailFailure(err), true);
            assert.ok(elapsed < 3000, 'ended after ' + elapsed + ' ms');
            done();
          } catch (e) { done(e); }
        });
      });
    }
  });

  describe('[MLRJ] telling a refused recipient from a deferred one and from a transport failure', () => {
    function smtpError (code, command, responseCode) {
      return Object.assign(new Error('failed'), { code, command }, responseCode != null ? { responseCode } : {});
    }

    it('[MLRJ1] a RCPT TO refused with a 5xx reply is a rejected recipient', () => {
      assert.strictEqual(mailing.recipientRefusal(smtpError('EENVELOPE', 'RCPT TO', 550)), 'rejected');
      assert.strictEqual(mailing.recipientRefusal(smtpError('EENVELOPE', 'RCPT TO', 553)), 'rejected');
      assert.strictEqual(mailing.recipientRefusal(smtpError('EENVELOPE', 'RCPT TO')), 'rejected', 'no reply code reads as rejected');
    });

    it('[MLRJ4] a RCPT TO refused with a 4xx reply (greylisting 450, mailbox full 452) is a deferred recipient', () => {
      assert.strictEqual(mailing.recipientRefusal(smtpError('EENVELOPE', 'RCPT TO', 450)), 'deferred');
      assert.strictEqual(mailing.recipientRefusal(smtpError('EENVELOPE', 'RCPT TO', 452)), 'deferred');
    });

    it('[MLRJ2] a refused sender, a refused DATA or a connection failure is neither', () => {
      assert.strictEqual(mailing.recipientRefusal(smtpError('EENVELOPE', 'MAIL FROM', 550)), null);
      assert.strictEqual(mailing.recipientRefusal(smtpError('EENVELOPE', 'DATA', 450)), null);
      assert.strictEqual(mailing.recipientRefusal(smtpError('ECONNECTION', 'CONN')), null);
      assert.strictEqual(mailing.recipientRefusal(smtpError('EAUTH', 'AUTH PLAIN', 535)), null);
      assert.strictEqual(mailing.recipientRefusal(null), null);
    });

    it('[MLRJ3] every failure sendmail reports is marked as already logged', (done) => {
      mailing.sendmail({ method: 'invalid' }, template, recipient, substitutions, lang, (err) => {
        try {
          assert.ok(err != null);
          assert.strictEqual(mailing.isLoggedMailFailure(err), true);
          assert.strictEqual(mailing.isLoggedMailFailure(new Error('other')), false);
          assert.ok(!Object.keys(err).some((k) => /logged/i.test(k)), 'the mark is not an enumerable field');
          done();
        } catch (e) { done(e); }
      });
    });
  });

  it('[ML07] in-process with no SMTP host: the send is skipped, without error', (done) => {
    const mail = require('mail');
    mail.close().then(() => {
      mailing.sendmail({ method: 'in-process', smtp: { host: '' } }, template, recipient, substitutions, lang, (err, res) => {
        try {
          assert.strictEqual(err, null);
          assert.strictEqual(res, null);
          assert.strictEqual(mail.isActive(), false);
          done();
        } catch (e) { done(e); }
      });
    }, done);
  });

  describe('[ML05] using in-process', () => {
    const inProcessTemplate = 'welcome-email';
    const mail = require('mail');
    const STUB_TEMPLATES = [
      { type: inProcessTemplate, lang: 'en', part: 'subject', pug: '| Welcome' },
      { type: inProcessTemplate, lang: 'en', part: 'html', pug: 'p Welcome, #{name}. Email: #{email}.' }
    ];
    const emailSettings = {
      method: 'in-process',
      // Pre-initialising the `mail` façade below means sendmail() sees
      // isActive()=true and skips the lazy storages.platformDB lookup, so
      // these fields aren't consulted on this path — but they're what a
      // real operator would set in services.email in override-config.yml.
      smtp: { jsonTransport: true },
      from: { name: 'Pryv Test', address: 'test@example.com' },
      defaultLang: 'en'
    };

    before(async () => {
      await mail.init({
        getAllMailTemplates: async () => STUB_TEMPLATES,
        smtp: emailSettings.smtp,
        from: emailSettings.from,
        defaultLang: emailSettings.defaultLang
      });
    });

    after(async () => {
      await mail.close();
    });

    it('[MLIP1] send() routes through the mail façade without hitting any HTTP endpoint', (done) => {
      mailing.sendmail(emailSettings, inProcessTemplate, recipient, substitutions, lang, (err, res) => {
        if (err) return done(err);
        assert.ok(res && res.sent === true, 'façade should report sent:true');
        // jsonTransport returns the envelope in res.result.message as JSON.
        const envelope = JSON.parse(res.result.message);
        assert.strictEqual(envelope.subject, 'Welcome');
        assert.ok(envelope.html.includes('Welcome, ' + recipient.name), 'Pug html should interpolate the recipient name');
        assert.ok(envelope.html.includes('Email: ' + recipient.email), 'Pug html should interpolate the recipient email');
        done();
      });
    });

    it('[MLIP2] surfaces a clean error when the template is not found', (done) => {
      mailing.sendmail(emailSettings, 'does-not-exist', recipient, substitutions, lang, (err) => {
        try {
          assert.ok(err, 'expected an error for missing template');
          assert.match(err.message || String(err), /no template found for does-not-exist\/en/);
          assert.strictEqual(mailing.isTemplateMissing(err), true, 'told apart from a transport failure');
          assert.strictEqual(mailing.isRecipientRejected(err), false);
          done();
        } catch (e) { done(e); }
      });
    });
  });
});
