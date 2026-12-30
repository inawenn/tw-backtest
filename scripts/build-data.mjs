// 在 GitHub Actions 上執行（不在個人電腦上跑）：從 Yahoo Finance 下載加權指數、0050 與上市櫃普通股的日資料，
// 整理成網站用的壓縮資料檔 site/data/market.json.gz（模擬下單用的 00631L 另存 etf-00631L.json.gz）。單檔下載失敗時沿用上次的快取（.cache/yahoo）。
// 用法：node scripts/build-data.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { FOREIGN_SOURCES, fetchInstDay } from './foreign.mjs';
import { REV_PAGES, fetchRevPage, ymAdd } from './revenue.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.cache', 'yahoo');
const OUT = path.join(ROOT, 'site', 'data');
const FROM = '2016-01-01';
const POOL_START = 240;   // 從第 240 個交易日起算成交值排名
const POOL_KEEP = 250;    // 曾進入「股價 ≥ 10 元、近 20 日平均成交值前 250 名」的股票才放進網站資料
const PRICE_FLOOR = 10;
const HISTORY_KEEP = 260; // 第一次進榜前保留 260 根日 K，供均線與漲幅計算
// 普通股：四碼、非 0 開頭；91xx 與名稱帶「-DR」的是台灣存託憑證（TDR），不算普通股
const COMMON = /^[1-9]\d{3}$/;
const isCommon = (id, name = '') => COMMON.test(id) && !/^91/.test(id) && !/-?DR$/i.test(name);
const HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const CONCURRENCY = 4, GAP_MS = 120;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
function taipeiNow() {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(fmt.formatToParts(new Date()).filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` };
}
const NOW = taipeiNow();
const LAST_OK = NOW.hm >= '14:00' ? NOW.date : addDays(NOW.date, -1); // 盤中的當日資料不算

/* ---------- 股票清單：內建清單＋證交所／櫃買中心最新清單 ---------- */
async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
async function loadUniverse() {
  const seed = JSON.parse(fs.readFileSync(path.join(ROOT, 'data-src', 'universe.json'), 'utf8')).filter(s => s?.id && isCommon(s.id, s.name));
  const byId = new Map(seed.map(s => [s.id, { id: s.id, name: s.name || '', sector: s.sector || '', market: s.market || '上市' }]));
  const pick = (row, re) => { const k = Object.keys(row).find(x => re.test(x)); return k ? String(row[k]).trim() : ''; };
  const sources = [
    ['https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL', '上市', /^Code$/i, /^Name$/i],
    ['https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes', '上櫃', /CompanyCode$|^Code$/i, /CompanyName$|^Name$/i],
  ];
  for (const [url, market, codeRe, nameRe] of sources) {
    try {
      const rows = await getJson(url);
      let added = 0;
      for (const r of rows) {
        const id = pick(r, codeRe), name = pick(r, nameRe);
        if (!isCommon(id, name)) continue;
        const cur = byId.get(id);
        if (!cur) { byId.set(id, { id, name, sector: '', market }); added++; }
        else { if (name) cur.name = name; cur.market = market; }
      }
      console.log(`[清單] ${market}：${rows.length} 筆，新增 ${added} 檔`);
    } catch (e) {
      console.log(`[清單] ${market} 下載失敗（${e.message}），沿用內建清單`);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/* ---------- Yahoo Finance 日資料 ---------- */
let queue = Promise.resolve(), nextAt = 0;
async function paced(fn) {
  const prev = queue;
  let release;
  queue = new Promise(r => (release = r));
  await prev;
  try {
    const wait = Math.max(0, nextAt - Date.now());
    if (wait) await sleep(wait);
    nextAt = Date.now() + GAP_MS;
  } finally { release(); }
  return fn();
}
function parseChart(res) {
  const ts = res?.timestamp || [], q = res?.indicators?.quote?.[0] || {}, aj = res?.indicators?.adjclose?.[0]?.adjclose || [];
  const rows = new Map();
  for (let i = 0; i < ts.length; i++) {
    const c = Number(q.close?.[i]);
    if (!(c > 0) || !Number.isFinite(Number(ts[i]))) continue;
    const date = new Date(Number(ts[i]) * 1000 + 8 * 3600e3).toISOString().slice(0, 10); // 台北日期
    if (date < FROM || date > LAST_OK) continue;
    const o = Number(q.open?.[i]), v = Number(q.volume?.[i]), a = Number(aj[i]);
    rows.set(date, [date, o > 0 ? o : c, c, a > 0 ? a : c, v > 0 ? v : 0]);
  }
  return [...rows.values()].sort((x, y) => (x[0] < y[0] ? -1 : 1));
}
async function fetchChart(symbol) {
  const p1 = Math.floor(Date.parse(FROM + 'T00:00:00Z') / 1000), p2 = Math.floor(Date.now() / 1000) + 86400;
  const query = `/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${p1}&period2=${p2}&interval=1d&events=div%2Csplits&includeAdjustedClose=true`;
  let err = null;
  for (let a = 0; a < 6; a++) {
    try {
      const r = await paced(() => fetch(HOSTS[a % HOSTS.length] + query, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(45000) }));
      if (r.status === 404) return [];
      if (r.status === 429 || r.status >= 500) { err = new Error(`HTTP ${r.status}`); await sleep(3000 + a * 3000); continue; }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const body = await r.json().catch(() => null), result = body?.chart?.result?.[0];
      if (!result) {
        if (/not found/i.test(JSON.stringify(body?.chart?.error || ''))) return [];
        throw new Error('回應格式異常');
      }
      return parseChart(result);
    } catch (e) {
      err = e;
      await sleep(1500 * (a + 1));
    }
  }
  throw err || new Error('下載失敗');
}
const cacheFile = name => path.join(CACHE, `${name.replace(/[^\w.-]/g, '_')}.json`);
function readCache(name) { try { return JSON.parse(fs.readFileSync(cacheFile(name), 'utf8')); } catch { return null; } }
async function getSeries(name, symbol, stats) {
  try {
    const rows = await fetchChart(symbol);
    if (rows.length) { fs.writeFileSync(cacheFile(name), JSON.stringify(rows)); stats.fresh++; return rows; }
    stats.empty++;
    return readCache(name) || [];
  } catch (e) {
    const cached = readCache(name);
    if (cached?.length) { stats.cached++; return cached; }
    stats.failed.push(`${symbol}：${e.message}`);
    return [];
  }
}

/* ---------- 主流程 ---------- */
fs.mkdirSync(CACHE, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
const t0 = Date.now();
const universe = await loadUniverse();
const stats = { fresh: 0, cached: 0, empty: 0, failed: [] };
console.log(`[下載] ${universe.length} 檔，${FROM} → ${LAST_OK}`);

const taiexRows = await getSeries('TWII', '^TWII', stats);
const etfRows = await getSeries('0050', '0050.TW', stats);
if (taiexRows.length < 1000 || etfRows.length < 1000) throw new Error('加權指數或 0050 資料不足，停止更新（網站保留上一版）');

const series = new Array(universe.length);
let cursor = 0, done = 0;
async function worker() {
  while (cursor < universe.length) {
    const k = cursor++, s = universe[k];
    series[k] = await getSeries(s.id, `${s.id}${s.market === '上櫃' ? '.TWO' : '.TW'}`, stats);
    if (++done % 200 === 0) console.log(`[下載] ${done}/${universe.length}　新抓 ${stats.fresh}　用快取 ${stats.cached}　無資料 ${stats.empty}　失敗 ${stats.failed.length}`);
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
const withData = series.filter(r => r?.length).length;
console.log(`[下載] 完成：有資料 ${withData} 檔，新抓 ${stats.fresh}、用快取 ${stats.cached}、無資料 ${stats.empty}、失敗 ${stats.failed.length}，${Math.round((Date.now() - t0) / 1000)} 秒`);
if (stats.failed.length) console.log('[下載] 失敗：' + stats.failed.slice(0, 15).join('；'));
if (withData < universe.length * 0.6) throw new Error(`只有 ${withData} 檔有資料，停止更新（網站保留上一版）`);

// 交易日曆：加權指數的日期，剔除全市場幾乎都沒有資料的日子（Yahoo 偶有缺漏）
const cover = new Map();
for (const rows of series) if (rows) for (const r of rows) cover.set(r[0], (cover.get(r[0]) || 0) + 1);
const minCover = Math.max(50, Math.floor(universe.length * 0.02));
const cal = [...new Set(taiexRows.map(r => r[0]))].sort().filter(d => (cover.get(d) || 0) >= minCover);
const N = cal.length, calIdx = new Map(cal.map((d, i) => [d, i]));
console.log(`[整理] 交易日 ${N} 天（${cal[0]} → ${cal[N - 1]}）`);

// 0050（和模擬下單用的 00631L）補洞：Yahoo 偶爾整天給空值（例如 2026-12-21，證交所那天有成交），改向證交所補那個月（每月一次請求，新的月份先補，每次最多 6 個月）。
// 還原價＝證交所收盤 × 前後交易日的還原因子；前後因子不同時，用證交所的漲跌判斷那天是不是除息日。補不到就照舊留空（回測與模擬下單都會沿用前一天）
// 證交所是當時的實際價格，Yahoo 的價格已經按分割整段調整過（例如 0050 2025 年 1 拆 4、00631L 2026 年 1 拆 22）：
// 用同一個月裡兩邊都有的前後交易日算出比例 s（平常是 1），把證交所的價格換到 Yahoo 的尺度；候選比例（1 和前後交易日的比例）取和前一天價格接得上的那個
// （分割常停止交易幾天，證交所那幾天沒有成交，最近的交易日可能在分割的另一邊）
async function fillEtfGaps(rows, stockNo = '0050') {
  const have = new Set(rows.map(r => r[0])), gaps = cal.filter(d => !have.has(d) && d >= (rows[0]?.[0] || ''));
  if (!gaps.length) return;
  // 前後交易日只看 Yahoo 原本就有的（rows 補進去的會排在最後，找「前一天」會找錯）
  const base = rows.slice(), yahoo = new Map(base.map(r => [r[0], r]));
  const months = [...new Set(gaps.map(d => d.slice(0, 7)))].reverse(), filled = [];
  for (const ym of months.slice(0, 6)) {
    try {
      const body = await getJson(`https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY?date=${ym.replace('-', '')}01&stockNo=${stockNo}&response=json`);
      const num = v => Number(String(v).replace(/[^\d.\-]/g, '')), tw = new Map();
      for (const r of body?.data || []) {
        const m = String(r[0]).match(/^(\d+)\/(\d+)\/(\d+)$/), date = m && `${Number(m[1]) + 1911}-${m[2]}-${m[3]}`;
        if (date) tw.set(date, { o: num(r[3]), c: num(r[6]), chg: num(r[7]), vol: num(r[1]), x: /X/i.test(String(r[7])) });
      }
      const both = [...tw.keys()].filter(d => yahoo.has(d) && tw.get(d).c > 0).sort(), ratio = d => (d ? yahoo.get(d)[2] / tw.get(d).c : null);
      for (const [date, x] of tw) {
        if (have.has(date) || !gaps.includes(date) || !(x.c > 0)) continue;
        const prev = base.findLast(y => y[0] < date), next = base.find(y => y[0] > date), ref = (prev || next)?.[2];
        const cands = [1, ratio(both.filter(d => d < date).at(-1)), ratio(both.find(d => d > date))].filter(v => v > 0);
        let s = cands.reduce((a, v) => (ref && Math.abs(Math.log(x.c * v / ref)) < Math.abs(Math.log(x.c * a / ref)) ? v : a));
        const n = Math.round(1 / s);
        if (Math.abs(s - 1) < 0.005) s = 1; else if (n >= 2 && Math.abs(s * n - 1) < 0.005) s = 1 / n;
        const c = x.c * s, o = x.o > 0 ? x.o * s : c;
        const fp = prev ? prev[3] / prev[2] : null, fn = next ? next[3] / next[2] : null;
        const exDay = x.x || (prev && Number.isFinite(x.chg) && Math.abs((x.c - x.chg) * s - prev[2]) > 0.011 * s);
        const f = fp != null && fn != null && Math.abs(fp / fn - 1) <= 2e-4 ? fn : exDay ? (fn ?? fp) : (fp ?? fn);
        rows.push([date, o, c, f != null ? c * f : c, x.vol > 0 ? x.vol / s : 0]);
        have.add(date); filled.push(s === 1 ? date : `${date}（價格 ×${+s.toFixed(4)} 換成分割後的尺度）`);
      }
    } catch (e) {
      console.log(`[${stockNo}] ${ym} 向證交所補資料失敗（${e.message}）`);
    }
    await sleep(3500);
  }
  rows.sort((x, y) => (x[0] < y[0] ? -1 : 1));
  const left = gaps.filter(d => !have.has(d));
  console.log(`[${stockNo}] Yahoo 缺 ${gaps.length} 天，向證交所補了 ${filled.length} 天${filled.length ? `（${filled.join('、')}）` : ''}${left.length ? `；還缺 ${left.slice(-10).join('、')}` : ''}`);
}
await fillEtfGaps(etfRows);

// 每檔對齊到交易日曆
const stocks = universe.map((s, k) => {
  const rows = (series[k] || []).filter(r => calIdx.has(r[0]));
  const n = rows.length, t = new Int32Array(n), map = new Int32Array(N).fill(-1), pm = new Float64Array(n + 1);
  rows.forEach((r, i) => { t[i] = calIdx.get(r[0]); map[t[i]] = i; pm[i + 1] = pm[i] + Math.round(r[4] * r[2]); });
  return { ...s, rows, n, t, map, pm, firstIn: -1 };
});

// 哪些股票曾進入成交值前 POOL_KEEP 名
for (let t = POOL_START; t < N; t++) {
  const list = [];
  for (const st of stocks) {
    const i = st.map[t];
    if (i < 19 || st.map[t - 19] !== i - 19 || st.rows[i][2] < PRICE_FLOOR) continue;
    list.push([(st.pm[i + 1] - st.pm[i - 19]) / 20, st, i]);
  }
  list.sort((a, b) => b[0] - a[0]);
  for (const [, st, i] of list.slice(0, POOL_KEEP)) if (st.firstIn < 0) st.firstIn = i;
}

// 編碼：收盤價 ×100 逐日差分（停牌日為 null）、開盤 − 收盤（×100）、成交值（十萬元）、還原因子分段 [相對位置, 因子]
const out = [];
for (const st of stocks) {
  if (st.firstIn < 0) continue;
  const k0 = Math.max(0, st.firstIn - HISTORY_KEEP), s = st.t[k0], last = st.t[st.n - 1];
  const c = [], o = [], m = [], f = [];
  let prev = null, seg = null;
  const closeSeg = () => { if (seg) f.push([seg.k, Number((seg.sum / seg.cnt).toPrecision(8))]); };
  for (let t = s; t <= last; t++) {
    const i = st.map[t];
    if (i < 0) { c.push(null); o.push(0); m.push(0); continue; }
    const [, op, cl, aj, vol] = st.rows[i], cc = Math.round(cl * 100), ratio = aj / cl;
    c.push(prev === null ? cc : cc - prev); prev = cc;
    o.push(Math.round(op * 100) - cc);
    m.push(Math.round((vol * cl) / 1e5));
    if (!seg || Math.abs(ratio / seg.ref - 1) > 2e-4) { closeSeg(); seg = { k: t - s, ref: ratio, sum: 0, cnt: 0 }; }
    seg.ref = ratio; seg.sum += ratio; seg.cnt++;
  }
  closeSeg();
  out.push({ id: st.id, name: st.name, sector: st.sector, market: st.market, s, b0: k0, c, o, m, f });
}

const byDate = rows => new Map(rows.map(r => [r[0], r]));
const tx = byDate(taiexRows), ex = byDate(etfRows), r4 = v => Math.round(v * 1e4) / 1e4;
const data = {
  v: 1, updated: new Date().toISOString(), from: FROM, cal,
  taiex: cal.map(d => (tx.has(d) ? Math.round(tx.get(d)[2] * 100) / 100 : null)),
  etf: {
    open: cal.map(d => (ex.has(d) ? r4(ex.get(d)[1]) : null)),
    close: cal.map(d => (ex.has(d) ? r4(ex.get(d)[2]) : null)),
    adj: cal.map(d => (ex.has(d) ? Math.round(ex.get(d)[3] * 1e6) / 1e6 : null)),
  },
  stocks: out,
};
const json = JSON.stringify(data), gz = zlib.gzipSync(Buffer.from(json), { level: 9 });
fs.writeFileSync(path.join(OUT, 'market.json.gz'), gz);

/* ---------- 00631L（元大台灣50正2）：模擬下單「正2開關 30%＋個股籃 70%」的正2 部分用，另存 etf-00631L.json.gz（回測網站本身不下載） ---------- */
// 和 0050 一樣從 Yahoo 下載、缺的日子向證交所補，對齊同一份交易日曆（first、last、n 讓模擬下單確認和 market.json.gz 是同一份）。
// 這段失敗不影響網站部署：沒有這個檔時，模擬下單的那個成員還沒開始就先等；已經開始的話會記成執行失敗，由每日自檢寄信
const EXTRA_ETFS = [['00631L', '元大台灣50正2']], extraEtfs = {};
for (const [id, name] of EXTRA_ETFS) {
  try {
    const rows = await getSeries(id, `${id}.TW`, stats);
    if (rows.length < 250) { console.log(`[${id}] Yahoo 只有 ${rows.length} 天資料，這次不輸出`); continue; }
    await fillEtfGaps(rows, id);
    const m = byDate(rows), x = {
      v: 1, id, name, updated: data.updated, first: cal[0], last: cal[N - 1], n: N,
      open: cal.map(d => (m.has(d) ? r4(m.get(d)[1]) : null)),
      close: cal.map(d => (m.has(d) ? r4(m.get(d)[2]) : null)),
      adj: cal.map(d => (m.has(d) ? Math.round(m.get(d)[3] * 1e6) / 1e6 : null)),
    };
    const egz = zlib.gzipSync(Buffer.from(JSON.stringify(x)), { level: 9 }), days = x.close.filter(v => v > 0).length;
    fs.writeFileSync(path.join(OUT, `etf-${id}.json.gz`), egz);
    extraEtfs[id] = { first: rows[0][0], last: rows.at(-1)[0], days, bytes: egz.length };
    console.log(`[${id}] ${days} 天（${rows[0][0]} → ${rows.at(-1)[0]}），${(egz.length / 1e3).toFixed(0)} KB`);
  } catch (e) {
    console.log(`[${id}] 輸出失敗（${e.message}），模擬下單的這部分等下一次`);
  }
}

/* ---------- 外資與投信買賣超：模擬下單「外資排名版」「營收動能＋投信」用，另存 foreign.json.gz、trust.json.gz（回測網站本身不下載） ---------- */
// 每次最多花 FOREIGN_BUDGET_MIN 分鐘（預設 10），新的日子先抓，再往回補到 2019 年初；抓過的存在 .cache/foreign、.cache/trust，下次不重抓。
// 外資和投信是同一份表的兩欄，一次請求一起存；投信是後來才加的，以前只存外資的日子會再抓一次（一樣新的先抓）。
// 兩個來源同時抓、各自每 3～4 秒一次，不造成證交所與櫃買中心負擔。這段失敗不影響網站部署。
const F_FROM = '2019-01-01', F_GAP = 3200, INST = ['foreign', 'trust'];
async function buildForeign() {
  const t1 = Date.now(), deadline = t1 + (Number(process.env.FOREIGN_BUDGET_MIN) || 10) * 60e3;
  const dates = cal.filter(d => d >= F_FROM), stat = {};
  const dirOf = (kind, src) => path.join(ROOT, '.cache', kind, src), fileOf = (kind, src, d) => path.join(dirOf(kind, src), `${d}.json`);
  const done = (src, d) => INST.every(kind => fs.existsSync(fileOf(kind, src, d)));
  await Promise.all(Object.keys(FOREIGN_SOURCES).map(async src => {
    for (const kind of INST) fs.mkdirSync(dirOf(kind, src), { recursive: true });
    const s = (stat[src] = { got: 0, empty: 0, notYet: 0, failed: 0, note: '' });
    const todo = dates.filter(d => !done(src, d)).reverse();
    let fails = 0;
    for (const d of todo) {
      if (Date.now() > deadline) break;
      try {
        const o = await fetchInstDay(src, d);
        if (o) { for (const kind of INST) fs.writeFileSync(fileOf(kind, src, d), JSON.stringify(o[kind])); s.got++; }
        else if (d < addDays(NOW.date, -7)) { for (const kind of INST) fs.writeFileSync(fileOf(kind, src, d), '{"empty":1}'); s.empty++; } // 舊的日子確定沒有資料
        else s.notYet++;                                                                                                                  // 最近幾天可能還沒公布，下次再試
        fails = 0;
      } catch (e) {
        s.failed++;
        if (++fails >= 5) { s.note = `連續失敗 5 次，這次先停（${e.message}）`; break; }
        await sleep(10000);
      }
      await sleep(F_GAP + Math.random() * 800);
    }
    s.left = Object.fromEntries(INST.map(kind => [kind, dates.filter(d => !fs.existsSync(fileOf(kind, src, d))).length]));
  }));
  // 兩個來源都有資料的日子才算；只有一邊時當作那天缺資料（排名時不算進 20 日）
  const read = (kind, src, d) => { try { const o = JSON.parse(fs.readFileSync(fileOf(kind, src, d), 'utf8')); return o.empty ? null : o; } catch { return null; } };
  const result = {};
  for (const kind of INST) {
    const fdates = [], net = Object.fromEntries(out.map(s => [s.id, []]));
    for (const d of dates) {
      const a = read(kind, 'twse', d), b = read(kind, 'tpex', d);
      if (!a || !b) continue;
      fdates.push(d);
      for (const id in net) net[id].push(Math.round((a[id] ?? b[id] ?? 0) / 1000)); // 單位：張
    }
    for (const id in net) if (!net[id].some(v => v)) delete net[id];
    const fgz = zlib.gzipSync(Buffer.from(JSON.stringify({ v: 1, unit: 1000, updated: new Date().toISOString(), dates: fdates, net })), { level: 9 });
    fs.writeFileSync(path.join(OUT, `${kind}.json.gz`), fgz);
    result[kind] = { first: fdates[0] || null, last: fdates.at(-1) || null, days: fdates.length, of: dates.length, bytes: fgz.length };
  }
  const srcLine = Object.entries(stat).map(([k, s]) => `${FOREIGN_SOURCES[k].name} 新抓 ${s.got}、沒資料 ${s.empty}、還沒公布 ${s.notYet}、失敗 ${s.failed}、還缺外資 ${s.left.foreign}／投信 ${s.left.trust} 天${s.note ? `（${s.note}）` : ''}`).join('；');
  const F = result.foreign, T = result.trust;
  console.log(`[外資] ${F.days}/${F.of} 天（${F.first} → ${F.last}）；[投信] ${T.days}/${T.of} 天（${T.first} → ${T.last}）；${((F.bytes + T.bytes) / 1e6).toFixed(2)} MB，${Math.round((Date.now() - t1) / 1000)} 秒；${srcLine}`);
  return { ...F, trust: T, srcLine };
}
/* ---------- 月營收：月營收動能（回測網站的方案與模擬下單）用，另存 revenue.json.gz ---------- */
// 每月 4 頁（上市、上櫃 × 本國、KY），新的月份先抓、再往回補到 2017 年 1 月，每 2.5～3.5 秒一次；和外資同時抓（不同主機）。
// 次月 15 日以後抓到的才算定稿存進 .cache/revenue；之前抓到的（公告期間）下次會重抓。這段失敗不影響網站部署。
const R_FROM = '2017-01', R_GAP = 2500;
async function buildRevenue() {
  const t1 = Date.now(), deadline = t1 + (Number(process.env.REVENUE_BUDGET_MIN || process.env.FOREIGN_BUDGET_MIN) || 10) * 60e3;
  const dir = path.join(ROOT, '.cache', 'revenue'), fileOf = (mk, ky, ym) => path.join(dir, `${mk}${ky}_${ym}.json`);
  fs.mkdirSync(dir, { recursive: true });
  const latest = ymAdd(NOW.date.slice(0, 7), -1), months = [];
  for (let ym = R_FROM; ym <= latest; ym = ymAdd(ym, 1)) months.push(ym);
  const read = (mk, ky, ym) => { try { return JSON.parse(fs.readFileSync(fileOf(mk, ky, ym), 'utf8')); } catch { return null; } };
  const isFinal = ym => NOW.date >= `${ymAdd(ym, 1)}-15`;
  const todo = [];
  for (const ym of [...months].reverse()) for (const [mk, ky] of REV_PAGES) { const c = read(mk, ky, ym); if (!c || !c.final) todo.push([mk, ky, ym]); }
  const s = { got: 0, notYet: 0, failed: 0, note: '' };
  let fails = 0;
  // 失敗的頁面在最後重試一次：中間缺一頁，網站就只能用缺口之後的連續月份
  const retry = [];
  const queue = todo.map(x => [...x, false]);
  for (let qi = 0; qi < queue.length; qi++) {
    const [mk, ky, ym, again] = queue[qi];
    if (Date.now() > deadline) break;
    if (again && qi === todo.length) await sleep(15000);
    try {
      const rows = await fetchRevPage(mk, ky, ym);
      if (rows) { fs.writeFileSync(fileOf(mk, ky, ym), JSON.stringify({ final: isFinal(ym), at: new Date().toISOString(), rows })); s.got++; }
      else if (!isFinal(ym)) s.notYet++;                                                                      // 還沒公告
      else { fs.writeFileSync(fileOf(mk, ky, ym), JSON.stringify({ final: true, at: new Date().toISOString(), rows: {} })); s.got++; } // 舊月份確定沒有這頁
      fails = 0;
    } catch (e) {
      if (!again) { queue.push([mk, ky, ym, true]); retry.push(`${mk}${ky} ${ym}`); } else s.failed++;
      if (++fails >= 5) { s.note = `連續失敗 5 次，這次先停（${e.message}）`; break; }
      await sleep(8000);
    }
    await sleep(R_GAP + Math.random() * 1000);
  }
  if (retry.length) s.note = [s.note, `重試 ${retry.join('、')}`].filter(Boolean).join('；');
  // 從最新一個有資料的月份往回，取上市與上櫃本國公司兩頁都有的連續月份
  const have = ym => read('sii', 0, ym) && read('otc', 0, ym);
  let last = months.length - 1;
  while (last >= 0 && !have(months[last])) last--;
  let first = last;
  while (first > 0 && have(months[first - 1])) first--;
  const rmonths = last >= 0 ? months.slice(first, last + 1) : [];
  const rev = Object.fromEntries(out.map(st => [st.id, []]));
  for (const ym of rmonths) {
    const all = {};
    for (const [mk, ky] of REV_PAGES) Object.assign(all, read(mk, ky, ym)?.rows || {});
    for (const id in rev) rev[id].push(all[id] || 0);
  }
  for (const id in rev) if (!rev[id].some(v => v)) delete rev[id];
  // 最新月份的完整度：和前一個月比，有營收的公司數
  const count = k => Object.values(rev).filter(a => a[k] > 0).length, n = rmonths.length;
  const cover = n >= 2 ? Math.round((count(n - 1) / Math.max(1, count(n - 2))) * 1000) / 1000 : null;
  const rgz = zlib.gzipSync(Buffer.from(JSON.stringify({ v: 1, unit: 1000, updated: new Date().toISOString(), months: rmonths, rev })), { level: 9 });
  fs.writeFileSync(path.join(OUT, 'revenue.json.gz'), rgz);
  const left = todo.length - s.got - s.notYet;
  const info = { first: rmonths[0] || null, last: rmonths.at(-1) || null, months: n, of: months.length, cover, bytes: rgz.length };
  const line = `新抓 ${s.got} 頁、還沒公告 ${s.notYet}、失敗 ${s.failed}、還缺約 ${Math.max(0, left)} 頁${s.note ? `（${s.note}）` : ''}`;
  console.log(`[月營收] ${n}/${months.length} 個月（${info.first} → ${info.last}），最新月份完整度 ${cover ?? '—'}，${(rgz.length / 1e3).toFixed(0)} KB，${Math.round((Date.now() - t1) / 1000)} 秒；${line}`);
  return { ...info, line };
}

let foreign = null, revenue = null;
await Promise.all([
  buildForeign().then(x => { foreign = x; }, e => console.log(`[外資] 失敗（${e.message}），這次不更新外資資料`)),
  buildRevenue().then(x => { revenue = x; }, e => console.log(`[月營收] 失敗（${e.message}），這次不更新月營收資料`)),
]);

const meta = { updated: data.updated, lastDate: cal[N - 1], firstDate: cal[0], stocks: out.length, universe: universe.length, version: `${cal[N - 1]}-${Date.now().toString(36)}`, bytes: gz.length, foreign: foreign && { first: foreign.first, last: foreign.last, days: foreign.days, of: foreign.of, bytes: foreign.bytes }, trust: foreign?.trust || null, revenue: revenue && { first: revenue.first, last: revenue.last, months: revenue.months, of: revenue.of, cover: revenue.cover, bytes: revenue.bytes }, etfs: extraEtfs };
fs.writeFileSync(path.join(OUT, 'meta.json'), JSON.stringify(meta));
console.log(`[完成] 網站資料 ${out.length} 檔，原始 ${(json.length / 1e6).toFixed(1)} MB，壓縮後 ${(gz.length / 1e6).toFixed(2)} MB，資料到 ${cal[N - 1]}`);
const summary = process.env.GITHUB_STEP_SUMMARY;
if (summary) fs.appendFileSync(summary, `## 資料\n\n- 資料到 **${cal[N - 1]}**（${N} 個交易日，從 ${cal[0]} 起）\n- 股票清單 ${universe.length} 檔，有資料 ${withData} 檔，放進網站 ${out.length} 檔\n- 新抓 ${stats.fresh}、用快取 ${stats.cached}、無資料 ${stats.empty}、失敗 ${stats.failed.length}\n- 壓縮後 ${(gz.length / 1e6).toFixed(2)} MB\n${foreign ? `- 外資買賣超 ${foreign.days}/${foreign.of} 天（${foreign.first} → ${foreign.last}）、投信買賣超 ${foreign.trust.days}/${foreign.trust.of} 天（${foreign.trust.first} → ${foreign.trust.last}）：${foreign.srcLine}\n` : '- 外資與投信買賣超：這次沒有更新\n'}${revenue ? `- 月營收 ${revenue.months}/${revenue.of} 個月（${revenue.first} → ${revenue.last}，最新月份完整度 ${revenue.cover ?? '—'}）：${revenue.line}\n` : '- 月營收：這次沒有更新\n'}${EXTRA_ETFS.map(([id]) => (extraEtfs[id] ? `- ${id}：${extraEtfs[id].days} 天（${extraEtfs[id].first} → ${extraEtfs[id].last}）\n` : `- ${id}：這次沒有輸出\n`)).join('')}\n`);
