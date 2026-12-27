// 在 GitHub Actions 上檢查回測引擎：用網站同一份 engine.js 跑各預設方案與文件列過的變化，和 tw-trading-dashboard 的回測文件對照。
// 0050 抱住與大盤開關只看資料，必須幾乎一模一樣。強勢股輪動對資料極敏感（文件：最多 5 檔 2.94、4 檔 2.03、6 檔 3.74），
// 單一倍數不能拿來判斷對錯，所以改看交易筆數、勝率、最大跌幅與二十幾種變化的整體偏差；任何一項超出範圍就讓部署失敗。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { attachRevenue, decode, run, PRESETS } from '../site/engine.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(ROOT, 'site', 'data', 'market.json.gz'))));
const t0 = Date.now(), M = decode(raw);
console.log(`[驗證] 解碼 ${M.stocks.length} 檔、${M.N} 天，${Date.now() - t0} ms`);
// 月營收動能的方案要有月營收；還在往回補時只列出結果，不當成驗證失敗
const revFile = path.join(ROOT, 'site', 'data', 'revenue.json.gz');
if (fs.existsSync(revFile)) attachRevenue(M, JSON.parse(zlib.gunzipSync(fs.readFileSync(revFile))));

// 文件：docs/features/strong-rotation.md、market-gate.md（2019-03-04 → 2026-12-24）
const START = '2019-03-04', END = '2026-12-24';
const DOCS = { v31: [2.94, 0.64], gate: [4.48, 0.19], hold: [5.71, 0.34], gate80: [4.43, 0.27], hold80: [5.30, 0.36], v30: [5.64, 0.60] };
const DOC_V31 = { trades: 208, winRate: 0.33, avgLoss: -13.6, worst: -31 };
const VARIANTS = [
  ['停損 −10%', { stopPct: 10 }, 2.19], ['停損 −12%', { stopPct: 12 }, 2.65], ['停損 −20%', { stopPct: 20 }, 2.70], ['停損 −25%', { stopPct: 25 }, 3.94],
  ...[[10, 1.84], [20, 3.90], [30, 8.33], [40, 3.16], [50, 6.13], [70, 2.96], [80, 1.84], [100, 2.47]].map(([k, v]) => [`跌破 ${k} 日線賣`, { exitMa: k }, v]),
  ...[[3, 2.28], [4, 2.03], [6, 3.74], [8, 5.54], [10, 6.29]].map(([k, v]) => [`最多 ${k} 檔`, { pickMax: k }, v]),
  ['每週最後交易日才補', { refill: 'week' }, 1.33],
];
const pc = v => (v == null ? '—' : `${(v * 100).toFixed(1)}%`), f2 = v => (v == null ? '—' : v.toFixed(2));
const at = (params, data = M) => run(data, { ...params, start: START, end: END });
const lines = [`## 回測引擎對照（${START} → ${END}）`, '', '| 方案 | 1 元變成 | 文件 | 最大跌幅 | 文件 | 年化 | 交易筆數 | 勝率 | 賠錢平均 | 最慘一筆 |', '|---|---|---|---|---|---|---|---|---|---|'];
const problems = [], logRatios = [];
for (const p of PRESETS) {
  const r = at(p.params), s = r.stats, t = r.tradeStats, [dm, dd] = DOCS[p.id] || [];
  lines.push(`| ${p.name} | ${f2(s.mult)} | ${dm ?? '—'} | ${pc(s.mdd)} | ${dd != null ? pc(dd) : '—'} | ${pc(s.cagr)} | ${t?.count ?? '—'} | ${pc(t?.winRate)} | ${t ? t.avgLoss.toFixed(1) + '%' : '—'} | ${t ? t.worst.toFixed(0) + '%' : '—'} |`);
  if (!dm) continue;
  if (p.id === 'gate' || p.id === 'hold') {
    if (Math.abs(s.mult / dm - 1) > 0.02 || Math.abs(s.mdd - dd) > 0.015) problems.push(`${p.name}：0050 部分應與文件幾乎相同（${f2(s.mult)} 對 ${dm}）`);
  } else {
    if (Math.abs(s.mdd - dd) > 0.08) problems.push(`${p.name}：最大跌幅 ${pc(s.mdd)}，文件 ${pc(dd)}`);
    if (p.params.weight !== 0 && !(p.params.weight < 100)) logRatios.push(Math.log(s.mult / dm));
  }
  if (p.id === 'v31') {
    if (Math.abs(t.count / DOC_V31.trades - 1) > 0.15) problems.push(`v3.1 交易 ${t.count} 筆，文件 ${DOC_V31.trades} 筆`);
    if (Math.abs(t.winRate - DOC_V31.winRate) > 0.05) problems.push(`v3.1 勝率 ${pc(t.winRate)}，文件 ${pc(DOC_V31.winRate)}`);
  }
}

