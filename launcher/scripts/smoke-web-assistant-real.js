'use strict';
/**
 * 真实网络冒烟（非 CI 必跑，需要本机可访问 Bing / example.com）：
 *   真实 Chrome + 默认搜索引擎 Bing：search → read → find
 * 用于证明网页助手不只是本地 fixture 能跑。
 *
 * 用法：node scripts/smoke-web-assistant-real.js [--out=...]
 */

const fs = require('fs');
const path = require('path');
const { createBrowserService } = require(path.resolve(__dirname, '..', 'src', 'main', 'browser-service.js'));

const argOut = process.argv.find((a) => a.startsWith('--out='));
const OUT_FILE = argOut
  ? path.resolve(argOut.slice('--out='.length))
  : path.resolve(__dirname, '..', '..', 'qa-results', 'v4.7.0', 'p0-web-assistant', 'real-network.json');

async function main() {
  const svc = createBrowserService({ headless: true });
  const t0 = Date.now();
  const out = { suite: 'web-assistant real network smoke', at: new Date().toISOString(), ok: false, error: '' };
  try {
    const search = await svc.search('OpenAI', { limit: 3 });
    const results = Array.isArray(search && search.results) ? search.results : [];
    if (!results.length) throw new Error('真实 Bing 搜索没有返回结果');
    out.search = {
      engine: search.engine || '',
      query: search.query || '',
      count: results.length,
      top: results.slice(0, 3).map((r) => ({ title: String(r.title || '').slice(0, 120), url: String(r.url || '').slice(0, 200) }))
    };

    const read = await svc.read({ url: 'https://example.com', maxChars: 4000 });
    if (!read || (!String(read.title || '').includes('Example Domain') && !String(read.text || '').includes('Example Domain'))) {
      throw new Error(`真实读取 example.com 未得到预期页面（title=${read && read.title}）`);
    }
    out.read = {
      title: read.title || '',
      url: read.finalUrl || read.url || '',
      charCount: read.charCount || String(read.text).length,
      truncated: !!read.truncated,
      preview: String(read.text).slice(0, 180)
    };

    const find = await svc.find('domain', { limit: 3 });
    const matches = Array.isArray(find && find.matches) ? find.matches : [];
    if (!matches.length) throw new Error('真实页面内检索 domain 未命中');
    out.find = { query: find.query || 'domain', total: find.total || 0, matchCount: matches.length, preview: String(matches[0].snippet || '').slice(0, 160) };

    out.elapsedMs = Date.now() - t0;
    out.ok = true;
  } catch (e) {
    out.error = (e && e.message) || String(e);
    out.elapsedMs = Date.now() - t0;
  } finally {
    try {
      await svc.dispose();
    } catch {
      /* ignore */
    }
  }
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2), 'utf8');
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
