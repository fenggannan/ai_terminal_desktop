// AI 助手 · 网页版前端（原生 JavaScript，无依赖）
(function () {
'use strict';

const TOKEN = document.querySelector('meta[name="csrf-token"]').content;
const $ = (id) => document.getElementById(id);
const chat = $('chat');
const input = $('input');
const providerSel = $('provider');
const modelSel = $('model');
const thinkChk = $('think');
const btnSend = $('btn-send');
const btnStop = $('btn-stop');
const btnClear = $('btn-clear');
const statusEl = $('status');
const dlg = $('settings');
const providerList = $('provider-list');
const fName = $('f-name');
const fBase = $('f-base');
const fKey = $('f-key');
const fModels = $('f-models');
const btnShowKey = $('btn-showkey');
const attachList = $('attach-list');
const btnAttach = $('btn-attach');
const attFile = $('att-file');
const composerCard = $('composer-card');
const sessionListEl = $('session-list');
const wsListEl = $('ws-list');
const btnAddWs = $('btn-add-ws');
const btnNewSession = $('btn-newsession');
const permissionSel = $('permission');
const welcome = $('welcome');
const wWorkspace = $('w-workspace');
const wProvider = $('w-provider');
const wModel = $('w-model');
const wPermission = $('w-permission');
const wInput = $('w-input');
const wNote = $('w-note');
const wSend = $('w-send');

const state = {
  messages: [],       // 对话历史（不含系统提示词，那个由服务端统一添加）
  images: [],         // 待发送的图片 [{dataUrl, name}]
  sessionId: '',      // 当前会话id（工作区里的一条记录）
  sessions: [],       // 工作区里的会话列表
  permission: 'workspace',   // 权限限制：readonly 仅可查看 / workspace 工作区内修改 / full 完全权限
  workspace: '',       // 工作区文件夹名（显示用）
  workspacePath: '',   // 工作区文件夹完整路径
  workspaces: [],      // 工作区列表 [{path,name}]
  generating: false,
  controller: null,   // 当前这次回答的取消控制器
  providers: [],
  currentProvider: '',
  currentModel: '',
  draft: [],          // 设置窗口里的编辑副本，点保存才生效
  draftIndex: -1,
  wsAdding: false,    // 防重复点“添加工作区”
};

// ---------- 与服务端通信 ----------
async function api(pathname, opts) {
  const o = opts || {};
  const init = { method: o.method || 'GET', headers: { 'X-Token': TOKEN } };
  if (o.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(o.body);
  }
  if (o.signal) init.signal = o.signal;
  const resp = await fetch(pathname, init);
  if (!resp.ok) {
    let text = '';
    try {
      text = (await resp.json()).error || '';
    } catch (err) {
      // 响应不是JSON就用默认提示
    }
    throw new Error(text || ('请求失败（HTTP ' + resp.status + '）'));
  }
  return o.raw ? resp : resp.json();
}

// 逐条读出服务端推来的事件（SSE格式：每条事件以空行结尾）
async function* readSSE(resp) {
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    buffer += decoder.decode(step.value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of block.split('\n')) {
        if (!line.startsWith('data:')) continue;
        try {
          yield JSON.parse(line.slice(5).trim());
        } catch (err) {
          // 坏帧忽略
        }
      }
    }
  }
  // 服务端最后一帧可能没等到空行连接就断了，这里把残帧也读掉
  if (buffer.trim()) {
    for (const line of buffer.split('\n')) {
      if (!line.startsWith('data:')) continue;
      try {
        yield JSON.parse(line.slice(5).trim());
      } catch (err) {
        // 坏帧忽略
      }
    }
  }
}

// ---------- 界面小工具 ----------
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function scrollBottom() {
  chat.scrollTop = chat.scrollHeight;
}

function setStatus(text) {
  statusEl.textContent = text || ('供应商：' + (state.currentProvider || '未设置')
    + '    模型：' + (state.currentModel || '未设置'));
}

function setBusy(on) {
  btnSend.disabled = on;
  btnStop.disabled = !on;
  btnSend.hidden = on;     // 生成中：↑ 换成 ■
  btnStop.hidden = !on;
  if (on) {
    setStatus('正在生成…（' + (state.currentProvider || '未设置') + ' / ' + state.currentModel + '）');
  } else {
    setStatus('');
  }
}

function notice(text) {
  if (welcome && !welcome.hidden) {
    // 欢迎页盖住了聊天区，提示显示在欢迎卡片里，否则用户看不到
    wNote.textContent = text;
    wNote.hidden = false;
    return;
  }
  chat.appendChild(el('div', 'notice', text));
  scrollBottom();
}

function currentProvider() {
  return state.providers.find((p) => p.name === state.currentProvider) || null;
}

// ---------- 供应商 / 模型 ----------
function applyConfig(cfg) {
  state.providers = cfg.providers;
  state.currentProvider = cfg.current_provider;
  state.currentModel = cfg.current_model;
  providerSel.textContent = '';
  if (!state.providers.length) {
    const placeholder = el('option', '', '（未设置）');
    placeholder.value = '';
    providerSel.appendChild(placeholder);
  }
  for (const p of state.providers) providerSel.appendChild(el('option', '', p.name));
  providerSel.value = state.currentProvider;
  state.permission = cfg.permission || 'workspace';
  permissionSel.value = state.permission;
  applyWorkspaces(cfg);
  updateModelList();
  syncWelcome();
  setStatus();
}

