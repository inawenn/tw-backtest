// 外資買賣超（不含外資自營商）的免費來源：證交所 T86（上市）、櫃買中心三大法人日報（上櫃）。
// build-data.mjs 用來逐日累積歷史，paper.mjs 用來補抓當天還沒進網站資料的那一天。只在 GitHub Actions 上跑。
// 每天盤後公布；回傳 { 代號: 外資買賣超股數 }，當天沒有資料（假日或還沒公布）回傳 null。

const COMMON = /^[1-9]\d{3}$/;
const num = s => { const v = Number(String(s ?? '').replace(/,/g, '').trim()); return Number.isFinite(v) ? v : 0; };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const FOREIGN_SOURCES = {
  twse: {
    name: '證交所 T86',
    url: d => `https://www.twse.com.tw/rwd/zh/fund/T86?date=${d.replaceAll('-', '')}&selectType=ALLBUT0999&response=json`,
    parse(j) {
      if (j?.stat !== 'OK' || !Array.isArray(j.data) || !j.data.length) return null;
      const fi = j.fields.indexOf('外陸資買賣超股數(不含外資自營商)');
      if (fi < 0) throw new Error(`T86 欄位和預期不同：${j.fields.join('|')}`);
      const o = {};
      for (const r of j.data) { const id = String(r[0]).trim(); if (COMMON.test(id)) o[id] = num(r[fi]); }
      return o;
    },
  },
  tpex: {
    name: '櫃買中心三大法人日報',
    url: d => `https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade?type=Daily&sect=EW&date=${d.replaceAll('-', '%2F')}&response=json`,
    parse(j) {
      const t = j?.tables?.[0];
      if (!t?.data?.length) return null;
      if (t.fields.length !== 24) throw new Error(`櫃買三大法人日報欄位數 ${t.fields.length}，預期 24`);
      const o = {};
      for (const r of t.data) { const id = String(r[0]).trim(); if (COMMON.test(id)) o[id] = num(r[4]); } // 第 5 欄：外資及陸資（不含外資自營商）買賣超股數
      return o;
    },
  },
};

export async function fetchForeignDay(src, date, timeout = 30000) {
  const S = FOREIGN_SOURCES[src];
  const r = await fetch(S.url(date), { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error(`${S.name} HTTP ${r.status}`);
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(`${S.name} 回應不是 JSON（可能被暫時擋下）`); }
  return S.parse(j);
}