// 月營收動能：研究報告（強勢股每季穩定度測試／附錄／大盤開關加月營收動能比例.md）的數字；資料來源不同，只列出對照，不判定
const REV_DOCS = { gate80rev: [6.56, 0.22], gate70rev: [7.78, 0.24], revmom: [20.84, 0.44] };
const revFull = M.revenue && M.revenue.first <= '2018-03';
lines.push('', `### 月營收動能（月營收 ${M.revenue ? `${M.revenue.first} → ${M.revenue.last}` : '沒有載入'}${revFull ? '' : '，還沒補到 2018-03，結果偏低'}）`, '', '| 方案 | 1 元變成 | 研究 | 最大跌幅 | 研究 | 交易筆數 | 勝率 | 跳過的換股日 |', '|---|---|---|---|---|---|---|---|');
const notes = [];
for (const p of PRESETS.filter(x => REV_DOCS[x.id])) {
  const r = at(p.params), s = r.stats, t = r.tradeStats, [dm, dd] = REV_DOCS[p.id];
  lines.push(`| ${p.name} | ${f2(s.mult)} | ${dm} | ${pc(s.mdd)} | ${pc(dd)} | ${t?.count ?? '—'} | ${pc(t?.winRate)} | ${r.revmom?.skipped ?? '—'} |`);
  notes.push(`${p.id} ${f2(s.mult)}倍/${pc(s.mdd)}（研究 ${dm}/${pc(dd)}，${t?.count ?? 0} 筆）`);
}
console.log(`::notice title=月營收動能方案（${START} → ${END}，月營收 ${M.revenue?.first ?? '無'} 起）::${notes.join('；')}`);

lines.push('', '### 強勢股 v3.1 只改一個條件', '', '| 改動 | 1 元變成 | 文件 | 最大跌幅 | 交易筆數 |', '|---|---|---|---|---|');
const pairs = [];
for (const [name, params, doc] of VARIANTS) {
  const r = at(params);
  pairs.push([r.stats.mult, doc]); logRatios.push(Math.log(r.stats.mult / doc));
  lines.push(`| ${name} | ${f2(r.stats.mult)} | ${doc} | ${pc(r.stats.mdd)} | ${r.tradeStats.count} |`);
}
// 整體偏差：各變化「網站 ÷ 文件」的中位數；個別差很多沒關係，整體一致偏高或偏低才代表引擎有系統性問題
const sorted = [...logRatios].sort((a, b) => a - b), medRatio = Math.exp(sorted[sorted.length >> 1]);
const rank = a => { const idx = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]), r = new Array(a.length); idx.forEach(([, i], k) => { r[i] = k; }); return r; };
const ra = rank(pairs.map(p => p[0])), rb = rank(pairs.map(p => p[1])), n = pairs.length;
const spearman = 1 - (6 * ra.reduce((s, v, i) => s + (v - rb[i]) ** 2, 0)) / (n * (n * n - 1));
lines.push('', `整體偏差（網站 ÷ 文件的中位數）：${medRatio.toFixed(2)}；排名相關係數：${spearman.toFixed(2)}`);
if (medRatio < 0.7 || medRatio > 1.43) problems.push(`強勢股整體偏差 ${medRatio.toFixed(2)}（容許 0.70～1.43）`);

// 只用文件當時的股票清單（不含證交所／櫃買新增的股票）
const seed = new Set(JSON.parse(fs.readFileSync(path.join(ROOT, 'data-src', 'universe.json'), 'utf8')).map(s => s.id));
const extra = M.stocks.filter(s => !seed.has(s.id));
if (extra.length) {
  const r = at({}, { ...M, stocks: M.stocks.filter(s => seed.has(s.id)) });
  lines.push(`只用原本 ${seed.size} 檔清單（排除新增的 ${extra.map(s => s.id).join('、')}）：v3.1 ${f2(r.stats.mult)} 倍，${r.tradeStats.count} 筆`);
}

const latest = run(M, {});
lines.push('', `最新資料（${latest.lastDate}）強勢股 v3.1 從 ${START} 起：${f2(latest.stats.mult)} 倍，最大跌幅 ${pc(latest.stats.mdd)}；持股 ${latest.holdings.map(h => `${h.id} ${h.name}`).join('、') || '無'}`);
if (problems.length) lines.push('', '**驗證沒過：**', ...problems.map(x => `- ${x}`));
const text = lines.join('\n');
console.log(text);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + '\n');
if (problems.length) { console.error(`[驗證] ${problems.length} 項超出範圍，停止部署`); process.exit(1); }
