// 台股策略回測引擎：純函式，不碰網路與畫面。瀏覽器的 Web Worker 與 GitHub Actions 的驗證共用這一份。
// 強勢股輪動的訊號、成交與補位方式對照 tw-trading-dashboard 的 tools/backtest/strong.mjs；
// 0050 抱住與大盤開關對照同一檔的 etfNav。訊號只用當天收盤（含）以前的資料，最快隔一個交易日成交。

export const FEE = 0.001425, TAX = 0.003, ETF_TAX = 0.001;
export const WARMUP = 260; // 資料前 260 個交易日只用來算均線與成交值排名，回測最早從這之後開始

export const DEFAULTS = Object.freeze({
  start: '2019-03-04', end: '', capital: 1_000_000,
  weight: 100, etfMode: 'hold', rebalance: true,
  poolMax: 150, moneyMin: 1, priceMin: 15, barsMin: 253,
  fastMa: 20, slowMa: 60, rankDays: 60, marketMa: 60,
  pickMax: 5, sectorMax: 0, refill: 'day',
  stopPct: 15, exitMa: 60, takeProfitPct: 0, trailPct: 0, maxHoldDays: 0, marketExit: false,
  when: 'noon', etfWhen: 'open', feeDiscount: 1,
  gateMa: 60, gateCheck: 'week',
  rankBy: 'ret', // ret：近 rankDays 日漲幅；foreign20：外資近 20 日買超金額 ÷ 成交金額（要先 attachForeign，目前只有模擬下單用）
  // mode：rotation＝強勢股輪動（每天補位）；revmom＝月營收動能（FinLab 公開規則：每月 revDay 日後第一個交易日換股，要先 attachRevenue；網站的 worker.js 會另外下載月營收）
  mode: 'rotation', revDays: 5, revDay: 11, revPool: 250,
  // revRankBy（月營收動能的排名）：ret＝近 revDays 日平均漲幅；sue＝漲幅百分位＋營收驚喜百分位；trust＝漲幅百分位＋投信近 20 日買超百分位（要先 attachTrust）。
  // 後兩種是 2026-12-29 策略組合研究「個股籃」的成員，目前只有模擬下單用
  revRankBy: 'ret',
});

export const LIMITS = Object.freeze({
  capital: [10_000, 1e10], weight: [0, 100], poolMax: [10, 200], moneyMin: [0, 50], priceMin: [10, 5000], barsMin: [0, 1000],
  fastMa: [0, 240], slowMa: [0, 240], rankDays: [5, 240], marketMa: [0, 240], pickMax: [1, 20], sectorMax: [0, 20],
  stopPct: [0, 90], exitMa: [0, 240], takeProfitPct: [0, 1000], trailPct: [0, 90], maxHoldDays: [0, 2000],
  feeDiscount: [0.1, 1], gateMa: [5, 240], revDays: [1, 20], revDay: [1, 28], revPool: [50, 250],
});
const CHOICES = { etfMode: ['hold', 'gate', 'cash'], refill: ['day', 'week'], when: ['noon', 'open', 'close'], etfWhen: ['noon', 'open', 'close'], gateCheck: ['week', 'day'], rankBy: ['ret', 'foreign20'], mode: ['rotation', 'revmom'], revRankBy: ['ret', 'sue', 'trust'] };
const INTEGER = ['poolMax', 'barsMin', 'fastMa', 'slowMa', 'rankDays', 'marketMa', 'pickMax', 'sectorMax', 'exitMa', 'maxHoldDays', 'gateMa', 'revDays', 'revDay', 'revPool'];
// 開始、結束日期與資金不屬於策略本身，套用預設方案時保留
export const ACCOUNT_KEYS = ['start', 'end', 'capital'];

// 月營收動能：和 App 自動選股（2026-12-27 起的預設）與模擬下單同一套規則
const REVMOM = { mode: 'revmom', pickMax: 10, stopPct: 10 };
export const PRESETS = Object.freeze([
  { id: 'v31', name: '強勢股輪動 v3.1', params: {} },
  { id: 'gate', name: '大盤開關：0050＋季線', params: { weight: 0, etfMode: 'gate' } },
  { id: 'hold', name: '0050 抱住不動', params: { weight: 0, etfMode: 'hold' } },
  { id: 'gate80rev', name: '大盤開關 80%＋月營收動能 20%（App 預設）', params: { weight: 20, etfMode: 'gate', ...REVMOM } },
  { id: 'gate70rev', name: '大盤開關 70%＋月營收動能 30%', params: { weight: 30, etfMode: 'gate', ...REVMOM } },
  { id: 'revmom', name: '月營收動能（單獨）', params: { ...REVMOM } },
  { id: 'gate80', name: '大盤開關 80%＋強勢股 v3.1 20%', params: { weight: 20, etfMode: 'gate' } },
  { id: 'hold80', name: '0050 抱住 80%＋強勢股 20%', params: { weight: 20, etfMode: 'hold' } },
  { id: 'v30', name: '強勢股輪動 v3.0（不設停損）', params: { stopPct: 0 } },
]);
export const REASONS = Object.freeze({ stop: '停損', rebal: '每月換股', ma: '跌破均線', tp: '停利', trail: '高點回落', time: '持有到期', market: '大盤轉弱', end: '仍持有' });