function updateModelList() {
  const p = currentProvider();
  const models = p ? p.models.slice() : [];
  if (state.currentModel && models.indexOf(state.currentModel) < 0) models.unshift(state.currentModel);
  modelSel.textContent = '';
  if (!models.length) {
    const empty = el('option', '', '（未设置）');
    empty.value = '';
    modelSel.appendChild(empty);
  }
  for (const m of models) {
    const opt = el('option', '', m);
    opt.value = m;
    modelSel.appendChild(opt);
  }
  const custom = el('option', '', '自定义…');
  custom.value = '__custom__';
  modelSel.appendChild(custom);
  modelSel.value = state.currentModel || models[0] || '';
  syncWelcome();
}

// ---------- 工作区多开 ----------
function applyWorkspaces(payload) {
  const full = payload.workspacePath || payload.workspace || '';
  state.workspacePath = full;
  state.workspace = full ? (full.split(/[\\/]/).filter(Boolean).pop() || full) : '';
  if (Array.isArray(payload.workspaces)) state.workspaces = payload.workspaces;
  renderWsList();
  syncWelcome();
}

function wsKey(p) {
  return String(p || '').replace(/[\\/]+$/, '').toLowerCase();
}

function workspaceOf(s) {
  return s.workspace || state.workspacePath;
}

function sessionsUnder(w) {
  return state.sessions
    .filter((s) => wsKey(workspaceOf(s)) === wsKey(w.path))
    .sort((a, b) => (b.updated || 0) - (a.updated || 0));
}

function sessionItem(s) {
  const li = el('li', 'sess-item' + (s.id === state.sessionId ? ' selected' : ''));
  li.title = s.title || '新会话';
  li.appendChild(el('span', 'sess-dot', '💬'));
  li.appendChild(el('span', 'sess-title', s.title || '新会话'));
  const del = el('button', 'sess-del', '×');
  del.title = '删除会话';
  del.addEventListener('click', (ev) => {
    ev.stopPropagation();
    deleteSession(s.id);
  });
  li.appendChild(del);
  li.addEventListener('click', () => openSession(s.id));
  return li;
}

function renderWsList() {
  wsListEl.textContent = '';
  for (const w of state.workspaces) {
    const li = el('li', 'ws-item' + (wsKey(w.path) === wsKey(state.workspacePath) ? ' current' : ''));
    const row = el('div', 'ws-row');
    row.title = w.path;
    row.appendChild(el('span', 'ws-icon', '📁'));
    row.appendChild(el('span', 'ws-name', w.name || w.path));
    row.addEventListener('click', () => switchWorkspace(w.path));
    if (state.workspaces.length > 1) {
      const del = el('button', 'ws-del', '×');
      del.title = '从列表移除这个工作区（不会删除文件夹）';
      del.addEventListener('click', (ev) => {
        ev.stopPropagation();
        removeWorkspace(w.path);
      });
      row.appendChild(del);
    }
    li.appendChild(row);
    // 这个工作区里的会话，就挂在这个工作区下面
    const subs = sessionsUnder(w);
    if (subs.length) {
      const ul = el('ul', 'ws-sessions');
      for (const s of subs) ul.appendChild(sessionItem(s));
      li.appendChild(ul);
    }
    wsListEl.appendChild(li);
  }
  // 旧版本留下的、没有工作区记录的会话，归到“未分组”
  const known = state.workspaces.map((w) => wsKey(w.path));
  const orphans = state.sessions
    .filter((s) => known.indexOf(wsKey(workspaceOf(s))) < 0)
    .sort((a, b) => (b.updated || 0) - (a.updated || 0));
  if (orphans.length) {
    const li = el('li', 'ws-item');
    li.appendChild(el('div', 'ws-row ws-orphan', '未分组会话'));
    const ul = el('ul', 'ws-sessions');
    for (const s of orphans) ul.appendChild(sessionItem(s));
    li.appendChild(ul);
    wsListEl.appendChild(li);
  }
}

async function loadConfig() {
  try {
    applyConfig(await api('/api/config'));
  } catch (err) {
    notice('读取配置失败：' + err.message);
  }
}

function saveSelection() {
  if (!state.currentProvider) return;
  api('/api/selection', {
    method: 'POST',
    body: {
      current_provider: state.currentProvider,
      current_model: state.currentModel,
      permission: state.permission,
    },
  }).catch((err) => notice('保存当前模型失败：' + err.message));
}

function onPermChange() {
  state.permission = permissionSel.value;
  saveSelection();
}

function onProviderChange() {
  state.currentProvider = providerSel.value;
  const p = currentProvider();
  state.currentModel = p && p.models[0] ? p.models[0] : '';
  updateModelList();
  setStatus();
  saveSelection();
}

function onModelChange() {
  let value = modelSel.value;
  if (value === '__custom__') {
    const picked = window.prompt('输入模型名', state.currentModel || '');
    if (!picked || !picked.trim()) {
      modelSel.value = state.currentModel;
      return;
    }
    value = picked.trim();
  }
  if (!value || value === state.currentModel) return;
  state.currentModel = value;
  updateModelList();
  setStatus();
  saveSelection();
}

// ---------- 工作区 / 会话 ----------
function renderSessionList() {
  // 会话按所属工作区分组，直接画在工作区列表里
  if (sessionListEl) sessionListEl.textContent = '';
  renderWsList();
}

