'use strict';

/**
 * Llama 启动台 v4.8.0 —— 共享 HTTP 客户端（主进程，纯 Node，无外部依赖）
 *
 * 合并自 engine-updater.js 的 requestOnce / openResponse / fetchJson 与
 * hf-service.js 的 rawHttpRequest / requestFollow / readStreamLimited。
 *
 * 传输能力（一处实现，两处复用）：
 *  - 直连 http/https
 *  - 代理：http 目标经绝对 URL 正向请求；https 目标经 HTTP(S) CONNECT 隧道 + 隧道内 TLS
 *  - 代理鉴权：Proxy-Authorization: Basic ...
 *  - 重定向跟随（301/302/303/307/308）：跨 host 剥离 Authorization；可选 mirrorBase 把跳回
 *    huggingface.co 的地址改回镜像站
 *  - 超时：套接字空闲超时（requestRaw）+ 可选响应体总时限（requestJson.totalTimeoutMs）
 *  - 响应体上限与 gzip/deflate/br 解压、JSON 解析
 *
 * 错误约定（低层统一用可判定字段，由调用方适配各自历史文案）：
 *  - { code: 'INVALID_URL' | 'UNSUPPORTED_PROTOCOL' | 'PROXY_INVALID'(reason,raw) }
 *  - { code: 'PROXY_TUNNEL_FAILED'(statusCode,statusLine) }
 *  - { code: 'ETIMEDOUT', stage: 'target' | 'proxy-connect' | 'proxy-forward' | 'body' }
 *  - { code: 'TOO_MANY_REDIRECTS' | 'TOO_LARGE' | 'BAD_JSON' | 'HTTP_ERROR' | 'NETWORK' }
 *  - 其余为 Node 原生系统错误（ECONNREFUSED / ECONNRESET / ...），保留原始 code
 */

const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const zlib = require('node:zlib');
const { parseProxyDetailed } = require('./proxy-resolver');

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_MAX_HOPS = 5;
const DEFAULT_MAX_JSON_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_DECODED_JSON_BYTES = 16 * 1024 * 1024;

function codedError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  return err;
}

/**
 * 发起单次 HTTP(S) 请求，响应头到达即 resolve，不消费响应流。
 * opts: { method='GET', headers={}, timeoutMs, proxyUrl='', userAgent='',
 *         invalidProxy='direct'|'error' }
 * 返回 { statusCode, headers, res, req }
 */
