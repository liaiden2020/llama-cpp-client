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
const MAX_CUSTOM_SOURCES = 3;
// v3.8 下载器默认阈值（可被 deps.downloadTuning 覆盖，用于隔离测试）
const DEFAULT_DOWNLOAD_TUNING = {
  connectTimeoutMs: 30000,
  stallTimeoutMs: 20000,
  lowSpeedWindowMs: 12000,
  // 官方直连基线 13–19 KB/s：20 KB/s 可在 12 秒窗口识别慢线并触发回退/提示；
  // 自定义加速源实测会波动到 20–60 KB/s，单独放宽到 8 KB/s，避免接近完成时被误判低速而丢弃进度
  lowSpeedMinBps: 20 * 1024,
  customLowSpeedMinBps: 8 * 1024,
  connectTimeoutMs: 30000,
  maxAttempts: 3,
  retryBackoffMs: [1000, 2500]
};
// v3.9 下载源测速默认参数（每项最多读取 512 KB 或 2 秒即停止）
const DEFAULT_SPEED_TEST_TUNING = {
  connectTimeoutMs: 4000,
  readWindowMs: 2000,
  maxBytes: 512 * 1024
};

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

function fmtSpeed(bps) {
  const v = Number(bps) || 0;
  if (v >= 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB/s`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB/s`;
  return `${Math.round(v)} B/s`;
}

/** 下载重试分类：只有网络类/临时服务端错误才自动重试，摘要不符与 4xx 明确拒绝不重试 */
function isRetryableDownloadError(e) {
  const code = String((e && e.code) || '');
  if (['LOW_SPEED', 'DOWNLOAD_STALLED', 'DOWNLOAD_ABORTED', 'DOWNLOAD_INCOMPLETE', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'EPIPE', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ERR_STREAM_PREMATURE_CLOSE', 'RATE_LIMITED'].includes(code)) return true;
  const status = Number(e && e.status) || 0;
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function isLocalHostname(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '0.0.0.0' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/** 校验并规范化自定义加速源前缀：仅允许 https（本机调试允许 http://localhost / 127.x） */
function normalizeCustomSource(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!/^https?:\/\/[^\s]+$/i.test(s)) return '';
  let u;
  try {
    u = new URL(s.includes('{url}') ? s.replace('{url}', 'placeholder') : s);
  } catch {
    return '';
  }
  if (u.password) return '';
  if (u.protocol === 'http:' && !isLocalHostname(u.hostname)) return '';
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
  return s.replace(/\/+$/, '');
}

/** v3.9：规范化自定义加速源列表（最多 3 个，去重保序，非法项忽略） */
function normalizeCustomSources(rawList) {
  const arr = Array.isArray(rawList) ? rawList : typeof rawList === 'string' ? rawList.split(/\r?\n/) : [];
  const out = [];
  for (const raw of arr) {
    const one = normalizeCustomSource(raw);
    if (!one || out.includes(one)) continue;
    out.push(one);
    if (out.length >= MAX_CUSTOM_SOURCES) break;
  }
  return out;
}

/** v3.9：读取设置中的自定义加速源列表，兼容 v3.8 单源字段 engineCustomSource */
function customSourcesFromSettings(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const list = normalizeCustomSources(s.engineCustomSources);
  if (list.length) return list;
  const legacy = normalizeCustomSource(s.engineCustomSource);
  return legacy ? [legacy] : [];
}

function buildMirrorUrl(prefix, officialUrl) {
  const p = normalizeCustomSource(prefix);
  const official = String(officialUrl || '');
  const officialOk = /^https:\/\//i.test(official) || (() => {
    // 仅测试/本机调试：允许 http://127.x / localhost 的“官方地址”以便隔离 Mock 验证加速源逻辑
    try {
      const u = new URL(official);
      return u.protocol === 'http:' && isLocalHostname(u.hostname);
    } catch {
      return false;
    }
  })();
  if (!p || !officialOk) return '';
  if (p.includes('{url}')) return p.replace('{url}', officialUrl);
  return `${p}/${officialUrl}`;
}

function maskProxyUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`);
    const auth = u.username ? `${u.username}${u.password ? ':•••' : ''}@` : '';
    return `${u.protocol}//${auth}${u.hostname}${u.port ? ':' + u.port : ''}`;
  } catch {
    return '(无效代理地址)';
  }
}

