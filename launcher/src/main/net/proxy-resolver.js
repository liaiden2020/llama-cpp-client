'use strict';

/**
 * Llama 启动台 v4.8.0 —— 统一代理解析（主进程，纯 Node，无外部依赖）
 *
 * 合并自：
 *  - 旧 system-proxy.js（Windows 注册表 / 环境变量系统代理探测）
 *  - engine-updater.js 的 parseProxy / maskProxyUrl / proxySelection
 *  - hf-service.js 内联的代理 URL 解析与 maskProxyUrl 副本
 *
 * 约定：
 *  - 仅支持 http/https 代理（与下载器能力一致），SOCKS / PAC 不做推断
 *  - 手动填写优先：settings.netProxy > settings.hfProxy（旧键兼容）> 系统代理探测 > 直连
 *  - 任何探测失败都静默回退，不抛错阻塞网络流程
 */

const path = require('node:path');
const { execFileSync } = require('node:child_process');

const INTERNET_SETTINGS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const DEFAULT_CACHE_TTL_MS = 5000;

let cache = { key: '', at: 0, value: '' };

/** 规范化代理地址为 http(s)://host:port；无法识别或非 http(s) 协议时返回空串 */
function normalizeProxyUrl(raw) {
  let s = String(raw == null ? '' : raw).trim().replace(/^["']+|["']+$/g, '');
  if (!s) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (!u.hostname) return '';
    const auth = u.username
      ? `${encodeURIComponent(decodeURIComponent(u.username))}${u.password ? `:${encodeURIComponent(decodeURIComponent(u.password))}` : ''}@`
      : '';
    const port = u.port ? `:${u.port}` : '';
    return `${u.protocol}//${auth}${u.hostname}${port}`;
  } catch {
    return '';
  }
}

/**
 * 解析 Windows ProxyServer 值：
 *  - 单值："127.0.0.1:7892" 或 "http://127.0.0.1:7892"
 *  - 分协议："http=127.0.0.1:7890;https=127.0.0.1:7892;socks=127.0.0.1:7891"
 * 优先选 https，其次 http；只有 socks 时返回空串（下载器不支持 SOCKS）。
 */
function parseWindowsProxyServer(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (/^[a-z][a-z0-9+.-]*=/i.test(s) || s.includes('=')) {
    const map = {};
    for (const part of s.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      map[part.slice(0, idx).trim().toLowerCase()] = part.slice(idx + 1).trim();
    }
    return normalizeProxyUrl(map.https || map.http || '');
  }
  return normalizeProxyUrl(s);
}

/** 解析 `reg query` 文本输出；未启用或没有 ProxyServer 时返回空串 */
function parseRegQueryOutput(text) {
  const out = String(text || '');
  const enableM = /ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i.exec(out);
  if (!enableM || Number(enableM[1]) === 0) return '';
  const serverM = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
  if (!serverM) return '';
  return parseWindowsProxyServer(serverM[1]);
}

function detectEnvProxy(env = process.env) {
  const raw = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '';
  return normalizeProxyUrl(raw);
}

function readWindowsRegistryProxy(timeoutMs) {
  const windir = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const regExe = path.join(windir, 'System32', 'reg.exe');
  const out = execFileSync(regExe, ['query', INTERNET_SETTINGS_KEY], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'ignore']
  });
  return parseRegQueryOutput(out);
}

/**
 * 探测当前系统代理。任何失败都静默返回空串，不阻塞更新流程。
 * opts.registryText 可注入注册表文本用于单测；opts.noCache 跳过缓存。
 */
