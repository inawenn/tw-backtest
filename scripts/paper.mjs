// 模擬下單紀錄：每個交易日收盤後在 GitHub Actions 上跑（不在個人電腦上跑，也不會送出任何真實委託）。
// 依 config.json 的策略（預設強勢股輪動 v3.1；也有外資排名、月營收動能）與大盤開關（0050，或 config 指定的 ETF）的規則，
// 替一個模擬帳戶排出下一個交易日要下的單，隔天收盤後用 Yahoo 每分鐘資料記下 12:00 的實際成交價（大盤開關的 ETF 用開盤價），並和同一段期間的回測比較。
// 規則、漲跌停判斷與選股都直接用 site/engine.js，和回測網站同一份。
// 用法：node scripts/paper.mjs（帳戶金額在 paper/config.json；紀錄寫在 paper/）
//       PAPER_DIR=paper-foreign node scripts/paper.mjs ——外資排名版（同樣的候選改依外資近 20 日買超比例排名，只有強勢股部分，和 v3.1 並排觀察）
//       PAPER_DIR=paper-revmom node scripts/paper.mjs ——月營收動能版（FinLab 公開規則，每月 11 日後第一個交易日換股，只有強勢股部分，並排觀察）
//       PAPER_DIR=paper-mix82／paper-mix73 node scripts/paper.mjs ——大盤開關 80%／70%＋月營收動能 20%／30%（App 自動選股的建議比例）
//       PAPER_DIR=paper-basket/<成員> node scripts/paper.mjs ——個股籃的四個成員各自記帳，之後由 scripts/paper-basket.mjs 合成一個帳戶
//       PAPER_DIR=paper-lev30/lev node scripts/paper.mjs ——大盤開關改抱 00631L（config.json 的 etf），其他規則和 0050 部分相同
// 檢查：PAPER_REPLAY_DAYS=60 PAPER_DIR=暫存資料夾 node scripts/paper.mjs ——把最近 60 個交易日當成每天跑一次重播，結果和回測比對（不寫進 paper/）
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { decode, run, sanitize, weekKey, FEE, TAX, ETF_TAX, REASONS, aboveMa, attachForeign, attachRevenue, attachTrust, canFill, isRevDay, makePasses, rankList, revRank, roundTick, sma, ymAdd } from '../site/engine.js';
import { fetchInstDay } from './foreign.mjs';
import { REV_PAGES, fetchRevPage } from './revenue.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = process.env.PAPER_DIR ? path.resolve(process.env.PAPER_DIR) : path.join(ROOT, 'paper');
const REPO = process.env.GITHUB_REPOSITORY || 'inawenn/tw-backtest';
const [OWNER, NAME] = REPO.split('/');
const SITE = process.env.PAPER_SITE || `https://${OWNER}.github.io/${NAME}/`;
const EVENT = process.env.GITHUB_EVENT_NAME || 'local';
const YAHOO = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// 策略：config.json 沒有 strategy 時就是強勢股輪動 v3.1（和回測網站的預設方案相同，參數不調）。
// paper-foreign/ 的帳戶用 { "rankBy": "foreign20" }：同樣的候選，改依外資近 20 日買超比例排名（觀察用）
const CONFIG0 = (() => { try { return JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8')) || {}; } catch { return {}; } })();
const STRATEGY = CONFIG0.strategy && typeof CONFIG0.strategy === 'object' ? CONFIG0.strategy : {};
const P = sanitize(STRATEGY);
const K = P.pickMax;
const FOREIGN = P.rankBy === 'foreign20';
const REVMOM = P.mode === 'revmom';
const TRUST = REVMOM && P.revRankBy === 'trust';   // 營收動能＋投信：排名要用投信近 20 日買超
const LABEL = String(CONFIG0.label || '強勢股輪動 v3.1');
// 個股那部分的名稱（state 裡一律叫 strong；給人看的 CSV、摘要用這個，月營收的帳戶才不會寫成「強勢股」）
const STRONG_NAME = REVMOM ? '月營收個股' : FOREIGN ? '外資排名個股' : '強勢股';
// 大盤開關那部分抱的 ETF：預設 0050；config.json 的 etf 可換成別檔（paper-lev30/lev/ 用 00631L 元大台灣50正2）。
// 加權指數季線開關、每週判斷、隔天開盤成交都不變，只換抱的東西；網頁的「比 0050」仍用 0050 的含息價（M.bench）
const ETF = { id: '0050', name: '元大台灣50', short: '0050', ...(CONFIG0.etf && typeof CONFIG0.etf === 'object' ? CONFIG0.etf : {}) };
const ETF_ALT = ETF.id !== '0050';
const WAIT_UNTIL = '20:45';       // 持股的當天資料還沒到齊時，傍晚那次先不記，等 21:00 那次
const RUNS_KEEP = 120;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const r2 = v => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const money = v => Math.round(v);
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const weekday = d => new Date(d + 'T00:00:00Z').getUTCDay();
const pct = v => (Number.isFinite(v) ? `${v > 0 ? '+' : ''}${v.toFixed(2)}%` : '—');
const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const taipei = iso => new Date(Date.parse(iso) + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
function taipeiNow() {
  const s = new Date(Date.now() + 8 * 3600e3).toISOString();
  return { date: s.slice(0, 10), hm: s.slice(11, 16) };
}

const readJson = (name, fallback) => { try { return JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8')); } catch { return fallback; } };
// 先寫暫存檔再改名：執行被中斷（逾時、取消）時，紀錄檔不會只寫一半
const writeText = (name, text) => { const file = path.join(DIR, name), tmp = `${file}.tmp`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); };
const writeJson = (name, v) => writeText(name, JSON.stringify(v, null, 1) + '\n');

async function getJson(url, { tries = 3, timeout = 30000 } = {}) {
  let err = null;
  for (let a = 0; a < tries; a++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(timeout) });
      if (r.status >= 400 && r.status < 500 && r.status !== 429) return null; // 查無資料或超出範圍：不用再試
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      err = e;
      if (a + 1 < tries) await sleep(1500 * (a + 1));
    }
  }
  throw err;
}

// 模擬帳戶的紀錄：沒有檔案＝還沒開始；有檔案卻讀不懂（只寫一半、合併衝突）就停下來，
// 絕不當成新帳戶重新開始（那會蓋掉所有舊紀錄）。這次執行算失敗，每日自檢會寄信
function readState() {
  const file = path.join(DIR, 'state.json');
  if (!fs.existsSync(file)) return null;
  let s = null;
  try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 下面報錯 */ }
  if (s && typeof s === 'object' && Array.isArray(s.orders) && Array.isArray(s.daily) && s.daily.length && s.strong && s.etf) return s;
  throw new Error(`${path.basename(DIR)}/state.json 讀不懂（可能只存了一半或合併衝突）。為了不蓋掉舊紀錄，這次不記；請從 Git 歷史還原這個檔案`);
}

/* ---------- 交易日曆：平日扣掉證交所公告的休市日 ---------- */
async function loadHolidays(now, notes) {
  const saved = readJson('holidays.json', { closed: [], years: [] });
  const closed = new Set(saved.closed || []), years = new Set(saved.years || []);
  const y = Number(now.date.slice(0, 4));
  let changed = false;
  for (const year of [y, y + 1]) {
    try {
      const body = await getJson(`https://www.twse.com.tw/rwd/zh/holidaySchedule/holidaySchedule?date=${year}0101&response=json`, { tries: 2, timeout: 15000 });
      const rows = body?.stat === 'ok' && Array.isArray(body.data) ? body.data : [];
      if (!rows.length) continue;
      for (const row of rows) {
        const d = String(row?.[0] || '').trim(), name = String(row?.[1] || '');
        // 名稱含「交易日」的是開始／最後交易日，照常交易
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || /交易日/.test(name) || closed.has(d)) continue;
        closed.add(d); changed = true;
      }
      if (!years.has(String(year))) { years.add(String(year)); changed = true; }
    } catch (e) {
      if (!years.has(String(year))) notes.push(`證交所 ${year} 年休市表沒抓到（${e.message}），暫時只排除週末`);
    }
  }
  if (changed) writeJson('holidays.json', { ...saved, source: saved.source || '證交所市場開休市日期', years: [...years].sort(), closed: [...closed].sort() });
  return closed;
}
const isTradingDay = (d, closed) => { const w = weekday(d); return w >= 1 && w <= 5 && !closed.has(d); };
function nextTradingDay(d, closed) {
  let x = d;
  for (let k = 0; k < 40; k++) { x = addDays(x, 1); if (isTradingDay(x, closed)) return x; }
  return addDays(d, 1);
}

/* ---------- 臨時休市（颱風、地震等）：證交所年度休市表沒有，事後用證交所每日市場成交資訊判斷 ---------- */
// 最近 10 天內、休市表上是交易日、回測網站資料卻沒有的平日，證交所「每日市場成交資訊」（收盤後就有）也沒有那一天 → 那天沒開盤，
// 記進 holidays.json（closed 與 sudden）。之後「下一個交易日」會跳過那天，每日自檢也不會以為紀錄落後；排在那天的單照舊在下一個交易日成交。
// 當天要 17:00 以後才判斷。查不到、這個月還沒有交易日、或成交資訊還沒更新到回測資料的最後一天時不下結論。
// 成交資訊裡還沒有更晚的交易日時先記成暫定（sure: false），之後每次執行再確認；後來查到那天有成交（或回測資料有那天）就拿掉。
// 出任何錯都只寫進註記，不影響記帳。
const SUDDEN_DAYS = 10, SUDDEN_AFTER = '17:00';
const FMTQIK_URL = 'https://www.twse.com.tw/rwd/zh/afterTrading/FMTQIK';
async function markSudden(now, closed, M, notes) {
  try {
    const saved = readJson('holidays.json', {}) || {};
    const before = JSON.stringify(saved.sudden || []);
    let sudden = (Array.isArray(saved.sudden) ? saved.sudden : []).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(String(x?.date || '')));
    const have = new Set(M.cal), haveLast = M.cal[M.N - 1] || '';
    const official = new Set([...closed].filter(d => !sudden.some(x => x.date === d)));
    const added = [], removed = sudden.filter(x => have.has(x.date)).map(x => x.date);
    sudden = sudden.filter(x => !have.has(x.date));
    const until = now.hm >= SUDDEN_AFTER ? now.date : addDays(now.date, -1), want = [];
    for (let d = addDays(now.date, -SUDDEN_DAYS); d <= until; d = addDays(d, 1)) {
      if (isTradingDay(d, official) && !have.has(d) && !sudden.some(x => x.date === d && x.sure)) want.push(d);
    }
    for (const mo of [...new Set(want.map(d => d.slice(0, 7)))]) {
      let body;
      try { body = await getJson(`${FMTQIK_URL}?date=${mo.replace('-', '')}01&response=json`, { tries: 2, timeout: 15000 }); }
      catch (e) { notes.push(`證交所 ${mo} 每日市場成交資訊查不到（${e.message}），這次不判斷臨時休市`); continue; }
      const days = (body?.stat === 'OK' && Array.isArray(body.data) ? body.data : [])
        .map(r => /^(\d{2,3})\/(\d{1,2})\/(\d{1,2})$/.exec(String(r?.[0] ?? '').trim())).filter(Boolean)
        .map(m => `${Number(m[1]) + 1911}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`).sort();
      if (!days.length || (haveLast.startsWith(mo) && days.at(-1) < haveLast)) continue;
      for (const d of want.filter(x => x.startsWith(mo))) {
        const had = sudden.find(x => x.date === d);
        if (days.includes(d)) { if (had) { sudden = sudden.filter(x => x !== had); removed.push(d); } continue; }
        const sure = days.at(-1) > d;
        if (had) { had.sure = had.sure || sure; continue; }
        sudden.push({ date: d, sure, note: '證交所每日市場成交資訊沒有這一天（颱風等臨時休市）' });
        added.push(d);
      }
    }
    sudden.sort((a, b) => a.date.localeCompare(b.date));
    for (const d of removed) closed.delete(d);
    for (const x of sudden) closed.add(x.date);
    if (JSON.stringify(sudden) !== before) writeJson('holidays.json', { ...saved, closed: [...closed].sort(), sudden });
    if (added.length) notes.push(`${added.join('、')} 證交所沒有開盤（每日市場成交資訊沒有這天，可能是颱風等臨時休市），記進休市表；排在那天的單在下一個交易日成交`);
    if (removed.length) notes.push(`${removed.join('、')} 其實有開盤，從臨時休市拿掉`);
  } catch (e) {
    notes.push(`判斷臨時休市時出錯（${e?.message || e}），這次略過`);
  }
}

