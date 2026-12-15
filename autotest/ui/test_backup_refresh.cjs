// 仅在内存中运行真实页面工厂，模拟网络、计时器与页面节点。
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const noop = () => {};
const tick = () => new Promise(resolve => setImmediate(resolve));

function load(file) {
  const window = {}, listeners = {};
  const document = { addEventListener(type, fn) {
    assert.ok(!listeners[type]);
    listeners[type] = fn;
  } };
  const source = fs.readFileSync(path.join(__dirname, '../../web/static', file), 'utf8');
  vm.runInNewContext(source, { window, document, confirm: () => true, setTimeout: fn => queueMicrotask(fn), clearTimeout: noop,
    performance: { now: () => Date.now() } });
  return { create: Object.values(window)[0].create,
    click: dataset => listeners.click({ target: { closest: () => ({ dataset }) } }) };
}

async function checkBackup() {
  const { create, click } = load('library/backup-center.js');
  const db = {}, img = {}, modal = { style: { display: 'flex' } };
  const nodes = { '#dbk-db-section': db, '#dbk-img-section': img, '#lib-modal': modal };
  const reads = [];
  let safe = true, preview;
  const center = create({
    $: key => nodes[key], fmtSize: String, esc: v => String(v).replaceAll('"', '&quot;'),
    getSafemode: () => safe, safeThumb: url => safe ? 'MASK' : url,
    openLibModal: (_, html) => { preview = html; },
    api: url => new Promise(resolve => reads.push({ url, resolve })),
  });
  center.bind();
  center.bind();
  const initial = center.openBackupCenter();
  const fresh = center.refreshBackups();
  assert.deepEqual(reads.map(x => x.url), ['/api/library/db-backups', '/api/library/backups', '/api/library/db-backups']);
  reads[2].resolve({ items: [{ name: 'new".zip' }] });
  await fresh;
  reads[0].resolve({ items: [{ name: 'old.zip' }] });
  reads[1].resolve({ items: [{ rel: "a'b.bak", orig_rel: 'b.png', is_r18: 1 }] });
  await initial;
  assert.match(db.innerHTML, /new&quot;.zip/);
  assert.doesNotMatch(db.innerHTML, /old.zip/);
  assert.doesNotMatch(img.innerHTML + db.innerHTML, /onclick/);
  assert.match(img.innerHTML, /data-index="0"/);
  click({ backupAction: 'compareBackup', index: '0' });
  assert.doesNotMatch(preview, /\/api\/library\/backup-img/);
  assert.match(preview, /安全模式/);
  safe = false;
  click({ backupAction: 'compareBackup', index: '0' });
  assert.match(preview, /\/api\/library\/backup-img/);
  assert.doesNotMatch(preview, /安全模式/);
}

async function checkResume() {
  const { create, click } = load('library/backup-center.js');
  let starts = 0, reads = 0;
  const messages = [];
  const center = create({
    $: noop, toast: (_, type) => messages.push(type),
    api: async (url, options) => {
      if (options?.method === 'POST') {
        starts++;
        return { status: 'ok', job_id: 'j' };
      }
      if (url.endsWith('/job/j')) {
        if (++reads <= 7) throw new Error('offline');
        return { status: 'ok', job: { state: 'ok', result: { name: 'a.zip' } } };
      }
      return { items: [] };
    },
  });
  center.bind();
  await click({ backupAction: 'doBackup' });
  assert.equal(reads, 7);
  assert.ok(!messages.includes('ok'));
  await click({ backupAction: 'bkResumeJob', value: 'backup' });
  await tick();
  assert.equal(reads, 8);
  assert.equal(starts, 1);
  assert.deepEqual(messages, ['ok']);
}


async function checkRestore() {
  const { create, click } = load('library/backup-center.js');
  const posted = [], actions = {};
  let reads = 0, refreshed = 0;
  const center = create({
    $: id => ({ '#db-accept-loss': { checked: true }, '#dbk-restore-actions': actions })[id],
    esc: String, toast: noop, loadLibrary: () => refreshed++, loadStats: noop, loadLibFacets: noop,
    api: async (url, options) => {
      if (options?.method === 'POST') {
        posted.push(JSON.parse(options.body));
        return { status: 'ok', job_id: 'r' };
      }
      assert.equal(url, '/api/library/db-backup/job/r');
      if (++reads <= 7) throw new Error('offline');
      return { status: 'ok', job: { state: 'ok', result: { snapshot: 'before.zip' } } };
    },
  });
  center.bind();
  const name = "A'B & C.zip";
  await click({ backupAction: 'restoreDbBackup', value: name, loss: 'true', token: 'preview' });
  assert.match(actions.innerHTML, /bkResumeJob/);
  assert.equal(refreshed, 0);
  await click({ backupAction: 'bkResumeJob', value: 'restore' });
  assert.equal(refreshed, 1);
  assert.match(actions.innerHTML, /before\.zip/);
  assert.deepEqual(posted, [{ action: 'restore', name, confirm_accept_loss: true, preview_token: 'preview' }]);
}


async function checkRefresh() {
  const tasks = load('system/refresh-jobs.js');
  const calls = [];
  const deps = { $: noop, loadStats: noop, loadTrashBadge: noop, isTabActive: noop,
    paintSmartRefresh: noop, flushPending: noop, _refreshTidyHint: () => 0, apiErr: r => r.error };
  const jobs = tasks.create({ ...deps, api: async (_, opts) => {
    const id = JSON.parse(opts.body).ids[0];
    calls.push(id);
    return id === '2' && calls.length === 2 ? { error: 'failed' } : {};
  } });
  jobs.bind();
  jobs.bind();
  const act = { scope: 'work', ids: ['1','2'] };
  const key = jobs.keyFor(act);
  assert.equal(key, jobs.keyFor({ scope: 'work', ids: ['2','1'] }));
  await Promise.all([jobs.runRefreshJob(key, act), jobs.runRefreshJob(key, act)]);
  assert.deepEqual(calls, ['1','2']);
  tasks.click({ refreshAction: 'retry' });
  await tick();
  assert.deepEqual(calls, ['1','2','2']);
  let run, launched;
  const btn = { dataset: {}, classList: { toggle: noop, add: noop, remove: noop },
    addEventListener(_, fn) { assert.ok(!run); run = fn; }, setAttribute: noop, removeAttribute: noop };
  const smart = load('system/smart-refresh.js').create({ ...deps, $: () => btn,
    createEvents: () => ({ pendingScopes: () => [] }), toast: noop, jobsManager: jobs,
    runRefreshJob(k) { launched = k; return new Promise(noop); } });
  smart.bind();
  smart.bind();
  smart.setLastAction('author', [42], '作者');
  run();
  await tick();
  assert.equal(launched, 'author:42');
}

checkBackup().then(checkResume).then(checkRestore).then(checkRefresh).then(() => console.log('NODE OK')).catch(err => {
  console.error(err);
  process.exitCode = 1;
});
