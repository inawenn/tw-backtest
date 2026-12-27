// 月營收：公開資訊觀測站每月的彙總頁（免費、公開）。上市 sii、上櫃 otc 各兩頁：本國公司（_0）與外國公司 KY（_1）。
// 公司要在次月 10 日前公告，所以每月 11 日以後上個月的資料才算齊。單位：千元。
// 建置網站資料（build-data.mjs）與模擬下單（paper.mjs）共用。
export const REV_PAGES = [['sii', 0], ['sii', 1], ['otc', 0], ['otc', 1]];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const ymAdd = (ym, k) => {
  let [y, m] = ym.split('-').map(Number);
  m += k;
  while (m < 1) { m += 12; y--; }
  while (m > 12) { m -= 12; y++; }
  return `${y}-${String(m).padStart(2, '0')}`;
};
export const revUrl = (mk, ky, ym) => `https://mopsov.twse.com.tw/nas/t21/${mk}/t21sc03_${Number(ym.slice(0, 4)) - 1911}_${Number(ym.slice(5, 7))}_${ky}.html`;

// 表格每列：公司代號、公司名稱、當月營收、上月營收、去年當月營收……；只留四碼的普通股代號
export function parseRevPage(buf) {
  const html = new TextDecoder('big5').decode(buf), rows = {};
  for (const tr of html.split(/<tr/i)) {
    const c = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(x => x[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, '').trim());
    if (c.length < 7 || !/^[1-9]\d{3}$/.test(c[0])) continue;
    const v = Number(c[2].replace(/,/g, ''));
    if (Number.isFinite(v) && v > 0) rows[c[0]] = v;
  }
  return rows;
}

// 查無此月（還沒公告）回傳 null；連線或格式問題丟出錯誤
export async function fetchRevPage(mk, ky, ym, timeout = 40000) {
  const r = await fetch(revUrl(mk, ky, ym), { headers: { 'User-Agent': UA, Accept: 'text/html,*/*' }, signal: AbortSignal.timeout(timeout) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer()), rows = parseRevPage(buf);
  if (!Object.keys(rows).length && !/t21sc03|營業收入|營收/.test(new TextDecoder('big5').decode(buf.subarray(0, 4000)))) throw new Error('回應不是月營收頁');
  return rows;
}
