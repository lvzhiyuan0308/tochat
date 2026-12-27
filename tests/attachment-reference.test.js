import test from 'node:test';
import assert from 'node:assert/strict';
import { attachmentCode, lookupFiles, parseAttachmentRequest } from '../desktop/src/dsh.js';
import { Store } from '../shared/storage.js';

const transferId = '12345678-abcd-4000-8000-000000000000';
const fileId = 'abcdef123456'.padEnd(64, '0');
const shortCode = 'FABCDEF123456';

function addTransfer(store, { id, peer, sharedId = fileId, inbound = 1, status = 'complete' }) {
  store.run(
    'INSERT INTO transfers(id,peer,number,name,size,inbound,status,file_id,completed_at) VALUES(?,?,?,?,?,?,?,?,?)',
    id, peer, 0, 'example.png', 10, inbound, status, sharedId, Date.now(),
  );
}

test('attachment commands accept shared file IDs and retain legacy attachment codes', () => {
  const legacy = attachmentCode(transferId);
  assert.deepEqual(parseAttachmentRequest(`/file ${shortCode.toLowerCase()},${legacy},${shortCode} 请描述图片`), {
    codes:[shortCode, legacy],
    prompt:'请描述图片',
  });
  assert.deepEqual(parseAttachmentRequest('/file 最近 摘要'), { codes:['最近'], prompt:'摘要' });
  assert.throws(() => parseAttachmentRequest('/file F123 问题'), /附件编号/);
});

test('a shared ID can only reference a completed incoming file from the requesting peer', () => {
  const store = new Store(':memory:');
  try {
    store.peer('phone');
    store.peer('other');
    addTransfer(store, { id:transferId, peer:'phone' });
    addTransfer(store, { id:'other-peer', peer:'other' });
    addTransfer(store, { id:'outgoing', peer:'phone', inbound:0 });
    addTransfer(store, { id:'in-progress', peer:'phone', status:'transferring' });
    for (const code of [shortCode, attachmentCode(transferId), '最近']) {
      assert.equal(lookupFiles(store, 'phone', [code], 0)[0].id, transferId);
    }
    store.run('DELETE FROM transfers WHERE id=?', transferId);
    assert.throws(() => lookupFiles(store, 'phone', [shortCode], 0), /附件.*不存在/);
  } finally {
    store.close();
  }
});

test('a shared ID prefix collision is rejected', () => {
  const store = new Store(':memory:');
  try {
    store.peer('phone');
    addTransfer(store, { id:transferId, peer:'phone' });
    addTransfer(store, { id:'collision', peer:'phone', sharedId:fileId.slice(0, -1)+'1' });
    assert.throws(() => lookupFiles(store, 'phone', [shortCode], 0), /附件.*不存在/);
  } finally {
    store.close();
  }
});
