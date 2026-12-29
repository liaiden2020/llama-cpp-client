/*
 * v4.4 长视频自适应抽帧（纯逻辑，无 DOM 依赖，可在主进程/单测复用）
 * 输入：视频时长 + 低分辨率探测帧特征 → 输出：建议采样时间点、切点列表与模式
 */
(function (root) {
  'use strict';

  const MODE_COARSE = 'adaptive';
  const MODE_FINE = 'fine';

  function frameBudget(durationSec, mode) {
    const d = Number(durationSec);
    if (!Number.isFinite(d) || d <= 0) return 1;
    let n;
    if (d < 1) n = 4;
    else if (d < 15) n = 6;
    else if (d <= 60) n = 8;
    else if (d <= 300) n = 10;
    else n = 12;
    if (mode === MODE_FINE) n = Math.max(n, 16);
    return n;
  }

  function probeCount(durationSec) {
    const d = Number(durationSec);
    if (!(d > 0)) return 1;
    if (d < 15) return 24;
    if (d < 60) return 32;
    if (d < 300) return 48;
    return 80;
  }

  function clampTime(t, duration) {
    const maxT = Math.max(0, duration - 0.05);
    return Math.max(0, Math.min(maxT, t));
  }

  function uniformTimes(duration, count) {
    const d = Number(duration);
    const n = Math.max(1, Math.floor(Number(count) || 1));
    if (!(d > 0)) return [0];
    if (n === 1) return [clampTime(d * 0.2, d)];
    const out = [];
    for (let i = 0; i < n; i++) {
      const pct = 0.04 + (0.92 * i) / (n - 1);
      out.push(clampTime(d * pct, d));
    }
    return out;
  }

  function probeTimes(duration, count) {
    const d = Number(duration);
    if (!(d > 0)) return [0];
    const n = Math.max(2, Math.floor(Number(count) || probeCount(d)));
    const out = [];
    for (let i = 0; i < n; i++) {
      const pct = 0.02 + (0.96 * i) / (n - 1);
      out.push(clampTime(d * pct, d));
    }
    return out;
  }

  // 将 RGBA 像素降采样为 4×4 网格的平均 RGB（48 维特征向量，0–1）
  function extractFeature(rgba, width, height) {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    const cell = 4;
    const sums = new Float64Array(cell * cell * 3);
    const counts = new Float64Array(cell * cell);
    if (!rgba || rgba.length < w * h * 4) return new Array(cell * cell * 3).fill(0);
    for (let y = 0; y < h; y++) {
      const gy = Math.min(cell - 1, Math.floor((y * cell) / h));
      for (let x = 0; x < w; x++) {
        const gx = Math.min(cell - 1, Math.floor((x * cell) / w));
        const gi = gy * cell + gx;
        const p = (y * w + x) * 4;
        sums[gi * 3] += rgba[p] / 255;
        sums[gi * 3 + 1] += rgba[p + 1] / 255;
        sums[gi * 3 + 2] += rgba[p + 2] / 255;
        counts[gi] += 1;
      }
    }
    const out = new Array(cell * cell * 3);
    for (let i = 0; i < cell * cell; i++) {
      const c = counts[i] || 1;
      out[i * 3] = sums[i * 3] / c;
      out[i * 3 + 1] = sums[i * 3 + 1] / c;
      out[i * 3 + 2] = sums[i * 3 + 2] / c;
    }
    return out;
  }

  function featureDistance(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
    return sum / a.length;
  }

  function diffScores(features) {
    const list = Array.isArray(features) ? features : [];
    const out = [];
    for (let i = 1; i < list.length; i++) out.push(featureDistance(list[i - 1], list[i]));
    return out;
  }

  function median(nums) {
    const a = (nums || []).filter((x) => Number.isFinite(x)).slice().sort((x, y) => x - y);
    if (!a.length) return 0;
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  }

  function detectSceneCuts(scores, times) {
    if (!Array.isArray(scores) || scores.length < 2 || !Array.isArray(times) || times.length < scores.length + 1) return [];
    const med = median(scores);
    const deviations = scores.map((s) => Math.abs(s - med));
    const mad = median(deviations) || 1e-6;
    const threshold = Math.max(0.035, med + 2.2 * mad);
    const peaks = [];
    for (let i = 0; i < scores.length; i++) {
      const s = scores[i];
      if (s < threshold) continue;
      const prev = i > 0 ? scores[i - 1] : -1;
      const next = i < scores.length - 1 ? scores[i + 1] : -1;
      if (s < prev || s < next) continue;
      peaks.push({ index: i, score: s, time: times[i + 1] });
    }
    peaks.sort((a, b) => b.score - a.score);
    // 切点至少间隔 1.2 秒或视频总长的 3%，避免同一转场被重复选中
    const total = times[times.length - 1] - times[0];
    const minGap = Math.max(0.6, Math.min(total * 0.05, 1.2 + total * 0.005));
    const picked = [];
    for (const p of peaks) {
      if (picked.every((q) => Math.abs(q.time - p.time) >= minGap)) picked.push(p);
    }
    return picked.sort((a, b) => a.time - b.time);
  }

  /**
   * 生成自适应采样方案
   * @param {{duration:number, probeTimes?:number[], features?:Array<number[]>, mode?:string}} opts
   */
  function planSampling(opts) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const duration = Number(o.duration) || 0;
    const mode = o.mode === MODE_FINE ? MODE_FINE : MODE_COARSE;
    const budget = frameBudget(duration, mode);
    const pTimes = Array.isArray(o.probeTimes) && o.probeTimes.length ? o.probeTimes.slice() : probeTimes(duration, probeCount(duration));
    const features = Array.isArray(o.features) ? o.features : [];
    if (!(duration > 0)) {
      return { mode, budget: 1, probes: pTimes.length, sceneCuts: [], times: [0] };
    }
    if (budget <= 2 || features.length < 2) {
      return { mode: 'uniform', budget, probes: features.length || pTimes.length, sceneCuts: [], times: uniformTimes(duration, budget) };
    }
    const scores = diffScores(features);
    const peaks = detectSceneCuts(scores, pTimes.slice(0, features.length));
    const internalCount = Math.max(0, budget - 2);
    const cutCandidates = peaks.slice(0, internalCount).map((p) => clampTime(p.time, duration));
    // 强切点优先，但保证预算被有效利用：首尾帧 + 远离首尾的切点 + 均匀补点至预算上限
    const minGap = Math.max(0.12, Math.min(duration * 0.04, 1.2));
    const head = clampTime(duration * 0.04, duration);
    const tail = clampTime(duration * 0.96, duration);
    const points = [
      { t: head, cut: false },
      { t: tail, cut: false }
    ];
    for (const t of cutCandidates) {
      if (points.some((p) => Math.abs(p.t - t) < minGap)) continue;
      points.push({ t, cut: true });
    }
    const keptCuts = points.filter((p) => p.cut).map((p) => p.t);
    if (!keptCuts.length) {
      return {
        mode: 'uniform',
        budget,
        probes: features.length,
        sceneCuts: [],
        times: uniformTimes(duration, budget)
      };
    }
    const uni = uniformTimes(duration, budget);
    for (const pass of [0, 1]) {
      const gap = pass === 0 ? minGap : Math.max(0.04, minGap * 0.35);
      for (const t of uni) {
        if (points.length >= budget) break;
        if (points.some((p) => Math.abs(p.t - t) < gap)) continue;
        points.push({ t, cut: false });
      }
    }
    // 时长极短时按比例缩小的间隔仍可能不足预算数量，最后按顺序补齐均匀点
    for (const t of uni) {
      if (points.length >= budget) break;
      if (points.some((p) => Math.abs(p.t - t) < 0.01)) continue;
      points.push({ t, cut: false });
    }
    points.sort((a, b) => a.t - b.t);
    const kept = points.filter((p) => p.cut).map((p) => Number(p.t.toFixed(2)));
    return {
      mode: MODE_COARSE,
      budget,
      probes: features.length,
      sceneCuts: kept,
      times: points.slice(0, budget).map((p) => Number(p.t.toFixed(2)))
    };
  }

  const api = {
    MODE_COARSE,
    MODE_FINE,
    frameBudget,
    probeCount,
    probeTimes,
    uniformTimes,
    extractFeature,
    featureDistance,
    diffScores,
    detectSceneCuts,
    planSampling
  };
  root.VideoSampling = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);