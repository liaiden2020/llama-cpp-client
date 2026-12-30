'use strict';

/**
 * Hugging Face 模型服务（主进程，纯 Node 标准库实现，无外部 npm 依赖）
 *
 * 设计目标：
 *   1. 网络直连：自动优选线路（国内镜像 hf-mirror.com 与官方 huggingface.co 自动切换）、
 *      支持手动指定镜像 / 官方 / 自定义镜像、可选 HTTP CONNECT 代理与 HF Access Token。
 *   2. 防下错：把仓库 .gguf 按「主模型 / 视觉投影 mmproj / 草稿 MTP / PLE 查表分包」分类，
 *      并按量化版本聚合分片；结合本机显存评估适配度并推荐合适量化。
 *   3. 下载前预检：先用 Range 请求拉首分片前 64KB 解析 GGUF 头，若架构不被本地 llama.cpp
 *      支持则直接拦截，避免用户白下几十 GB 文件。
 *   4. 断点续传下载：.part 临时文件 + Range 续传 + 滑动窗口速度统计 + 进度事件推送 +
 *      取消保留断点 + 多重重试 + 磁盘空间预检 + 完成后 GGUF magic 校验再原子改名。
 */

const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const stream = require('node:stream');
const crypto = require('node:crypto');
const Doc = require('../shared/model-doctor');

const MIRROR_BASE = 'https://hf-mirror.com';
const OFFICIAL_BASE = 'https://huggingface.co';

const QUANT_RE = /(UD[-_](?:IQ\d(?:_[A-Z0-9]+)+|Q\d_K(?:_[A-Z0-9]+)?|Q8_0|Q6_K)|IQ\d(?:_[A-Z0-9]+)+|Q\d_K(?:_[A-Z0-9]+)?|Q\d_\d|Q8_0|BF16|F16|F32)/i;

function normQuantTag(s) {
  if (!s) return '';
  return String(s)
    .toUpperCase()
    .replace(/^UD_/, 'UD-');
}

function extractQuantTag(filePath) {
  const base = path.basename(String(filePath || '')).replace(/\.gguf$/i, '');
  let m = base.match(QUANT_RE);
  if (!m) {
    const dirPart = String(filePath || '').slice(0, String(filePath || '').length - base.length);
    m = dirPart.match(QUANT_RE);
  }
  return m ? normQuantTag(m[1]) : '';
}

function classifyGgufFile(repoId, filePath) {
  const base = path.basename(filePath);
  const stem = base.replace(/\.gguf$/i, '');
  if (/mmproj/i.test(base)) return 'mmproj';
  if (/(^|[-_.])ple([-_.]|$)/i.test(stem)) return 'ple';
  if (/(^|[-_.])(mtp|draft|dflash|eagle|nextn)([-_.]|$)/i.test(stem)) return 'draft';
  return 'main';
}

function assessFit(totalBytes, hw, repoName = '') {
  const ramBytes = (hw && hw.ramTotalBytes) || 32 * 1073741824;
  const vramBytes = hw && hw.vramTotalMiB ? hw.vramTotalMiB * 1048576 : 0;
  const budget = vramBytes > 0 ? vramBytes * 0.84 : ramBytes * 0.45;
  const isMoe = /-A\d+(?:\.\d+)?B/i.test(repoName);
  if (!totalBytes) return { level: 'unknown', label: '大小未知' };
  if (totalBytes <= budget) {
    return { level: 'easy', label: vramBytes > 0 ? '适合本机显存' : '适合本机内存' };
  }
  if (totalBytes <= budget * 1.8 || (isMoe && totalBytes <= ramBytes * 0.6)) {
    return {
      level: 'offload',
      label: isMoe ? 'MoE 部分权重放内存可跑' : '显存略紧，内存分担可跑'
    };
  }
  return { level: 'heavy', label: '超出显存较多，速度较慢' };
}

const QUANT_QUALITY_ORDER = [
  'Q8_0', 'Q6_K', 'Q5_K_M', 'Q5_K_S', 'Q4_K_M', 'UD-Q4_K_XL', 'Q4_K_S',
  'IQ4_XS', 'IQ4_NL', 'Q3_K_L', 'Q3_K_M', 'IQ3_M', 'Q3_K_S', 'IQ3_XXS', 'IQ3_XS',
  'IQ2_M', 'Q2_K', 'IQ2_XS', 'IQ2_XXS', 'IQ1_M', 'IQ1_S'
];

function quantQualityScore(quant) {
  const q = String(quant || '').replace(/^UD-/, '');
  const idx = QUANT_QUALITY_ORDER.indexOf(q);
  return idx >= 0 ? 100 - idx : 30;
}

