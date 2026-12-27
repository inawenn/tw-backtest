// 畫面：設定表單、送給背景執行緒回測、畫結果。回測本身在 worker.js（engine.js）裡跑。
import { DEFAULTS, PRESETS, LIMITS, ACCOUNT_KEYS, REASONS, sanitize } from './engine.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/* ---------- 表單定義 ---------- */
const WHEN = [['noon', '隔天中午（開盤與收盤的中間價）'], ['open', '隔天開盤'], ['close', '隔天收盤']];
const strongOn = p => p.weight > 0;
const rotOn = p => p.weight > 0 && p.mode !== 'revmom', revOn = p => p.weight > 0 && p.mode === 'revmom';
const F = (key, label, o = {}) => ({ key, label, ...o });
const GROUPS = [
  { title: '基本設定', fields: [
    F('start', '開始日期', { type: 'date' }),
    F('end', '結束日期', { type: 'date', help: '空白＝到最新資料' }),
    F('capital', '初始資金', { unit: '元', step: 10000 }),
    F('weight', '強勢股占資金', { unit: '%', step: 5, help: '100＝全部買強勢股；其餘資金照下一欄處理' }),
    F('mode', '強勢股策略', { type: 'select', show: strongOn, options: [['rotation', '強勢股輪動（每天補位）'], ['revmom', '月營收動能（每月換股）']] }),
    F('etfMode', '其餘資金', { type: 'select', show: p => p.weight < 100, options: [['hold', '0050 抱住不動'], ['gate', '0050 大盤開關（指數在均線上才持有）'], ['cash', '放現金（不計利息）']] }),
    F('rebalance', '每年最後一個交易日調回原比例', { type: 'check', show: p => p.weight > 0 && p.weight < 100 }),
  ] },
  { title: '大盤開關（0050）', show: p => p.weight < 100 && p.etfMode === 'gate', fields: [
    F('gateMa', '加權指數均線', { unit: '日', help: '收盤在均線之上持有 0050，否則換成現金' }),
    F('gateCheck', '多久檢查一次', { type: 'select', options: [['week', '每週最後一個交易日'], ['day', '每個交易日']] }),
  ] },
  { title: '月營收動能', show: revOn, fields: [
    F('revPool', '成交值前幾名', { unit: '名', help: '依近 20 日成交值排名，股價 10 元以上；最多 250' }),
    F('revDay', '每月幾日以後換股', { unit: '日', help: '月營收在次月 10 日前公告，所以預設 11 日以後的第一個交易日收盤排名' }),
    F('revDays', '漲幅排名天數', { unit: '日', help: '依近 N 日平均漲幅由高到低；另須近 3 月營收高於 12 月平均、站上 20／60／120 日線' }),
    F('pickMax', '最多持有', { unit: '檔', help: '資金平均分給每一檔；停損賣掉的那格等下個月' }),
    F('stopPct', '停損', { unit: '%', help: '收盤跌到買價 −N%，隔一個交易日賣；0＝不設' }),
  ] },
  { title: '強勢股：選股範圍', show: rotOn, fields: [
    F('poolMax', '成交值前幾名', { unit: '名', help: '依近 20 日平均成交值排名，最多 200' }),
    F('moneyMin', '20 日平均成交值', { unit: '億以上', step: 0.1 }),
    F('priceMin', '股價', { unit: '元以上' }),
    F('barsMin', '上市滿', { unit: '交易日', help: '約 250 個交易日＝一年' }),
  ] },
  { title: '強勢股：買進', show: rotOn, fields: [
    F('fastMa', '短均線', { unit: '日', help: '收盤 > 短均線 > 長均線才買；0＝不看' }),
    F('slowMa', '長均線', { unit: '日' }),
    F('rankDays', '漲幅排名天數', { unit: '日', help: '近 N 日漲幅須為正，由高到低買' }),
    F('marketMa', '大盤濾網', { unit: '日線', help: '加權指數在 N 日線之上才買；0＝不看' }),
    F('pickMaxR', '最多持有', { unit: '檔', help: '資金平均分給每一檔', alias: 'pickMax' }),
    F('sectorMax', '同產業最多', { unit: '檔', help: '0＝不限' }),
    F('refill', '賣掉後何時補股票', { type: 'select', options: [['day', '隔一個交易日就補'], ['week', '等到每週最後一個交易日']] }),
  ] },
  { title: '強勢股：賣出（任一條件成立，隔一個交易日賣）', show: rotOn, fields: [
    F('stopPctR', '停損', { unit: '%', help: '收盤跌到買價 −N%；0＝不設', alias: 'stopPct' }),
    F('exitMa', '跌破均線', { unit: '日線', help: '收盤跌破就賣；0＝不看' }),
    F('takeProfitPct', '停利', { unit: '%', step: 5, help: '收盤漲到買價 +N%；0＝不設' }),
    F('trailPct', '高點回落', { unit: '%', help: '從買進後最高收盤回落 N%；0＝不設' }),
    F('maxHoldDays', '最多持有', { unit: '交易日', help: '0＝不限' }),
    F('marketExit', '加權指數跌破「大盤濾網」均線時全部賣出', { type: 'check' }),
  ] },
  { title: '成交與成本', fields: [
    F('when', '強勢股成交時間', { type: 'select', options: WHEN, show: strongOn }),
    F('etfWhen', '0050 成交時間', { type: 'select', options: WHEN, show: p => p.weight < 100 && p.etfMode !== 'cash' }),
    F('feeDiscount', '手續費折數', { step: 0.05, help: '1＝不打折，0.6＝六折；證交稅照收' }),
  ] },
];

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) k === 'class' ? (e.className = v) : e.setAttribute(k, v);
  e.append(...kids);
  return e;
}
function buildForm() {
  // 基本設定一直顯示；其餘收進「進階參數」，手機上預設收起，結果才不會被整張表單擠到很下面
  const form = $('form'), more = el('details', { class: 'more' });
  more.open = window.matchMedia('(min-width: 901px)').matches;
  more.append(el('summary', {}, '進階參數：選股、買賣條件、成交與成本'));
  GROUPS.forEach((g, k) => {
    const set = el('fieldset');
    set._show = g.show;
    set.append(el('legend', {}, g.title));
    for (const f of g.fields) set.append(fieldRow(f));
    (k === 0 ? form : more).append(set);
  });
  // 改了會自動重算；手機上結果在表單下面看不到，所以另外放一個按鈕，算完捲到結果
  form.append(el('div', { class: 'runbar' }, el('button', { type: 'button', id: 'runBtn', class: 'primary' }, '開始回測'), el('span', { id: 'runNote', class: 'run-note', 'aria-live': 'polite' })));
  form.append(more);
}
function fieldRow(f) {
  const id = 'f_' + f.key, row = el('div', { class: `field${f.type === 'check' ? ' check' : ''}${f.type === 'select' ? ' wide' : ''}` });
  row._show = f.show;
  if (f.type === 'check') {
    const lab = el('label', { for: id });
    lab.append(el('input', { type: 'checkbox', id, name: f.key }), f.label);
    row.append(lab);
  } else if (f.type === 'select') {
    const sel = el('select', { id, name: f.key });
    for (const [v, t] of f.options) sel.append(el('option', { value: v }, t));
    row.append(el('label', { for: id }, f.label), sel);
  } else {
    const inp = el('input', { type: f.type || 'number', id, name: f.key, step: f.step ?? 1 });
    const lim = LIMITS[f.alias || f.key];
    if (lim) { inp.min = lim[0]; inp.max = lim[1]; inp.inputMode = 'decimal'; }
    const ctl = el('div', { class: 'ctl' }, inp);
    if (f.unit) ctl.append(el('span', { class: 'unit' }, f.unit));
    row.append(el('label', { for: id }, f.label), ctl);
  }
  if (f.help) row.append(el('div', { class: 'help' }, f.help));
  if (f.type === 'date') row.append(el('div', { class: 'field-error', id: 'err_' + f.key, hidden: '' }));
  return row;
}
// 「最多持有」「停損」在兩種強勢股策略各有一格（pickMaxR／stopPctR 是輪動那格），對應同一個參數
const ALIAS = { pickMaxR: 'pickMax', stopPctR: 'stopPct' };
function fillForm() {
  for (const k of [...Object.keys(DEFAULTS), ...Object.keys(ALIAS)]) {
    const inp = $('f_' + k), v = P[ALIAS[k] || k];
    if (!inp) continue;
    if (inp.type === 'checkbox') inp.checked = !!v;
    else inp.value = v ?? '';
  }
  updateVisibility();
}
function readForm() {
  const raw = {};
  for (const k of Object.keys(DEFAULTS)) {
    const inp = $('f_' + k);
    if (!inp) continue;
    raw[k] = inp.type === 'checkbox' ? inp.checked : inp.value;
  }
  // 只採用目前看得到的那一格
  if (raw.mode !== 'revmom') for (const [a, k] of Object.entries(ALIAS)) { const inp = $('f_' + a); if (inp) raw[k] = inp.value; }
  const next = sanitize(raw);
  if (!$('f_end').value) next.end = '';
  return next;
}
function updateVisibility() {
  for (const node of $('form').querySelectorAll('fieldset, .field')) if (node._show) node.hidden = !node._show(P);
}

