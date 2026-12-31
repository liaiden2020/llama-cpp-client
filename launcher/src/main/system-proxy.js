'use strict';

/**
 * Llama 启动台 v4.8.0 —— 兼容门面（已迁移至 src/main/net/proxy-resolver.js）
 *
 * v4.6.1 起本文件提供系统代理探测；P3 起并入共享 net 层（统一代理解析、规范化、鉴权提取）。
 * 保留此文件作为旧 require 路径的薄再导出，避免一次性改动所有调用方与测试。
 */

module.exports = require('./net/proxy-resolver');
