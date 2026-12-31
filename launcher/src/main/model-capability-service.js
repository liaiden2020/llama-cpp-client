'use strict';

/**
 * Llama 启动台 · model-capability-service.js（v4.8.0 P8）
 *
 * 主进程侧模型工具调用能力服务：
 *   1. 静态：读取 GGUF 文件头里的 tokenizer.chat_template，判断是否声明工具调用语法（明确不支持 → unsupported）。
 *   2. 动态：对静态候选（或手动重新检测）向本地 llama 服务发 1 个带 tools 的极短非流式请求，
 *      看是否返回结构化 tool_calls 或按模板语法产出工具调用；失败/超时/无法解析/无调用 → unknown。
 *   3. 缓存：userData/model-capabilities.json，key = 模型文件路径 + size + mtime + 引擎版本（后端 id@版本）。
 *      服务未启动时不缓存（仅暂时 unknown + service-not-running，服务起来后可自动重测）。
 *
 * 纯 Node（不 require electron），依赖全部注入，便于隔离单测。
 */

const fs = require('node:fs');
const path = require('node:path');
const Doc = require('../shared/model-doctor');
const Cap = require('../shared/model-capabilities');
const EngineBackends = require('./engine-backends');

const CACHE_VERSION = 1;
const MAX_CACHE_ENTRIES = 200;
const DEFAULT_PROBE_TIMEOUT_MS = 15000;