export function sanitize(input = {}) {
  const P = { ...DEFAULTS };
  for (const [k, v] of Object.entries(input || {})) {
    if (!(k in DEFAULTS) || v == null || v === '') continue;
    if (LIMITS[k]) { const n = Number(v); if (Number.isFinite(n)) P[k] = Math.min(LIMITS[k][1], Math.max(LIMITS[k][0], n)); }
    else if (CHOICES[k]) { if (CHOICES[k].includes(v)) P[k] = v; }
    else if (typeof DEFAULTS[k] === 'boolean') P[k] = v === true || v === 'true' || v === '1' || v === 1;
    else if (k === 'start' || k === 'end') { if (/^\d{4}-\d{2}-\d{2}$/.test(String(v))) P[k] = String(v); }
  }
  for (const k of INTEGER) P[k] = Math.round(P[k]);
  return P;
}

export function weekKey(date) {
  const d = new Date(date + 'T00:00:00Z'), offset = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - offset + 3);
  return d.toISOString().slice(0, 10);
}

/* ---------- 資料解碼 ---------- */
// 網站資料檔格式見 scripts/build-data.mjs：收盤價（×100）逐日差分、開盤與收盤的差、成交值（十萬元）、還原因子分段
export function decode(raw) {
  const cal = raw.cal, N = cal.length, num = v => (v == null ? NaN : v);
  const weekEnd = new Uint8Array(N);
  for (let t = 0; t < N; t++) weekEnd[t] = t === N - 1 || weekKey(cal[t]) !== weekKey(cal[t + 1]) ? 1 : 0;
  const stocks = raw.stocks.map((s, idx) => {
    const len = s.c.length, calMap = new Int32Array(N).fill(-1);
    let n = 0;
    for (const v of s.c) if (v !== null) n++;
    const close = new Float64Array(n), open = new Float64Array(n), adj = new Float64Array(n), money = new Float64Array(n), barCal = new Int32Array(n);
    let prev = 0, j = 0, fi = 0, factor = 1;
    for (let k = 0; k < len; k++) {
      while (fi < s.f.length && s.f[fi][0] <= k) factor = s.f[fi++][1];
      const v = s.c[k];
      if (v === null) continue;
      const cc = j === 0 ? v : prev + v;
      prev = cc;
      close[j] = cc / 100; open[j] = (cc + s.o[k]) / 100; adj[j] = close[j] * factor; money[j] = s.m[k] * 1e5;
      barCal[j] = s.s + k; calMap[s.s + k] = j; j++;
    }
    const padj = new Float64Array(n + 1), pmny = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) { padj[i + 1] = padj[i] + adj[i]; pmny[i + 1] = pmny[i] + money[i]; }
    return { idx, id: s.id, name: s.name || '', sector: s.sector || '', market: s.market || '', b0: s.b0 || 0, n, close, open, adj, money, barCal, cal: calMap, padj, pmny };
  });
  return {
    cal, N, weekEnd, stocks, updated: raw.updated,
    taiex: Float64Array.from(raw.taiex, num),
    etf: { open: Float64Array.from(raw.etf.open, num), close: Float64Array.from(raw.etf.close, num), adj: Float64Array.from(raw.etf.adj, num) },
  };
}

// 外資買賣超（scripts/build-data.mjs 另存的 foreign.json.gz）：每檔建立「外資買賣超金額」與「有資料的天數」的前綴和
// 每天買賣超股數 × 收盤價的累加（pv）與有資料天數的累加（ph），外資、投信共用
function attachNet(M, F, pv, ph) {
  const unit = F.unit || 1, di = new Map(F.dates.map((d, k) => [d, k])), tk = M.cal.map(d => (di.has(d) ? di.get(d) : -1));
  for (const st of M.stocks) {
    const arr = F.net[st.id], v = new Float64Array(st.n + 1), h = new Int32Array(st.n + 1);
    for (let i = 0; i < st.n; i++) {
      const k = tk[st.barCal[i]], sh = k >= 0 && arr ? (arr[k] || 0) * unit : 0;
      v[i + 1] = v[i] + sh * st.close[i]; h[i + 1] = h[i] + (k >= 0 ? 1 : 0);
    }
    st[pv] = v; st[ph] = h;
  }
  return { first: F.dates[0] || null, last: F.dates.at(-1) || null, days: F.dates.length };
}
export function attachForeign(M, F) { M.foreign = attachNet(M, F, 'pfv', 'phv'); return M; }
// 投信買賣超（scripts/build-data.mjs 另存的 trust.json.gz，格式和外資相同）
export function attachTrust(M, T) { M.trust = attachNet(M, T, 'ptv', 'pthv'); return M; }
// 外資近 k 日買賣超金額 ÷ 同期成交金額；k 天裡缺資料超過 2 天就算不出來（排名時排最後）
function netRatio(st, i, pv, ph, k = 20) {
  const v = st[pv], h = st[ph];
  if (!v || i + 1 < k || h[i + 1] - h[i + 1 - k] < k - 2) return NaN;
  const m = st.pmny[i + 1] - st.pmny[i + 1 - k];
  return m > 0 ? (v[i + 1] - v[i + 1 - k]) / m : NaN;
}
const foreignRatio = (st, i, k = 20) => netRatio(st, i, 'pfv', 'phv', k);
const trustRatio = (st, i, k = 20) => netRatio(st, i, 'ptv', 'pthv', k);