function requestRaw(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(urlStr);
    } catch {
      reject(codedError('INVALID_URL', `无效的地址：${urlStr}`));
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      reject(codedError('UNSUPPORTED_PROTOCOL', `不支持的协议：${u.protocol}`));
      return;
    }
    const method = opts.method || 'GET';
    const timeoutMs = Math.max(1, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS);
    const headers = {};
    let hasHost = false;
    let hasUa = false;
    for (const k of Object.keys(opts.headers || {})) {
      headers[k] = opts.headers[k];
      const low = k.toLowerCase();
      if (low === 'host') hasHost = true;
      if (low === 'user-agent') hasUa = true;
    }
    if (!hasHost) headers.Host = u.host;
    if (!hasUa && opts.userAgent) headers['User-Agent'] = opts.userAgent;

    let proxy = null;
    const proxyRaw = String(opts.proxyUrl || '').trim();
    if (proxyRaw) {
      const pd = parseProxyDetailed(proxyRaw);
      if (!pd.ok) {
        if (opts.invalidProxy === 'error') {
          reject(codedError('PROXY_INVALID', `代理地址格式无效：${proxyRaw}`, { reason: pd.reason, raw: proxyRaw }));
          return;
        }
        proxy = null;
      } else {
        proxy = pd.proxy;
      }
    }

    const isHttps = u.protocol === 'https:';
    const targetLib = isHttps ? https : http;
    const host = u.hostname;
    const port = Number(u.port) || (isHttps ? 443 : 80);
    const targetPath = (u.pathname || '/') + (u.search || '');

    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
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
      resolve({ statusCode: res.statusCode || 0, headers: res.headers || {}, res, req });
    };
    const timeoutError = (stage) => codedError('ETIMEDOUT', `请求超时（${Math.round(timeoutMs / 1000)} 秒无响应）`, { stage });
    const armTimeout = (req, stage) => {
      req.setTimeout(timeoutMs, () => {
        const err = timeoutError(stage);
        try {
          req.destroy(err);
        } catch {
          fail(err);
        }
      });
      req.on('error', (e) => fail(e));
    };

    try {
      if (!proxy) {
        const req = targetLib.request(
          { protocol: u.protocol, hostname: host, port, path: targetPath, method, headers },
          (res) => succeed(res, req)
        );
        armTimeout(req, 'target');
        req.end();
        return;
      }
      const pLib = proxy.protocol === 'https:' ? https : http;
      if (!isHttps) {
        // http 目标经正向代理：请求行使用绝对 URL，并带 Host / Proxy-Authorization
        const viaHeaders = Object.assign({}, headers, { Host: u.host });
        if (proxy.authHeader) viaHeaders['Proxy-Authorization'] = proxy.authHeader;
        const req = pLib.request(
          { protocol: proxy.protocol, hostname: proxy.host, port: proxy.port, path: urlStr, method, headers: viaHeaders },
          (res) => succeed(res, req)
        );
        armTimeout(req, 'proxy-forward');
        req.end();
        return;
      }
      // https 目标：先 CONNECT 建隧道，再在隧道内做 TLS 握手
      const connectHeaders = { Host: `${host}:${port}` };
      if (proxy.authHeader) connectHeaders['Proxy-Authorization'] = proxy.authHeader;
      const connectReq = pLib.request({
        protocol: proxy.protocol,
        hostname: proxy.host,
        port: proxy.port,
        method: 'CONNECT',
        path: `${host}:${port}`,
        headers: connectHeaders
      });
      connectReq.setTimeout(timeoutMs, () => {
        const err = timeoutError('proxy-connect');
        try {
          connectReq.destroy(err);
        } catch {
          fail(err);
        }
      });
      connectReq.on('error', (e) => fail(e));
      connectReq.on('connect', (cres, socket, head) => {
        if (cres.statusCode !== 200) {
          const statusLine = `HTTP/${cres.httpVersion || '1.1'} ${cres.statusCode}${cres.statusMessage ? ` ${cres.statusMessage}` : ''}`;
          try {
            socket.destroy();
          } catch {
            /* 忽略 */
          }
          fail(codedError('PROXY_TUNNEL_FAILED', `代理连接失败（HTTP ${cres.statusCode}）`, { statusCode: cres.statusCode, statusLine }));
          return;
        }
        if (head && head.length) {
          try {
            socket.unshift(head);
          } catch {
            /* 忽略 */
          }
        }
        let req2;
        try {
          req2 = https.request(
            {
              host,
              port,
              path: targetPath,
              method,
              headers: Object.assign({}, headers, { Host: u.host }),
              agent: false,
              createConnection: () => tls.connect({ socket, servername: host })
            },
            (res2) => succeed(res2, req2)
          );
        } catch (e) {
          try {
            socket.destroy();
          } catch {
            /* 忽略 */
          }
          fail(e);
          return;
        }
        armTimeout(req2, 'target');
        req2.end();
      });
      connectReq.end();
    } catch (e) {
      fail(e);
    }
  });
}

/**
 * 跟随 301/302/303/307/308 重定向，返回最终响应流（不消费正文）。
 * opts 同 requestRaw，另支持：
 *  - stripAuthOnCrossHost=true：重定向到不同 host 时剥离 Authorization
 *  - mirrorBase：把跳回 huggingface.co 的地址改写为该镜像 base（hf 镜像线路专用）
 * 返回 { statusCode, headers, res, req, finalUrl }
 */