async function deleteSession(id) {
  if (state.generating) {
    notice('AI正在回答中，请先停止或等完成再删除会话。');
    return;
  }
  if (!window.confirm('确定删除这个会话吗？')) return;
  try {
    await api('/api/session_delete', { method: 'POST', body: { id: id } });
    state.sessions = state.sessions.filter((x) => x.id !== id);
    if (id === state.sessionId) {
      state.sessionId = '';
      if (state.sessions.length) {
        await openSession(state.sessions[0].id);
      } else {
        await newSession();
      }
    }
    renderSessionList();
  } catch (err) {
    notice('删除会话失败：' + err.message);
  }
}

async function addWorkspace() {
  if (state.wsAdding) return;
  const picked = window.prompt('添加工作区：请输入文件夹的完整路径（直接回车 = 添加当前目录）', state.workspacePath || '');
  if (!picked || !picked.trim()) return;
  state.wsAdding = true;
  try {
    // switch:false —— 添加目录只进列表，不把当前工作区切走
    const r = await api('/api/workspace', { method: 'POST', body: { path: picked.trim(), switch: false } });
    applyWorkspaces(r);
    if (r.added) notice('已添加工作区（当前工作区不变）：' + (r.addedPath || picked.trim()));
    else if (r.switched) notice('工作区已切换：' + r.workspacePath);
    else if (r.workspacePath) notice('这个目录本来就在列表里；当前仍是：' + r.workspacePath);
    else notice('这个目录本来就在列表里。');
  } catch (err) {
    notice('添加工作区失败：' + err.message);
  } finally {
    state.wsAdding = false;
  }
}

async function switchWorkspace(p) {
  if (!p || p === state.workspacePath) return;
  if (state.generating) {
    notice('AI正在回答中，请等完成或停止后再切换工作区。');
    return;
  }
  try {
    const r = await api('/api/workspace', { method: 'POST', body: { path: p } });
    applyWorkspaces(r);
    notice(r.switched ? '工作区已切换：' + r.workspacePath : '已经在当前工作区。');
  } catch (err) {
    notice('切换工作区失败：' + err.message);
  }
}

async function removeWorkspace(p) {
  if (!window.confirm('从工作区列表移除？不会删除文件夹。\n' + p)) return;
  try {
    const r = await api('/api/workspace_remove', { method: 'POST', body: { path: p } });
    applyWorkspaces(r);
    notice('已移除工作区：' + p);
  } catch (err) {
    notice('移除工作区失败：' + err.message);
  }
}

function sessionTitleFromMessages() {
  const first = state.messages.find((m) => m.role === 'user');
  if (!first) return '新会话';
  let text = '';
  if (typeof first.content === 'string') {
    text = first.content;
  } else if (Array.isArray(first.content)) {
    text = first.content.filter((p) => p && p.type === 'text').map((p) => p.text).join(' ');
  }
  text = String(text || '').replace(/\s+/g, ' ').trim();
  if (!text) return '新会话';
  return text.length > 18 ? text.slice(0, 18) + '…' : text;
}

async function saveSession() {
  if (!state.sessionId) return;
  const title = sessionTitleFromMessages();
  try {
    await api('/api/session', {
      method: 'POST',
      body: { id: state.sessionId, title: title, messages: state.messages, savedAt: Date.now() },
    });
    const s = state.sessions.find((x) => x.id === state.sessionId);
    if (s) {
      s.title = title;
      s.updated = Date.now();
    }
    state.sessions.sort((a, b) => (b.updated || 0) - (a.updated || 0));
    renderSessionList();
  } catch (err) {
    // 存会话失败不打断对话
  }
}

async function loadSessions() {
  try {
    const r = await api('/api/sessions');
    state.sessions = r.sessions || [];
    applyWorkspaces(r);
    renderSessionList();
  } catch (err) {
    notice('读取会话列表失败：' + err.message);
  }
}

async function newSession() {
  if (state.generating) {
    notice('AI正在回答中，请等待完成或停止后再新建会话。');
    return;
  }
  try {
    const r = await api('/api/sessions', { method: 'POST', body: {} });
    state.sessions.unshift({
      id: r.id,
      title: r.title || '新会话',
      updated: r.updated || Date.now(),
      workspace: r.workspace || state.workspacePath,
    });
    state.sessionId = r.id;
    state.messages = [];
    state.images = [];
    renderAttach();
    chat.textContent = '';
    renderSessionList();
    notice('新会话已创建，开始聊天吧！');
    showWelcome();
  } catch (err) {
    notice('新建会话失败：' + err.message);
  }
}

async function openSession(id) {
  if (id === state.sessionId) return;
  if (state.generating) {
    notice('AI正在回答中，请等待完成或停止后再切换会话。');
    return;
  }
  try {
    const s = await api('/api/session?id=' + encodeURIComponent(id));
    // 会话属于哪个工作区，就先把当前工作区切过去，工具调用才落在同一个目录里
    if (s.workspace && wsKey(s.workspace) !== wsKey(state.workspacePath)) {
      await switchWorkspace(s.workspace);
    }
    state.sessionId = s.id;
    state.messages = s.messages || [];
    state.images = [];
    renderAttach();
    renderSessionList();
    renderHistory();
    maybeWelcome();
  } catch (err) {
    notice('打开会话失败：' + err.message);
  }
}