// 月營收（scripts/build-data.mjs 另存的 revenue.json.gz）：每檔一列月營收（千元，0＝沒有資料），和 months 對齊
export function attachRevenue(M, R) {
  const idx = new Map(R.months.map((m, k) => [m, k]));
  for (const st of M.stocks) st.rev = R.rev[st.id] || null;
  M.revenue = { first: R.months[0] || null, last: R.months.at(-1) || null, months: R.months.length, idx };
  return M;
}
const ymAdd = (ym, k) => {
  let y = Number(ym.slice(0, 4)), m = Number(ym.slice(5, 7)) + k;
  while (m < 1) { m += 12; y--; }
  while (m > 12) { m -= 12; y++; }
  return `${y}-${String(m).padStart(2, '0')}`;
};
// 換股日（每月 revDay 日以後）收盤能用的月營收＝上個月以前；近 12 個月都要有
function revInfo(M, st, t) {
  if (!M.revenue || !st.rev) return null;
  const month = ymAdd(M.cal[t].slice(0, 7), -1), k = M.revenue.idx.get(month);
  if (k == null || k < 11) return null;
  let s3 = 0, s12 = 0, hi = 0;
  for (let j = 0; j < 12; j++) { const v = st.rev[k - j]; if (!(v > 0)) return null; if (j < 3) s3 += v; s12 += v; if (v > hi) hi = v; }
  return { month, r3: s3 / 3, r12: s12 / 12, last: st.rev[k], high12: st.rev[k] >= hi };
}
// 營收驚喜：上個月營收年增率比之前 12 個月的年增率平均高多少，再除以它們的標準差（至少 5%）；要有近 25 個月營收，不夠就算不出來
function revSue(M, st, t) {
  if (!M.revenue || !st.rev) return NaN;
  const k = M.revenue.idx.get(ymAdd(M.cal[t].slice(0, 7), -1));
  if (k == null || k < 24) return NaN;
  const y = [];
  for (let j = 0; j <= 12; j++) { const a = st.rev[k - j], b = st.rev[k - j - 12]; if (!(a > 0 && b > 0)) return NaN; y.push(a / b - 1); }
  const base = y.slice(1), m = base.reduce((x, v) => x + v, 0) / base.length, sd = Math.sqrt(base.reduce((x, v) => x + (v - m) ** 2, 0) / base.length);
  return (y[0] - m) / Math.max(sd, 0.05);
}
// 百分位（0～1，大的好），算不出來的給 0.5
function pctRank(rows, key, out) {
  const ok = rows.map((r, k) => k).filter(k => Number.isFinite(rows[k][key])).sort((a, b) => rows[a][key] - rows[b][key]), n = ok.length;
  for (const r of rows) r[out] = 0.5;
  ok.forEach((k, j) => { rows[k][out] = n > 1 ? j / (n - 1) : 0.5; });
}
// 每月 D 日以後的第一個交易日
function isRevDay(cal, t, D) {
  const dd = Number(cal[t].slice(8, 10));
  return dd >= D && (t === 0 || cal[t - 1].slice(0, 7) !== cal[t].slice(0, 7) || Number(cal[t - 1].slice(8, 10)) < D);
}
const revReady = (M, t) => !!M.revenue && M.revenue.idx.has(ymAdd(M.cal[t].slice(0, 7), -1));
// 股票池：股價 ≥ 10 元、近 20 個交易日都有成交，依近 20 日成交值取前 revPool 名（和網站資料收錄的條件相同，沒有偷看未來）
function revPoolAt(M, P, t) {
  const out = [];
  for (const st of M.stocks) {
    const i = st.cal[t];
    if (i < 19 || st.cal[t - 19] !== i - 19 || st.close[i] < 10) continue;
    out.push({ st, i, am: st.pmny[i + 1] - st.pmny[i - 19] });
  }
  out.sort((a, b) => b.am - a.am);
  if (out.length > P.revPool) out.length = P.revPool;
  return out;
}
// 月營收動能排名：近 3 月平均營收 > 近 12 月平均、收盤站上 20／60／120 日線，依近 revDays 日平均漲幅由大到小。
// 近 revDays 日有單日漲跌超過 11% 的不列入（台股漲跌幅上限 10%，超過多半是還原價資料錯誤）
function revRank(M, P, t) {
  const k = P.revDays, out = [];
  for (const { st, i } of revPoolAt(M, P, t)) {
    if (i < 120 || i < k) continue;
    const a = st.adj[i];
    if (!(a > sma(st.padj, i, 20) && a > sma(st.padj, i, 60) && a > sma(st.padj, i, 120))) continue;
    let s = 0, bad = false;
    for (let j = i - k + 1; j <= i; j++) { const r = st.adj[j] / st.adj[j - 1] - 1; if (Math.abs(r) > 0.11) { bad = true; break; } s += r; }
    if (bad) continue;
    const r = revInfo(M, st, t);
    if (!r || !(r.r3 > r.r12)) continue;
    out.push({ st, i, v: s / k, r });
  }
  if (P.revRankBy === 'ret') return out.sort((a, b) => b.v - a.v);
  // 漲幅百分位＋營收驚喜（或投信買超）百分位，在符合條件的股票之間排
  for (const c of out) c.x = P.revRankBy === 'sue' ? revSue(M, c.st, t) : trustRatio(c.st, c.i);
  pctRank(out, 'v', 'pv'); pctRank(out, 'x', 'px');
  for (const c of out) c.score = c.pv + c.px;
  return out.sort((a, b) => b.score - a.score);
}

