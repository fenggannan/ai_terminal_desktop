'use strict';
// ==================== workspace 档写入守卫 ====================
// 这不是沙箱：进程仍然以当前用户身份运行，能否真正写成功由操作系统决定。
// 这里做的是“执行前的静态判定”，把命令里的写目标还原成真实绝对路径，
// 再判断是否落在工作区内。相比早期版本多做了四件事：
//   1) 展开 %VAR%（含 %~dp0 / %~nx0 这类批处理参数），让 %TEMP%\x.txt 这类写法不再绕过；
//   2) 对相对路径按“命令段推进后的 cwd”解析，cd .. / pushd 之后写哪里算得出来；
//   3) 用 realpath 解析 junction / 符号链接，链接指向工作区外时按外部处理；
//   4) 覆盖重定向、del/rd/ren/move/copy/xcopy/robocopy/md、powershell 宿主等写入口。
// 仍然存在无法判定的情况（动态拼出来的路径、脚本里间接写、程序自身副作用），
// 所以它只是启发式的加强版，不是隔离。

const fs = require('fs');
const path = require('path');

const W = path.win32;

const WRITE_CMDS = new Set([
  'del', 'erase', 'rd', 'rmdir', 'ren', 'rename', 'move', 'copy',
  'xcopy', 'robocopy', 'md', 'mkdir',
]);
// 这三个工具只有带「保存到本地」的参数才算写，参数解析见 commandTargets
const DOWNLOAD_CMDS = new Set(['curl', 'certutil', 'bitsadmin']);
const SHELL_HOSTS = new Set(['powershell', 'pwsh', 'cmd', 'wscript', 'cscript', 'mshta']);
const LINK_CMDS = new Set(['mklink', 'junction', 'linkd', 'subst']);
const CD_CMDS = new Set(['cd', 'chdir', 'pushd']);

// 表单里出现这些命令就视为“可能写入”，用于决定要不要检查 cd 逃逸
function isWriteCommand(base) {
  return WRITE_CMDS.has(base) || SHELL_HOSTS.has(base) || DOWNLOAD_CMDS.has(base);
}

// 展开 cmd 变量：%NAME%（大小写不敏感）、%~dp0 之类批处理参数、%% 转义。
function expandVars(text, env) {
  const envMap = env || process.env || {};
  const lowered = new Map();
  for (const key of Object.keys(envMap)) {
    const v = envMap[key];
    if (typeof v === 'string') lowered.set(key.toLowerCase(), v);
  }
  return String(text || '').replace(/%%|%([^%\s]+)%/g, (token, name) => {
    if (token === '%%') return '%';
    const hit = lowered.get(String(name).toLowerCase());
    return typeof hit === 'string' ? hit : token;
  });
}

// 按 & && | || 和换行切命令段，双引号内部不切；^ 转义的字符原样保留。
function splitSegments(text) {
  const src = String(text || '');
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"') {
      quoted = !quoted;
      cur += ch;
      continue;
    }
    if (quoted) {
      cur += ch;
      continue;
    }
    if (ch === '^' && i + 1 < src.length) {
      cur += src[i + 1];
      i++;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      out.push(cur);
      cur = '';
      i++;
      continue;
    }
    if (ch === '&' || ch === '|' || ch === '\n' || ch === '\r') {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter((s) => s.length > 0);
}

// 词法：双引号内整体算一个词，保留是否带引号的信息（带引号的路径允许空格）。
function tokenize(segment) {
  const src = String(segment || '');
  const words = [];
  let cur = '';
  let quoted = false;
  let has = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"') {
      quoted = !quoted;
      has = true;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (has || cur) {
        words.push({ text: cur, quoted });
        cur = '';
        has = false;
        quoted = false;
      }
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has || cur) words.push({ text: cur, quoted });
  return words;
}

function isSwitch(word) {
  if (!word) return false;
  if (/^[a-zA-Z]:/.test(word)) return false;    // D:\path 是盘符路径，不是开关
  return /^[-\/]/.test(word);
}

function baseName(word) {
  const b = W.basename(String(word || '').replace(/^"+|"+$/g, ''));
  return b.toLowerCase().replace(/\.(exe|com|bat|cmd|ps1)$/i, '');
}