function renderHistory() {
  chat.textContent = '';
  for (const m of state.messages) {
    if (m.role === 'user') {
      let text = '';
      const images = [];
      if (typeof m.content === 'string') {
        text = m.content;
      } else if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part && part.type === 'text') text += (text ? '\n' : '') + part.text;
          else if (part && part.type === 'image_url' && part.image_url) images.push({ dataUrl: part.image_url.url });
        }
      }
      addUserMessage(text, images);
    } else if (m.role === 'assistant' && typeof m.content === 'string') {
      const wrap = el('div', 'msg ai');
      const body = el('div', 'body');
      renderRich(body, m.content);
      wrap.appendChild(body);
      chat.appendChild(wrap);
    }
  }
  scrollBottom();
}

async function initSessions() {
  await loadSessions();
  if (!state.sessions.length) {
    await newSession();
  } else if (state.sessions[0].id !== state.sessionId) {
    await openSession(state.sessions[0].id);
  }
}

// ---------- 对话显示 ----------
// 把文本按 ``` 代码块拆开显示；只用 textContent，不解析HTML，防止注入
function renderRich(container, text) {
  container.textContent = '';
  const parts = text.split('```');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (i % 2 === 1) {
      const pre = document.createElement('pre');
      pre.textContent = part.replace(/^[a-zA-Z0-9_+#-]*\r?\n/, '');   // 去掉开头的语言名
      container.appendChild(pre);
    } else {
      container.appendChild(el('div', 'para', part));
    }
  }
}

function addAI() {
  const wrap = el('div', 'msg ai');
  const retry = el('div', 'retry');
  const think = document.createElement('details');
  think.className = 'think';
  const summary = el('summary', '', '思考中…');
  const thinkBody = el('div', 'think-body');
  think.appendChild(summary);
  think.appendChild(thinkBody);
  const answerLabel = el('div', 'answer-label', '回答');
  const body = el('div', 'body');
  const files = el('div', 'files');
  const stateLine = el('div', 'state');
  retry.hidden = true;
  think.hidden = true;
  answerLabel.hidden = true;
  body.hidden = true;
  files.hidden = true;
  stateLine.hidden = true;
  wrap.appendChild(retry);
  wrap.appendChild(think);
  wrap.appendChild(answerLabel);
  wrap.appendChild(body);
  wrap.appendChild(files);
  wrap.appendChild(stateLine);
  chat.appendChild(wrap);
  scrollBottom();
  let ansText = '';
  let ansBox = null;
  const shown = new Set();   // 本回合已经显示过卡片的文件路径（去重用）
  return {
    retry(text) {
      retry.hidden = false;
      retry.textContent = text;
      scrollBottom();
    },
    clearRetry() {
      retry.hidden = true;
      retry.textContent = '';
    },
    think(text) {
      if (!thinkChk.checked) return;   // 关掉“深度思考”就不显示思考过程
      think.hidden = false;
      think.open = true;
      thinkBody.textContent = text;
      scrollBottom();
    },
    answer(text) {
      if (!think.hidden) {
        summary.textContent = '思考过程（点击折叠）';
        answerLabel.hidden = false;
      }
      body.hidden = false;
      ansText += text;
      if (!ansBox) {
        ansBox = el('div', 'answer-text');
        body.appendChild(ansBox);
      }
      renderRich(ansBox, ansText);
      scrollBottom();
    },
    toolCall(name, argsText) {
      if (!think.hidden) {
        summary.textContent = '思考过程（点击折叠）';
        answerLabel.hidden = false;
      }
      body.hidden = false;
      ansText = '';         // 工具调用之后的回答另起一块，不能把工具记录冲掉
      ansBox = null;
      body.appendChild(el('div', 'tool-call', '🔧 调用工具：' + name + ' ' + (argsText || '')));
      scrollBottom();
    },
    toolResult(name, output) {
      body.hidden = false;
      const box = el('div', 'tool-result');
      box.appendChild(el('div', 'result-title', '工具结果：' + name));
      const pre = document.createElement('pre');
      pre.textContent = output;
      box.appendChild(pre);
      body.appendChild(box);
      scrollBottom();
    },
    state(text, cls) {
      stateLine.hidden = false;
      stateLine.className = 'state' + (cls ? ' ' + cls : '');
      stateLine.textContent = text;
      scrollBottom();
    },
    file(info) {
      if (!info || !info.path || shown.has(info.path)) return;
      shown.add(info.path);
      files.hidden = false;
      files.appendChild(fileCard(info));
      scrollBottom();
    },
  };
}

// ---------- 文件卡片（AI 本回合产出的文件，回答结束后附在回答下方；不存进聊天记录） ----------
function formatSize(n) {
  const size = Number(n) || 0;
  if (size < 1024) return size + ' B';
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB';
  if (size < 1024 * 1024 * 1024) return (size / 1024 / 1024).toFixed(1) + ' MB';
  return (size / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

function fileIcon(name) {
  const ext = String(name).toLowerCase().split('.').pop();
  const icons = {
    html: '🌐', htm: '🌐', css: '🎨', js: '📜', mjs: '📜', json: '🧾', py: '🐍',
    md: '📄', txt: '📄', log: '📄', csv: '📊', xml: '🧾',
    png: '🖼️', jpg: '🖼️', jpeg: '🖼️', gif: '🖼️', webp: '🖼️', svg: '🖼️', bmp: '🖼️', ico: '🖼️',
    pdf: '📕', mp3: '🎵', wav: '🎵', ogg: '🎵', mp4: '🎬', webm: '🎬',
    zip: '📦', rar: '📦', '7z': '📦', exe: '⚙️', bat: '⚙️', cmd: '⚙️', sh: '⚙️',
  };
  return icons[ext] || '📎';
}

function fileUrl(info, download) {
  return '/api/file?path=' + encodeURIComponent(info.path) + '&token=' + encodeURIComponent(TOKEN)
    + (download ? '&download=1' : '');
}

function fileCard(info) {
  const card = el('div', 'file-card');
  const open = document.createElement('a');
  open.className = 'file-main';
  open.href = fileUrl(info, false);
  open.target = '_blank';
  open.rel = 'noopener';
  open.title = info.path;
  open.appendChild(el('span', 'file-icon', fileIcon(info.name)));
  const textBox = el('span', 'file-text');
  textBox.appendChild(el('span', 'file-name', info.name));
  textBox.appendChild(el('span', 'file-size', formatSize(info.size)));
  open.appendChild(textBox);
  card.appendChild(open);
  const actions = el('div', 'file-actions');
  const browse = document.createElement('a');
  browse.className = 'file-btn';
  browse.href = fileUrl(info, false);
  browse.target = '_blank';
  browse.rel = 'noopener';
  browse.textContent = '浏览';
  browse.title = '在浏览器里查看';
  actions.appendChild(browse);
  const openBtn = el('button', 'file-btn', '打开');
  openBtn.type = 'button';
  openBtn.title = '用系统默认程序打开';
  openBtn.addEventListener('click', async () => {
    openBtn.disabled = true;
    try {
      await api('/api/open', { method: 'POST', body: { path: info.path } });
    } catch (err) {
      notice('打开失败：' + err.message);
    } finally {
      openBtn.disabled = false;
    }
  });
  actions.appendChild(openBtn);
  card.appendChild(actions);
  return card;
}

function addUserMessage(text, images) {
  const wrap = el('div', 'msg user');
  if (text) wrap.appendChild(el('div', 'para', text));
  for (const img of images) {
    const pic = document.createElement('img');
    pic.src = img.dataUrl;
    pic.className = 'msg-pic';
    wrap.appendChild(pic);
  }
  chat.appendChild(wrap);
  scrollBottom();
}

// ---------- 图片附件 ----------
function renderAttach() {
  attachList.textContent = '';
  state.images.forEach((img, i) => {
    const chip = el('div', 'attach-item');
    const pic = document.createElement('img');
    pic.src = img.dataUrl;
    pic.className = 'attach-pic';
    chip.appendChild(pic);
    const del = el('button', 'attach-del', '×');
    del.addEventListener('click', () => {
      state.images.splice(i, 1);
      renderAttach();
    });
    chip.appendChild(del);
    attachList.appendChild(chip);
  });
  attachList.hidden = state.images.length === 0;
}

// 把图片文件读成 data URL
function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => {
      const result = typeof fr.result === 'string' ? fr.result : '';
      if (!result.startsWith('data:image/')) {
        reject(new Error('不是图片格式'));
        return;
      }
      resolve(result);
    };
    fr.onerror = () => reject(new Error('读取图片失败'));
    fr.readAsDataURL(file);
  });
}