/* ---------- 共用小工具 ---------- */
const TICKS = [[10, 0.01], [50, 0.05], [100, 0.1], [500, 0.5], [1000, 1], [Infinity, 5]];
function roundTick(v, up) {
  let s = 0.01;
  for (const [lim, step] of TICKS) if (v < lim) { s = step; break; }
  const d = Math.max(0, Math.ceil(-Math.log10(s) - 1e-9)), r = (up ? Math.ceil(v / s - 1e-9) : Math.floor(v / s + 1e-9)) * s;
  return Math.round(r * 10 ** d) / 10 ** d;
}
// 漲跌停 10%：開盤（或收盤）就在漲停價買不到、在跌停價賣不掉
function canFill(st, i, type, when) {
  const prev = i > 0 ? st.close[i - 1] : NaN, lim = prev > 0 ? { up: roundTick(prev * 1.1, false), down: roundTick(prev * 0.9, true) } : null;
  const ok = px => px > 0 && (!lim || (type === 'buy' ? px < lim.up : px > lim.down));
  if (when === 'open') return ok(st.open[i]);
  if (when === 'close') return ok(st.close[i]);
  return ok(st.open[i]) || ok(st.close[i]); // 中午：開盤與收盤都鎖住才算整天沒成交
}
const rawPx = (st, i, when) => (when === 'open' ? st.open[i] : when === 'close' ? st.close[i] : (st.open[i] + st.close[i]) / 2);
const adjPx = (st, i, when) => rawPx(st, i, when) * st.adj[i] / st.close[i];
const sma = (pre, i, k) => (k > 0 && i + 1 >= k ? (pre[i + 1] - pre[i + 1 - k]) / k : NaN);
const r2 = v => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

// 加權指數在 k 日均線之上（k = 0 表示不看）；均線視窗內缺資料時視為不成立
function aboveMa(values, k) {
  const N = values.length, ok = new Uint8Array(N);
  if (!(k > 0)) return ok.fill(1);
  let sum = 0, bad = 0;
  for (let i = 0; i < N; i++) {
    const v = values[i];
    if (v > 0) sum += v; else bad++;
    if (i >= k) { const u = values[i - k]; if (u > 0) sum -= u; else bad--; }
    if (i >= k - 1 && !bad) ok[i] = v > sum / k ? 1 : 0;
  }
  return ok;
}

// 當天的選股範圍：近 20 個交易日都有成交、股價與 20 日平均成交值達門檻，依成交值由大到小取前 poolMax 名
function poolAt(M, P, t) {
  const out = [], minMoney = P.moneyMin * 1e8;
  for (const st of M.stocks) {
    const i = st.cal[t];
    if (i < 19 || st.cal[t - 19] !== i - 19 || st.close[i] < P.priceMin) continue;
    const am = (st.pmny[i + 1] - st.pmny[i - 19]) / 20;
    if (am >= minMoney) out.push({ st, i, am });
  }
  out.sort((a, b) => b.am - a.am);
  if (out.length > P.poolMax) out.length = P.poolMax;
  return out;
}

