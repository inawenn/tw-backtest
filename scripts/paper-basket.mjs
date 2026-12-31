// 由成員合成的模擬帳戶：把某個資料夾底下的成員（各自用 scripts/paper.mjs 記帳）合成一個帳戶，給模擬下單網頁看。
// paper-basket/：個股籃，月營收動能、營收動能＋營收驚喜、營收動能＋投信買超、外資排名版各 1/4（2026-12-29 策略組合研究的「個股籃」）。
// paper-basket55/：0050 大盤開關 50%＋同樣的個股籃 50%（研究裡的「D」）；0050 部分是一個只有 etfCapital 的成員。
// paper-lev30/：正2（00631L）大盤開關 30%＋同樣的個股籃 70%（研究裡的「G」）；正2 部分是一個只有 etfCapital、config 有 etf 的成員。
// 每份錢各自運作、不互相挪錢，也不定期調回原比例（研究裡每月調回和不調回差不多）。這支只讀成員的紀錄、不下任何單。
// 用法：node scripts/paper-basket.mjs（PAPER_BASKET_DIR 可改資料夾，預設 paper-basket/）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = process.env.PAPER_BASKET_DIR ? path.resolve(process.env.PAPER_BASKET_DIR) : path.join(ROOT, 'paper-basket');
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
// 先寫暫存檔再改名：執行被中斷時，紀錄檔不會只寫一半
const writeJson = (name, v) => { const file = path.join(DIR, name), tmp = `${file}.tmp`; fs.writeFileSync(tmp, JSON.stringify(v, null, 1) + '\n'); fs.renameSync(tmp, file); };
const money = v => Math.round(v);
const r2 = v => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const sum = (a, f) => a.reduce((x, m) => x + (Number(f(m)) || 0), 0);

// 失敗時寫進 run.json（App 與網頁看得到原因），這次不動合成的紀錄
function fail(message) {
  try { writeJson('run.json', { at: new Date().toISOString(), ok: false, error: message }); } catch { /* 寫不了也要讓 Actions 顯示失敗 */ }
  console.error(`::error::${message}`);
  process.exit(1);
}
// 成員的紀錄：沒有檔案＝還沒開始；有檔案卻讀不懂就停下來，不能把那份當成現金合成（App 會以為那幾檔要賣掉）
function readState(file, label) {
  if (!fs.existsSync(file)) return null;
  let s = null;
  try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 下面報錯 */ }
  if (s && typeof s === 'object' && Array.isArray(s.orders) && Array.isArray(s.daily) && s.daily.length && s.summary && s.strong && s.etf) return s;
  fail(`${label}的紀錄（${path.relative(ROOT, file)}）讀不懂，這次不合成；請從 Git 歷史還原那個檔案`);
}

const config = readJson(path.join(DIR, 'config.json'), null);
if (!config?.sleeves?.length) fail(`找不到 ${DIR}/config.json 或沒有列出成員`);
const NAME = config.label || path.basename(DIR);
const now = new Date().toISOString();

const sleeves = config.sleeves.map(m => {
  const dir = path.join(DIR, m.dir), cfg = readJson(path.join(dir, 'config.json'), {});
  const S = readState(path.join(dir, 'state.json'), m.label), run = readJson(path.join(dir, 'run.json'), null);
  const etfCap = Math.max(0, Math.round(Number(cfg.etfCapital) || 0)), strongCap = Math.max(0, Math.round(Number(cfg.strongCapital) || 0));
  const etf = cfg.etf && typeof cfg.etf === 'object' ? cfg.etf : null; // 大盤開關抱的不是 0050 時（例如 00631L）
  return { ...m, etfCap, strongCap, capital: etfCap + strongCap, S, run, etf };
});
const started = sleeves.filter(m => m.S);
const notes = sleeves.filter(m => !m.S).map(m => `${m.label}還沒開始記錄${m.run?.notes?.[0] ? `：${m.run.notes[0]}` : ''}（這部分先算現金）`);
for (const m of sleeves) if (m.run && m.run.ok === false) notes.push(`${m.label}最近一次執行失敗：${m.run.error || '原因不明'}`);

if (!started.length) {
  writeJson('run.json', { at: now, ok: true, waiting: true, notes: notes.length ? notes : ['成員都還沒開始記錄'] });
  console.log(notes.join('\n'));
  process.exit(0);
}

