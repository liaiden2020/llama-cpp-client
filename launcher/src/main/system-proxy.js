'use strict';

/**
 * Llama 启动台 v4.6.1 —— 系统代理探测（主进程模块，纯 Node）
 *
 * 背景：Windows 上 Clash / v2ray / Mihomo 等本地代理软件通常只设置系统代理
 * （注册表 HKCU\...\Internet Settings 的 ProxyEnable + ProxyServer），Node 的
 * https 模块不会自动读取它，导致应用内检查更新与下载直连 GitHub 超时或极慢。
 *
 * 策略：
 *  - 用户在设置中手动填写了代理时，由调用方优先使用手填值（本模块不参与）
 *  - 未手填时，Windows 读取系统代理；读取不到时再回退常见环境变量
 *  - 仅支持 http/https 代理（与下载器能力一致），SOCKS 或 PAC 脚本不做推断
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

module.exports = {
  INTERNET_SETTINGS_KEY,
  normalizeProxyUrl,
  parseWindowsProxyServer,
  parseRegQueryOutput,
  detectEnvProxy,
  detectSystemProxy,
  clearSystemProxyCache
};