// 大图先用 canvas 缩小再发（在浏览器里做；测试环境没有图像解码就原样返回）
function shrinkImage(dataUrl) {
  return new Promise((resolve) => {
    try {
      if (typeof Image !== 'function' || dataUrl.length < 300 * 1024) {
        resolve(dataUrl);
        return;
      }
      const canvas = document.createElement('canvas');
      if (typeof canvas.getContext !== 'function') {
        resolve(dataUrl);
        return;
      }
      const img = new Image();
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width || 0;
          const h = img.naturalHeight || img.height || 0;
          if (!w || !h) {
            resolve(dataUrl);
            return;
          }
          const scale = Math.min(1, 1568 / Math.max(w, h));
          canvas.width = Math.round(w * scale);
          canvas.height = Math.round(h * scale);
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          const out = canvas.toDataURL('image/jpeg', 0.85) || canvas.toDataURL('image/jpeg');
          resolve(typeof out === 'string' && out.startsWith('data:') ? out : dataUrl);
        } catch (err) {
          resolve(dataUrl);
        }
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    } catch (err) {
      resolve(dataUrl);
    }
  });
}

async function addImageFiles(fileList) {
  const files = Array.from(fileList || []);
  for (const file of files) {
    if (!file) continue;
    const type = String(file.type || '');
    if (!type.startsWith('image/')) {
      notice('只能添加图片文件');
      continue;
    }
    if (state.images.length >= 4) {
      notice('一条消息最多带4张图片');
      break;
    }
    try {
      let dataUrl = await fileToDataUrl(file);
      if (!String(dataUrl).startsWith('data:image/')) {
        notice('读取图片失败：不是图片格式');
        continue;
      }
      if (dataUrl.length > 6 * 1024 * 1024) {
        notice('图片太大（超过约4.5MB），换小一点的再试');
        continue;
      }
      dataUrl = await shrinkImage(dataUrl);
      state.images.push({ dataUrl: dataUrl, name: String(file.name || '图片') });
      renderAttach();
    } catch (err) {
      notice('读取图片失败：' + (err && err.message ? err.message : err));
    }
  }
  if (attFile) attFile.value = '';
}