// 每天的值：成員開始記錄以前是起始資金（現金）；成員最後一天以後不往後補（合計只算到每個成員都記到的那天）
const lastDate = started.map(m => m.S.lastDate).sort()[0];
const dates = [...new Set(started.flatMap(m => m.S.daily.map(r => r.date)))].filter(d => d <= lastDate).sort();
const rowAt = (rows, d) => { let v = null; for (const r of rows || []) { if (r.date > d) break; v = r; } return v; };
const daily = dates.map(date => {
  let etf = 0, strong = 0, etfCash = 0, cash = 0, held = 0, e50 = null;
  for (const m of sleeves) {
    const r = m.S ? rowAt(m.S.daily, date) : null;
    if (!r) { etf += m.etfCap; etfCash += m.etfCap; strong += m.strongCap; cash += m.strongCap; continue; }
    etf += r.etf; etfCash += r.etfCash; strong += r.strong; cash += r.strongCash; held += r.held;
    if (r.date === date && r.e50 > 0) e50 = r.e50;
  }
  return { date, etf: money(etf), strong: money(strong), total: money(etf + strong), etfCash: money(etfCash), strongCash: money(cash), held, ...(e50 ? { e50 } : {}) };
});
// 回測同期：每個成員都有回測的日子才加總（還沒開始記錄、還沒第一筆成交的成員算起始資金）
const btDaily = dates.map(date => {
  let e = 0, v = 0;
  for (const m of sleeves) {
    if (!m.S?.backtest || date < m.S.initDate) { e += m.etfCap; v += m.strongCap; continue; } // 還沒開始或還沒第一筆成交：起始資金
    const r = rowAt(m.S.backtest?.daily, date);
    if (!r || r.strong == null || r.etf == null) return { date, etf: null, strong: null, total: null };
    e += r.etf; v += r.strong;
  }
  return { date, etf: money(e), strong: money(v), total: money(e + v) };
});

const tag = (m, o) => ({ ...o, sleeve: m.label, sleeveKey: m.key });
const orders = started.flatMap(m => m.S.orders.map(o => tag(m, { ...o, no: `${m.key}-${o.no}`, ...(o.retryOf ? { retryOf: `${m.key}-${o.retryOf}` } : {}) })))
  .sort((a, b) => (a.signalDate < b.signalDate ? -1 : a.signalDate > b.signalDate ? 1 : a.no < b.no ? -1 : 1));
const events = started.flatMap(m => (m.S.events || []).map(e => tag(m, e))).sort((a, b) => (a.date < b.date ? -1 : 1));
const holdings = started.flatMap(m => m.S.summary.holdings.map(h => tag(m, h)));
const positions = started.flatMap(m => m.S.strong.positions.map(p => tag(m, p)));
const trades = started.flatMap(m => (m.S.backtest?.trades || []).map(x => tag(m, x)))
  .sort((a, b) => (a.buyDate < b.buyDate ? -1 : a.buyDate > b.buyDate ? 1 : a.id.localeCompare(b.id)));

// 0050 部分：有 etfCapital 的成員（還沒開始的算現金）；開關狀態取第一個已開始的
const etfMembers = sleeves.filter(m => m.etfCap > 0), etfOn = etfMembers.filter(m => m.S), E0 = etfOn[0]?.S, ETF = etfMembers[0]?.etf || null;
const etfCapital = sum(sleeves, m => m.etfCap), strongCapital = sum(sleeves, m => m.strongCap), capital = etfCapital + strongCapital;
const etfState = {
  cash: money(sum(etfMembers, m => (m.S ? m.S.etf.cash : m.etfCap))), shares: sum(etfOn, m => m.S.etf.shares),
  want: !!E0?.etf.want, gate: E0?.etf.gate ?? null, buyDate: E0?.etf.buyDate ?? null, buyPx: E0?.etf.buyPx ?? null,
  cost: money(sum(etfOn, m => m.S.etf.cost)), divs: money(sum(etfOn, m => m.S.etf.divs)),
};
const etfSummary = {
  shares: etfState.shares, cash: etfState.cash, value: money(sum(etfMembers, m => (m.S ? m.S.summary.etf.value : m.etfCap))),
  want: etfState.want, gate: etfState.gate, buyDate: etfState.buyDate, buyPx: etfState.buyPx,
};
const etfStart = etfOn.map(m => m.S.etfStart || m.S.startDate).sort()[0];

// 還沒有任何成員有回測（每個成員都還沒到第一個成交日）時，和單一帳戶一樣不放回測，網頁會顯示「第一筆成交後才有」
const anyBt = started.some(m => m.S.backtest);
const last = daily.at(-1), btLast = anyBt ? btDaily.at(-1) : null;
const strongFilled = orders.filter(o => o.pot === 'strong' && o.status === 'filled'), real = strongFilled.filter(o => !o.est && Number.isFinite(o.diffPct));
const matches = started.map(m => m.S.summary.match).filter(Boolean);
const nextSame = matches.map(x => x.nextSame).filter(v => v != null);
const startDate = started.map(m => m.S.startDate).sort()[0], initDate = started.map(m => m.S.initDate).sort()[0];
const ref = started.find(m => m.S.lastDate === lastDate) || started[0];

