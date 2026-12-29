// 個股籃模擬帳戶：把 paper-basket/ 底下四個成員（各自用 scripts/paper.mjs 記帳）合成一個帳戶，給模擬下單網頁看。
// 成員：月營收動能、營收動能＋營收驚喜、營收動能＋投信買超、外資排名版，各放 1/4（2026-12-29 策略組合研究的「個股籃」）。
// 四份錢各自運作、不互相挪錢，也不定期調回 1/4（研究裡每月調回和不調回差不多）。這支只讀成員的紀錄、不下任何單。
// 用法：node scripts/paper-basket.mjs（PAPER_BASKET_DIR 可改資料夾，預設 paper-basket/）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = process.env.PAPER_BASKET_DIR ? path.resolve(process.env.PAPER_BASKET_DIR) : path.join(ROOT, 'paper-basket');
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const writeJson = (name, v) => fs.writeFileSync(path.join(DIR, name), JSON.stringify(v, null, 1) + '\n');
const money = v => Math.round(v);
const r2 = v => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

const config = readJson(path.join(DIR, 'config.json'), null);
if (!config?.sleeves?.length) throw new Error(`找不到 ${DIR}/config.json 或沒有列出成員`);
const now = new Date().toISOString();

const sleeves = config.sleeves.map(m => {
  const dir = path.join(DIR, m.dir), cfg = readJson(path.join(dir, 'config.json'), {});
  const S = readJson(path.join(dir, 'state.json'), null), run = readJson(path.join(dir, 'run.json'), null);
  return { ...m, capital: Math.max(0, Math.round(Number(cfg.strongCapital) || 0)), S, run };
});
const started = sleeves.filter(m => m.S);
const notes = sleeves.filter(m => !m.S).map(m => `${m.label}還沒開始記錄${m.run?.notes?.[0] ? `：${m.run.notes[0]}` : ''}（這 1/4 先算現金）`);
for (const m of sleeves) if (m.run && m.run.ok === false) notes.push(`${m.label}最近一次執行失敗：${m.run.error || '原因不明'}`);

if (!started.length) {
  writeJson('run.json', { at: now, ok: true, waiting: true, notes: notes.length ? notes : ['四個成員都還沒開始記錄'] });
  console.log(notes.join('\n'));
  process.exit(0);
}

// 每天的值：成員開始記錄以前是起始資金（現金）；成員最後一天以後不往後補（合計只算到每個成員都記到的那天）
const lastDate = started.map(m => m.S.lastDate).sort()[0];
const dates = [...new Set(started.flatMap(m => m.S.daily.map(r => r.date)))].filter(d => d <= lastDate).sort();
const rowAt = (rows, d) => { let v = null; for (const r of rows || []) { if (r.date > d) break; v = r; } return v; };
const daily = dates.map(date => {
  let strong = 0, cash = 0, held = 0, e50 = null;
  for (const m of sleeves) {
    const r = m.S ? rowAt(m.S.daily, date) : null;
    if (!r) { strong += m.capital; cash += m.capital; continue; }
    strong += r.strong; cash += r.strongCash; held += r.held;
    if (r.date === date && r.e50 > 0) e50 = r.e50;
  }
  return { date, etf: 0, strong: money(strong), total: money(strong), etfCash: 0, strongCash: money(cash), held, ...(e50 ? { e50 } : {}) };
});
// 回測同期：每個成員都有回測的日子才加總（還沒開始記錄、還沒第一筆成交的成員算起始資金）
const btDaily = dates.map(date => {
  let v = 0;
  for (const m of sleeves) {
    if (!m.S?.backtest || date < m.S.initDate) { v += m.capital; continue; } // 還沒開始或還沒第一筆成交：起始資金
    const r = rowAt(m.S.backtest?.daily, date);
    if (!r || r.strong == null) return { date, etf: 0, strong: null, total: null };
    v += r.strong;
  }
  return { date, etf: 0, strong: money(v), total: money(v) };
});

const tag = (m, o) => ({ ...o, sleeve: m.label, sleeveKey: m.key });
const orders = started.flatMap(m => m.S.orders.map(o => tag(m, { ...o, no: `${m.key}-${o.no}`, ...(o.retryOf ? { retryOf: `${m.key}-${o.retryOf}` } : {}) })))
  .sort((a, b) => (a.signalDate < b.signalDate ? -1 : a.signalDate > b.signalDate ? 1 : a.no < b.no ? -1 : 1));
const events = started.flatMap(m => (m.S.events || []).map(e => tag(m, e))).sort((a, b) => (a.date < b.date ? -1 : 1));
const holdings = started.flatMap(m => m.S.summary.holdings.map(h => tag(m, h)));
const positions = started.flatMap(m => m.S.strong.positions.map(p => tag(m, p)));
const trades = started.flatMap(m => (m.S.backtest?.trades || []).map(x => tag(m, x)))
  .sort((a, b) => (a.buyDate < b.buyDate ? -1 : a.buyDate > b.buyDate ? 1 : a.id.localeCompare(b.id)));

