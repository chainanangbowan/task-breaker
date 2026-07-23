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
  let guestMode = false;  // 访客模式：开箱即用，无需配 Key
  let connHistory = null; // 连接状态缓存 {provider,model,keyHash,ok,latency}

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
    aiCreate(title)   { return this.req('/api/tasks', { method:'POST', body:JSON.stringify({title, guest_mode: guestMode}) }); },
    guestQuota()      { return this.req('/api/guest/quota'); },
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
    test(opts)        { return this.req('/api/test', { method:'POST', body: JSON.stringify(opts || {}) }); },
    // 象限
    quadrant()        { return this.req('/api/quadrant'); },
    quadrantAdd(t,q)  { return this.req('/api/quadrant', { method:'POST', body:JSON.stringify({text:t, quadrant:q}) }); },
    quadrantDel(id)   { return this.req(`/api/quadrant/${id}`, { method:'DELETE' }); },
    quadrantClassify(){ return this.req('/api/quadrant/classify', { method:'POST' }); },
  };

  // ---- 三模式切换 ----
  const appLayout = document.getElementById('appLayout');

  // 给每个 mode-stage 插入竖排标签（窄条状态显示用）
  document.querySelectorAll('.app-mode').forEach(m => {
    const stage = m.querySelector('.mode-stage');
    if (stage && !stage.querySelector('.strip-label')) {
      const lbl = document.createElement('div');
      lbl.className = 'strip-label';
      const mode = m.dataset.mode;
      lbl.textContent = mode === 'split' ? '拆 分' : mode === 'quadrant' ? '象 限' : '计 时';
      lbl.addEventListener('click', (e) => {
        e.stopPropagation();
        switchMode(mode);
      });
      stage.appendChild(lbl);
    }
    // 窄条本体也可点击
    m.addEventListener('click', () => {
      if (m.dataset.current !== 'true') switchMode(m.dataset.mode);
    });
  });

  function switchMode(mode) {
    // 透明动画
    appLayout.classList.add('switching');
    setTimeout(() => appLayout.classList.remove('switching'), 500);
    
    appLayout.setAttribute('data-active', mode);
    // 更新 data-current
    document.querySelectorAll('.app-mode').forEach(m => {
      m.dataset.current = (m.dataset.mode === mode) ? 'true' : 'false';
    });
    // 同步顶部三段开关（三个实例都更新）
    document.querySelectorAll('.mode-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.mode === mode);
    });
    // 计时器如果离开页面，暂停
    if (mode !== 'timer' && timerState.running) {
      pauseTimer();
    }
    localStorage.setItem('tb-mode', mode);
  }

  // 顶部三段开关
  document.querySelectorAll('.mode-btn').forEach(b => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      switchMode(b.dataset.mode);
    });
  });

  // ---- 计时器 ----
  const timerDisplay = document.getElementById('timerDisplay');
  const btnTimerStart = document.getElementById('btnTimerStart');
  const btnTimerPause = document.getElementById('btnTimerPause');
  const btnTimerReset = document.getElementById('btnTimerReset');
  const timerPresets = document.getElementById('timerPresets');

  const timerState = {
    total: 0,
    remaining: 0,
    running: false,
    intervalId: null,
  };

  // 初始化当前模式（必须放在 timerState 声明之后，否则 switchMode 访问 timerState 会触发 TDZ）
  const initMode = localStorage.getItem('tb-mode') || 'split';
  switchMode(initMode);

  // 计时器右侧待办列表
  let timerTodos = [];

  function stepTimeHint(text) {
    // 根据步骤内容推测建议专注时长（秒）
    const t = text.toLowerCase();
    if (/下载|安装|打开|搜索|登录|注册|粘贴|复制/.test(t)) return 180;   // 3min
    if (/阅读|看.*章|浏览|翻/.test(t)) return 600;                        // 10min
    if (/练习|写.*码|开发|调试|配置/.test(t)) return 1500;                 // 25min
    if (/学习|教程|课程|看.*视频/.test(t)) return 1500;                    // 25min
    if (/整理|规划|计划|列.*清单/.test(t)) return 300;                     // 5min
    return 600; // 默认 10min
  }

  function renderTimerTodos() {
    const el = document.getElementById('timerTodoList');
    if (!el) return;
    el.innerHTML = timerTodos.map((t, i) => {
      const hasSteps = t.steps && t.steps.length;
      const stepsHtml = hasSteps
        ? `<div class="timer-steps-list">${t.steps.map((s, si) =>
          `<div class="timer-step-row" data-idx="${i}" data-si="${si}">
            <span class="timer-step-text">• ${escHtml(s.text)}</span>
            <button class="timer-step-quick" data-sec="${stepTimeHint(s.text)}" title="快捷计时">⏱ ${Math.round(stepTimeHint(s.text)/60)}分</button>
          </div>`).join('')}</div>`
        : '';
      const collapsedClass = hasSteps && t.collapsed ? ' collapsed' : '';
      const arrow = hasSteps ? '<span class="timer-todo-arrow">▼</span>' : '';
      return `<div class="timer-todo-item${t.done ? ' done' : ''}${collapsedClass}" data-idx="${i}">
        <div class="timer-todo-head">
          <span class="timer-todo-dot"></span>
          <span class="timer-todo-text">${escHtml(t.text)}</span>
          ${arrow}
        </div>
        ${stepsHtml}
      </div>`;
    }).join('');

    // 勾选完成
    el.querySelectorAll('.timer-todo-dot').forEach(dot => {
      dot.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = Number(dot.closest('.timer-todo-item').dataset.idx);
        if (timerTodos[idx]) {
          timerTodos[idx].done = !timerTodos[idx].done;
          renderTimerTodos();
        }
      });
    });
    // 折叠/展开：点击标题行
    el.querySelectorAll('.timer-todo-head').forEach(head => {
      head.addEventListener('click', (e) => {
        if (e.target.closest('.timer-todo-dot')) return;
        const idx = Number(head.closest('.timer-todo-item').dataset.idx);
        if (timerTodos[idx] && timerTodos[idx].steps && timerTodos[idx].steps.length) {
          timerTodos[idx].collapsed = !timerTodos[idx].collapsed;
          renderTimerTodos();
        }
      });
    });
    // 快捷计时
    el.querySelectorAll('.timer-step-quick').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const sec = Number(btn.dataset.sec);
        if (timerState.running) pauseTimer();
        setTimer(sec);
        startTimer();
        showSnack(`已开始 ${Math.round(sec/60)} 分钟计时`);
      });
    });
    // 点击步骤行也可以快捷计时
    el.querySelectorAll('.timer-step-row').forEach(row => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('.timer-step-quick')) return;
        const sec = Number(row.querySelector('.timer-step-quick').dataset.sec);
        if (timerState.running) pauseTimer();
        setTimer(sec);
        startTimer();
        showSnack(`已开始 ${Math.round(sec/60)} 分钟计时`);
      });
    });
  }

  const btnTimerImport = document.getElementById('btnTimerImport');
  btnTimerImport.addEventListener('click', async () => {
    try {
      const ts = await api.tasks();
      if (!ts.length) { showSnack('拆分中无任务', true); return; }
      const newTodos = [];
      for (const t of ts) {
        if (!timerTodos.some(td => td.text === t.title)) {
          newTodos.push({
            text: t.title,
            done: false,
            steps: (t.steps || []).map(s => ({ text: s.text })),
          });
        }
      }
      if (!newTodos.length) { showSnack('没有新任务可导入'); return; }
      timerTodos = [...timerTodos, ...newTodos];
      renderTimerTodos();
      showSnack(`已导入 ${newTodos.length} 个任务（含步骤）`);
    } catch (e) { showSnack(e.message, true); }
  });

  function formatTime(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function renderTimer() {
    timerDisplay.textContent = formatTime(Math.max(0, timerState.remaining));
    document.querySelectorAll('.preset').forEach(p => {
      p.classList.toggle('active', !timerState.running && Number(p.dataset.sec) === timerState.total);
    });
  }

  function setTimer(sec) {
    timerState.total = sec;
    timerState.remaining = sec;
    timerState.running = false;
    if (timerState.intervalId) { clearInterval(timerState.intervalId); timerState.intervalId = null; }
    btnTimerStart.textContent = '开始';
    btnTimerStart.classList.remove('running');
    btnTimerPause.style.display = 'none';
    renderTimer();
  }

  function startTimer() {
    if (timerState.remaining <= 0) return;
    timerState.running = true;
    btnTimerStart.textContent = '运行中…';
    btnTimerStart.classList.add('running');
    btnTimerPause.style.display = '';
    timerState.intervalId = setInterval(() => {
      timerState.remaining--;
      if (timerState.remaining <= 0) {
        timerState.remaining = 0;
        renderTimer();
        pauseTimer();
        timerDone();
        return;
      }
      renderTimer();
    }, 1000);
    renderTimer();
  }

  function pauseTimer() {
    timerState.running = false;
    if (timerState.intervalId) { clearInterval(timerState.intervalId); timerState.intervalId = null; }
    btnTimerStart.textContent = timerState.remaining < timerState.total ? '继续' : '开始';
    btnTimerStart.classList.remove('running');
    btnTimerPause.style.display = 'none';
  }

  function resetTimer() {
    if (timerState.intervalId) { clearInterval(timerState.intervalId); }
    setTimer(timerState.total || 0);
  }

  function timerDone() {
    try {
      // 简单反馈
      showSnack('⏰ 时间到！');
      // 简单声音（用 Audio API）
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 800;
      osc.type = 'sine';
      osc.connect(gain);
      gain.connect(ctx.destination);
      gain.gain.setValueAtTime(0.2, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 1.2);
      osc.start();
      osc.stop(ctx.currentTime + 1.2);
    } catch (e) { /* 音频可能失败，忽略 */ }
  }

  // 预设时间按钮
  timerPresets.addEventListener('click', (e) => {
    const t = e.target.closest('.preset');
    if (!t) return;
    const sec = Number(t.dataset.sec);
    if (timerState.running) pauseTimer();
    setTimer(sec);
  });

  btnTimerStart.addEventListener('click', () => {
    if (timerState.remaining <= 0 && timerState.total > 0) {
      // 时间到后回到完整时间
      setTimer(timerState.total);
      return;
    }
    if (timerState.running) return;
    startTimer();
  });
  btnTimerPause.addEventListener('click', pauseTimer);
  btnTimerReset.addEventListener('click', resetTimer);

  // 初始化显示
  setTimer(0);
  timerDisplay.textContent = '00:00';

  // ---- 象限 ----
  let quadrantItems = [];

  async function loadQuadrant() {
    try { quadrantItems = await api.quadrant(); } catch (_) { quadrantItems = []; }
    renderQuadrant();
  }

  function renderQuadrant() {
    for (let q = 1; q <= 4; q++) {
      const el = document.querySelector(`.q-items[data-q="${q}"]`);
      if (!el) continue;
      const items = quadrantItems.filter(i => i.quadrant === q);
      el.innerHTML = items.map(i =>
        `<div class="q-item">
          <span class="q-item-text">${escHtml(i.task_text)}</span>
          <button class="q-item-kill" data-id="${i.id}" title="删除">×</button>
        </div>`
      ).join('');
    }
    // 删除按钮事件
    document.querySelectorAll('.q-item-kill').forEach(b => {
      b.addEventListener('click', async (e) => {
        e.stopPropagation();
        const id = b.dataset.id;
        try {
          await api.quadrantDel(id);
          quadrantItems = quadrantItems.filter(i => i.id !== id);
          renderQuadrant();
        } catch (err) { showSnack(err.message, true); }
      });
    });
  }

  // + 号
  document.querySelectorAll('.q-add').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const q = Number(btn.dataset.q);
      const cell = btn.closest('.q-cell');
      // 移除已有输入框
      cell.querySelectorAll('.q-input-row').forEach(r => r.remove());
      const row = document.createElement('div');
      row.className = 'q-input-row';
      const inp = document.createElement('input');
      inp.className = 'q-input'; inp.placeholder = '输入一项…';
      row.appendChild(inp);
      cell.appendChild(row);
      inp.focus();
      const addItem = async () => {
        const t = inp.value.trim(); if (!t) { row.remove(); return; }
        try {
          const item = await api.quadrantAdd(t, q);
          quadrantItems.unshift(item);
          renderQuadrant();
        } catch (err) { showSnack(err.message, true); }
        row.remove();
      };
      inp.addEventListener('keydown', ev => { if (ev.key === 'Enter') addItem(); });
      inp.addEventListener('blur', () => setTimeout(() => { if (row.parentNode) row.remove(); }, 200));
    });
  });

  // AI 填写
  const btnQuadrantAI = document.getElementById('btnQuadrantAI');
  btnQuadrantAI.addEventListener('click', async () => {
    if (!aiMode) { showSnack('请先配置 API Key', true); openDrawer(); return; }
    btnQuadrantAI.disabled = true;
    btnQuadrantAI.textContent = '⏳ 分析中…';
    try {
      const r = await api.quadrantClassify();
      if (r.items && r.items.length) {
        quadrantItems = [...r.items, ...quadrantItems];
        renderQuadrant();
        showSnack(`AI 已将 ${r.items.length} 个任务分类`);
      } else {
        showSnack('AI 未返回分类结果', true);
      }
    } catch (e) { showSnack(e.message, true); }
    btnQuadrantAI.disabled = false;
    btnQuadrantAI.textContent = '⚡ AI 填写';
  });

  // 切到象限时加载
  loadQuadrant();

  // ---- 访客模式 & 连接状态初始化 ----
  guestMode = localStorage.getItem('tb-guest') === '1';
  // 连接状态持久化：仅当 provider/model/key 没变时保留上一次的测试结果
  const lastConn = localStorage.getItem('tb-conn-status'); // {provider,model,keyHash,ok,latency}
  if (lastConn) {
    try { connHistory = JSON.parse(lastConn); } catch(_) { connHistory = null; }
  }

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

    // 连接状态持久化：provider / model / key 没变时复用旧的检测结果
    if (connHistory && !guestMode) {
      api.config().then(c => {
        if (c.provider === connHistory.provider && c.model === connHistory.model && c.has_key) {
          connBadge.textContent = connHistory.ok ? `✓ ${connHistory.latency}ms` : '✗ 失败';
          connBadge.className = 'conn-badge ' + (connHistory.ok ? 'good' : 'bad');
        }
      }).catch(()=>{});
    }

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

    // 访客模式切换
    const gt = $('guestToggle');
    if (gt) {
      gt.checked = guestMode;
      gt.addEventListener('change', () => {
        guestMode = gt.checked;
        localStorage.setItem('tb-guest', guestMode ? '1' : '0');
        // 访客模式开启时冻结配置字段，测试连接按钮和保存按钮除外
        const fields = [providerSel, modelSel, modelInput, apiKeyInput, $('baseUrlInput')];
        fields.forEach(f => { if(f) f.disabled = guestMode; });
        $('btnSave').disabled = guestMode;
        $('guestQuota').style.display = guestMode ? '' : 'none';
        if (guestMode) {
          $('connBadge').textContent = '访客模式';
          $('connBadge').className = 'conn-badge good';
          api.guestQuota().then(q => {
            let html = `今日: ${q.ip_used}/${q.ip_limit} 次 | 服务器: ${q.total_used}/${q.total_limit} 次`;
            if (q.ip_used >= q.ip_limit) html += ' (已用尽)';
            $('guestQuota').textContent = html;
          }).catch(()=>{});
        } else {
          $('connBadge').textContent = '未检测';
          $('connBadge').className = 'conn-badge';
          $('guestQuota').textContent = '';
        }
      });
      guestMode = gt.checked;
    }
    // 刷新配额显示
    if (guestMode) {
      api.guestQuota().then(q => {
        $('guestQuota').textContent = `今日: ${q.ip_used}/${q.ip_limit} 次 | 服务器: ${q.total_used}/${q.total_limit} 次 (${q.ip_used >= q.ip_limit ? '已用尽' : q.ip_limit - q.ip_used + ' 次剩余'})`;
      }).catch(()=>{});
    }
    $('guestQuota').style.display = guestMode ? '' : 'none';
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
    // 自定义服务商没有预设模型列表，直接切到手动输入
    if (p === 'custom' || models.length === 0) {
      modelSel.value = '__custom__';
    }
    onModelChange();   // 根据选中值自动显示/隐藏手动输入框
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
      const r = await api.test({ guest_mode: guestMode });
      if (r.ok) {
        const tag = r.guest_mode ? '🧑‍🤝‍🧑 访客' : '✅';
        const info = r.provider && r.model ? ` | ${r.provider} / ${r.model}` : '';
        drawerMsg.textContent = `✅ 连接成功！${r.latency_ms}ms${info}${r.reply ? ' | 回复: ' + r.reply : ''}`;
        drawerMsg.className = 'drawer-msg good';
        connBadge.textContent = r.guest_mode ? '访客' : '已连接'; connBadge.className = 'conn-badge on';
        connHistory = { provider: providerSel.value, model: modelSel.value,
                        keyHash: (savedKey || '').substr(0, 10),
                        ok: true, latency: r.latency_ms, guest: !!r.guest_mode };
        localStorage.setItem('tb-conn-status', JSON.stringify(connHistory));
      } else {
        drawerMsg.textContent = '❌ ' + r.error; drawerMsg.className = 'drawer-msg bad';
        connBadge.textContent = '连接失败'; connBadge.className = 'conn-badge off';
        connHistory = null;
        localStorage.removeItem('tb-conn-status');
      }
    } catch (e) {
      drawerMsg.textContent = '❌ ' + e.message; drawerMsg.className = 'drawer-msg bad';
      connBadge.textContent = '异常'; connBadge.className = 'conn-badge off';
      connHistory = null;
      localStorage.removeItem('tb-conn-status');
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

