// 模擬下單每日自檢：每個帳戶（含個股籃的成員）有沒有記到最新的交易日、最近一次執行有沒有失敗、排程有沒有被停掉。
// 有問題就讓這次執行失敗，GitHub 會寄信通知；沒問題只在執行摘要留一張表。不改任何紀錄。
// 測試用：PAPER_CHECK_NOW='2026-12-31 22:47'（台北時間）、PAPER_CHECK_ROOT（放紀錄資料夾的地方）、PAPER_CHECK_OFFLINE=1（不連網）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.env.PAPER_CHECK_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [OWNER, NAME] = (process.env.GITHUB_REPOSITORY || 'inawenn/tw-backtest').split('/');
const SITE = `https://${OWNER}.github.io/${NAME}/`;
const OFFLINE = process.env.PAPER_CHECK_OFFLINE === '1';
const EVENT = process.env.GITHUB_EVENT_NAME || 'local';
// 傍晚資料更新（台北 16:30）後約 17:45 記完；這個時間以後才要求記到當天
const CUTOFF = '19:00';
const ACCTS = [
  ['paper', '80/20 強勢股 v3.1'], ['paper-mix82', '80/20 月營收'], ['paper-mix73', '70/30 月營收'], ['paper-basket55', '50/50 個股籃'], ['paper-lev30', '30/70 正2＋個股籃'],
  ['paper-foreign', '外資排名'], ['paper-revmom', '月營收'], ['paper-basket', '個股籃'],
];

const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const weekday = d => new Date(d + 'T00:00:00Z').getUTCDay();
const taipei = iso => (iso ? new Date(Date.parse(iso) + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ') : '—');
const md = d => (d ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : '—');

function nowTaipei() {
  const s = process.env.PAPER_CHECK_NOW || new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
  return { date: s.slice(0, 10), hm: s.slice(11, 16) };
}

// 休市日：各帳戶（含個股籃的成員）的 holidays.json 合起來。paper.mjs 每次執行會向證交所更新，
// 颱風等臨時休市也會在當天傍晚查證交所每日市場成交資訊後記進去，這裡就不會以為紀錄落後
const closed = new Set();
for (const [dir] of ACCTS) {
  const base = path.join(ROOT, dir), subs = fs.existsSync(base) ? fs.readdirSync(base).map(s => path.join(dir, s)) : [];
  for (const d of [dir, ...subs]) for (const x of readJson(path.join(ROOT, d, 'holidays.json'))?.closed || []) closed.add(x);
}
const isTradingDay = d => weekday(d) >= 1 && weekday(d) <= 5 && !closed.has(d);

const now = nowTaipei(), NOW_MS = Date.parse(`${now.date}T${now.hm}:00+08:00`);
let expect = isTradingDay(now.date) && now.hm >= CUTOFF ? now.date : null;
for (let d = addDays(now.date, -1); !expect; d = addDays(d, -1)) if (isTradingDay(d)) expect = d;

async function getJson(url, headers = {}) {
  if (OFFLINE) return null;
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'tw-backtest-paper-check', Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(20000) });
    return r.ok ? r.json() : null;
  } catch { return null; }
}

// 參考：資料來源各自到哪一天（判斷是「資料來源晚了」還是「模擬下單沒跑」）
async function sources() {
  const meta = await getJson(`${SITE}data/meta.json?t=${Date.now()}`);
  const y = await getJson('https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?range=10d&interval=1d');
  const res = y?.chart?.result?.[0], ts = res?.timestamp || [], cl = res?.indicators?.quote?.[0]?.close || [];
  let yahoo = null;
  for (let k = 0; k < ts.length; k++) if (cl[k] != null) yahoo = new Date((ts[k] + 8 * 3600) * 1000).toISOString().slice(0, 10);
  return { site: meta?.lastDate || null, yahoo };
}