const capital = sleeves.reduce((x, m) => x + m.capital, 0), last = daily.at(-1), btLast = btDaily.at(-1);
const strongFilled = orders.filter(o => o.pot === 'strong' && o.status === 'filled'), real = strongFilled.filter(o => !o.est && Number.isFinite(o.diffPct));
const matches = started.map(m => m.S.summary.match).filter(Boolean);
const nextSame = matches.map(x => x.nextSame).filter(v => v != null);
const startDate = started.map(m => m.S.startDate).sort()[0], initDate = started.map(m => m.S.initDate).sort()[0];
const ref = started.find(m => m.S.lastDate === lastDate) || started[0];

const state = {
  version: 1, note: '模擬帳戶，不會送出真實委託；由四個成員的紀錄合成（scripts/paper-basket.mjs）',
  config: { etfCapital: 0, strongCapital: capital, strategy: { mode: 'basket' } },
  rules: { strong: config.label || '個股籃', etf: '' },
  createdAt: started.map(m => m.S.createdAt).sort()[0], initDate, startDate, lastDate, updated: now,
  etf: { cash: 0, shares: 0, want: false, gate: null, buyDate: null, buyPx: null, cost: 0, divs: 0 },
  strong: { cash: last.strongCash, positions },
  orders, events, daily, runs: [],
  backtest: {
    asOf: lastDate, initDate, startDate, daily: btDaily, trades, next: null, etfSwitches: [],
    assumptions: '每個成員各自用回測引擎重跑同一段期間後加總；還沒開始記錄的成員算起始資金',
  },
  sleeves: sleeves.map(m => {
    const s = m.S?.summary, b = s?.backtest;
    return {
      key: m.key, label: m.label, capital: m.capital, started: !!m.S, initDate: m.S?.initDate || null, startDate: m.S?.startDate || null, lastDate: m.S?.lastDate || null,
      paper: s ? s.paper.strong : m.capital, backtest: b && m.S.lastDate === lastDate ? b.strong : null, holdings: s ? s.holdings.length : 0,
      pending: m.S ? m.S.orders.filter(o => o.status === 'pending').length : 0,
    };
  }),
  summary: {
    asOf: lastDate, dataDate: ref.S.summary.dataDate, nextDay: ref.S.summary.nextDay,
    start: { etf: 0, strong: capital, total: capital },
    paper: { etf: 0, strong: last.strong, total: last.total },
    backtest: btLast?.total != null && btLast.date === last.date ? { etf: 0, strong: btLast.strong, total: btLast.total } : null,
    slippage: {
      count: real.length, avgPct: r2(mean(real.map(o => o.diffPct))), worstPct: real.length ? r2(Math.max(...real.map(o => o.diffPct))) : null,
      buyAvgPct: r2(mean(real.filter(o => o.side === 'buy').map(o => o.diffPct))), sellAvgPct: r2(mean(real.filter(o => o.side === 'sell').map(o => o.diffPct))),
      estimated: strongFilled.filter(o => o.est).length, etfNoonAvgPct: null,
    },
    late: orders.filter(o => o.late).length,
    unfilled: orders.filter(o => o.status === 'unfilled').length,
    match: matches.length ? {
      backtestBuys: matches.reduce((x, y) => x + y.backtestBuys, 0), paperBuys: matches.reduce((x, y) => x + y.paperBuys, 0), same: matches.reduce((x, y) => x + y.same, 0),
      onlyBacktest: matches.flatMap(x => x.onlyBacktest), onlyPaper: matches.flatMap(x => x.onlyPaper),
      nextSame: nextSame.length ? nextSame.every(Boolean) : null,
    } : null,
    holdings,
    etf: { shares: 0, cash: 0, value: 0, want: false, gate: null, buyDate: null, buyPx: null },
  },
};
writeJson('state.json', state);

// 每張單的 CSV：成員的 CSV 前面加一欄「成員」
const csv = started.map(m => {
  const lines = (() => { try { return fs.readFileSync(path.join(DIR, m.dir, 'orders.csv'), 'utf8').replace(/^\ufeff/, '').trimEnd().split('\n'); } catch { return []; } })();
  return { head: lines[0], rows: lines.slice(1).map(l => `${m.label},${l}`) };
});
const head = csv.find(c => c.head)?.head;
if (head) fs.writeFileSync(path.join(DIR, 'orders.csv'), '\ufeff' + [`成員,${head}`, ...csv.flatMap(c => c.rows)].join('\n') + '\n');

const lines = [
  `個股籃合計 ${last.total.toLocaleString('en-US')}（起始 ${capital.toLocaleString('en-US')}）${state.summary.backtest ? `；回測同期 ${state.summary.backtest.total.toLocaleString('en-US')}` : ''}，紀錄到 ${lastDate}`,
  ...state.sleeves.map(x => `${x.label}：${x.started ? `${Math.round(x.paper).toLocaleString('en-US')}，持有 ${x.holdings} 檔，待成交 ${x.pending} 張` : '還沒開始'}`),
  ...notes,
];
writeJson('run.json', { at: now, ok: true, notes: lines });
console.log(lines.join('\n'));
const f = process.env.GITHUB_STEP_SUMMARY;
if (f) fs.appendFileSync(f, `## 個股籃合計\n\n${lines.map(l => `- ${l}`).join('\n')}\n`);
