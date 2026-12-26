// 在 GitHub Actions 上檢查回測引擎：用網站同一份 engine.js 跑各預設方案，和 tw-trading-dashboard 文件上的回測結果對照。
// 資料若比文件新，數字會有些差異；差太多（倍數差 25% 以上）就讓部署失敗，避免把壞掉的引擎放上網站。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { decode, run, PRESETS } from '../site/engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(ROOT, 'site', 'data', 'market.json.gz'))));
const t0 = Date.now(), M = decode(raw);
console.log(`[驗證] 解碼 ${M.stocks.length} 檔、${M.N} 天，${Date.now() - t0} ms`);

// 文件：docs/features/strong-rotation.md、market-gate.md（2019-03-04 → 2026-12-24）
const DOCS = { v31: [2.94, 0.64], gate: [4.48, 0.19], hold: [5.71, 0.34], gate80: [4.43, 0.27], hold80: [5.30, 0.36], v30: [5.64, 0.60] };
const END = '2026-12-24';
const pc = v => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);
const lines = ['## 回測引擎對照（2019-03-04 → ' + END + '）', '', '| 方案 | 1 元變成 | 文件 | 最大跌幅 | 文件 | 年化 | 交易筆數 | 勝率 | 耗時 |', '|---|---|---|---|---|---|---|---|---|'];
let bad = 0;
for (const p of PRESETS) {
  const r = run(M, { ...p.params, start: '2019-03-04', end: END }), s = r.stats, [dm, dd] = DOCS[p.id] || [];
  if (dm && Math.abs(s.mult / dm - 1) > 0.25) bad++;
  lines.push(`| ${p.name} | ${s.mult.toFixed(2)} | ${dm ?? '—'} | ${pc(s.mdd)} | ${dd != null ? pc(dd) : '—'} | ${pc(s.cagr)} | ${r.tradeStats?.count ?? '—'} | ${pc(r.tradeStats?.winRate)} | ${r.ms} ms |`);
}
const latest = run(M, {});
lines.push('', `最新資料（${latest.lastDate}）強勢股 v3.1 從 2019-03-04 起：${latest.stats.mult.toFixed(2)} 倍，最大跌幅 ${pc(latest.stats.mdd)}；持股 ${latest.holdings.map(h => `${h.id} ${h.name}`).join('、') || '無'}`);
const text = lines.join('\n');
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n');
if (bad) { console.error(`[驗證] ${bad} 個方案和文件差距超過 25%，停止部署`); process.exit(1); }
