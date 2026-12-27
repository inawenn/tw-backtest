// 在背景執行緒下載、解壓資料並跑回測，畫面不會卡住
import { attachRevenue, decode, run, WARMUP } from './engine.js';

let M = null, ready = null;

// 月營收（月營收動能用，約 0.5 MB）：失敗時不擋回測，只是月營收動能沒有名單
async function loadRevenue(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    const text = buf[0] === 0x1f && buf[1] === 0x8b ? await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text() : new TextDecoder().decode(buf);
    return JSON.parse(text);
  } catch { return null; }
}

async function load(url, revUrl) {
  const rev = revUrl ? loadRevenue(revUrl) : Promise.resolve(null);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`資料下載失敗（HTTP ${res.status}）`);
  const total = Number(res.headers.get('content-length')) || 0, reader = res.body.getReader(), parts = [];
  let got = 0, last = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    if (Date.now() - last > 120) { postMessage({ type: 'progress', got, total }); last = Date.now(); }
  }
  const buf = new Uint8Array(got);
  let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  postMessage({ type: 'progress', got, total, phase: 'parse' });
  // 伺服器若已自動解壓，就直接當文字讀
  const text = buf[0] === 0x1f && buf[1] === 0x8b
    ? await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text()
    : new TextDecoder().decode(buf);
  M = decode(JSON.parse(text));
  const R = await rev;
  if (R?.months?.length) attachRevenue(M, R);
  return { lastDate: M.cal.at(-1), minStart: M.cal[WARMUP], stocks: M.stocks.length, updated: M.updated, revenue: M.revenue ? { first: M.revenue.first, last: M.revenue.last } : null };
}

self.onmessage = async ({ data }) => {
  if (data.type === 'load') {
    ready = load(data.url, data.revUrl);
    try { postMessage({ type: 'ready', info: await ready }); }
    catch (e) { postMessage({ type: 'error', message: e.message }); }
  } else if (data.type === 'run') {
    try {
      await ready;
      postMessage({ type: 'result', id: data.id, result: run(M, data.params) });
    } catch (e) {
      postMessage({ type: 'error', id: data.id, message: e.message });
    }
  }
};