async function openResponse(urlStr, opts = {}, maxHops = DEFAULT_MAX_HOPS) {
  const hops = Number.isFinite(Number(maxHops)) ? Math.max(0, Number(maxHops)) : DEFAULT_MAX_HOPS;
  let current = urlStr;
  let initialHost = '';
  try {
    initialHost = new URL(urlStr).hostname;
  } catch {
    /* 交给 requestRaw 报 INVALID_URL */
  }
  for (let hop = 0; hop <= hops; hop++) {
    const headers = Object.assign({}, opts.headers || {});
    if (opts.stripAuthOnCrossHost !== false) {
      let curHost = '';
      try {
        curHost = new URL(current).hostname;
      } catch {
        /* 忽略 */
      }
      if (curHost && curHost !== initialHost) {
        for (const k of Object.keys(headers)) {
          if (k.toLowerCase() === 'authorization') delete headers[k];
        }
      }
    }
    const r = await requestRaw(current, Object.assign({}, opts, { headers }));
    const code = r.statusCode || 0;
    if (REDIRECT_STATUS.has(code) && r.headers && r.headers.location) {
      try {
        r.res.resume();
      } catch {
        /* 忽略 */
      }
      try {
        r.res.destroy();
      } catch {
        /* 忽略 */
      }
      let next = new URL(r.headers.location, current).toString();
      if (opts.mirrorBase) {
        try {
          const nu = new URL(next);
          if (nu.hostname === 'huggingface.co') {
            const mb = new URL(opts.mirrorBase);
            nu.protocol = mb.protocol;
            nu.host = mb.host;
            next = nu.toString();
          }
        } catch {
          /* 忽略 */
        }
      }
      current = next;
      continue;
    }
    return Object.assign({}, r, { finalUrl: current });
  }
  throw codedError('TOO_MANY_REDIRECTS', `重定向次数过多（超过 ${hops} 次）`);
}

/**
 * 读取响应体（最多 maxBytes 字节）。行为兼容 hf 旧 readStreamLimited：
 *  - 达到上限立即停止并返回已读部分
 *  - 正常 end / close 都 resolve；流错误时已有数据则返回已读部分，否则 reject
 */