// ---------- 发送 / 停止 ----------
function send() {
  const text = input.value.trim();
  if (!text && !state.images.length) return;
  if (state.generating) {
    if (!state.pending) state.pending = [];
    if (state.pending.length >= 3) {
      notice('最多排队 3 条，请等当前回答结束后再发。');
      return;
    }
    state.pending.push({ text: text, images: state.images.slice() });
    input.value = '';
    state.images = [];
    renderAttach();
    notice('已排队，当前回答结束后会自动发送这条。');
    return;
  }
  input.value = '';
  const images = state.images.slice();
  state.images = [];
  renderAttach();
  dispatchSend(text, images);
}

function dispatchSend(text, images) {
  if (!images.length && legacyCommand(text)) return;
  hideWelcome();
  let content = text;
  if (images.length) {
    content = [];
    if (text) content.push({ type: 'text', text: text });
    for (const img of images) content.push({ type: 'image_url', image_url: { url: img.dataUrl } });
  }
  state.messages.push({ role: 'user', content: content });
  addUserMessage(text, images);
  saveSession();
  generate();
}

// 上行时只保留最近两条带图消息的图片，更早的图换成占位文本，避免请求体越滚越大
function payloadMessages(messages) {
  let keep = 2;
  const out = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || !Array.isArray(m.content)) {
      out.unshift(m);
      continue;
    }
    const hasImage = m.content.some((p) => p && p.type === 'image_url');
    let content = m.content;
    if (hasImage) {
      if (keep > 0) {
        keep -= 1;
      } else {
        content = m.content.map((p) => (p && p.type === 'image_url'
          ? { type: 'text', text: '（早先的图片已省略）' }
          : p));
      }
    }
    out.unshift({ role: m.role, content: content });
  }
  return out;
}

async function generate() {
  state.generating = true;
  setBusy(true);
  state.controller = new AbortController();
  const box = addAI();
  let full = '';
  let thinkText = '';
  let outcome = 'done';
  let terminated = false;
  let timedOut = false;
  let lastEventAt = Date.now();
  const watchdog = setInterval(() => {
    if (Date.now() - lastEventAt > 90000) {
      timedOut = true;
      if (state.controller) state.controller.abort();
    }
  }, 5000);
  try {
    const resp = await api('/api/chat', {
      method: 'POST',
      raw: true,
      signal: state.controller.signal,
      body: { provider: state.currentProvider, model: state.currentModel, messages: payloadMessages(state.messages) },
    });
    for await (const ev of readSSE(resp)) {
      lastEventAt = Date.now();
      if (ev.type === 'retry') {
        box.retry(ev.text);
      } else if (ev.type === 'think') {
        thinkText += ev.text;
        box.think(thinkText);
      } else if (ev.type === 'answer') {
        box.clearRetry();
        full += ev.text;
        box.answer(ev.text);
      } else if (ev.type === 'tool_call') {
        box.toolCall(ev.name, ev.arguments);
      } else if (ev.type === 'tool_result') {
        box.toolResult(ev.name, ev.output);
      } else if (ev.type === 'files') {
        for (const info of (Array.isArray(ev.files) ? ev.files : [])) box.file(info);
      } else if (ev.type === 'done') {
        box.clearRetry();
        full = typeof ev.text === 'string' ? ev.text : full;
        terminated = true;
        break;
      } else if (ev.type === 'error') {
        box.state(ev.text, 'err');
        outcome = 'error';
        terminated = true;
        break;
      } else if (ev.type === 'stopped') {
        outcome = 'stopped';
        terminated = true;
        break;
      }
    }
  } catch (err) {
    terminated = true;
    if (timedOut) {
      box.state('出错：服务器长时间没有响应，已自动中止', 'err');
      outcome = 'error';
    } else if (err && err.name === 'AbortError') {
      outcome = 'stopped';
    } else {
      box.state('出错：' + (err && err.message ? err.message : err), 'err');
      outcome = 'error';
    }
  }
  clearInterval(watchdog);
  if (!terminated) {
    outcome = 'error';
    box.state('出错：与服务器的连接中断了', 'err');
  }
  if (outcome === 'stopped') {
    box.state('（已停止生成）');
    if (full.trim()) state.messages.push({ role: 'assistant', content: full + '\n（回答被用户手动停止）' });
  } else if (outcome === 'done' || outcome === 'error') {
    if (full.trim()) state.messages.push({ role: 'assistant', content: full });
  }
  state.generating = false;
  state.controller = null;
  setBusy(false);
  if (full.trim() || outcome !== 'error') saveSession();
  if (state.pending && state.pending.length) {
    const next = state.pending.shift();
    dispatchSend(next.text, next.images);
  }
}

// ---------- 兼容原命令行版的指令 ----------
function legacyCommand(text) {
  if (text === 'clear') {
    clearMemory();
    return true;
  }
  if (text === 'exit') {
    notice('网页版直接关闭浏览器标签页即可；要停止后台服务，请关闭启动时的黑色窗口。');
    return true;
  }
  const match = /^切换模型[:：](.+)$/.exec(text);
  if (match) {
    state.currentModel = match[1].trim();
    updateModelList();
    setStatus();
    saveSelection();
    return true;
  }
  return false;
}

