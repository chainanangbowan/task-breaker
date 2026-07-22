/**
 * 任务拆分助手 — 前端 v3
 * 主输入栏两个按钮：「AI 拆分」→ 调 AI 拆成 3~7 步 / 「确认」→ 手动卡片（含占位步骤）
 * 每步悬停出现 ✎编辑 / ＋插入 / ⚡拆分 三个按钮。
 */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);

  // ---- DOM ----
  const taskInput    = $('taskInput');
  const splitBtn     = $('splitBtn');
  const confirmBtn   = $('confirmBtn');
  const taskFeed     = $('taskFeed');
  const emptyState   = $('emptyState');
  const skeleton     = $('skeleton');
  const snack        = $('snack');
  const aiHint       = $('aiHint');
  const drawerMask   = $('drawerMask');
  const drawer       = $('drawer');
  const providerSel  = $('providerSelect');
  const modelSel     = $('modelSelect');
  const modelInput   = $('modelInput');
  const customBlock  = $('customBlock');
  const baseUrlInput = $('baseUrlInput');
  const apiKeyInput  = $('apiKeyInput');
  const drawerMsg    = $('drawerMsg');
  const linkHome     = $('linkHome');
  const drawerLinkP  = $('drawerLink');
  const connBadge    = $('connBadge');
  const keyNote      = $('keyNote');
  const tplCard      = $('tplCard');
  const tplStep      = $('tplStep');

  // ---- State ----
  let tasks     = [];
  let aiMode    = false;
  let working   = false;
  let providers = {};
  let savedKey  = '';
  let activeEdit= null; // { li, tid, idx, original }

  // ---- API ----
  const api = {
    async req(path, opts = {}) {
      const r = await fetch(path, { ...opts,
        headers: { ...opts.headers, 'Content-Type': opts.body ? 'application/json' : undefined },
      });
      if (!r.ok) {
        let err = '请求失败';
        try { const e = await r.json(); err = e.error || err; } catch (_) {}
        throw new Error(err);
      }
      return r.json();
    },
    status()          { return this.req('/api/status'); },
    providers()       { return this.req('/api/providers'); },
    tasks()           { return this.req('/api/tasks'); },
    create(title)     { return this.req('/api/tasks/manual', { method:'POST', body:JSON.stringify({title}) }); },
    aiCreate(title)   { return this.req('/api/tasks', { method:'POST', body:JSON.stringify({title}) }); },
    toggle(tid, i)    { return this.req(`/api/tasks/${tid}/steps/${i}`, { method:'PATCH' }); },
    del(tid)          { return this.req(`/api/tasks/${tid}`, { method:'DELETE' }); },
    delStep(tid, i)   { return this.req(`/api/tasks/${tid}/steps/${i}`, { method:'DELETE' }); },
    editStep(tid,i,t) { return this.req(`/api/tasks/${tid}/steps/${i}`, { method:'PUT', body:JSON.stringify({text:t}) }); },
    addStep(tid, text, atIdx) {
      return this.req(`/api/tasks/${tid}/steps`, { method:'POST', body:JSON.stringify({text, at: atIdx}) });
    },
    splitStep(tid, idx) {
      return this.req(`/api/tasks/${tid}/steps/${idx}/split`, { method:'POST' });
    },
    config()          { return this.req('/api/config'); },
    saveConfig(d)     { return this.req('/api/config', { method:'POST', body:JSON.stringify(d) }); },
    test()            { return this.req('/api/test', { method:'POST' }); },
  };

  // ---- Theme switcher ----
  // 三个色板：橙色是当前主色，紫色/绿色已接入但完整设计待补
  const THEME_PALETTE = {
    orange: { accent: '#f97316', accentH: '#ea580c', accentBg: '#fff7ed' },
    purple: { accent: '#8b5cf6', accentH: '#7c3aed', accentBg: '#f5f3ff' },
    green:  { accent: '#10b981', accentH: '#059669', accentBg: '#ecfdf5' },
  };

  function setTheme(name) {
    const c = THEME_PALETTE[name];
    if (!c) return;
    const root = document.documentElement.style;
    root.setProperty('--accent', c.accent);
    root.setProperty('--accent-h', c.accentH);
    root.setProperty('--accent-bg', c.accentBg);
    localStorage.setItem('tb-theme', name);
    document.querySelectorAll('.theme-dot').forEach(d => {
      d.classList.toggle('active', d.dataset.theme === name);
    });
  }

  document.querySelectorAll('.theme-dot').forEach(d => {
    d.addEventListener('click', () => setTheme(d.dataset.theme));
  });

  // 启动时恢复上次选择
  const saved = localStorage.getItem('tb-theme') || 'orange';
  setTheme(saved);

  // ---- Init ----
  (async function init() {
    try {
      const [st, pv] = await Promise.all([api.status(), api.providers()]);
      aiMode = st.ai_mode;
      providers = pv;
      tasks = await api.tasks();
      render();
      aiHint.style.display = aiMode ? '' : 'none';
    } catch (e) { showSnack('无法连接服务器', true); }
  })();

  // ---- Render ----
  function render() {
    taskFeed.innerHTML = '';
    if (tasks.length === 0) {
      emptyState.style.display = '';
      taskFeed.style.display = 'none';
      return;
    }
    emptyState.style.display = 'none';
    taskFeed.style.display = '';
    tasks.forEach((t, idx) => {
      t._idx = idx;
      taskFeed.appendChild(buildCard(t));
    });
  }

  function buildCard(task) {
    const el = tplCard.content.cloneNode(true);
    const card = el.querySelector('.card');
    card.querySelector('.card-emoji').textContent = pickEmoji(task.title);
    card.querySelector('.card-title').textContent = task.title;

    const ol = card.querySelector('.card-steps');
    task.steps.forEach((s, i) => ol.appendChild(buildStep(s, task.id, i)));

    const done = task.steps.filter(s => s.done).length;
    const total = task.steps.length;
    card.querySelector('.card-progress').textContent =
      total ? (done === total ? '✅ 全部完成' : `⏳ ${done}/${total}`) : '📝 空';
    card.querySelector('.card-time').textContent = task.created_at || '';
    card.querySelector('.card-kill').addEventListener('click', () => delTask(task.id));
    // 折叠/展开：点击标题行
    card.querySelector('.card-title-row').addEventListener('click', (e) => {
      if (!e.target.closest('button')) card.classList.toggle('collapsed');
    });
    card.style.animationDelay = (task._idx * 0.06) + 's';
    return card;
  }

  function buildStep(step, tid, idx) {
    const el = tplStep.content.cloneNode(true);
    const li  = el.querySelector('.step');
    const cb  = li.querySelector('.step-cb');
    const txt = li.querySelector('.step-text');

    cb.checked = step.done;
    if (step.done) li.classList.add('is-done');
    txt.textContent = step.text;

    // Checkbox toggle
    cb.addEventListener('change', () => toggleStep(tid, idx));

    // Hover action buttons
    const acts = li.querySelector('.step-actions');
    acts.querySelector('[data-act="edit"]').addEventListener('click', (e) => {
      e.stopPropagation(); startEdit(li, tid, idx, step.text);
    });
    acts.querySelector('[data-act="delete"]').addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!confirm('确定删除这个步骤？')) return;
      try {
        const upd = await api.delStep(tid, idx);
        const ti = tasks.findIndex(t => t.id === tid);
        if (ti >= 0) tasks[ti] = upd;
        render();
        showSnack('步骤已删除');
      } catch (err) { showSnack(err.message, true); }
    });
    acts.querySelector('[data-act="insert"]').addEventListener('click', (e) => {
      e.stopPropagation(); showInsertForm(li, tid, idx);
    });
    acts.querySelector('[data-act="split"]').addEventListener('click', (e) => {
      e.stopPropagation(); doSplit(li, tid, idx, acts);
    });

    // 移动端：长按显示操作按钮
    li.addEventListener('touchstart', function onHold() {
      const timer = setTimeout(() => acts.classList.add('visible'), 500);
      const clear = () => { clearTimeout(timer); li.removeEventListener('touchend', clear); li.removeEventListener('touchmove', clear); };
      li.addEventListener('touchend', clear);
      li.addEventListener('touchmove', clear);
    });

    return li;
  }

  // ---- 两个主按钮 ----

  // AI 拆分：调 AI 把任务拆成 3~7 步
  async function aiSplit() {
    const title = taskInput.value.trim();
    if (!title) return showSnack('请输入你想做的事');
    if (title.length > 300) return showSnack('太长了，精简一下');
    if (!aiMode) { showSnack('请先在设置中配置 API Key', true); openDrawer(); return; }
    if (working) return;

    working = true;
    setInputButtons(false);
    skeleton.style.display = '';

    try {
      const nt = await api.aiCreate(title);
      tasks.unshift(nt);
      render();
      taskInput.value = '';
      taskInput.focus();
      showSnack('AI 已拆分为 ' + nt.steps.length + ' 步');
    } catch (e) {
      showSnack('拆分失败: ' + (e.message || '未知错误'), true);
    } finally {
      working = false;
      setInputButtons(true);
      skeleton.style.display = 'none';
    }
  }

  // 确认：创建任务卡片（含占位步骤）
  async function confirm() {
    const title = taskInput.value.trim();
    if (!title) return showSnack('请输入你想做的事');
    if (title.length > 300) return showSnack('太长了，精简一下');
    if (working) return;
    working = true;
    setInputButtons(false);
    try {
      const nt = await api.create(title);
      tasks.unshift(nt);
      render();
      taskInput.value = '';
      taskInput.focus();
      showSnack('已创建，悬停步骤来编辑或拆分');
    } catch (e) {
      showSnack(e.message, true);
    } finally {
      working = false;
      setInputButtons(true);
    }
  }

  function setInputButtons(enabled) {
    splitBtn.disabled = !enabled;
    confirmBtn.disabled = !enabled;
    taskInput.disabled = !enabled;
  }

  async function toggleStep(tid, idx) {
    const t = tasks.find(x => x.id === tid);
    if (!t) return;
    const s = t.steps[idx];
    const prev = s.done;
    s.done = !s.done;
    render();
    try { await api.toggle(tid, idx); } catch (_) {
      s.done = prev; render(); showSnack('操作失败', true);
    }
  }

  async function delTask(tid) {
    const t = tasks.find(x => x.id === tid);
    if (!t) return;
    if (!confirm(`删除「${t.title}」？`)) return;
    tasks = tasks.filter(x => x.id !== tid);
    render();
    try { await api.del(tid); showSnack('已删除'); } catch (_) { showSnack('删除失败', true); }
  }

  // ==================== 步骤操作 ====================

  // ---- 编辑步骤 ----
  function startEdit(li, tid, idx, cur) {
    cancelAllEdits();
    activeEdit = { li, tid, idx, original: cur };
    li.classList.add('step-editing');

    const body = li.querySelector('.step-body');
    body.innerHTML = '';

    const inp = document.createElement('input');
    inp.type = 'text'; inp.value = cur; inp.className = 'step-edit-input';

    const bar = document.createElement('div');
    bar.className = 'step-edit-actions';

    const sb = document.createElement('button');
    sb.className = 'step-edit-save'; sb.textContent = '保存';
    sb.addEventListener('click', commitEdit);

    const cb = document.createElement('button');
    cb.className = 'step-edit-cancel'; cb.textContent = '取消';
    cb.addEventListener('click', cancelEdit);

    bar.appendChild(sb); bar.appendChild(cb);
    body.appendChild(inp); body.appendChild(bar);
    inp.focus(); inp.setSelectionRange(cur.length, cur.length);
  }

  function cancelEdit() {
    if (!activeEdit) return;
    const { li, original } = activeEdit;
    li.classList.remove('step-editing');
    const body = li.querySelector('.step-body');
    body.innerHTML = `<span class="step-text">${escHtml(original)}</span>`;
    activeEdit = null;
  }

  async function commitEdit() {
    if (!activeEdit) return;
    const { li, tid, idx } = activeEdit;
    const inp = li.querySelector('.step-edit-input');
    if (!inp) return;
    const text = inp.value.trim();
    if (!text) { showSnack('步骤不能为空', true); return; }
    const t = tasks.find(x => x.id === tid);
    if (t && t.steps[idx]) t.steps[idx].text = text;
    render();
    activeEdit = null;
    try { await api.editStep(tid, idx, text); } catch (_) { showSnack('保存失败', true); }
  }

  function cancelAllEdits() {
    if (activeEdit) cancelEdit();
    closeInsertForm();
  }

  // ---- 插入步骤 ----
  let insertState = null; // { li, tid, afterIdx }
  function showInsertForm(li, tid, idx) {
    closeInsertForm();
    insertState = { li, tid, afterIdx: idx };

    const row = document.createElement('div');
    row.className = 'step-insert-form';

    const inp = document.createElement('input');
    inp.type = 'text'; inp.className = 'step-insert-input';
    inp.placeholder = '输入新步骤内容…';

    const doneBtn = document.createElement('button');
    doneBtn.className = 'step-insert-done'; doneBtn.textContent = '✓';
    doneBtn.addEventListener('click', () => commitInsert());

    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'step-insert-cancel'; cancelBtn.textContent = '×';
    cancelBtn.addEventListener('click', closeInsertForm);

    row.appendChild(inp); row.appendChild(doneBtn); row.appendChild(cancelBtn);
    li.after(row);
    row._insertState = true;
    inp.focus();

    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') commitInsert();
      if (e.key === 'Escape') closeInsertForm();
    });
  }

  async function commitInsert() {
    if (!insertState) return;
    const row = insertState.li.nextElementSibling;
    if (!row || !row._insertState) return;
    const inp = row.querySelector('.step-insert-input');
    if (!inp) return;
    const text = inp.value.trim();
    if (!text) { showSnack('请输入步骤内容', true); return; }

    const { tid, afterIdx } = insertState;
    try {
      const upd = await api.addStep(tid, text, afterIdx + 1);
      const idx = tasks.findIndex(t => t.id === tid);
      if (idx >= 0) tasks[idx] = upd;
      render();
      showSnack('步骤已插入');
    } catch (e) { showSnack(e.message, true); }
    insertState = null;
  }

  function closeInsertForm() {
    if (!insertState) return;
    const row = insertState.li.nextElementSibling;
    if (row && row._insertState) row.remove();
    insertState = null;
  }

  // ---- AI 拆分步骤 ----
  async function doSplit(li, tid, idx, actsEl) {
    if (!aiMode) {
      showSnack('请先在设置中配置 API Key', true);
      openDrawer();
      return;
    }
    if (working) return;

    // 获取步骤文本
    const t = tasks.find(x => x.id === tid);
    if (!t || !t.steps[idx]) return;
    const stepText = t.steps[idx].text;

    working = true;
    const splitBtn = actsEl.querySelector('[data-act="split"]');
    splitBtn.classList.add('loading');
    splitBtn.textContent = '⏳';

    try {
      const upd = await api.splitStep(tid, idx);
      const ti = tasks.findIndex(x => x.id === tid);
      if (ti >= 0) tasks[ti] = upd;
      render();
      showSnack(`已拆出 ${upd.steps.length} 个子步骤`);
    } catch (e) {
      showSnack('AI 拆分失败: ' + (e.message || '未知错误'), true);
    } finally {
      working = false;
      splitBtn.classList.remove('loading');
      splitBtn.textContent = '⚡';
    }
  }

  // ==================== Drawer ====================
  function openDrawer() {
    drawerMask.classList.add('open');
    drawer.classList.add('open');
    drawerMsg.textContent = '';
    drawerMsg.className = 'drawer-msg';
    connBadge.textContent = '未检测';
    connBadge.className = 'conn-badge';
    apiKeyInput.type = 'password';
    apiKeyInput.value = '';

    api.config().then(c => {
      providerSel.value = c.provider || 'deepseek';
      onProviderChange();
      setTimeout(() => {
        const sm = c.model || ''; let m = false;
        for (const o of modelSel.options) {
          if (o.value === sm) { modelSel.value = sm; m = true; break; }
        }
        if (!m && sm) { modelSel.value = '__custom__'; modelInput.value = sm; }
        onModelChange();
      }, 60);
      if (c.provider === 'custom') baseUrlInput.value = c.base_url || '';
      if (c.has_key && c.key_full) {
        savedKey = c.key_full;
        apiKeyInput.value = savedKey;
        keyNote.textContent = '密钥已保存（点击 👁 可查看/隐藏）';
        keyNote.style.color = '#10b981';
      } else {
        savedKey = '';
        apiKeyInput.value = '';
        keyNote.textContent = 'Key 只存在本地服务器，不会上传';
        keyNote.style.color = '';
      }
    }).catch(() => {});
  }

  function closeDrawer() {
    drawerMask.classList.remove('open');
    drawer.classList.remove('open');
    cancelAllEdits();
  }

  function onProviderChange() {
    const p = providerSel.value; const info = providers[p]; const models = (info && info.models) || [];
    modelSel.innerHTML = '';
    models.forEach(m => {
      const o = document.createElement('option'); o.value = m.id;
      o.textContent = m.label + (m.tag ? ' (' + m.tag + ')' : '');
      modelSel.appendChild(o);
    });
    const co = document.createElement('option'); co.value = '__custom__'; co.textContent = '其他（手动输入）…';
    modelSel.appendChild(co);
    modelInput.style.display = 'none';
    customBlock.style.display = (p === 'custom') ? '' : 'none';
    if (info && info.home) {
      linkHome.href = info.home; linkHome.textContent = new URL(info.home).hostname || info.home;
      drawerLinkP.style.display = '';
    } else if (p === 'custom') { drawerLinkP.style.display = 'none'; }
    else { drawerLinkP.style.display = ''; }
  }

  function onModelChange() { modelInput.style.display = modelSel.value === '__custom__' ? '' : 'none'; }
  function getSelectedModel() { return modelSel.value === '__custom__' ? modelInput.value.trim() : modelSel.value; }

  async function doSave() {
    const provider = providerSel.value; const model = getSelectedModel();
    const keyVal = apiKeyInput.value.trim();
    const base_url = provider === 'custom' ? baseUrlInput.value.trim() : '';
    if (provider === 'custom' && !base_url) { drawerMsg.textContent = '自定义模式必须填接口地址'; drawerMsg.className = 'drawer-msg bad'; return; }
    if (!model) { drawerMsg.textContent = '请选择或输入模型'; drawerMsg.className = 'drawer-msg bad'; return; }
    drawerMsg.textContent = '保存中…'; drawerMsg.className = 'drawer-msg';
    try {
      const r = await api.saveConfig({ provider, model, base_url, api_key: keyVal });
      aiMode = r.ai_mode || r.has_key;
      connBadge.textContent = aiMode ? '已配置' : '未配置';
      connBadge.className = 'conn-badge ' + (aiMode ? 'on' : 'off');
      aiHint.style.display = aiMode ? '' : 'none';
      if (r.has_key) {
        if (keyVal) savedKey = keyVal;
        drawerMsg.textContent = '✅ 已保存，API 就绪'; drawerMsg.className = 'drawer-msg good';
        apiKeyInput.value = keyVal || savedKey;
        keyNote.textContent = '密钥已保存（点击 👁 可查看/隐藏）';
        keyNote.style.color = '#10b981';
      } else {
        savedKey = ''; drawerMsg.textContent = '⚠ 已保存，但 API Key 为空';
        drawerMsg.className = 'drawer-msg bad'; apiKeyInput.value = '';
        keyNote.textContent = 'Key 只存在本地服务器，不会上传'; keyNote.style.color = '';
      }
    } catch (e) { drawerMsg.textContent = e.message; drawerMsg.className = 'drawer-msg bad'; }
  }

  async function doTest() {
    drawerMsg.textContent = '测试中…'; drawerMsg.className = 'drawer-msg';
    try {
      const r = await api.test();
      if (r.ok) {
        drawerMsg.textContent = `✅ 连接成功！${r.latency_ms}ms`;
        drawerMsg.className = 'drawer-msg good';
        connBadge.textContent = '连接成功'; connBadge.className = 'conn-badge on';
      } else {
        drawerMsg.textContent = '❌ ' + r.error; drawerMsg.className = 'drawer-msg bad';
        connBadge.textContent = '连接失败'; connBadge.className = 'conn-badge off';
      }
    } catch (e) {
      drawerMsg.textContent = '❌ ' + e.message; drawerMsg.className = 'drawer-msg bad';
      connBadge.textContent = '异常'; connBadge.className = 'conn-badge off';
    }
  }

  // ==================== Events ====================
  splitBtn.addEventListener('click', aiSplit);
  confirmBtn.addEventListener('click', confirm);
  taskInput.addEventListener('keydown', e => { if (e.key === 'Enter') aiSplit(); });
  $('btnSettings').addEventListener('click', openDrawer);
  $('drawerClose').addEventListener('click', closeDrawer);
  drawerMask.addEventListener('click', closeDrawer);
  $('btnSave').addEventListener('click', doSave);
  $('btnTest').addEventListener('click', doTest);
  $('btnToggleKey').addEventListener('click', () => {
    apiKeyInput.type = apiKeyInput.type === 'password' ? 'text' : 'password';
  });
  providerSel.addEventListener('change', onProviderChange);
  modelSel.addEventListener('change', onModelChange);

  document.querySelectorAll('.chip').forEach(el => {
    el.addEventListener('click', () => { taskInput.value = el.dataset.text; aiSplit(); });
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (drawer.classList.contains('open')) closeDrawer();
      cancelAllEdits();
    }
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.step-editing') && !e.target.closest('.step-insert-form')) {
      cancelAllEdits();
    }
  });

  // ==================== Utilities ====================
  let snackId;
  function showSnack(msg, isErr) {
    snack.textContent = msg;
    snack.className = 'snack show' + (isErr ? ' err' : '');
    clearTimeout(snackId);
    snackId = setTimeout(() => snack.className = 'snack', 2600);
  }

  function escHtml(s) {
    const d = document.createElement('div'); d.textContent = s; return d.innerHTML;
  }

  function pickEmoji(title) {
    const map = { '开发':'💻','写':'✍','学':'📖','读书':'📚','做':'🔨','准备':'🎯','策划':'🗺','旅行':'✈','旅游':'✈','露营':'⛺','生日':'🎂','礼物':'🎁','做饭':'🍳','健身':'💪','跑步':'🏃','App':'📱','网站':'🌐','设计':'🎨','理财':'💰','存钱':'🐷','打扫':'🧹','整理':'🗂','搬家':'📦','面试':'🤝','考试':'📝','妈妈':'👩','爸爸':'👨','女朋友':'❤️','吉他':'🎸','琴':'🎹' };
    for (const [k, v] of Object.entries(map)) if (title.includes(k)) return v;
    return '📌';
  }
})();
