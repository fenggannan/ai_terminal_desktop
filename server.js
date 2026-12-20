// AI 助手 · 网页版服务端
// 运行：node server.js（或双击同目录的「启动.bat」），启动后会自动打开浏览器
// 只使用 Node 自带模块，不需要 npm install
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const I18N = require('./public/i18n.js');   // 界面语言字典（与前端共用）

const ROOT = __dirname;                  // ai_web 目录
const PROJECT_DIR = path.dirname(ROOT);  // 上一层目录：ai_gui.pyw 和配置文件都在这里
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};
// 文件卡片：预览/下载时按扩展名决定类型；没列到的一律按二进制流（浏览器会直接下载）
const FILE_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.xml': 'text/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};
// 回合结束时补扫工作区，跳过这些文件夹（太大且不会是AI产出）
const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv', 'dist', 'build']);
const MAX_FILE_SCAN = 4000;   // 补扫时最多看多少个目录项
const MAX_FILE_DEPTH = 6;     // 补扫时最多进多少层文件夹
const MAX_BODY = 64 * 1024 * 1024;  // 请求体上限 64MB（要携带base64图片）
const MAX_IMAGE_DATA = 8 * 1024 * 1024;  // 单张图片的data URL上限
const MAX_HISTORY = 200;            // 单次最多携带的历史消息条数

// 访问失败自动重试（规则与 ai_gui.pyw 一致）
const MAX_RETRIES = 5;          // 首次失败后最多重试几次
const RETRY_WAIT = 10;          // 每次重试前等待的秒数
const RETRY_STATUS = new Set([408, 421, 429, 500, 502, 503, 504]);  // 值得重试的HTTP状态码；其余4xx重试也没用
const FIRST_BYTE_TIMEOUT = 60;  // 服务器连续多少秒不回任何数据就按失败处理
const MAX_TOOL_ROUNDS = 20;     // 一次提问里最多允许多少轮工具调用

const DEFAULTS = {
  port: 8765,
  maxRetries: MAX_RETRIES,
  retryWait: RETRY_WAIT,
  firstByteTimeout: FIRST_BYTE_TIMEOUT,
  openBrowser: false,
};

// ==================== 配置（与 ai_gui.pyw 共用 ai_gui_config.json） ====================

// 权限限制：readonly 仅可查看 / workspace 工作区内修改 / full 完全权限
const PERMISSIONS = new Set(['readonly', 'workspace', 'full']);
function normalizePermission(v) {
  return PERMISSIONS.has(v) ? v : 'workspace';
}

// 终端工具的两个可调参数（在主界面“设置”里改，存进 ai_gui_config.json）
const DEFAULT_TOOL_SETTINGS = { command_timeout_ms: 120000, output_limit_bytes: 120000 };
function normalizeToolSettings(t) {
  t = (t && typeof t === 'object') ? t : {};
  const timeout = Number(t.command_timeout_ms);
  const limit = Number(t.output_limit_bytes);
  return {
    command_timeout_ms: Number.isFinite(timeout)
      ? Math.min(600000, Math.max(1000, Math.round(timeout)))
      : DEFAULT_TOOL_SETTINGS.command_timeout_ms,
    output_limit_bytes: Number.isFinite(limit)
      ? Math.min(1048576, Math.max(1024, Math.round(limit)))
      : DEFAULT_TOOL_SETTINGS.output_limit_bytes,
  };
}

// 通用设置：语言 / 外观 / 会话字号（在主界面“设置 → 通用”里改，存进 ai_gui_config.json）
const DEFAULT_UI_SETTINGS = { language: 'zh-CN', theme: 'dark', font_size: 15 };
function normalizeUiSettings(u) {
  u = (u && typeof u === 'object') ? u : {};
  const size = Number(u.font_size);
  return {
    language: I18N.norm(u.language),
    theme: ['light', 'dark', 'system'].includes(u.theme) ? u.theme : DEFAULT_UI_SETTINGS.theme,
    font_size: Number.isFinite(size)
      ? Math.min(20, Math.max(12, Math.round(size)))
      : DEFAULT_UI_SETTINGS.font_size,
  };
}

function normProvider(p) {
  p = p || {};
  return {
    name: String(p.name || ''),
    base: String(p.base || ''),
    key: String(p.key || ''),
    models: Array.isArray(p.models) ? p.models.map(String) : [],
  };
}

// 旧版命令行配置 ai_terminal_config.txt：只在还没有 JSON 配置时迁移一次
function migrateLegacy(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return [];
  }
  const kv = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const i = line.indexOf('=');
    if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1);
  }
  const cur = kv.current_model || '';
  const providers = [];
  if (kv.glm_base && kv.glm_key) {
    const models = ['glm-4-flash', 'glm-4-plus'];
    if (cur.startsWith('glm-') && !models.includes(cur)) models.unshift(cur);
    providers.push({ name: '智谱GLM', base: kv.glm_base, key: kv.glm_key, models: models });
  }
  if (kv.kimi_key) {
    const models = ['kimi-k2.6'];
    if (/^(kimi|moonshot)-/.test(cur) && !models.includes(cur)) models.unshift(cur);
    providers.push({ name: 'Kimi', base: 'https://api.moonshot.cn/v1', key: kv.kimi_key, models: models });
  }
  return providers;
}

function loadConfig(app) {
  const file = app.opt.configPath;
  let exists = false;
  try {
    exists = fs.existsSync(file);
  } catch (err) {
    exists = false;
  }
  if (exists) {
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      data = null;
    }
    if (data && Array.isArray(data.providers)) {
      const currentWs = (typeof data.workspace === 'string' && data.workspace.trim())
        ? data.workspace.trim()
        : PROJECT_DIR;
      let workspaces = normalizeWorkspaceList(data.workspaces, currentWs);
      if (!workspaces.length) workspaces = normalizeWorkspaceList([PROJECT_DIR]);
      if (!workspaces.length) workspaces = [PROJECT_DIR];
      const current = workspaces.find((w) => wsKey(w) === wsKey(currentWs)) || workspaces[0];
      app.config = {
        current_provider: String(data.current_provider || ''),
        current_model: String(data.current_model || ''),
        providers: data.providers.map(normProvider),
        permission: normalizePermission(data.permission),
        workspace: current,
        workspaces: workspaces,
        tools: normalizeToolSettings(data.tools),
        ui: normalizeUiSettings(data.ui),
      };
      return;
    }
    // 文件在但读不懂：先备份再重建，避免把原来存的key弄丢
    try {
      fs.copyFileSync(file, file + '.损坏备份');
    } catch (err) {
      // 备份失败也不影响继续
    }
  }
  const providers = migrateLegacy(app.opt.legacyPath);
  if (!providers.length) {
    // 开源版不预置任何供应商与密钥：首次使用请在「设置 → 模型」里添加自己的供应商并填入 API Key
    app.config = {
      current_provider: '',
      current_model: '',
      providers: [],
      permission: 'workspace',
      workspace: PROJECT_DIR,
      workspaces: [PROJECT_DIR],
      tools: normalizeToolSettings(null),
      ui: normalizeUiSettings(null),
    };
    saveConfig(app);
    return;
  }
  app.config = {
    current_provider: providers[0].name,
    current_model: providers[0].models[0] || '',
    providers: providers,
    permission: 'workspace',
    workspace: PROJECT_DIR,
    workspaces: [PROJECT_DIR],
    tools: normalizeToolSettings(null),
    ui: normalizeUiSettings(null),
  };
  saveConfig(app);
}

