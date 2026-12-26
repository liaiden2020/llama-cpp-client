'use strict';

/**
 * Llama 启动台 v3.7 —— llama.cpp 引擎更新中心（主进程模块）
 *
 * 纯 Node 模块（不依赖 Electron），通过 deps 注入路径 / 服务生命周期 / 日志 / 事件，便于隔离测试。
 * 职责：
 *  - 版本探测：查询 GitHub 上 ggml-org/llama.cpp 最新的 b* 每日构建（含 win-vulkan-x64 资产与 sha256 digest）
 *  - 一键升级：下载（断点 .part 续传）→ SHA256 校验 → 解压暂存 → 版本验证 → 停服 → 备份旧引擎 →
 *              替换 → 探活（--version + 服务 /health）→ 失败自动回滚
 *  - 手动导入：从本地 zip 执行同样的校验 / 备份 / 替换 / 冒烟 / 回滚流程
 *  - 回滚管理：保留最近 5 份备份，支持一键回滚
 *  - 客户端更新提示：查询 liaiden2020/llama-cpp-client 最新 Release 并比较版本号
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const LLAMA_REPO = 'ggml-org/llama.cpp';
const APP_REPO = 'liaiden2020/llama-cpp-client';
const DEFAULT_API_BASE = 'https://api.github.com';
const MAX_BACKUPS = 5;
const CHECK_TTL_MS = 5 * 60 * 1000;
const MAX_ZIP_BYTES = 512 * 1024 * 1024;
const MAX_JSON_BYTES = 8 * 1024 * 1024; // 响应体上限（压缩后 8MB / 解压后 16MB）
const MAX_JSON_DECODED_BYTES = 16 * 1024 * 1024;
const REQUIRED_FILES = ['llama.exe', 'llama-server.exe'];

const isEngineFile = (name) => /\.(exe|dll)$/i.test(name) || name === 'LICENSE-LLVM-OpenMP';

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024 * 1024) return `${(v / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  if (v >= 1024) return `${Math.round(v / 1024)} KB`;
  return `${v} B`;
}

function mapNetError(e) {
  if (!e) return new Error('网络请求失败');
  const code = e.code || '';
  let friendly = '';
  if (code === 'ECONNREFUSED') friendly = '连接被拒绝';
  else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') friendly = '无法解析域名（请检查网络或 DNS）';
  else if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') friendly = '连接超时';
  else if (code === 'ECONNRESET' || code === 'EPIPE') friendly = '连接被重置';
  else if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') friendly = '网络不可达';
  if (!friendly) return e;
  const err = new Error(`${friendly}（${code}）`);
  err.code = code;
  return err;
}

function parseProxy(raw) {
  if (!raw) return null;
  try {
    const u = new URL(String(raw).trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
    let authHeader = '';
    if (u.username) {
      const user = decodeURIComponent(u.username);
      const pass = decodeURIComponent(u.password || '');
      authHeader = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
    }
    return { host: u.hostname, port, authHeader };
  } catch {
    return null;
  }
}

/** 发起单次 HTTP(S) 请求，返回 { res, req }（不做重定向） */
function requestOnce(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch {
      reject(new Error(`无效的地址：${urlStr}`));
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(new Error(`不支持的协议：${u.protocol}`));
      return;
    }
    const headers = Object.assign({}, opts.headers || {});
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) {
      headers['User-Agent'] = 'LlamaLauncher-Updater/3.7';
    }
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'host')) headers.Host = u.host;
    const timeoutMs = opts.timeoutMs || 20000;
    const proxy = parseProxy(opts.proxyUrl);
    const isHttps = u.protocol === 'https:';
    const host = u.hostname;
    const port = Number(u.port) || (isHttps ? 443 : 80);
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const succeed = (res, req) => {
      if (settled) {
        try {
          res.resume();
        } catch {
          /* 忽略 */
        }
        return;
      }
      settled = true;
      resolve({ res, req });
    };
    const attach = (req) => {
      req.on('error', (e) => fail(mapNetError(e)));
      req.setTimeout(timeoutMs, () => {
        const err = codedError('ETIMEDOUT', '连接超时');
        try {
          req.destroy(err);
        } catch {
          /* 忽略 */
        }
        fail(err);
      });
      req.end();
    };

    try {
      if (!proxy) {
        const req = (isHttps ? https : http).request(
          {
            protocol: u.protocol,
            hostname: host,
            port,
            path: u.pathname + u.search,
            method: opts.method || 'GET',
            headers
          },
          (res) => succeed(res, req)
        );
        attach(req);
        return;
      }
      if (!isHttps) {
        const req = http.request(
          {
            host: proxy.host,
            port: proxy.port,
            path: urlStr,
            method: opts.method || 'GET',
            headers: Object.assign({ Host: u.host }, headers, proxy.authHeader ? { 'Proxy-Authorization': proxy.authHeader } : {})
          },
          (res) => succeed(res, req)
        );
        attach(req);
        return;
      }
      // HTTPS over HTTP CONNECT 代理
      const connectReq = http.request({
        host: proxy.host,
        port: proxy.port,
        method: 'CONNECT',
        path: `${host}:${port}`,
        headers: Object.assign({ Host: `${host}:${port}` }, proxy.authHeader ? { 'Proxy-Authorization': proxy.authHeader } : {})
      });
      connectReq.on('connect', (cres, socket, head) => {
        if (cres.statusCode !== 200) {
          try {
            socket.destroy();
          } catch {
            /* 忽略 */
          }
          fail(new Error(`代理连接失败（HTTP ${cres.statusCode}）`));
          return;
        }
        if (head && head.length) socket.unshift(head);
        const req2 = https.request(
          {
            host,
            port,
            path: u.pathname + u.search,
            method: opts.method || 'GET',
            headers: Object.assign({}, headers, { Host: u.host }),
            createConnection: () => tls.connect({ socket, servername: host })
          },
          (res2) => succeed(res2, req2)
        );
        attach(req2);
      });
      connectReq.on('error', (e) => fail(mapNetError(e)));
      connectReq.setTimeout(timeoutMs, () => {
        const err = codedError('ETIMEDOUT', '连接代理超时');
        try {
          connectReq.destroy(err);
        } catch {
          /* 忽略 */
        }
        fail(err);
      });
      connectReq.end();
    } catch (e) {
      fail(mapNetError(e));
    }
  });
}

/** 跟随 301/302/303/307/308 重定向，返回最终响应流 */
async function openResponse(urlStr, opts = {}, maxHops = 5) {
  let current = urlStr;
  for (let hop = 0; hop <= maxHops; hop++) {
    const { res } = await requestOnce(current, opts);
    const code = res.statusCode || 0;
    if ([301, 302, 303, 307, 308].includes(code) && res.headers && res.headers.location) {
      try {
        res.resume();
      } catch {
        /* 忽略 */
      }
      current = new URL(res.headers.location, current).toString();
      continue;
    }
    return { res, finalUrl: current };
  }
  throw codedError('TOO_MANY_REDIRECTS', '重定向次数过多');
}

function httpStatusError(status, bodyText, what) {
  const body = String(bodyText || '');
  if (status === 403 && /rate limit/i.test(body)) return codedError('RATE_LIMITED', `${what}失败：GitHub 接口触发限流（HTTP 403），请稍后再试`);
  if (status === 404) return codedError('NOT_FOUND', `${what}失败：资源不存在（HTTP 404）`);
  if (status === 403) return codedError('FORBIDDEN', `${what}失败：GitHub 拒绝访问（HTTP 403）`);
  if (status >= 500) return codedError('UPSTREAM', `${what}失败：GitHub 服务异常（HTTP ${status}）`);
  return codedError('HTTP_ERROR', `${what}失败（HTTP ${status}）`);
}