const state = {
  version: 1, note: `模擬帳戶，不會送出真實委託；由成員的紀錄合成（scripts/paper-basket.mjs）`,
  config: { etfCapital, strongCapital, strategy: { mode: 'basket' }, ...(ETF ? { etf: ETF } : {}) },
  rules: { strong: NAME, etf: etfCapital > 0 ? E0?.rules?.etf || '大盤開關（0050＋60 日季線，每週看一次）' : '' },
  createdAt: started.map(m => m.S.createdAt).sort()[0], initDate, startDate, lastDate, updated: now,
  ...(etfStart ? { etfStart } : {}),
  etf: etfState,
  strong: { cash: last.strongCash, positions },
  orders, events, daily, runs: [],
  backtest: anyBt ? {
    asOf: lastDate, initDate, startDate, daily: btDaily, trades, next: null, etfSwitches: E0?.backtest?.etfSwitches || [],
    assumptions: '每個成員各自用回測引擎重跑同一段期間後加總；還沒開始記錄的成員算起始資金',
  } : null,
  // 帳戶表裡一列一個個股成員；0050 部分另外一列（看 summary 的 etf）
  sleeves: sleeves.filter(m => m.strongCap > 0).map(m => {
    const s = m.S?.summary, b = s?.backtest;
    return {
      key: m.key, label: m.label, capital: m.strongCap, started: !!m.S, initDate: m.S?.initDate || null, startDate: m.S?.startDate || null, lastDate: m.S?.lastDate || null,
      paper: s ? s.paper.strong : m.strongCap, backtest: b && m.S.lastDate === lastDate ? b.strong : null, holdings: s ? s.holdings.length : 0,
      pending: m.S ? m.S.orders.filter(o => o.status === 'pending').length : 0,
    };
  }),
  summary: {
    asOf: lastDate, dataDate: ref.S.summary.dataDate, nextDay: ref.S.summary.nextDay,
    start: { etf: etfCapital, strong: strongCapital, total: capital },
    paper: { etf: last.etf, strong: last.strong, total: last.total },
    backtest: btLast?.total != null && btLast.date === last.date ? { etf: btLast.etf, strong: btLast.strong, total: btLast.total } : null,
    slippage: {
      count: real.length, avgPct: r2(mean(real.map(o => o.diffPct))), worstPct: real.length ? r2(Math.max(...real.map(o => o.diffPct))) : null,
      buyAvgPct: r2(mean(real.filter(o => o.side === 'buy').map(o => o.diffPct))), sellAvgPct: r2(mean(real.filter(o => o.side === 'sell').map(o => o.diffPct))),
      estimated: strongFilled.filter(o => o.est).length,
      etfNoonAvgPct: r2(mean(etfOn.map(m => m.S.summary.slippage?.etfNoonAvgPct).filter(v => v != null))),
    },
    late: orders.filter(o => o.late).length,
    unfilled: orders.filter(o => o.status === 'unfilled').length,
    match: matches.length ? {
      backtestBuys: matches.reduce((x, y) => x + y.backtestBuys, 0), paperBuys: matches.reduce((x, y) => x + y.paperBuys, 0), same: matches.reduce((x, y) => x + y.same, 0),
      onlyBacktest: matches.flatMap(x => x.onlyBacktest), onlyPaper: matches.flatMap(x => x.onlyPaper),
      nextSame: nextSame.length ? nextSame.every(Boolean) : null,
    } : null,
    holdings,
    etf: etfSummary,
  },
};
writeJson('state.json', state);

// 每張單的 CSV：成員的 CSV 前面加一欄「成員」
const csv = started.map(m => {
  const lines = (() => { try { return fs.readFileSync(path.join(DIR, m.dir, 'orders.csv'), 'utf8').replace(/^\ufeff/, '').trimEnd().split('\n'); } catch { return []; } })();
  return { head: lines[0], rows: lines.slice(1).map(l => `${m.label},${l}`) };
});
const head = csv.find(c => c.head)?.head;
if (head) { const file = path.join(DIR, 'orders.csv'); fs.writeFileSync(`${file}.tmp`, '\ufeff' + [`成員,${head}`, ...csv.flatMap(c => c.rows)].join('\n') + '\n'); fs.renameSync(`${file}.tmp`, file); }

const lines = [
  `${NAME}合計 ${last.total.toLocaleString('en-US')}（起始 ${capital.toLocaleString('en-US')}）${state.summary.backtest ? `；回測同期 ${state.summary.backtest.total.toLocaleString('en-US')}` : ''}，紀錄到 ${lastDate}`,
  // 看實際股數：開關剛改、單還沒成交時，want 和持股不一樣
  ...etfMembers.map(m => { const e = m.S?.etf, nm = m.etf?.short || '0050'; return `${m.label}：${e ? `${Math.round(m.S.summary.paper.etf).toLocaleString('en-US')}，${e.shares > 0 ? `持有 ${nm}${e.want ? '' : '（下一個交易日開盤賣出）'}` : e.want ? `現金（下一個交易日開盤買進 ${nm}）` : '保留現金'}` : '還沒開始'}`; }),
  ...state.sleeves.map(x => `${x.label}：${x.started ? `${Math.round(x.paper).toLocaleString('en-US')}，持有 ${x.holdings} 檔，待成交 ${x.pending} 張` : '還沒開始'}`),
  ...notes,
];
writeJson('run.json', { at: now, ok: true, notes: lines });
console.log(lines.join('\n'));
const f = process.env.GITHUB_STEP_SUMMARY;
if (f) fs.appendFileSync(f, `## ${NAME}合計\n\n${lines.map(l => `- ${l}`).join('\n')}\n`);