function saveConfig(app) {
  const file = app.opt.configPath;
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(app.config, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

// 发给页面的配置里绝不带完整key，只给“是否已设置”和尾号提示
function maskKey(key) {
  return key ? '****' + key.slice(-4) : '';
}

function publicConfig(app) {
  return {
    current_provider: app.config.current_provider,
    current_model: app.config.current_model,
    permission: normalizePermission(app.config.permission),
    workspace: app.config.workspace,
    workspaces: (app.config.workspaces || []).map(workspaceEntry),
    tools: normalizeToolSettings(app.config.tools),
    ui: normalizeUiSettings(app.config.ui),
    providers: app.config.providers.map((p, index) => ({
      name: p.name,
      base: p.base,
      models: p.models.slice(),
      keySet: !!p.key,
      keyHint: maskKey(p.key),
      origIndex: index,
    })),
  };
}

function workspaceEntry(p) {
  return { path: p, name: path.basename(p) || p };
}

// 工作区去重键：去掉尾部斜杠 + 小写（Windows 大小写不敏感）
function wsKey(p) {
  return String(p || '').replace(/[\\/]+$/, '').toLowerCase();
}

function isDirPath(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (err) {
    return false;
  }
}

// 工作区列表统一成规范化的绝对路径数组；不存在的目录、相对路径直接丢弃
function normalizeWorkspaceList(list, fallback) {
  const out = [];
  const seen = new Set();
  const add = (p) => {
    if (typeof p !== 'string' || !p.trim()) return;
    const text = p.trim().replace(/^"|"$/g, '');
    if (!path.isAbsolute(text)) return;
    const abs = path.resolve(text);
    if (!isDirPath(abs)) return;
    const key = wsKey(abs);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(abs);
  };
  if (Array.isArray(list)) {
    for (const w of list) add(typeof w === 'string' ? w : (w && w.path));
  }
  add(fallback);
  return out;
}

// ==================== 基础工具 ====================

function sendJson(res, status, obj) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(obj));
  } catch (err) {
    // 连接已断开时忽略
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (chunk) => {
      if (over) return;
      size += chunk.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        // 不能直接 destroy，否则客户端只看到 fetch failed，收不到 413
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!over) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

async function readJson(req) {
  const text = await readBody(req, MAX_BODY);
  try {
    const data = JSON.parse(text || '{}');
    return data && typeof data === 'object' ? data : {};
  } catch (err) {
    throw Object.assign(new Error('请求不是合法的JSON'), { status: 400 });
  }
}

function shortErr(e) {
  let text = e && e.message ? String(e.message) : String(e);
  text = text.replace(/\s+/g, ' ').trim().slice(0, 120);
  return text.length >= 120 ? text + '…' : text;
}

// HTTP错误：把接口返回的错误信息（一般是 {"error":{"message":...}}）整理成一句话
function httpError(status, text) {
  let detail = '';
  try {
    const parsed = JSON.parse(text);
    detail = (parsed.error && (parsed.error.message || parsed.error.code || parsed.error))
      || parsed.message || '';
  } catch (err) {
    detail = text || '';
  }
  if (typeof detail !== 'string') detail = JSON.stringify(detail);
  detail = String(detail).trim().replace(/\s+/g, ' ').slice(0, 300);
  const err = new Error(detail ? 'HTTP ' + status + '：' + detail : 'HTTP ' + status);
  err.status = status;
  return err;
}

function makeAbort() {
  const ctl = { aborted: false, cbs: [] };
  ctl.on = (fn) => { ctl.cbs.push(fn); };
  ctl.abort = () => {
    if (ctl.aborted) return;
    ctl.aborted = true;
    for (const fn of ctl.cbs) {
      try {
        fn();
      } catch (err) {
        // 忽略回调里的异常
      }
    }
  };
  return ctl;
}

// 等待ms毫秒；期间若被取消则提前结束。返回true表示被取消
function sleepUnlessAborted(ms, ctl) {
  return new Promise((resolve) => {
    const start = Date.now();
    const timer = setInterval(() => {
      if (ctl.aborted || Date.now() - start >= ms) {
        clearInterval(timer);
        resolve(ctl.aborted);
      }
    }, 200);
  });
}

function pushEvent(app, ev) {
  for (const client of app.events) {
    try {
      client.write('data: ' + JSON.stringify(ev) + '\n\n');
    } catch (err) {
      // 某个页面断开了不影响其它页面
    }
  }
}

function readLimited(stream, limit) {
  return new Promise((resolve, reject) => {
    let data = '';
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      if (data.length < limit) data += chunk;
    });
    stream.on('end', () => resolve(data.slice(0, limit)));
    stream.on('error', reject);
  });
}

// ==================== 调用AI接口 ====================

function handleLine(rawLine, send, collect) {
  const line = rawLine.trim();
  if (!line.startsWith('data:')) return;           // 冒号开头的保活注释等一律忽略
  const data = line.slice(5).trim();
  if (!data || data === '[DONE]') return;
  let obj;
  try {
    obj = JSON.parse(data);
  } catch (err) {
    return;
  }
  const choice = obj && obj.choices && obj.choices[0];
  const delta = choice && choice.delta;
  if (!delta) return;
  if (delta.reasoning_content) send({ type: 'think', text: String(delta.reasoning_content) });
  if (delta.content) {
    send({ type: 'answer', text: String(delta.content) });
    if (collect) collect.text += String(delta.content);
  }
  if (Array.isArray(delta.tool_calls) && collect) {
    // 工具调用是分片流式发来的：按 index 把 name 和 arguments 拼起来
    for (const tc of delta.tool_calls) {
      if (!tc) continue;
      const idx = Number.isInteger(tc.index) ? tc.index : 0;
      const slot = collect.toolCalls[idx] = collect.toolCalls[idx] || { id: '', name: '', argsRaw: '' };
      if (tc.id) slot.id = String(tc.id);
      const fn = tc.function || {};
      if (fn.name) slot.name = String(fn.name);
      if (typeof fn.arguments === 'string') slot.argsRaw += fn.arguments;
    }
  }
}

// 向AI接口发一次流式请求。正常结束 resolve；失败 reject（带 status 的HTTP错误，或网络异常）
function streamOnce(app, provider, payload, send, ctl, collect) {
  const firstByteTimeout = app.opt.firstByteTimeout;
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(String(provider.base).replace(/\/+$/, '') + '/chat/completions');
    } catch (err) {
      reject(new Error('接口地址格式不正确'));
      return;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      reject(new Error('接口地址只支持 http/https'));
      return;
    }
    const transport = url.protocol === 'http:' ? http : https;
    const body = JSON.stringify(payload);
    let settled = false;
    let sawResponse = false;   // 是否已经收到响应头：收到后中途失败算“连接中断”，不重试
    const settle = (fn, arg) => {
      if (settled) return;
      settled = true;
      fn(arg);
    };
    const started = (err) => {
      // 已经开始输出后才断的，重试会把半截回答重发一遍，所以不重试
      err.afterStart = true;
      return err;
    };

    const req = transport.request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + provider.key,
        'Content-Length': Buffer.byteLength(body),
        Accept: 'text/event-stream',
      },
    }, (up) => {
      sawResponse = true;
      req.setTimeout(0);  // 已经连上，撤销“首字节超时”
      const status = up.statusCode || 0;
      if (status < 200 || status >= 300) {
        readLimited(up, 64 * 1024).then(
          (text) => settle(reject, httpError(status, text)),
          () => settle(reject, httpError(status, ''))
        );
        return;
      }
      up.setEncoding('utf8');
      let buffer = '';
      let stallTimer = null;
      const armStall = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => up.destroy(new Error('服务器超时未响应')), firstByteTimeout * 1000);
      };
      const finish = () => {
        clearTimeout(stallTimer);
        if (up.complete) settle(resolve);
        else settle(reject, started(new Error('连接中断')));
      };
      armStall();  // 响应头到了但迟迟不来数据，也要判超时
      up.on('data', (chunk) => {
        armStall();  // 每收到一段数据就重新计时
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          handleLine(line, send, collect);
        }
      });
      up.on('end', () => {
        if (buffer.trim()) handleLine(buffer, send, collect);
        finish();
      });
      up.on('close', finish);
      up.on('error', (err) => {
        clearTimeout(stallTimer);
        if (ctl.aborted) settle(resolve);
        else settle(reject, started(err));
      });
    });
    // 连接阶段：连续firstByteTimeout秒收不到任何数据就按失败处理
    req.setTimeout(firstByteTimeout * 1000, () => req.destroy(new Error('服务器超时未响应')));
    req.on('error', (err) => {
      if (ctl.aborted) settle(resolve);
      else settle(reject, sawResponse ? started(err) : err);
    });
    ctl.on(() => req.destroy(new Error('aborted')));
    req.end(body);
  });
}

// 消息内容清洗：允许纯文本，或 OpenAI 视觉格式的 [text, image_url(data:图片)] 片段；
// 其它来源的URL一律丢弃（不让页面通过服务端去访问任意网址）
function sanitizeContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = [];
  let imageCount = 0;
  for (const part of content.slice(0, 12)) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url') {
      const url = part.image_url && typeof part.image_url.url === 'string' ? part.image_url.url : '';
      if (url.startsWith('data:image/') && url.length <= MAX_IMAGE_DATA && imageCount < 4) {
        imageCount++;
        parts.push({ type: 'image_url', image_url: { url: url } });
      }
    }
  }
  return parts.length ? parts : null;
}

// ==================== AI 工具（Function Calling） ====================

function buildSystemPrompt(app, permission, workspace) {
  const labels = {
    readonly: '仅可查看（terminal 只能执行 dir / type / findstr 等查看命令，不能写文件）',
    workspace: '工作区内修改（terminal 可读全盘；创建/修改/删除文件仅限工作区 ' + workspace + ' 内——包括重定向写入、复制、移动、删除；禁止任何指向工作区外的写操作）',
    full: '完全权限（terminal 可以读写任意路径）',
  };
  return [
    app.systemPrompt,
    '',
    '【环境】',
    '工作区文件夹：' + workspace,
    '当前权限：' + (labels[permission] || labels.workspace),
  ].join('\n');
}