async function fetchJson(url, opts = {}) {
  const timeoutMs = opts.timeoutMs || 20000;
  const headers = Object.assign({ 'Accept-Encoding': 'gzip, deflate' }, opts.headers || {});
  const { res } = await openResponse(url, { headers, proxyUrl: opts.proxyUrl, timeoutMs });
  // 统一总时限：响应头之后如果响应体传输缓慢/停滞，也要在 timeoutMs 内结束，不能无限挂起 UI
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    try {
      res.destroy(codedError('ETIMEDOUT', '请求超时'));
    } catch {
      /* 忽略 */
    }
  }, timeoutMs);
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of res) {
      total += chunk.length;
      if (total > MAX_JSON_BYTES) {
        try {
          res.destroy();
        } catch {
          /* 忽略 */
        }
        throw codedError('TOO_LARGE', '响应数据过大');
      }
      chunks.push(chunk);
    }
  } catch (e) {
    if (timedOut) throw codedError('ETIMEDOUT', '请求超时，请检查网络或代理后重试');
    if (e && e.code === 'TOO_LARGE') throw e;
    if (e && (e.code === 'ETIMEDOUT' || e.code === 'ECONNRESET' || e.code === 'ERR_STREAM_PREMATURE_CLOSE')) {
      throw codedError('ETIMEDOUT', '请求超时或连接中断，请检查网络或代理后重试');
    }
    throw codedError((e && e.code) || 'NETWORK', `读取响应失败：${(e && e.message) || e}`);
  } finally {
    clearTimeout(deadline);
  }
  let buf = Buffer.concat(chunks);
  const enc = String((res.headers && res.headers['content-encoding']) || '').toLowerCase();
  try {
    if (enc === 'gzip' || enc === 'x-gzip') buf = zlib.gunzipSync(buf);
    else if (enc === 'deflate') {
      try {
        buf = zlib.inflateSync(buf);
      } catch {
        buf = zlib.inflateRawSync(buf);
      }
    } else if (enc === 'br') buf = zlib.brotliDecompressSync(buf);
  } catch {
    throw codedError('BAD_JSON', '无法解压服务返回的数据');
  }
  if (buf.length > MAX_JSON_DECODED_BYTES) throw codedError('TOO_LARGE', '响应数据过大');
  const text = buf.toString('utf8');
  if (res.statusCode !== 200) throw httpStatusError(res.statusCode, text, opts.what || '请求');
  try {
    return JSON.parse(text);
  } catch {
    throw codedError('BAD_JSON', '服务返回了无法解析的数据');
  }
}

function cleanReleaseNotes(body) {
  let text = String(body || '').replace(/\r\n/g, '\n');
  if (!text.trim()) return '';
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  text = text.replace(/^\s{0,3}#{1,6}\s*/gm, '');
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1');
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/__([^_]+)__/g, '$1');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2');
  text = text.replace(/^\s*[-*+]\s+/gm, '- ');
  const lines = text
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/g, ''))
    .filter((l) => l.trim());
  return lines.slice(0, 18).join('\n').slice(0, 1200);
}

function parseBuild(tag, version) {
  let m = /^b(\d+)$/i.exec(String(tag || '').trim());
  if (m) return Number(m[1]);
  m = /build\s*(\d+)/i.exec(String(version || ''));
  return m ? Number(m[1]) : 0;
}

/** 从 releases 数组中筛出带 Windows Vulkan x64 资产的 b* 构建，b 号降序 */
function parseLlamaReleases(list) {
  const builds = [];
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || typeof r !== 'object') continue;
    const tag = String(r.tag_name || '');
    const tm = /^b(\d+)$/.exec(tag);
    if (!tm) continue;
    const expected = `llama-${tag}-bin-win-vulkan-x64.zip`;
    const asset = (Array.isArray(r.assets) ? r.assets : []).find((a) => a && a.name === expected);
    if (!asset || !asset.browser_download_url) continue;
    const digest = String(asset.digest || '').replace(/^sha256:/i, '').trim().toLowerCase();
    builds.push({
      tag,
      build: Number(tm[1]),
      name: expected,
      size: Number(asset.size) || 0,
      digest,
      url: asset.browser_download_url,
      publishedAt: r.published_at || '',
      prerelease: !!r.prerelease,
      htmlUrl: r.html_url || `https://github.com/${LLAMA_REPO}/releases/tag/${tag}`,
      notes: cleanReleaseNotes(r.body)
    });
  }
  builds.sort((a, b) => b.build - a.build);
  return builds;
}

