/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/* global initTests, initCore, coreRequest, getNewFixture, assert, cuid */

/**
 * [EGMR] events.get reads the account store and the local store together
 * (merged in memory) when the access holds an account permission: the events
 * of that path are shown to the reader as on the streamed path.
 */
describe('[EGMR] events.get: the merged account and local read applies the reader rules', function () {
  let fixtures, username, token, chatId;
  const STORED_SENT_BY = { username: 'egmr-member', host: 'egmr.example', disclosure: 'none' };

  before(async function () {
    await initTests();
    await initCore();
    fixtures = getNewFixture();
    username = cuid();
    const user = await fixtures.user(username);
    await user.stream({ id: 'egmr-chat', name: 'Chat' });
    chatId = cuid();
    await user.event({ id: chatId, streamIds: ['egmr-chat'], type: 'message/chat-cmc', content: { content: 'Results are in.', sentBy: STORED_SENT_BY } });
    token = cuid();
    // A counterparty access of a group (as the CMC plugin mints it), that also
    // holds a read permission on the account.
    await user.access({
      type: 'shared',
      token,
      name: 'egmr-counterparty',
      permissions: [{ streamId: 'egmr-chat', level: 'read' }, { streamId: ':_system:account', level: 'read' }],
      clientData: { cmc: { role: 'counterparty', appCode: 'egmr' } }
    });
  });

  after(async function () {
    await fixtures.clean();
  });

  function chatOf (res) {
    assert.strictEqual(res.status, 200, JSON.stringify(res.body));
    const chat = (res.body.events || []).find((e) => e.id === chatId);
    assert.ok(chat != null, 'the chat is read: ' + JSON.stringify(res.body));
    return chat;
  }

  it('[EGMR1] streamed path (the chat stream only): the member account is not shown', async function () {
    const chat = chatOf(await coreRequest.get(`/${username}/events`).set('Authorization', token).query({ streams: JSON.stringify(['egmr-chat']) }));
    assert.strictEqual('sentBy' in chat.content, false, JSON.stringify(chat.content));
  });

  it('[EGMR2] merged path (every readable stream, the account included): the member account is not shown either', async function () {
    const res = await coreRequest.get(`/${username}/events`).set('Authorization', token);
    const chat = chatOf(res);
    assert.strictEqual('sentBy' in chat.content, false, JSON.stringify(chat.content));
    assert.ok(res.body.events.some((e) => (e.streamIds || []).some((s) => s.startsWith(':_system:'))), 'account events are read too (merged path): ' + JSON.stringify(res.body.events.map((e) => e.streamIds)));
  });
});
