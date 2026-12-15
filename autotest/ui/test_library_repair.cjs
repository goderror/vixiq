'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '../../web/static/library/library-repair.js'), 'utf8');

async function main() {
  const window = {}, posts = [], messages = [], actions = [];
  const selected = new Set(['71|0', '71|1', '72|0', 'local_1|0']);
  let confirmed = false, respond, refreshes = 0;
  new Function('window', 'confirm', src)(window, () => confirmed);
  const repair = window.VixiqLibraryRepair.create({
    toast: (msg, level) => messages.push({ msg, level }),
    api: async (url, opts) => {
      posts.push({ url, method: opts.method, ...JSON.parse(opts.body) });
      return respond();
    },
    apiErr: r => r.status === 'error' ? r.error : '',
    runWithProgress: async ({ request, onDone, onError }) => {
      const result = await request.run();
      const err = request.validate(result);
      if (err) { onError(new Error(err)); return { error: err }; }
      onDone(result);
      return { result };
    },
    getCheckItems: () => [
      { type: 'corrupt', artwork_id: '72' }, { type: 'missing_file', artwork_id: '73' },
      { type: 'corrupt', artwork_id: '72' }, { type: 'corrupt', artwork_id: 'ext_1' },
    ],
    libSelectedDownloads: () => [{ artwork_id: '71' }, { artwork_id: '72' }],
    librarySelection: { keys: () => [...selected], remove: key => selected.delete(key) },
    syncLibSelUI() {}, refreshCart() { refreshes++; },
    setLastAction: (...args) => actions.push(args),
  });

  await repair.libBatchRepair();
  confirmed = true;
  await repair.repairOneWork('local_1');
  assert.equal(posts.length, 0, '取消和非 Pixiv 作品不得入队');
  const original = [...selected];
  respond = () => ({ status: 'error', error: '队列不可用' });
  assert.equal(await repair.libBatchRepair(), false);
  assert.deepEqual([...selected], original);
  assert.equal(refreshes, 0);
  assert.match(messages.at(-1).msg, /队列不可用/);

  const skipped = [{ artwork_id: '72', code: 'backup_failed', reason: '模拟备份失败' }];
  respond = () => ({ status: 'ok', added: 0, skipped });
  await repair.chkRepairGroup('corrupt');
  assert.deepEqual(posts.at(-1), { url: '/api/cart/repair', method: 'POST', ids: ['72'] });
  assert.equal(messages.at(-1).level, 'err');
  assert.match(messages.at(-1).msg, /72.*模拟备份失败/);
  assert.equal(actions.length, 0);
  assert.deepEqual([...selected], original);

  respond = () => {
    selected.add('71|2');
    selected.add('74|0');
    return { status: 'ok', added: 1, backed_up: 2, skipped };
  };
  assert.equal(await repair.libBatchRepair(), true);
  assert.deepEqual(posts.at(-1).ids, ['71', '72']);
  assert.deepEqual([...selected], ['72|0', 'local_1|0', '71|2', '74|0']);
  assert.equal(actions.length, 1);
  assert.equal(refreshes, 2);
  assert.equal(messages.at(-1).level, 'info');

  respond = () => ({ status: 'ok', added: 3, skipped: [] });
  await repair.repairWorks(['1', 1, '2', 'x', '3', null, undefined, '2']);
  assert.deepEqual(posts.at(-1).ids, ['1', '2', '3']);
  assert.equal(messages.at(-1).level, 'ok');
  console.log('NODE OK');
}

main().catch(e => { console.error(e); process.exitCode = 1; });