// 相对路径按 base 解析；带未展开 % 的路径返回 null（不可判定）
function toAbsolute(word, base) {
  const raw = String(word || '').trim().replace(/^"+|"+$/g, '');
  if (!raw) return null;
  if (raw.indexOf('%') !== -1) return null;
  if (raw === 'nul' || raw.toLowerCase() === 'nul' || /^[&]?[12]$/.test(raw)) return '';
  let p = raw;
  if (/^\\\\/.test(p)) return W.normalize(p);                        // UNC
  if (/^[a-zA-Z]:/.test(p)) return W.normalize(p);
  if (/^[\\/]/.test(p)) return W.normalize(W.join(W.parse(base).root || 'C:\\', p));
  return W.normalize(W.join(base, p));
}

// 尽最大努力把路径换成真实路径：从最深的已存在祖先开始 realpath，再拼回不存在的尾部。
// 这样 junction / 符号链接会解析到真实目标；解析失败时原样返回（保守方向由调用方决定）。
function realpathLoose(p) {
  const abs = W.normalize(p);
  let target = abs;
  const tail = [];
  for (let i = 0; i < 40; i++) {
    try {
      const real = fs.realpathSync.native(target);
      return tail.length ? W.join(real, ...tail.reverse()) : real;
    } catch (err) {
      const parent = W.dirname(target);
      if (parent === target) return abs;
      tail.push(W.basename(target));
      target = parent;
    }
  }
  return abs;
}

function normalizeCase(p) {
  return W.normalize(p).replace(/[\\/]+$/, '').toLowerCase();
}

function isInside(root, p) {
  const r = normalizeCase(realpathLoose(root));
  const t = normalizeCase(realpathLoose(p));
  if (!r || !t) return false;
  return t === r || t.startsWith(r + '\\');
}

// 从一段里取出重定向目标（跳过 >nul、2>&1 这类无落点的重定向）
function redirectTargets(words) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    // `>` 紧贴前一个参数（如 `echo hi>C:\x.txt`）时，词并不以 > 开头；
    // 对未加引号的词按第一个 > 截断，使重定向部分仍能被下面的正则识别。
    let w = words[i].text;
    if (!words[i].quoted) {
      const gt = w.indexOf('>');
      if (gt > 0) w = w.slice(gt);
    }
    const m = /^(?:\d)?(>>?)(.*)$/.exec(w);
    if (!m) continue;
    const rest = m[2];
    if (rest) {
      const cleaned = rest.replace(/^&[12]$/, '');
      if (cleaned) out.push({ word: cleaned, quoted: words[i].quoted, kind: 'redirect' });
      continue;
    }
    const next = words[i + 1];
    if (!next) continue;
    const nw = next.text.replace(/^&[12]$/, '');
    if (!nw) continue;
    out.push({ word: nw, quoted: next.quoted, kind: 'redirect' });
    i++;
  }
  return out;
}

// 各写命令的目标参数位置（参数里去掉开关；copy/xcopy/robocopy 取最后一个非开关参数）
function commandTargets(base, args) {
  const plain = args.filter((w) => !isSwitch(w.text));
  const lastPlain = () => (plain.length ? [plain[plain.length - 1]] : []);
  if (base === 'curl') {
    const out = [];
    const has = (re) => args.some((w) => re.test(w.text));
    if (!has(/^(?:-o|--output|--output=|-O)/i)) return out;      // 不带输出参数时只读
    for (let i = 0; i < args.length; i++) {
      const t = args[i].text;
      if (/^--output=/i.test(t)) out.push({ text: t.slice(9), quoted: false });
      else if (/^(?:-o|--output)$/i.test(t) && args[i + 1]) out.push(args[i + 1]);
    }
    return out;
  }
  if (base === 'certutil') {
    // -urlcache / -f 下载时，最后一个非开关参数是保存路径
    const isUrlCache = args.some((w) => /^[-\/](?:urlcache|UC)$/i.test(w.text));
    return isUrlCache ? lastPlain() : [];
  }
  if (base === 'bitsadmin') {
    const isTransfer = args.some((w) => /^[-\/]transfer$/i.test(w.text));
    return isTransfer ? lastPlain() : [];
  }
  if (!plain.length) return [];
  switch (base) {
    case 'copy':
    case 'xcopy':
    case 'robocopy':
    case 'move':
    case 'ren':
    case 'rename':
      return plain.length >= 2 ? lastPlain() : [];
    default:
      return plain;      // del / rd / md / mkdir 等：所有非开关参数都是目标
  }
}