function makePasses(P) {
  return (st, i) => {
    if (st.b0 + i + 1 < P.barsMin || i < P.rankDays) return false;
    const a = st.adj[i];
    if (!(a > st.adj[i - P.rankDays])) return false;
    const f = P.fastMa > 0 ? sma(st.padj, i, P.fastMa) : null, s = P.slowMa > 0 ? sma(st.padj, i, P.slowMa) : null;
    if (f !== null && !(a > f)) return false;
    if (f !== null && s !== null && !(f > s)) return false;
    if (f === null && s !== null && !(a > s)) return false;
    if (P.exitMa > 0 && !(a > sma(st.padj, i, P.exitMa))) return false;
    return true;
  };
}

// v：近 rankDays 日漲幅（倍數）。rankBy 為 foreign20 且已 attachForeign 時改依外資買超比例 f 排序，算不出來的排最後（同分維持成交值順序）
function rankList(M, P, t, held, passes) {
  const byForeign = P.rankBy === 'foreign20' && !!M.foreign;
  return poolAt(M, P, t)
    .filter(({ st, i }) => !held.has(st) && passes(st, i))
    .map(({ st, i }) => {
      const v = st.adj[i] / st.adj[i - P.rankDays];
      if (!byForeign) return { st, i, v, key: v };
      const f = foreignRatio(st, i);
      return { st, i, v, f, key: Number.isFinite(f) ? f : -Infinity };
    })
    .sort((a, b) => b.key - a.key);
}

/* ---------- 強勢股輪動 ---------- */
function simulateStrong(M, P, S, E, mkt) {
  const { cal } = M, K = P.pickMax, fee = FEE * P.feeDiscount, sellCost = fee + TAX, when = P.when;
  const stop = P.stopPct > 0 ? 1 - P.stopPct / 100 : 0, tp = P.takeProfitPct > 0 ? 1 + P.takeProfitPct / 100 : Infinity, trail = P.trailPct > 0 ? 1 - P.trailPct / 100 : 0;
  const passes = makePasses(P), nav = new Float64Array(E - S + 1), trades = [], sells = new Map();
  let cash = 1, pos = [], buys = [], act = 0;
  for (let t = S; t <= E; t++) {
    let acted = false;
    for (const [p, why] of sells) {
      const i = p.st.cal[t];
      if (i < 0 || !canFill(p.st, i, 'sell', when)) continue;
      const got = p.units * adjPx(p.st, i, when) * (1 - sellCost);
      cash += got;
      trades.push({ id: p.st.id, name: p.st.name, sector: p.st.sector, buyT: p.t - S, buyDate: cal[p.t], buyPx: r2(p.rawEntry), sellDate: cal[t], sellPx: r2(rawPx(p.st, i, when)), days: t - p.t, ret: (got / p.money - 1) * 100, money: p.money, why });
      pos = pos.filter(q => q !== p); sells.delete(p); acted = true;
    }
    if (buys.length) {
      let eq = cash;
      for (const p of pos) { const i = p.st.cal[t]; eq += p.units * (i >= 0 ? adjPx(p.st, i, when) : p.last); }
      const size = eq / K;
      for (const st of buys) {
        const i = st.cal[t], money = Math.min(size, cash);
        if (pos.length >= K || i < 1 || !canFill(st, i, 'buy', when) || money < 1e-9) continue;
        const x = adjPx(st, i, when);
        cash -= money;
        pos.push({ st, t, entry: x, units: money / (1 + fee) / x, money, high: x, last: st.adj[i], rawEntry: rawPx(st, i, when) });
        acted = true;
      }
      buys = [];
    }
    if (acted) act++;
    let v = cash;
    for (const p of pos) { const i = p.st.cal[t]; if (i >= 0) p.last = p.st.adj[i]; v += p.units * p.last; }
    nav[t - S] = v;
    // 收盤後：檢查賣出條件，隔一個交易日成交
    for (const p of pos) {
      const i = p.st.cal[t];
      if (i < 0) continue;
      const a = p.st.adj[i];
      if (a > p.high) p.high = a;
      if (sells.has(p)) continue;
      const why = stop && a <= p.entry * stop ? 'stop'
        : trail && a <= p.high * trail ? 'trail'
          : a >= p.entry * tp ? 'tp'
            : P.exitMa > 0 && a < sma(p.st.padj, i, P.exitMa) ? 'ma'
              : P.maxHoldDays > 0 && t - p.t >= P.maxHoldDays ? 'time'
                : P.marketExit && !mkt[t] ? 'market' : null;
      if (why) sells.set(p, why);
    }
    const slots = K - pos.length + sells.size;
    if (slots <= 0 || !(P.refill === 'day' || M.weekEnd[t]) || !mkt[t]) continue;
    const held = new Set(pos.map(p => p.st)), cands = rankList(M, P, t, held, passes);
    if (P.sectorMax > 0) {
      const count = new Map(), key = st => st.sector || st.id;
      for (const p of pos) if (!sells.has(p)) count.set(key(p.st), (count.get(key(p.st)) || 0) + 1);
      for (const c of cands) {
        if (buys.length >= slots) break;
        const k = key(c.st), n = count.get(k) || 0;
        if (n >= P.sectorMax) continue;
        count.set(k, n + 1); buys.push(c.st);
      }
    } else buys = cands.slice(0, slots).map(c => c.st);
  }
  return { nav, trades, act, pos, sells, buys, passes, sellCost };
}