function buildTools(permission, workspace, toolSettings) {
  const settings = normalizeToolSettings(toolSettings);   // 没传就退回默认值，避免整个请求直接异常
  const tools = [];
  const timeoutMs = settings.command_timeout_ms;
  const limitBytes = settings.output_limit_bytes;
  tools.push({
    type: 'function',
    function: {
      name: 'terminal',
      description: '直接执行一条命令行（Windows cmd 命令），返回 stdout、stderr 和退出码。'
        + '工作区：' + workspace + '。命令默认超时 ' + Math.round(timeoutMs / 1000) + ' 秒；'
        + '每个输出流最多返回 ' + limitBytes + ' 字节，超出部分会转存到临时文件并在结果里给出路径。'
        + '写文件、读文件、列目录都用这个工具（例如 type、dir、python 脚本、echo 重定向），'
        + '写完后用 show_file 把文件卡片发给用户。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的命令行，例如 dir 或 python a.py' },
          timeout: { type: 'number', description: '最长等多少秒（可选，默认 ' + Math.round(timeoutMs / 1000) + '，最多 600）' },
        },
        required: ['command'],
      },
    },
  });
  tools.push({
    type: 'function',
    function: {
      name: 'show_file',
      description: '把一个文件以“文件卡片”的形式发给用户，用户可以直接浏览或打开。'
        + '当用户要求“把文件发给我”“再给一次文件”“打开看看”时调用这个工具，不要只回复路径。'
        + '你刚用 terminal 写好的文件会在回答结束后自动附上卡片，不需要再调用本工具。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径（相对工作区或完整路径）' },
        },
        required: ['path'],
      },
    },
  });
  return tools;
}

function withinWorkspace(root, p) {
  const a = String(p).toLowerCase();
  const r = String(root).toLowerCase();
  return a === r || a.startsWith(r + path.sep);
}

function resolveToolPath(workspace, p) {
  p = String(p === undefined || p === null ? '' : p).trim();
  if (!p) return workspace;
  return path.isAbsolute(p) ? path.normalize(p) : path.normalize(path.join(workspace, p));
}