/* ---------- 方案與網址 ---------- */
let P = { ...DEFAULTS }, presetId = 'v31';
const presetParams = id => sanitize({ ...(PRESETS.find(p => p.id === id)?.params || {}) });
function matchPreset(p) {
  for (const pre of PRESETS) {
    const target = presetParams(pre.id);
    if (Object.keys(DEFAULTS).every(k => ACCOUNT_KEYS.includes(k) || target[k] === p[k])) return pre.id;
  }
  return 'custom';
}
function applyPreset(id) {
  const keep = Object.fromEntries(ACCOUNT_KEYS.map(k => [k, P[k]]));
  P = { ...presetParams(id), ...keep };
  presetId = id;
}
function fillPresetSelect() {
  const sel = $('preset');
  for (const p of PRESETS) sel.append(el('option', { value: p.id }, p.name));
  sel.append(el('option', { value: 'custom' }, '自訂'));
}
function writeHash() {
  const base = presetId === 'custom' ? sanitize({}) : presetParams(presetId), q = new URLSearchParams({ p: presetId });
  for (const [k, v] of Object.entries(P)) if (v !== base[k] && !(k === 'end' && !v)) q.set(k, typeof v === 'boolean' ? (v ? '1' : '0') : v);
  history.replaceState(null, '', '#' + q.toString());
}
function readHash() {
  const q = new URLSearchParams(location.hash.slice(1)), id = q.get('p');
  const base = id && id !== 'custom' && PRESETS.some(p => p.id === id) ? presetParams(id) : sanitize({});
  const over = Object.fromEntries([...q].filter(([k]) => k !== 'p'));
  P = sanitize({ ...base, ...over });
  if (!over.end) P.end = '';
  presetId = matchPreset(P);
}