// 排程有沒有被停掉（GitHub 會停用太久沒動靜的排程；也可能被手動停用）
async function workflows() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) return [];
  const j = await getJson(`https://api.github.com/repos/${OWNER}/${NAME}/actions/workflows`, { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' });
  return (j?.workflows || []).filter(w => /paper\.yml|deploy\.yml/.test(w.path) && w.state !== 'active').map(w => `GitHub 排程「${w.name}」被停用了（${w.state}），到 GitHub 的 Actions 頁面按 Enable workflow 才會恢復`);
}

const problems = [], behind = [], rows = [];
function check(dir, name) {
  const S = readJson(path.join(ROOT, dir, 'state.json')), run = readJson(path.join(ROOT, dir, 'run.json'));
  // 失敗時原因寫在 run.error，成功或等待時寫在 run.notes
  const why = run?.error || run?.notes?.[0] || '';
  const note = why ? `（最近一次執行 ${taipei(run.at)}：${why.slice(0, 120)}）` : '';
  let ok = true, status = '';
  // 還沒開始記錄：在等資料（run.json 寫 waiting）是正常的；剛加的帳戶在推上來那次還沒跑過，也不算問題
  if (!S && run?.waiting) status = '等資料';
  else if (!S && !run && EVENT === 'push') status = '還沒跑過';
  else if (!S) { problems.push(`${name}：找不到紀錄（${dir}/state.json）${note}`); ok = false; }
  else if (S.lastDate < expect) { behind.push({ name, last: S.lastDate, note }); ok = false; }
  if (run && run.ok === false) { problems.push(`${name}：最近一次執行（${taipei(run.at)}）失敗：${(why || '沒有留下原因').slice(0, 160)}`); ok = false; }
  // 程式自己判斷要人工確認的事（例如持股一天大跌、資料過了 5 個交易日還沒調整分割）：3 天內都提醒
  for (const a of (S?.alerts || []).filter(a => NOW_MS - Date.parse(a.at) < 3 * 864e5)) { problems.push(`${name}：需要人工確認（${taipei(a.at)}）：${String(a.note).slice(0, 200)}`); ok = false; }
  rows.push([name, dir, S?.lastDate || '—', taipei(S?.updated), !ok ? '**有問題**' : status || '正常']);
}
for (const [dir, name] of ACCTS) {
  check(dir, name);
  // 個股籃的成員各自記帳，合成的帳戶看不出是哪一份停了
  const base = path.join(ROOT, dir);
  for (const sub of fs.existsSync(base) ? fs.readdirSync(base).sort() : []) {
    if (fs.existsSync(path.join(base, sub, 'config.json'))) check(`${dir}/${sub}`, `${name}／${sub}`);
  }
}

// 全部一起落後（最常見：資料晚了或排程沒跑）只寫一行，信才不會一長串
if (behind.length && behind.length === rows.filter(r => r[2] !== '—').length && new Set(behind.map(b => b.last)).size === 1) problems.unshift(`全部 ${rows.length} 份紀錄都只到 ${md(behind[0].last)}，應該要到 ${md(expect)}${behind[0].note}`);
else problems.unshift(...behind.map(b => `${b.name}：紀錄只到 ${md(b.last)}，應該要到 ${md(expect)}${b.note}`));

const src = await sources();
problems.push(...await workflows());

const head = `模擬下單自檢（台北 ${now.date} ${now.hm}）：應該記到 ${expect}；回測網站資料到 ${src.site || '讀不到'}，Yahoo 加權指數到 ${src.yahoo || '讀不到'}`;
const table = ['| 帳戶 | 資料夾 | 紀錄到 | 更新時間（台北） | 結果 |', '|---|---|---|---|---|', ...rows.map(r => `| ${r.join(' | ')} |`)].join('\n');
const hint = src.site && src.site < expect
  ? `回測網站的資料只到 ${src.site}，比應該的 ${expect} 舊，模擬下單在等資料${src.yahoo && src.yahoo < expect ? '（Yahoo 也還沒有，資料來源晚了，通常隔天會補上）' : '（Yahoo 已經有了，可能是「更新資料並部署網站」沒跑或失敗）'}。颱風假之類的臨時休市通常會自動記進休市表；沒記到時也會這樣，可以忽略。`
  : behind.length ? '颱風假之類的臨時休市通常會自動記進休市表；沒記到時，紀錄落後的那幾行可以忽略。' : '照上面每一行寫的原因處理；沒把握的話把這封信轉給 Claude 看。';
const summary = [head, '', problems.length ? `**${problems.length} 個問題**：` : '全部正常。', ...problems.map(p => `- ${p}`), ...(problems.length ? ['', hint] : []), '', table].join('\n');
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
console.log(summary);
if (problems.length) {
  for (const p of problems.slice(0, 9)) console.log(`::error title=模擬下單自檢::${p.replace(/\r?\n/g, ' ')}`);
  console.log(`::error title=模擬下單自檢::${hint}`);
  process.exit(1);
}
