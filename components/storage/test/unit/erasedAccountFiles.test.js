/**
 * @license
 * Copyright (C) Pryv https://pryv.com
 * This file is part of Pryv.io and released under BSD-Clause-3 License
 * Refer to LICENSE file
 */

/**
 * The erased-account check every file engine runs before it stores a file
 * (`userLocalDirectory.refuseErasedAccount`), and the configured file engine
 * refusing a late upload: an upload in flight during an erasure must not land
 * after the account's files were purged.
 */

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const assert = require('node:assert');
const cuid = require('cuid');
const { Readable } = require('node:stream');
const storage = require('storage');
const { getEventFiles } = require('storage/src/eventFiles/getEventFiles.ts');

describe('[ERAF] erased-account check of the file engines', function () {
  const userLocalDirectory = storage.userLocalDirectory;
  let index, eventFiles;
  const ids = [];

  const newId = () => { const id = cuid(); ids.push(id); return id; };
  const refused = (err) => err.code === 'USER_ERASED';

  before(async function () {
    await userLocalDirectory.init();
    index = await storage.getUsersLocalIndex();
    eventFiles = await getEventFiles();
  });

  after(async function () {
    for (const id of ids) {
      userLocalDirectory.forgetErasedTestOnly(id);
      await index.deleteById(id);
      await eventFiles.removeAllForUser(id);
    }
  });

  it('[ERAF1] an account never erased passes', async function () {
    await userLocalDirectory.refuseErasedAccount(newId());
  });

  it('[ERAF2] an account erased here and not indexed is refused; the file engine stores nothing for it', async function () {
    const id = newId();
    await userLocalDirectory.deleteUserDirectory(id, [], { erased: true });
    await assert.rejects(userLocalDirectory.refuseErasedAccount(id), refused);
    await assert.rejects(eventFiles.saveAttachmentFromStream(Readable.from([Buffer.from('late')]), id, 'erafevent'), refused);
    assert.strictEqual(await eventFiles.getFileStorageInfos(id), 0);
  });

  it('[ERAF3] an erased id indexed again (a restore, possibly by another process) passes, though this process still holds the mark', async function () {
    const id = newId();
    await index.addUser('eraf' + cuid().slice(-8), id);
    await userLocalDirectory.deleteUserDirectory(id, [], { erased: true }); // the mark, as a process that ran the erasure holds it
    assert.strictEqual(userLocalDirectory.isErased(id), true);
    await userLocalDirectory.refuseErasedAccount(id);
  });

  it('[ERAF4] an erasure started: passes while indexed, refused once the index entry is gone, passes again once indexed again (a restore); the directory can still be created', async function () {
    const id = newId();
    const username = 'eraf' + cuid().slice(-8);
    await index.addUser(username, id);
    userLocalDirectory.markErasing(id);
    await userLocalDirectory.refuseErasedAccount(id);
    await index.deleteById(id);
    await assert.rejects(userLocalDirectory.refuseErasedAccount(id), refused);
    await assert.rejects(eventFiles.saveAttachmentFromStream(Readable.from([Buffer.from('late')]), id, 'erafevent'), refused);
    assert.strictEqual(await eventFiles.getFileStorageInfos(id), 0);
    await userLocalDirectory.ensureUserDirectory(id); // the erasure's own steps still open the account's files
    await index.addUser(username, id);
    await userLocalDirectory.unmarkErased(id);
    await userLocalDirectory.refuseErasedAccount(id);
    await userLocalDirectory.deleteUserDirectory(id);
  });

  it('[ERAF5] an erasure started and withdrawn before the account\'s removal: the account stays indexed, its uploads pass', async function () {
    const id = newId();
    const username = 'eraf' + cuid().slice(-8);
    await index.addUser(username, id);
    userLocalDirectory.markErasing(id);
    // withdrawn: the account is never removed from the index
    await userLocalDirectory.refuseErasedAccount(id);
    const fileId = await eventFiles.saveAttachmentFromStream(Readable.from([Buffer.from('still the account\'s')]), id, 'erafevent');
    assert.ok(fileId != null);
    assert.ok(await eventFiles.getFileStorageInfos(id) > 0);
    await eventFiles.removeAllForUser(id);
    await index.deleteById(id);
    userLocalDirectory.forgetErasedTestOnly(id);
  });

  it('[ERAF6] the mark of an erasure started holds while other erasures start, up to the bound of marks kept: a mark then evicted no longer refuses', async function () {
    // The marks are told to the other workers: not 10 000 times here.
    const emit = require('sinon').stub(require('messages').pubsub.cache, 'emit');
    try {
      const id = newId();
      userLocalDirectory.markErasing(id);
      for (let i = 0; i < 100; i++) userLocalDirectory.markErasing(newId());
      await assert.rejects(userLocalDirectory.refuseErasedAccount(id), refused, 'held among the latest marks');
      for (let i = 0; i < 10000; i++) userLocalDirectory.markErasing(newId());
      await userLocalDirectory.refuseErasedAccount(id); // evicted: the bound of 10 000 marks
    } finally {
      emit.restore();
      userLocalDirectory.clearErasedTestOnly();
    }
  });
});