function clearMemory() {
  if (state.generating) {
    notice('AI正在回答中，请先点【停止生成】再清空记忆。');
    return;
  }
  state.messages = [];
  state.images = [];
  renderAttach();
  saveSession();
  notice('聊天记忆已清空！');
  maybeWelcome();
}

// ---------- 供应商管理窗口 ----------
function openSettings() {
  state.draft = state.providers.map((p) => ({
    name: p.name, base: p.base, models: p.models.slice(),
    key: '', keySet: p.keySet, origIndex: p.origIndex,
  }));
  state.draftIndex = state.draft.length ? 0 : -1;
  renderProviderList();
  loadForm();
  dlg.showModal();
}

function renderProviderList() {
  providerList.textContent = '';
  state.draft.forEach((p, i) => {
    const li = el('li', i === state.draftIndex ? 'selected' : '', p.name);
    li.addEventListener('click', () => selectDraft(i));
    providerList.appendChild(li);
  });
}

function selectDraft(i) {
  if (i === state.draftIndex) return;
  writeback();   // 先保存正在编辑的内容，再切换
  state.draftIndex = i;
  renderProviderList();
  loadForm();
}

function loadForm() {
  const p = state.draft[state.draftIndex];
  const has = !!p;
  fName.disabled = !has;
  fBase.disabled = !has;
  fKey.disabled = !has;
  fModels.disabled = !has;
  btnShowKey.disabled = !has;
  fName.value = has ? p.name : '';
  fBase.value = has ? p.base : '';
  fKey.value = has ? p.key : '';
  fKey.type = 'password';   // 切换供应商时Key恢复遮盖
  btnShowKey.textContent = '显示';
  fKey.placeholder = has ? (p.keySet ? '已设置（不修改请留空）' : '请输入 API Key') : '';
  fModels.value = has ? p.models.join('\n') : '';
}

function writeback() {
  const p = state.draft[state.draftIndex];
  if (!p) return;
  p.name = fName.value.trim();
  p.base = fBase.value.trim();
  p.key = fKey.value.trim();
  p.models = fModels.value.split('\n').map((s) => s.trim()).filter(Boolean);
}

function addProvider() {
  writeback();
  const names = state.draft.map((p) => p.name);
  let name = '新供应商';
  for (let n = 2; names.includes(name); n++) name = '新供应商' + n;
  state.draft.push({
    name: name, base: 'https://api.example.com/v1', models: ['在此填写模型名'],
    key: '', keySet: false, origIndex: -1,
  });
  state.draftIndex = state.draft.length - 1;
  renderProviderList();
  loadForm();
  fName.focus();
  fName.select();
}

function delProvider() {
  const p = state.draft[state.draftIndex];
  if (!p) return;
  if (!window.confirm('确定删除供应商“' + p.name + '”吗？')) return;
  state.draft.splice(state.draftIndex, 1);
  state.draftIndex = state.draft.length ? Math.min(state.draftIndex, state.draft.length - 1) : -1;
  renderProviderList();
  loadForm();
}

// 显示/隐藏 Key：页面上本来没有完整key，点“显示”时才向服务端要
async function toggleKey() {
  if (fKey.type === 'password') {
    const p = state.draft[state.draftIndex];
    if (p && !fKey.value && p.keySet && p.origIndex >= 0) {
      try {
        fKey.value = (await api('/api/provider_key?index=' + p.origIndex)).key;
        p.key = fKey.value;
      } catch (err) {
        notice('读取 Key 失败：' + err.message);
        return;
      }
    }
    fKey.type = 'text';
    btnShowKey.textContent = '隐藏';
  } else {
    fKey.type = 'password';
    btnShowKey.textContent = '显示';
  }
}

async function saveSettings() {
  writeback();
  const providers = state.draft.filter((p) => p.name).map((p) => ({
    name: p.name, base: p.base, models: p.models, key: p.key, origIndex: p.origIndex,
  }));
  try {
    const cfg = await api('/api/config', {
      method: 'POST',
      body: {
        providers: providers,
        current_provider: state.currentProvider,
        current_model: state.currentModel,
      },
    });
    applyConfig(cfg);
    dlg.close();
  } catch (err) {
    notice('保存失败：' + err.message);
  }
}

// ---------- 欢迎页（第一次会话前：选工作区/模型，然后聊天框落到底部） ----------
function syncWelcome() {
  if (!welcome) return;
  // 供应商（放在底部右侧，和“开始聊天”挨着）
  wProvider.textContent = '';
  if (!state.providers.length) {
    const none = el('option', '', '供应商（未设置）');
    none.value = '';
    wProvider.appendChild(none);
  } else {
    for (const p of state.providers) {
      const opt = el('option', '', p.name);
      opt.value = p.name;
      wProvider.appendChild(opt);
    }
    wProvider.value = state.currentProvider;
  }
  // 工作区
  wWorkspace.textContent = '';
  if (!state.workspaces.length) {
    const none = el('option', '', '工作区（未设置）');
    none.value = '';
    wWorkspace.appendChild(none);
  } else {
    for (const w of state.workspaces) {
      const opt = el('option', '', w.name || w.path);
      opt.value = w.path;
      if (w.path === state.workspacePath) opt.selected = true;
      wWorkspace.appendChild(opt);
    }
    const add = el('option', '', '＋ 添加工作区…');
    add.value = '__add__';
    wWorkspace.appendChild(add);
    wWorkspace.value = state.workspacePath || state.workspaces[0].path;
  }
  // 模型（跟着供应商走，列出它的全部模型）
  wModel.textContent = '';
  const p = currentProvider();
  const models = p ? p.models.slice() : [];
  if (state.currentModel && models.indexOf(state.currentModel) < 0) models.unshift(state.currentModel);
  if (!models.length) {
    const none = el('option', '', '模型（未设置）');
    none.value = '';
    wModel.appendChild(none);
  } else {
    for (const m of models) {
      const opt = el('option', '', m);
      opt.value = m;
      wModel.appendChild(opt);
    }
    const custom = el('option', '', '自定义…');
    custom.value = '__custom__';
    wModel.appendChild(custom);
    wModel.value = state.currentModel || models[0];
  }
  // 权限
  wPermission.textContent = '';
  for (const item of [['readonly', '仅可查看'], ['workspace', '工作区内修改'], ['full', '完全权限']]) {
    const opt = el('option', '', item[1]);
    opt.value = item[0];
    wPermission.appendChild(opt);
  }
  wPermission.value = state.permission;
}