/* ---------- 月營收動能：每月換一次股 ---------- */
// 換股日收盤排出前 pickMax 名；隔一個交易日先賣掉不在名單裡的，再買進名單裡還沒持有的（每檔＝當時市值 1/pickMax）。
// 每天收盤跌到買價 −stopPct% 就隔天賣，空出來的錢等下個月換股。不看大盤。
function simulateRevMom(M, P, S, E) {
  const { cal } = M, K = P.pickMax, fee = FEE * P.feeDiscount, sellCost = fee + TAX, when = P.when;
  const stop = P.stopPct > 0 ? 1 - P.stopPct / 100 : 0;
  const nav = new Float64Array(E - S + 1), trades = [], sells = new Map(), skipped = [];
  let cash = 1, pos = [], order = null, act = 0;
  for (let t = S; t <= E; t++) {
    let acted = false;
    if (order) for (const p of pos) if (!order.keep.has(p.st) && !sells.has(p)) sells.set(p, 'rebal');
    for (const [p, why] of sells) {
      const i = p.st.cal[t];
      if (i < 0 || !canFill(p.st, i, 'sell', when)) continue;
      const got = p.units * adjPx(p.st, i, when) * (1 - sellCost);
      cash += got;
      trades.push({ id: p.st.id, name: p.st.name, sector: p.st.sector, buyT: p.t - S, buyDate: cal[p.t], buyPx: r2(p.rawEntry), sellDate: cal[t], sellPx: r2(rawPx(p.st, i, when)), days: t - p.t, ret: (got / p.money - 1) * 100, money: p.money, why });
      pos = pos.filter(q => q !== p); sells.delete(p); acted = true;
    }
    if (order) {
      let eq = cash;
      for (const p of pos) { const i = p.st.cal[t]; eq += p.units * (i >= 0 ? adjPx(p.st, i, when) : p.last); }
      const size = eq / K;
      for (const st of order.buy) {
        if (pos.length >= K) break;
        if (pos.some(p => p.st === st)) continue;
        const i = st.cal[t], money = Math.min(size, cash);
        if (i < 1 || !canFill(st, i, 'buy', when) || money < 1e-9) continue;
        const x = adjPx(st, i, when);
        cash -= money;
        pos.push({ st, t, entry: x, units: money / (1 + fee) / x, money, high: x, last: st.adj[i], rawEntry: rawPx(st, i, when) });
        acted = true;
      }
      order = null;
    }
    if (acted) act++;
    let v = cash;
    for (const p of pos) { const i = p.st.cal[t]; if (i >= 0) p.last = p.st.adj[i]; v += p.units * p.last; }
    nav[t - S] = v;
    for (const p of pos) {
      const i = p.st.cal[t];
      if (i < 0) continue;
      const a = p.st.adj[i];
      if (a > p.high) p.high = a;
      if (!sells.has(p) && stop && a <= p.entry * stop) sells.set(p, 'stop');
    }
    if (isRevDay(cal, t, P.revDay)) {
      if (revReady(M, t)) { const top = revRank(M, P, t).slice(0, K); order = { keep: new Set(top.map(c => c.st)), buy: top.map(c => c.st), t }; }
      else skipped.push(cal[t]);
    }
  }
  // 明天要下的單：停損或沒賣掉的、換股要賣的；要買的是名單裡還沒持有（或今天要賣掉）的
  if (order) for (const p of pos) if (!order.keep.has(p.st) && !sells.has(p)) sells.set(p, 'rebal');
  const buys = order ? order.buy.filter(st => { const p = pos.find(q => q.st === st); return !p || sells.has(p); }) : [];
  return { nav, trades, act, pos, sells, buys, order, skipped, sellCost };
}

/* ---------- 0050：抱住、大盤開關或現金 ---------- */
function simulateEtf(M, P, S, E, mode, gateOk) {
  const { cal, etf, weekEnd } = M, nav = new Float64Array(E - S + 1), switches = [];
  if (mode === 'cash') return { nav: nav.fill(1), act: 0, switches, holding: false, want: false };
  const fee = FEE * P.feeDiscount, when = P.etfWhen, check = t => P.gateCheck === 'day' || weekEnd[t];
  const raw = t => (when === 'open' ? etf.open[t] : when === 'close' ? etf.close[t] : (etf.open[t] + etf.close[t]) / 2);
  let want = mode === 'hold';
  if (mode === 'gate') { let k = S - 1; while (k > 0 && !check(k)) k--; want = !!gateOk[k]; }
  let cash = 1, u = 0, act = 0, last = 1;
  for (let t = S; t <= E; t++) {
    const c = etf.close[t], a = etf.adj[t], x = c > 0 && a > 0 ? raw(t) * a / c : NaN;
    if (x > 0 && want && !u) { u = cash * (1 - fee) / x; cash = 0; act++; switches.push({ date: cal[t], action: 'buy', px: r2(raw(t)) }); }
    else if (x > 0 && !want && u) { cash = u * x * (1 - fee - ETF_TAX); u = 0; act++; switches.push({ date: cal[t], action: 'sell', px: r2(raw(t)) }); }
    nav[t - S] = a > 0 ? cash + u * a : last;
    last = nav[t - S];
    if (mode === 'gate' && check(t)) want = !!gateOk[t];
  }
  return { nav, act, switches, holding: u > 0, want };
}