function cmpSemver(a, b) {
  const parse = (v) =>
    String(v || '')
      .replace(/^v/i, '')
      .split(/[.+-]/)
      .slice(0, 3)
      .map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (c) => hash.update(c));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function moveDir(src, dst) {
  try {
    fs.renameSync(src, dst);
  } catch (e) {
    if (e.code !== 'EXDEV' && e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
    fs.cpSync(src, dst, { recursive: true });
    fs.rmSync(src, { recursive: true, force: true });
  }
}

function createEngineUpdater(deps) {
  if (!deps || !deps.userDataDir) throw new Error('createEngineUpdater 需要 userDataDir');
  const userDataDir = deps.userDataDir;
  const cacheDir = path.join(userDataDir, 'engine-cache');
  const backupsDir = path.join(userDataDir, 'engine-backups');
  const stateFile = path.join(userDataDir, 'engine-state.json');

  let busy = false;
  let stage = 'idle'; // idle | checking | upgrading | rolling-back
  let progress = null;
  let cancelRequested = false;
  let lastCheck = null;
  let lastCheckError = '';
  let lastResult = null;
  let lastAppUpdate = null;
  let lastPhaseLogged = '';
  let persistLoaded = false;

  const log = (msg, level = 'sys') => {
    try {
      if (deps.log) deps.log(msg, level);
    } catch {
      /* 忽略 */
    }
  };

  function apiBase() {
    return String(deps.ghApiBase || process.env.LLAMA_LAUNCHER_GH_API || DEFAULT_API_BASE).replace(/\/+$/, '');
  }

  function proxyUrl() {
    try {
      const s = deps.getSettings ? deps.getSettings() || {} : {};
      return s.hfProxy || '';
    } catch {
      return '';
    }
  }

  function loadPersisted() {
    if (persistLoaded) return;
    persistLoaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        if (raw.lastCheck && raw.lastCheck.latest) lastCheck = raw.lastCheck;
        if (raw.lastAppUpdate) lastAppUpdate = raw.lastAppUpdate;
      }
    } catch {
      /* 首次运行没有状态文件 */
    }
  }

  function persistState() {
    try {
      fs.mkdirSync(userDataDir, { recursive: true });
      const payload = { lastCheck: lastCheck || null, lastAppUpdate: lastAppUpdate || null };
      fs.writeFileSync(stateFile, JSON.stringify(payload, null, 2), 'utf8');
    } catch {
      /* 状态落盘失败不影响主流程 */
    }
  }

  function emitProgress(patch) {
    // 每个阶段的进度对象独立构造，避免上一阶段的 received/total/detail 残留
    progress = Object.assign({ type: 'progress', phase: '', label: '', percent: 0, time: Date.now() }, patch || {});
    progress.time = Date.now();
    if (progress.phase !== lastPhaseLogged) {
      lastPhaseLogged = progress.phase;
      if (progress.label) log(`[引擎更新] ${progress.label}`, progress.phase === 'failed' || progress.phase === 'rolled-back' ? 'warn' : 'sys');
    }
    try {
      if (deps.onEvent) deps.onEvent(Object.assign({}, progress));
    } catch {
      /* 忽略 */
    }
    return progress;
  }

  // ------------------------------------------------------------------
  // 本地引擎 / 备份
  // ------------------------------------------------------------------

  function collectLocal() {
    let e = null;
    try {
      e = deps.getEngine ? deps.getEngine() : null;
    } catch {
      e = null;
    }
    if (!e || !e.exe || !fs.existsSync(e.exe)) return null;
    const dir = e.dir || path.dirname(e.exe);
    const source = e.source || 'bundled';
    let files = 0;
    let sizeBytes = 0;
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isFile() || !isEngineFile(ent.name)) continue;
        files += 1;
        try {
          sizeBytes += fs.statSync(path.join(dir, ent.name)).size;
        } catch {
          /* 忽略单个文件大小读取失败 */
        }
      }
    } catch {
      /* 忽略目录读取失败 */
    }
    const build = parseBuild(e.tag || '', e.version || '');
    return {
      exe: e.exe,
      dir,
      source,
      version: e.version || '',
      tag: e.tag || (build ? `b${build}` : ''),
      build,
      files,
      sizeBytes,
      canUpdate: source === 'bundled'
    };
  }

  function getBackups() {
    let names = [];
    try {
      names = fs.readdirSync(backupsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return [];
    }
    const out = [];
    for (const id of names) {
      const dir = path.join(backupsDir, id);
      if (!fs.existsSync(path.join(dir, 'llama.exe'))) continue;
      let meta = null;
      try {
        meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
      } catch {
        meta = null;
      }
      let mtime = 0;
      try {
        mtime = fs.statSync(dir).mtimeMs;
      } catch {
        /* 忽略 */
      }
      const fallbackTag = id.replace(/-[0-9]{8}-[0-9]{6}.*$/, '');
      out.push({
        id,
        tag: (meta && meta.tag) || fallbackTag || '',
        version: (meta && meta.version) || '',
        createdAt: (meta && meta.createdAt) || mtime,
        files: (meta && meta.files) || 0,
        sizeBytes: (meta && meta.sizeBytes) || 0,
        kind: (meta && meta.kind) || 'upgrade'
      });
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    return out;
  }

  function pruneBackups() {
    const list = getBackups();
    for (const b of list.slice(MAX_BACKUPS)) {
      try {
        fs.rmSync(path.join(backupsDir, b.id), { recursive: true, force: true });
        log(`[引擎更新] 已清理较旧的备份：${b.id}`, 'sys');
      } catch {
        /* 忽略 */
      }
    }
  }

  function createBackup(engineDir, local, kind) {
    fs.mkdirSync(backupsDir, { recursive: true });
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const baseTag = String(local.tag || 'engine').replace(/[^a-zA-Z0-9._-]/g, '_') || 'engine';
    let id = `${baseTag}-${stamp}`;
    let n = 1;
    while (fs.existsSync(path.join(backupsDir, id))) id = `${baseTag}-${stamp}-${++n}`;
    const dir = path.join(backupsDir, id);
    let files = 0;
    let sizeBytes = 0;
    let entries = [];
    try {
      entries = fs.readdirSync(engineDir);
    } catch (e) {
      throw new Error(`无法读取引擎目录：${e.message}`);
    }
    for (const name of entries) {
      if (!isEngineFile(name)) continue;
      const p = path.join(engineDir, name);
      try {
        const st = fs.statSync(p);
        if (!st.isFile()) continue;
        files += 1;
        sizeBytes += st.size;
      } catch {
        /* 忽略 */
      }
    }
    if (!files) throw new Error('引擎目录为空');
    moveDir(engineDir, dir);
    const meta = { id, tag: local.tag || '', version: local.version || '', createdAt: Date.now(), files, sizeBytes, kind };
    try {
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
    } catch {
      /* meta 写入失败不影响备份本身 */
    }
    return Object.assign({ dir }, meta);
  }

  /** 用备份目录还原引擎目录（只复制引擎文件，保留备份本身不动，成功后由调用方决定是否删除） */
  function restoreDirFromBackup(backupDir, engineDir) {
    const parent = path.dirname(engineDir);
    fs.mkdirSync(parent, { recursive: true });
    const tmp = `${engineDir}.restore-${Date.now()}`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    for (const name of fs.readdirSync(backupDir)) {
      if (!isEngineFile(name)) continue;
      const s = path.join(backupDir, name);
      try {
        if (!fs.statSync(s).isFile()) continue;
        fs.copyFileSync(s, path.join(tmp, name));
      } catch {
        /* 忽略单个文件复制失败，后面会校验 llama.exe 是否存在 */
      }
    }
    if (!fs.existsSync(path.join(tmp, 'llama.exe'))) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw new Error('备份中缺少 llama.exe，无法恢复');
    }
    const old = `${engineDir}.broken-${Date.now()}`;
    let movedOld = false;
    try {
      if (fs.existsSync(engineDir)) {
        fs.renameSync(engineDir, old);
        movedOld = true;
      }
      fs.renameSync(tmp, engineDir);
    } catch (e) {
      try {
        if (movedOld && !fs.existsSync(engineDir)) fs.renameSync(old, engineDir);
      } catch {
        /* 忽略 */
      }
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* 忽略 */
      }
      throw e;
    }
    try {
      if (movedOld) fs.rmSync(old, { recursive: true, force: true });
    } catch {
      /* 旧目录清理失败不影响已恢复的引擎 */
    }
  }

  function installEngineDir(sourceDir, engineDir) {
    fs.rmSync(engineDir, { recursive: true, force: true });
    fs.mkdirSync(engineDir, { recursive: true });
    for (const name of fs.readdirSync(sourceDir)) {
      if (!isEngineFile(name)) continue;
      const s = path.join(sourceDir, name);
      try {
        if (!fs.statSync(s).isFile()) continue;
        fs.copyFileSync(s, path.join(engineDir, name));
      } catch (e) {
        throw new Error(`复制 ${name} 失败：${e.message}`);
      }
    }
    for (const f of REQUIRED_FILES) {
      if (!fs.existsSync(path.join(engineDir, f))) throw new Error(`新引擎文件不完整（缺少 ${f}）`);
    }
  }

  // ------------------------------------------------------------------
  // 网络：升级包下载
  // ------------------------------------------------------------------

  async function downloadAsset(asset, partPath, opts) {
    fs.mkdirSync(path.dirname(partPath), { recursive: true });
    let offset = 0;
    try {
      offset = fs.statSync(partPath).size;
    } catch {
      offset = 0;
    }
    if (asset.size && offset > asset.size) {
      fs.rmSync(partPath, { force: true });
      offset = 0;
    }
    if (asset.size && offset === asset.size) {
      if (opts.onProgress) opts.onProgress({ received: offset, total: asset.size, percent: 100 });
      return { bytes: offset, resumed: true };
    }
    const headers = { Accept: 'application/octet-stream' };
    if (offset > 0) headers.Range = `bytes=${offset}-`;
    const { res } = await openResponse(asset.url, { headers, proxyUrl: opts.proxyUrl, timeoutMs: 30000 });
    const status = res.statusCode || 0;
    if (status === 416) {
      try {
        res.resume();
      } catch {
        /* 忽略 */
      }
      fs.rmSync(partPath, { force: true });
      return downloadAsset(asset, partPath, opts);
    }
    if (status !== 200 && status !== 206) {
      let body = '';
      try {
        for await (const c of res) {
          if (body.length < 2048) body += c.toString('utf8');
        }
      } catch {
        /* 忽略 */
      }
      throw httpStatusError(status, body, '下载引擎包');
    }
    const append = offset > 0 && status === 206;
    const startOffset = append ? offset : 0;
    const headerTotal = Number(res.headers['content-length'] || 0) + startOffset;
    let total = Number(asset.size) || 0;
    if (!total) {
      const cr = String(res.headers['content-range'] || '');
      if (append && /\/(\d+)$/.test(cr)) total = Number(cr.split('/').pop());
      else total = headerTotal;
    }
    const stream = fs.createWriteStream(partPath, { flags: append ? 'a' : 'w' });
    return await new Promise((resolve, reject) => {
      let received = startOffset;
      let settled = false;
      let cancelling = false;
      let lastEmit = 0;
      let cancelTimer = null;
      const emitDl = (force) => {
        const now = Date.now();
        if (!force && now - lastEmit < 180) return;
        lastEmit = now;
        if (opts.onProgress) opts.onProgress({ received, total, percent: total ? Math.min(100, Math.round((received / total) * 100)) : 0 });
      };
      const stopTimer = () => {
        if (cancelTimer) {
          clearInterval(cancelTimer);
          cancelTimer = null;
        }
      };
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        stopTimer();
        if (err) {
          try {
            stream.destroy();
          } catch {
            /* 忽略 */
          }
          try {
            res.destroy();
          } catch {
            /* 忽略 */
          }
          reject(err);
        } else {
          resolve(val);
        }
      };
      const finishCancelled = () => done(null, { cancelled: true, bytes: received });
      const cancelNow = () => {
        if (settled || cancelling) return;
        cancelling = true;
        stopTimer();
        try {
          res.removeListener('data', onData);
        } catch {
          /* 忽略 */
        }
        try {
          res.unpipe(stream);
        } catch {
          /* 忽略 */
        }
        try {
          res.destroy();
        } catch {
          /* 忽略 */
        }
        try {
          stream.end(finishCancelled);
        } catch {
          finishCancelled();
        }
        const fallback = setTimeout(finishCancelled, 300);
        if (fallback.unref) fallback.unref();
      };
      const onData = (chunk) => {
        if (settled || cancelling) return;
        if (opts.isCancelled && opts.isCancelled()) {
          cancelNow();
          return;
        }
        received += chunk.length;
        emitDl(false);
      };
      res.on('data', onData);
      res.on('error', (e) => {
        if (cancelling) return;
        done(mapNetError(e));
      });
      res.on('aborted', () => {
        if (cancelling) return;
        done(codedError('DOWNLOAD_ABORTED', '下载连接中断，可直接重试（将自动续传已下载部分）'));
      });
      res.on('close', () => {
        if (settled || cancelling) return;
        if (!res.complete) done(codedError('DOWNLOAD_ABORTED', '下载连接中断，可直接重试（将自动续传已下载部分）'));
      });
      stream.on('error', (e) => {
        if (cancelling) return;
        done(e);
      });
      stream.on('finish', () => {
        if (settled) return;
        if (cancelling || (opts.isCancelled && opts.isCancelled())) {
          finishCancelled();
          return;
        }
        emitDl(true);
        if (headerTotal && received < headerTotal) {
          done(codedError('DOWNLOAD_INCOMPLETE', '下载未完成（连接提前结束），已保留进度，可重试续传'));
          return;
        }
        done(null, { bytes: received, resumed: append });
      });
      cancelTimer = setInterval(() => {
        if (opts.isCancelled && opts.isCancelled()) cancelNow();
      }, 200);
      res.pipe(stream);
      emitDl(true);
    });
  }

  // ------------------------------------------------------------------
  // zip 校验 / 解压 / 引擎探测
  // ------------------------------------------------------------------

  function tarBin() {
    if (deps.tarBin) return deps.tarBin;
    if (process.env.LLAMA_LAUNCHER_TAR) return process.env.LLAMA_LAUNCHER_TAR;
    const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    return fs.existsSync(sysTar) ? sysTar : 'tar';
  }

  function listZipEntries(zipPath) {
    try {
      const out = execFileSync(tarBin(), ['-tf', zipPath], { windowsHide: true, timeout: 60000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return String(out)
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    } catch (e) {
      const tail = e && e.stderr ? String(e.stderr).trim().split(/\r?\n/).pop() : e.message;
      throw codedError('BAD_ZIP', `无法读取升级包：${tail || e.message}`);
    }
  }

  function validateZipEntries(entries) {
    if (!entries.length) throw codedError('BAD_ZIP', '升级包为空');
    let engineEntries = 0;
    for (const raw of entries) {
      const name = raw.replace(/\\/g, '/');
      if (!name) continue;
      if (name.startsWith('/') || /^[a-zA-Z]:/.test(name) || name.split('/').includes('..')) {
        throw codedError('BAD_ZIP', '升级包内包含不安全的路径，已拒绝解压');
      }
      if (isEngineFile(path.posix.basename(name))) engineEntries += 1;
    }
    if (!engineEntries) throw codedError('BAD_PACKAGE', '升级包内没有 .exe / .dll 引擎文件，可能不是 llama.cpp 引擎包');
  }

  function extractZip(zipPath, destDir) {
    try {
      execFileSync(tarBin(), ['-xf', zipPath, '-C', destDir], { windowsHide: true, timeout: 180000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      const tail = e && e.stderr ? String(e.stderr).trim().split(/\r?\n/).pop() : e.message;
      throw codedError('EXTRACT_FAILED', `解压升级包失败：${tail || e.message}`);
    }
  }

  function findEngineRoot(rootDir) {
    const candidates = [rootDir];
    try {
      for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const sub = path.join(rootDir, ent.name);
        candidates.push(sub);
        try {
          for (const e2 of fs.readdirSync(sub, { withFileTypes: true })) {
            if (e2.isDirectory()) candidates.push(path.join(sub, e2.name));
          }
        } catch {
          /* 忽略 */
        }
      }
    } catch {
      /* 忽略 */
    }
    for (const c of candidates) {
      if (REQUIRED_FILES.every((f) => fs.existsSync(path.join(c, f)))) return c;
    }
    return null;
  }

  async function probeEngineDir(dir) {
    for (const f of REQUIRED_FILES) {
      if (!fs.existsSync(path.join(dir, f))) return { ok: false, message: `缺少 ${f}` };
    }
    let raw = '';
    try {
      raw = String((await deps.probeVersion(path.join(dir, 'llama.exe'))) || '');
    } catch (e) {
      return { ok: false, message: e.message || '无法执行 llama.exe --version' };
    }
    const m = /version:\s*(.+)/i.exec(raw);
    const version = m ? m[1].trim() : raw.trim();
    if (!version) return { ok: false, message: 'llama.exe --version 无输出' };
    const bm = /build\s*(\d+)/i.exec(raw);
    return { ok: true, version, tag: bm ? `b${bm[1]}` : '', build: bm ? Number(bm[1]) : 0 };
  }

  function checkDiskSpace(expectedBytes) {
    if (typeof fs.statfsSync !== 'function') return { ok: true };
    try {
      const needCache = Math.max(expectedBytes * 2, 80 * 1024 * 1024) + 120 * 1024 * 1024;
      const a = fs.statfsSync(cacheDir);
      const freeCache = Number(a.bavail) * Number(a.bsize);
      if (freeCache < needCache) {
        return { ok: false, message: `缓存目录所在磁盘空间不足：仅剩 ${fmtBytes(freeCache)}，至少需要 ${fmtBytes(needCache)}。请清理磁盘后重试。` };
      }
      const local = collectLocal();
      if (local && local.dir) {
        const b = fs.statfsSync(local.dir);
        const freeEngine = Number(b.bavail) * Number(b.bsize);
        const needEngine = Math.max(expectedBytes * 3, 80 * 1024 * 1024) + 80 * 1024 * 1024;
        if (freeEngine < needEngine) {
          return { ok: false, message: `引擎目录所在磁盘空间不足：仅剩 ${fmtBytes(freeEngine)}，至少需要 ${fmtBytes(needEngine)}。请清理磁盘后重试。` };
        }
      }
    } catch {
      /* statfs 不可用时跳过磁盘预检 */
    }
    return { ok: true };
  }

  // ------------------------------------------------------------------
  // 状态 / 预检
  // ------------------------------------------------------------------

  function preflight() {
    const local = collectLocal();
    if (!local) return { ok: false, message: '未找到 llama.exe，无法更新引擎。请先在「服务与目录」中指定引擎路径。' };
    if (local.source !== 'bundled') {
      return { ok: false, message: `当前使用的是自定义 llama.exe（${local.exe}）。引擎更新中心只管理内置引擎，请先在「服务与目录」切回内置引擎。` };
    }
    const st = deps.getServerState ? deps.getServerState() || {} : {};
    if (st.external) return { ok: false, message: '当前接管的是外部 llama 服务，无法自动更新引擎。请先停止外部服务。' };
    if (st.status === 'starting' || st.status === 'stopping') {
      return { ok: false, message: `模型服务正在${st.status === 'starting' ? '启动' : '停止'}中，请稍候再试。` };
    }
    return { ok: true, local };
  }

  function getStatus() {
    loadPersisted();
    const local = collectLocal();
    const lc = lastCheck || null;
    let hasUpdate = false;
    let upToDate = false;
    let behind = 0;
    if (lc && lc.latest) {
      if (local && local.build > 0 && Number(lc.latest.build) > 0) {
        hasUpdate = Number(lc.latest.build) > local.build;
        behind = Math.max(0, Number(lc.latest.build) - local.build);
      } else if (local) {
        hasUpdate = local.tag !== lc.latest.tag;
      }
      upToDate = !hasUpdate;
    }
    const appCurrent = deps.getAppVersion ? deps.getAppVersion() : '';
    const appUpdate = lastAppUpdate
      ? Object.assign({}, lastAppUpdate, { hasUpdate: !!lastAppUpdate.latestVersion && cmpSemver(lastAppUpdate.latestVersion, appCurrent) > 0 })
      : null;
    return {
      local,
      backups: getBackups(),
      lastCheck: lc,
      lastCheckError,
      hasUpdate,
      upToDate,
      behind,
      busy,
      stage,
      progress: busy ? progress : null,
      lastResult,
      appUpdate,
      appVersion: appCurrent,
      maxBackups: MAX_BACKUPS
    };
  }

  // ------------------------------------------------------------------
  // 检查更新
  // ------------------------------------------------------------------

  async function check(opts = {}) {
    loadPersisted();
    if (busy) return { ok: false, code: 'BUSY', message: '正在升级引擎，请稍候再试', status: getStatus() };
    if (!opts.force && lastCheck && lastCheck.latest && Date.now() - (lastCheck.checkedAt || 0) < CHECK_TTL_MS) {
      const local = collectLocal();
      if (local && local.tag === lastCheck.localTag) return Object.assign({ ok: true, cached: true }, lastCheck);
    }
    busy = true;
    stage = 'checking';
    lastPhaseLogged = '';
    emitProgress({ phase: 'checking', label: '正在检查引擎更新…', percent: 0 });
    try {
      const local = collectLocal();
      if (!local) throw new Error('未找到 llama.exe，请先在「服务与目录」中指定引擎路径');
      const url = `${apiBase()}/repos/${LLAMA_REPO}/releases?per_page=30`;
      const data = await fetchJson(url, {
        proxyUrl: proxyUrl(),
        timeoutMs: 20000,
        what: '检查更新',
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
      });
      if (!Array.isArray(data)) throw new Error('GitHub 返回了无法识别的数据');
      const builds = parseLlamaReleases(data);
      if (!builds.length) throw new Error('GitHub 上暂未找到带 Windows Vulkan x64 资产的 b* 构建');
      const latest = builds[0];
      const hasUpdate = local.build > 0 ? latest.build > local.build : local.tag !== latest.tag;
      lastCheck = {
        checkedAt: Date.now(),
        localTag: local.tag,
        localBuild: local.build,
        latest: {
          tag: latest.tag,
          build: latest.build,
          name: latest.name,
          size: latest.size,
          digest: latest.digest,
          url: latest.url,
          publishedAt: latest.publishedAt,
          htmlUrl: latest.htmlUrl,
          notes: latest.notes
        },
        hasUpdate,
        upToDate: !hasUpdate,
        behind: local.build > 0 ? Math.max(0, latest.build - local.build) : 0,
        recent: builds.slice(0, 5).map((b) => ({ tag: b.tag, build: b.build, publishedAt: b.publishedAt, size: b.size }))
      };
      lastCheckError = '';
      persistState();
      emitProgress({ phase: 'checked', label: hasUpdate ? `发现新版本 ${latest.tag}` : '引擎已是最新版本', percent: 100, done: true });
      log(`[引擎更新] 检查完成：当前 ${local.tag || '未知'}，最新 ${latest.tag}${hasUpdate ? `（落后 ${lastCheck.behind} 个构建）` : '（已是最新）'}`, 'sys');
      return Object.assign({ ok: true }, lastCheck);
    } catch (e) {
      const message = e && e.message ? e.message : '检查更新失败';
      lastCheckError = message;
      log(`[引擎更新] 检查失败：${message}`, 'warn');
      emitProgress({ phase: 'failed', label: `检查更新失败：${message}`, percent: 100, done: true });
      return { ok: false, code: e.code || 'CHECK_FAILED', message, local: collectLocal(), latest: lastCheck ? lastCheck.latest : null };
    } finally {
      busy = false;
      stage = 'idle';
      progress = null;
    }
  }

  async function checkAppUpdate() {
    if (busy) return { ok: false, code: 'BUSY', message: '正在升级引擎，请稍候再试' };
    const current = deps.getAppVersion ? deps.getAppVersion() : '';
    try {
      const url = `${apiBase()}/repos/${APP_REPO}/releases/latest`;
      const data = await fetchJson(url, {
        proxyUrl: proxyUrl(),
        timeoutMs: 15000,
        what: '检查客户端更新',
        headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
      });
      const latestVersion = String(data.tag_name || data.name || '').replace(/^v/i, '').trim();
      if (!/^\d+\.\d+/.test(latestVersion)) throw new Error('发布信息缺少版本号');
      const assets = (Array.isArray(data.assets) ? data.assets : [])
        .filter((a) => a && /\.(exe|zip|msi)$/i.test(a.name || ''))
        .map((a) => ({ name: a.name, size: a.size || 0, downloadUrl: a.browser_download_url || '' }));
      const hasUpdate = cmpSemver(latestVersion, current) > 0;
      lastAppUpdate = {
        checkedAt: Date.now(),
        current,
        latestVersion,
        tag: data.tag_name || `v${latestVersion}`,
        htmlUrl: data.html_url || `https://github.com/${APP_REPO}/releases/latest`,
        publishedAt: data.published_at || '',
        notes: cleanReleaseNotes(data.body),
        assets,
        hasUpdate
      };
      persistState();
      return Object.assign({ ok: true }, lastAppUpdate);
    } catch (e) {
      if (e && e.code === 'NOT_FOUND') {
        lastAppUpdate = { checkedAt: Date.now(), current, latestVersion: '', hasUpdate: false, message: '仓库暂未发布正式 Release' };
        persistState();
        return Object.assign({ ok: true }, lastAppUpdate);
      }
      const message = e && e.message ? e.message : '检查客户端更新失败';
      return { ok: false, code: (e && e.code) || 'APP_CHECK_FAILED', message, current };
    }
  }

  // ------------------------------------------------------------------
  // 升级主流程
  // ------------------------------------------------------------------

  async function runUpgrade(opts) {
    if (busy) return { ok: false, code: 'BUSY', message: '已有引擎更新任务正在进行，请稍候' };
    const pre = preflight();
    if (!pre.ok) return { ok: false, code: 'PRECONDITION', message: pre.message };
    const local = pre.local;
    const manual = !!opts.manual;
    const asset = opts.asset || null;
    if (!manual) {
      if (!asset || !asset.url) return { ok: false, code: 'NO_TARGET', message: '缺少更新信息，请先检查更新' };
      if (!/^[0-9a-f]{64}$/.test(String(asset.digest || ''))) {
        return {
          ok: false,
          code: 'NO_DIGEST',
          message: '该发布资产缺少 SHA256 摘要，无法校验完整性，已拒绝自动升级。请稍后重试或改用手动导入 zip。'
        };
      }
    }
    busy = true;
    stage = 'upgrading';
    cancelRequested = false;
    lastPhaseLogged = '';
    lastResult = null;
    const t0 = Date.now();
    const stamp = Date.now();
    const stagingDir = path.join(cacheDir, `staging-${stamp}`);
    const ctx = { engineDir: local.dir, backup: null, wasRunning: false, swapped: false, stagingDir, finalZip: '', partPath: '' };
    let phasePercent = 0;
    const nextPercent = (p) => {
      phasePercent = Math.max(phasePercent, p);
      return phasePercent;
    };

    const failResult = (code, message) => {
      const result = { ok: false, code, message, fromTag: local.tag, rolledBack: false, elapsedMs: Date.now() - t0 };
      lastResult = result;
      emitProgress({ phase: 'failed', label: message, percent: 100, done: true, result });
      log(`[引擎更新] 失败：${message}`, 'warn');
      return result;
    };

    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      const expectedSize = manual ? (() => { try { return fs.statSync(opts.zipPath).size; } catch { return 0; } })() : Number(asset.size) || 40 * 1024 * 1024;
      const disk = checkDiskSpace(expectedSize);
      if (!disk.ok) return failResult('LOW_DISK', disk.message);

      let zipPath = '';
      if (manual) {
        zipPath = String(opts.zipPath || '');
        emitProgress({ phase: 'verifying', label: '正在检查本地升级包…', percent: nextPercent(10) });
        const digest = await sha256File(zipPath);
        ctx.zipSha256 = digest;
      } else {
        ctx.finalZip = path.join(cacheDir, asset.name || `llama-${asset.tag}-bin-win-vulkan-x64.zip`);
        ctx.partPath = `${ctx.finalZip}.part`;
        let cachedOk = false;
        if (fs.existsSync(ctx.finalZip)) {
          emitProgress({ phase: 'verifying', label: '正在校验已缓存的升级包…', percent: nextPercent(58) });
          cachedOk = (await sha256File(ctx.finalZip)) === asset.digest;
          if (!cachedOk) fs.rmSync(ctx.finalZip, { force: true });
        }
        if (!cachedOk) {
          emitProgress({ phase: 'downloading', label: `正在下载引擎包 ${asset.tag}…`, percent: nextPercent(2), received: 0, total: Number(asset.size) || 0 });
          const dl = await downloadAsset(asset, ctx.partPath, {
            proxyUrl: proxyUrl(),
            isCancelled: () => cancelRequested,
            onProgress: (p) => {
              const ratio = p.total ? Math.min(1, p.received / p.total) : 0;
              emitProgress({
                phase: 'downloading',
                label: `正在下载引擎包 ${asset.tag}…`,
                percent: nextPercent(Math.round(2 + ratio * 54)),
                received: p.received,
                total: p.total || Number(asset.size) || 0,
                detail: p.total ? `${fmtBytes(p.received)} / ${fmtBytes(p.total)}` : fmtBytes(p.received)
              });
            }
          });
          if (dl.cancelled) throw codedError('CANCELLED', '已取消下载');
          emitProgress({ phase: 'verifying', label: '正在校验 SHA256…', percent: nextPercent(58) });
          const digest = await sha256File(ctx.partPath);
          if (digest !== asset.digest) {
            fs.rmSync(ctx.partPath, { force: true });
            throw codedError(
              'DIGEST_MISMATCH',
              `SHA256 校验失败：下载文件（${digest.slice(0, 12)}…）与发布摘要（${asset.digest.slice(0, 12)}…）不一致，已丢弃损坏文件`
            );
          }
          try {
            fs.rmSync(ctx.finalZip, { force: true });
            fs.renameSync(ctx.partPath, ctx.finalZip);
          } catch {
            ctx.finalZip = ctx.partPath;
            ctx.partPath = '';
          }
          zipPath = ctx.finalZip;
        } else {
          zipPath = ctx.finalZip;
          log(`[引擎更新] 复用已校验的缓存升级包：${path.basename(zipPath)}`, 'sys');
        }
      }

      // 解压
      fs.mkdirSync(stagingDir, { recursive: true });
      emitProgress({ phase: 'extracting', label: '正在解压升级包…', percent: nextPercent(manual ? 35 : 64) });
      const entries = listZipEntries(zipPath);
      validateZipEntries(entries);
      extractZip(zipPath, stagingDir);
      const engineRoot = findEngineRoot(stagingDir);
      if (!engineRoot) throw codedError('BAD_PACKAGE', '升级包内未找到 llama.exe / llama-server.exe，可能不是 llama.cpp Windows Vulkan x64 引擎包');

      emitProgress({ phase: 'validating', label: '正在验证新引擎版本…', percent: nextPercent(manual ? 48 : 70) });
      const probe = await probeEngineDir(engineRoot);
      if (!probe.ok) throw codedError('BAD_PACKAGE', `升级包内的引擎无法运行：${probe.message}`);
      log(`[引擎更新] 升级包校验通过：${probe.tag || '未知构建'} · ${probe.version}`, 'sys');
      if (!manual && asset.tag && probe.tag && probe.tag !== asset.tag) {
        log(`[引擎更新] 提示：升级包实际版本 ${probe.tag} 与发布标签 ${asset.tag} 不一致（以实际探测为准）`, 'warn');
      }

      // 下载 / 解压期间服务状态可能变化，停服前再次预检
      const pre2 = preflight();
      if (!pre2.ok) throw codedError('PRECONDITION', pre2.message);
      ctx.engineDir = pre2.local.dir;
      const st = deps.getServerState ? deps.getServerState() || {} : {};
      ctx.wasRunning = st.status === 'running';

      if (ctx.wasRunning) {
        emitProgress({ phase: 'stopping', label: '正在停止模型服务…', percent: nextPercent(manual ? 55 : 74) });
        let stopped = false;
        try {
          stopped = !!(await deps.stopServerForUpdate());
        } catch {
          stopped = false;
        }
        if (!stopped) throw codedError('STOP_FAILED', '模型服务未能停止，升级已中止（未改动任何引擎文件）');
        await new Promise((r) => setTimeout(r, 250));
      }

      emitProgress({ phase: 'backing-up', label: `正在备份当前引擎 ${local.tag || ''}…`, percent: nextPercent(manual ? 62 : 78) });
      try {
        ctx.backup = createBackup(ctx.engineDir, local, manual ? 'import' : 'upgrade');
      } catch (e) {
        throw codedError('BACKUP_FAILED', `备份当前引擎失败：${e.message}（未改动引擎文件）`);
      }
      log(`[引擎更新] 已备份旧引擎 → ${ctx.backup.id}`, 'sys');

      emitProgress({ phase: 'replacing', label: `正在安装新引擎 ${manual ? '' : asset.tag}…`.trim(), percent: nextPercent(manual ? 70 : 84) });
      try {
        installEngineDir(engineRoot, ctx.engineDir);
        ctx.swapped = true;
      } catch (e) {
        throw codedError('SWAP_FAILED', `安装新引擎失败：${e.message}`);
      }

      emitProgress({ phase: 'smoke', label: '正在验证新引擎与模型服务…', percent: nextPercent(manual ? 82 : 90) });
      try {
        const installed = await probeEngineDir(ctx.engineDir);
        if (!installed.ok) throw codedError('SMOKE_FAILED', `新引擎替换后无法运行：${installed.message}`);
        ctx.newVersion = installed.version;
        ctx.newTag = installed.tag || (manual ? '' : asset.tag) || '';
        if (ctx.wasRunning) {
          await deps.startServerForUpdate();
          const health = await deps.waitForHealthy(30000);
          if (!health || !health.ok) throw codedError('SMOKE_FAILED', `新引擎服务健康检查失败：${(health && health.message) || '服务未就绪'}`);
        }
      } catch (e) {
        // 自动回滚
        const rb = await autoRollback(ctx, local);
        const result = {
          ok: false,
          code: e.code || 'SMOKE_FAILED',
          message: `${e.message || e}${rb.restored ? `，已自动回滚到 ${local.tag || '更新前版本'}` : '，自动回滚失败，请到备份列表手动恢复'}`,
          rolledBack: !!rb.restored,
          rollback: rb,
          backupId: ctx.backup ? ctx.backup.id : '',
          fromTag: local.tag,
          elapsedMs: Date.now() - t0
        };
        lastResult = result;
        emitProgress({ phase: 'rolled-back', label: result.message, percent: 100, done: true, result });
        log(`[引擎更新] ${result.message}`, 'warn');
        return result;
      }

      const targetTag = (asset && asset.tag) || ctx.newTag || '';
      const result = {
        ok: true,
        code: 'UPGRADED',
        message: `引擎已更新到 ${ctx.newTag || targetTag || '新版本'}${ctx.wasRunning ? '，模型服务已重启并通过健康检查' : ''}`,
        fromTag: local.tag,
        fromVersion: local.version,
        tag: ctx.newTag,
        version: ctx.newVersion,
        targetTag,
        backupId: ctx.backup ? ctx.backup.id : '',
        restarted: ctx.wasRunning,
        source: manual ? 'manual' : 'online',
        sourceSha256: ctx.zipSha256 || (asset && asset.digest) || '',
        elapsedMs: Date.now() - t0
      };
      lastResult = result;
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        /* 忽略 */
      }
      if (!manual) {
        try {
          if (ctx.finalZip && fs.existsSync(ctx.finalZip)) fs.rmSync(ctx.finalZip, { force: true });
        } catch {
          /* 忽略 */
        }
      }
      pruneBackups();
      try {
        if (deps.onEngineChanged) deps.onEngineChanged({ version: ctx.newVersion, tag: ctx.newTag, exe: path.join(ctx.engineDir, 'llama.exe') });
      } catch {
        /* 忽略 */
      }
      emitProgress({ phase: 'done', label: result.message, percent: 100, done: true, result });
      log(`[引擎更新] ${result.message}（耗时 ${(result.elapsedMs / 1000).toFixed(1)}s）`, 'sys');
      return result;
    } catch (e) {
      // 下载 / 校验 / 解压 / 预检 / 停服 / 备份失败：引擎目录未被改动（或备份失败时未移动），直接收尾
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        /* 忽略 */
      }
      if (e && e.code === 'BACKUP_FAILED') {
        // 备份失败可能已部分移动？createBackup 只在 moveDir 抛出时失败；若已移动到一半由 moveDir 内部处理
      }
      return failResult(e.code || 'UPGRADE_FAILED', e && e.message ? e.message : String(e));
    } finally {
      busy = false;
      stage = 'idle';
    }
  }

  async function autoRollback(ctx, local) {
    const out = { restored: false, probeVersion: '', restartOk: false };
    try {
      if (ctx.wasRunning && deps.stopServerForUpdate) {
        try {
          await deps.stopServerForUpdate();
        } catch {
          /* 忽略 */
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      if (ctx.backup && ctx.backup.dir && fs.existsSync(ctx.backup.dir)) {
        restoreDirFromBackup(ctx.backup.dir, ctx.engineDir);
        out.restored = true;
        const p = await probeEngineDir(ctx.engineDir);
        out.probeVersion = p.version || '';
        out.probeTag = p.tag || local.tag || '';
        if (deps.onEngineChanged && out.probeVersion) {
          try {
            deps.onEngineChanged({ version: out.probeVersion, tag: out.probeTag, exe: path.join(ctx.engineDir, 'llama.exe') });
          } catch {
            /* 忽略 */
          }
        }
        if (ctx.wasRunning && deps.startServerForUpdate) {
          try {
            await deps.startServerForUpdate();
            const h = await deps.waitForHealthy(30000);
            out.restartOk = !!(h && h.ok);
            if (!out.restartOk) out.restartError = (h && h.message) || '服务未就绪';
          } catch (e) {
            out.restartOk = false;
            out.restartError = e.message;
          }
        }
        // 自动回滚成功后，备份内容已回到引擎目录，移除该备份避免重复
        try {
          fs.rmSync(ctx.backup.dir, { recursive: true, force: true });
        } catch {
          /* 忽略 */
        }
      } else {
        out.error = '未找到备份目录';
      }
    } catch (e) {
      out.error = e.message || String(e);
    }
    return out;
  }

  async function upgrade(payload = {}) {
    loadPersisted();
    if (busy) return { ok: false, code: 'BUSY', message: '已有引擎更新任务正在进行，请稍候' };
    const target = lastCheck && lastCheck.latest ? lastCheck.latest : null;
    if (!target || !target.tag) return { ok: false, code: 'NO_TARGET', message: '请先检查更新，获取最新引擎版本信息' };
    if (payload && payload.tag && payload.tag !== target.tag) {
      return { ok: false, code: 'STALE_TARGET', message: '更新信息已过期，请重新检查更新' };
    }
    const asset = {
      tag: target.tag,
      name: target.name || `llama-${target.tag}-bin-win-vulkan-x64.zip`,
      size: Number(target.size) || 0,
      digest: String(target.digest || '').toLowerCase(),
      url: target.url || ''
    };
    return runUpgrade({ manual: false, asset });
  }

  async function importZip(payload = {}) {
    if (busy) return { ok: false, code: 'BUSY', message: '已有引擎更新任务正在进行，请稍候' };
    const raw = payload && payload.path ? String(payload.path) : '';
    if (!raw) return { ok: false, code: 'NO_PATH', message: '未选择升级包' };
    if (!/\.zip$/i.test(raw)) return { ok: false, code: 'BAD_ZIP', message: '只支持导入 .zip 格式的 llama.cpp 引擎压缩包' };
    let st = null;
    try {
      st = fs.statSync(raw);
    } catch {
      return { ok: false, code: 'NOT_FOUND', message: '无法读取所选文件（文件不存在或没有权限）' };
    }
    if (!st.isFile()) return { ok: false, code: 'BAD_ZIP', message: '所选路径不是文件' };
    if (!st.size) return { ok: false, code: 'BAD_ZIP', message: '所选升级包为空文件' };
    if (st.size > MAX_ZIP_BYTES) return { ok: false, code: 'TOO_LARGE', message: `升级包过大（${fmtBytes(st.size)}），超过 ${fmtBytes(MAX_ZIP_BYTES)} 上限` };
    return runUpgrade({ manual: true, zipPath: raw });
  }

  // ------------------------------------------------------------------
  // 回滚
  // ------------------------------------------------------------------

  async function rollback(backupId) {
    if (busy) return { ok: false, code: 'BUSY', message: '已有引擎更新任务正在进行，请稍候' };
    const backups = getBackups();
    const backup = backups.find((b) => b.id === backupId);
    if (!backup) return { ok: false, code: 'NO_BACKUP', message: '所选备份不存在或已被清理' };
    // 回滚允许在当前引擎缺失 / 损坏时进行（这正是回滚的兜底场景），因此不复用要求 llama.exe 存在的 preflight
    const local = collectLocal();
    if (local && local.source !== 'bundled') {
      return { ok: false, code: 'PRECONDITION', message: '当前使用的是自定义 llama.exe，回滚只管理内置引擎。' };
    }
    const st = deps.getServerState ? deps.getServerState() || {} : {};
    if (st.external) return { ok: false, code: 'PRECONDITION', message: '当前接管的是外部 llama 服务，无法自动回滚。请先停止外部服务。' };
    if (st.status === 'starting' || st.status === 'stopping') return { ok: false, code: 'PRECONDITION', message: '模型服务正在启动或停止中，请稍候再试。' };
    let engineDir = local ? local.dir : '';
    if (!engineDir && deps.getBundledDir) {
      try {
        engineDir = String(deps.getBundledDir() || '');
      } catch {
        engineDir = '';
      }
    }
    if (!engineDir) return { ok: false, code: 'PRECONDITION', message: '无法确定内置引擎目录，回滚已中止。' };
    busy = true;
    stage = 'rolling-back';
    lastPhaseLogged = '';
    lastResult = null;
    const t0 = Date.now();
    const backupDir = path.join(backupsDir, backup.id);
    const wasRunning = st.status === 'running';
    try {
      if (wasRunning) {
        emitProgress({ phase: 'rollback-stopping', label: '正在停止模型服务…', percent: 15 });
        let stopped = false;
        try {
          stopped = !!(await deps.stopServerForUpdate());
        } catch {
          stopped = false;
        }
        if (!stopped) {
          const result = { ok: false, code: 'STOP_FAILED', message: '模型服务未能停止，回滚已中止（未改动任何引擎文件）' };
          lastResult = result;
          emitProgress({ phase: 'rollback-failed', label: result.message, percent: 100, done: true, result });
          return result;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      emitProgress({ phase: 'rollback-replacing', label: `正在回滚到 ${backup.tag || backup.id}…`, percent: 45 });
      restoreDirFromBackup(backupDir, engineDir);
      const probe = await probeEngineDir(engineDir);
      if (!probe.ok) {
        const result = { ok: false, code: 'ROLLBACK_SMOKE_FAILED', message: `已恢复备份文件，但引擎无法运行：${probe.message}` };
        lastResult = result;
        emitProgress({ phase: 'rollback-failed', label: result.message, percent: 100, done: true, result });
        return result;
      }
      let restartOk = false;
      let restartMsg = '';
      if (wasRunning) {
        emitProgress({ phase: 'rollback-restarting', label: '正在重启模型服务…', percent: 75 });
        try {
          await deps.startServerForUpdate();
          const h = await deps.waitForHealthy(30000);
          restartOk = !!(h && h.ok);
          if (!restartOk) restartMsg = (h && h.message) || '服务未就绪';
        } catch (e) {
          restartMsg = e.message || '服务启动失败';
        }
      }
      const tag = probe.tag || backup.tag || '';
      if (deps.onEngineChanged) {
        try {
          deps.onEngineChanged({ version: probe.version, tag, exe: path.join(engineDir, 'llama.exe') });
        } catch {
          /* 忽略 */
        }
      }
      try {
        fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {
        /* 忽略 */
      }
      const result = {
        ok: true,
        code: 'ROLLED_BACK',
        tag,
        version: probe.version,
        restarted: wasRunning && restartOk,
        restartFailed: wasRunning && !restartOk,
        message: `已回滚到 ${tag || backup.id}${wasRunning ? (restartOk ? '，模型服务已重启并通过健康检查' : `，但模型服务重启失败：${restartMsg}`) : ''}`,
        elapsedMs: Date.now() - t0
      };
      lastResult = result;
      emitProgress({ phase: 'rollback-done', label: result.message, percent: 100, done: true, result });
      log(`[引擎更新] ${result.message}`, 'sys');
      return result;
    } catch (e) {
      const result = { ok: false, code: e.code || 'ROLLBACK_FAILED', message: `回滚失败：${e && e.message ? e.message : e}` };
      lastResult = result;
      emitProgress({ phase: 'rollback-failed', label: result.message, percent: 100, done: true, result });
      log(`[引擎更新] ${result.message}`, 'warn');
      return result;
    } finally {
      busy = false;
      stage = 'idle';
    }
  }

  function cancel() {
    if (!busy || stage !== 'upgrading') return { ok: false, message: '当前没有可取消的引擎更新任务' };
    const ph = progress && progress.phase;
    if (ph === 'downloading') {
      cancelRequested = true;
      return { ok: true, message: '正在取消下载…' };
    }
    return { ok: false, message: '正在处理升级包或替换引擎，当前阶段无法取消' };
  }

  return {
    getStatus,
    check,
    upgrade,
    cancel,
    importZip,
    rollback,
    checkAppUpdate,
    isBusy: () => busy,
    isMutating: () => busy && stage === 'upgrading' && ['stopping', 'backing-up', 'replacing', 'smoke'].includes(progress && progress.phase)
  };
}

module.exports = {
  createEngineUpdater,
  // 以下导出供单元测试使用
  parseLlamaReleases,
  cmpSemver,
  parseBuild,
  cleanReleaseNotes,
  isEngineFile,
  MAX_BACKUPS
};