function showWelcome() {
  syncWelcome();
  if (wNote) wNote.hidden = true;
  welcome.hidden = false;
  setTimeout(() => { if (!welcome.hidden) wInput.focus(); }, 30);
}

function hideWelcome() {
  if (welcome) welcome.hidden = true;
}

function maybeWelcome() {
  if (state.messages.length) hideWelcome();
  else showWelcome();
}

function welcomeSend() {
  const text = wInput.value.trim();
  if (!text) {
    wInput.focus();
    return;
  }
  if (!state.providers.length || !state.currentProvider) {
    notice('还没有配置供应商：先点左下角“设置”添加一个。');
    return;
  }
  if (!state.currentModel) {
    notice('还没有选模型：先在设置里选好模型再发。');
    return;
  }
  if (state.generating) {
    notice('AI 正在回答中，请稍等。');
    return;
  }
  wInput.value = '';
  input.value = text;
  hideWelcome();
  send();
}

function onWelcomeWorkspace() {
  const v = wWorkspace.value;
  if (v === '__add__') {
    addWorkspace();
    return;
  }
  if (v && v !== state.workspacePath) switchWorkspace(v).then(syncWelcome);
}

function onWelcomeProvider() {
  if (!wProvider.value) return;
  state.currentProvider = wProvider.value;
  const p = currentProvider();
  state.currentModel = p && p.models[0] ? p.models[0] : '';
  providerSel.value = state.currentProvider;
  updateModelList();
  setStatus();
  saveSelection();
  syncWelcome();
}

function onWelcomeModel() {
  const v = wModel.value;
  if (!v) return;
  modelSel.value = v;
  onModelChange();
  syncWelcome();
}

function onWelcomePermission() {
  state.permission = wPermission.value;
  permissionSel.value = state.permission;
  saveSelection();
}

// ---------- 启动 ----------
function init() {
  btnSend.addEventListener('click', send);
  btnStop.addEventListener('click', () => {
    if (state.controller) state.controller.abort();
  });
  btnClear.addEventListener('click', clearMemory);
  $('btn-settings').addEventListener('click', openSettings);
  $('btn-add').addEventListener('click', addProvider);
  $('btn-del').addEventListener('click', delProvider);
  btnShowKey.addEventListener('click', toggleKey);
  $('btn-save-settings').addEventListener('click', saveSettings);
  $('btn-close-settings').addEventListener('click', () => dlg.close());
  btnAddWs.addEventListener('click', addWorkspace);
  providerSel.addEventListener('change', onProviderChange);
  modelSel.addEventListener('change', onModelChange);
  btnNewSession.addEventListener('click', newSession);
  permissionSel.addEventListener('change', onPermChange);
  // 图片：＋按钮选文件、粘贴、拖入
  btnAttach.addEventListener('click', () => attFile.click());
  wSend.addEventListener('click', welcomeSend);
  wWorkspace.addEventListener('change', onWelcomeWorkspace);
  wProvider.addEventListener('change', onWelcomeProvider);
  wModel.addEventListener('change', onWelcomeModel);
  wPermission.addEventListener('change', onWelcomePermission);
  wInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      welcomeSend();
    }
  });
  attFile.addEventListener('change', () => addImageFiles(attFile.files));
  input.addEventListener('paste', (e) => {
    const cd = e.clipboardData;
    if (!cd || !cd.files) return;
    const imgs = Array.from(cd.files).filter((f) => f && String(f.type || '').startsWith('image/'));
    if (imgs.length) {
      e.preventDefault();
      addImageFiles(imgs);
    }
  });
  composerCard.addEventListener('dragover', (e) => e.preventDefault());
  composerCard.addEventListener('drop', (e) => {
    e.preventDefault();
    const dt = e.dataTransfer;
    const files = dt && dt.files ? Array.from(dt.files) : [];
    const imgs = files.filter((f) => f && String(f.type || '').startsWith('image/'));
    if (imgs.length) addImageFiles(imgs);
  });
  input.addEventListener('keydown', (e) => {
    // 回车发送，Shift+回车换行；输入法正在选字时的回车不算
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  input.focus();
  loadConfig();
  initSessions().then(maybeWelcome).catch((err) => {
    notice('初始化会话失败：' + (err && err.message ? err.message : err));
    showWelcome();
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
})();