/** 从自然语言中解析模型检索意图（纯函数，可单测） */
function parseModelIntent(prompt) {
  const text = String(prompt || '');
  const lower = text.toLowerCase();
  const families = [
    ['qwen', /qwen|通义|千问/i],
    ['deepseek', /deepseek|深度求索/i],
    ['llama', /\bllama\b/i],
    ['gemma', /\bgemma\b/i],
    ['glm', /\bglm\b|智谱/i],
    ['mistral', /\bmistral|ministral|codestral/i],
    ['phi', /\bphi[- ]?\d/i]
  ];
  const matchedFamily = families.find(([, re]) => re.test(text));
  const family = matchedFamily ? matchedFamily[0] : '';

  const sizeMatch = lower.match(/(\d+(?:\.\d+)?)\s*[bB]\b/) || lower.match(/(\d+(?:\.\d+)?)\s*[bB]\s*参数/);
  let sizeB = sizeMatch ? Number(sizeMatch[1]) : 0;
  let smallPreferred = false;
  if (!sizeB && /(小模型|轻量|低配|流畅|小显存|8g|12g|轻薄|手机级)/i.test(lower)) {
    smallPreferred = true;
    sizeB = 4;
  }

  const sort = /(最新|最近|刚发布|新出|newest|latest|recent)/i.test(text)
    ? 'lastModified'
    : /(点赞|好评|口碑|likes)/i.test(text)
      ? 'likes'
      : 'downloads';

  let domain = '';
  if (/代码|编程|code|coder/i.test(lower)) domain = 'coder';
  else if (/翻译|translate/i.test(lower)) domain = '';

  const queryParts = [];
  if (family) {
    // 映射常见写法
    const famWord = family === 'qwen' ? 'Qwen' : family === 'deepseek' ? 'DeepSeek' : family === 'llama' ? 'Llama' : family === 'gemma' ? 'Gemma' : family === 'glm' ? 'GLM' : family === 'mistral' ? 'Mistral' : family === 'phi' ? 'Phi' : family;
    queryParts.push(famWord);
  }
  if (domain === 'coder' && family === 'qwen') queryParts.push('Coder');
  else if (domain === 'coder' && !family) queryParts.push('Coder');
  if (sizeB && !smallPreferred) queryParts.push(`${sizeB}B`);
  else if (smallPreferred && family === 'qwen') {
    // 小模型默认查 Qwen 小参数量
  }

  let query = queryParts.join(' ').trim();
  if (!query) {
    // 提取用户输入里的英文模型词（如 "Llama-3.2" 或自定义仓库关键词）
    const enTokens = text.match(/[A-Za-z][A-Za-z0-9_.-]{2,}/g) || [];
    const filtered = enTokens.filter((w) => !/^(gguf|model|latest|best|good|the|for|and|with)$/i.test(w));
    query = filtered.slice(0, 3).join(' ');
  }

  return { family, sizeB, smallPreferred, sort, query: query || 'Qwen3' };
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

function proxyErr(err) {
  const code = err && err.code ? err.code : '';
  if (code === 'ECONNREFUSED') return `连接被拒绝（ECONNREFUSED）`;
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return '连接超时（ETIMEDOUT）';
  if (code === 'ECONNRESET' || code === 'EPIPE') return '连接被重置（' + code + '）';
  return (err && err.message) || String(err || '未知错误');
}

/** 底层 HTTP/HTTPS 请求（支持 HTTP CONNECT 与普通 HTTP 正向代理，响应头到达即 resolve，不消费流） */
function rawHttpRequest(urlStr, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    timeoutMs = 15000,
    proxyUrl = ''
  } = opts;

  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(urlStr);
    } catch (err) {
      reject(new Error(`无效 URL：${urlStr}`));
      return;
    }
    const isHttps = target.protocol === 'https:';
    const lib = isHttps ? https : http;
    const targetPort = Number(target.port) || (isHttps ? 443 : 80);
    const reqHeaders = { 'User-Agent': 'LlamaLauncher-HF/3.1', Accept: '*/*', ...headers };

    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const startDirect = (socketToUse) => {
      const reqOpts = {
        method,
        hostname: target.hostname,
        port: targetPort,
        path: target.pathname + target.search,
        headers: reqHeaders,
        timeout: timeoutMs
      };
      if (socketToUse) {
        reqOpts.createConnection = () => socketToUse;
        reqOpts.agent = false;
      }
      const req = lib.request(reqOpts, (res) => {
        if (settled) return;
        settled = true;
        resolve({ statusCode: res.statusCode || 0, headers: res.headers || {}, res, req });
      });
      req.on('timeout', () => {
        req.destroy(new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒无响应）`));
      });
      req.on('error', fail);
      req.end();
    };

    const proxyRaw = String(proxyUrl || '').trim();
    // v3.9：非 HTTPS 目标也支持 HTTP 正向代理（绝对 URL 请求），便于本机/自定义 http 镜像与隔离代理测试
    if (proxyRaw && !isHttps) {
      let proxy;
      try {
        proxy = new URL(/^https?:\/\//i.test(proxyRaw) ? proxyRaw : `http://${proxyRaw}`);
      } catch {
        fail(new Error(`代理地址格式无效：${proxyRaw}`));
        return;
      }
      if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
        fail(new Error('代理仅支持 http:// 或 https://'));
        return;
      }
      const pLib = proxy.protocol === 'https:' ? https : http;
      const pPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
      const authHeader = proxy.username || proxy.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username || '')}:${decodeURIComponent(proxy.password || '')}`).toString('base64')}`
        : '';
      const viaHeaders = { ...reqHeaders, Host: target.host };
      if (authHeader) viaHeaders['Proxy-Authorization'] = authHeader;
      const req = pLib.request(
        {
          protocol: proxy.protocol,
          hostname: proxy.hostname,
          port: pPort,
          path: urlStr,
          method,
          headers: viaHeaders,
          timeout: timeoutMs
        },
        (res) => {
          if (settled) {
            try {
              res.resume();
            } catch {
              /* 忽略 */
            }
            return;
          }
          settled = true;
          resolve({ statusCode: res.statusCode || 0, headers: res.headers || {}, res, req });
        }
      );
      req.on('timeout', () => {
        const e = new Error(`代理请求超时（${Math.round(timeoutMs / 1000)} 秒无响应）`);
        e.code = 'ETIMEDOUT';
        req.destroy(e);
      });
      req.on('error', (err) => {
        const wrapped = new Error(`代理连接失败：${proxyErr(err)}`);
        wrapped.code = err && err.code;
        fail(wrapped);
      });
      req.end();
      return;
    }
    if (proxyRaw && isHttps) {
      let proxy;
      try {
        proxy = new URL(/^https?:\/\//i.test(proxyRaw) ? proxyRaw : `http://${proxyRaw}`);
      } catch {
        fail(new Error(`代理地址格式无效：${proxyRaw}`));
        return;
      }
      const pPort = Number(proxy.port) || 80;
      const pHost = proxy.hostname;
      const sock = net.connect({ host: pHost, port: pPort });
      let handshakeBuf = '';
      const onError = (err) => {
        const e = new Error(`代理连接失败：${proxyErr(err)}`);
        e.code = err && err.code;
        fail(e);
      };
      sock.once('error', onError);
      sock.setTimeout(timeoutMs, () => {
        sock.destroy();
        fail(new Error('代理连接超时'));
      });
      sock.on('connect', () => {
        let authLine = '';
        if (proxy.username || proxy.password) {
          const token = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64');
          authLine = `Proxy-Authorization: Basic ${token}\r\n`;
        }
        sock.write(`CONNECT ${target.hostname}:${targetPort} HTTP/1.1\r\nHost: ${target.hostname}:${targetPort}\r\n${authLine}\r\n`);
      });
      sock.on('data', function onHandshake(chunk) {
        handshakeBuf += chunk.toString('latin1');
        const idx = handshakeBuf.indexOf('\r\n\r\n');
        if (idx === -1) {
          if (handshakeBuf.length > 16384) {
            sock.destroy();
            fail(new Error('代理解析响应异常'));
          }
          return;
        }
        sock.off('data', onHandshake);
        sock.off('error', onError);
        sock.setTimeout(0);
        const statusLine = handshakeBuf.slice(0, handshakeBuf.indexOf('\r\n'));
        const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/i.exec(statusLine);
        if (!m || Number(m[1]) !== 200) {
          sock.destroy();
          fail(new Error(`代理隧道建立失败：${statusLine}`));
          return;
        }
        const rest = Buffer.from(handshakeBuf.slice(idx + 4), 'latin1');
        if (rest.length) sock.unshift(rest);
        const tlsSock = tls.connect({ socket: sock, servername: target.hostname }, () => {
          startDirect(tlsSock);
        });
        tlsSock.once('error', fail);
      });
      return;
    }

    // 直连（无代理）
    startDirect(null);
  });
}

/** 带重定向跟随的请求；跨域重定向时剥离 Authorization 等敏感头 */
async function requestFollow(urlStr, opts = {}, maxHops = 5) {
  let currentUrl = urlStr;
  const initialHost = new URL(urlStr).hostname;
  for (let hop = 0; hop <= maxHops; hop++) {
    const u = new URL(currentUrl);
    const headers = { ...(opts.headers || {}) };
    if (u.hostname !== initialHost && headers.Authorization) delete headers.Authorization;

    const r = await rawHttpRequest(currentUrl, { ...opts, headers });
    const code = r.statusCode;
    if ([301, 302, 303, 307, 308].includes(code) && r.headers.location) {
      r.res.resume(); // 排空并重定向
      r.res.destroy();
      let nextUrl = new URL(r.headers.location, currentUrl).toString();
      // 若镜像站把下载跳回 huggingface.co 主站，而当前使用镜像线路，则改回镜像 base
      if (opts.mirrorBase) {
        try {
          const nu = new URL(nextUrl);
          if (nu.hostname === 'huggingface.co') {
            const mb = new URL(opts.mirrorBase);
            nu.protocol = mb.protocol;
            nu.host = mb.host;
            nextUrl = nu.toString();
          }
        } catch {
          /* 忽略 */
        }
      }
      currentUrl = nextUrl;
      continue;
    }
    return r;
  }
  throw new Error('重定向次数过多（超过 5 次）');
}

async function readStreamLimited(res, maxBytes) {
  const chunks = [];
  let total = 0;
  return new Promise((resolve, reject) => {
    res.on('data', (c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      if (total < maxBytes) {
        const slice = buf.length > maxBytes - total ? buf.subarray(0, maxBytes - total) : buf;
        chunks.push(slice);
        total += slice.length;
      }
      if (total >= maxBytes) {
        res.destroy();
      }
    });
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('close', () => resolve(Buffer.concat(chunks)));
    res.on('error', (err) => {
      if (total > 0) resolve(Buffer.concat(chunks));
      else reject(err);
    });
  });
}

function isValidRepoId(repoId) {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(String(repoId || ''));
}

function isSafeRepoFilePath(p) {
  const s = String(p || '');
  return s.length > 0 && s.length < 512 && !s.includes('..') && !s.startsWith('/') && !s.includes('\\') && /\.gguf$/i.test(s);
}

