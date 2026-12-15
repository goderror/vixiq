const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(
  path.resolve(__dirname, '../../web/static/library/library-check.js'),
  'utf8'
);

const noop = () => {};

function makeNode() {
  const listeners = [];
  return {
    textContent: '',
    disabled: false,
    innerHTML: '',
    listeners,
    addEventListener(type, fn) {
      listeners.push({ type, fn });
    },
  };
}

function createFactory(api, overrides = {}) {
  const nodes = {
    libSelfcheckBtn: makeNode(),
    setSelfcheckBtn: makeNode(),
    libModal: { ...makeNode(), style: { display: 'none' }, dataset: {} },
    libModalBody: { ...makeNode(), dataset: {} },
    settingsSelfcheck: makeNode(),
  };
  const docListeners = [];
  const chkPanel = makeNode();
  const timers = new Map();
  let timerSeq = 0;
  const toasts = [];
  let modalTitle = '';
  let modalSeq = 0;
  const document = { addEventListener: (type, fn) => docListeners.push({ type, fn }) };
  const window = {};
  const $ = (selector) => ({
    '#lib-selfcheck-btn': nodes.libSelfcheckBtn,
    '#set-selfcheck-btn': nodes.setSelfcheckBtn,
    '#lib-modal': nodes.libModal,
    '#lib-modal-body': nodes.libModalBody,
    '#settings-selfcheck': nodes.settingsSelfcheck,
  })[selector] || null;
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
  const apiErr = (h) => !h || h.status === 'error';

  const args = {
    $, esc, api, apiErr,
    paintLibHealth: noop,
    loadLibrary: noop,
    loadStats: noop,
    loadLibFacets: noop,
    setLastAction: noop,
    checkStatusLineHtml: () => '<span>占位</span>',
    toast: (msg) => toasts.push(msg),
    openLibModal: (title, html) => {
      modalSeq += 1;
      modalTitle = title;
      nodes.libModalBody.innerHTML = html || '';
      nodes.libModal.style.display = 'flex';
      if (html && html.includes('id="chk-panel"')) {
        chkPanel.innerHTML = html;
        return chkPanel;
      }
      return null;
    },
    closeLibModal: () => { nodes.libModal.style.display = 'none'; },
    checkStatusInfo: () => {
      const st = factory.getCheckStatus();
      return st && st.state ? st : { state: 'never' };
    },
    CHECK_STATE_TEXT: {},
    facetData: {},
    openSrcModal: noop,
    makeEditAuthorCombo: noop,
    closeSrcModal: noop,
    sourceSearch: noop,
    libSync: noop,
    switchTab: noop,
    libFocusArtwork: noop,
    chkRepairGroup: () => '',
    opModalSeq: () => ++modalSeq,
    opModalSame: () => false,
    ...overrides,
  };

  new Function(
    'window', 'document', 'setInterval', 'clearInterval', 'Date', source
  )(window, document, (fn) => {
    const id = ++timerSeq;
    timers.set(id, fn);
    return id;
  }, (id) => timers.delete(id), Date);

  const factory = window.VixiqLibraryCheck.create(args);
  return {
    factory, nodes, docListeners, timers, toasts, chkPanel,
    modalTitle: () => modalTitle,
  };
}

const flush = () => new Promise((r) => setImmediate(r));

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

const body = (inspect) => JSON.stringify({ inspect });

function running(name) {
  return {
    outline: [], steps: {}, running: name,
    status: { state: 'running', running: name },
  };
}

function isPost(url, opts) {
  return url === '/api/library/check' && opts && opts.method === 'POST';
}

async function caseBindingAndSingleStart() {
  const requests = [];
  const postD = deferred();
  const api = (url, opts) => {
    requests.push({ url, opts });
    if (isPost(url, opts)) return postD.promise;
    if (url === '/api/library/check-status') return Promise.resolve(running('scan'));
    return Promise.resolve({});
  };
  const { factory, nodes, docListeners, timers } = createFactory(api);

  factory.bind();
  const docOnce = docListeners.filter((l) => l.type === 'click').length;
  assert.ok(docOnce >= 1, 'document 至少有一次 click 委托');
  factory.bind();
  const btnClicks = nodes.libSelfcheckBtn.listeners.filter((l) => l.type === 'click').length;
  assert.equal(btnClicks, 1, 'lib-selfcheck-btn click 应只绑定一次');
  const docTwice = docListeners.filter((l) => l.type === 'click').length;
  assert.equal(docTwice, docOnce, '重复 bind 不应增加 document 监听');

  const starting = [factory.startLibraryCheck(), factory.startLibraryCheck()];
  assert.equal(nodes.libSelfcheckBtn.disabled, true, '启动中 lib-selfcheck-btn 应禁用');
  assert.equal(nodes.setSelfcheckBtn.disabled, true, '启动中 set-selfcheck-btn 应禁用');
  postD.resolve({ status: 'started', steps: ['scan'] });
  await Promise.all(starting);
  await flush();

  const posts = requests.filter((r) => isPost(r.url, r.opts));
  assert.equal(posts.length, 1, '并发启动只允许一次 POST');
  assert.deepEqual(JSON.parse(posts[0].opts.body), { inspect: true });
  assert.ok(requests.some((r) => r.url === '/api/library/check-status'), '启动后应拉取状态');
  assert.equal(factory.getCheckRunning(), 'scan');
  assert.equal(timers.size, 1, '只应有一个定时器');

  await factory.startLibraryCheck();
  await flush();
  assert.equal(requests.filter((r) => isPost(r.url, r.opts)).length, 1, '运行中再次启动不得发 POST');
  assert.equal(timers.size, 1, '定时器数量保持不变');
}