// “仅可查看”权限下只放行查看类命令：命令的第一个词必须在白名单里，
// 且不能带重定向/管道/串联，避免 dir > a.txt 这种借道写文件。
const READONLY_COMMANDS = new Set([
  'dir', 'type', 'findstr', 'find', 'more', 'where', 'fc', 'tree',
  'echo', 'cd', 'chdir', 'ver', 'vol', 'systeminfo', 'whoami',
  'hostname', 'ping', 'tasklist', 'date', 'time', 'set',
]);
function isReadonlyCommand(command) {
  const text = String(command || '');
  if (/[>|&<]|`/.test(text)) return false;                    // 重定向、管道、串联一律拒绝
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  if (words[0].toLowerCase() === 'del' || words[0].toLowerCase() === 'rd') return false;
  return READONLY_COMMANDS.has(words[0].toLowerCase());
}

// workspace 档的写意图启发式：该档位原本对 shell 命令内容零检查，
// 重定向/删除/复制等写法可能把文件写到工作区外，这里先识别“有写动作”的命令，
// 再由 terminal 执行链进一步检查命令里的绝对路径是否越界。
const WRITE_KEYWORDS = new Set([
  'del', 'erase', 'rd', 'rmdir', 'ren', 'rename', 'move', 'copy',
  'xcopy', 'robocopy', 'md', 'mkdir',
  'powershell', 'pwsh', 'wscript', 'cscript', 'mshta',
]);
function hasWriteIntent(command) {
  const text = String(command || '');
  if (text.indexOf('>') !== -1) return true;                  // 任何带 > 的重定向（> >> 2> 2>&1）都算写
  const bases = text.split(/[\s"'&|,;()]+/).filter(Boolean).map((w) =>
    w.toLowerCase().split(/[\\/]/).pop().replace(/\.exe$/, ''));   // 整词比对，取路径尾段并去掉 .exe，避免误伤 directory 之类的普通单词
  if (bases.some((b) => WRITE_KEYWORDS.has(b))) return true;
  // 这三个宿主只有带下载/上传参数才算写（不带参数时通常是读）
  if (bases.indexOf('curl') !== -1
    && /(^|[\s"'])-(?:o|O|output|T|upload-file)(?=[\s"'=]|$)/.test(text)) return true;
  if (bases.indexOf('certutil') !== -1
    && /(^|[\s"'])[-\/](?:urlcache|f)(?=[\s"'=]|$)/.test(text)) return true;
  if (bases.indexOf('bitsadmin') !== -1
    && /(^|[\s"'])\/transfer(?=[\s"'=]|$)/.test(text)) return true;
  return false;
}

// 提取命令里的绝对路径 token：盘符路径 X:\...（兼容 X:/...）与 UNC 路径 \\server\share...
// 路径段到空白、引号、命令分隔符（& | < >）为止；带空格的引号路径会被截断，
// 截断出来的前缀若在工作区外同样会被拦，属于保守方向；%VAR%\file 这类环境变量路径提取不到，是已知盲区。
function extractAbsPaths(command) {
  const re = /[a-zA-Z]:[\\/][^"'&|<>\s]*|\\{2}[^"'&|<>\s]+/g;
  const out = [];
  let m;
  while ((m = re.exec(String(command || ''))) !== null) {
    const p = m[0].replace(/[.,;\\]+$/, '');                  // 去掉结尾悬空的反斜杠/标点
    if (p) out.push(p);
  }
  return out;
}

// 判断一个路径是否落在工作区内（大小写不敏感，规范化后比较，容忍末尾反斜杠）
function isPathInsideWorkspace(workspace, p) {
  const root = path.normalize(String(workspace || '')).replace(/[\\/]+$/, '');
  const target = path.normalize(String(p || ''));
  return !!root && withinWorkspace(root, target);
}

// cmd.exe 默认按系统代码页（中文 Windows 是 GBK）输出，直接按 UTF-8 解码会乱码。
// 先按 UTF-8 严格解码：出现替换符就回退到 GBK。
function decodeBuffer(buf) {
  if (!buf || !buf.length) return '';
  const utf8 = buf.toString('utf8');
  if (utf8.indexOf('\uFFFD') === -1) return utf8;
  try {
    return new TextDecoder('gbk').decode(buf);
  } catch (err) {
    return utf8;
  }
}

function decodeConsole(chunks) {
  if (!chunks || !chunks.length) return '';
  return decodeBuffer(Buffer.concat(chunks));
}

function formatBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

// 单个输出流：只留最多 limitBytes 在内存里给模型看，
// 超出部分（一旦发生，就把从头到现在的全部输出）写进临时文件，一点不丢。
function makeOutputStream(limitBytes) {
  const chunks = [];
  let size = 0;
  let stream = null;
  let spillPath = '';
  let overflowed = false;
  let spillFailed = false;
  const spillDir = path.join(os.tmpdir(), 'ai_terminal_output');
  const openSpill = () => {
    if (stream || spillFailed) return !!stream;
    try {
      fs.mkdirSync(spillDir, { recursive: true });
      spillPath = path.join(spillDir, 'cmd-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex') + '.log');
      stream = fs.createWriteStream(spillPath);
      for (const c of chunks) stream.write(c);   // 补上此前留在内存里的那段，文件才是完整输出
      return true;
    } catch (err) {
      spillFailed = true;
      return false;
    }
  };
  return {
    feed(buf) {
      let rest = buf;
      if (size < limitBytes) {
        const room = limitBytes - size;
        const head = buf.length <= room ? buf : buf.slice(0, room);
        chunks.push(head);
        size += head.length;
        rest = buf.length <= room ? Buffer.alloc(0) : buf.slice(room);
      }
      if (!rest.length) return;
      overflowed = true;
      if (stream) {
        try { stream.write(rest); } catch (err) { spillFailed = true; }
        return;
      }
      if (openSpill()) {
        try { stream.write(rest); } catch (err) { spillFailed = true; }
      }
    },
    text() {
      return decodeConsole(chunks).trim();
    },
    note(label) {
      if (!overflowed) return '';
      if (stream && !spillFailed) return '（' + label + '超过 ' + limitBytes + ' 字节上限，完整输出已转存：' + spillPath + '）';
      return '（' + label + '超过 ' + limitBytes + ' 字节上限，超出部分已丢弃）';
    },
    close() {
      return new Promise((resolve) => {
        if (!stream) return resolve();
        stream.end(() => resolve());
      });
    },
  };
}

function runShellCommand(command, cwd, timeoutMs, limitBytes, ctl) {
  return new Promise((resolve) => {
    let child;
    try {
      // 用 shell 模式而不是 spawn('cmd', ['/c', command])：
      // 后者会按 argv 规则给带引号的命令加反斜杠转义，cmd 不认，node -e "…" 这类命令会静默失败。
      child = spawn(command, {
        cwd: cwd,
        shell: process.env.COMSPEC || 'cmd.exe',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: Object.assign({}, process.env),
      });
    } catch (err) {
      return resolve('【工具错误】无法启动命令：' + err.message);
    }
    // shell 模式下 child 是 cmd.exe，子进程（python.exe 等）不一定跟着退出，超时要连子孙一起清
    const killTree = () => {
      try {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch (err) {
        try { child.kill(); } catch (err2) { /* 忽略 */ }
      }
    };
    const out = makeOutputStream(limitBytes);
    const errOut = makeOutputStream(limitBytes);
    let done = false;
    let timer = null;
    const finish = async (extra) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      await Promise.all([out.close(), errOut.close()]);
      const stdout = out.text();
      const stderr = errOut.text();
      let text = stdout + (stderr ? '\n--- STDERR ---\n' + stderr : '');
      const notes = [out.note('stdout '), errOut.note('stderr ')].filter(Boolean).join('\n');
      if (notes) text += (text ? '\n' : '') + notes;
      if (!text) text = '（没有输出）' + (extra ? '\n' + extra : '');
      else if (extra) text += '\n' + extra;
      resolve(text);
    };
    child.stdout.on('data', (c) => { out.feed(c); });
    child.stderr.on('data', (c) => { errOut.feed(c); });
    child.on('close', (codeNum) => { finish('退出码：' + codeNum); });
    child.on('error', (e) => { finish('启动命令失败：' + e.message); });
    timer = setTimeout(() => {
      killTree();
      finish('（超时 ' + (timeoutMs / 1000) + ' 秒，已终止）');
    }, timeoutMs);
    if (ctl && typeof ctl.on === 'function') {
      ctl.on(() => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        killTree();
        resolve('（已停止）');
      });
    }
  });
}

// ==================== 左侧栏内嵌终端（持久 cmd 进程） ====================
// 和 terminal 工具的区别：这里是一条长期存在的 shell，用户自己在左侧栏里敲命令，
// cd 会真的改变后续命令的目录，输出按行解码后通过 SSE 推给页面。
// 因为不是真 TTY，靠三条标记行切分“一条命令结束”：错误码、当前目录、结束标记。
const TERM_EL = '__AITERM_EL__';
const TERM_CWD = '__AITERM_CWD__';
const TERM_DONE = '__AITERM_DONE__';
// 非交互模式下 cmd 每次读命令前会先打提示符，可能和标记行粘在同一行里。
// 用 `prompt $s` 把提示符压成一个空格（$s 就是空格转义），标记再用 contains 判断，
// 这样不管提示符有没有漏进来都能干净地切分命令。
const TERM_PROMPT = '$s';

function termStrip(raw) {
  return String(raw).replace(/^\s+/, '');
}

// Node 只有 GBK 解码器（TextDecoder），没有编码器。
// 把全部合法双字节组合反推成一张「字符 → 两字节」表，输入中文命令时才能按 GBK 写进 cmd。
let gbkEncodeTable = null;
function buildGbkEncodeTable() {
  const map = new Map();
  const dec = new TextDecoder('gbk');
  const pair = new Uint8Array(2);
  for (let hi = 0x81; hi <= 0xfe; hi += 1) {
    for (let lo = 0x40; lo <= 0xfe; lo += 1) {
      if (lo === 0x7f) continue;
      pair[0] = hi;
      pair[1] = lo;
      let ch = '';
      try {
        ch = dec.decode(pair);
      } catch (err) {
        continue;
      }
      if (!ch || ch.length !== 1 || ch === '\uFFFD' || map.has(ch)) continue;
      map.set(ch, (hi << 8) | lo);
    }
  }
  return map;
}

function encodeGbk(text) {
  const s = String(text);
  let pureAscii = true;
  for (let i = 0; i < s.length; i += 1) {
    if (s.charCodeAt(i) > 0x7f) {
      pureAscii = false;
      break;
    }
  }
  if (pureAscii) return Buffer.from(s, 'latin1');
  if (!gbkEncodeTable) gbkEncodeTable = buildGbkEncodeTable();
  const out = Buffer.allocUnsafe(s.length * 2);
  let n = 0;
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (code < 0x80) {
      out[n] = code;
      n += 1;
      continue;
    }
    const pair = gbkEncodeTable.get(ch);
    if (pair === undefined) {
      out[n] = 0x3f;   // 转不出来就用 '?'，至少不会把命令行写坏
      n += 1;
      continue;
    }
    out[n] = pair >> 8;
    out[n + 1] = pair & 0xff;
    n += 2;
  }
  return out.subarray(0, n);
}

function termState(app) {
  if (!app.term) {
    app.term = {
      proc: null,
      buf: Buffer.alloc(0),
      clients: new Set(),
      cwd: '',
      exitCode: 0,
      busy: false,
    };
  }
  return app.term;
}

function termPush(app, ev) {
  const t = termState(app);
  const line = 'data: ' + JSON.stringify(ev) + '\n\n';
  for (const res of Array.from(t.clients)) {
    if (res.writableEnded || res.destroyed) {
      t.clients.delete(res);
      continue;
    }
    try {
      res.write(line);
    } catch (err) {
      t.clients.delete(res);
    }
  }
}

function termDefaultCwd(app) {
  const want = app.config && app.config.workspace;
  return want && isDirPath(want) ? want : PROJECT_DIR;
}

function termStop(app) {
  const t = termState(app);
  const child = t.proc;
  t.proc = null;
  t.busy = false;
  if (!child) return;
  try {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } catch (err) {
    try { child.kill(); } catch (err2) { /* 已经退出 */ }
  }
}

function termStart(app, cwd) {
  termStop(app);
  const t = termState(app);
  let dir = String(cwd || t.cwd || termDefaultCwd(app));
  if (!isDirPath(dir)) dir = termDefaultCwd(app);
  t.buf = Buffer.alloc(0);
  t.cwd = dir;
  t.exitCode = 0;
  let child;
  try {
    child = spawn('cmd.exe', ['/Q'], {
      cwd: dir,
      windowsHide: true,
      env: Object.assign({}, process.env, { PROMPT: '' }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    termPush(app, { type: 'out', text: '【无法启动 shell】' + String(err.message) + '\n' });
    return false;
  }
  t.proc = child;
  child.stdout.on('data', (chunk) => termFeed(app, chunk));
  child.stderr.on('data', (chunk) => termFeed(app, chunk));
  child.on('error', (err) => {
    termPush(app, { type: 'out', text: '【shell 出错】' + String(err.message) + '\n' });
  });
  child.on('close', (code) => {
    t.proc = null;
    t.busy = false;
    termPush(app, { type: 'exit', code: code === null ? -1 : code });
  });
  // 关回显 + 把提示符压成一个空格，后面才能干净地按标记行切分每一条命令。
  // 代码页保持系统默认（936）：实测 chcp 65001 下 cmd 从管道读中文命令会卡进 "More?" 然后退出。
  // 写命令时再用 GBK 编码（见 encodeGbk），中文路径和中文参数才认得出来。
  try {
    child.stdin.write('@echo off\r\n');
    child.stdin.write('prompt ' + TERM_PROMPT + '\r\n');
    // 横幅之后 cmd 会先打一个默认提示符且不带换行，会和第一条命令的输出粘在一起，
    // 这里先补一个换行把它冲掉
    child.stdin.write('echo.\r\n');
  } catch (err) {
    // 启动阶段写不进去，后面的 input 会报错
  }
  termPush(app, { type: 'start', cwd: dir, pid: child.pid });
  return true;
}

// 按 0x0A 切行再解码：GBK 双字节字符的尾字节不会是 0x0A，逐行解码不会把汉字劈开
function termFeed(app, chunk) {
  const t = termState(app);
  t.buf = Buffer.concat([t.buf, chunk]);
  let idx;
  while ((idx = t.buf.indexOf(0x0a)) >= 0) {
    const lineBuf = t.buf.slice(0, idx + 1);
    t.buf = t.buf.slice(idx + 1);
    termLine(app, decodeBuffer(lineBuf).replace(/\r?\n$/, ''));
  }
  // 单行超长（没有换行的进度条之类）兜底，避免缓冲无限涨
  if (t.buf.length > 262144) {
    termPush(app, { type: 'out', text: decodeBuffer(t.buf) });
    t.buf = Buffer.alloc(0);
  }
}

function termLine(app, raw) {
  const t = termState(app);
  const text = String(raw).replace(/\r$/, '');
  const line = termStrip(text);
  const iEl = line.indexOf(TERM_EL);
  const iCwd = line.indexOf(TERM_CWD);
  const iDone = line.indexOf(TERM_DONE);
  if (iEl >= 0) {
    const m = /^-?\d+/.exec(line.slice(iEl + TERM_EL.length).trim());
    t.exitCode = m ? Number(m[0]) : 0;
    return;
  }
  if (iCwd >= 0) {
    const dir = line.slice(iCwd + TERM_CWD.length).trim();
    if (dir && isDirPath(dir)) t.cwd = dir;
    termPush(app, { type: 'cwd', cwd: t.cwd });
    return;
  }
  if (iDone >= 0) {
    t.busy = false;
    termPush(app, { type: 'end', code: t.exitCode });
    return;
  }
  termPush(app, { type: 'out', text: line + '\n' });
}

function termInput(app, line) {
  const t = termState(app);
  if (!t.proc) termStart(app);
  if (!t.proc) return false;
  const text = String(line === undefined || line === null ? '' : line);
  t.busy = true;
  try {
    t.proc.stdin.write(encodeGbk(text + '\r\n'));
    t.proc.stdin.write('echo ' + TERM_EL + '%errorlevel%\r\n');
    t.proc.stdin.write('echo ' + TERM_CWD + '%CD%\r\n');
    t.proc.stdin.write('echo ' + TERM_DONE + '\r\n');
  } catch (err) {
    t.busy = false;
    termPush(app, { type: 'out', text: '【写入失败】' + String(err.message) + '\n' });
    return false;
  }
  return true;
}

function termCloseAll(app) {
  const t = termState(app);
  for (const res of Array.from(t.clients)) {
    try { res.end(); } catch (err) { /* 已断开 */ }
  }
  t.clients.clear();
  termStop(app);
}

function openTermEvents(app, req, res) {
  const t = termState(app);
  res.writeHead(200, SSE_HEADERS);
  res.write(': connected\n\n');
  t.clients.add(res);
  if (!t.proc) termStart(app);
  termPush(app, { type: 'ready', cwd: t.cwd });
  const ping = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(': ping\n\n');
    } catch (err) {
      // 连接已断开
    }
  }, 25000);
  app.timers.add(ping);
  const cleanup = () => {
    clearInterval(ping);
    app.timers.delete(ping);
    t.clients.delete(res);
  };
  res.on('close', cleanup);
  res.on('error', cleanup);
}

async function handleTerm(app, req, res, url) {
  const t = termState(app);
  if (req.method === 'GET') return openTermEvents(app, req, res);
  const body = await readJson(req);
  const action = String(body.action || url.searchParams.get('action') || '');
  if (action === 'input') {
    const line = String(body.line || '');
    if (line.length > 8000) return sendJson(res, 400, { error: '命令太长' });
    termInput(app, line);
    return sendJson(res, 200, { ok: true, cwd: t.cwd });
  }
  if (action === 'restart') {
    termStart(app, body.cwd || t.cwd);
    return sendJson(res, 200, { ok: true, cwd: t.cwd });
  }
  if (action === 'stop') {
    termStop(app);
    return sendJson(res, 200, { ok: true });
  }
  if (action === 'cwd') {
    const dir = String(body.cwd || '');
    if (!dir || !isDirPath(dir)) return sendJson(res, 400, { error: '目录不存在' });
    termStart(app, dir);
    return sendJson(res, 200, { ok: true, cwd: t.cwd });
  }
  return sendJson(res, 400, { error: '未知操作' });
}

async function executeTool(name, rawArgs, ctx) {
  let args = {};
  try {
    args = JSON.parse(rawArgs || '{}') || {};
  } catch (err) {
    return '【工具错误】参数不是合法的JSON：' + String(rawArgs || '').slice(0, 200);
  }
  const permission = ctx.permission;
  const workspace = ctx.workspace;
  if (name === 'show_file') {
    const file = resolveToolPath(workspace, args.path);
    if (permission !== 'full' && !withinWorkspace(workspace, file)) {
      return '【权限拦截】只能发送工作区里的文件：' + workspace;
    }
    let st = null;
    try {
      st = fs.statSync(file);
    } catch (err) {
      st = null;
    }
    if (!st || !st.isFile()) return '【工具错误】文件不存在：' + file;
    if (ctx.files) ctx.files.set(file, true);
    return '已把文件发给用户：' + file;
  }
  if (name === 'terminal') {
    const command = String(args.command || '').trim();
    if (!command) return '【工具错误】缺少 command 参数';
    if (permission === 'readonly' && !isReadonlyCommand(command)) {
      return '【权限拦截】当前权限为仅可查看，只能执行 dir / type / findstr 这类查看命令';
    }
    // workspace 档：命令内容启发式拦截——重定向/删除/复制等写法若指向工作区外则拒绝
    if (permission === 'workspace' && hasWriteIntent(command)) {
      const deny = '【权限拦截】当前权限为工作区内修改，检测到指向工作区外的写入操作。如需全盘读写，请在输入框左下把权限切到「完全权限」。';
      if (/\.\.[\\/]/.test(command)) return deny;             // 含 ..\ 或 ../ 的写命令按路径逃逸处理，保守拦截
      // 提取到的绝对路径只要有一个不在工作区内就拦截；其余情况（纯相对路径、
      // 或绝对路径全部落在工作区内）放行：默认 cwd 就是工作区，相对写入落点安全
      if (extractAbsPaths(command).some((p) => !isPathInsideWorkspace(workspace, p))) return deny;
    }
    const toolsCfg = normalizeToolSettings(ctx.toolSettings);
    const seconds = Number(args.timeout);
    const timeoutMs = Number.isFinite(seconds) && seconds > 0
      ? Math.min(600, Math.max(1, Math.round(seconds))) * 1000
      : toolsCfg.command_timeout_ms;
    return await runShellCommand(command, workspace, timeoutMs, toolsCfg.output_limit_bytes, ctx.ctl);
  }
  return '【工具错误】未知工具：' + name;
}

// ==================== 文件卡片 ====================
// 把磁盘路径整理成发给页面的文件信息（工作区里的用相对路径，工作区外的用完整路径）
function describeFile(ctx, file) {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch (err) {
    return null;   // 文件已经不在了
  }
  const rel = path.relative(ctx.workspace, file);
  const inWorkspace = rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  return { name: path.basename(file), path: inWorkspace ? rel : file, size: size };
}

// 回合开始时给工作区拍一张快照：记录每个文件的绝对路径和修改时间。
// 结束时按快照对比：回合前就存在的文件不算产出，只有新出现或被改动的才算。
function snapshotWorkspace(root) {
  const snap = new Map();
  let budget = MAX_FILE_SCAN;
  const walk = (dir, depth) => {
    if (depth > MAX_FILE_DEPTH || budget <= 0) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      return;
    }
    for (const entry of entries) {
      if (budget <= 0) return;
      budget -= 1;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          snap.set(full, fs.statSync(full).mtimeMs);
        } catch (err) {
          // 读不到就跳过
        }
      }
    }
  };
  walk(root, 0);
  return snap;
}

// 这一回合AI产出的文件：show_file 记下的，再加上 terminal 通过重定向或程序生成的
// （后一种没法从工具参数里看出来，所以拿回合开始时的快照对比找出来）
function collectFiles(app, ctx) {
  const found = new Set(ctx.files ? ctx.files.keys() : []);
  const ownFiles = new Set([
    path.resolve(app.opt.sessionsPath),
    path.resolve(app.opt.configPath),
    path.resolve(app.opt.legacyPath),
  ]);
  const snap = ctx.snapshot || new Map();
  let budget = MAX_FILE_SCAN;
  const walk = (dir, depth) => {
    if (depth > MAX_FILE_DEPTH || budget <= 0) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      return;
    }
    for (const entry of entries) {
      if (budget <= 0) return;
      budget -= 1;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        if (ownFiles.has(full)) continue;   // 会话存档、配置文件是程序自己写的，不算AI产出
        let st;
        try {
          st = fs.statSync(full);
        } catch (err) {
          continue;
        }
        const old = snap.get(full);
        // 快照里没有 → 本回合新建；快照里有但时间变新 → 本回合被改动
        if (old === undefined || st.mtimeMs > old + 1) found.add(full);
      }
    }
  };
  walk(ctx.workspace, 0);
  const list = [];
  for (const file of found) {
    const info = describeFile(ctx, file);
    if (info) list.push(info);
  }
  list.sort((a, b) => a.path.localeCompare(b.path));
  return list;
}

// 预览 / 下载文件。token 和其它接口一样校验；路径限制与 show_file 相同
function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function mdInline(s) {
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  return s;
}

// 极简 Markdown → HTML（标题/列表/代码块/引用/表格/分隔线/粗斜体/行内代码/链接），所有 HTML 先转义
function renderMarkdown(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  const isBlockStart = (line) => /^\s*(```|#{1,6}\s|>|[-*+]\s|\d+\.\s|([-*_])\2{2,}\s*$)/.test(line);
  while (i < lines.length) {
    const raw = lines[i];
    const line = raw.trimEnd();
    if (!line.trim()) { i += 1; continue; }
    if (/^\s*```/.test(line)) {
      i += 1;
      const buf = [];
      while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
      i += 1;
      out.push('<pre><code>' + escapeHtml(buf.join('\n')) + '</code></pre>');
      continue;
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { out.push('<hr>'); i += 1; continue; }
    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (h) {
      const level = h[1].length;
      out.push('<h' + level + '>' + mdInline(escapeHtml(h[2])) + '</h' + level + '>');
      i += 1;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        buf.push(escapeHtml(lines[i].replace(/^\s*>\s?/, '')));
        i += 1;
      }
      out.push('<blockquote>' + mdInline(buf.join('<br>')) + '</blockquote>');
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push('<li>' + mdInline(escapeHtml(lines[i].replace(/^\s*[-*+]\s+/, ''))) + '</li>');
        i += 1;
      }
      out.push('<ul>' + items.join('') + '</ul>');
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push('<li>' + mdInline(escapeHtml(lines[i].replace(/^\s*\d+\.\s+/, ''))) + '</li>');
        i += 1;
      }
      out.push('<ol>' + items.join('') + '</ol>');
      continue;
    }
    if (line.indexOf('|') >= 0 && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
      const cells = (l) => l.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].indexOf('|') >= 0 && lines[i].trim()) {
        rows.push(cells(lines[i]));
        i += 1;
      }
      let html = '<table><thead><tr>' + head.map((c) => '<th>' + mdInline(escapeHtml(c)) + '</th>').join('') + '</tr></thead><tbody>';
      for (const row of rows) {
        html += '<tr>' + row.map((c) => '<td>' + mdInline(escapeHtml(c)) + '</td>').join('') + '</tr>';
      }
      out.push(html + '</tbody></table>');
      continue;
    }
    const buf = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) buf.push(escapeHtml(lines[i++]));
    out.push('<p>' + mdInline(buf.join('<br>')) + '</p>');
  }
  return out.join('\n');
}

function mdPage(title, text) {
  return '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>' + escapeHtml(title) + '</title><style>'
    + 'body{background:#1e1f22;color:#e8e8ea;font:15px/1.7 "Microsoft YaHei",system-ui,sans-serif;max-width:820px;margin:0 auto;padding:36px 24px 80px}'
    + 'h1,h2,h3,h4,h5,h6{line-height:1.35;margin:1.4em 0 .5em;color:#fff}h1{font-size:1.9em;border-bottom:1px solid #3a3b42;padding-bottom:.3em}'
    + 'h2{font-size:1.45em;border-bottom:1px solid #33343b;padding-bottom:.25em}'
    + 'p{margin:.7em 0}ul,ol{padding-left:1.6em;margin:.6em 0}li{margin:.25em 0}'
    + 'code{background:#2b2d33;border-radius:4px;padding:1px 5px;font-family:Consolas,monospace;font-size:.92em}'
    + 'pre{background:#141518;border:1px solid #33343b;border-radius:8px;padding:12px 14px;overflow:auto}'
    + 'pre code{background:none;padding:0}blockquote{margin:.8em 0;padding:.2em 1em;border-left:3px solid #4a6cf7;color:#b9bac2;background:#24262b;border-radius:0 6px 6px 0}'
    + 'a{color:#7ea2ff}hr{border:0;border-top:1px solid #3a3b42;margin:1.6em 0}'
    + 'table{border-collapse:collapse;margin:.9em 0;width:100%}th,td{border:1px solid #3a3b42;padding:6px 10px;text-align:left}th{background:#2b2d33}'
    + 'img{max-width:100%}</style></head><body>' + renderMarkdown(text) + '</body></html>';
}

function handleFileDownload(app, res, url) {
  const permission = normalizePermission(app.config.permission);
  const workspace = app.config.workspace || PROJECT_DIR;
  const file = resolveToolPath(workspace, url.searchParams.get('path'));
  if (permission !== 'full' && !withinWorkspace(workspace, file)) {
    return sendJson(res, 403, { error: '只能打开工作区里的文件：' + workspace });
  }
  let st;
  try {
    st = fs.statSync(file);
  } catch (err) {
    return sendJson(res, 404, { error: '文件不存在' });
  }
  if (!st.isFile()) return sendJson(res, 400, { error: '这不是一个文件' });
  const name = path.basename(file);
  const ext = path.extname(file).toLowerCase();
  const type = FILE_TYPES[ext] || 'application/octet-stream';
  const download = url.searchParams.get('download') === '1';
  const headers = {
    'Content-Type': type,
    'Content-Length': st.size,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  };
  if (ext === '.md' && !download) {
    // Markdown 在浏览器里直接排版显示，而不是一串纯文本
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      return sendJson(res, 500, { error: '读取 Markdown 失败：' + err.message });
    }
    const html = mdPage(name, text);
    const len = Buffer.byteLength(html, 'utf8');
    headers['Content-Type'] = 'text/html; charset=utf-8';
    headers['Content-Length'] = len;
    headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'";
    res.writeHead(200, headers);
    res.end(html, 'utf8');
    return;
  }
  if (download) {
    headers['Content-Disposition'] = 'attachment; filename="file' + ext + '"; filename*=UTF-8\'\'' + encodeURIComponent(name);
  } else {
    // 网页类文件内嵌预览时放进沙箱：里面的脚本可以运行，但读不到本站页面里的令牌
    if (type === 'text/html; charset=utf-8' || type === 'image/svg+xml') {
      headers['Content-Security-Policy'] = 'sandbox allow-scripts';
    }
    headers['Content-Disposition'] = 'inline; filename*=UTF-8\'\'' + encodeURIComponent(name);
  }
  res.writeHead(200, headers);
  const stream = fs.createReadStream(file);
  stream.on('error', () => {
    try {
      res.destroy();
    } catch (err) {
      // 连接已断开
    }
  });
  stream.pipe(res);
}

// 用系统的默认程序打开文件（由文件关联决定用哪个软件）
async function handleOpenFile(app, req, res) {
  const body = await readJson(req);
  const permission = normalizePermission(app.config.permission);
  const workspace = app.config.workspace || PROJECT_DIR;
  const file = resolveToolPath(workspace, body.path);
  if (permission !== 'full' && !withinWorkspace(workspace, file)) {
    return sendJson(res, 403, { error: '只能打开工作区里的文件：' + workspace });
  }
  let st = null;
  try {
    st = fs.statSync(file);
  } catch (err) {
    st = null;
  }
  if (!st || !st.isFile()) return sendJson(res, 404, { error: '文件不存在：' + file });
  try {
    spawn('cmd.exe', ['/c', 'start', '', file], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch (err) {
    return sendJson(res, 500, { error: '打开失败：' + err.message });
  }
  sendJson(res, 200, { ok: true });
}

async function handleChat(app, req, res) {
  const body = await readJson(req);
  const provider = app.config.providers.find((p) => p.name === body.provider);
  const model = typeof body.model === 'string' && body.model ? body.model : app.config.current_model;
  res.writeHead(200, SSE_HEADERS);
  const send = (ev) => {
    if (res.writableEnded || res.destroyed) return;
    res.write('data: ' + JSON.stringify(ev) + '\n\n');
  };
  if (!provider || !provider.key || !provider.base) {
    send({ type: 'error', text: '还没有配置可用的供应商，请先点击【供应商管理】添加接口地址和API Key。' });
    res.end();
    return;
  }
  const permission = normalizePermission(app.config.permission);
  const workspace = app.config.workspace || PROJECT_DIR;
  const history = [];
  for (const m of (Array.isArray(body.messages) ? body.messages : []).slice(-MAX_HISTORY)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const content = sanitizeContent(m.content);
    if (content === null) continue;
    history.push({ role: m.role, content: content });
  }
  const llmMessages = [{
    role: 'system',
    content: buildSystemPrompt(app, permission, workspace),
  }].concat(history);
  const tools = buildTools(permission, workspace, app.config.tools);
  const ctl = makeAbort();
  res.on('close', () => {
    if (!res.writableFinished) ctl.abort();   // 页面点了【停止生成】或被关掉
  });
  const opt = app.opt;
  const ctx = {
    permission: permission,
    workspace: workspace,
    ctl: ctl,
    files: new Map(),
    snapshot: snapshotWorkspace(workspace),
    toolSettings: app.config.tools,
  };
  let finalText = '';
  let failed = false;
  for (let round = 1;; round++) {
    if (round > MAX_TOOL_ROUNDS) {
      send({ type: 'error', text: '工具调用轮次太多，已停止' });
      failed = true;
      break;
    }
    const payload = { model: model, messages: llmMessages, stream: true, tools: tools };
    const collect = { text: '', toolCalls: [] };
    let attempt = 0;
    for (;;) {
      if (ctl.aborted) break;
      attempt += 1;
      try {
        await streamOnce(app, provider, payload, send, ctl, collect);
        break;
      } catch (err) {
        if (ctl.aborted) break;
        const retryable = !err.afterStart && (err.status === undefined || RETRY_STATUS.has(err.status));
        if (!retryable || attempt > opt.maxRetries) {
          const prefix = err.afterStart ? '出错：连接中断（' : '出错：';
          const suffix = err.afterStart ? '）' : '';
          send({ type: 'error', text: prefix + shortErr(err) + suffix });
          failed = true;
          break;
        }
        send({
          type: 'retry',
          text: '第' + attempt + '次访问失败（' + shortErr(err) + '），' + opt.retryWait
            + '秒后重试（第' + attempt + '/' + opt.maxRetries + '次重试）…',
          wait: opt.retryWait,
        });
        if (await sleepUnlessAborted(opt.retryWait * 1000, ctl)) break;
      }
    }
    if (ctl.aborted || failed) break;
    finalText += collect.text;
    const calls = collect.toolCalls.filter(Boolean).map((c, i) => ({
      id: c.id || ('call_' + round + '_' + i),
      name: c.name,
      argsRaw: c.argsRaw || '{}',
    }));
    if (!calls.length) break;                 // 没有工具调用 → 这次回答结束了
    llmMessages.push({
      role: 'assistant',
      content: collect.text || null,
      tool_calls: calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.argsRaw },
      })),
    });
    for (const c of calls) {
      send({ type: 'tool_call', name: c.name, arguments: String(c.argsRaw || '').slice(0, 300) });
      let output;
      try {
        output = await executeTool(c.name, c.argsRaw, ctx);
      } catch (err2) {
        output = '【工具错误】' + (err2 && err2.message ? err2.message : err2);
      }
      if (ctl.aborted) break;
      output = String(output === undefined ? '' : output);
      send({ type: 'tool_result', name: c.name, output: output.slice(0, 6000) });
      llmMessages.push({ role: 'tool', tool_call_id: c.id, content: output });
    }
    if (ctl.aborted) break;
  }
  // 这一回合产出的文件，在回答结束前一次性发给页面；页面只在本回合显示卡片，不存进聊天记录
  const fileList = collectFiles(app, ctx);
  if (fileList.length) send({ type: 'files', files: fileList });
  if (ctl.aborted) send({ type: 'stopped' });
  else if (!failed) send({ type: 'done', text: finalText });
  res.end();
}

// ==================== 工作区 / 会话 ====================

function loadSessions(app) {
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(app.opt.sessionsPath, 'utf8'));
  } catch (err) {
    data = null;
  }
  app.sessions = (data && Array.isArray(data.sessions)) ? data.sessions : [];
}

function saveSessions(app) {
  try {
    const file = app.opt.sessionsPath;
    fs.writeFileSync(file + '.tmp', JSON.stringify({ sessions: app.sessions }, null, 2), 'utf8');
    fs.renameSync(file + '.tmp', file);
  } catch (err) {
    // 存盘失败不打断聊天
  }
}

function newSessionId() {
  return String(Date.now()) + '-' + crypto.randomBytes(3).toString('hex');
}

function handleSessionsList(app, res) {
  const ws = app.config.workspace || PROJECT_DIR;
  const list = app.sessions.slice()
    .sort((a, b) => (b.updated || 0) - (a.updated || 0))
    .map((s) => ({ id: s.id, title: s.title || '新会话', updated: s.updated || 0, workspace: s.workspace || ws }));
  sendJson(res, 200, {
    workspace: path.basename(ws),
    workspacePath: ws,
    workspaces: (app.config.workspaces || []).map(workspaceEntry),
    sessions: list,
  });
}

async function handleSessionCreate(app, req, res) {
  const session = {
    id: newSessionId(),
    title: '新会话',
    updated: Date.now(),
    workspace: app.config.workspace || PROJECT_DIR,
    messages: [],
  };
  app.sessions.unshift(session);
  saveSessions(app);
  sendJson(res, 200, { id: session.id, title: session.title, updated: session.updated, workspace: session.workspace });
}

function handleSessionGet(app, res, url) {
  const id = String(url.searchParams.get('id') || '');
  const s = app.sessions.find((x) => x.id === id);
  if (!s) return sendJson(res, 404, { error: '会话不存在' });
  sendJson(res, 200, {
    id: s.id,
    title: s.title || '新会话',
    updated: s.updated || 0,
    workspace: s.workspace || app.config.workspace || PROJECT_DIR,
    messages: s.messages || [],
  });
}

async function handleSessionSave(app, req, res) {
  const body = await readJson(req);
  const s = app.sessions.find((x) => x.id === body.id);
  if (!s) return sendJson(res, 404, { error: '会话不存在' });
  const at = Number(body.savedAt) || 0;
  if (at && Number(s.savedAt) > at) {
    // 先发出的旧快照后到达，别覆盖更新的回答
    return sendJson(res, 200, { ok: true, stale: true });
  }
  if (at) s.savedAt = at;
  if (!s.workspace) s.workspace = app.config.workspace || PROJECT_DIR;
  if (typeof body.title === 'string' && body.title.trim()) {
    s.title = body.title.trim().slice(0, 40);
  }
  s.updated = Date.now();
  if (Array.isArray(body.messages)) {
    const msgs = [];
    for (const m of body.messages.slice(-400)) {
      if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue;
      const content = sanitizeContent(m.content);
      if (content === null) continue;
      msgs.push({ role: m.role, content: content });
    }
    s.messages = msgs;
  }
  saveSessions(app);
  sendJson(res, 200, { ok: true });
}

async function handleSessionDel(app, req, res) {
  const body = await readJson(req);
  const idx = app.sessions.findIndex((x) => x.id === body.id);
  if (idx >= 0) {
    app.sessions.splice(idx, 1);
    saveSessions(app);
  }
  sendJson(res, 200, { ok: true });
}

async function handleWorkspace(app, req, res) {
  const body = await readJson(req);
  const p = typeof body.path === 'string' ? body.path.trim().replace(/^"|"$/g, '') : '';
  if (!p) return sendJson(res, 400, { error: '请填工作区文件夹的完整路径' });
  if (!path.isAbsolute(p)) return sendJson(res, 400, { error: '请填完整路径（例如 D:\\资料）' });
  const norm = path.resolve(p);
  if (!isDirPath(norm)) return sendJson(res, 400, { error: '这个文件夹不存在或不能读取：' + norm });
  const list = app.config.workspaces || [];
  let added = false;
  if (!list.some((x) => wsKey(x) === wsKey(norm))) {
    list.push(norm);
    added = true;
  }
  app.config.workspaces = list;
  // 添加目录默认只加入列表、不切换当前工作区；显式切换才改 workspace
  const wantSwitch = body.switch !== false;
  const switched = wantSwitch && wsKey(app.config.workspace || '') !== wsKey(norm);
  if (wantSwitch || !app.config.workspace) app.config.workspace = norm;
  saveConfig(app);
  const current = app.config.workspace || norm;
  sendJson(res, 200, {
    workspace: path.basename(current),
    workspacePath: current,
    workspaces: list.map(workspaceEntry),
    added: added,
    addedPath: added ? norm : '',
    switched: switched,
  });
}

async function handleWorkspaceRemove(app, req, res) {
  const body = await readJson(req);
  const p = typeof body.path === 'string' ? body.path.trim().replace(/^"|"$/g, '') : '';
  if (!p) return sendJson(res, 400, { error: '缺少工作区路径' });
  const norm = path.resolve(p);
  const list = app.config.workspaces || [];
  const idx = list.findIndex((x) => wsKey(x) === wsKey(norm));
  if (idx < 0) return sendJson(res, 404, { error: '工作区不在列表里' });
  if (list.length <= 1) return sendJson(res, 400, { error: '至少保留一个工作区' });
  if (wsKey(app.config.workspace || '') === wsKey(list[idx])) {
    return sendJson(res, 400, { error: '当前工作区不能移除，请先切换到别的目录' });
  }
  app.config.workspaces = list.filter((x, i) => i !== idx);
  app.config.workspace = app.config.workspaces.find((w) => wsKey(w) === wsKey(app.config.workspace)) || app.config.workspaces[0];
  saveConfig(app);
  sendJson(res, 200, {
    workspace: path.basename(app.config.workspace),
    workspacePath: app.config.workspace,
    workspaces: app.config.workspaces.map(workspaceEntry),
  });
}

// ==================== 配置接口 ====================

async function handlePostConfig(app, req, res) {
  const body = await readJson(req);
  if (!Array.isArray(body.providers)) return sendJson(res, 400, { error: 'providers 必须是列表' });
  const old = app.config.providers;
  const providers = [];
  const names = [];
  for (const item of body.providers.slice(0, 200)) {
    const p = normProvider(item);
    if (!p.name) continue;   // 名称为空的不保存
    // 没填新key就沿用原来的（按它在保存前列表里的位置找）
    if (!p.key && item && Number.isInteger(item.origIndex) && old[item.origIndex]) {
      p.key = old[item.origIndex].key;
    }
    let name = p.name;
    for (let n = 2; names.includes(name); n++) name = p.name + ' (' + n + ')';
    p.name = name;
    names.push(name);
    providers.push(p);
  }
  app.config.providers = providers;
  const wanted = typeof body.current_provider === 'string'
    ? body.current_provider : app.config.current_provider;
  const current = providers.find((p) => p.name === wanted);
  if (current) {
    app.config.current_provider = current.name;
    if (typeof body.current_model === 'string' && body.current_model) {
      app.config.current_model = body.current_model;
    } else if (!app.config.current_model) {
      app.config.current_model = current.models[0] || '';
    }
  } else {
    const first = providers[0];
    app.config.current_provider = first ? first.name : '';
    app.config.current_model = first ? (first.models[0] || '') : '';
  }
  if (body.tools && typeof body.tools === 'object') {
    app.config.tools = normalizeToolSettings(Object.assign({}, app.config.tools, body.tools));
  }
  if (body.ui && typeof body.ui === 'object') {
    app.config.ui = normalizeUiSettings(Object.assign({}, app.config.ui, body.ui));
  }
  saveConfig(app);
  sendJson(res, 200, publicConfig(app));
}

async function handleSelection(app, req, res) {
  const body = await readJson(req);
  const provider = app.config.providers.find((p) => p.name === body.current_provider);
  if (!provider) return sendJson(res, 400, { error: '供应商不存在' });
  if (body.permission !== undefined) {
    if (!PERMISSIONS.has(body.permission)) {
      return sendJson(res, 400, { error: '权限设定值不合法' });
    }
    app.config.permission = body.permission;
  }
  app.config.current_provider = provider.name;
  app.config.current_model = String(body.current_model || provider.models[0] || '');
  saveConfig(app);
  sendJson(res, 200, { ok: true });
}

// ==================== 页面与请求入口 ====================

function serveStatic(app, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    return sendJson(res, 403, { error: '禁止访问' });
  }
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(res, 404, { error: '页面不存在' });
    const type = CONTENT_TYPES[path.extname(file).toLowerCase()];
    if (!type) return sendJson(res, 404, { error: '页面不存在' });
    let body = data;
    if (rel === 'index.html') {
      // 把本次运行的令牌写进页面；页面每次请求接口都要带上它，
      // 这样别的网页即使知道端口也没法偷偷调用这里的接口
      body = Buffer.from(data.toString('utf8').split('__CSRF_TOKEN__').join(app.token), 'utf8');
    }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Length': body.length });
    res.end(body);
  });
}

function openEvents(app, req, res) {
  res.writeHead(200, SSE_HEADERS);
  res.write(': connected\n\n');
  app.events.add(res);
  const ping = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(': ping\n\n');
    } catch (err) {
      // 连接已断开
    }
  }, 25000);
  app.timers.add(ping);
  const cleanup = () => {
    clearInterval(ping);
    app.timers.delete(ping);
    app.events.delete(res);
  };
  res.on('close', cleanup);
  res.on('error', cleanup);
}

async function handle(app, req, res) {
  // 只接受本机地址，拒绝其它网站跨站调用（防止网页偷偷改配置、把key发到别处）
  const host = String(req.headers.host || '').toLowerCase();
  if (host !== '127.0.0.1:' + app.port && host !== 'localhost:' + app.port) {
    return sendJson(res, 403, { error: '禁止访问' });
  }
  const origin = req.headers.origin;
  if (origin && origin !== 'http://127.0.0.1:' + app.port && origin !== 'http://localhost:' + app.port) {
    return sendJson(res, 403, { error: '禁止跨站访问' });
  }
  const base = 'http://127.0.0.1:' + app.port;
  let url;
  try {
    url = new URL(req.url, base);
  } catch (err) {
    return sendJson(res, 400, { error: '地址格式错误' });
  }
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch (err) {
    return sendJson(res, 400, { error: '地址格式错误' });
  }
  if (!pathname.startsWith('/api/')) return serveStatic(app, res, pathname);

  const token = req.headers['x-token'];
  if (token !== app.token && url.searchParams.get('token') !== app.token) {
    return sendJson(res, 403, { error: '令牌校验失败，请刷新页面' });
  }
  if (req.method === 'GET' && pathname === '/api/events') return openEvents(app, req, res);
  if (req.method === 'GET' && pathname === '/api/config') return sendJson(res, 200, publicConfig(app));
  if (req.method === 'GET' && pathname === '/api/provider_key') {
    const index = Number(url.searchParams.get('index'));
    const p = app.config.providers[index];
    if (!Number.isInteger(index) || index < 0 || !p) return sendJson(res, 404, { error: '供应商不存在' });
    return sendJson(res, 200, { key: p.key });
  }
  if (req.method === 'GET' && pathname === '/api/file') return handleFileDownload(app, res, url);
  if (req.method === 'POST' && pathname === '/api/open') return handleOpenFile(app, req, res);
  if (req.method === 'POST' && pathname === '/api/config') return handlePostConfig(app, req, res);
  if (req.method === 'POST' && pathname === '/api/selection') return handleSelection(app, req, res);
  if (req.method === 'POST' && pathname === '/api/chat') return handleChat(app, req, res);
  if (req.method === 'GET' && pathname === '/api/sessions') return handleSessionsList(app, res);
  if (req.method === 'POST' && pathname === '/api/sessions') return handleSessionCreate(app, req, res);
  if (req.method === 'GET' && pathname === '/api/session') return handleSessionGet(app, res, url);
  if (req.method === 'POST' && pathname === '/api/session') return handleSessionSave(app, req, res);
  if (req.method === 'POST' && pathname === '/api/session_delete') return handleSessionDel(app, req, res);
  if (req.method === 'POST' && pathname === '/api/workspace') return handleWorkspace(app, req, res);
  if (req.method === 'POST' && pathname === '/api/workspace_remove') return handleWorkspaceRemove(app, req, res);
  if (pathname === '/api/term') return handleTerm(app, req, res, url);
  sendJson(res, 404, { error: '接口不存在' });
}

function openBrowser(url) {
  const target = process.platform === 'win32'
    ? { cmd: 'cmd', args: ['/c', 'start', '', url] }
    : process.platform === 'darwin'
      ? { cmd: 'open', args: [url] }
      : { cmd: 'xdg-open', args: [url] };
  try {
    spawn(target.cmd, target.args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch (err) {
    // 打不开浏览器也没关系，地址已经打印出来了
  }
}

// 启动服务。options 用于测试时改端口、配置路径等；返回 { url, port, close() }
function start(options) {
  const opt = Object.assign({}, DEFAULTS, {
    configPath: path.join(PROJECT_DIR, 'ai_gui_config.json'),
    legacyPath: path.join(PROJECT_DIR, 'ai_terminal_config.txt'),
    sessionsPath: path.join(ROOT, 'sessions.json'),
  }, options || {});
  const app = {
    opt: opt,
    config: { current_provider: '', current_model: '', providers: [], permission: 'workspace', workspace: PROJECT_DIR, workspaces: [PROJECT_DIR], ui: Object.assign({}, DEFAULT_UI_SETTINGS) },
    sessions: [],        // 工作区里的会话（聊天记录）
    events: new Set(),   // 已连上来的页面通知通道
    timers: new Set(),
    token: crypto.randomBytes(24).toString('hex'),
    systemPrompt: fs.readFileSync(path.join(ROOT, 'prompt.txt'), 'utf8').replace(/^\uFEFF/, ''),
    server: null,
    port: 0,
    url: '',
  };
  loadConfig(app);
  loadSessions(app);
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    handle(app, req, res).catch((err) => {
      console.error('[请求失败] ' + req.method + ' ' + req.url + '：'
        + (err && err.stack ? err.stack : String(err)));
      if (res.headersSent) {
        try {
          // 已经开始推流：补一条 error 事件再断开，页面才不会只显示“连接中断了”
          if (String(res.getHeader('Content-Type') || '').startsWith('text/event-stream')) {
            res.write('data: ' + JSON.stringify({ type: 'error', text: '出错：' + shortErr(err) }) + '\n\n');
          }
          res.end();
        } catch (e) {
          // 连接已断开
        }
        return;
      }
      sendJson(res, err.status || 500, { error: err.message || '服务器内部错误' });
    });
  });
  app.server = server;
  return new Promise((resolve, reject) => {
    let port = opt.port;
    let tries = 0;
    const onError = (err) => {
      // 端口被占用就换下一个端口
      if (err.code === 'EADDRINUSE' && opt.port !== 0 && tries < 20) {
        tries += 1;
        port += 1;
        tryListen();
      } else {
        reject(err);
      }
    };
    const tryListen = () => {
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', onError);
        app.port = server.address().port;
        app.url = 'http://127.0.0.1:' + app.port + '/';
        app.close = () => new Promise((done) => {
          const fallback = setTimeout(done, 2000);
          for (const t of app.timers) clearInterval(t);
          termCloseAll(app);
          for (const client of app.events) {
            try {
              client.end();
            } catch (err) {
              // 已断开
            }
          }
          server.close(() => {
            clearTimeout(fallback);
            done();
          });
          if (server.closeAllConnections) server.closeAllConnections();
        });
        if (opt.openBrowser) openBrowser(app.url);
        resolve(app);
      });
    };
    tryListen();
  });
}

module.exports = { start: start };

if (require.main === module) {
  start({ openBrowser: !process.argv.includes('--no-open') }).then((app) => {
    console.log('AI Web UI started: ' + app.url);
    console.log('If the browser did not open automatically, copy the address above into your browser.');
    console.log('Close this window (or press Ctrl+C) to stop the server.');
  }).catch((err) => {
    console.error('Startup failed: ' + (err && err.message ? err.message : err));
    process.exit(1);
  });
}