function encodeRepoFilePath(filePath) {
  return String(filePath)
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function parseLinkNext(linkHeader) {
  if (!linkHeader) return '';
  const parts = String(linkHeader).split(',');
  for (const p of parts) {
    if (/rel="next"/.test(p)) {
      const m = p.match(/<([^>]+)>/);
      if (m) return m[1];
    }
  }
  return '';
}

function createHfService(deps) {
  const getSettings = deps.getSettings || (() => ({}));
  const getModelsDir = deps.getModelsDir || (() => '');
  const getHardware = deps.getHardware || (() => null);
  const isArchSupported = deps.isArchSupported || (() => true);
  const log = deps.log || (() => {});
  const onProgress = deps.onProgress || (() => {});
  const onFileDownloaded = deps.onFileDownloaded || (() => {});

  let autoPreferredBase = '';
  let autoPreferredAt = 0;
  let lastUsedBase = '';
  const apiCache = new Map(); // key -> { at, ttl, value }

  const MIRROR = String(deps.mirrorBase || MIRROR_BASE).replace(/\/+$/, '');
  const OFFICIAL = String(deps.officialBase || OFFICIAL_BASE).replace(/\/+$/, '');

  function normalizeBase(u) {
    return String(u || '').trim().replace(/\/+$/, '');
  }

  function routeBases() {
    const s = getSettings();
    const route = s.hfRoute || 'auto';
    const custom = normalizeBase(s.hfCustomMirror);
    const validCustom = /^https?:\/\//i.test(custom) ? custom : '';
    if (route === 'official') return [OFFICIAL];
    if (route === 'mirror') return [validCustom || MIRROR];
    if (route === 'custom' && validCustom) return [validCustom, MIRROR];
    // auto
    const others = [MIRROR, OFFICIAL];
    if (autoPreferredBase && Date.now() - autoPreferredAt < 10 * 60 * 1000 && others.includes(autoPreferredBase)) {
      return [autoPreferredBase, ...others.filter((b) => b !== autoPreferredBase)];
    }
    return others;
  }

  async function apiRequestJson(urlOrPath, { timeoutMs = 14000, ttlMs = 0, cacheKey = '' } = {}) {
    if (cacheKey && apiCache.has(cacheKey)) {
      const c = apiCache.get(cacheKey);
      if (Date.now() - c.at < c.ttl) return c.value;
      apiCache.delete(cacheKey);
    }
    const bases = routeBases();
    const s = getSettings();
    const headers = { Accept: 'application/json' };
    if (s.hfToken && typeof s.hfToken === 'string' && s.hfToken.trim()) {
      headers.Authorization = `Bearer ${s.hfToken.trim()}`;
    }

    let lastErr = null;
    let lastStatus = 0;
    for (let bi = 0; bi < bases.length; bi++) {
      const base = bases[bi];
      const fullUrl = /^https?:\/\//i.test(urlOrPath) ? urlOrPath : `${base}${urlOrPath}`;
      // 若传入的是绝对 URL（如分页 Link），仍按当前 base 替换 origin 以跟随镜像
      let finalUrl = fullUrl;
      try {
        const fu = new URL(fullUrl);
        if ((fu.hostname === 'huggingface.co' || fu.hostname === 'hf-mirror.com') && bi > 0) {
          const mb = new URL(base);
          fu.protocol = mb.protocol;
          fu.host = mb.host;
          finalUrl = fu.toString();
        }
      } catch {
        /* 忽略 */
      }

      try {
        const r = await requestFollow(finalUrl, { headers, timeoutMs, proxyUrl: s.hfProxy || '', mirrorBase: base }, 4);
        const bodyBuf = await readStreamLimited(r.res, 32 * 1024 * 1024);
        if (r.statusCode === 429) {
          lastStatus = 429;
          const retryAfter = Number(r.headers['retry-after']) || 0;
          lastErr = new Error(
            `模型仓库接口触发公共限流保护（HTTP 429）${retryAfter ? `，约 ${retryAfter} 秒后可重试` : '，稍后自动重试或切换线路'}。${bi + 1 < bases.length ? '正在尝试备用线路…' : '可点击「测试线路」检查网络，或在网络设置中配置 HF Token 提高额度。'}`
          );
          lastErr.code = 'RATE_LIMIT';
          lastErr.retryAfter = retryAfter;
          continue;
        }
        if (r.statusCode >= 500) {
          lastStatus = r.statusCode;
          lastErr = new Error(`模型仓库服务暂时异常（HTTP ${r.statusCode}）`);
          continue;
        }
        if (r.statusCode < 200 || r.statusCode >= 300) {
          lastStatus = r.statusCode;
          let detail = '';
          try {
            const j = JSON.parse(bodyBuf.toString('utf8'));
            detail = j.error || j.message || '';
          } catch {
            /* 忽略 */
          }
          lastErr = new Error(`HTTP ${r.statusCode}${detail ? `：${detail}` : ''}${r.statusCode === 401 ? '（该模型可能需要登录授权，请在网络设置里填写 HF Token）' : ''}`);
          lastErr.statusCode = r.statusCode;
          // 401/404 换镜像重试无意义，除非下一条是不同镜像仍值得试一次 tree
          if (r.statusCode === 404) throw lastErr;
          continue;
        }

        let data;
        try {
          data = JSON.parse(bodyBuf.toString('utf8'));
        } catch {
          lastErr = new Error('接口返回了非 JSON 内容（可能被网络拦截页替换）');
          continue;
        }
        lastUsedBase = base;
        if (cacheKey && ttlMs > 0) apiCache.set(cacheKey, { at: Date.now(), ttl: ttlMs, value: { data, headers: r.headers, base } });
        return { data, headers: r.headers, base };
      } catch (err) {
        lastErr = err;
        continue;
      }
    }

    if (lastStatus === 429) {
      const err = lastErr || new Error('模型仓库接口触发限流（429），请稍候再试');
      err.code = 'RATE_LIMIT';
      throw err;
    }
    const msg = lastErr && lastErr.message ? lastErr.message : '网络连接失败';
    const proxyRaw = String(s.hfProxy || '').trim();
    const networkish = /timeout|超时|aborted|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|socket hang up|代理连接失败|代理请求超时/i.test(msg);
    const errMsg = proxyRaw && networkish
      ? `模型仓库请求失败：无法通过代理 ${maskProxyUrl(proxyRaw)} 访问 Hugging Face（${msg}）。请确认代理软件正在运行且端口正确，或在「网络与下载」中清空代理后重试。`
      : networkish
        ? `连接 Hugging Face 超时或被重置（已尝试：${bases.join('、')}）。如果你所在网络限制直连，默认「自动优选」会走国内镜像，也可在「网络设置」里填写本地代理。`
        : msg;
    const err = new Error(errMsg);
    err.causeCode = lastErr && lastErr.code;
    throw err;
  }

  async function testNetwork() {
    const s = getSettings();
    const custom = normalizeBase(s.hfCustomMirror);
    const targets = [
      { key: 'mirror', label: '国内镜像 hf-mirror.com', base: MIRROR },
      { key: 'official', label: '官方 huggingface.co', base: OFFICIAL }
    ];
    if (custom && custom !== MIRROR && custom !== OFFICIAL) {
      targets.push({ key: 'custom', label: `自定义镜像 ${custom}`, base: custom });
    }
    const routes = await Promise.all(
      targets.map(async (t) => {
        const t0 = Date.now();
        try {
          const headers = {};
          if (s.hfToken) headers.Authorization = `Bearer ${String(s.hfToken).trim()}`;
          const r = await rawHttpRequest(`${t.base}/api/models?limit=1`, {
            headers: { Accept: 'application/json', ...headers },
            timeoutMs: 6500,
            proxyUrl: s.hfProxy || ''
          });
          r.res.resume();
          await new Promise((resolve) => r.res.on('close', resolve));
          const ms = Date.now() - t0;
          const ok = r.statusCode >= 200 && r.statusCode < 300;
          return {
            ...t,
            ok,
            status: r.statusCode,
            ms,
            message: ok ? `直连正常（${ms} ms）` : r.statusCode === 429 ? '可连接，但接口限流中（429）' : `HTTP ${r.statusCode}`
          };
        } catch (err) {
          const rawErr = (err && err.message) || String(err);
          const proxyRaw = String(s.hfProxy || '').trim();
          const netLike = /超时|timeout|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|代理连接失败|代理请求超时/i.test(rawErr);
          return {
            ...t,
            ok: false,
            status: 0,
            ms: Date.now() - t0,
            message: proxyRaw && netLike
              ? `代理不可用（${maskProxyUrl(proxyRaw)}）：${rawErr}`
              : `连接超时/失败（${rawErr}）`
          };
        }
      })
    );
    const mirrorOk = routes.find((r) => r.key === 'mirror' && r.ok);
    const officialOk = routes.find((r) => r.key === 'official' && r.ok);
    // 自动优选：国内用户默认优先国内镜像；只有当镜像不可达而官方可直连时才自动用官方。
    // 若镜像临时 429 限流，单次请求内部仍会按 bases 顺序自动尝试官方兜底，无需改变长期优选。
    if (mirrorOk) {
      autoPreferredBase = MIRROR;
    } else if (officialOk) {
      autoPreferredBase = OFFICIAL;
    } else {
      autoPreferredBase = '';
    }
    autoPreferredAt = Date.now();
    log(
      `HF 线路检测完成：镜像=${mirrorOk ? `可用 ${mirrorOk.ms}ms` : '不可用'}，官方=${officialOk ? `可用 ${officialOk.ms}ms` : '不可直连'}` +
        (autoPreferredBase ? `；当前自动优选：${autoPreferredBase}` : '；两条公共线路均暂不可达（可配置代理）'),
      autoPreferredBase ? 'ok' : 'warn'
    );
    return {
      ok: !!autoPreferredBase,
      route: s.hfRoute || 'auto',
      preferredBase: autoPreferredBase || lastUsedBase || (s.hfRoute === 'official' ? OFFICIAL : MIRROR),
      routes
    };
  }

  async function searchModels({ query = '', sort = 'downloads', limit = 24 } = {}) {
    const safeSort = ['downloads', 'likes', 'lastModified'].includes(sort) ? sort : 'downloads';
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 24));
    const params = new URLSearchParams({
      filter: 'gguf',
      full: 'true',
      sort: safeSort,
      direction: '-1',
      limit: String(safeLimit)
    });
    const q = String(query || '').trim().slice(0, 120);
    if (q) params.set('search', q);
    const key = `search:${params.toString()}`;
    const { data, base } = await apiRequestJson(`/api/models?${params.toString()}`, { ttlMs: 90 * 1000, cacheKey: key });
    const list = Array.isArray(data) ? data : [];
    const items = list
      .filter((m) => m && typeof m.id === 'string' && Array.isArray(m.tags) && m.tags.some((t) => String(t).toLowerCase() === 'gguf'))
      .map((m) => ({
        id: m.id,
        author: m.author || m.id.split('/')[0],
        name: m.id.split('/')[1] || m.id,
        likes: Number(m.likes) || 0,
        downloads: Number(m.downloads) || 0,
        lastModified: m.lastModified || '',
        createdAt: m.createdAt || '',
        gated: !!m.gated,
        tags: Array.isArray(m.tags) ? m.tags.slice(0, 24) : [],
        baseModel: Array.isArray(m.cardData && m.cardData.base_model) ? '' : (m.cardData && m.cardData.base_model) || ''
      }));
    return { items, base, sort: safeSort, query: q };
  }

  async function getRepoTreeAll(repoId) {
    let nextUrl = `/api/models/${repoId}/tree/main?recursive=true`;
    const all = [];
    let baseUsed = '';
    for (let page = 0; page < 8 && nextUrl; page++) {
      const key = nextUrl.startsWith('http') ? `treeurl:${nextUrl}` : `tree:${repoId}:${nextUrl}`;
      const { data, headers, base } = await apiRequestJson(nextUrl, { ttlMs: 240 * 1000, cacheKey: key });
      baseUsed = base;
      if (!Array.isArray(data)) break;
      all.push(...data);
      nextUrl = parseLinkNext(headers.link);
      // 若 nextUrl 是绝对 URL 且属于 huggingface/hf-mirror 域名，下一页走 apiRequestJson 会自动替换 origin
      if (page === 0 && all.length > 0) {
        // 缓存整个仓库合并后的结果，下次不必再翻页
      }
    }
    return { items: all, base: baseUsed };
  }

  async function getRepoDetail(repoId) {
    if (!isValidRepoId(repoId)) throw new Error('模型仓库名称格式不正确');
    const [detailRes, treeRes] = await Promise.all([
      apiRequestJson(`/api/models/${repoId}`, { ttlMs: 180 * 1000, cacheKey: `repo:${repoId}` }),
      getRepoTreeAll(repoId)
    ]);
    const d = detailRes.data || {};
    const rawFiles = treeRes.items || [];
    const ggufFiles = rawFiles
      .filter((x) => x && x.type !== 'directory' && typeof x.path === 'string' && /\.gguf$/i.test(x.path))
      .map((x) => ({
        path: x.path,
        name: path.basename(x.path),
        size: Number(x.lfs && x.lfs.size ? x.lfs.size : x.size) || 0
      }));

    const hw = getHardware() || null;
    const tags = Array.isArray(d.tags) ? d.tags : [];
    const isStrataRepo = tags.includes('strata') || /strata/i.test(repoId);
    const archTag = tags.find((t) => Doc.KNOWN_ARCHITECTURES.includes(String(t).toLowerCase())) || '';

    const localMap = new Map();
    const modelsDir = getModelsDir();
    if (modelsDir) {
      try {
        for (const f of fs.readdirSync(modelsDir)) {
          try {
            const st = fs.statSync(path.join(modelsDir, f));
            if (st.isFile()) localMap.set(f.toLowerCase(), st.size);
          } catch {
            /* 忽略 */
          }
        }
      } catch {
        /* 忽略 */
      }
    }

    // 按 role + quantTag 分组
    const groupMap = new Map();
    for (const f of ggufFiles) {
      const role = classifyGgufFile(repoId, f.path);
      let quant = extractQuantTag(f.path);
      if (!quant) quant = role === 'mmproj' ? '视觉投影' : role === 'draft' ? '草稿加速' : role === 'ple' ? 'PLE 分包' : '标准 GGUF';
      const key = `${role}::${quant}`;
      if (!groupMap.has(key)) {
        groupMap.set(key, {
          key,
          role,
          quant,
          files: [],
          totalBytes: 0
        });
      }
      groupMap.get(key).files.push(f);
    }

    const shardMap = (list) => {
      const map = new Map();
      for (const f of list) {
        const s = Doc.parseShardName(f.name);
        const gk = s.isShard ? String(f.name).replace(/-\d{5}-of-\d{5}\.gguf$/i, '') : `__single__${f.name}`;
        if (!map.has(gk)) map.set(gk, []);
        map.get(gk).push(f);
      }
      // 若一个量化 key 下有多个互不相同的模型前缀（很少见），按前缀再拆成独立子组
      return map;
    };

    // 组装最终组（若同一 quantTag 下混合了多个不同的模型文件系列，再按系列拆分）
    const groups = [];
    for (const g of groupMap.values()) {
      const shardBuckets = shardMap(g.files);
      let subIdx = 0;
      for (const [prefix, list] of shardBuckets.entries()) {
        const sorted = list.slice().sort((a, b) => {
          const sa = Doc.parseShardName(a.name);
          const sb = Doc.parseShardName(b.name);
          return (sa.index || 1) - (sb.index || 1);
        });
        const totalBytes = sorted.reduce((acc, x) => acc + (x.size || 0), 0);
        const fit = g.role === 'main' ? assessFit(totalBytes, hw, d.id || repoId) : { level: 'none', label: '' };

        // 检查本地文件 / .part 下载进度
        let downloadedBytes = 0;
        let completeFiles = 0;
        let partBytes = 0;
        const localNames = [];
        for (const f of sorted) {
          const lname = path.basename(f.path);
          const lkey = lname.toLowerCase();
          localNames.push(lname);
          if (localMap.has(lkey)) {
            const ls = localMap.get(lkey);
            if (f.size && ls === f.size) {
              completeFiles += 1;
              downloadedBytes += f.size;
            } else if (!f.size) {
              completeFiles += 1;
              downloadedBytes += ls;
            } else {
              downloadedBytes += Math.min(ls, f.size);
            }
          } else {
            // 检查 .part
            try {
              const pst = fs.statSync(path.join(modelsDir, `${lname}.part`));
              partBytes += pst.size;
              downloadedBytes += Math.min(pst.size, f.size || pst.size);
            } catch {
              /* 未开始 */
            }
          }
        }
        const allDownloaded = completeFiles === sorted.length && sorted.length > 0;
        const label =
          g.role === 'main'
            ? g.quant
            : g.role === 'mmproj'
              ? `视觉投影 ${g.quant !== '视觉投影' ? g.quant : ''}`.trim()
              : g.role === 'draft'
                ? `加速草稿 ${g.quant !== '草稿加速' ? g.quant : ''}`.trim()
                : 'PLE 查表分包（非独立模型）';
        const group = {
          key: subIdx === 0 ? g.key : `${g.key}#${subIdx}`,
          role: g.role,
          quant: g.quant,
          label: subIdx === 0 ? label : `${label}（${path.basename(sorted[0].path)}）`,
          files: sorted.map((f) => ({ path: f.path, name: path.basename(f.path), size: f.size })),
          fileNames: localNames,
          shardCount: sorted[0] && Doc.parseShardName(sorted[0].name).isShard ? Doc.parseShardName(sorted[0].name).total : sorted.length,
          totalBytes,
          fit,
          downloadedBytes: Math.min(downloadedBytes, totalBytes || downloadedBytes),
          partBytes,
          completeFiles,
          allDownloaded,
          isRecommended: false,
          archHint: archTag,
          repoStrataWarning: isStrataRepo
        };
        groups.push(group);
        subIdx += 1;
      }
    }

    // 主模型排序与「推荐」标定：优先能在显存轻松装下且质量分最高的 Q4_K_M 档
    const mainGroups = groups.filter((g) => g.role === 'main');
    if (mainGroups.length) {
      // 优选 Q4_K_M 且 easy；若 Q4_K_M 不 easy，则从 easy 里选质量最高者
      const easyGroups = mainGroups.filter((g) => g.fit.level === 'easy');
      let best = null;
      const q4km = mainGroups.find((g) => /^UD-Q4_K_M$|^Q4_K_M$/i.test(g.quant) && g.fit.level === 'easy');
      if (q4km) best = q4km;
      else if (easyGroups.length) {
        best = easyGroups.slice().sort((a, b) => quantQualityScore(b.quant) - quantQualityScore(a.quant) || a.totalBytes - b.totalBytes)[0];
      } else {
        // 全部超显存：选 offload 里最接近 Q4_K_M 的，否则最小体积的
        const offload = mainGroups.filter((g) => g.fit.level === 'offload');
        const pool = offload.length ? offload : mainGroups;
        best = pool.slice().sort((a, b) => a.totalBytes - b.totalBytes)[0];
      }
      if (best) best.isRecommended = true;
      mainGroups.sort((a, b) => {
        if (a.isRecommended !== b.isRecommended) return a.isRecommended ? -1 : 1;
        const fa = a.fit.level === 'easy' ? 0 : a.fit.level === 'offload' ? 1 : 2;
        const fb = b.fit.level === 'easy' ? 0 : b.fit.level === 'offload' ? 1 : 2;
        if (fa !== fb) return fa - fb;
        return quantQualityScore(b.quant) - quantQualityScore(a.quant);
      });
    }
    const roleRank = { main: 0, mmproj: 1, draft: 2, ple: 3 };
    const nonMain = groups.filter((g) => g.role !== 'main');
    nonMain.sort((a, b) => roleRank[a.role] - roleRank[b.role] || a.totalBytes - b.totalBytes);

    return {
      repo: {
        id: d.id || repoId,
        author: d.author || String(repoId).split('/')[0],
        likes: Number(d.likes) || 0,
        downloads: Number(d.downloads) || 0,
        lastModified: d.lastModified || '',
        tags,
        gated: !!d.gated,
        archHint: archTag,
        isStrataRepo,
        pipelineTag: d.pipeline_tag || ''
      },
      groups: [...mainGroups, ...nonMain],
      base: treeRes.base || detailRes.base || lastUsedBase
    };
  }

  async function preflightRemoteFile({ repoId, filePath }) {
    if (!isValidRepoId(repoId)) throw new Error('仓库名格式无效');
    if (!isSafeRepoFilePath(filePath)) throw new Error('文件路径不合法');
    const bases = routeBases();
    const s = getSettings();
    let lastErr = null;
    for (const base of bases) {
      const url = `${base}/${repoId}/resolve/main/${encodeRepoFilePath(filePath)}`;
      try {
        const headers = { Range: 'bytes=0-65535' };
        if (s.hfToken) headers.Authorization = `Bearer ${String(s.hfToken).trim()}`;
        const r = await requestFollow(url, { headers, timeoutMs: 12000, proxyUrl: s.hfProxy || '', mirrorBase: base }, 5);
        if (r.statusCode !== 200 && r.statusCode !== 206) {
          r.res.resume();
          r.res.destroy();
          lastErr = new Error(`HTTP ${r.statusCode}`);
          continue;
        }
        const buf = await readStreamLimited(r.res, 65536);
        const h = Doc.parseGgufHeaderBuffer(buf);
        if (h.ok) {
          const supported = isArchSupported(h.architecture);
          return {
            checked: true,
            isGguf: true,
            architecture: h.architecture,
            supported,
            name: h.name,
            quant: h.quantLabel,
            message: supported
              ? `预检通过：内部模型架构为 ${h.architecture || '未知'}，当前 llama.cpp 支持直接加载。`
              : `预检拦截：该文件内部架构是「${h.architecture || '未知'}」，当前 llama.cpp 不支持直接加载！继续下载大概率也会报错。`
          };
        }
        return {
          checked: true,
          isGguf: false,
          architecture: '',
          supported: false,
          kind: h.kind || '',
          message: h.kind === 'lfs-pointer' ? '远端返回的是 LFS 指针而非模型本体' : h.error ? `远端文件不是受支持的 GGUF 模型：${h.error}` : '远端返回内容不是 GGUF 文件头'
        };
      } catch (err) {
        lastErr = err;
      }
    }
    return {
      checked: false,
      isGguf: null,
      supported: null,
      message: `预检暂时未连上（${(lastErr && lastErr.message) || '网络超时'}），未做架构拦截；文件下载完成后会再次校验文件头。`
    };
  }

  // -------------------------------------------------------------------------
  // 下载任务管理
  // -------------------------------------------------------------------------

  const tasks = new Map(); // taskId -> task（含进行中和最近完成的）

  function snapshotTask(t) {
    return {
      taskId: t.taskId,
      repoId: t.repoId,
      status: t.status,
      fileIndex: t.fileIndex,
      fileCount: t.fileCount,
      currentFile: t.currentFile,
      currentFileBytes: t.currentFileBytes,
      currentFileTotal: t.currentFileTotal,
      totalBytes: t.totalBytes,
      loadedBytes: t.loadedBytes,
      speedBps: Math.round(t.speedBps || 0),
      message: t.message,
      error: t.error || '',
      results: t.results,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt || 0,
      preflightChecked: !!t.preflightChecked
    };
  }

  function emitTask(t) {
    onProgress(snapshotTask(t));
  }

  function getActiveDownloads() {
    return Array.from(tasks.values()).map(snapshotTask);
  }

  function listLocalFileStat(dir, name) {
    try {
      const st = fs.statSync(path.join(dir, name));
      return st.isFile() ? st.size : -1;
    } catch {
      return -1;
    }
  }

  function checkDiskSpace(dir, neededBytes) {
    if (neededBytes <= 0) return;
    try {
      const st = fs.statfsSync(dir);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      if (freeBytes > 0 && freeBytes < neededBytes + 512 * 1024 * 1024) {
        const err = new Error(`模型目录磁盘剩余空间不足：还需约 ${Doc.formatBytes(neededBytes)}，当前仅剩 ${Doc.formatBytes(freeBytes)}。请清理磁盘或更换模型目录。`);
        err.fatal = true;
        throw err;
      }
    } catch (err) {
      if (err && err.fatal) throw err;
      // statfs 不可用时忽略空间预检
    }
  }

  function verifyAndFinalize(partPath, destPath, expectedSize) {
    const partSize = listLocalFileStat(path.dirname(partPath), path.basename(partPath));
    if (expectedSize > 0 && partSize !== expectedSize) {
      throw new Error(`文件大小不完整（已下 ${Math.max(0, partSize)} B，应为 ${expectedSize} B），保留断点供续传`);
    }
    const fd = fs.openSync(partPath, 'r');
    try {
      const b = Buffer.alloc(4);
      fs.readSync(fd, b, 0, 4, 0);
      if (b.toString('ascii') !== 'GGUF') {
        const err = new Error('下载完成的文件不是 GGUF 格式（文件头校验失败，可能被错误页替换），未放入模型库');
        err.fatal = true;
        throw err;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
    fs.renameSync(partPath, destPath);
  }

  function isFatalDownloadError(err) {
    return !!(err && err.fatal) || err.code === 'PREFLIGHT_UNSUPPORTED';
  }

  async function downloadOneFileWithResume(task, file, baseUrl) {
    const dir = getModelsDir();
    const fname = path.basename(file.path);
    const dest = path.join(dir, fname);
    const part = `${dest}.part`;
    const expected = Number(file.size) || 0;
    task.currentFileBytes = 0;

    // 已存在完整成品则直接跳过
    const destSize = listLocalFileStat(dir, fname);
    if (destSize > 0 && (!expected || destSize === expected)) {
      try {
        verifyAndFinalizeSkipCheck(dest);
        task.message = `「${fname}」已在本地存在且完整，已跳过下载`;
        return { skipped: true, name: fname, size: destSize };
      } catch {
        // 已有同名文件但头不对，重下覆盖 .part 后再替换
      }
    }

    const maxAttempts = 3;
    let attempt = 0;
    let lastError = null;
    while (attempt < maxAttempts) {
      if (task.cancelled) throw Object.assign(new Error('下载已取消'), { cancelled: true });
      attempt += 1;
      try {
        await streamSingleFile(task, file, part, expected, baseUrl);
        verifyAndFinalize(part, dest, expected);
        const finalSize = listLocalFileStat(dir, fname);
        return { skipped: false, name: fname, size: finalSize > 0 ? finalSize : expected };
      } catch (err) {
        lastError = err;
        if (task.cancelled || (err && err.cancelled)) throw Object.assign(new Error('下载已取消'), { cancelled: true });
        if (isFatalDownloadError(err)) throw err;
        if (attempt < maxAttempts) {
          const waitMs = attempt === 1 ? 1500 : 3500;
          task.message = `网络波动（${(err && err.message) || err}），${Math.round(waitMs / 1000)} 秒后续传重试第 ${attempt + 1} 次…`;
          emitTask(task);
          const deadline = Date.now() + waitMs;
          while (Date.now() < deadline && !task.cancelled) {
            await new Promise((resolve) => setTimeout(resolve, Math.min(200, Math.max(20, deadline - Date.now()))));
          }
        }
      }
    }
    throw lastError || new Error('下载失败');
  }

  function verifyAndFinalizeSkipCheck(dest) {
    const fd = fs.openSync(dest, 'r');
    try {
      const b = Buffer.alloc(4);
      fs.readSync(fd, b, 0, 4, 0);
      if (b.toString('ascii') !== 'GGUF') throw new Error('bad magic');
    } finally {
      fs.closeSync(fd);
    }
  }

  async function streamSingleFile(task, file, part, expected, baseUrl) {
    const s = getSettings();
    const existingPart = Math.max(0, listLocalFileStat(path.dirname(part), path.basename(part)));
    task.currentFile = path.basename(part).replace(/\.part$/, '');
    task.currentFileBytes = existingPart;
    task.currentFileTotal = expected || 0;

    // 若 .part 已等于预期大小，直接进入校验收尾
    if (expected > 0 && existingPart === expected) {
      task.currentFileBytes = existingPart;
      return;
    }

    checkDiskSpace(getModelsDir(), Math.max(0, (expected || 0) - existingPart));

    const url = `${baseUrl}/${task.repoId}/resolve/main/${encodeRepoFilePath(file.path)}`;
    const headers = {};
    if (expected > 0 || existingPart > 0) headers.Range = `bytes=${existingPart}-`;
    if (s.hfToken) headers.Authorization = `Bearer ${String(s.hfToken).trim()}`;

    const r = await requestFollow(
      url,
      { method: 'GET', headers, timeoutMs: 20000, proxyUrl: s.hfProxy || '', mirrorBase: baseUrl },
      5
    );

    task._activeRes = r.res;
    const abortIfCancelled = () => {
      try { r.res.destroy(); } catch { /* 忽略 */ }
      try { r.req.destroy(); } catch { /* 忽略 */ }
    };
    if (task.cancelled) {
      abortIfCancelled();
      throw Object.assign(new Error('下载已取消'), { cancelled: true });
    }

    if (r.statusCode === 416) {
      r.res.resume();
      task._activeRes = null;
      // 本地 .part 已不小于远端大小，交给上层校验
      task.currentFileBytes = expected || existingPart;
      return;
    }

    if (r.statusCode !== 200 && r.statusCode !== 206) {
      const errBody = await readStreamLimited(r.res, 2048).catch(() => Buffer.alloc(0));
      task._activeRes = null;
      const msg = errBody.length ? errBody.toString('utf8').slice(0, 160) : '';
      const err = new Error(`下载请求失败（HTTP ${r.statusCode}）${msg ? `：${msg.replace(/\s+/g, ' ')}` : ''}`);
      if (r.statusCode === 401 || r.statusCode === 403 || r.statusCode === 404) err.fatal = true;
      throw err;
    }

    let writeFlags = 'w';
    let startOffset = 0;
    let total = expected || 0;
    if (r.statusCode === 206) {
      const cr = r.headers['content-range']; // e.g. "bytes 100-999/1000"
      const m = cr && /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(String(cr));
      if (m) {
        startOffset = Number(m[1]);
        if (m[3] && m[3] !== '*') total = Number(m[3]);
      } else {
        startOffset = existingPart;
      }
      writeFlags = startOffset > 0 ? 'a' : 'w';
    } else {
      // 服务端忽略 Range 返回全量 200，从头覆盖写
      writeFlags = 'w';
      startOffset = 0;
      const cl = Number(r.headers['content-length']);
      if (cl > 0) total = cl;
    }

    task.currentFileBytes = startOffset;
    task.currentFileTotal = total;

    const writeStream = fs.createWriteStream(part, { flags: writeFlags, highWaterMark: 256 * 1024 });
    task._activeWrite = writeStream;

    let windowStart = Date.now();
    let windowBytes = 0;
    let lastSpeedTime = Date.now();
    let lastTotalLoaded = task.baseLoadedBytes;
    let lastEmit = 0;

    const counter = new stream.Transform({
      transform(chunk, _enc, callback) {
        if (task.cancelled) {
          callback(new Error('下载已取消'));
          return;
        }
        const len = chunk.length;
        task.currentFileBytes = (task.currentFileBytes || startOffset) + len;
        const totalLoaded = (task.fileCompletedBytes || 0) + task.currentFileBytes;
        task.loadedBytes = Math.max(task.loadedBytes || 0, totalLoaded);
        const now = Date.now();
        if (now - lastSpeedTime >= 400) {
          const dt = (now - lastSpeedTime) / 1000;
          const instSpeed = (totalLoaded - lastTotalLoaded) / Math.max(0.001, dt);
          task.speedBps = task.speedBps ? task.speedBps * 0.45 + instSpeed * 0.55 : instSpeed;
          lastSpeedTime = now;
          lastTotalLoaded = totalLoaded;
        }
        if (now - lastEmit >= 300) {
          lastEmit = now;
          emitTask(task);
        }
        windowBytes += len;
        void windowStart;
        void windowBytes;
        callback(null, chunk);
      }
    });

    try {
      await new Promise((resolve, reject) => {
        stream.pipeline(r.res, counter, writeStream, (err) => {
          if (err) {
            if (task.cancelled) reject(Object.assign(new Error('下载已取消'), { cancelled: true }));
            else reject(err);
          } else {
            resolve();
          }
        });
      });
    } finally {
      task._activeRes = null;
      task._activeWrite = null;
    }

    if (task.cancelled) throw Object.assign(new Error('下载已取消'), { cancelled: true });
    emitTask(task);
  }

  function startDownload({ repoId, files, preflight = true, force = false }) {
    if (!isValidRepoId(repoId)) throw new Error('模型仓库名格式不正确');
    const dir = getModelsDir();
    if (!dir || typeof dir !== 'string') throw new Error('尚未设置模型目录，请先在「模型」页面选择模型保存目录');
    const list = Array.isArray(files) ? files : [];
    if (!list.length) throw new Error('未选择要下载的模型文件');
    const normFiles = [];
    const seenBase = new Set();
    for (const item of list.slice(0, 64)) {
      const p = typeof item === 'string' ? item : item && item.path;
      if (!isSafeRepoFilePath(p)) throw new Error(`不安全的文件路径：${p}`);
      const b = path.basename(p);
      if (seenBase.has(b.toLowerCase())) throw new Error(`文件名重复冲突：${b}`);
      seenBase.add(b.toLowerCase());
      normFiles.push({ path: p, name: b, size: Number(item && item.size) || 0 });
    }

    fs.mkdirSync(dir, { recursive: true });
    // 防止同一仓库同一文件并发重复下载
    for (const t of tasks.values()) {
      if (t.status === 'running') {
        const overlap = t.files.some((tf) => normFiles.some((nf) => path.basename(nf.path).toLowerCase() === path.basename(tf.path).toLowerCase()));
        if (overlap) throw new Error('所选文件中已有正在下载的任务，请勿重复点击下载');
      }
    }

    // 初始磁盘空间检查（按未完成字节合计）
    let remainingBytes = 0;
    for (const f of normFiles) {
      const partSize = listLocalFileStat(dir, `${f.name}.part`);
      const finalSize = listLocalFileStat(dir, f.name);
      if (finalSize > 0 && (!f.size || finalSize === f.size)) continue;
      remainingBytes += Math.max(0, (f.size || 0) - Math.max(0, partSize));
    }
    checkDiskSpace(dir, remainingBytes);

    const totalBytes = normFiles.reduce((acc, f) => acc + (f.size || 0), 0);
    const task = {
      taskId: `hf_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      repoId,
      status: 'running',
      files: normFiles,
      fileIndex: 0,
      fileCount: normFiles.length,
      currentFile: '',
      currentFileBytes: 0,
      currentFileTotal: 0,
      totalBytes,
      fileCompletedBytes: 0,
      baseLoadedBytes: 0,
      loadedBytes: 0,
      speedBps: 0,
      message: '准备下载…',
      error: '',
      results: [],
      startedAt: Date.now(),
      finishedAt: 0,
      cancelled: false,
      preflight: !!preflight,
      force: !!force,
      preflightChecked: false
    };
    tasks.set(task.taskId, task);
    // 清理太老的已完成任务（最多保留 12 个）
    const all = Array.from(tasks.values());
    const finished = all.filter((t) => t.status !== 'running').sort((a, b) => a.startedAt - b.startedAt);
    while (finished.length > 12) {
      const old = finished.shift();
      tasks.delete(old.taskId);
    }

    pushLogSafe(`开始从 Hugging Face 下载模型文件：${repoId}（共 ${normFiles.length} 个文件，约 ${Doc.formatBytes(totalBytes)}）`, 'info');
    emitTask(task);
    setImmediate(() => runDownloadTask(task).catch((err) => {
      pushLogSafe(`下载任务异常：${err.message}`, 'error');
    }));

    return { ok: true, task: snapshotTask(task) };
  }

  function pushLogSafe(msg, level) {
    try {
      log(msg, level);
    } catch {
      /* 忽略 */
    }
  }

  async function runDownloadTask(task) {
    const bases = routeBases();
    const baseUrl = bases[0];
    const modelsDir = getModelsDir();
    try {
      for (let i = 0; i < task.files.length; i++) {
        if (task.cancelled) throw Object.assign(new Error('下载已取消'), { cancelled: true });
        task.fileIndex = i;
        const f = task.files[i];
        task.message = `正在下载第 ${i + 1}/${task.fileCount} 个文件：${path.basename(f.path)}`;

        // 下载前预检：主模型与 PLE 分包预检内部架构；mmproj 视觉配件与草稿包不做独立架构拦截
        const role = classifyGgufFile(task.repoId, f.path);
        if (task.preflight && !task.force && (role === 'main' || role === 'ple')) {
          task.message = `下载前预检中：检查「${path.basename(f.path)}」内部架构是否兼容…`;
          emitTask(task);
          try {
            const pf = await preflightRemoteFile({ repoId: task.repoId, filePath: f.path });
            task.preflightChecked = true;
            if (pf.checked && pf.isGguf && pf.architecture && pf.supported === false) {
              const err = new Error(`下载前预检已拦截：该文件内部模型架构是「${pf.architecture}」，当前 llama.cpp 不支持直接加载！已为你省下约 ${Doc.formatBytes(f.size)} 的无效下载。`);
              err.fatal = true;
              err.code = 'PREFLIGHT_UNSUPPORTED';
              pushLogSafe(err.message, 'warn');
              throw err;
            }
            if (pf.checked && pf.isGguf === false) {
              const err = new Error(`下载前预检失败：${pf.message}。已取消下载。`);
              err.fatal = true;
              throw err;
            }
            pushLogSafe(`预检通过：${path.basename(f.path)} 架构 ${pf.architecture || '未知'} 受支持`, 'info');
          } catch (err) {
            if (err && err.fatal) throw err;
            pushLogSafe(`预检网络未成功，继续按正常流程下载（完成后仍会校验 GGUF 头）：${err.message}`, 'warn');
          }
        }

        emitTask(task);
        const r = await downloadOneFileWithResume(task, f, baseUrl);
        const fname = path.basename(f.path);
        if (!task.results.some((x) => x.name === fname)) {
          task.results.push({ name: fname, size: r.size || 0, skipped: !!r.skipped });
        }
        task.fileCompletedBytes = (task.fileCompletedBytes || 0) + (r.size || f.size || 0);
        task.loadedBytes = task.fileCompletedBytes;
        onFileDownloaded(path.join(modelsDir, fname));
        task.currentFileBytes = 0;
        emitTask(task);
      }

      task.status = 'done';
      task.finishedAt = Date.now();
      task.speedBps = 0;
      task.currentFileBytes = 0;
      task.loadedBytes = task.totalBytes || task.fileCompletedBytes;
      task.message = `全部 ${task.results.length} 个文件已下载并校验通过，已放入模型目录`;
      pushLogSafe(`模型下载完成：${task.repoId}（${task.results.map((r) => r.name).join('、')}）`, 'ok');
      emitTask(task);
    } catch (err) {
      task.finishedAt = Date.now();
      task.speedBps = 0;
      if (task.cancelled || (err && err.cancelled)) {
        task.status = 'cancelled';
        task.message = '已取消下载（已下载的部分保留为 .part 断点文件，下次下载同一版本会自动续传）';
        pushLogSafe(`已取消模型下载：${task.repoId}`, 'warn');
      } else {
        task.status = 'error';
        const rawTaskErr = (err && err.message) || String(err);
        const sNow = getSettings();
        const pNow = String(sNow.hfProxy || '').trim();
        task.error = pNow && /timeout|超时|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|代理连接失败|代理请求超时|socket hang up/i.test(rawTaskErr)
          ? `无法通过代理 ${maskProxyUrl(pNow)} 下载（${rawTaskErr}）。请确认代理软件正在运行且端口正确，或在「网络与下载」中清空代理后重试。`
          : rawTaskErr;
        task.message = `下载失败：${task.error}`;
        pushLogSafe(`模型下载失败：${task.repoId} → ${task.error}`, 'error');
      }
      emitTask(task);
    } finally {
      task._activeRes = null;
      task._activeWrite = null;
      task.cancelled = false;
    }
  }

  function cancelDownload(taskId) {
    const t = tasks.get(String(taskId || ''));
    if (!t || t.status !== 'running') return { ok: false, message: '该下载任务已结束或不存在' };
    t.cancelled = true;
    t.message = '正在取消下载…';
    try {
      if (t._activeRes) t._activeRes.destroy();
    } catch { /* 忽略 */ }
    try {
      if (t._activeWrite) t._activeWrite.destroy();
    } catch { /* 忽略 */ }
    emitTask(t);
    return { ok: true };
  }

  function cancelAllDownloads() {
    for (const t of tasks.values()) {
      if (t.status === 'running') {
        t.cancelled = true;
        try { if (t._activeRes) t._activeRes.destroy(); } catch { /* 忽略 */ }
        try { if (t._activeWrite) t._activeWrite.destroy(); } catch { /* 忽略 */ }
      }
    }
  }

  /** 智能选模型推荐（供模型页「智能推荐」与模型选购师智能体共用） */
  async function recommendModels({ intent = '', limit = 6 } = {}) {
    const parsed = parseModelIntent(intent);
    const hw = getHardware() || null;
    const searchLimit = 30;

    let firstRes = await searchModels({ query: parsed.query, sort: parsed.sort, limit: searchLimit });
    let pool = firstRes.items;
    // 若带参数量组合结果太少，放宽参数量再查一次
    if (parsed.sizeB && pool.length < 6) {
      try {
        const relaxed = await searchModels({ query: parsed.query.replace(/\s*\d+(?:\.\d+)?B/i, '').trim() || parsed.family || parsed.query, sort: parsed.sort, limit: searchLimit });
        const map = new Map(pool.map((x) => [x.id, x]));
        for (const r of relaxed.items) if (!map.has(r.id)) map.set(r.id, r);
        pool = Array.from(map.values());
      } catch {
        /* 忽略二次检索失败 */
      }
    }
    // 若加了领域词（如 Coder）或组合词后结果仍然过少，回退到模型族系关键词，最后回退到全站热门 GGUF，避免推荐为空
    if (pool.length < 6) {
      const famWordMap = { qwen: 'Qwen', deepseek: 'DeepSeek', llama: 'Llama', gemma: 'Gemma', glm: 'GLM', mistral: 'Mistral', phi: 'Phi' };
      const famQ = parsed.family ? famWordMap[parsed.family] || parsed.family : '';
      const fallbacks = [];
      if (famQ && famQ.toLowerCase() !== String(parsed.query || '').trim().toLowerCase()) fallbacks.push(famQ);
      fallbacks.push(''); // 空搜索 = HF 热门 GGUF 列表
      for (const fq of fallbacks) {
        if (pool.length >= 6) break;
        try {
          const extra = await searchModels({ query: fq, sort: fq ? parsed.sort : 'downloads', limit: searchLimit });
          const map = new Map(pool.map((x) => [x.id, x]));
          for (const r of extra.items) if (!map.has(r.id)) map.set(r.id, r);
          pool = Array.from(map.values());
        } catch {
          /* 单次回退失败继续 */
        }
      }
    }

    const now = Date.now();
    const preferredAuthors = new Set(['qwen', 'unsloth', 'ggml-org', 'bartowski', 'lmstudio-community', 'deepseek-ai', 'meta-llama', 'google', 'microsoft', 'mistralai', 'nvidia', 'ibm-granite']);

    const scored = pool.map((m) => {
      let score = 0;
      const reasons = [];
      const dlScore = Math.log10((m.downloads || 0) + 10) * 10;
      const likeScore = Math.log10((m.likes || 0) + 1) * 9;
      score += dlScore + likeScore;
      if ((m.downloads || 0) >= 1000000) reasons.push(`下载量 ${(m.downloads / 1000000).toFixed(1)}M，社区验证充分`);
      else if ((m.downloads || 0) >= 50000) reasons.push(`下载量 ${(m.downloads / 10000).toFixed(1)} 万，使用广泛`);

      if (m.author && preferredAuthors.has(m.author.toLowerCase())) {
        score += 22;
        reasons.push(`${m.author} 官方/主流量化仓库，质量有保障`);
      }
      if (parsed.family && new RegExp(parsed.family, 'i').test(m.id)) {
        score += 18;
      } else if (parsed.family) {
        score -= 15;
      }
      if (parsed.sizeB && !parsed.smallPreferred) {
        const re = new RegExp(`(^|[-_/])${String(parsed.sizeB).replace('.', '\\.')}\\s*B([-_.]|$)`, 'i');
        if (re.test(m.name)) {
          score += 24;
          reasons.push(`匹配你要的 ${parsed.sizeB}B 参数规模`);
        } else {
          score -= 6;
        }
      } else if (parsed.smallPreferred) {
        const smallRe = /(?:^|[-_])(0\.[3-9]|[1-7])B([-_.]|$)/i.test(m.name);
        if (smallRe) {
          score += 20;
          reasons.push('小参数规模，显存占用低、响应快');
        }
      }

      if (m.lastModified) {
        const ageDays = (now - new Date(m.lastModified).getTime()) / 86400000;
        if (Number.isFinite(ageDays)) {
          if (ageDays <= 30) {
            score += 16;
            reasons.push('近 30 天内更新，很新');
          } else if (ageDays <= 120) {
            score += 7;
            reasons.push('近期保持更新');
          }
        }
      }
      if (m.gated) score -= 12;
      return { item: m, score, reasons: reasons.slice(0, 3) };
    });

    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, Math.max(1, Math.min(12, limit)));

    // 为前 4 名尽力拉取推荐量化的大小与显存适配度（失败不影响卡片展示）
    await Promise.all(
      top.slice(0, 4).map(async (entry) => {
        try {
          const detail = await getRepoDetail(entry.item.id);
          const rec = detail.groups.find((g) => g.role === 'main' && g.isRecommended) || detail.groups.find((g) => g.role === 'main');
          if (rec) {
            entry.topPick = {
              quant: rec.quant,
              totalBytes: rec.totalBytes,
              fitLabel: rec.fit.label,
              fitLevel: rec.fit.level,
              shardCount: rec.shardCount
            };
            if (rec.fit.level === 'easy') entry.reasons.push(`推荐 ${rec.quant} 版约 ${Doc.formatBytes(rec.totalBytes)}，适合你的显存`);
          }
          if (detail.repo.archHint) entry.archHint = detail.repo.archHint;
        } catch {
          /* 拉取文件大小失败不阻塞推荐列表 */
        }
      })
    );

    return {
      intent: String(intent || ''),
      parsedQuery: parsed.query,
      sort: parsed.sort,
      base: firstRes.base || lastUsedBase,
      hardware: hw
        ? { gpuName: hw.gpuName, vramTotalMiB: hw.vramTotalMiB, ramTotalBytes: hw.ramTotalBytes }
        : null,
      items: top.map((x) => ({
        id: x.item.id,
        likes: x.item.likes,
        downloads: x.item.downloads,
        lastModified: x.item.lastModified,
        tags: x.item.tags,
        archHint: x.archHint || '',
        reasons: x.reasons.length ? x.reasons : ['热度与口碑表现较好的 GGUF 模型仓库'],
        topPick: x.topPick || null
      }))
    };
  }

  return {
    testNetwork,
    searchModels,
    getRepoDetail,
    preflightRemoteFile,
    startDownload,
    cancelDownload,
    cancelAllDownloads,
    getActiveDownloads,
    recommendModels,
    getLastUsedBase: () => lastUsedBase || autoPreferredBase || routeBases()[0]
  };
}

module.exports = {
  createHfService,
  parseModelIntent,
  extractQuantTag,
  classifyGgufFile,
  assessFit,
  MIRROR_BASE,
  OFFICIAL_BASE
};