function readBodyLimited(res, maxBytes) {
  const limit = Math.max(0, Number(maxBytes) || 0);
  const chunks = [];
  let total = 0;
  return new Promise((resolve, reject) => {
    res.on('data', (c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      if (total < limit) {
        const slice = buf.length > limit - total ? buf.subarray(0, limit - total) : buf;
        chunks.push(slice);
        total += slice.length;
      }
      if (total >= limit) {
        try {
          res.destroy();
        } catch {
          /* 忽略 */
        }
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

/** 带总时限与大小上限的响应体读取（updater 语义：超时/中断给出结构化错误） */
async function readWithDeadline(res, deadlineMs, maxBytes) {
  let timedOut = false;
  let timer = null;
  const chunks = [];
  let total = 0;
  if (deadlineMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        res.destroy(codedError('ETIMEDOUT', '请求超时'));
      } catch {
        /* 忽略 */
      }
    }, deadlineMs);
  }
  try {
    for await (const chunk of res) {
      total += chunk.length;
      if (total > maxBytes) {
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
    if (timedOut) throw codedError('ETIMEDOUT', '请求超时，请检查网络或代理后重试', { stage: 'body' });
    if (e && e.code === 'TOO_LARGE') throw e;
    if (e && (e.code === 'ETIMEDOUT' || e.code === 'ECONNRESET' || e.code === 'ERR_STREAM_PREMATURE_CLOSE')) {
      throw codedError('ETIMEDOUT', '请求超时或连接中断，请检查网络或代理后重试', { stage: 'body' });
    }
    throw codedError((e && e.code) || 'NETWORK', `读取响应失败：${(e && e.message) || e}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return Buffer.concat(chunks);
}

/**
 * 请求并读取 JSON/文本响应。
 * opts:
 *  - url, proxyUrl, timeoutMs（套接字空闲超时，默认 20s）
 *  - totalTimeoutMs（可选，响应头之后正文的总时限；updater 使用，hf 不使用）
 *  - headers, userAgent, what='请求', invalidProxy='direct'|'error'
 *  - maxBytes（压缩后上限 8MB）, maxDecodedBytes（解压后上限 16MB）
 *  - mirrorBase, maxHops=5, stripAuthOnCrossHost=true
 *  - allowHttpError=false：false 时非 200 状态交由 statusError(status, text, what) 抛错
 *    （缺省抛 HTTP_ERROR）；true 时原样返回，由调用方按 statusCode 处理
 *  - strictJson=true：true 时 JSON 解析失败抛 BAD_JSON；false 时返回 hasJson=false
 * 返回 { statusCode, headers, buf, text, json, hasJson, finalUrl }
 */
async function requestJson(opts = {}) {
  const url = opts.url;
  const timeoutMs = Math.max(1, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS);
  const totalTimeoutMs = Math.max(0, Number(opts.totalTimeoutMs) || 0);
  const maxBytes = Math.max(1, Number(opts.maxBytes) || DEFAULT_MAX_JSON_BYTES);
  const maxDecodedBytes = Math.max(1, Number(opts.maxDecodedBytes) || DEFAULT_MAX_DECODED_JSON_BYTES);
  const maxHops = opts.maxHops === undefined ? DEFAULT_MAX_HOPS : opts.maxHops;
  const { res, finalUrl } = await openResponse(
    url,
    {
      method: opts.method || 'GET',
      headers: opts.headers || {},
      timeoutMs,
      proxyUrl: opts.proxyUrl || '',
      userAgent: opts.userAgent || '',
      invalidProxy: opts.invalidProxy === 'error' ? 'error' : 'direct',
      mirrorBase: opts.mirrorBase || '',
      stripAuthOnCrossHost: opts.stripAuthOnCrossHost !== false
    },
    maxHops
  );

  let buf;
  if (totalTimeoutMs > 0) buf = await readWithDeadline(res, totalTimeoutMs, maxBytes);
  else buf = await readBodyLimited(res, maxBytes);

  const enc = String((res.headers && res.headers['content-encoding']) || '').toLowerCase();
  let decoded = buf;
  try {
    if (enc === 'gzip' || enc === 'x-gzip') decoded = zlib.gunzipSync(buf);
    else if (enc === 'deflate') {
      try {
        decoded = zlib.inflateSync(buf);
      } catch {
        decoded = zlib.inflateRawSync(buf);
      }
    } else if (enc === 'br') decoded = zlib.brotliDecompressSync(buf);
  } catch {
    throw codedError('BAD_JSON', '无法解压服务返回的数据');
  }
  if (decoded.length > maxDecodedBytes) throw codedError('TOO_LARGE', '响应数据过大');

  const text = decoded.toString('utf8');
  const statusCode = res.statusCode || 0;
  const what = opts.what || '请求';
  if (opts.allowHttpError !== true && statusCode !== 200) {
    if (typeof opts.statusError === 'function') throw opts.statusError(statusCode, text, what);
    const err = codedError('HTTP_ERROR', `${what}失败（HTTP ${statusCode}）`);
    err.status = statusCode;
    throw err;
  }
  let json = null;
  let hasJson = false;
  try {
    json = JSON.parse(text);
    hasJson = true;
  } catch {
    if (opts.strictJson !== false) throw codedError('BAD_JSON', '服务返回了无法解析的数据');
  }
  return { statusCode, headers: (res && res.headers) || {}, buf: decoded, text, json, hasJson, finalUrl };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_HOPS,
  DEFAULT_MAX_JSON_BYTES,
  DEFAULT_MAX_DECODED_JSON_BYTES,
  codedError,
  requestRaw,
  openResponse,
  readBodyLimited,
  requestJson
};
