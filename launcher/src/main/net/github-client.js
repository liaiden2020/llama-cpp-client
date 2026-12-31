'use strict';

/**
 * Llama 启动台 v4.8.0 —— GitHub API 客户端（主进程，纯 Node，无外部依赖）
 *
 * 从 engine-updater.js 抽出的 fetchJson / fetchJsonSmart / httpStatusError：
 *  - 统一走 net/http-client.requestJson（gzip 解压、总超时、响应体上限、自动重定向）
 *  - GitHub 状态码映射为结构化错误（RATE_LIMITED / NOT_FOUND / FORBIDDEN / UPSTREAM / HTTP_ERROR）
 *  - 自动检测到的系统代理不可用时，记录日志并回退直连重试（手动代理失败不回退）
 *
 * 返回的 json 直接是响应体解析结果；调用方可按需传入 timeoutMs / what / headers。
 */

const httpClient = require('./http-client');
const { maskProxyUrl, isProxyNetFailure } = require('./proxy-resolver');

const GITHUB_JSON_HEADERS = Object.freeze({
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28'
});

const DEFAULT_USER_AGENT = 'LlamaLauncher-Updater/3.7';
const DEFAULT_TIMEOUT_MS = 20000;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_JSON_DECODED_BYTES = 16 * 1024 * 1024;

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

/** 默认的传输层错误适配（与引擎更新中心既有文案一致；可由调用方注入覆盖） */
function adaptGithubNetError(e) {
  if (!e) return httpClient.codedError('NETWORK', '网络请求失败');
  if (e.code === 'ETIMEDOUT' && e.stage) {
    if (e.stage === 'target') return httpClient.codedError('ETIMEDOUT', '连接超时');
    if (e.stage === 'proxy-connect' || e.stage === 'proxy-forward') return httpClient.codedError('ETIMEDOUT', '连接代理超时');
    return e; // body 阶段：http-client 已给出结构化文案，保留原错误
  }
  if (e.code === 'PROXY_TUNNEL_FAILED') return new Error(`代理连接失败（HTTP ${e.statusCode}）`);
  return mapNetError(e);
}

/** GitHub 非 200 响应 → 结构化错误（限流 / 404 / 拒绝访问 / 5xx / 其他） */
function githubStatusError(status, bodyText, what) {
  const body = String(bodyText || '');
  let err;
  if (status === 403 && /rate limit/i.test(body)) err = httpClient.codedError('RATE_LIMITED', `${what}失败：GitHub 接口触发限流（HTTP 403），请稍后再试`);
  else if (status === 429) err = httpClient.codedError('RATE_LIMITED', `${what}失败：请求过于频繁（HTTP 429），请稍后再试`);
  else if (status === 404) err = httpClient.codedError('NOT_FOUND', `${what}失败：资源不存在（HTTP 404）`);
  else if (status === 403) err = httpClient.codedError('FORBIDDEN', `${what}失败：GitHub 拒绝访问（HTTP 403）`);
  else if (status >= 500) err = httpClient.codedError('UPSTREAM', `${what}失败：服务端异常（HTTP ${status}）`);
  else err = httpClient.codedError('HTTP_ERROR', `${what}失败（HTTP ${status}）`);
  err.status = status;
  return err;
}

function resolveBase(apiBase) {
  const raw = typeof apiBase === 'function' ? apiBase() : apiBase;
  return String(raw || 'https://api.github.com').replace(/\/+$/, '');
}

function resolveSelection(getProxySelection) {
  let sel = null;
  try {
    sel = typeof getProxySelection === 'function' ? getProxySelection() : getProxySelection;
  } catch {
    sel = null;
  }
  if (!sel) return { url: '', source: 'none' };
  if (typeof sel === 'string') return { url: sel, source: 'manual' };
  return { url: String(sel.url || ''), source: String(sel.source || (sel.url ? 'manual' : 'none')) };
}

/**
 * 创建 GitHub 客户端。
 * deps:
 *  - apiBase: string | () => string（默认 https://api.github.com）
 *  - getProxySelection: () => { url, source: 'system'|'manual'|'none' }
 *  - log: (msg, level?) => void
 *  - logPrefix: string（默认 ''）
 *  - userAgent: string
 *  - adaptError: (err) => Error（默认 adaptGithubNetError）
 *  - maxBytes / maxDecodedBytes
 */
function createGithubClient(deps = {}) {
  const getApiBase = deps.apiBase || 'https://api.github.com';
  const getProxySelection = deps.getProxySelection || (() => ({ url: '', source: 'none' }));
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const logPrefix = deps.logPrefix === undefined ? '' : String(deps.logPrefix);
  const userAgent = deps.userAgent || DEFAULT_USER_AGENT;
  const adaptError = typeof deps.adaptError === 'function' ? deps.adaptError : adaptGithubNetError;
  const maxBytes = deps.maxBytes || MAX_JSON_BYTES;
  const maxDecodedBytes = deps.maxDecodedBytes || MAX_JSON_DECODED_BYTES;

  async function requestJson(url, opts = {}) {
    const timeoutMs = Math.max(1, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS);
    const what = opts.what || '请求';
    const headers = Object.assign({ 'Accept-Encoding': 'gzip, deflate' }, GITHUB_JSON_HEADERS, opts.headers || {});
    const doFetch = async (proxyUrl) => {
      try {
        const r = await httpClient.requestJson({
          url,
          proxyUrl,
          timeoutMs,
          totalTimeoutMs: timeoutMs,
          headers,
          userAgent,
          what,
          statusError: githubStatusError,
          invalidProxy: 'direct',
          maxBytes,
          maxDecodedBytes
        });
        return r.json;
      } catch (e) {
        throw adaptError(e);
      }
    };
    const sel = resolveSelection(getProxySelection);
    try {
      return await doFetch(sel.url);
    } catch (e) {
      if (sel.source !== 'system' || !sel.url || !isProxyNetFailure(e)) throw e;
      const reason = (e && e.code) || e;
      log(`${logPrefix ? `${logPrefix} ` : ''}自动检测到的系统代理 ${maskProxyUrl(sel.url)} 不可用（${reason}），已回退直连重试`, 'warn');
      return doFetch('');
    }
  }

  async function fetchReleases(repo, opts = {}) {
    const perPage = Math.max(1, Number(opts.perPage) || 30);
    const url = `${resolveBase(getApiBase)}/repos/${repo}/releases?per_page=${perPage}`;
    return requestJson(url, opts);
  }

  async function fetchLatestRelease(repo, opts = {}) {
    const url = `${resolveBase(getApiBase)}/repos/${repo}/releases/latest`;
    return requestJson(url, opts);
  }

  return {
    requestJson,
    fetchReleases,
    fetchLatestRelease,
    githubStatusError,
    adaptGithubNetError
  };
}

module.exports = {
  GITHUB_JSON_HEADERS,
  DEFAULT_USER_AGENT,
  DEFAULT_TIMEOUT_MS,
  MAX_JSON_BYTES,
  MAX_JSON_DECODED_BYTES,
  mapNetError,
  adaptGithubNetError,
  githubStatusError,
  createGithubClient
};