function createModelCapabilityService(deps = {}) {
  const getUserDataDir = typeof deps.getUserDataDir === 'function' ? deps.getUserDataDir : () => require('node:os').tmpdir();
  const scanModels = typeof deps.scanModels === 'function' ? deps.scanModels : () => ({ groups: [] });
  const isServiceRunning = typeof deps.isServiceRunning === 'function' ? deps.isServiceRunning : () => false;
  const getBaseUrl = typeof deps.getBaseUrl === 'function' ? deps.getBaseUrl : () => '';
  const getEngineVersion = typeof deps.getEngineVersion === 'function' ? deps.getEngineVersion : () => '';
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : (...args) => fetch(...args);
  const probeTimeoutMs = Number.isFinite(deps.probeTimeoutMs) && deps.probeTimeoutMs > 0 ? deps.probeTimeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const readHeader = typeof deps.readHeader === 'function' ? deps.readHeader : (fp) => Doc.readGgufHeaderFile(fp);
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();

  let cacheLoaded = false;
  let cache = { version: CACHE_VERSION, entries: {} };
  const inflight = new Map(); // cacheKey -> Promise

  function cacheFile() {
    return path.join(getUserDataDir(), 'model-capabilities.json');
  }

  function loadCache() {
    if (cacheLoaded) return;
    cacheLoaded = true;
    try {
      const raw = fs.readFileSync(cacheFile(), 'utf8');
      const data = JSON.parse(raw);
      if (data && data.version === CACHE_VERSION && data.entries && typeof data.entries === 'object' && !Array.isArray(data.entries)) {
        cache = { version: CACHE_VERSION, entries: data.entries };
      }
    } catch {
      /* 首次运行或缓存损坏：忽略并重建 */
    }
  }

  function saveCache() {
    try {
      const keys = Object.keys(cache.entries);
      if (keys.length > MAX_CACHE_ENTRIES) {
        keys
          .sort((a, b) => Number(cache.entries[a] && cache.entries[a].updatedAt) - Number(cache.entries[b] && cache.entries[b].updatedAt))
          .slice(0, keys.length - MAX_CACHE_ENTRIES)
          .forEach((k) => delete cache.entries[k]);
      }
      const dir = getUserDataDir();
      fs.mkdirSync(dir, { recursive: true });
      const file = cacheFile();
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } catch {
      /* 缓存写入失败不影响判定结果 */
    }
  }

  function resolveModel(modelId) {
    const id = typeof modelId === 'string' ? modelId.trim() : '';
    if (!id) return null;
    let scan = null;
    try {
      scan = scanModels();
    } catch {
      scan = null;
    }
    const groups = scan && Array.isArray(scan.groups) ? scan.groups : [];
    const g = groups.find((x) => x && x.id === id) || groups.find((x) => x && (x.routerId === id || x.baseId === id || x.name === id));
    if (!g || !g.filePath) return null;
    let st = null;
    try {
      st = fs.statSync(g.filePath);
    } catch {
      return null;
    }
    if (!st.isFile()) return null;
    return {
      id: g.id || id,
      path: g.filePath,
      fileName: g.name || path.basename(g.filePath),
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs)
    };
  }

  function staticInfoFor(model) {
    let header = null;
    try {
      header = readHeader(model.path);
    } catch {
      header = null;
    }
    if (!header || !header.ok) {
      return {
        templateFound: false,
        templateTruncated: false,
        hasTools: false,
        family: 'unknown',
        signals: [],
        reason: 'header-unreadable'
      };
    }
    const extra = header.extra || {};
    return Cap.analyzeChatTemplate(typeof extra.chatTemplate === 'string' ? extra.chatTemplate : '', {
      truncated: !!extra.chatTemplateTruncated
    });
  }

  async function runDynamicProbe(model) {
    const base = String(getBaseUrl() || '').replace(/\/+$/, '');
    if (!base) {
      return { toolCalling: Cap.TOOL_CALLING.UNKNOWN, dynamic: { status: 'probe-error', reason: 'no-base-url', kind: '', toolName: '' } };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }, probeTimeoutMs);
    const t0 = now();
    try {
      const res = await fetchImpl(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Cap.buildProbeRequestBody(model.id)),
        signal: controller.signal
      });
      let json = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      const classified = Cap.classifyProbeResponse(res.status, json);
      return {
        toolCalling: classified.toolCalling,
        dynamic: { ...classified.dynamic, elapsedMs: Math.max(0, now() - t0) }
      };
    } catch (err) {
      const isTimeout = !!(err && (err.name === 'AbortError' || /abort|timeout/i.test(String(err.message || ''))));
      return {
        toolCalling: Cap.TOOL_CALLING.UNKNOWN,
        dynamic: {
          status: isTimeout ? 'probe-timeout' : 'probe-error',
          reason: isTimeout ? 'timeout' : String((err && err.message) || err).slice(0, 200),
          kind: '',
          toolName: '',
          elapsedMs: Math.max(0, now() - t0)
        }
      };
    } finally {
      clearTimeout(timer);
    }
  }

  function buildResult(model, toolCalling, staticInfo, dynamic, extra = {}) {
    const version = String(getEngineVersion() || '');
    return {
      ok: true,
      model: { ...model, engineVersion: version },
      toolCalling,
      cached: !!extra.cached,
      evidence: { static: staticInfo, dynamic },
      checkedAt: now()
    };
  }

  async function getCapabilities(payload = {}) {
    const { modelId, refresh } = payload && typeof payload === 'object' ? payload : {};
    if (!modelId || typeof modelId !== 'string' || !modelId.trim()) {
      return {
        ok: false,
        toolCalling: Cap.TOOL_CALLING.UNKNOWN,
        error: { code: 'MODEL_REQUIRED', message: '缺少模型 ID' }
      };
    }
    const model = resolveModel(modelId);
    if (!model) {
      return {
        ok: false,
        toolCalling: Cap.TOOL_CALLING.UNKNOWN,
        error: { code: 'MODEL_NOT_FOUND', message: '未找到该模型文件，请确认模型目录与模型 ID' }
      };
    }
    const staticInfo = staticInfoFor(model);
    const verdict = Cap.staticVerdict(staticInfo);

    // 静态明确不支持：无需动态探测，也不写缓存
    if (verdict === Cap.TOOL_CALLING.UNSUPPORTED) {
      return buildResult(model, Cap.TOOL_CALLING.UNSUPPORTED, staticInfo, { status: 'not-run', reason: 'static-unsupported', kind: '', toolName: '' });
    }
    // 模板缺失 / 截断 / 文件头不可读：无法静态判定 → unknown（只提供「检测 Agent 能力」重新检测）
    if (!staticInfo.hasTools) {
      return buildResult(model, Cap.TOOL_CALLING.UNKNOWN, staticInfo, { status: 'not-run', reason: staticInfo.reason || 'template-unavailable', kind: '', toolName: '' });
    }

    const engineVersion = String(getEngineVersion() || '');
    const engineTag = EngineBackends.engineCacheTag(engineVersion);
    const key = Cap.capabilityCacheKey(model, engineTag);
    loadCache();
    if (!refresh) {
      const hit = cache.entries[key];
      if (hit && hit.toolCalling && hit.evidence && hit.evidence.static) {
        return buildResult(model, hit.toolCalling, staticInfo, hit.evidence.dynamic || { status: 'cached', reason: '', kind: '', toolName: '' }, { cached: true });
      }
    }

    if (!isServiceRunning()) {
      return buildResult(model, Cap.TOOL_CALLING.UNKNOWN, staticInfo, {
        status: 'skipped',
        reason: 'service-not-running',
        kind: '',
        toolName: ''
      });
    }

    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
      const probed = await runDynamicProbe(model);
      const result = buildResult(model, probed.toolCalling, staticInfo, probed.dynamic);
      // 仅缓存「已完成探测」的结果：超时 / 网络错误属于瞬时失败，不写入缓存，下次可自动重测
      const transient = probed.dynamic && (probed.dynamic.status === 'probe-timeout' || probed.dynamic.status === 'probe-error');
      if (!transient) {
        loadCache();
        cache.entries[key] = {
          modelId: model.id,
          path: model.path,
          size: model.size,
          mtimeMs: model.mtimeMs,
          engineVersion,
          toolCalling: result.toolCalling,
          evidence: { static: staticInfo, dynamic: probed.dynamic },
          updatedAt: now()
        };
        saveCache();
      }
      return result;
    })();
    inflight.set(key, p);
    try {
      return await p;
    } finally {
      inflight.delete(key);
    }
  }

  return { getCapabilities, _cacheFile: cacheFile, _resolveModel: resolveModel };
}

module.exports = { createModelCapabilityService, CACHE_VERSION, DEFAULT_PROBE_TIMEOUT_MS };