// powershell / pwsh / cmd / wscript 这类宿主：参数里出现的路径都当写目标。
// 宿主常常把整段脚本塞进一个带引号的词里（-Command "Set-Content -Path C:\x y"），
// 所以这里先把参数拼回一条文本，再用正则抓绝对路径、UNC、%VAR% 开头的路径，
// 以及 -Path / Out-File / Set-Content 这类参数后面的裸路径（含相对路径，按 cwd 解析）。
function hostTargets(args) {
  const text = args.map((w) => w.text).join(' ');
  const out = [];
  const absRe = /(?:[a-zA-Z]:[\\/]|\\\\|%[^%\s]+%[\\/])[^\s"'&|;,]*/g;
  let m;
  while ((m = absRe.exec(text)) !== null) {
    const p = m[0].replace(/[.,;]+$/, '');
    if (p) out.push({ text: p, quoted: false });
  }
  const argRe = /(?:-Path|-LiteralPath|-File|-Destination|-OutFile|Out-File|Set-Content|Add-Content|New-Item|Remove-Item|Copy-Item|Move-Item)[\s=]+"?([^\s"'&|;,]+)/gi;
  while ((m = argRe.exec(text)) !== null) {
    const p = m[1].replace(/[.,;]+$/, '');
    if (p && p.indexOf('-') !== 0 && p.indexOf('$') !== 0) out.push({ text: p, quoted: false });
  }
  return out;
}

// 主入口：判断一条 workspace 档命令是否会写到工作区外。
// 返回 { ok: boolean, reason: string, targets: string[] }
function checkWorkspaceWrite(command, workspace, options) {
  const opts = options || {};
  const ws = W.resolve(String(workspace || ''));
  if (!ws) return { ok: true, reason: '', targets: [] };
  const text = expandVars(command, opts.env);
  const segments = splitSegments(text);
  const targets = [];
  let cwd = W.resolve(String(opts.cwd || ws));

  for (const seg of segments) {
    const words = tokenize(seg);
    if (!words.length) continue;
    const base = baseName(words[0].text);
    const args = words.slice(1);

    if (LINK_CMDS.has(base)) {
      return {
        ok: false,
        reason: '检测到链接/挂载类命令（' + base + '），会把工作区映射到外部路径。',
        targets: [],
      };
    }

    if (CD_CMDS.has(base)) {
      const target = args.find((w) => !isSwitch(w.text) && w.text.toLowerCase() !== '/d');
      if (target) {
        const abs = toAbsolute(target.text, cwd);
        if (abs === null) {
          return { ok: false, reason: 'cd 的目标路径含无法展开的变量：' + target.text, targets: [] };
        }
        if (abs) {
          if (!isInside(ws, abs)) {
            return {
              ok: false,
              reason: '命令先切换到工作区外的目录（' + abs + '），之后的相对路径无法保证落在工作区内。',
              targets: [abs],
            };
          }
          cwd = abs;
        }
      }
      continue;
    }

    // 重定向先收，再按命令类型收参数目标
    const rs = redirectTargets(words);
    for (const r of rs) {
      const abs = toAbsolute(r.word, cwd);
      if (abs === null) {
        return { ok: false, reason: '重定向目标含无法展开的变量：' + r.word, targets: [] };
      }
      if (abs) targets.push(abs);
    }

    if (isWriteCommand(base)) {
      const picked = SHELL_HOSTS.has(base) ? hostTargets(args) : commandTargets(base, args);
      for (const w of picked) {
        const abs = toAbsolute(w.text, cwd);
        if (abs === null) {
          return { ok: false, reason: '写入目标含无法展开的变量：' + w.text, targets: [] };
        }
        if (abs) targets.push(abs);
      }
    }
  }

  for (const t of targets) {
    if (!isInside(ws, t)) {
      return { ok: false, reason: '写入目标不在工作区内：' + t, targets };
    }
  }
  return { ok: true, reason: '', targets };
}

module.exports = {
  checkWorkspaceWrite,
  expandVars,
  splitSegments,
  tokenize,
  isInside,
  realpathLoose,
  toAbsolute,
};
