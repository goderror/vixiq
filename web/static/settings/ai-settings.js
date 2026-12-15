(function () {
  'use strict';

  function create({
    $, api, toast, runWithProgress,
  }) {
    // ===== ✨ 壁纸文案  「测试连接」+「上传当前壁纸」两颗按钮 =====
    // 「上传当前壁纸」点一次 = 存下地址/模型/密钥 + 把当前壁纸缩到 512px 连图上传 + 当场拿回
    // 「标题 + 氛围句」(后端同时写进缓存, 桌面小控件随即显示)。换壁纸**不自动**再调接口 ——
    // 「只在点按钮时生成当前这张」, 免得每翻一张就烧一次钱。
    // 「测试连接」(接口报错时加回) 只验地址/密钥/
    // 模型名, 不发图、不要求有当前壁纸 —— 生成失败时先用它把「配置错」和「模型不配合」分开。
    // 密钥**不回显**: GET 只给「填过没有 + 后四位」, 输入框留空 = 沿用已存的那把。
    let aiState = {};

    // 两颗按钮提交的都是同一份表单 (地址/模型/密钥), 后端 save_test 共用一套「表单值优先」口径。
    function aiFormBody() {
      return JSON.stringify({
        base_url: ($('#ai-base') || {}).value || '',
        model: ($('#ai-model') || {}).value || '',
        api_key: ($('#ai-key') || {}).value || '',
      });
    }

    async function loadAiText() {
      if (!$('#ai-base')) return;
      try { aiState = await api('/api/ai'); }
      catch (e) { aiState = {}; }
      const base = $('#ai-base'), model = $('#ai-model'), key = $('#ai-key');
      if (base) base.value = aiState.base_url || '';
      if (model) model.value = aiState.model || '';
      if (key) { key.value = ''; key.placeholder = aiState.has_key
        ? `已保存（尾号 ${aiState.key_tail || '****'}）` : 'API 密钥'; }
      paintAiText();
    }

    function paintAiText() {
      const st = $('#ai-state');
      if (!st) return;
      if (!aiState.has_key) st.textContent = '还缺 API 密钥';
      else st.textContent = `已配置：${aiState.model || '未填模型'}`;
    }

    async function runAiText() {
      const st = $('#ai-state');
      if (st) st.textContent = '正在上传并生成…';
      await runWithProgress({
        key: 'ai-run', host: '#ai-progress', label: '生成壁纸文案',
        button: '#ai-run', busyText: '生成中…',
        scanText: '正在上传并生成壁纸文案…',
        request: {
          run: () => api('/api/ai/run', { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: aiFormBody() }),
          timeout: 90000,
          validate: r => (!r || r.ok !== true) ? ((r && r.error) || '生成失败') : '',
        },
        onDone: (r) => {
          // 生成等了好几秒, 结果**先上屏**再说 —— 表单状态后台慢慢刷, 刷完再恢复标题
          const got = `「${r.title || '—'}」 ${r.mood || ''}`;
          if (st) st.textContent = got;
          loadAiText().catch(() => {}).then(() => { if (st) st.textContent = got; });
          toast('壁纸文案已生成并保存', 'ok');
        },
        onError: (e) => {
          if (st) st.textContent = '生成失败：' + e.message;
          toast('生成失败: ' + e.message, 'err');
        },
      });
    }

    async function testAiText() {
      const st = $('#ai-state');
      if (st) st.textContent = '正在测试连接…';
      await runWithProgress({
        key: 'ai-test', host: '#ai-progress', label: '测试连接',
        button: '#ai-test', busyText: '测试中…',
        scanText: '正在测试连接…',
        request: {
          run: () => api('/api/ai/test', { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: aiFormBody() }),
          timeout: 40000,
          validate: r => (!r || r.ok !== true) ? ((r && r.error) || '测试失败') : '',
        },
        onDone: async (r) => {
          await loadAiText();
          if (st) st.textContent = `连接正常：${r.model || '—'}（${r.ms || 0}ms）`;
          toast('连接正常', 'ok');
        },
        onError: (e) => {
          if (st) st.textContent = '连接失败：' + e.message;
          toast('连接失败: ' + e.message, 'err');
        },
      });
    }

    let bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      $('#ai-test').addEventListener('click', testAiText);
      $('#ai-run').addEventListener('click', runAiText);
    }

    return { bind, loadAiText };
  }

  window.VixiqAiSettings = { create };
})();