/* ---------- 資料：直接用回測網站已部署的資料檔 ---------- */
async function loadMarket(now, closed) {
  // 部署剛完成時 Pages 可能還是舊檔：由部署觸發、今天是交易日而資料還沒到今天時，等一下再看
  const expect = EVENT === 'workflow_run' && isTradingDay(now.date, closed) && now.hm >= '15:00' ? now.date : null;
  let meta = null;
  for (let a = 0; a < 6; a++) {
    meta = await getJson(`${SITE}data/meta.json?t=${Date.now()}`);
    if (!expect || meta?.lastDate >= expect || a === 5) break;
    await sleep(30000);
  }
  if (!meta?.lastDate) throw new Error('讀不到回測網站資料的日期（data/meta.json）');
  const r = await fetch(`${SITE}data/market.json.gz?v=${encodeURIComponent(meta.version || Date.now())}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(180000) });
  if (!r.ok) throw new Error(`下載回測網站資料失敗：HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  let text;
  try { text = zlib.gunzipSync(buf).toString('utf8'); } catch { text = buf.toString('utf8'); }
  const M = decode(JSON.parse(text));
  M.bench = M.etf;
  if (ETF_ALT) await loadEtf(M, meta);
  if (FOREIGN) await loadInst(M, meta, now, 'foreign');
  if (TRUST) await loadInst(M, meta, now, 'trust');
  if (REVMOM) await loadRevenue(M, meta);
  return { M, meta };
}

// 大盤開關改抱 0050 以外的 ETF：讀網站另存的 etf-<代號>.json.gz，換掉 M.etf（記帳和回測引擎都用 M.etf）。
// 還沒有這個檔、或和 market.json.gz 不是同一份（交易日曆對不上）時 M.etf 設成 null，由 main／replay 決定要等還是報錯
async function loadEtf(M, meta) {
  M.etf = null;
  const file = `etf-${ETF.id}.json.gz`;
  const r = await fetch(`${SITE}data/${file}?v=${encodeURIComponent(meta.version || Date.now())}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60000) });
  if (r.status === 404) { M.etfWhy = `回測網站還沒有 ${ETF.id} 的資料（data/${file}）`; return; }
  if (!r.ok) throw new Error(`下載 ${ETF.id} 資料失敗：HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  let X;
  try { X = JSON.parse(zlib.gunzipSync(buf).toString('utf8')); } catch { X = JSON.parse(buf.toString('utf8')); }
  if (X.n !== M.N || X.first !== M.cal[0] || X.last !== M.cal[M.N - 1]) {
    M.etfWhy = `${ETF.id} 的資料（${X.first} → ${X.last}，${X.n} 天）和回測網站的交易日曆（${M.cal[0]} → ${M.cal[M.N - 1]}，${M.N} 天）對不上`;
    return;
  }
  const num = v => (v == null ? NaN : v);
  M.etf = { open: Float64Array.from(X.open, num), close: Float64Array.from(X.close, num), adj: Float64Array.from(X.adj, num) };
}

// 外資排名版（kind＝foreign）、營收動能＋投信（kind＝trust）：讀網站另存的外資或投信資料；最新一兩天還沒進去時，直接向證交所、櫃買中心補抓（各一次請求）。
// 網站還沒有資料時 M.foreign／M.trust 留空，由 main／replay 決定要等還是報錯
const INST_NAME = { foreign: '外資', trust: '投信' };
async function loadInst(M, meta, now, kind) {
  const r = await fetch(`${SITE}data/${kind}.json.gz?v=${encodeURIComponent(meta.version || Date.now())}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(180000) });
  if (r.status === 404) return;
  if (!r.ok) throw new Error(`下載${INST_NAME[kind]}資料失敗：HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  let F;
  try { F = JSON.parse(zlib.gunzipSync(buf).toString('utf8')); } catch { F = JSON.parse(buf.toString('utf8')); }
  const have = new Set(F.dates), missing = M.cal.slice(-5).filter(d => !have.has(d) && d > (F.dates.at(-1) || ''));
  const added = [];
  for (const d of missing) {
    let a = null, b = null;
    try { a = (await fetchInstDay('twse', d))?.[kind]; await sleep(1500); b = (await fetchInstDay('tpex', d))?.[kind]; } catch { /* 還沒公布或暫時連不上：這天先不算 */ }
    if (!a || !b) continue;
    F.dates.push(d);
    const unit = F.unit || 1;
    for (const st of M.stocks) {
      const v = Math.round((a[st.id] ?? b[st.id] ?? 0) / unit);
      if (!F.net[st.id]) { if (!v) continue; F.net[st.id] = new Array(F.dates.length - 1).fill(0); }
      F.net[st.id].push(v);
    }
    for (const id of Object.keys(F.net)) while (F.net[id].length < F.dates.length) F.net[id].push(0);
    added.push(d);
  }
  (kind === 'trust' ? attachTrust : attachForeign)(M, F);
  const got = new Set(F.dates), X = M[kind];
  X.added = added;
  X.missing = missing.filter(d => !added.includes(d));
  X.recent = M.cal.slice(-20).filter(d => got.has(d)).length; // 最近 20 個交易日裡有資料的天數
  X.now = now;
}

// 月營收動能版：讀網站另存的月營收。過了每月 11 日、網站還沒有上個月的營收（或還沒收齊）時，直接向公開資訊觀測站抓那個月（4 頁）。
// 網站還沒有月營收資料時 M.revenue 留空，由 main／replay 決定要等還是報錯
async function loadRevenue(M, meta) {
  const r = await fetch(`${SITE}data/revenue.json.gz?v=${encodeURIComponent(meta.version || Date.now())}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(120000) });
  if (r.status === 404) return;
  if (!r.ok) throw new Error(`下載月營收資料失敗：HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  let R;
  try { R = JSON.parse(zlib.gunzipSync(buf).toString('utf8')); } catch { R = JSON.parse(buf.toString('utf8')); }
  const last = M.cal[M.N - 1], need = ymAdd(last.slice(0, 7), -1);
  const coverOf = ym => {
    const k = R.months.indexOf(ym);
    if (k < 1) return k < 0 ? 0 : 1;
    const a = Object.values(R.rev).filter(v => v[k] > 0).length, b = Object.values(R.rev).filter(v => v[k - 1] > 0).length;
    return b ? a / b : 0;
  };
  let added = false, err = null;
  if (Number(last.slice(8, 10)) >= P.revDay && coverOf(need) < 0.95 && (R.months.includes(need) || R.months.at(-1) === ymAdd(need, -1))) {
    try {
      const rows = {};
      for (const [mk, ky] of REV_PAGES) { const x = await fetchRevPage(mk, ky, need); if (x) Object.assign(rows, x); await sleep(2000); }
      if (Object.keys(rows).length) {
        let k = R.months.indexOf(need);
        if (k < 0) { R.months.push(need); k = R.months.length - 1; }
        for (const st of M.stocks) {
          const v = rows[st.id];
          if (!R.rev[st.id]) { if (!v) continue; R.rev[st.id] = new Array(R.months.length).fill(0); }
          while (R.rev[st.id].length < R.months.length) R.rev[st.id].push(0);
          if (v) R.rev[st.id][k] = v;
        }
        for (const id of Object.keys(R.rev)) while (R.rev[id].length < R.months.length) R.rev[id].push(0);
        added = true;
      }
    } catch (e) { err = e.message; }
  }
  attachRevenue(M, R);
  Object.assign(M.revenue, { need, cover: coverOf(need), added, err });
}
// 下一個換股日：每月 revDay 日以後的第一個交易日
function nextRevDay(date, closed) {
  let d = date;
  for (let k = 0; k < 80; k++) {
    const n = nextTradingDay(d, closed);
    if (Number(n.slice(8, 10)) >= P.revDay && (n.slice(0, 7) !== d.slice(0, 7) || Number(d.slice(8, 10)) < P.revDay)) return n;
    d = n;
  }
  return null;
}

/* ---------- 12:00 的實際成交價：Yahoo 每分鐘資料（約一週內查得到） ---------- */
const noonCache = new Map();
function pickNoon(res, date) {
  const ts = res.timestamp || [], q = res.indicators?.quote?.[0] || {}, bars = [];
  for (let k = 0; k < ts.length; k++) {
    const s = new Date((Number(ts[k]) + 8 * 3600) * 1000).toISOString();
    if (s.slice(0, 10) === date) bars.push({ hm: s.slice(11, 16), open: Number(q.open?.[k]), close: Number(q.close?.[k]) });
  }
  const at = bars.find(b => b.hm === '12:00' && b.open > 0);
  if (at) return { px: r2(at.open), minute: '12:00' };
  const before = bars.filter(b => b.hm >= '11:30' && b.hm < '12:00' && b.close > 0).at(-1);
  if (before) return { px: r2(before.close), minute: before.hm };
  const after = bars.find(b => b.hm > '12:00' && b.hm <= '12:30' && b.open > 0);
  if (after) return { px: r2(after.open), minute: after.hm };
  return null;
}
async function noonPrice(id, market, date) {
  const sym = `${id}${market === '上櫃' ? '.TWO' : '.TW'}`, key = `${sym}@${date}`;
  if (noonCache.has(key)) return noonCache.get(key);
  if (Date.now() - Date.parse(`${date}T12:00:00+08:00`) > 30 * 864e5) return null; // 每分鐘資料只留最近幾天，太舊的不用查
  const p1 = Math.floor(Date.parse(`${date}T09:00:00+08:00`) / 1000), p2 = Math.floor(Date.parse(`${date}T13:35:00+08:00`) / 1000);
  let out = null;
  for (const host of YAHOO) {
    try {
      const body = await getJson(`${host}/v8/finance/chart/${encodeURIComponent(sym)}?interval=1m&period1=${p1}&period2=${p2}`, { tries: 2 });
      const res = body?.chart?.result?.[0];
      if (res?.timestamp?.length) { out = pickNoon(res, date); break; }
    } catch { /* 換另一台主機再試 */ }
  }
  noonCache.set(key, out);
  return out;
}

/* ---------- 共用 ---------- */
function makeCtx(M, closed, now, L = M.N - 1) {
  return {
    M, closed, now, L, runAt: new Date().toISOString(), notes: [],
    dateIdx: new Map(M.cal.map((d, i) => [d, i])), byId: new Map(M.stocks.map(s => [s.id, s])),
    mkt: aboveMa(M.taiex, P.marketMa), gate: aboveMa(M.taiex, P.gateMa), passes: makePasses(P),
  };
}
// 最新一天是不是該週最後交易日，要看休市表；更早的日子看實際的交易日
const isWeekEnd = (ctx, t) => (t < ctx.M.N - 1 ? !!ctx.M.weekEnd[t] : weekKey(nextTradingDay(ctx.M.cal[t], ctx.closed)) !== weekKey(ctx.M.cal[t]));
function barAt(st, t) {
  const i = st.cal[t];
  if (i >= 0) return i;
  for (let j = st.n - 1; j >= 0; j--) if (st.barCal[j] <= t) return j;
  return -1;
}
function etfClose(M, t) { for (let k = t; k >= 0; k--) if (M.etf.close[k] > 0) return M.etf.close[k]; return 0; }
function strongValue(ctx, state, t) {
  let v = state.strong.cash;
  for (const p of state.strong.positions) {
    const st = ctx.byId.get(p.id), i = st ? barAt(st, t) : -1;
    v += p.shares * (i >= 0 ? st.close[i] : p.lastPx || p.buyPx);
  }
  return v;
}
const etfValue = (ctx, state, t) => state.etf.cash + state.etf.shares * etfClose(ctx.M, t);
const pendingOf = (state, pot, side) => state.orders.filter(o => o.status === 'pending' && o.pot === pot && (!side || o.side === side));

// 每張單一個編號（訊號日＋類別＋買賣＋代號），同一張單只記一次：以後真的下單時，這就是防止重複送單的依據
function addOrder(ctx, state, o) {
  const no = `${o.signalDate.replaceAll('-', '')}-${o.pot}-${o.side}-${o.id}`;
  if (state.orders.some(x => x.no === no)) return null;
  const execAt = `${o.execDate}T${o.when === 'open' ? '09:00' : '12:00'}:00+08:00`;
  const order = { no, ...o, status: 'pending', createdAt: ctx.runAt, late: Date.parse(ctx.runAt) > Date.parse(execAt) };
  state.orders.push(order);
  return order;
}

// 除息日在 (from, to] 之間的每股現金股利：由還原因子的跳動推回
function divsPerShare(close, adj, from, to) {
  let d = 0;
  for (let i = Math.max(1, from + 1); i <= to; i++) {
    const c0 = close[i - 1], c1 = close[i], a0 = adj[i - 1], a1 = adj[i];
    if (!(c0 > 0 && c1 > 0 && a0 > 0 && a1 > 0)) continue;
    const r = 1 - (a0 / c0) / (a1 / c1);
    if (r > 5e-4 && r < 0.5) d += c0 * r;
  }
  return d;
}
function settleStrongDivs(ctx, state, p, t) {
  const st = ctx.byId.get(p.id), b = ctx.dateIdx.get(p.buyDate);
  if (!st || b == null) return;
  const ib = st.cal[b], i = barAt(st, t);
  if (ib < 0 || i <= ib) return;
  const total = money(p.shares * divsPerShare(st.close, st.adj, ib, i)), delta = total - (p.divs || 0);
  if (!delta) return;
  state.strong.cash = r2(state.strong.cash + delta); p.divs = total;
  state.events.push({ date: ctx.M.cal[t], pot: 'strong', id: p.id, name: p.name, amount: delta, note: '現金股利入帳（依除息換算）' });
}
function settleEtfDivs(ctx, state, t) {
  const E = state.etf, b = ctx.dateIdx.get(E.buyDate);
  if (!(E.shares > 0) || b == null || t <= b) return;
  const total = money(E.shares * divsPerShare(ctx.M.etf.close, ctx.M.etf.adj, b, t)), delta = total - (E.divs || 0);
  if (!delta) return;
  E.cash = r2(E.cash + delta); E.divs = total;
  state.events.push({ date: ctx.M.cal[t], pot: 'etf', id: ETF.id, name: ETF.name, amount: delta, note: '現金股利入帳（依除息換算）' });
}

/* ---------- 大盤開關：每週最後交易日收盤，加權指數在 60 日季線之上持有 0050（或 config 的 etf），否則換成現金 ---------- */
function gateInfo(ctx, k) {
  const { M } = ctx;
  let s = 0, n = 0;
  for (let j = Math.max(0, k - P.gateMa + 1); j <= k; j++) if (M.taiex[j] > 0) { s += M.taiex[j]; n++; }
  return { date: M.cal[k], close: r2(M.taiex[k]), ma: n ? r2(s / n) : null, on: !!ctx.gate[k] };
}
function decideGate(ctx, state, k, signalT, prefix = '') {
  const E = state.etf, info = gateInfo(ctx, k), want = info.on, date = ctx.M.cal[signalT];
  E.decidedWeek = weekKey(info.date); E.gate = info;
  if (want === E.want || !(state.config.etfCapital > 0)) { E.want = want; return; }
  E.want = want;
  for (const o of pendingOf(state, 'etf')) { o.status = 'cancelled'; o.note = '大盤開關又改回來，取消'; }
  if (want === (E.shares > 0)) return;
  const close = ctx.M.etf.close[signalT];
  addOrder(ctx, state, {
    pot: 'etf', side: want ? 'buy' : 'sell', id: ETF.id, name: ETF.name, market: '上市', when: 'open',
    signalDate: date, execDate: nextTradingDay(date, ctx.closed), prevClose: r2(close),
    budget: want ? money(E.cash) : null, planShares: want ? Math.floor(E.cash / (close * (1 + FEE))) : E.shares,
    why: `${prefix}${info.date} 加權指數 ${info.close} ${want ? '站上' : '跌破'}季線 ${info.ma}`,
  });
}

/* ---------- 強勢股輪動 v3.1 ---------- */
function planStrongBuys(ctx, state, t) {
  const { M } = ctx, S = state.strong, date = M.cal[t];
  for (const o of pendingOf(state, 'strong', 'buy')) { o.status = 'cancelled'; o.note = '沒有在預定日處理，取消'; }
  if (!(state.config.strongCapital > 0)) return;
  const slots = K - S.positions.length + pendingOf(state, 'strong', 'sell').length;
  if (slots <= 0) return;
  if (!ctx.mkt[t]) { ctx.notes.push(`${date} 加權指數在季線下，強勢股只賣不買`); return; }
  const held = new Set(S.positions.map(p => ctx.byId.get(p.id)).filter(Boolean));
  const cands = rankList(M, P, t, held, ctx.passes).slice(0, slots);
  if (!cands.length) return;
  const budget = strongValue(ctx, state, t) / K, execDate = nextTradingDay(date, ctx.closed);
  cands.forEach((c, k) => addOrder(ctx, state, {
    pot: 'strong', side: 'buy', id: c.st.id, name: c.st.name, market: c.st.market, when: 'noon',
    signalDate: date, execDate, prevClose: r2(c.st.close[c.i]),
    budget: money(budget), planShares: Math.floor(budget / (c.st.close[c.i] * (1 + FEE))),
    why: FOREIGN
      ? `未持有的股票中外資買超排名第 ${k + 1}，近 20 日外資買超占成交 ${Number.isFinite(c.f) ? pct(c.f * 100) : '（資料不足）'}，近 ${P.rankDays} 日 ${pct((c.v - 1) * 100)}`
      : `未持有的股票中排名第 ${k + 1}，近 ${P.rankDays} 日 ${pct((c.v - 1) * 100)}`,
  }));
}
/* ---------- 月營收動能：每月換股日收盤排出前 K 名，隔天中午賣掉不在名單裡的、買進名單裡還沒持有的 ---------- */
function planRevMom(ctx, state, t) {
  const { M } = ctx, S = state.strong, date = M.cal[t];
  if (!(state.config.strongCapital > 0)) return;
  if (!isRevDay(M.cal, t, P.revDay) && !S.revLate) return;
  const need = ymAdd(date.slice(0, 7), -1);
  // 傍晚那次營收還沒收齊（少於 9 成）時 needsWait 會先等；到了 21:00 那次就照現有的排，整個月都還沒有才延到下一個交易日
  if (!M.revenue?.idx.has(need)) {
    S.revLate = need;
    ctx.notes.push(`${date} 是換股日，但 ${need} 的月營收還沒拿到，下一個交易日再換`);
    return;
  }
  if (t === ctx.L && M.revenue.need === need && M.revenue.cover < 0.9) ctx.notes.push(`${need} 的月營收只收到約 ${Math.round(M.revenue.cover * 100)}%，照現有的排`);
  if (S.revLate) ctx.notes.push(`${S.revLate} 的月營收晚到，${date} 才換股（回測是在 11 日後第一個交易日換）`);
  delete S.revLate;
  for (const o of pendingOf(state, 'strong', 'buy')) { o.status = 'cancelled'; o.note = '有新的換股名單，取消'; }
  const top = revRank(M, P, t).slice(0, K), keep = new Set(top.map(c => c.st.id)), execDate = nextTradingDay(date, ctx.closed);
  for (const p of S.positions) {
    if (keep.has(p.id) || pendingOf(state, 'strong', 'sell').some(o => o.id === p.id)) continue;
    addOrder(ctx, state, {
      pot: 'strong', side: 'sell', id: p.id, name: p.name, market: p.market, when: 'noon',
      signalDate: date, execDate, prevClose: p.lastPx, shares: p.shares, reason: 'rebal', why: `每月換股：不在 ${date} 的前 ${K} 名`,
    });
  }
  const selling = new Set(pendingOf(state, 'strong', 'sell').map(o => o.id));
  const held = new Set(S.positions.filter(p => !selling.has(p.id)).map(p => p.id));
  const slots = K - S.positions.length + selling.size;
  const budget = strongValue(ctx, state, t) / K;
  top.forEach((c, k) => {
    if (held.has(c.st.id)) return;
    if (pendingOf(state, 'strong', 'buy').length >= slots) return;
    addOrder(ctx, state, {
      pot: 'strong', side: 'buy', id: c.st.id, name: c.st.name, market: c.st.market, when: 'noon',
      signalDate: date, execDate, prevClose: r2(c.st.close[c.i]),
      budget: money(budget), planShares: Math.floor(budget / (c.st.close[c.i] * (1 + FEE))),
      why: `${P.revRankBy === 'sue' ? '營收動能＋營收驚喜' : P.revRankBy === 'trust' ? '營收動能＋投信買超' : '月營收動能'}第 ${k + 1} 名：近 3 月營收比近 12 月平均 ${pct((c.r.r3 / c.r.r12 - 1) * 100)}${c.r.high12 ? `、${c.r.month} 營收創 12 個月新高` : ''}，近 ${P.revDays} 日平均每天 ${pct(c.v * 100)}${P.revRankBy === 'sue' ? `；營收驚喜 ${Number.isFinite(c.x) ? c.x.toFixed(2) : '（資料不足）'}` : P.revRankBy === 'trust' ? `；近 20 日投信買超占成交 ${Number.isFinite(c.x) ? pct(c.x * 100) : '（資料不足）'}` : ''}`,
    });
  });
  ctx.notes.push(`${date} 換股（用 ${need} 營收）：前 ${K} 名 ${top.map(c => `${c.st.id} ${c.st.name}`).join('、') || '（沒有股票符合）'}`);
}
// 停損價：買價 −stopPct%（v3.1 15%、月營收動能 10%）與 60 日線取高者（月營收動能不看均線），用還原價判斷（除息不會誤觸）
function exitCheck(ctx, p, t) {
  const st = ctx.byId.get(p.id), i = st ? st.cal[t] : -1, b = ctx.dateIdx.get(p.buyDate), ib = st && b != null ? st.cal[b] : -1;
  if (i < 0 || ib < 0) return null;
  const entry = p.buyPx * st.adj[ib] / st.close[ib], a = st.adj[i], line = REVMOM ? NaN : sma(st.padj, i, P.exitMa), hard = entry * (1 - P.stopPct / 100), k = st.close[i] / a;
  return {
    stopPx: r2(Math.max(hard, Number.isFinite(line) ? line : 0) * k), ma60: Number.isFinite(line) ? r2(line * k) : null,
    why: a <= hard ? 'stop' : Number.isFinite(line) && a < line ? 'ma' : null,
  };
}
const exitWhy = (p, why) => (why === 'stop' ? `收盤 ${p.lastPx} 跌到買價 ${p.buyPx} 的 −${P.stopPct}%` : `收盤 ${p.lastPx} 跌破 60 日線 ${p.ma60}`);
function checkExits(ctx, state, t) {
  const date = ctx.M.cal[t];
  for (const p of state.strong.positions) {
    const st = ctx.byId.get(p.id), i = st ? st.cal[t] : -1;
    if (i < 0) continue;
    p.lastPx = r2(st.close[i]); p.lastDate = date;
    notePx(p, date, stockBar(ctx, p.id));
    const x = exitCheck(ctx, p, t);
    if (!x) continue;
    p.stopPx = x.stopPx; p.ma60 = x.ma60;
    if (pendingOf(state, 'strong', 'sell').some(o => o.id === p.id)) continue;
    if (!x.why) continue;
    addOrder(ctx, state, {
      pot: 'strong', side: 'sell', id: p.id, name: p.name, market: p.market, when: 'noon',
      signalDate: date, execDate: nextTradingDay(date, ctx.closed), prevClose: p.lastPx, shares: p.shares, reason: x.why, why: exitWhy(p, x.why),
    });
  }
}

/* ---------- 分割、減資、配股：Yahoo 會把整段歷史價格按比例改寫，持股的股數和買價要跟著調 ---------- */
// 每檔持股記下買進那天（px0）和最近 PX_KEEP 個交易日（px）的開盤、收盤。每次執行先拿這些價格和這次的資料比：
// 較早的日子全部變成同一個倍數（差超過 1.5%）、較晚的日子沒變 → 整段歷史被改寫過：股數 ×k（不足 1 股的部分折現）、
// 買價與停損價 ÷k，總成本不變。其他不一致當成資料修正，不調整（差超過 1.5% 才留紀錄）。
// Yahoo 晚幾天才改寫時（例如配股，一天只差一成，下面的安全網擋不到），那幾天已經記下的市值一起補正，
// 用改寫前價格觸發的停損／跌破均線賣單重新判斷。
const SPLIT_MIN = 0.015, PX_KEEP = 10;   // 記 10 天：Yahoo 晚 9 天以內才改寫，都還找得到是哪天開始
const stockBar = (ctx, id) => d => { const st = ctx.byId.get(id), t = ctx.dateIdx.get(d), i = st && t != null ? st.cal[t] : -1; return i >= 0 ? [st.open[i], st.close[i]] : null; };
const etfBar = ctx => d => { const t = ctx.dateIdx.get(d); return t != null && ctx.M.etf.close[t] > 0 ? [ctx.M.etf.open[t], ctx.M.etf.close[t]] : null; };
const barRec = (bar, d) => { const b = bar(d); return b ? [d, r2(b[0]), r2(b[1])] : null; };
function notePx(h, d, bar) {
  const x = barRec(bar, d);
  if (x) h.px = [...(h.px || []).filter(y => y[0] !== d), x].slice(-PX_KEEP);
}
function splitRatio(h, bar) {
  const seen = new Set(), obs = [];
  for (const rec of [h.px0, ...(h.px || [])]) {
    if (!rec || seen.has(rec[0])) continue;
    seen.add(rec[0]);
    const b = bar(rec[0]);
    if (!b) continue;
    // 容許誤差：兩邊都是四捨五入到 0.01 的價格
    for (const [old, cur] of [[rec[1], b[0]], [rec[2], b[1]]]) if (old > 0 && cur > 0) obs.push({ d: rec[0], r: old / cur, cur, tol: 0.002 + 0.006 / old + 0.006 / cur });
  }
  const changed = obs.filter(o => Math.abs(o.r - 1) > o.tol);
  if (!changed.length) return null;
  const same = obs.filter(o => !changed.includes(o)), dev = Math.max(...changed.map(o => Math.abs(o.r - 1)));
  const ref = changed.reduce((a, o) => (o.cur > a.cur ? o : a)), k0 = ref.r;   // 價格最高的那筆誤差最小
  const older = same.every(o => changed.every(c => c.d < o.d));
  const consistent = changed.length >= 2 && changed.every(o => Math.abs(o.r / k0 - 1) <= o.tol + ref.tol);
  if (!older || !consistent || Math.abs(k0 - 1) <= SPLIT_MIN) return { fix: true, dev, dates: [...new Set(changed.map(o => o.d))] };
  // 分割、減資多半是整數比（1 拆 4、1 拆 22、2 股併 1）；配股是 1.05、1.1 這類
  const big = k0 >= 1 ? k0 : 1 / k0, n = Math.round(big);
  const k = n >= 2 && Math.abs(big / n - 1) < 0.005 ? (k0 >= 1 ? n : 1 / n) : Math.round(k0 * 1000) / 1000;
  return { k, from: same.length ? same.map(o => o.d).sort()[0] : null };
}
function adjustSplits(ctx, state) {
  const holds = [
    ...state.strong.positions.map(p => ({ h: p, pot: 'strong', id: p.id, name: p.name, bar: stockBar(ctx, p.id) })),
    ...(state.etf.shares > 0 ? [{ h: state.etf, pot: 'etf', id: ETF.id, name: ETF.name, bar: etfBar(ctx) }] : []),
  ];
  for (const { h, pot, id, name, bar } of holds) {
    const r = splitRatio(h, bar);
    if (!r) continue;
    // 之後都和這次的資料比
    if (h.px0) h.px0 = barRec(bar, h.px0[0]) || h.px0;
    h.px = (h.px || []).map(x => barRec(bar, x[0]) || x);
    if (r.fix) {
      if (r.dev > SPLIT_MIN) ctx.notes.push(`${id} ${name} 之前記下的 ${r.dates.join('、')} 價格和這次的資料差 ${r2(r.dev * 100)}%，看起來是資料修正，不調整股數`);
      continue;
    }
    const k = r.k, before = h.shares, exact = before * k, shares = Math.floor(exact + 1e-6), pot$ = pot === 'strong' ? state.strong : state.etf;
    const lc = (h.px.at(-1) || h.px0)?.[2] || 0, cashBack = money((exact - shares) * lc), buyOld = h.buyPx;
    h.shares = shares; h.buyPx = Math.round(h.buyPx / k * 1e4) / 1e4;
    pot$.cash = r2(pot$.cash + cashBack);
    if (pot === 'strong') {
      const b = bar(h.lastDate);
      h.lastPx = b ? r2(b[1]) : r2(h.lastPx / k);
      if (h.stopPx) h.stopPx = r2(h.stopPx / k);
      if (h.ma60) h.ma60 = r2(h.ma60 / k);
    }
    for (const o of pendingOf(state, pot).filter(o => o.id === id)) {
      const pre = !r.from || o.signalDate < r.from;
      if (pre && o.prevClose) o.prevClose = r2(o.prevClose / k);
      if (o.side === 'sell') { if (o.shares != null) o.shares = shares; if (o.planShares != null) o.planShares = shares; }
      else if (pre && o.planShares != null) o.planShares = Math.floor(o.planShares * k);
    }
    // Yahoo 晚幾天才改寫：那幾天記下的市值補上少算的股數，用改寫前價格觸發的賣單重新判斷
    if (r.from) {
      for (const row of state.daily) {
        const b = row.date >= r.from ? bar(row.date) : null;
        if (!b) continue;
        const add = money((shares - before) * b[1] + cashBack);
        row[pot] += add; row.total += add; row[pot === 'strong' ? 'strongCash' : 'etfCash'] += cashBack;
      }
      if (pot === 'strong') {
        for (const o of pendingOf(state, 'strong', 'sell').filter(o => o.id === id && (o.reason === 'stop' || o.reason === 'ma') && o.signalDate >= r.from)) {
          const x = exitCheck(ctx, h, ctx.dateIdx.get(o.signalDate));
          if (x && !x.why) { o.status = 'cancelled'; o.note = '分割調整後重新判斷，沒有跌到停損、也沒跌破均線，取消'; }
        }
        const x = exitCheck(ctx, h, ctx.dateIdx.get(h.lastDate) ?? -1);
        if (x) { h.stopPx = x.stopPx; h.ma60 = x.ma60; }
      }
    }
    const what = k >= 1 ? `每 1 股變 ${+k.toFixed(3)} 股（分割或配股）` : `每 ${+(1 / k).toFixed(3)} 股變 1 股（減資或合併）`;
    state.events.push({ date: ctx.M.cal[ctx.L], pot, id, name, amount: cashBack, kind: 'split', ratio: k, sharesBefore: before, sharesAfter: shares, note: `歷史價格整段改寫：${what}` });
    ctx.notes.push(`${id} ${name} 的歷史價格整段改寫成原來的 ${k >= 1 ? `1/${+k.toFixed(3)}` : `${+(1 / k).toFixed(3)} 倍`}，看成${what}：股數 ${before} → ${shares}、買價 ${buyOld} → ${h.buyPx}，總成本不變${cashBack ? `；不足 1 股的部分以 ${lc} 折現 ${cashBack} 元` : ''}${r.from ? `；Yahoo 晚了幾天才改寫，${r.from} 起已記下的市值一起補正` : ''}`);
  }
}
// 安全網：持股一天變動超過 −35%／＋50%（台股漲跌幅 10%，只有分割、減資後恢復交易這類情況才會這樣）而歷史價格沒有整段調整，
// 多半是 Yahoo 還沒改寫：那天先不記、讓這次執行失敗（每日自檢會寄信），等資料調整好由上面的 adjustSplits 修正後再補記。
// 資料又多了 JUMP_WAIT 個交易日還是沒調整，就當成真的價格變動繼續記，免得帳戶一直停著
const JUMP_LO = 0.65, JUMP_HI = 1.5, JUMP_WAIT = 5;
function priceJumps(ctx, state, t) {
  const out = [], date = ctx.M.cal[t], bad = r => r < JUMP_LO || r > JUMP_HI;
  for (const p of state.strong.positions) {
    const st = ctx.byId.get(p.id), i = st ? st.cal[t] : -1;
    if (i >= 1 && bad(st.close[i] / st.close[i - 1])) out.push(`${p.id} ${p.name} ${date} 收盤 ${r2(st.close[i])}，前一個交易日 ${r2(st.close[i - 1])}`);
  }
  const c = ctx.M.etf.close[t], pc = t > 0 ? etfClose(ctx.M, t - 1) : 0;
  if (state.etf.shares > 0 && c > 0 && pc > 0 && bad(c / pc)) out.push(`${ETF.id} ${ETF.name} ${date} 收盤 ${r2(c)}，前一個交易日 ${r2(pc)}`);
  return out;
}

/* ---------- 成交 ---------- */
// 中午單：有 12:00 實際價就用它（在漲停價買不到、在跌停價賣不掉）；查不到才用回測的估計（開盤與收盤中間價）並標記
async function quote(st, i, date, side) {
  const prev = st.close[i - 1], bt = { px: r2((st.open[i] + st.close[i]) / 2), ok: canFill(st, i, side, 'noon') };
  const noon = await noonPrice(st.id, st.market, date);
  const limit = prev > 0 ? (side === 'buy' ? roundTick(prev * 1.1, false) : roundTick(prev * 0.9, true)) : null;
  const px = noon ? noon.px : bt.px;
  const ok = noon ? px > 0 && (limit == null || (side === 'buy' ? px < limit : px > limit)) : bt.ok;
  const diff = bt.px > 0 && px > 0 ? (side === 'buy' ? px / bt.px - 1 : 1 - px / bt.px) * 100 : null;
  return { px, ok, est: !noon, record: { fillDate: date, px, minute: noon?.minute || null, est: !noon, btPx: bt.px, btFilled: bt.ok, diffPct: r2(diff), dayOpen: r2(st.open[i]), dayClose: r2(st.close[i]) } };
}
function retrySell(ctx, state, o, t, note) {
  o.status = 'unfilled'; o.note = note;
  const date = ctx.M.cal[t];
  addOrder(ctx, state, {
    pot: o.pot, side: 'sell', id: o.id, name: o.name, market: o.market, when: o.when, shares: o.shares, reason: o.reason,
    signalDate: date, execDate: nextTradingDay(date, ctx.closed), prevClose: o.dayClose ?? o.prevClose, why: `${o.why}（前一天沒賣掉，再賣一次）`, retryOf: o.no,
  });
}
async function fillStrongSell(ctx, state, o, t) {
  const S = state.strong, date = ctx.M.cal[t], pos = S.positions.find(p => p.id === o.id);
  if (!pos) { o.status = 'cancelled'; o.note = '模擬帳戶沒有這檔'; return; }
  const st = ctx.byId.get(o.id), i = st ? st.cal[t] : -1;
  if (i < 1) return retrySell(ctx, state, o, t, '當天沒有成交資料（可能暫停交易），下一個交易日再賣');
  const q = await quote(st, i, date, 'sell');
  Object.assign(o, q.record);
  if (!q.ok) return retrySell(ctx, state, o, t, q.est ? '整天鎖跌停（估計），下一個交易日再賣' : '12:00 在跌停價賣不掉，下一個交易日再賣');
  settleStrongDivs(ctx, state, pos, t);
  const value = q.px * pos.shares, fee = money(value * FEE), tax = money(value * TAX);
  S.cash = r2(S.cash + value - fee - tax);
  S.positions = S.positions.filter(p => p !== pos);
  Object.assign(o, {
    status: 'filled', shares: pos.shares, value: money(value), fee, tax, divs: pos.divs || 0,
    retPct: r2(((value - fee - tax + (pos.divs || 0)) / pos.cost - 1) * 100), buyDate: pos.buyDate, buyPx: pos.buyPx, holdDays: t - (ctx.dateIdx.get(pos.buyDate) ?? t),
  });
}
async function fillStrongBuy(ctx, state, o, t, size) {
  const S = state.strong, date = ctx.M.cal[t];
  o.planBudget ??= o.budget; o.budget = money(size);
  if (S.positions.length >= K) { o.status = 'cancelled'; o.note = '賣單沒成交，名額沒有空出來'; return; }
  if (S.positions.some(p => p.id === o.id)) { o.status = 'cancelled'; o.note = '已經持有'; return; }
  const st = ctx.byId.get(o.id), i = st ? st.cal[t] : -1;
  if (i < 1) { o.status = 'cancelled'; o.note = '當天沒有成交資料，取消'; return; }
  const q = await quote(st, i, date, 'buy');
  Object.assign(o, q.record);
  if (!q.ok) { o.status = 'unfilled'; o.note = q.est ? '整天鎖漲停（估計），不追價' : '12:00 在漲停價買不到，不追價'; return; }
  const shares = Math.floor(Math.min(size, S.cash) / (q.px * (1 + FEE)));
  if (shares < 1) { o.status = 'cancelled'; o.note = '現金不夠買 1 股'; return; }
  const value = q.px * shares, fee = money(value * FEE);
  S.cash = r2(S.cash - value - fee);
  S.positions.push({ id: o.id, name: o.name, market: o.market, sector: st.sector, shares, buyDate: date, buyPx: q.px, cost: money(value + fee), divs: 0, lastPx: r2(st.close[i]), lastDate: date, stopPx: null, ma60: null, orderNo: o.no, px0: [date, r2(st.open[i]), r2(st.close[i])], px: [] });
  Object.assign(o, { status: 'filled', shares, value: money(value), fee });
}
// 0050 照通知在開盤成交（和回測相同，開盤價就是開盤時能拿到的價格）；另外記下 12:00 的價格，看改成中午下單差多少
async function fillEtf(ctx, state, o, t) {
  const E = state.etf, M = ctx.M, date = M.cal[t], open = M.etf.open[t];
  if (!(open > 0)) { o.execDate = nextTradingDay(date, ctx.closed); o.note = `${date} 沒有 ${ETF.id} 資料，順延`; return; }
  const noon = await noonPrice(ETF.id, '上市', date), px = r2(open);
  Object.assign(o, { fillDate: date, px, minute: '09:00', est: false, btPx: px, btFilled: true, diffPct: 0, noonPx: noon?.px ?? null, dayOpen: px, dayClose: r2(M.etf.close[t]) });
  if (o.side === 'buy') {
    if (E.shares > 0) { o.status = 'cancelled'; o.note = '已經持有'; return; }
    const shares = Math.floor(E.cash / (px * (1 + FEE)));
    if (shares < 1) { o.status = 'cancelled'; o.note = '現金不夠買 1 股'; return; }
    const value = px * shares, fee = money(value * FEE);
    E.cash = r2(E.cash - value - fee);
    Object.assign(E, { shares, buyDate: date, buyPx: px, cost: money(value + fee), divs: 0, px0: [date, px, r2(M.etf.close[t])], px: [] });
    Object.assign(o, { status: 'filled', shares, value: money(value), fee });
  } else {
    if (!(E.shares > 0)) { o.status = 'cancelled'; o.note = '沒有持有'; return; }
    settleEtfDivs(ctx, state, t);
    const value = px * E.shares, fee = money(value * FEE), tax = money(value * ETF_TAX);
    E.cash = r2(E.cash + value - fee - tax);
    Object.assign(o, {
      status: 'filled', shares: E.shares, value: money(value), fee, tax, divs: E.divs || 0,
      retPct: r2(((value - fee - tax + (E.divs || 0)) / E.cost - 1) * 100), buyDate: E.buyDate, buyPx: E.buyPx, holdDays: t - (ctx.dateIdx.get(E.buyDate) ?? t),
    });
    Object.assign(E, { shares: 0, buyDate: null, buyPx: null, cost: 0, divs: 0, px0: null, px: [] });
  }
}
async function executeDue(ctx, state, t) {
  const date = ctx.M.cal[t], due = state.orders.filter(o => o.status === 'pending' && o.execDate <= date);
  for (const o of due.filter(x => x.pot === 'strong' && x.side === 'sell')) await fillStrongSell(ctx, state, o, t);
  // 每檔金額＝賣完之後強勢股部分市值的 1/5（和回測一樣在成交當天算；持股以當天開盤與收盤的中間價估）
  const buys = due.filter(x => x.pot === 'strong' && x.side === 'buy');
  if (buys.length) {
    let eq = state.strong.cash;
    for (const p of state.strong.positions) {
      const st = ctx.byId.get(p.id), i = st ? st.cal[t] : -1;
      eq += p.shares * (i >= 0 ? (st.open[i] + st.close[i]) / 2 : p.lastPx || p.buyPx);
    }
    for (const o of buys) await fillStrongBuy(ctx, state, o, t, eq / K);
  }
  for (const o of due.filter(x => x.pot === 'etf')) await fillEtf(ctx, state, o, t);
}

/* ---------- 每日流程 ---------- */
function dailyRow(ctx, state, t) {
  const etf = money(etfValue(ctx, state, t)), strong = money(strongValue(ctx, state, t));
  return { date: ctx.M.cal[t], etf, strong, total: etf + strong, etfCash: money(state.etf.cash), strongCash: money(state.strong.cash), held: state.strong.positions.length + (state.etf.shares > 0 ? 1 : 0) };
}
// 每天的 0050 含息價（Yahoo 還原收盤價），給網頁算「比 0050 多賺多少」。還原價每次除息都會整段改寫，
// 所以每次執行都用這次的資料把所有日子重填一次，前後才是同一個基準。只是參考欄位，不影響下單。
// 大盤開關改抱別的 ETF 時也一樣記 0050（M.bench），網頁才能和其他帳戶用同一條基準比
function stampBench(ctx, state) {
  const ix = new Map(ctx.M.cal.map((d, t) => [d, t]));
  for (const r of state.daily) { const t = ix.get(r.date), v = t == null ? null : ctx.M.bench.adj[t]; if (v > 0) r.e50 = Math.round(v * 1e6) / 1e6; else delete r.e50; }
}
function needsWait(ctx, state, t) {
  const { M, now } = ctx, date = M.cal[t];
  if (now.date !== date || now.hm >= WAIT_UNTIL) return null;
  const ids = new Set([...state.strong.positions.map(p => p.id), ...state.orders.filter(o => o.status === 'pending' && o.pot === 'strong' && o.execDate <= date).map(o => o.id)]);
  const missing = [...ids].filter(id => { const st = ctx.byId.get(id); return !st || st.cal[t] < 0; });
  if ((state.etf.shares > 0 || pendingOf(state, 'etf').length) && !(M.etf.close[t] > 0)) missing.push(ETF.id);
  if (FOREIGN && M.foreign?.missing?.includes(date)) missing.push('外資買賣超');
  if (TRUST && isRevDay(M.cal, t, P.revDay) && M.trust?.missing?.includes(date)) missing.push('投信買賣超');
  if (REVMOM && isRevDay(M.cal, t, P.revDay) && (!M.revenue?.idx.has(ymAdd(date.slice(0, 7), -1)) || M.revenue.cover < 0.9)) missing.push('上個月營收');
  return missing.length ? `${date} 還缺 ${missing.join('、')} 的當天資料，等 21:00 那次再記` : null;
}
function init(ctx, config) {
  const { M } = ctx, t = ctx.L, date = M.cal[t];
  const etfCapital = Math.max(0, Math.round(Number(config.etfCapital) || 0)), strongCapital = Math.max(0, Math.round(Number(config.strongCapital) || 0));
  if (etfCapital + strongCapital <= 0) throw new Error('paper/config.json 的帳戶金額都是 0');
  const state = {
    version: 1, note: '模擬帳戶，不會送出真實委託', config: { etfCapital, strongCapital, ...(Object.keys(STRATEGY).length ? { strategy: STRATEGY } : {}), ...(ETF_ALT ? { etf: ETF } : {}) },
    rules: { strong: LABEL, etf: ETF_ALT ? `大盤開關（${ETF.id} ${ETF.name}＋加權指數 60 日季線，每週看一次）` : '大盤開關（0050＋60 日季線，每週看一次）' },
    createdAt: ctx.runAt, initDate: date, startDate: REVMOM && !isRevDay(M.cal, t, P.revDay) ? nextTradingDay(nextRevDay(date, ctx.closed), ctx.closed) : nextTradingDay(date, ctx.closed), lastDate: date,
    // 0050 部分照上一次每週判斷，下一個交易日開盤就動手；月營收動能的個股部分要等換股日，所以兩者的起點分開記
    ...(etfCapital > 0 ? { etfStart: nextTradingDay(date, ctx.closed) } : {}),
    etf: { cash: etfCapital, shares: 0, want: false, decidedWeek: null, gate: null, buyDate: null, buyPx: null, cost: 0, divs: 0 },
    strong: { cash: strongCapital, positions: [] },
    orders: [], events: [], daily: [{ date, etf: etfCapital, strong: strongCapital, total: etfCapital + strongCapital, etfCash: etfCapital, strongCash: strongCapital, held: 0 }], runs: [],
  };
  // 0050 的起始狀態：最近一次每週判斷的結果
  let k = t;
  if (!isWeekEnd(ctx, t)) { k = t - 1; while (k > 0 && !M.weekEnd[k]) k--; }
  decideGate(ctx, state, k, t, '開始記錄：');
  if (REVMOM) planRevMom(ctx, state, t); else planStrongBuys(ctx, state, t);
  if (REVMOM && !isRevDay(M.cal, t, P.revDay)) ctx.notes.push(`開始記錄：月營收動能每月換一次股，下一個換股日是 ${nextRevDay(date, ctx.closed)}（收盤排單），${state.startDate} 中午第一次成交，在那之前先放現金${etfCapital > 0 ? `；${ETF.short} 部分 ${state.etfStart} 開盤照大盤開關動手` : ''}`);
  else ctx.notes.push(`開始記錄：用 ${date} 收盤排出 ${state.startDate} 的第一批模擬單`);
  return state;
}
async function processDays(ctx, state) {
  const { M } = ctx, processed = [];
  const days = [];
  for (let t = 0; t <= ctx.L; t++) if (M.cal[t] > state.lastDate) days.push(t);
  if (!days.length) { ctx.notes.push(`資料到 ${M.cal[ctx.L]}，沒有新的交易日`); return processed; }
  for (const t of days) {
    const date = M.cal[t];
    const wait = t === ctx.L ? needsWait(ctx, state, t) : null;
    if (wait) { ctx.notes.push(wait); break; }
    // 安全網（見 priceJumps）：先檢查，擋下來的話這天什麼都不動
    const jumps = priceJumps(ctx, state, t);
    if (jumps.length) {
      const more = ctx.L - t;
      if (more < JUMP_WAIT) {
        ctx.halt = `${jumps.join('；')}：一天變動超過 −35%／＋50%，可能是分割或減資但 Yahoo 還沒整段調整歷史價格。${date} 起先不記，等資料調整好自動補記（再過 ${JUMP_WAIT - more} 個交易日還沒調整，就當成真的價格變動繼續記）`;
        ctx.notes.push(ctx.halt);
        break;
      }
      const msg = `${jumps.join('；')}：一天變動超過 −35%／＋50%，資料又過了 ${more} 個交易日仍沒有整段調整，當成真的價格變動繼續記（股數沒有調整，請人工確認）`;
      ctx.notes.push(msg);
      // 每日自檢看到最近 3 天內的 alerts 會寄信
      state.alerts = [...(state.alerts || []), { at: ctx.runAt, date, note: msg }].slice(-20);
    }
    // 該週最後交易日臨時休市（例如颱風）時，前一天收盤沒有做每週判斷：現在補做，晚一天動手
    const prev = state.lastDate;
    if (weekKey(prev) !== weekKey(date) && state.etf.decidedWeek !== weekKey(prev) && ctx.dateIdx.has(prev)) {
      decideGate(ctx, state, ctx.dateIdx.get(prev), t, '（該週最後一天臨時休市，晚一天）');
      ctx.notes.push(`${prev} 那週的大盤開關晚一天判斷`);
    }
    await executeDue(ctx, state, t);
    for (const p of state.strong.positions) settleStrongDivs(ctx, state, p, t);
    settleEtfDivs(ctx, state, t);
    if (state.etf.shares > 0) notePx(state.etf, date, etfBar(ctx));
    checkExits(ctx, state, t);
    state.daily.push(dailyRow(ctx, state, t));
    if (REVMOM) planRevMom(ctx, state, t); else planStrongBuys(ctx, state, t);
    if (isWeekEnd(ctx, t) && state.etf.decidedWeek !== weekKey(date)) decideGate(ctx, state, t, t);
    state.lastDate = date;
    processed.push(date);
  }
  return processed;
}

/* ---------- 和回測比 ---------- */
function attachBacktest(ctx, state) {
  const { M } = ctx, cfg = state.config, last = state.lastDate;
  const etfStart = state.etfStart || state.startDate, first = cfg.etfCapital > 0 && etfStart < state.startDate ? etfStart : state.startDate;
  if (!ctx.dateIdx.has(first) || last < first) { state.backtest = null; return; }
  // 強勢股從開始記錄那天收盤算起（隔天中午第一次買）；0050 從第一個成交日算起（開盤依上一次每週判斷買進），和模擬帳戶同一個起點
  const rs = cfg.strongCapital > 0 ? run(M, { ...STRATEGY, start: state.initDate, end: last, capital: cfg.strongCapital, weight: 100 }) : null;
  const re = cfg.etfCapital > 0 ? run(M, { start: etfStart, end: last, capital: cfg.etfCapital, weight: 0, etfMode: 'gate' }) : null;
  const navAt = (r, d) => { if (!r) return 0; if (d < r.dates[0]) return 1; const k = r.dates.indexOf(d); return k >= 0 ? r.nav[k] : null; };
  const daily = state.daily.map(row => {
    const s = navAt(rs, row.date), e = navAt(re, row.date);
    const strong = s == null ? null : money(cfg.strongCapital * s), etf = e == null ? null : money(cfg.etfCapital * e);
    return { date: row.date, etf, strong, total: etf != null && strong != null ? etf + strong : null };
  });
  const trades = rs ? [
    ...rs.trades.map(x => ({ id: x.id, name: x.name, buyDate: x.buyDate, buyPx: x.buyPx, sellDate: x.sellDate, sellPx: x.sellPx, retPct: r2(x.ret), why: REASONS[x.why] || x.why })),
    ...rs.holdings.map(h => ({ id: h.id, name: h.name, buyDate: h.buyDate, buyPx: h.buyPx, sellDate: null, sellPx: null, lastPx: h.lastPx, retPct: r2(h.ret), why: h.selling ? `待賣（${REASONS[h.selling] || h.selling}）` : '仍持有' })),
  ].sort((a, b) => (a.buyDate < b.buyDate ? -1 : a.buyDate > b.buyDate ? 1 : a.id.localeCompare(b.id))) : [];
  state.backtest = {
    asOf: last, initDate: state.initDate, startDate: state.startDate, daily, trades,
    next: rs?.next ? { sells: rs.next.sells.map(s => s.id), buys: rs.next.buys.map(b => b.id) } : null,
    etfSwitches: re?.etf?.switches || [],
    assumptions: `回測引擎重跑同一段期間：個股中午價＝開盤與收盤的中間價、可買小數股；${ETF.id} 開盤成交；手續費 0.1425%、證交稅 0.3%（ETF 0.1%），含息`,
  };
}

function summarize(ctx, state) {
  const cfg = state.config, last = state.daily.at(-1), bt = state.backtest?.daily?.at(-1) || null;
  const strongFilled = state.orders.filter(o => o.pot === 'strong' && o.status === 'filled');
  const real = strongFilled.filter(o => !o.est && Number.isFinite(o.diffPct));
  const etfFilled = state.orders.filter(o => o.pot === 'etf' && o.status === 'filled' && o.noonPx > 0);
  const paperBuys = strongFilled.filter(o => o.side === 'buy').map(o => `${o.id}@${o.fillDate}`);
  const btBuys = (state.backtest?.trades || []).filter(x => x.buyDate >= state.startDate && x.buyDate <= state.lastDate).map(x => `${x.id}@${x.buyDate}`);
  const ps = new Set(paperBuys), bs = new Set(btBuys);
  const tomorrow = state.orders.filter(o => o.status === 'pending' && o.pot === 'strong');
  const btNext = state.backtest?.next;
  const sameSet = (a, b) => a.length === b.length && a.every(x => b.includes(x));
  state.summary = {
    asOf: state.lastDate, dataDate: ctx.M.cal[ctx.L], nextDay: nextTradingDay(state.lastDate, ctx.closed),
    start: { etf: cfg.etfCapital, strong: cfg.strongCapital, total: cfg.etfCapital + cfg.strongCapital },
    paper: { etf: last.etf, strong: last.strong, total: last.total },
    // 回測算不出最後一天（例如資料少了一天）時不放，免得網頁與摘要拿到空值
    backtest: bt && bt.date === last.date && bt.total != null ? { etf: bt.etf, strong: bt.strong, total: bt.total } : null,
    slippage: {
      count: real.length, avgPct: r2(mean(real.map(o => o.diffPct))), worstPct: real.length ? r2(Math.max(...real.map(o => o.diffPct))) : null,
      buyAvgPct: r2(mean(real.filter(o => o.side === 'buy').map(o => o.diffPct))), sellAvgPct: r2(mean(real.filter(o => o.side === 'sell').map(o => o.diffPct))),
      estimated: strongFilled.filter(o => o.est).length,
      etfNoonAvgPct: r2(mean(etfFilled.map(o => (o.side === 'buy' ? o.noonPx / o.px - 1 : 1 - o.noonPx / o.px) * 100))),
    },
    late: state.orders.filter(o => o.late).length,
    unfilled: state.orders.filter(o => o.status === 'unfilled').length,
    match: state.backtest ? {
      backtestBuys: btBuys.length, paperBuys: paperBuys.length, same: paperBuys.filter(x => bs.has(x)).length,
      onlyBacktest: btBuys.filter(x => !ps.has(x)), onlyPaper: paperBuys.filter(x => !bs.has(x)),
      nextSame: btNext ? sameSet(tomorrow.filter(o => o.side === 'buy').map(o => o.id), btNext.buys) && sameSet(tomorrow.filter(o => o.side === 'sell').map(o => o.id), btNext.sells) : null,
    } : null,
    holdings: state.strong.positions.map(p => {
      const value = p.shares * (p.lastPx || p.buyPx), net = value * (1 - FEE - TAX) + (p.divs || 0);
      return { id: p.id, name: p.name, shares: p.shares, buyDate: p.buyDate, buyPx: p.buyPx, lastPx: p.lastPx, value: money(value), retPct: r2((net / p.cost - 1) * 100), stopPx: p.stopPx, selling: pendingOf(state, 'strong', 'sell').some(o => o.id === p.id) };
    }),
    etf: { shares: state.etf.shares, cash: money(state.etf.cash), value: last.etf, want: state.etf.want, gate: state.etf.gate, buyDate: state.etf.buyDate, buyPx: state.etf.buyPx },
  };
}

/* ---------- 輸出 ---------- */
const STATUS = { pending: '待成交', filled: '成交', unfilled: '沒成交', cancelled: '取消' };
function ordersCsv(state) {
  const esc = v => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };
  const head = ['單號', '類別', '買賣', '代號', '名稱', '原因', '訊號日', '預定成交', '單子存檔時間（台北）', '事後補記', '結果', '說明', '成交日', '成交價', '價格時間', '回測假設價', '價差%（對你不利為正）', '股數', '金額', '手續費', '證交稅', '這筆報酬%（含成本與股利）'];
  const rows = state.orders.map(o => [
    o.no, o.pot === 'etf' ? `${ETF.short} 大盤開關` : STRONG_NAME, o.side === 'buy' ? '買' : '賣', o.id, o.name, o.why, o.signalDate,
    `${o.execDate} ${o.when === 'open' ? '開盤' : '12:00'}`, taipei(o.createdAt), o.late ? '是' : '', STATUS[o.status] || o.status, o.note || '',
    o.fillDate || '', o.px ?? '', o.est ? '估計（查不到每分鐘資料）' : o.minute || '', o.btPx ?? '', o.diffPct ?? '', o.shares ?? o.planShares ?? '', o.value ?? '', o.fee ?? '', o.tax ?? '', o.retPct ?? '',
  ]);
  return '\ufeff' + [head, ...rows].map(r => r.map(esc).join(',')).join('\n') + '\n';
}
function stepSummary(lines) {
  const f = process.env.GITHUB_STEP_SUMMARY;
  if (f) fs.appendFileSync(f, `## 模擬下單紀錄（${path.basename(DIR)}：${LABEL}）\n\n${lines.map(l => `- ${l}`).join('\n')}\n`);
}

async function main() {
  const now = taipeiNow(), notes = [];
  const config = readJson('config.json', null);
  if (!config) throw new Error('找不到 paper/config.json');
  const closed = await loadHolidays(now, notes);
  const { M, meta } = await loadMarket(now, closed);
  await markSudden(now, closed, M, notes);
  const ctx = makeCtx(M, closed, now);
  ctx.notes.push(...notes);
  let state = readState(), processed = [];
  // 回測網站的資料比紀錄還舊（例如台北半夜重建時 Yahoo 暫時把前一天的加權指數給成空值，那天就掉出交易日曆）：
  // 不動紀錄，等下一次資料更新再接著記；否則回測同期會在紀錄的最後一天算不出來
  if (state && meta.lastDate < state.lastDate) {
    const lines = [`回測網站的資料只到 ${meta.lastDate}，比紀錄的 ${state.lastDate} 還舊（資料來源暫時少了一天），這次不更新紀錄，等下一次資料更新再接著記`, ...ctx.notes];
    writeJson('run.json', { at: ctx.runAt, ok: true, waiting: true, event: EVENT, dataDate: meta.lastDate, notes: lines });
    console.log(lines.join('\n'));
    stepSummary(lines);
    return;
  }
  if (FOREIGN) {
    const f = M.foreign;
    // 還沒開始記錄時，外資資料要先有最近 20 個交易日才開始；開始之後讀不到就是錯誤
    const why = !f ? '回測網站還沒有外資資料（data/foreign.json.gz）' : f.recent < 18 ? `外資資料最近 20 個交易日只有 ${f.recent} 天（${f.first} → ${f.last}）` : null;
    if (why && !state) {
      const lines = [`${why}，還不能排名；等每天的資料更新把外資資料補齊後自動開始記錄`, ...ctx.notes];
      writeJson('run.json', { at: ctx.runAt, ok: true, waiting: true, event: EVENT, dataDate: meta.lastDate, notes: lines });
      console.log(lines.join('\n'));
      stepSummary(lines);
      return;
    }
    if (!f) throw new Error('讀不到回測網站的外資資料（data/foreign.json.gz）');
    if (f.added.length) ctx.notes.push(`外資買賣超 ${f.added.join('、')} 直接向證交所、櫃買中心補抓`);
    if (f.missing.length) ctx.notes.push(`外資買賣超還沒有 ${f.missing.join('、')}，那天的排名少算一天`);
    if (why) ctx.notes.push(why);
  }
  if (TRUST) {
    const f = M.trust;
    // 還沒開始記錄時，投信資料要先有最近 20 個交易日才開始；開始之後讀不到就是錯誤
    const why = !f ? '回測網站還沒有投信資料（data/trust.json.gz）' : f.recent < 18 ? `投信資料最近 20 個交易日只有 ${f.recent} 天（${f.first} → ${f.last}）` : null;
    if (why && !state) {
      const lines = [`${why}，還不能排名；等每天的資料更新把投信資料補齊後自動開始記錄`, ...ctx.notes];
      writeJson('run.json', { at: ctx.runAt, ok: true, waiting: true, event: EVENT, dataDate: meta.lastDate, notes: lines });
      console.log(lines.join('\n'));
      stepSummary(lines);
      return;
    }
    if (!f) throw new Error('讀不到回測網站的投信資料（data/trust.json.gz）');
    if (f.added.length) ctx.notes.push(`投信買賣超 ${f.added.join('、')} 直接向證交所、櫃買中心補抓`);
    if (f.missing.length) ctx.notes.push(`投信買賣超還沒有 ${f.missing.join('、')}，那天的排名少算一天`);
    if (why) ctx.notes.push(why);
  }
  if (REVMOM) {
    const R = M.revenue;
    // 還沒開始記錄時，要先有至少 13 個月的營收才開始；開始之後讀不到就是錯誤
    const why = !R ? '回測網站還沒有月營收資料（data/revenue.json.gz）' : R.months < 13 ? `月營收只有 ${R.months} 個月（${R.first} → ${R.last}），還不夠算近 12 個月平均` : null;
    if (why && !state) {
      const lines = [`${why}，等每天的資料更新補齊後自動開始記錄`, ...ctx.notes];
      writeJson('run.json', { at: ctx.runAt, ok: true, waiting: true, event: EVENT, dataDate: meta.lastDate, notes: lines });
      console.log(lines.join('\n'));
      stepSummary(lines);
      return;
    }
    if (!R) throw new Error('讀不到回測網站的月營收資料（data/revenue.json.gz）');
    if (R.added) ctx.notes.push(`${R.need} 月營收直接向公開資訊觀測站補抓（收到約 ${Math.round(R.cover * 100)}%）`);
    if (R.err) ctx.notes.push(`向公開資訊觀測站補抓 ${R.need} 月營收失敗：${R.err}`);
  }
  if (ETF_ALT && !M.etf) {
    // 大盤開關改抱別的 ETF：還沒開始記錄時等網站有那檔的資料；開始之後讀不到就是錯誤（每日自檢會寄信）
    if (!state) {
      const lines = [`${M.etfWhy}，等每天的資料更新後自動開始記錄`, ...ctx.notes];
      writeJson('run.json', { at: ctx.runAt, ok: true, waiting: true, event: EVENT, dataDate: meta.lastDate, notes: lines });
      console.log(lines.join('\n'));
      stepSummary(lines);
      return;
    }
    throw new Error(M.etfWhy);
  }
  if (!state) state = init(ctx, config);
  else { adjustSplits(ctx, state); processed = await processDays(ctx, state); }
  attachBacktest(ctx, state);
  summarize(ctx, state);
  stampBench(ctx, state);
  state.updated = ctx.runAt;
  state.runs.push({ at: ctx.runAt, event: EVENT, dataDate: meta.lastDate, processed, notes: ctx.notes });
  state.runs = state.runs.slice(-RUNS_KEEP);
  writeJson('state.json', state);
  writeText('orders.csv', ordersCsv(state));
  // 安全網擋下來時：記到前一天的紀錄照存，這次執行算失敗（run.json 寫下原因，每日自檢會寄信）
  if (ctx.halt) throw new Error(ctx.halt);
  writeJson('run.json', { at: ctx.runAt, ok: true, event: EVENT, dataDate: meta.lastDate, processed, notes: ctx.notes });

  // 摘要只是給人看的：數字是空值也不能讓已經存好的紀錄被當成失敗（2026-12-30 半夜就這樣失敗過一次）
  const num = v => (Number.isFinite(v) ? Math.round(v).toLocaleString('en-US') : '—');
  const s = state.summary, pend = state.orders.filter(o => o.status === 'pending');
  const lines = [
    `資料到 ${meta.lastDate}；這次記錄 ${processed.length ? processed.join('、') : '（沒有新的交易日）'}`,
    `模擬帳戶 ${num(s.paper.total)}（${ETF.short} ${num(s.paper.etf)}、${STRONG_NAME} ${num(s.paper.strong)}）` + (s.backtest ? `；回測同期 ${num(s.backtest.total)}` : ''),
    pend.length ? `${s.nextDay} 的模擬單：${pend.map(o => `${o.when === 'open' ? '開盤' : '中午'}${o.side === 'buy' ? '買' : '賣'} ${o.name} ${o.id}`).join('、')}` : `${s.nextDay} 沒有模擬單`,
    ...ctx.notes,
  ];
  console.log(lines.join('\n'));
  stepSummary(lines);
}

/* ---------- 重播檢查：把最近幾十個交易日當成每天收盤後各跑一次，和回測比對 ---------- */
// 改了程式時由 Actions 跑（結果寫在暫存資料夾與 Actions 的註記，不碰 paper/）。較早的日子查不到每分鐘資料，用估計價成交，
// 所以和回測應該幾乎一樣；差很多就是程式有問題。
function annotate(level, title, lines) {
  const body = lines.filter(Boolean).join('\n').replaceAll('%', '%25').replaceAll('\r', '').replaceAll('\n', '%0A');
  const t = String(title).replaceAll('%', '%25').replaceAll(':', '%3A').replaceAll(',', '%2C');
  console.log(`::${level} title=${t}::${body}`);
}
async function replay(days) {
  const rel = path.relative(ROOT, DIR);
  if (!rel || !(rel.startsWith('..') || path.isAbsolute(rel))) throw new Error('重播要用 PAPER_DIR 指定專案外的暫存資料夾，不能寫進 paper/ 這些模擬帳戶');
  const now = taipeiNow(), notes = [];
  const config = readJson('config.json', null);
  if (!config) throw new Error(`找不到 ${DIR}/config.json`);
  const closed = await loadHolidays(now, notes);
  const { M } = await loadMarket(now, closed);
  if (ETF_ALT && !M.etf) { annotate('notice', `重播（${LABEL}）先跳過`, [M.etfWhy]); return; }
  let from = Math.max(300, M.N - 1 - days);
  if (FOREIGN) {
    // 外資資料是逐日補齊的：重播只從外資資料滿 20 天之後開始
    const fi = M.foreign?.first ? M.cal.indexOf(M.foreign.first) : -1;
    if (fi < 0 || fi + 22 > M.N - 6) { annotate('notice', `重播（${LABEL}）先跳過`, [M.foreign ? `外資資料只有 ${M.foreign.first} → ${M.foreign.last}，還不夠重播` : '回測網站還沒有外資資料']); return; }
    from = Math.max(from, fi + 22);
  }
  if (TRUST) {
    const fi = M.trust?.first ? M.cal.indexOf(M.trust.first) : -1;
    if (fi < 0 || fi + 22 > M.N - 6) { annotate('notice', `重播（${LABEL}）先跳過`, [M.trust ? `投信資料只有 ${M.trust.first} → ${M.trust.last}，還不夠重播` : '回測網站還沒有投信資料']); return; }
    from = Math.max(from, fi + 22);
  }
  if (REVMOM) {
    // 月營收要先有 12 個月：從營收第 13 個月的第一個交易日開始重播
    const R = M.revenue, start = R?.first ? `${ymAdd(R.first, 12)}-01` : null, si = start ? M.cal.findIndex(d => d >= start) : -1;
    if (si < 0 || si > M.N - 40) { annotate('notice', `重播（${LABEL}）先跳過`, [R ? `月營收只有 ${R.first} → ${R.last}，還不夠重播` : '回測網站還沒有月營收資料']); return; }
    from = Math.max(from, si);
  }
  let state = null, ctx = null;
  const log = [];
  for (let L = from; L < M.N; L++) {
    const date = M.cal[L];
    ctx = makeCtx(M, closed, { date, hm: '21:00' }, L);
    ctx.runAt = new Date(`${date}T21:00:00+08:00`).toISOString();
    if (!state) state = init(ctx, config); else { adjustSplits(ctx, state); await processDays(ctx, state); }
    for (const n of ctx.notes) if (!/只賣不買|沒有新的交易日/.test(n)) log.push(n);
  }
  attachBacktest(ctx, state);
  summarize(ctx, state);
  stampBench(ctx, state);
  state.updated = ctx.runAt;
  writeJson('state.json', state);
  writeText('orders.csv', ordersCsv(state));

  // 每分鐘資料只查得到最近幾天，重播多半用估計價：另外試查最新一天的 12:00 價格，確定查價那段能用
  const probe = [];
  for (const id of [ETF.id, '2330']) {
    const t = M.N - 1, q = await noonPrice(id, '上市', M.cal[t]), st = ctx.byId.get(id), i = st ? st.cal[t] : -1;
    const day = id === ETF.id ? `開 ${r2(M.etf.open[t])} 收 ${r2(M.etf.close[t])}` : i >= 0 ? `開 ${r2(st.open[i])} 收 ${r2(st.close[i])}` : '';
    probe.push(`${id} ${M.cal[t]} 12:00 ${q ? `${q.px}（${q.minute}）` : '查不到'}，當天${day}`);
  }
  const s = state.summary, b = s.backtest, O = state.orders, base = s.start.total;
  const divEv = state.events.filter(e => e.kind !== 'split'), splitEv = state.events.filter(e => e.kind === 'split');
  const fmt = v => (v == null ? '—' : Math.round(v).toLocaleString('en-US'));
  const count = pot => Object.entries(O.filter(o => o.pot === pot).reduce((c, o) => ({ ...c, [o.status]: (c[o.status] || 0) + 1 }), {})).map(([k, v]) => `${STATUS[k]} ${v}`).join('、') || '沒有';
  annotate('notice', `重播（${LABEL}）${state.initDate} → ${state.lastDate}`, [
    `${state.daily.length - 1} 個交易日；模擬帳戶 ${fmt(s.paper.total)}（${pct((s.paper.total / base - 1) * 100)}）：${ETF.short} ${fmt(s.paper.etf)}、${STRONG_NAME} ${fmt(s.paper.strong)}`,
    b ? `回測同期 ${fmt(b.total)}（${pct((b.total / base - 1) * 100)}）：${ETF.short} ${fmt(b.etf)}、${STRONG_NAME} ${fmt(b.strong)}；差 ${fmt(s.paper.total - b.total)}` : '回測：沒有',
    `${STRONG_NAME}單：${count('strong')}；${ETF.short} 單：${count('etf')}`,
    `中午實價 ${s.slippage.count} 筆（平均價差 ${s.slippage.avgPct ?? '—'}%，買 ${s.slippage.buyAvgPct ?? '—'}%、賣 ${s.slippage.sellAvgPct ?? '—'}%）；估計價 ${s.slippage.estimated} 筆；${ETF.short} 改中午差 ${s.slippage.etfNoonAvgPct ?? '—'}%；事後補記 ${s.late}`,
    s.match ? `買進比對：回測 ${s.match.backtestBuys}、模擬 ${s.match.paperBuys}、相同 ${s.match.same}；只有回測：${s.match.onlyBacktest.join(' ') || '無'}；只有模擬：${s.match.onlyPaper.join(' ') || '無'}；下一天的單和回測一樣：${s.match.nextSame}` : '',
    `${ETF.short} 回測換手：${(state.backtest?.etfSwitches || []).map(w => `${w.date} ${w.action} ${w.px}`).join('、') || '無'}；模擬：${O.filter(o => o.pot === 'etf' && o.status === 'filled').map(o => `${o.fillDate} ${o.side} ${o.px}`).join('、') || '無'}`,
    `股利入帳 ${divEv.length} 筆共 ${fmt(divEv.reduce((x, e) => x + e.amount, 0))} 元${splitEv.length ? `；分割調整 ${splitEv.length} 筆` : ''}；持有：${s.holdings.map(h => `${h.id} ${h.shares} 股`).join('、') || '無'}${s.etf.shares ? `、${ETF.id} ${s.etf.shares} 股` : ''}`,
    `查價測試：${probe.join('；')}`,
  ]);
  if (divEv.length) annotate('notice', `${LABEL}：重播的股利入帳（${divEv.length} 筆）`, divEv.slice(-20).map(e => `${e.date} ${e.id} ${e.name} ${e.amount} 元`));
  if (splitEv.length) annotate('warning', `${LABEL}：重播時調整了分割（${splitEv.length} 筆，同一份資料不該發生）`, splitEv.map(e => `${e.date} ${e.id} ${e.name} ${e.note}：${e.sharesBefore} → ${e.sharesAfter} 股`));
  const bt = new Map((state.backtest?.trades || []).map(x => [`${x.id}@${x.buyDate}`, x]));
  const rows = O.filter(o => o.pot === 'strong' && o.side === 'buy' && o.status === 'filled').map(o => {
    const sell = O.find(x => x.pot === 'strong' && x.side === 'sell' && x.status === 'filled' && x.id === o.id && x.buyDate === o.fillDate), x = bt.get(`${o.id}@${o.fillDate}`);
    return `${o.id} ${o.fillDate.slice(5)} 買 ${o.px}${o.est ? '' : '（實價）'} ${o.shares} 股 → ${sell ? `${sell.fillDate.slice(5)} 賣 ${sell.px} ${sell.retPct}%` : '持有'}｜回測 ${x ? `買 ${x.buyPx} → ${x.sellDate ? `${x.sellDate.slice(5)} 賣 ${x.sellPx}` : '持有'} ${x.retPct}%` : '沒買'}`;
  });
  if (rows.length) annotate('notice', `${LABEL}：重播的${STRONG_NAME}交易（最近 ${Math.min(rows.length, 30)} 筆）`, rows.slice(-30));
  const odd = O.filter(o => o.status === 'unfilled' || o.status === 'cancelled').map(o => `${o.no} ${STATUS[o.status]}：${o.note || ''}`);
  if (odd.length || log.length) annotate('notice', `${LABEL}：重播的沒成交、取消與提醒`, [...odd.slice(-15), ...[...new Set(log)].slice(-15)]);

  // 明顯錯誤就讓這一步失敗（GitHub 會寄信）
  const errors = [];
  if (!(s.paper.total > 0)) errors.push('模擬帳戶總值不是正數');
  if (state.strong.cash < -1 || state.etf.cash < -1) errors.push(`現金變負的：${STRONG_NAME} ${state.strong.cash}、${ETF.short} ${state.etf.cash}`);
  if (state.strong.positions.length > K) errors.push(`${STRONG_NAME}持有 ${state.strong.positions.length} 檔，超過 ${K}`);
  if (new Set(O.map(o => o.no)).size !== O.length) errors.push('單號重複');
  if (O.some(o => o.late)) errors.push('重播不該有事後補記的單');
  if (errors.length) { annotate('error', `重播檢查沒過（${LABEL}）`, errors); process.exitCode = 1; }
  else if (b && Math.abs(s.paper.total - b.total) / base > 0.02) annotate('warning', `重播和回測差超過 2%（${LABEL}）`, [`模擬 ${fmt(s.paper.total)}、回測 ${fmt(b.total)}：看上面的交易比對`]);
}

const REPLAY_DAYS = Math.floor(Number(process.env.PAPER_REPLAY_DAYS) || 0);
(REPLAY_DAYS > 0 ? replay(REPLAY_DAYS) : main()).catch(e => {
  const message = e?.message || String(e);
  try { writeJson('run.json', { at: new Date().toISOString(), ok: false, event: EVENT, error: message, stack: String(e?.stack || '').split('\n').slice(0, 6) }); } catch { /* 寫不了也要讓 Actions 顯示失敗 */ }
  console.error(`::error::模擬下單紀錄失敗：${message}`);
  stepSummary([`失敗：${message}`]);
  process.exit(1);
});
