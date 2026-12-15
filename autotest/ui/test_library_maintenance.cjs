'use strict';
// 精简隔离回归: 只读三个静态模块源码注入假 window/document/api, 不访问真实数据与网络。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB_STATIC = path.resolve(__dirname, '..', '..', 'web', 'static');
const read = (name) => fs.readFileSync(path.join(WEB_STATIC, name), 'utf8');

function loadGlobal(file, window, document, confirm) {
  new Function('window', 'document', 'confirm', read(file))(window, document, confirm);
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

// 假 DOM: 只记录 openLibModal 写进来的标题/内容与显示状态, 不做真实渲染。
function makeDom({ modalHidden = false } = {}) {
  const bar = { style: {}, innerHTML: '', classList: { contains: () => true } };
  const modal = {
    style: { display: modalHidden ? 'none' : '' },
    dataset: {}, innerHTML: '', _title: '', _html: '',
  };
  const nodes = new Map();
  const document = {
    getElementById: (id) => nodes.get(id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const $ = (sel) => (sel === '#lib-health-hint' ? bar : sel === '#lib-modal' ? modal : sel === '#tab-library' ? { classList: { contains: (name) => name === 'active' } } : null);
  return { $, document, bar, modal, nodes };
}

function makeOpModalState(dom) {
  const state = { seq: 0, owner: '' };
  const openLibModal = (title, html) => {
    state.seq += 1;
    dom.modal.style.display = '';
    dom.modal.innerHTML = html;
    dom.modal._title = title;
    dom.modal._html = html;
    if (String(html || '').includes('imp-scan-progress')) {
      dom.nodes.set('imp-scan-progress', { id: 'imp-scan-progress' });
    } else {
      dom.nodes.delete('imp-scan-progress');
    }
  };
  const closeLibModal = () => {
    dom.modal.style.display = 'none';
    dom.nodes.delete('imp-scan-progress');
  };
  const opClaimModal = (owner) => { state.owner = owner; dom.modal.dataset.opOwner = owner; };
  const opModalSeq = () => state.seq;
  const opModalSame = (seq) => state.seq === seq;
  const opModalMatches = (owner) => state.owner === owner;
  return { state, openLibModal, closeLibModal, opClaimModal, opModalSeq, opModalSame, opModalMatches };
}

// ===== 1. library-sync.js =====
const IDLE_HTML = '<div class="hint">当前没有这类问题。</div>';
function makeSync(apiImpl) {
  const dom = makeDom();
  const calls = { toast: [], loadLibrary: 0, openMissingCleanup: 0, openNormalizePreview: 0 };
  const window = {};
  loadGlobal('library/library-sync.js', window, dom.document, () => true);
  const mod = window.VixiqLibrarySync.create({
    $: dom.$,
    api: apiImpl,
    apiErr: (h) => (h && h.error) || '',
    toast: (msg, kind) => calls.toast.push({ msg, kind }),
    esc: (s) => String(s == null ? '' : s),
    loadLibrary: () => { calls.loadLibrary += 1; },
    loadStats: () => {}, loadLibFacets: () => {},
    getCheckRunning: () => false,
    getLastCheckReport: () => null,
    getCheckStatus: () => ({}),
    checkStepTitle: () => '',
    openLibModal: () => {}, closeLibModal: () => {},
    runRefreshJob: () => {}, startLibraryCheck: () => {},
    showSelfCheckReport: () => {}, openCheckReport: () => {},
    openNormalizePreview: () => { calls.openNormalizePreview += 1; },
    openMissingCleanup: () => { calls.openMissingCleanup += 1; },
    openTidyPreview: () => {}, libFocusArtwork: () => {},
  });
  return { mod, dom, calls };
}

// 定时请求晚于全量返回 → 不得覆盖全量结果
async function casePeriodicLate() {
  const full = deferred();
  const periodic = deferred();
  const { mod, calls } = makeSync((url) => (url.includes('periodic=1') ? periodic.promise : full.promise));
  const perCall = mod.libSync(false, true);
  await tick(0);
  const fullCall = mod.libSync();
  await tick(0);
  full.resolve({ scanned_images: 7, missing_ids: [], empty_dirs: [], corrupt_files: [], pending: [], conflicts: [], normalize_pending: [] });
  await fullCall;
  periodic.resolve({ scanned_images: 99, missing_ids: [1, 2, 3], empty_dirs: [], corrupt_files: [], pending: [], conflicts: [], normalize_pending: [] });
  await perCall;
  assert.equal(calls.toast.some(t => String(t.msg || '').includes('扫描 7 图')), true, '全量结果应保留');
  assert.equal(calls.toast.some(t => String(t.msg || '').includes('扫描 99 图')), false, '迟到定时结果不得覆盖');
  assert.equal(calls.toast.some(t => String(t.msg || '').includes('文件缺失')), false, '迟到的缺失不得进入健康提示');
  assert.equal(mod.getSyncResult().scanned_images, 7);
}

// 全量在途 → 定时同步直接跳过, 不发请求
async function caseFullInFlightSkipsPeriodic() {
  const full = deferred();
  const urls = [];
  const { mod } = makeSync((url) => { urls.push(url); return url.includes('periodic=1') ? Promise.resolve({ scanned_images: 5 }) : full.promise; });
  const fullCall = mod.requestDiskSync(false);
  const skipped = await mod.libSync(false, true);
  assert.equal(skipped, null, '全量在途时定时同步应返回 null');
  assert.deepEqual(urls, ['/api/library/sync'], '不得额外发出定时同步请求');
  full.resolve({ scanned_images: 5, missing_ids: [], empty_dirs: [], corrupt_files: [], pending: [], conflicts: [], normalize_pending: [] });
  await fullCall;
}

// 离线错误: 保留旧健康快照, 显示不可用且不触发缺失清理
async function caseOfflineKeepsSnapshot() {
  let offline = false;
  const { mod, dom, calls } = makeSync(async () => (offline
    ? { root_available: false, error: '磁盘未连接' }
    : { scanned_images: 4, missing_ids: [11], empty_dirs: [], corrupt_files: [], pending: [], conflicts: [], normalize_pending: [] }));
  await mod.libSync();
  assert.equal(mod.getSyncResult().scanned_images, 4);
  assert.equal(dom.bar.innerHTML.includes('清理缺失'), true);
  const cleanupBefore = calls.openMissingCleanup;
  offline = true;
  const r = await mod.libSync();
  assert.equal(r.root_available, false, '离线响应应直接返回');
  assert.equal(mod.getSyncResult().scanned_images, 4, '旧健康快照必须保留');
  assert.equal(dom.bar.innerHTML.includes('磁盘未连接'), true, '应显示不可用');
  assert.equal(dom.bar.innerHTML.includes('清理缺失'), false, '不可用时不得给出清理入口');
  assert.equal(calls.openMissingCleanup, cleanupBefore, '不得触发清理');
  assert.equal(dom.bar.innerHTML.includes(IDLE_HTML), false);
}

// 定时轻量对账: 真实工厂 + 模拟 setInterval, 不真正启动计时器
function makeBindSync({ active = true } = {}) {
  const dom = makeDom();
  const calls = { api: [], loadStats: 0, intervals: [], loadLibrary: 0 };
  const inter = [];
  const window = {};
  new Function('window', 'document', 'confirm', 'setInterval', read('library/library-sync.js'))(window, dom.document, () => true, (fn, ms) => {
    const handle = { fn, ms, cleared: false };
    inter.push(handle); calls.intervals.push(handle); return handle;
  });
  const mod = window.VixiqLibrarySync.create({
    $: (sel) => {
      if (sel === '#tab-library') return { classList: { contains: (name) => name === 'active' && active } };
      if (sel === '#lib-sync-btn') return { addEventListener: () => {} };
      return sel === '#lib-health-hint' ? dom.$('#lib-health-hint') : null;
    },
    api: (url, opts) => { calls.api.push({ url, opts }); return Promise.resolve({ scanned_images: 1, missing_ids: [], empty_dirs: [], corrupt_files: [], pending: [], conflicts: [], normalize_pending: [] }); },
    apiErr: (h) => (h && h.error) || '',
    toast: () => {}, esc: (s) => String(s == null ? '' : s),
    loadLibrary: () => { calls.loadLibrary += 1; }, loadStats: () => { calls.loadStats += 1; },
    loadLibFacets: () => {}, getCheckRunning: () => false,
    getLastCheckReport: () => null, getCheckStatus: () => ({}), checkStepTitle: () => '',
    openLibModal: () => {}, closeLibModal: () => {},
    runRefreshJob: () => {}, startLibraryCheck: () => {},
    showSelfCheckReport: () => {}, openCheckReport: () => {},
    openNormalizePreview: () => {}, openMissingCleanup: () => {},
    openTidyPreview: () => {}, libFocusArtwork: () => {},
  });
  return { mod, dom, calls, inter };
}

// bind 连续两次只有一份定时器, 且注释保留
function caseBindIdempotentInterval() {
  const { mod, inter } = makeBindSync();
  mod.bind();
  mod.bind();
  assert.equal(inter.length, 1, 'bind 两次只应注册一个定时器');
  assert.equal(inter[0].ms, 15000);
}

// 非活动页定时回调不发请求也不刷新统计
async function caseIntervalInactiveNoop() {
  const { mod, calls, inter } = makeBindSync({ active: false });
  mod.bind();
  const fn = inter[0].fn;
  fn();
  await tick(0);
  assert.equal(calls.api.length, 0, '非活动页不得发请求');
  assert.equal(calls.loadStats, 0, '非活动页不得刷新统计');
}

// 活动页定时回调只发轻量同步并刷新统计
async function caseIntervalActiveLightSync() {
  const { mod, calls, inter } = makeBindSync({ active: true });
  mod.bind();
  inter[0].fn();
  await tick(0);
  assert.equal(calls.api.length, 1, '活动页应发一次轻量同步请求');
  assert.equal(calls.loadLibrary, 0, '定时回调不得触发全量重载');
  assert.equal(calls.api[0].url, '/api/library/sync?periodic=1', '应为轻量对账');
  assert.equal(calls.api[0].opts && calls.api[0].opts.method, 'POST');
  assert.equal(calls.loadStats, 1, '活动页应刷新一次统计');
}

// ===== 2. library-import.js =====
function makeImport(apiImpl) {
  const dom = makeDom();
  const calls = { toast: [], start: 0, modalTitles: [] };
  const modal = makeOpModalState(dom);
  const window = {};
  loadGlobal('library/library-import.js', window, dom.document, () => true);
  const mod = window.VixiqLibraryImport.create({
    $: dom.$,
    api: async (url, opts) => { calls.api = calls.api || []; calls.api.push({ url, opts }); return apiImpl(url, opts); },
    toast: (msg, kind) => calls.toast.push({ msg, kind }),
    esc: (s) => String(s == null ? '' : s),
    openLibModal: (t, h) => { calls.modalTitles.push(t); modal.openLibModal(t, h); },
    closeLibModal: modal.closeLibModal,
    opClaimModal: modal.opClaimModal,
    opModalMatches: modal.opModalMatches,
    opProgressPaint: () => {},
    opProgressHtml: (id) => `<div id="${id}">扫描中…</div>`,
    opPollJobStatus: () => null,
    opTrackJob: () => null,
    opModalSeq: modal.opModalSeq,
    opModalSame: modal.opModalSame,
    libSync: () => {},
    loadLibrary: () => {}, loadStats: () => {}, loadLibFacets: () => {},
    getIngestAutoPng: () => false,
  });
  return { mod, dom, calls, modal };
}

// 扫描取消: 迟到扫描结果不得弹确认, 也不得发起导入执行
async function caseImportCancelScan() {
  const dry = deferred();
  const urls = [];
  const { mod, dom, calls, modal } = makeImport((url) => {
    urls.push(url);
    if (url === '/api/library/pick-folder') return Promise.resolve({ path: 'D:/fake/pics' });
    if (url === '/api/library/import-from-path') return dry.promise;
    return Promise.resolve({});
  });
  const run = mod.importLocalImages('folder');
  await tick(0);
  assert.equal(dom.modal._html.includes('imp-scan-progress'), true, '扫描期间应显示扫描进度弹窗');
  // 用户点取消: 关闭弹窗并使扫描令牌失效
  mod.importCancelScan();
  dry.resolve({ total: 3, with_id: 3, without_id: 0, path: 'D:/fake/pics', scan_token: 'tok-1' });
  await run;
  assert.equal(urls.includes('/api/library/import-from-path'), true, 'dry_run 扫描请求应已发出');
  assert.equal(urls.some(u => u.includes('job')), false, '取消后不得发起导入执行请求');
  assert.equal(calls.modalTitles.some(t => t.includes('将从以下位置导入')), false);
  assert.equal(dom.modal.style.display, 'none', '取消后弹窗保持关闭, 不被迟到结果重新打开');
  assert.equal(modal.state.owner, 'import-scan');
}

// 成功入口: pick-files 返回路径后 dry_run 扫描通过, 发起一次执行请求并带齐字段
async function caseImportSuccess() {
  const urls = [];
  const bodies = [];
  const { mod, calls } = makeImport((url, opts) => {
    urls.push(url);
    if (url === '/api/library/pick-files') return Promise.resolve({ paths: ['a.jpg'] });
    if (url === '/api/library/import-from-path') {
      if (opts && opts.body) bodies.push(JSON.parse(opts.body));
      return Promise.resolve({ total: 1, with_id: 1, without_id: 0, path: 'a.jpg', scan_token: 'tok-123' });
    }
    if (url === '/api/library/import-from-path/job') {
      if (opts && opts.body) bodies.push(JSON.parse(opts.body));
      return Promise.resolve({ status: 'ok', job_id: 'test-job' });
    }
    return Promise.resolve({});
  });
  await mod.importLocalImages('files');
  const jobUrls = urls.filter(u => u === '/api/library/import-from-path/job');
  assert.equal(jobUrls.length, 1, '应恰好发出一次执行请求');
  const body = bodies[bodies.length - 1];
  assert.deepEqual(body.paths, ['a.jpg'], '执行请求应带原 paths');
  assert.equal(body.make_custom_artworks, false, 'make_custom_artworks 应为 false');
  assert.equal(body.scan_token, 'tok-123', '执行请求应带 scan_token');
}

// 扫描过期: 扫描令牌被另一轮扫描顶替后, 旧结果静默丢弃
async function caseImportStaleScan() {
  const dry1 = deferred();
  const urls = [];
  let dryCount = 0;
  const { mod, dom, calls } = makeImport((url) => {
    urls.push(url);
    if (url === '/api/library/pick-folder') return Promise.resolve({ path: 'D:/fake/pics' });
    if (url === '/api/library/import-from-path') { dryCount += 1; return dryCount === 1 ? dry1.promise : new Promise(() => {}); }
    return Promise.resolve({});
  });
  const first = mod.importLocalImages('folder');
  await tick(0);
  // 第二轮入口重新开始扫描 → 顶替旧令牌
  const second = mod.importLocalImages('folder');
  await tick(0);
  dry1.resolve({ total: 2, with_id: 2, without_id: 0, path: 'D:/fake/pics', scan_token: 'tok-old' });
  await first;
  assert.equal(urls.some(u => u.includes('job')), false, '过期扫描不得发起导入执行');
  assert.equal(calls.modalTitles.some(t => t.includes('将从以下位置导入')), false, '过期结果不弹确认');
  assert.equal(dom.modal._html.includes('imp-scan-progress'), true, '仍在显示新一轮扫描弹窗');
  void second;
}

// ===== 3. library-tidy.js =====
function makeTidy(apiImpl) {
  const dom = makeDom();
  const modal = makeOpModalState(dom);
  const calls = { toast: [], titles: [], track: [] };
  const window = {};
  loadGlobal('library/library-tidy.js', window, dom.document, () => true);
  const mod = window.VixiqLibraryTidy.create({
    $: dom.$,
    api: (url, opts) => apiImpl(url, opts),
    apiErr: (r) => (r && r.error) || '',
    toast: (m, k) => calls.toast.push({ msg: m, kind: k }),
    esc: (s) => String(s == null ? '' : s),
    esq: (s) => String(s == null ? '' : s),
    libSync: () => {},
    chkRun: () => {},
    openLibModal: (t, h) => { calls.titles.push(t); modal.openLibModal(t, h); },
    closeLibModal: modal.closeLibModal,
    opProgressHtml: (id) => `<div id="${id}">…</div>`,
    opClaimModal: modal.opClaimModal,
    opProgressPaint: () => {},
    opModalSeq: modal.opModalSeq,
    opModalSame: modal.opModalSame,
    claimSectionHtml: () => '',
    loadLibrary: () => {}, loadLibFacets: () => {}, loadStats: () => {},
    opPollJobStatus: () => null,
    opTrackJob: (kind, jobId) => { calls.track.push({ kind, jobId }); return null; },
    opModalMatches: modal.opModalMatches,
  });
  return { mod, dom, calls, modal };
}

const plan = (id) => ({ id, key: 'k' + id, type: 'rename', from: `D:/a/${id}`, to: `D:/b/${id}`, files: [`f${id}`], sources: ['src'] });

// 迟到的整理预览不得抢走新弹窗
async function caseTidyLatePreview() {
  const preview1 = deferred();
  let call = 0;
  const { mod, dom, calls, modal } = makeTidy((url) => {
    if (url === '/api/library/tidy/preview') { call += 1; return call === 1 ? preview1.promise : Promise.resolve({ counts: { total: 2, rename: 2, move: 0, categorize: 0, auto: 2, files: 2 }, plans: [plan(1), plan(2)] }); }
    if (url === '/api/library/claim-scan') return Promise.resolve(null);
    return Promise.resolve({});
  });
  const slow = mod.openTidyPreview();
  await tick(0);
  const modal1Title = dom.modal._title;
  // 用户在旧预览返回前已离开该弹窗, 并开了新弹窗
  modal.closeLibModal();
  modal.openLibModal('编辑作品', '<div>新弹窗内容</div>');
  const freshTitle = dom.modal._title;
  const freshHtml = dom.modal.innerHTML;
  preview1.resolve({ counts: { total: 1, rename: 1, move: 0, categorize: 0, auto: 1, files: 1 }, plans: [plan(9)] });
  await slow;
  assert.equal(dom.modal._title, freshTitle, '迟到预览不得替换当前弹窗标题');
  assert.equal(dom.modal.innerHTML, freshHtml, '迟到预览不得覆盖当前弹窗内容');
  assert.equal(calls.titles.filter(t => t.includes('预览')).length, 0, '迟到预览不得重新开预览弹窗');
  assert.notEqual(modal1Title, freshTitle);
}

// applyTidy 必须提交预览时勾选的 expected 快照
async function caseTidyApplyExpected() {
  const seen = [];
  const preview = [plan(1), plan(2), plan(3)];
  const { mod, calls } = makeTidy((url, opts) => {
    if (url === '/api/library/tidy/preview') return Promise.resolve({ counts: { total: 3, rename: 3, move: 0, categorize: 0, auto: 3, files: 3 }, plans: preview });
    if (url === '/api/library/claim-scan') return Promise.resolve(null);
    if (url === '/api/library/tidy/apply/job') { seen.push(JSON.parse(opts.body)); return Promise.resolve({ job_id: 'job-1' }); }
    return Promise.resolve({});
  });
  await mod.openTidyPreview();
  await mod.applyTidy([1, 3]);
  assert.equal(seen.length, 1, '应发出一次执行请求');
  const body = seen[0];
  assert.deepEqual(body.plans, [1, 3], '只提交已选项的 id');
  assert.equal(body.expected.length, 2, 'expected 只包含已选计划');
  assert.deepEqual(body.expected.map(e => e.id), [1, 3]);
  assert.deepEqual(body.expected[0], { id: 1, key: 'k1', type: 'rename', from: 'D:/a/1', to: 'D:/b/1', files: ['f1'], sources: ['src'] });
  assert.deepEqual(body.expected[1], { id: 3, key: 'k3', type: 'rename', from: 'D:/a/3', to: 'D:/b/3', files: ['f3'], sources: ['src'] });
  assert.equal(calls.track.length, 1);
}

async function main() {
  const cases = [
    ['sync: 迟到定时请求不覆盖全量结果', casePeriodicLate],
    ['sync: 全量在途不发定时同步', caseFullInFlightSkipsPeriodic],
    ['sync: 离线保留旧快照且不触发清理', caseOfflineKeepsSnapshot],
    ['sync: bind 连续两次只注册一份定时器', caseBindIdempotentInterval],
    ['sync: 非活动页定时不请求不刷统计', caseIntervalInactiveNoop],
    ['sync: 活动页定时发轻量同步并刷统计', caseIntervalActiveLightSync],
    ['import: 取消扫描后迟到结果不发执行', caseImportCancelScan],
    ['import: 过期扫描结果静默丢弃', caseImportStaleScan],
    ['import: 成功入口发出一次执行请求', caseImportSuccess],
    ['tidy: 迟到预览不抢新弹窗', caseTidyLatePreview],
    ['tidy: 执行提交已选 expected', caseTidyApplyExpected],
  ];
  for (const [name, fn] of cases) {
    await fn();
    console.log('  ok  ' + name);
  }
  console.log('NODE OK');
}

let done = false;
const fail = (e) => { done = true; console.error(e && e.stack ? e.stack : e); process.exit(1); };
process.on('unhandledRejection', fail);
process.on('uncaughtException', fail);
main().then(() => { if (!done) { done = true; } }, fail);
