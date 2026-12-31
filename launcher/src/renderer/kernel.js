(() => {
  'use strict';
  /**
   * v4.8.0 P4 渲染层 kernel（无打包器 / 经典 <script> / 零依赖）。
   * 唯一全局命名空间 window.LT：
   *   - registerFeature(name, initFn)：特性切片在自身脚本加载时登记；app.js 末尾调用 LT.start(ctx)
   *     按加载顺序初始化，initFn 返回值（对象，函数成员自动注册为 `<name>.<fn>` 命令）；
   *   - feature(name) / call(name, ...args) / command(name, fn)：跨切片只通过命令协作；
   *   - store：分片键值状态（get/set/update/subscribe），用于跨切片共享状态；
   *   - bus：事件总线（on/off/once/emit）；
   *   - dom：$ / $$ / on / setText / setHidden / toggleClass；
   *   - util：与业务无关的小工具（fmtSpeed 等）。
   * 注意：必须在所有 features/*.js 与 app.js 之前加载；本文件不依赖 window.launcher。
   */
  const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

  // ---------- store ----------
  const state = new Map();
  const subscribers = new Map();
  const store = {
    get(key, fallback) {
      return state.has(key) ? state.get(key) : fallback;
    },
    has(key) {
      return state.has(key);
    },
    set(key, value) {
      if (state.has(key) && Object.is(state.get(key), value)) return value;
      state.set(key, value);
      const list = subscribers.get(key);
      if (list) {
        for (const fn of Array.from(list)) {
          try {
            fn(value, key);
          } catch (err) {
            console.error('[LT.store] subscriber failed:', key, err);
          }
        }
      }
      return value;
    },
    update(key, updater) {
      const next = typeof updater === 'function' ? updater(state.get(key)) : updater;
      return store.set(key, next);
    },
    subscribe(key, fn, opts) {
      if (typeof fn !== 'function') return () => {};
      if (!subscribers.has(key)) subscribers.set(key, new Set());
      subscribers.get(key).add(fn);
      if (opts && opts.immediate) {
        try {
          fn(state.get(key), key);
        } catch (err) {
          console.error('[LT.store] immediate subscriber failed:', key, err);
        }
      }
      return () => {
        const set = subscribers.get(key);
        if (set) set.delete(fn);
      };
    },
    keys() {
      return Array.from(state.keys());
    },
    snapshot() {
      const out = {};
      for (const [k, v] of state) out[k] = v;
      return out;
    }
  };

  // ---------- bus ----------
  const listeners = new Map();
  const bus = {
    on(event, fn) {
      if (typeof fn !== 'function') return () => {};
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => bus.off(event, fn);
    },
    once(event, fn) {
      if (typeof fn !== 'function') return () => {};
      const off = bus.on(event, (...args) => {
        off();
        fn(...args);
      });
      return off;
    },
    off(event, fn) {
      const set = listeners.get(event);
      if (set) set.delete(fn);
    },
    emit(event, ...args) {
      const set = listeners.get(event);
      if (!set) return;
      for (const fn of Array.from(set)) {
        try {
          fn(...args);
        } catch (err) {
          console.error('[LT.bus] listener failed:', event, err);
        }
      }
    },
    listenerCount(event) {
      const set = listeners.get(event);
      return set ? set.size : 0;
    }
  };

  // ---------- dom / util ----------
  const dom = {
    $(id) {
      return document.getElementById(id);
    },
    $$(selector, root) {
      return Array.from((root || document).querySelectorAll(selector));
    },
    on(target, type, handler, opts) {
      if (!target) return () => {};
      target.addEventListener(type, handler, opts);
      return () => target.removeEventListener(type, handler, opts);
    },
    setText(node, text) {
      if (node) node.textContent = text == null ? '' : String(text);
    },
    setHidden(node, hidden) {
      if (node) node.hidden = !!hidden;
    },
    toggleClass(node, cls, on) {
      if (node) node.classList.toggle(cls, !!on);
    }
  };

  const util = {
    formatSpeed(bps) {
      const v = Number(bps) || 0;
      if (v <= 0) return '';
      if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(2) + ' MB/s';
      if (v >= 1024) return (v / 1024).toFixed(1) + ' KB/s';
      return Math.round(v) + ' B/s';
    }
  };

  // ---------- feature registry / commands ----------
  const registry = new Map(); // name -> { initFn, api, initialized }
  const apis = new Map();
  const commands = new Map();
  const runtimes = new Map(); // 非特性共享运行时（如 app 共享上下文），LT.start 前即可注册
  const errors = [];
  let started = false;

  function registerRuntime(name, value) {
    if (!name) throw new Error('LT.registerRuntime(name, value) 参数无效');
    if (!value || typeof value !== 'object') throw new Error('LT.registerRuntime 需要对象：' + name);
    runtimes.set(name, value);
    return value;
  }

  function runtime(name) {
    if (!runtimes.has(name)) throw new Error('未注册的运行时：' + name);
    return runtimes.get(name);
  }

  function registerFeature(name, initFn) {
    if (!name || typeof initFn !== 'function') throw new Error('LT.registerFeature(name, initFn) 参数无效');
    if (started) throw new Error('LT.registerFeature 必须在 LT.start() 之前调用：' + name);
    if (registry.has(name)) throw new Error('重复注册特性切片：' + name);
    registry.set(name, { initFn, api: null, initialized: false });
  }

  function command(name, fn) {
    if (!name || typeof fn !== 'function') throw new Error('LT.command(name, fn) 参数无效');
    commands.set(name, fn);
  }

  function call(name, ...args) {
    if (!commands.has(name)) throw new Error('未注册的 LT 命令：' + name);
    return commands.get(name)(...args);
  }

  function hasCommand(name) {
    return commands.has(name);
  }

  function feature(name) {
    if (!apis.has(name)) throw new Error('特性切片尚未初始化：' + name);
    return apis.get(name);
  }

  function start(appCtx) {
    if (started) return false;
    started = true;
    const base = appCtx || {};
    const ctx = Object.create(base);
    Object.assign(ctx, { store, bus, dom, util, api: window.launcher, call, command, hasCommand });
    for (const [name, entry] of registry) {
      try {
        const api = entry.initFn(ctx, name);
        entry.api = api && typeof api === 'object' ? api : {};
        entry.initialized = true;
        apis.set(name, entry.api);
        for (const key of Object.keys(entry.api)) {
          if (typeof entry.api[key] === 'function') {
            // 不覆盖显式注册的同名命令
            if (!commands.has(name + '.' + key)) commands.set(name + '.' + key, entry.api[key].bind(entry.api));
          }
        }
      } catch (err) {
        errors.push({ name, error: err && err.message ? err.message : String(err) });
        console.error('[LT] 特性切片初始化失败：' + name, err);
      }
    }
    bus.emit('kernel:ready', { features: Array.from(registry.keys()) });
    return true;
  }

  window.LT = {
    version: '4.8.0',
    registerFeature,
    start,
    feature,
    registerRuntime,
    runtime,
    command,
    call,
    hasCommand,
    store,
    bus,
    dom,
    util,
    errors,
    // 调试/测试辅助（只读）
    _features() {
      return Array.from(registry.entries()).map(([name, e]) => ({ name, initialized: e.initialized }));
    }
  };
})();