async function casePostErrorThenRecover() {
  let postCount = 0;
  const api = (url, opts) => {
    if (isPost(url, opts)) {
      postCount += 1;
      return Promise.resolve(
        postCount === 1
          ? { status: 'error', error: '模拟不可用' }
          : { status: 'started', steps: ['scan'] }
      );
    }
    if (url === '/api/library/check-status') return Promise.resolve(running('scan'));
    return Promise.resolve({});
  };
  const { factory, nodes, toasts, timers } = createFactory(api);

  await factory.startLibraryCheck();
  await flush();
  await flush();
  assert.equal(timers.size, 0, '错误后不应新建定时器');
  assert.equal(nodes.libSelfcheckBtn.disabled, false, '失败后 lib-selfcheck-btn 应恢复可用');
  assert.equal(nodes.setSelfcheckBtn.disabled, false, '失败后 set-selfcheck-btn 应恢复可用');
  assert.ok(toasts.some((t) => String(t).includes('模拟不可用')), 'toast 应包含错误原因');

  await factory.startLibraryCheck();
  await flush();
  await flush();
  assert.equal(postCount, 2, '恢复后应再次 POST');
  assert.equal(timers.size, 1, '成功后应只有一个定时器');
}

async function caseRefreshRace() {
  const pending = [];
  const api = (url) => {
    if (url === '/api/library/check-status') {
      const d = deferred();
      pending.push(d);
      return d.promise;
    }
    return Promise.resolve({});
  };
  const { factory } = createFactory(api);

  const first = factory.refreshCheckStatus();
  const second = factory.refreshCheckStatus();
  await flush();
  assert.equal(pending.length, 2, '应发出两个状态请求');

  pending[1].resolve(running('new'));
  await flush();
  pending[0].resolve(running('old'));
  await Promise.all([first, second]);

  assert.equal(factory.getCheckRunning(), 'new', '应保留新运行态');
  assert.equal(factory.getCheckStatus().running, 'new', '状态应为新值');
}

async function caseReopenPanel() {
  const { factory, timers } = createFactory(async url =>
    url === '/api/library/check-status' ? running('scan') : {});
  factory.openCheckPanel();
  await flush();
  assert.equal(factory.getCheckRunning(), 'scan');
  assert.equal(timers.size, 1, '打开面板时应接回正在运行的任务');
  factory.openCheckPanel();
  await flush();
  assert.equal(timers.size, 1, '再次查看进度不重复轮询');
}

async function caseReportRace() {
  const pending = [deferred(), deferred()];
  let index = 0;
  const { factory } = createFactory(url => {
    assert.equal(url, '/api/library/check-report');
    return pending[index++].promise;
  });
  const first = factory.loadCheckReport();
  const second = factory.loadCheckReport();
  const result = time => ({
    report: { time, suspicious: [], todos: [] },
    check_status: { state: 'ok', last_checked_at: time },
  });
  pending[1].resolve(result('2099-01-02'));
  await second;
  pending[0].resolve(result('2099-01-01'));
  await first;
  assert.equal(factory.getLastCheckReport().time, '2099-01-02');
  assert.equal(factory.getCheckStatus().last_checked_at, '2099-01-02');
}

async function caseLoadReport() {
  const reportBody = {
    report: {
      time: '2099-01-01 11:00',
      mode: 'inspect',
      suspicious: [],
      todos: [],
      scan_incomplete: true,
      unreadable_dirs: ['demo'],
    },
    check_status: { state: 'incomplete', text: '检查未完成', last_checked_at: '2099-01-01 11:00' },
    ignored_items: [],
  };
  const api = (url) => Promise.resolve(url === '/api/library/check-report' ? reportBody : {});
  const { factory, nodes } = createFactory(api);

  await factory.loadCheckReport();
  const last = factory.getLastCheckReport();
  assert.ok(last && last.time, '应保存最后报告');
  assert.equal(last.time, '2099-01-01 11:00');

  factory.openCheckReport();
  const html = nodes.libModalBody.innerHTML || '';
  assert.ok(html.includes('未完成'), '弹窗应展示未完成');
  assert.ok(html.includes('本次扫描范围不完整'), '弹窗应展示扫描不完整');
  assert.ok(html.includes('2099-01-01'), '弹窗应展示报告时间');
}

async function main() {
  const timeout = setTimeout(() => {
    console.error('超时未完成');
    process.exit(1);
  }, 10000);
  try {
    await caseBindingAndSingleStart();
    await casePostErrorThenRecover();
    await caseRefreshRace();
    await caseReopenPanel();
    await caseReportRace();
    await caseLoadReport();
    console.log('NODE OK');
  } finally {
    clearTimeout(timeout);
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