/* ---------- 背景執行緒 ---------- */
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
let runId = 0, runTimer = null, info = null, last = null;
function setStatus(text, kind = '') {
  const s = $('status');
  s.hidden = !text; s.className = `status ${kind}`; s.textContent = text || '';
}
worker.onmessage = ({ data }) => {
  if (data.type === 'progress') {
    const mb = v => (v / 1e6).toFixed(1);
    setStatus(data.phase === 'parse' ? '整理資料中…' : `下載歷史資料 ${mb(data.got)}${data.total ? ` / ${mb(data.total)}` : ''} MB（第一次比較久，之後會快取）`, 'busy');
  } else if (data.type === 'ready') {
    info = data.info;
    for (const k of ['start', 'end']) { $('f_' + k).min = info.minStart; $('f_' + k).max = info.lastDate; }
    $('dataInfo').textContent = `資料到 ${fmtDate(info.lastDate)}・${info.stocks} 檔股票・更新於 ${new Date(info.updated).toLocaleString('zh-TW', { hour12: false })}・最早可從 ${fmtDate(info.minStart)} 開始${info.revenue ? `・月營收 ${info.revenue.first.replace('-', '/')} → ${info.revenue.last.replace('-', '/')}` : ''}`;
    requestRun(0);
  } else if (data.type === 'result') {
    if (data.id !== runId) return;
    setStatus('');
    last = data.result;
    render(last);
    const narrow = window.matchMedia('(max-width: 900px)').matches;
    setRunNote(`已算好：${fmtDate(last.dates[0])} → ${fmtDate(last.dates.at(-1))}${narrow ? '　<button type="button" class="link" data-go="results">看結果 ↓</button>' : ''}`);
    if (scrollOnResult) { scrollOnResult = false; if (narrow) $('results').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  } else if (data.type === 'error') {
    setStatus(`出了點問題：${data.message}`, 'error');
    setRunNote('出了點問題，看下面的訊息');
  }
};
let scrollOnResult = false;
function setRunNote(html) { const n = $('runNote'); if (n) n.innerHTML = html; }

// 日期檢查：超出資料範圍（例如年份打成 2066）或還沒填完整時不重算，在欄位下面說明，不要默默算出一天的結果
function dateErrors() {
  const errs = {};
  for (const k of ['start', 'end']) if ($('f_' + k)?.validity.badInput) errs[k] = '還沒填完整';
  if (info) {
    const lo = info.minStart, hi = info.lastDate, range = v => `要在 ${fmtDate(lo)} 到 ${fmtDate(hi)} 之間，現在是 ${fmtDate(v)}`;
    if (!errs.start && P.start && (P.start < lo || P.start > hi)) errs.start = range(P.start);
    if (!errs.end && P.end && (P.end < lo || P.end > hi)) errs.end = range(P.end);
    if (!errs.start && !errs.end && P.end && P.end <= P.start) errs.end = '要比開始日期晚';
  }
  for (const k of ['start', 'end']) {
    const box = $('err_' + k), inp = $('f_' + k), msg = errs[k] ? `${k === 'start' ? '開始' : '結束'}日期${errs[k]}` : '';
    if (box) { box.textContent = msg; box.hidden = !msg; }
    if (inp) inp.toggleAttribute('aria-invalid', !!msg);
  }
  return Object.keys(errs).map(k => `${k === 'start' ? '開始' : '結束'}日期${errs[k]}`);
}
function requestRun(delay = 250, saveHash = false) {
  clearTimeout(runTimer);
  runTimer = setTimeout(() => {
    if (!info) return;
    const errs = dateErrors();
    if (errs.length) {
      setStatus(`${errs.join('；')}。改好就會重算${last ? '（下面還是上一次的結果）' : ''}。`, 'error');
      setRunNote('日期有誤，還沒重算');
      if (scrollOnResult) { const k = ['start', 'end'].find(x => $('f_' + x)?.hasAttribute('aria-invalid')); if (k) $('f_' + k).focus(); }
      scrollOnResult = false;
      return;
    }
    if (saveHash) writeHash();
    runId++;
    setStatus('計算中…', 'busy');
    setRunNote('計算中…');
    worker.postMessage({ type: 'run', id: runId, params: P });
  }, delay);
}
async function startLoad() {
  let url = 'data/market.json.gz';
  try {
    const meta = await (await fetch('data/meta.json', { cache: 'no-store' })).json();
    url += `?v=${encodeURIComponent(meta.version)}`;
  } catch { url += `?t=${Date.now()}`; }
  const revUrl = new URL(`data/revenue.json.gz${url.slice(url.indexOf('?'))}`, location.href).href;
  worker.postMessage({ type: 'load', url: new URL(url, location.href).href, revUrl });
}

/* ---------- 格式 ---------- */
const fmtDate = s => (s ? s.replaceAll('-', '/') : '');
const md = s => (s ? `${Number(s.slice(5, 7))}/${Number(s.slice(8, 10))}` : '');
const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(d)}%`);
const spct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(d)}%`);
const sp = (v, d = 1) => spct(v / 100, d); // 傳入的是百分比數字
const cls = v => (v > 0 ? 'up' : v < 0 ? 'down' : '');
function wan(v) {
  const a = Math.abs(v), s = v < 0 ? '−' : '';
  if (a >= 1e8) return `${s}${(a / 1e8).toFixed(2)} 億`;
  if (a >= 1e4) return `${s}${(a / 1e4).toFixed(a >= 1e6 ? 0 : 1)} 萬`;
  return `${s}${Math.round(a).toLocaleString('zh-TW')} 元`;
}
const swan = v => (v > 0 ? '+' : '') + wan(v);
const int = v => Math.round(v).toLocaleString('zh-TW');
const sint = v => (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(Math.round(v)).toLocaleString('zh-TW');
const price = v => (v == null ? '—' : v >= 100 ? v.toFixed(1) : v.toFixed(2));
function axisMoney(v) {
  if (v >= 1e8) return `${+(v / 1e8).toFixed(2)}億`;
  if (v >= 1e4) { const w = v / 1e4; return `${w >= 100 ? Math.round(w) : +w.toFixed(1)}萬`; }
  return int(v);
}

/* ---------- 畫結果 ---------- */
const COLORS = { mine: 'var(--series-1)', bench: 'var(--series-2)' };
function render(r) {
  $('out').hidden = false;
  const p = r.params, cap = p.capital, s = r.stats, b = r.benchStats, end = r.dates.at(-1), diff = cap * (s.mult - b.mult);
  const dd = s.ddTo ? `最大回撤 ${pct(s.mdd, 0)}（${fmtDate(s.ddFrom)} 高點到 ${fmtDate(s.ddTo)} 低點，${s.ddBack ? `${fmtDate(s.ddBack)} 回到高點` : '到現在還沒回到高點'}）。` : '期間沒有回撤。';
  $('summary').innerHTML = `${fmtDate(r.dates[0])} 投入 ${wan(cap)}，到 ${fmtDate(end)} 變成 <b>${wan(cap * s.mult)}</b>（<span class="${cls(s.mult - 1)}">${spct(s.mult - 1)}</span>，年化 ${pct(s.cagr)}）。`
    + `同期 0050 抱住變成 ${wan(cap * b.mult)}（年化 ${pct(b.cagr)}），${Math.abs(diff) < 1 ? '兩者一樣' : `你的設定${diff > 0 ? '多' : '少'} ${wan(Math.abs(diff))}`}。${dd}`
    + revNote(r);

  const ts = r.tradeStats, kpi = (k, v, sub, c = '') => `<div class="kpi"><div class="k">${k}</div><div class="v ${c}">${v}</div><div class="s">${sub}</div></div>`;
  $('kpis').innerHTML = [
    kpi('期末資產', wan(cap * s.mult), `1 元變 ${s.mult.toFixed(2)} 元`),
    kpi('總損益', swan(cap * (s.mult - 1)), spct(s.mult - 1), cls(s.mult - 1)),
    kpi('年化報酬', pct(s.cagr), `共 ${s.years.toFixed(1)} 年`),
    kpi('最大回撤', pct(s.mdd, 0), s.ddTo ? `${fmtDate(s.ddFrom)} → ${fmtDate(s.ddTo)}` : '—'),
    kpi('同期 0050 抱住', wan(cap * b.mult), `年化 ${pct(b.cagr)}，最大回撤 ${pct(b.mdd, 0)}`),
    ts ? kpi('強勢股交易', `${ts.count} 筆`, `賺錢 ${pct(ts.winRate, 0)}，每年動手約 ${Math.round(r.actPerYear)} 天`) : kpi('每年動手', `${Math.round(r.actPerYear ?? 0)} 天`, '0050 換手次數'),
  ].join('');

  drawCharts();
  renderYearly(r);
  renderNow(r);
  renderTrades(r);
  renderEtf(r);
}

// 月營收動能要有換股日前 12 個月的營收；網站的月營收還在往回補時，之前的月份沒有名單、那部分放現金
function revNote(r) {
  const v = r.revmom;
  if (!v) return '';
  if (!v.first) return '<br><b>月營收資料沒有載入，月營收動能部分全程放現金，請重新整理。</b>';
  const ready = ym => { let [y, m] = ym.split('-').map(Number); m += 12; if (m > 12) { m -= 12; y++; } return `${y}-${String(m).padStart(2, '0')}`; };
  const from = ready(v.first);
  return r.dates[0].slice(0, 7) < from ? `<br><b>月營收資料目前從 ${v.first.replace('-', '/')} 起（每天自動往回補到 2017 年），${from.replace('-', '/')} 以前月營收動能部分放現金，這段結果偏低。</b>` : '';
}

function drawCharts() {
  if (!last) return;
  const r = last, cap = r.params.capital, mine = Array.from(r.nav, v => v * cap), bench = Array.from(r.bench, v => v * cap);
  const series = [{ name: '你的設定', values: mine, color: COLORS.mine }, { name: '0050 抱住', values: bench, color: COLORS.bench }];
  const legend = series.map(s => `<span><i style="background:${s.color}"></i>${s.name}</span>`).join('');
  $('legend').innerHTML = legend;
  lineChart($('chartEquity'), { dates: r.dates, series, log: $('logScale').checked, fmtY: axisMoney, fmtTip: v => `${int(v)} 元` });
  const draw = nav => { let peak = 1; return Array.from(nav, v => { peak = Math.max(peak, v); return v / peak - 1; }); };
  lineChart($('chartDD'), {
    dates: r.dates, zeroTop: true, fmtY: v => pct(v, 0), fmtTip: v => pct(v, 1), height: 200,
    series: [{ name: '你的設定', values: draw(r.nav), color: COLORS.mine, area: true }, { name: '0050 抱住', values: draw(r.bench), color: COLORS.bench, width: 1.5 }],
  });
}

function niceTicks(lo, hi, count) {
  const span = hi - lo || Math.abs(hi) || 1, raw = span / count, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map(x => x * mag).find(x => x >= raw), out = [];
  for (let v = Math.floor(lo / step) * step; v <= hi + step * 0.5; v += step) out.push(Math.round(v / step) * step);
  return out;
}
function logTicks(lo, hi) {
  for (const mults of [[1, 2, 5], [1, 3], [1]]) {
    const out = [];
    for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) for (const m of mults) { const v = m * 10 ** e; if (v >= lo * 0.999 && v <= hi * 1.001) out.push(v); }
    if (out.length <= 7) return out.length >= 2 ? out : niceTicks(lo, hi, 4).filter(v => v > 0);
  }
  return [lo, hi];
}