function formatProxyNetError(err, proxyRaw, action, proxySource) {
  const base = (err && err.message) || String(err || '网络请求失败');
  if (!proxyRaw) return base;
  const code = String((err && err.code) || '');
  if (/ECONNREFUSED|ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH|代理连接失败|连接代理超时/.test(`${code} ${base}`)) {
    const tip = proxySource === 'system'
      ? '（当前为自动检测到的系统代理）。请确认代理软件正在运行且端口正确，或在「网络与下载」手动填写可用代理'
      : '（当前为手动填写的代理）。请确认代理软件正在运行且端口正确，或在「网络与下载」清空代理后重试';
    return `${action || '网络请求'}失败：无法通过代理 ${maskProxyUrl(proxyRaw)} 连接目标（${base}）${tip}`;
  }
  return base;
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
  let err;
  if (status === 403 && /rate limit/i.test(body)) err = codedError('RATE_LIMITED', `${what}失败：GitHub 接口触发限流（HTTP 403），请稍后再试`);
  else if (status === 429) err = codedError('RATE_LIMITED', `${what}失败：请求过于频繁（HTTP 429），请稍后再试`);
  else if (status === 404) err = codedError('NOT_FOUND', `${what}失败：资源不存在（HTTP 404）`);
  else if (status === 403) err = codedError('FORBIDDEN', `${what}失败：GitHub 拒绝访问（HTTP 403）`);
  else if (status >= 500) err = codedError('UPSTREAM', `${what}失败：服务端异常（HTTP ${status}）`);
  else err = codedError('HTTP_ERROR', `${what}失败（HTTP ${status}）`);
  err.status = status;
  return err;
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
  const tuning = Object.assign({}, DEFAULT_DOWNLOAD_TUNING, deps.downloadTuning || {});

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
  let speedTesting = false;
  const speedTuning = Object.assign({}, DEFAULT_SPEED_TEST_TUNING, deps.speedTestTuning || {});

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

  function getSettingsSafe() {
    try {
      return (deps.getSettings && deps.getSettings()) || {};
    } catch {
      return {};
    }
  }

  /**
   * v4.6.1：代理选择。优先级：设置里手动填写的代理 > 系统代理自动探测 > 直连。
   * 手动留空不再等于死直连——Windows 上开着 Clash/v2ray 等系统代理时会自动跟随。
   */
  function proxySelection() {
    const s = getSettingsSafe();
    // v3.8：统一使用 netProxy；旧配置只有 hfProxy 时自动兼容
    const explicit = s.netProxy !== undefined && s.netProxy !== null
      ? String(s.netProxy || '').trim()
      : String(s.hfProxy || '').trim();
    if (explicit) return { url: explicit, source: 'manual' };
    let auto = '';
    try {
      auto = deps.detectSystemProxy ? String(deps.detectSystemProxy() || '').trim() : '';
    } catch {
      auto = '';
    }
    return auto ? { url: auto, source: 'system' } : { url: '', source: 'none' };
  }

  function proxyUrl() {
    return proxySelection().url;
  }

  function getProxyInfo() {
    const sel = proxySelection();
    return {
      configured: !!sel.url,
      source: sel.source,
      url: sel.url,
      masked: sel.url ? maskProxyUrl(sel.url) : ''
    };
  }

  function isProxyNetFailure(e) {
    const code = String((e && e.code) || '');
    const msg = String((e && e.message) || e || '');
    return /ECONNREFUSED|ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH|代理连接失败|连接代理超时|socket hang up/i.test(`${code} ${msg}`);
  }

  /**
   * 拉取 JSON：自动系统代理失败时回退直连重试一次（手动代理不回退，尊重用户配置）。
   * 场景：代理软件关闭后注册表残留代理，或系统代理端口已变。
   */
  async function fetchJsonSmart(url, opts = {}) {
    const sel = proxySelection();
    try {
      return await fetchJson(url, Object.assign({}, opts, { proxyUrl: sel.url }));
    } catch (e) {
      if (sel.source !== 'system' || !isProxyNetFailure(e)) throw e;
      log(`[引擎更新] 自动检测到的系统代理 ${maskProxyUrl(sel.url)} 不可用（${(e && e.code) || (e && e.message) || e}），已回退直连重试`, 'warn');
      return fetchJson(url, Object.assign({}, opts, { proxyUrl: '' }));
    }
  }

  function downloadSources(asset) {
    const s = getSettingsSafe();
    const mode = s.engineDownloadSource === 'custom' ? 'custom' : 'official';
    const out = [];
    if (mode === 'custom') {
      const prefixes = customSourcesFromSettings(s);
      const labelBase = prefixes.length > 1 ? '自定义加速源 ' : '自定义加速源';
      for (let i = 0; i < prefixes.length; i++) {
        const u = buildMirrorUrl(prefixes[i], asset.url);
        if (!u || u === asset.url) continue;
        out.push({
          id: i === 0 ? 'custom' : `custom${i + 1}`,
          label: prefixes.length > 1 ? `${labelBase}${i + 1}` : labelBase,
          kind: 'custom',
          url: u
        });
      }
    }
    out.push({ id: 'official', label: 'GitHub 官方', kind: 'official', url: asset.url });
    return out;
  }

  /** v3.9：测速使用的官方探测地址（优先环境变量/注入，其次上次检查到的最新资产，最后用内置版本对应资产） */
  function speedProbeUrl() {
    const injected = process.env.LLAMA_LAUNCHER_SPEED_TEST_URL || deps.probeAssetUrl;
    if (injected) return String(injected);
    loadPersisted();
    if (lastCheck && lastCheck.latest && lastCheck.latest.url) return lastCheck.latest.url;
    let local = null;
    try {
      local = deps.getEngine ? deps.getEngine() : null;
    } catch {
      local = null;
    }
    const tag = local && /^b\d+$/i.test(String(local.tag || '')) ? String(local.tag) : 'b13605';
    return `https://github.com/${LLAMA_REPO}/releases/download/${tag}/llama-${tag}-bin-win-vulkan-x64.zip`;
  }

  /** v3.9：单源测速（延迟 + 512KB/2s 窗口内平均速度），不读取超过 maxBytes */
  function probeOneSource(seed, proxyRaw, proxySource) {
    const maxBytes = Math.max(16 * 1024, Number(speedTuning.maxBytes) || 512 * 1024);
    const readWindowMs = Math.max(300, Number(speedTuning.readWindowMs) || 2000);
    const connectTimeoutMs = Math.max(500, Number(speedTuning.connectTimeoutMs) || 4000);
    const start = Date.now();
    return new Promise((resolve) => {
      let settled = false;
      let latencyMs = 0;
      let bytes = 0;
      let resRef = null;
      let readTimer = null;
      let hardTimer = null;
      const finish = (ok, extra = {}) => {
        if (settled) return;
        settled = true;
        if (readTimer) clearTimeout(readTimer);
        if (hardTimer) clearTimeout(hardTimer);
        const elapsedMs = Math.max(1, Date.now() - start);
        const speedBps = ok && bytes > 0 ? Math.round(bytes / (Math.max(50, elapsedMs) / 1000)) : 0;
        const out = {
          id: seed.id,
          label: seed.label,
          kind: seed.kind,
          url: seed.url,
          ok: !!ok,
          latencyMs: latencyMs || (ok || extra.latencyMs === undefined ? elapsedMs : extra.latencyMs),
          speedBps,
          bytes,
          error: ok ? '' : extra.error || '测速失败'
        };
        if (seed.prefix) out._prefix = seed.prefix;
        try {
          if (resRef && !resRef.destroyed) resRef.destroy();
        } catch {
          /* 忽略 */
        }
        resolve(out);
      };
      hardTimer = setTimeout(() => finish(false, { error: `连接超时（${Math.round(connectTimeoutMs / 1000)} 秒无响应）` }), connectTimeoutMs + readWindowMs + 1500);
      openResponse(seed.url, {
        headers: { Range: `bytes=0-${maxBytes - 1}`, Accept: 'application/octet-stream', 'Accept-Encoding': 'identity' },
        timeoutMs: connectTimeoutMs,
        proxyUrl: proxyRaw
      })
        .then(({ res }) => {
          if (settled) {
            try {
              res.destroy();
            } catch {
              /* 忽略 */
            }
            return;
          }
          resRef = res;
          latencyMs = Date.now() - start;
          const status = Number(res.statusCode) || 0;
          if (status !== 200 && status !== 206) {
            try {
              res.resume();
            } catch {
              /* 忽略 */
            }
            finish(false, { error: `HTTP ${status || '无响应'}` });
            return;
          }
          const stopRead = () => {
            if (settled) return;
            if (bytes > 0) finish(true);
            else finish(false, { error: '测速窗口内未收到数据' });
          };
          readTimer = setTimeout(stopRead, readWindowMs);
          res.on('data', (chunk) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytes += buf.length;
            if (bytes >= maxBytes) finish(true);
          });
          res.on('end', () => {
            if (!settled) finish(bytes > 0, { error: '响应提前结束，未收到有效数据' });
          });
          res.on('error', (e) => {
            if (!settled) finish(false, { error: formatProxyNetError(e, proxyRaw, '测速', proxySource) });
          });
          res.on('close', () => {
            if (!settled) finish(bytes > 0, { error: '连接关闭，未收到有效数据' });
          });
        })
        .catch((err) => {
          finish(false, { error: formatProxyNetError(err, proxyRaw, '测速', proxySource), latencyMs: Date.now() - start });
        });
    });
  }

  /**
   * v3.9：测速官方直连 + 自定义加速源（最多 3 个），返回延迟/速度与自定义源优选顺序。
   * 任何单项失败都不会抛错阻塞设置保存；全部失败时 order 保持原顺序，官方直连兜底不受影响。
   */
  async function testSources(payload = {}) {
    if (busy) return { ok: false, code: 'BUSY', message: '已有引擎更新任务正在进行，请稍候再测速' };
    if (speedTesting) return { ok: false, code: 'BUSY', message: '正在测速中，请稍候' };
    speedTesting = true;
    try {
      const s = getSettingsSafe();
      let rawList;
      if (payload && payload.customSources !== undefined) {
        rawList = Array.isArray(payload.customSources) ? payload.customSources : [payload.customSources];
      } else {
        rawList = customSourcesFromSettings(s);
      }
      const nonEmpty = rawList.map((x) => String(x == null ? '' : x).trim()).filter(Boolean);
      const prefixes = normalizeCustomSources(nonEmpty);
      const invalidCount = Math.max(0, nonEmpty.length - prefixes.length);
      const probeUrl = speedProbeUrl();
      const sel = proxySelection();
      const proxyRaw = sel.url;
      const proxySource = sel.source;
      const seeds = prefixes.map((prefix, i) => {
        const u = buildMirrorUrl(prefix, probeUrl);
        const label = prefixes.length > 1 ? `自定义加速源 ${i + 1}` : '自定义加速源';
        return u ? { id: i === 0 ? 'custom' : `custom${i + 1}`, label, kind: 'custom', prefix, url: u } : null;
      }).filter(Boolean);
      const officialSeed = { id: 'official', label: 'GitHub 官方直连', kind: 'official', url: probeUrl };
      log(`[引擎更新] 开始下载源测速：${[officialSeed, ...seeds].map((x) => x.label).join('、')}${proxyRaw ? '（经代理）' : ''}`, 'sys');
      const results = [];
      // 顺序测速，避免多个源并发抢占带宽导致速度排名失真
      for (const seed of [officialSeed, ...seeds]) {
        const r = await probeOneSource(seed, proxyRaw, proxySource);
        results.push(r);
      }
      const customResults = results.filter((r) => r.kind === 'custom');
      const okCustom = customResults.filter((r) => r.ok && r.bytes > 0).sort((a, b) => b.speedBps - a.speedBps || a.latencyMs - b.latencyMs);
      const failCustom = customResults.filter((r) => !(r.ok && r.bytes > 0));
      const sortedCustom = [...okCustom, ...failCustom];
      const order = sortedCustom.map((r) => r._prefix).filter(Boolean);
      const orderChanged = order.join('|') !== prefixes.join('|');
      const allOk = results.filter((r) => r.ok && r.bytes > 0).sort((a, b) => b.speedBps - a.speedBps || a.latencyMs - b.latencyMs);
      const best = allOk[0] || null;
      const recommended = best ? { id: best.id, label: best.label, kind: best.kind, speedBps: best.speedBps, latencyMs: best.latencyMs } : null;
      const cleanResults = results.map((r) => {
        const { _prefix, ...pub } = r;
        return pub;
      });
      log(
        `[引擎更新] 下载源测速完成：${cleanResults.map((r) => (r.ok ? `${r.label} ${fmtSpeed(r.speedBps)}/${r.latencyMs}ms` : `${r.label} 失败(${r.error})`)).join('；')}`,
        'sys'
      );
      return {
        ok: true,
        probeUrl,
        testedAt: Date.now(),
        proxy: proxyRaw ? maskProxyUrl(proxyRaw) : '',
        invalidCount,
        results: cleanResults,
        recommended,
        order,
        orderChanged
      };
    } catch (err) {
      return { ok: false, code: (err && err.code) || 'SPEED_TEST_FAILED', message: (err && err.message) || String(err) };
    } finally {
      speedTesting = false;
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
    const tune = Object.assign({}, tuning, opts.tuning || {});
    const connectTimeoutMs = Number(tune.connectTimeoutMs) || 30000;
    const stallTimeoutMs = Math.max(100, Number(tune.stallTimeoutMs) || 20000);
    const lowSpeedWindowMs = Math.max(100, Number(tune.lowSpeedWindowMs) || 12000);
    const lowSpeedMinBps = opts.sourceKind === 'custom'
      ? Math.max(1, Number(tune.customLowSpeedMinBps) || 8 * 1024)
      : Math.max(1, Number(tune.lowSpeedMinBps) || 20 * 1024);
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
      if (opts.onProgress) opts.onProgress({ received: offset, total: asset.size, percent: 100, speedBps: 0 });
      return { bytes: offset, resumed: true };
    }
    const headers = { Accept: 'application/octet-stream' };
    if (offset > 0) headers.Range = `bytes=${offset}-`;
    const { res } = await openResponse(asset.url, { headers, proxyUrl: opts.proxyUrl, timeoutMs: connectTimeoutMs });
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
      const dlStart = Date.now();
      let lastDataAt = dlStart;
      let winStartAt = dlStart;
      let winStartBytes = received;
      const emitDl = (force) => {
        const now = Date.now();
        if (!force && now - lastEmit < 180) return;
        lastEmit = now;
        const sec = Math.max(0.2, (now - dlStart) / 1000);
        const speedBps = Math.max(0, Math.round((received - startOffset) / sec));
        if (opts.onProgress) opts.onProgress({ received, total, percent: total ? Math.min(100, Math.round((received / total) * 100)) : 0, speedBps });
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
          // 等写流关闭后再 reject：Windows 上避免下一次续传立即打开同一 .part 文件发生冲突
          let rejected = false;
          const rejectNow = () => {
            if (rejected) return;
            rejected = true;
            reject(err);
          };
          try {
            stream.once('close', rejectNow);
          } catch {
            rejectNow();
          }
          const fallback = setTimeout(rejectNow, 200);
          if (fallback.unref) fallback.unref();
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
        lastDataAt = Date.now();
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
        if (settled) return;
        if (opts.isCancelled && opts.isCancelled()) {
          cancelNow();
          return;
        }
        if (cancelling) return;
        const now = Date.now();
        // 停滞检测：无论连接保持多久，只要长时间没有新数据就释放 UI 并保留进度
        if (now - lastDataAt >= stallTimeoutMs) {
          done(codedError('DOWNLOAD_STALLED', `下载停滞：${Math.round(stallTimeoutMs / 1000)} 秒没有收到新数据（已保留 ${fmtBytes(received)}，可重试续传）`));
          return;
        }
        // 持续低速检测：滑动窗口内平均速度低于阈值即中止，避免慢速连接无限挂起
        const winElapsed = now - winStartAt;
        if (winElapsed >= lowSpeedWindowMs) {
          const delta = received - winStartBytes;
          const bps = delta / (winElapsed / 1000);
          if (bps < lowSpeedMinBps) {
            const shownKbps = (Math.floor((bps / 1024) * 10) / 10).toFixed(1);
            done(codedError('LOW_SPEED', `下载速度过低：最近 ${(lowSpeedWindowMs / 1000).toFixed(1)} 秒平均 ${shownKbps} KB/s，低于 ${fmtSpeed(lowSpeedMinBps)} 最低要求（已保留 ${fmtBytes(received)}，可重试续传）`));
            return;
          }
          winStartAt = now;
          winStartBytes = received;
        }
      }, 250);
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
    // v3.9：拒绝明显异常的版本输出（正常版本形如 1.2.0-dev (build 13605, commit …) 或含 build 号）
    if (!/^(?:\d|b\d)/i.test(version) && !/build\s*\d+/i.test(version)) {
      return { ok: false, message: `llama.exe --version 输出异常（无法识别版本：${version.slice(0, 60)}）` };
    }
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
      proxy: getProxyInfo(),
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
      const data = await fetchJsonSmart(url, {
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
      const sel = proxySelection();
      log(`[引擎更新] 检查更新网络路径：${sel.url ? `经${sel.source === 'system' ? '系统代理' : '手动代理'} ${maskProxyUrl(sel.url)}` : '直连'}`, 'sys');
      lastCheckError = '';
      persistState();
      emitProgress({ phase: 'checked', label: hasUpdate ? `发现新版本 ${latest.tag}` : '引擎已是最新版本', percent: 100, done: true });
      log(`[引擎更新] 检查完成：当前 ${local.tag || '未知'}，最新 ${latest.tag}${hasUpdate ? `（落后 ${lastCheck.behind} 个构建）` : '（已是最新）'}`, 'sys');
      return Object.assign({ ok: true }, lastCheck);
    } catch (e) {
      const rawMsg = e && e.message ? e.message : '检查更新失败';
      const sel = proxySelection();
      const message = formatProxyNetError(e, sel.url, '检查更新', sel.source);
      lastCheckError = message;
      log(`[引擎更新] 检查失败：${message}${rawMsg && rawMsg !== message ? `（原始错误：${rawMsg}）` : ''}`, 'warn');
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
      const data = await fetchJsonSmart(url, {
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

  function sleepCancelable(ms, isCancelled) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      const timer = setInterval(() => {
        if ((isCancelled && isCancelled()) || Date.now() - t0 >= ms) {
          clearInterval(timer);
          resolve();
        }
      }, 80);
    });
  }

  /**
   * v3.8 在线下载：按设置生成下载源顺序（自定义加速源优先 → 官方兜底），
   * 每个来源内对可重试错误自动退避重试并续传 .part；任何来源完成后都强制用 GitHub 官方 SHA256 校验。
   */
  async function downloadAndVerifyAsset(asset, ctx, bumpPercent) {
    const settings = getSettingsSafe();
    const sources = downloadSources(asset);
    if (settings.engineDownloadSource === 'custom' && !customSourcesFromSettings(settings).length) {
      log('[引擎更新] 自定义加速源地址无效或未配置，已回退 GitHub 官方直连', 'warn');
    }
    const maxAttempts = Math.max(1, Number(tuning.maxAttempts) || 1);
    const backoffs = Array.isArray(tuning.retryBackoffMs) && tuning.retryBackoffMs.length ? tuning.retryBackoffMs : [1000];
    const sel = proxySelection();
    log(`[引擎更新] 下载源顺序：${sources.map((x) => x.label).join(' → ')}${sel.url ? `（经${sel.source === 'system' ? '系统代理' : '手动代理'} ${maskProxyUrl(sel.url)}）` : '（直连）'}`, 'sys');

    let lastErr = null;
    for (let si = 0; si < sources.length; si++) {
      const src = sources[si];
      const partPath = src.id === 'official' ? `${ctx.finalZip}.part` : `${ctx.finalZip}.${src.id}.part`;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (cancelRequested) throw codedError('CANCELLED', '已取消下载');
        const existingBytes = (() => {
          try {
            return fs.statSync(partPath).size;
          } catch {
            return 0;
          }
        })();
        emitProgress({
          phase: 'downloading',
          label: attempt === 1 ? `正在通过${src.label}下载引擎包 ${asset.tag}…` : `${src.label}下载异常，正在第 ${attempt}/${maxAttempts} 次重试…`,
          percent: bumpPercent(2),
          received: existingBytes,
          total: Number(asset.size) || 0,
          detail: existingBytes ? `从 ${fmtBytes(existingBytes)} 处续传` : '',
          speedBps: 0,
          source: src.id,
          sourceLabel: src.label,
          attempt,
          maxAttempts
        });
        try {
          const dl = await downloadAsset(Object.assign({}, asset, { url: src.url }), partPath, {
            proxyUrl: proxyUrl(),
            tuning,
            sourceKind: src.kind === 'custom' ? 'custom' : 'official',
            isCancelled: () => cancelRequested,
            onProgress: (p) => {
              const ratio = p.total ? Math.min(1, p.received / p.total) : 0;
              emitProgress({
                phase: 'downloading',
                label: `正在通过${src.label}下载引擎包 ${asset.tag}…`,
                percent: bumpPercent(Math.round(2 + ratio * 54)),
                received: p.received,
                total: p.total || Number(asset.size) || 0,
                detail: p.total ? `${fmtBytes(p.received)} / ${fmtBytes(p.total)}` : fmtBytes(p.received),
                speedBps: p.speedBps || 0,
                source: src.id,
                sourceLabel: src.label,
                attempt,
                maxAttempts
              });
            }
          });
          if (dl.cancelled) throw codedError('CANCELLED', '已取消下载');
          emitProgress({ phase: 'verifying', label: `正在校验 ${src.label} 下载文件的 SHA256…`, percent: bumpPercent(58), sourceLabel: src.label });
          const digest = await sha256File(partPath);
          if (digest !== asset.digest) {
            fs.rmSync(partPath, { force: true });
            throw codedError(
              'DIGEST_MISMATCH',
              `SHA256 校验失败：${src.label} 下载文件（${digest.slice(0, 12)}…）与 GitHub 官方摘要（${asset.digest.slice(0, 12)}…）不一致，已丢弃该来源文件`
            );
          }
          ctx.zipSha256 = digest;
          ctx.partPath = partPath;
          return partPath;
        } catch (e) {
          if (e && e.code === 'CANCELLED') throw e;
          lastErr = e || new Error('下载失败');
          const retryable = isRetryableDownloadError(lastErr);
          log(`[引擎更新] ${src.label}下载失败（第 ${attempt}/${maxAttempts} 次）：${lastErr.message || lastErr}`, 'warn');
          if (lastErr.code === 'DIGEST_MISMATCH') {
            log(`[引擎更新] ${src.label}文件与官方摘要不一致，已丢弃该来源文件${si < sources.length - 1 ? '，将切换下一个下载源' : ''}`, 'warn');
            break;
          }
          if (!retryable || attempt >= maxAttempts) break;
          const waitMs = Math.max(0, Number(backoffs[Math.min(attempt - 1, backoffs.length - 1)]) || 1000);
          emitProgress({
            phase: 'downloading',
            label: `${src.label}下载异常，${(waitMs / 1000).toFixed(1)} 秒后自动重试（第 ${attempt + 1}/${maxAttempts} 次）…`,
            percent: bumpPercent(2),
            received: existingBytes,
            total: Number(asset.size) || 0,
            detail: lastErr.message || '',
            speedBps: 0,
            source: src.id,
            sourceLabel: src.label,
            attempt: attempt + 1,
            maxAttempts
          });
          await sleepCancelable(waitMs, () => cancelRequested);
        }
      }
      if (si < sources.length - 1) {
        const nextSrc = sources[si + 1];
        const reason = lastErr && lastErr.message ? lastErr.message : '下载失败';
        log(`[引擎更新] ${src.label}未能完成下载，自动切换到${nextSrc.label}：${reason}`, 'warn');
        emitProgress({
          phase: 'downloading',
          label: `${src.label}不可用，正在切换到${nextSrc.label}…`,
          percent: bumpPercent(2),
          received: 0,
          total: Number(asset.size) || 0,
          detail: reason,
          speedBps: 0,
          source: nextSrc.id,
          sourceLabel: nextSrc.label,
          attempt: 1,
          maxAttempts
        });
        await sleepCancelable(400, () => cancelRequested);
        if (cancelRequested) throw codedError('CANCELLED', '已取消下载');
      }
    }
    const err = lastErr || codedError('DOWNLOAD_FAILED', '下载失败');
    const tips = {
      LOW_SPEED: '可点击「一键升级」重试、在「网络与下载」配置加速源，或手动导入 zip',
      DOWNLOAD_STALLED: '可点击「一键升级」重试（将续传已下载部分），或手动导入 zip'
    };
    const tipSel = proxySelection();
    const tip = tips[err.code]
      ? `；${tips[err.code]}`
      : tipSel.url && isProxyNetFailure(err)
        ? `；当前经${tipSel.source === 'system' ? '系统代理' : '手动代理'} ${maskProxyUrl(tipSel.url)} 连接，请确认代理软件正在运行且端口正确${tipSel.source === 'system' ? '，或在「网络与下载」手动填写可用代理' : '，或在「网络与下载」清空代理后重试'}`
        : '';
    const suffix = sources.length > 1 ? '（已尝试所有下载源）' : '';
    throw codedError(err.code || 'DOWNLOAD_FAILED', `${err.message || '下载失败'}${suffix}${tip}`);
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
        const cacheZipName = path.basename(ctx.finalZip);
        ctx.partPath = `${ctx.finalZip}.part`;
        let cachedOk = false;
        if (fs.existsSync(ctx.finalZip)) {
          emitProgress({ phase: 'verifying', label: '正在校验已缓存的升级包…', percent: nextPercent(58) });
          cachedOk = (await sha256File(ctx.finalZip)) === asset.digest;
          if (!cachedOk) fs.rmSync(ctx.finalZip, { force: true });
        }
        if (!cachedOk) {
          // 下载 + 重试/换源 + 官方 SHA256 校验（见 downloadAndVerifyAsset）
          const usedPart = await downloadAndVerifyAsset(asset, ctx, nextPercent);
          try {
            fs.rmSync(ctx.finalZip, { force: true });
            fs.renameSync(usedPart, ctx.finalZip);
            ctx.partPath = '';
          } catch {
            ctx.finalZip = usedPart;
            ctx.partPath = '';
          }
          // 成功后清理其它来源残留的 .part（失败的来源不污染下次续传）
          try {
            for (const name of fs.readdirSync(cacheDir)) {
              if (name === cacheZipName || name === path.basename(usedPart)) continue;
              if (name.startsWith(cacheZipName + '.') && name.endsWith('.part')) fs.rmSync(path.join(cacheDir, name), { force: true });
            }
          } catch {
            /* 忽略清理失败 */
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
      // v4.6.1：升级成功后同步刷新本地缓存状态，避免 engine-state.json 仍停留在升级前版本
      if (lastCheck) {
        const newTag = ctx.newTag || result.tag || '';
        const newBuild = parseBuild(newTag, ctx.newVersion || '');
        if (newTag) lastCheck.localTag = newTag;
        if (newBuild > 0) lastCheck.localBuild = newBuild;
        const latestBuild = Number(lastCheck.latest && lastCheck.latest.build) || 0;
        const hasUpdate = latestBuild > 0 && newBuild > 0
          ? latestBuild > newBuild
          : !!(lastCheck.latest && lastCheck.latest.tag && lastCheck.latest.tag !== newTag);
        lastCheck.hasUpdate = hasUpdate;
        lastCheck.upToDate = !hasUpdate;
        lastCheck.behind = latestBuild > 0 && newBuild > 0 ? Math.max(0, latestBuild - newBuild) : 0;
        persistState();
      }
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
    getProxyInfo,
    testSources,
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
  normalizeCustomSource,
  normalizeCustomSources,
  buildMirrorUrl,
  isRetryableDownloadError,
  DEFAULT_DOWNLOAD_TUNING,
  DEFAULT_SPEED_TEST_TUNING,
  MAX_CUSTOM_SOURCES,
  MAX_BACKUPS
};