/* ---------- 統計 ---------- */
const yearsBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / (365.25 * 864e5);
function stats(nav, dates) {
  const n = nav.length;
  let peak = 1, pk = -1, mdd = 0, from = -1, to = -1;
  for (let k = 0; k < n; k++) {
    const v = nav[k];
    if (v > peak) { peak = v; pk = k; }
    const dd = 1 - v / peak;
    if (dd > mdd) { mdd = dd; from = pk; to = k; }
  }
  let back = -1;
  if (to >= 0) { const level = from >= 0 ? nav[from] : 1; for (let k = to + 1; k < n; k++) if (nav[k] >= level) { back = k; break; } }
  const mult = nav[n - 1], years = yearsBetween(dates[0], dates[n - 1]);
  return { mult, cagr: years >= 0.25 ? mult ** (1 / years) - 1 : null, mdd, ddFrom: to >= 0 ? (from >= 0 ? dates[from] : dates[0]) : null, ddTo: to >= 0 ? dates[to] : null, ddBack: back >= 0 ? dates[back] : null, years };
}
function yearly(dates, series) {
  const rows = [];
  let prev = -1;
  for (let k = 0; k < dates.length; k++) {
    const y = dates[k].slice(0, 4);
    if (k < dates.length - 1 && dates[k + 1].slice(0, 4) === y) continue;
    const row = { year: y, from: dates[prev + 1], to: dates[k] };
    for (const [key, nav] of Object.entries(series)) if (nav) row[key] = nav[k] / (prev >= 0 ? nav[prev] : 1) - 1;
    rows.push(row); prev = k;
  }
  return rows;
}
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
function tradeStats(trades) {
  const win = trades.filter(t => t.ret > 0), loss = trades.filter(t => t.ret <= 0), mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
  return {
    count: trades.length, winRate: trades.length ? win.length / trades.length : null,
    avgWin: mean(win.map(t => t.ret)), avgLoss: mean(loss.map(t => t.ret)), avgRet: mean(trades.map(t => t.ret)),
    medWinDays: median(win.map(t => t.days)), medLossDays: median(loss.map(t => t.days)),
    best: trades.length ? Math.max(...trades.map(t => t.ret)) : null, worst: trades.length ? Math.min(...trades.map(t => t.ret)) : null,
  };
}