// 折線圖（SVG）：年份刻度、線尾標示名稱與數值、滑鼠或手指移動時顯示十字線與數值
function lineChart(host, { dates, series, log = false, fmtY, fmtTip, zeroTop = false, height }) {
  const W = Math.max(300, Math.round(host.clientWidth || 600)), narrow = W < 560, H = height ? (narrow ? Math.round(height * 0.85) : height) : (narrow ? 240 : 300);
  const m = { l: 52, r: narrow ? 70 : 96, t: 10, b: 24 }, iw = W - m.l - m.r, ih = H - m.t - m.b, n = dates.length;
  let lo = Infinity, hi = -Infinity;
  for (const s of series) for (const v of s.values) if (Number.isFinite(v) && (!log || v > 0)) { if (v < lo) lo = v; if (v > hi) hi = v; }
  if (zeroTop) hi = 0;
  if (!(hi > lo)) { lo = log ? lo / 1.1 : lo - 1; hi = log ? hi * 1.1 : hi + 1; }
  let ticks, f, d0, d1;
  if (log) { f = Math.log10; ticks = logTicks(lo, hi); d0 = Math.log10(lo); d1 = Math.log10(hi); const pad = (d1 - d0) * 0.04; d0 -= pad; d1 += pad; }
  else { f = v => v; ticks = niceTicks(lo, hi, narrow ? 4 : 5); d0 = Math.min(lo, ticks[0]); d1 = Math.max(hi, ticks.at(-1)); }
  const X = k => m.l + (n > 1 ? (k / (n - 1)) * iw : iw / 2), Y = v => m.t + ih - ((f(v) - d0) / (d1 - d0)) * ih;
  let svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(series.map(s => s.name).join('、'))}的走勢圖，數字見下方表格與 CSV">`;
  for (const t of ticks) {
    const y = Y(t);
    if (y < m.t - 1 || y > m.t + ih + 1) continue;
    svg += `<line class="grid" x1="${m.l}" x2="${m.l + iw}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}"/><text x="${m.l - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end">${fmtY(t)}</text>`;
  }
  const years = [];
  for (let k = 1; k < n; k++) if (dates[k].slice(0, 4) !== dates[k - 1].slice(0, 4)) years.push(k);
  const every = Math.max(1, Math.ceil(years.length / Math.max(2, Math.floor(iw / 48))));
  years.forEach((k, j) => {
    if (j % every) return;
    const x = X(k).toFixed(1);
    svg += `<line class="grid" x1="${x}" x2="${x}" y1="${m.t}" y2="${m.t + ih}"/><text x="${x}" y="${H - 6}" text-anchor="middle">${dates[k].slice(0, 4)}</text>`;
  });
  svg += `<line class="base" x1="${m.l}" x2="${m.l + iw}" y1="${m.t + ih}" y2="${m.t + ih}"/>`;
  const ends = [];
  for (const s of series) {
    let d = '', lastK = -1;
    for (let k = 0; k < n; k++) { const v = s.values[k]; if (!Number.isFinite(v) || (log && v <= 0)) continue; d += `${d ? 'L' : 'M'}${X(k).toFixed(1)},${Y(v).toFixed(1)}`; lastK = k; }
    if (!d) continue;
    if (s.area) svg += `<path d="${d}L${X(lastK).toFixed(1)},${Y(0).toFixed(1)}L${X(0).toFixed(1)},${Y(0).toFixed(1)}Z" style="fill:${s.color};opacity:.16"/>`;
    svg += `<path d="${d}" fill="none" style="stroke:${s.color}" stroke-width="${s.width || 2}" stroke-linejoin="round" stroke-linecap="round"/>`;
    ends.push({ s, y: Y(s.values[lastK]), v: s.values[lastK] });
  }
  // 線尾標示：名稱＋數值，太近就上下錯開
  ends.sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 28) ends[i].y = ends[i - 1].y + 28;
  for (const e of ends) svg += `<text class="end-label" x="${m.l + iw + 6}" y="${(e.y - 2).toFixed(1)}">${esc(e.s.name)}</text><text x="${m.l + iw + 6}" y="${(e.y + 12).toFixed(1)}">${fmtY(e.v)}</text>`;
  svg += `<line class="cross" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/>`;
  series.forEach((s, j) => { svg += `<circle data-j="${j}" r="4" style="fill:${s.color};stroke:var(--surface);stroke-width:2" visibility="hidden"/>`; });
  svg += `<rect x="${m.l}" y="${m.t}" width="${iw}" height="${ih}" fill="transparent" style="touch-action:pan-y"/></svg>`;
  host.innerHTML = svg + '<div class="tip" hidden></div>';
  const root = host.querySelector('svg'), tip = host.querySelector('.tip'), cross = root.querySelector(".cross"), dots = root.querySelectorAll('circle');
  const move = ev => {
    const box = root.getBoundingClientRect(), scale = W / box.width, x = (ev.clientX - box.left) * scale;
    const k = Math.max(0, Math.min(n - 1, Math.round(((x - m.l) / iw) * (n - 1)))), cx = X(k);
    cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
    let rows = '';
    series.forEach((s, j) => {
      const v = s.values[k], ok = Number.isFinite(v) && (!log || v > 0);
      dots[j].setAttribute('visibility', ok ? 'visible' : 'hidden');
      if (ok) { dots[j].setAttribute('cx', cx); dots[j].setAttribute('cy', Y(v)); }
      rows += `<div><i style="background:${s.color}"></i>${esc(s.name)}　<b>${ok ? fmtTip(v) : '—'}</b></div>`;
    });
    tip.innerHTML = `<div>${fmtDate(dates[k])}</div>${rows}`;
    tip.hidden = false;
    const px = cx / scale, tw = tip.offsetWidth;
    tip.style.left = `${px + 12 + tw > box.width ? Math.max(0, px - tw - 12) : px + 12}px`;
    tip.style.top = '8px';
  };
  const leave = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); dots.forEach(d => d.setAttribute('visibility', 'hidden')); };
  root.addEventListener('pointermove', move);
  root.addEventListener('pointerdown', move);
  root.addEventListener('pointerleave', leave);
}