function detectSystemProxy(opts = {}) {
  const platform = opts.platform || process.platform;
  const ttl = opts.cacheTtlMs === undefined ? DEFAULT_CACHE_TTL_MS : Math.max(0, Number(opts.cacheTtlMs) || 0);
  const env = opts.env || process.env;
  const key = `${platform}|${env.HTTPS_PROXY || env.https_proxy || ''}|${env.HTTP_PROXY || env.http_proxy || ''}|${env.ALL_PROXY || env.all_proxy || ''}`;
  const now = Date.now();
  if (opts.noCache !== true && ttl > 0 && cache.key === key && now - cache.at < ttl) return cache.value;

  let value = '';
  try {
    if (platform === 'win32') {
      if (opts.registryText !== undefined) {
        value = parseRegQueryOutput(opts.registryText);
      } else {
        value = readWindowsRegistryProxy(Math.max(200, Number(opts.timeoutMs) || 1500));
      }
    }
  } catch {
    value = '';
  }
  if (!value) value = detectEnvProxy(env);

  cache = { key, at: now, value };
  return value;
}

function clearSystemProxyCache() {
  cache = { key: '', at: 0, value: '' };
}

/** 打印/日志用：隐藏代理密码 */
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

/**
 * 解析代理 URL 为连接参数。区分失败原因，便于调用方给出各自历史文案：
 *  - { ok: true, proxy: null }                 未配置代理
 *  - { ok: true, proxy: { protocol, host, port, authHeader } }
 *  - { ok: false, reason: 'format' | 'protocol', raw }
 */
function parseProxyDetailed(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { ok: true, proxy: null };
  let u;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`);
  } catch {
    return { ok: false, reason: 'format', raw: s };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: 'protocol', raw: s };
  if (!u.hostname) return { ok: false, reason: 'format', raw: s };
  const protocol = u.protocol;
  const port = Number(u.port) || (protocol === 'https:' ? 443 : 80);
  let authHeader = '';
  if (u.username || u.password) {
    let user = '';
    let pass = '';
    try {
      user = decodeURIComponent(u.username || '');
      pass = decodeURIComponent(u.password || '');
    } catch {
      return { ok: false, reason: 'format', raw: s };
    }
    authHeader = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  }
  return { ok: true, proxy: { protocol, host: u.hostname, port, authHeader } };
}

/** 兼容旧 parseProxy 形状：失败/未配置返回 null */
function parseProxy(raw) {
  const r = parseProxyDetailed(raw);
  return r.ok ? r.proxy : null;
}

/**
 * 统一代理选择：手动填写（netProxy，其次旧键 hfProxy） > 注入的系统代理探测 > 直连。
 * opts.detectSystemProxy 缺省时不探测（保持与服务/测试的既有默认一致）。
 */
function resolveProxySelection(settings, opts = {}) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const explicit = s.netProxy !== undefined && s.netProxy !== null
    ? String(s.netProxy || '').trim()
    : String(s.hfProxy || '').trim();
  if (explicit) return { url: explicit, source: 'manual' };
  let auto = '';
  try {
    auto = typeof opts.detectSystemProxy === 'function' ? String(opts.detectSystemProxy() || '').trim() : '';
  } catch {
    auto = '';
  }
  return auto ? { url: auto, source: 'system' } : { url: '', source: 'none' };
}

/** 只要代理 URL 字符串的便捷入口 */
function resolveProxy(settings, opts = {}) {
  return resolveProxySelection(settings, opts).url;
}

/** 网络错误是否属于“代理/连接类”可回退错误 */
function isProxyNetFailure(err) {
  const code = String((err && err.code) || '');
  const msg = String((err && err.message) || err || '');
  return /ECONNREFUSED|ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|EHOSTUNREACH|ENETUNREACH|代理连接失败|连接代理超时|socket hang up/i.test(`${code} ${msg}`);
}

module.exports = {
  INTERNET_SETTINGS_KEY,
  DEFAULT_CACHE_TTL_MS,
  normalizeProxyUrl,
  parseWindowsProxyServer,
  parseRegQueryOutput,
  detectEnvProxy,
  detectSystemProxy,
  clearSystemProxyCache,
  maskProxyUrl,
  parseProxy,
  parseProxyDetailed,
  resolveProxySelection,
  resolveProxy,
  isProxyNetFailure
};