/* ---------- 主程式 ---------- */
export function run(M, input) {
  const started = Date.now(), P = sanitize(input), { cal, N } = M;
  let S = cal.findIndex(d => d >= P.start);
  if (S < 0) S = N - 1;
  S = Math.min(N - 1, Math.max(WARMUP, S));
  let E = N - 1;
  if (P.end) while (E > S && cal[E] > P.end) E--;
  const n = E - S + 1, w = P.weight / 100, dates = cal.slice(S, E + 1);
  const mkt = aboveMa(M.taiex, P.marketMa), gate = aboveMa(M.taiex, P.gateMa);
  const strong = w > 0 ? (P.mode === 'revmom' ? simulateRevMom(M, P, S, E) : simulateStrong(M, P, S, E, mkt)) : null;
  const etf = w < 1 ? simulateEtf(M, P, S, E, P.etfMode, gate) : null;
  const bench = simulateEtf(M, { ...P, etfWhen: 'open' }, S, E, 'hold', gate);

  // 兩類資金合併：每年最後交易日調回原比例（可關閉）。scale[k]＝當天 1 單位強勢股淨值對應總資金的比例
  const nav = new Float64Array(n), scale = new Float64Array(n);
  if (!etf) { nav.set(strong.nav); scale.fill(1); }
  else if (!strong) nav.set(etf.nav);
  else {
    let base = 1, pa = 1, pb = 1;
    for (let k = 0; k < n; k++) {
      nav[k] = base * (w * strong.nav[k] / pa + (1 - w) * etf.nav[k] / pb);
      scale[k] = base * w / pa;
      if (P.rebalance && k + 1 < n && dates[k].slice(0, 4) !== dates[k + 1].slice(0, 4)) { base = nav[k]; pa = strong.nav[k]; pb = etf.nav[k]; }
    }
  }
  const st = stats(nav, dates), cap = P.capital;
  const out = {
    params: P, dates, latest: E === N - 1, lastDate: cal[N - 1], dataFirst: cal[WARMUP],
    nav, bench: bench.nav, strongNav: strong && etf ? strong.nav : null, etfNav: strong && etf ? etf.nav : null,
    stats: st, benchStats: stats(bench.nav, dates),
    strongStats: strong ? stats(strong.nav, dates) : null, etfStats: etf ? stats(etf.nav, dates) : null,
    yearly: yearly(dates, { total: nav, strong: strong && etf ? strong.nav : null, etf: strong && etf ? etf.nav : null, bench: bench.nav }),
    actPerYear: st.years > 0 ? ((strong?.act || 0) + (etf?.act || 0)) / st.years : null,
    trades: [], tradeStats: null, holdings: [], next: null, ranking: [], etf: null,
  };
  if (strong) {
    out.trades = strong.trades.map(t => ({ ...t, money: t.money * scale[t.buyT] * cap, pnl: t.money * scale[t.buyT] * cap * t.ret / 100 }));
    out.tradeStats = tradeStats(strong.trades);
    const endScale = scale[n - 1] * cap;
    out.holdings = strong.pos.map(p => {
      const i = p.st.cal[E] >= 0 ? p.st.cal[E] : p.st.barCal.findLastIndex(c => c <= E), lastRaw = p.st.close[i], k = lastRaw / p.st.adj[i];
      const line = P.mode !== 'revmom' && P.exitMa > 0 ? sma(p.st.padj, i, P.exitMa) : NaN, hard = P.stopPct > 0 ? p.entry * (1 - P.stopPct / 100) : NaN;
      const stopAdj = Math.max(Number.isFinite(hard) ? hard : -Infinity, Number.isFinite(line) ? line : -Infinity);
      const ret = (p.units * p.last * (1 - strong.sellCost) / p.money - 1) * 100;
      return {
        id: p.st.id, name: p.st.name, sector: p.st.sector, buyDate: cal[p.t], buyPx: r2(p.rawEntry), lastPx: r2(lastRaw), days: E - p.t, ret,
        stopPx: Number.isFinite(stopAdj) ? r2(stopAdj * k) : null, value: p.units * p.last * endScale, pnl: p.money * scale[p.t - S] * cap * ret / 100,
        selling: strong.sells.has(p) ? strong.sells.get(p) : null,
      };
    });
    out.next = { sells: [...strong.sells].map(([p, why]) => ({ id: p.st.id, name: p.st.name, why })), buys: strong.buys.map(s => ({ id: s.id, name: s.name })), marketOk: !!mkt[E], ...(strong.skipped ? { skipped: strong.skipped } : {}) };
    const held = new Set(strong.pos.map(p => p.st));
    out.ranking = P.mode === 'revmom'
      ? revRank(M, P, E).slice(0, 15).map(({ st, i, v, r }) => ({ id: st.id, name: st.name, sector: st.sector, ret: v * 100, rev: (r.r3 / r.r12 - 1) * 100, close: r2(st.close[i]), held: held.has(st) }))
      : rankList(M, P, E, new Set(), strong.passes).slice(0, 15).map(({ st, i, v }) => ({
        id: st.id, name: st.name, sector: st.sector, ret: (v - 1) * 100, close: r2(st.close[i]), held: held.has(st),
      }));
  }
  if (etf) out.etf = { mode: P.etfMode, switches: etf.switches, holding: etf.holding, want: etf.want, gateOk: !!gate[E] };
  // 月營收動能：月營收資料的範圍（還在往回補時，之前的月份沒有名單、那部分放現金）與跳過的換股日
  if (strong && P.mode === 'revmom') out.revmom = { first: M.revenue?.first || null, last: M.revenue?.last || null, skipped: strong.skipped.length, nextDay: nextRevDay(cal, E, P.revDay) };
  out.ms = Date.now() - started;
  return out;
}

// 下一個換股日（資料最後一天之後的推算日期，不含假日判斷）
function nextRevDay(cal, E, D) {
  const d = new Date(`${cal[E]}T00:00:00Z`);
  for (let k = 1; k < 62; k++) {
    d.setUTCDate(d.getUTCDate() + 1);
    const s = d.toISOString().slice(0, 10), dow = d.getUTCDay();
    if (dow === 0 || dow === 6 || Number(s.slice(8, 10)) < D) continue;
    if (Number(cal[E].slice(8, 10)) >= D && s.slice(0, 7) === cal[E].slice(0, 7)) continue;
    return s;
  }
  return null;
}

// 模擬下單紀錄（scripts/paper.mjs）用同一套選股、漲跌停與均線判斷
export { aboveMa, canFill, foreignRatio, isRevDay, makePasses, poolAt, rankList, revInfo, revRank, roundTick, sma, ymAdd };