function renderYearly(r) {
  const blend = !!r.strongNav, rows = r.yearly, cell = v => `<td class="${cls(v)}">${spct(v)}</td>`;
  let h = `<thead><tr><th class="l">年度</th><th>你的設定</th>${blend ? '<th>強勢股部分</th><th>0050 部分</th>' : ''}<th>0050 抱住</th><th>差距</th></tr></thead><tbody>`;
  rows.forEach((y, i) => {
    let label = y.year;
    if (i === 0 && y.from > `${y.year}-01-08`) label += `（${md(y.from)} 起）`;
    if (i === rows.length - 1 && y.to < `${y.year}-12-28`) label += `（到 ${md(y.to)}）`;
    h += `<tr><td class="l">${label}</td>${cell(y.total)}${blend ? cell(y.strong) + cell(y.etf) : ''}${cell(y.bench)}${cell(y.total - y.bench)}</tr>`;
  });
  $('yearly').innerHTML = h + '</tbody>';
}

function renderNow(r) {
  const p = r.params, boxes = [];
  $('nowTitle').textContent = r.latest ? `${fmtDate(r.lastDate)} 收盤後的狀態` : `回測最後一天（${fmtDate(r.dates.at(-1))}）的狀態`;
  if (r.latest) {
    const acts = [];
    if (r.next) {
      for (const s of r.next.sells) acts.push(`賣出 ${esc(s.id)} ${esc(s.name)}（${REASONS[s.why]}）`);
      for (const b of r.next.buys) acts.push(`買進 ${esc(b.id)} ${esc(b.name)}`);
      if (!acts.length) acts.push(p.mode === 'revmom' ? `月營收動能：不用動作${r.revmom?.nextDay ? `（下次換股約 ${fmtDate(r.revmom.nextDay)} 收盤排名）` : ''}` : r.next.marketOk ? '強勢股：不用動作' : '強勢股：不用動作（加權指數在大盤濾網均線下，只賣不買）');
    }
    if (r.etf && r.etf.mode !== 'cash') acts.push(r.etf.want && !r.etf.holding ? '0050：買進' : !r.etf.want && r.etf.holding ? '0050：賣出，換成現金' : r.etf.holding ? '0050：續抱' : '0050：保留現金');
    const whenText = { noon: '中午', open: '開盤', close: '收盤' };
    boxes.push(`<div class="now-box"><h3>下一個交易日${r.next ? whenText[p.when] : whenText[p.etfWhen]}要做的事</h3><ul>${acts.map(a => `<li class="action">${a}</li>`).join('')}</ul><p class="muted" style="margin:6px 0 0;font-size:12.5px">依這組設定的規則推算，假設之前每次都照做。</p></div>`);
  }
  if (r.next) {
    const hold = r.holdings;
    boxes.push(`<div class="now-box"><h3>強勢股持股（${hold.length}／${p.pickMax} 檔）</h3>${hold.length ? `<div class="table-wrap"><table class="tbl"><thead><tr><th class="l">股票</th><th>買進日</th><th>買價</th><th>收盤</th><th>報酬</th><th>停損價</th></tr></thead><tbody>${hold.map(h => `<tr><td class="l">${esc(h.id)} ${esc(h.name)}${h.selling ? ` <span class="tag">${REASONS[h.selling]}</span>` : ''}</td><td>${md(h.buyDate)}</td><td>${price(h.buyPx)}</td><td>${price(h.lastPx)}</td><td class="${cls(h.ret)}">${sp(h.ret)}</td><td>${price(h.stopPx)}</td></tr>`).join('')}</tbody></table></div><p class="muted" style="margin:6px 0 0;font-size:12.5px">停損價：收盤跌破就賣${p.mode === 'revmom' ? `（買價 −${p.stopPct}%）` : '（買價停損與均線取高者）'}。</p>` : '<p class="muted">目前沒有持股。</p>'}</div>`);
    const rv = p.mode === 'revmom';
    boxes.push(`<div class="now-box"><h3>${rv ? `今天收盤的月營收動能排名（換股日才照這份買賣）` : `符合買進條件的股票（依近 ${p.rankDays} 日漲幅）`}</h3>${r.ranking.length ? `<div class="table-wrap"><table class="tbl"><thead><tr><th class="l">#</th><th class="l">股票</th><th class="l">產業</th><th>收盤</th>${rv ? `<th>近 3 月營收比 12 月平均</th><th>近 ${p.revDays} 日平均每天</th>` : `<th>${p.rankDays} 日漲幅</th>`}</tr></thead><tbody>${r.ranking.slice(0, 10).map((x, i) => `<tr><td class="l">${i + 1}</td><td class="l">${esc(x.id)} ${esc(x.name)}${x.held ? ' <span class="tag">持有中</span>' : ''}</td><td class="l">${esc(x.sector || '—')}</td><td>${price(x.close)}</td>${rv ? `<td class="${cls(x.rev)}">${sp(x.rev)}</td>` : ''}<td class="${cls(x.ret)}">${sp(x.ret, rv ? 2 : 1)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">今天沒有股票符合條件。</p>'}</div>`);
  }
  if (r.etf && !r.latest) boxes.push(`<div class="now-box"><h3>0050 部分</h3><p>${r.etf.holding ? '持有 0050' : '現金'}</p></div>`);
  $('nowCard').hidden = !boxes.length;
  $('now').innerHTML = `<div class="now-grid">${boxes.join('')}</div>`;
}

const TRADE_COLS = [
  { key: 'id', label: '股票', l: true, fmt: t => `${esc(t.id)} ${esc(t.name)}` },
  { key: 'buyDate', label: '買進日', fmt: t => fmtDate(t.buyDate) },
  { key: 'buyPx', label: '買價', fmt: t => price(t.buyPx) },
  { key: 'sellDate', label: '賣出日', fmt: t => fmtDate(t.sellDate) },
  { key: 'sellPx', label: '賣價', fmt: t => price(t.sellPx) },
  { key: 'days', label: '持有天數', fmt: t => t.days },
  { key: 'ret', label: '報酬', fmt: t => sp(t.ret), c: t => cls(t.ret) },
  { key: 'pnl', label: '損益（元）', fmt: t => sint(t.pnl), c: t => cls(t.pnl) },
  { key: 'why', label: '賣出原因', l: true, fmt: t => REASONS[t.why] || t.why },
];
let sortKey = 'sellDate', sortAsc = false, showAll = false;
function renderTrades(r) {
  const card = $('tradeCard');
  card.hidden = !r.tradeStats;
  if (!r.tradeStats) return;
  const s = r.tradeStats;
  $('tradeStats').textContent = s.count
    ? `共 ${s.count} 筆，${pct(s.winRate, 0)} 賺錢。賺錢的平均 ${sp(s.avgWin)}（中位數抱 ${s.medWinDays ?? '—'} 天），賠錢的平均 ${sp(s.avgLoss)}（${s.medLossDays ?? '—'} 天）。最好一筆 ${sp(s.best)}，最差 ${sp(s.worst)}。報酬已扣手續費與證交稅，含除權息。`
    : '期間沒有完成的交易。';
  const list = [...r.trades].sort((a, b) => { const x = a[sortKey], y = b[sortKey], v = typeof x === 'string' ? x.localeCompare(y) : x - y; return sortAsc ? v : -v; });
  const shown = showAll ? list : list.slice(0, 100);
  $('trades').innerHTML = `<thead><tr>${TRADE_COLS.map(c => `<th class="sortable${c.l ? ' l' : ''}${c.key === sortKey ? ` sorted${sortAsc ? ' asc' : ''}` : ''}" data-key="${c.key}">${c.label}</th>`).join('')}</tr></thead><tbody>${shown.map(t => `<tr>${TRADE_COLS.map(c => `<td class="${c.l ? 'l ' : ''}${c.c ? c.c(t) : ''}">${c.fmt(t)}</td>`).join('')}</tr>`).join('')}</tbody>`;
  const more = $('moreTrades');
  more.hidden = list.length <= 100;
  more.textContent = showAll ? '只顯示前 100 筆' : `顯示全部 ${list.length} 筆`;
}

function renderEtf(r) {
  const card = $('etfCard'), e = r.etf;
  card.hidden = !e || e.mode === 'cash';
  if (card.hidden) return;
  const sw = e.switches;
  $('etfLog').innerHTML = (e.mode === 'hold'
    ? `<p>${sw.length ? `${fmtDate(sw[0].date)} 買進後一直持有。` : '期間沒有買進。'}</p>`
    : `<p class="muted">共 ${sw.length} 次買賣（每年約 ${(sw.length / Math.max(0.1, r.stats.years)).toFixed(1)} 次）。</p><div class="table-wrap"><table class="tbl"><thead><tr><th class="l">日期</th><th class="l">動作</th><th>成交價</th></tr></thead><tbody>${[...sw].reverse().map(x => `<tr><td class="l">${fmtDate(x.date)}</td><td class="l">${x.action === 'buy' ? '買進 0050' : '賣出 0050，換成現金'}</td><td>${price(x.px)}</td></tr>`).join('')}</tbody></table></div>`)
    + '<p class="muted" style="font-size:12.5px;margin:6px 0 0">價格是 Yahoo Finance 依股票分割調整後的價格，和當時的報價可能不同。</p>';
}

function downloadCsv(name, rows) {
  const csv = '\ufeff' + rows.map(r => r.map(v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(',')).join('\n');
  const a = el('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/* ---------- 事件 ---------- */
function onFormChange() {
  P = readForm();
  presetId = matchPreset(P);
  $('preset').value = presetId;
  updateVisibility();
  requestRun(400, true); // 日期正確才寫進網址並重算；打字中途的日期先不檢查
}
function init() {
  fillPresetSelect();
  buildForm();
  readHash();
  $('preset').value = presetId;
  fillForm();
  $('form').addEventListener('change', onFormChange);
  $('form').addEventListener('submit', e => e.preventDefault());
  $('runBtn').addEventListener('click', () => {
    P = readForm(); presetId = matchPreset(P); $('preset').value = presetId; updateVisibility();
    scrollOnResult = true;
    requestRun(0, true);
  });
  $('runNote').addEventListener('click', e => { if (e.target.closest('[data-go=results]')) $('results').scrollIntoView({ behavior: 'smooth', block: 'start' }); });
  $('preset').addEventListener('change', e => {
    if (e.target.value === 'custom') return;
    applyPreset(e.target.value);
    fillForm(); writeHash(); requestRun(0);
  });
  $('resetBtn').addEventListener('click', () => {
    applyPreset(presetId === 'custom' ? 'v31' : presetId);
    $('preset').value = presetId;
    fillForm(); writeHash(); requestRun(0);
  });
  $('shareBtn').addEventListener('click', async e => {
    writeHash();
    try { await navigator.clipboard.writeText(location.href); e.target.textContent = '已複製連結'; }
    catch { e.target.textContent = '請直接複製網址列'; }
    setTimeout(() => { e.target.textContent = '複製這組設定的連結'; }, 2000);
  });
  $('logScale').addEventListener('change', drawCharts);
  $('trades').addEventListener('click', e => {
    const k = e.target.closest('th')?.dataset.key;
    if (!k || !last) return;
    if (k === sortKey) sortAsc = !sortAsc; else { sortKey = k; sortAsc = k === 'id' || k === 'why'; }
    renderTrades(last);
  });
  $('moreTrades').addEventListener('click', () => { showAll = !showAll; renderTrades(last); });
  $('csvTrades').addEventListener('click', () => {
    if (!last) return;
    downloadCsv('強勢股交易紀錄.csv', [['代號', '名稱', '產業', '買進日', '買價', '賣出日', '賣價', '持有天數', '報酬%', '投入金額', '損益', '賣出原因'],
      ...last.trades.map(t => [t.id, t.name, t.sector, t.buyDate, t.buyPx, t.sellDate, t.sellPx, t.days, t.ret.toFixed(2), Math.round(t.money), Math.round(t.pnl), REASONS[t.why] || t.why])]);
  });
  $('csvNav').addEventListener('click', () => {
    if (!last) return;
    const cap = last.params.capital;
    downloadCsv('每日資產.csv', [['日期', '你的設定', '0050 抱住'], ...last.dates.map((d, k) => [d, Math.round(last.nav[k] * cap), Math.round(last.bench[k] * cap)])]);
  });
  let resizeTimer = null, lastWidth = window.innerWidth;
  window.addEventListener('resize', () => {
    if (window.innerWidth === lastWidth) return;
    lastWidth = window.innerWidth;
    clearTimeout(resizeTimer); resizeTimer = setTimeout(drawCharts, 150);
  });
  window.addEventListener('hashchange', () => { readHash(); $('preset').value = presetId; fillForm(); requestRun(0); });
  startLoad();
}
init();
