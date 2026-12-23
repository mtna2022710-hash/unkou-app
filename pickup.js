/* 引取伝票のPDFを読む（文字が入っているPDFだけ。スキャンした画像は読めない）
   PDFはこのブラウザの中だけで読む。どこにも送らない。
   window.PickupPDF = { read(file) → 結果, parse(pages) → 結果 }
   結果：{date, timing:'朝一'|'納品時'|'', dest, total, kgX, lines:[{product,mat,thick,color,len,qty,cs,kg,order,line}], warn:[…]}  読めないときは Error（日本語の文） */
(() => {
const LIB = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/';
const SRI = { 'pdf.min.js': 'sha384-/1qUCSGwTur9vjf/z9lmu/eCUYbpOTgSjmpbMQZ1/CtX2v/WcAIKqRv+U1DUCG6e', 'pdf.worker.min.js': 'sha384-SnzOobpRMLXZ52iJvZm/C0fYw0OQemTXzTjIsdsfMcrCtCEe9qgzxTd3RSklO5x2' };
const loadJS = f => new Promise((ok, ng) => { const s = document.createElement('script'); s.src = LIB + f; s.integrity = SRI[f]; s.crossOrigin = 'anonymous'; s.onload = ok; s.onerror = () => { s.remove(); ng(new Error('PDFを読む道具を取りに行けませんでした。電波のいい所でもう一度入れてください')); }; document.head.append(s); });
let lib = null;   // 最初にPDFを入れた時だけ読み込む（ふだんのアプリを重くしない）
const getLib = () => lib ||= Promise.all([loadJS('pdf.min.js'), loadJS('pdf.worker.min.js')]).then(() => window.pdfjsLib).catch(e => { lib = null; throw e; });

const nk = s => String(s ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const num = s => Number(nk(s).replace(/[^\d.\-]/g, '')) || 0;
const toDate = s => { const m = nk(s).match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/); return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : ''; };

async function read(file) {
  if (!file) throw new Error('ファイルがありません');
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') throw new Error('PDFではありません。引取伝票のPDFを入れてください');
  const L = await getLib();
  let doc;
  try { doc = await L.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false, disableFontFace: true, cMapUrl: LIB.replace('build/', 'cmaps/'), cMapPacked: true }).promise; }
  catch (e) { throw new Error(e?.name === 'PasswordException' ? 'パスワードがかかったPDFなので読めません' : 'PDFを開けませんでした。ファイルがこわれていないか確かめてください'); }
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const p = await doc.getPage(n), H = p.view[3], tc = await p.getTextContent();
    pages.push(tc.items.filter(i => i.str && i.str.trim()).map(i => ({ s: i.str, x: i.transform[4], y: H - i.transform[5], w: i.width })));   // y＝上からの位置
  }
  doc.destroy();
  return parse(pages);
}

// 同じ行の文字を左から順につなぐ（間があいていたら空白を入れる）
const joinRow = its => { its = [...its].sort((a, b) => a.x - b.x); let t = '', end = null; its.forEach(i => { if (end !== null && i.x - end > 1.6) t += ' '; t += i.s; end = i.x + i.w; }); return nk(t); };
const rowsOf = its => { const rows = []; [...its].sort((a, b) => a.y - b.y).forEach(i => { const r = rows.at(-1); if (r && i.y - r.y < 4) r.its.push(i); else rows.push({ y: i.y, its: [i] }); }); return rows; };

// 列の境目（見本の伝票での位置）。見出しの「発注番号」「受注番号」の位置に合わせて、ずれと大きさを直す
const X0 = 40.44, X1 = 516.72, COL = { mat: 80, product: 192, qty: 387, kg: 436, order: 493 };

function parse(pages) {
  if (!pages.some(p => p.length)) throw new Error('文字が入っていないPDFです（紙をスキャンしたものは読めません）。下の欄に手で入れてください');
  const out = { date: '', timing: '', dest: '', total: 0, kgX: 0, lines: [], warn: [] };
  let map = null;
  pages.forEach(its => {
    const find = t => its.find(i => nk(i.s).startsWith(t)), a = find('発注番号'), b = find('受注番号');
    let bodyY = 0;
    if (a && b) {
      const k = (b.x - a.x) / (X1 - X0); map = x => (x - a.x) / k + X0; bodyY = Math.max(a.y, b.y) + 13;
      const head = rowsOf(its.filter(i => i.y < Math.min(a.y, b.y) - 4)), text = head.map(r => joinRow(r.its));
      text.forEach(t => {
        if (!out.date && /引取/.test(t) && toDate(t)) out.date = toDate(t);
        if (!out.timing) out.timing = /朝\s*一/.test(t) ? '朝一' : /納品\s*時/.test(t) ? '納品時' : '';
        const d = t.match(/引取先\s*(.+?)\s*(?:引取総重量|$)/); if (!out.dest && d) out.dest = d[1];
        const w = t.match(/引取総重量\s*([\d,.]+)/); if (!out.total && w) out.total = num(w[1]);
      });
    }
    if (!map) return;
    // 品目の行は、右はしの「受注番号 - 行番号」を目印に分ける。1つの品目は上下2段
    const body = its.filter(i => i.y > bodyY).map(i => ({ ...i, u: map(i.x) }));
    const marks = rowsOf(body.filter(i => i.u >= COL.order)).map(r => ({ y: r.y, m: joinRow(r.its).match(/^(\d+)\s*[-－ー−]\s*(\d+)$/) })).filter(r => r.m);
    marks.forEach((k, n) => {
      const top = k.y - 5, bot = marks[n + 1] ? marks[n + 1].y - 5 : k.y + 24, mine = body.filter(i => i.y >= top && i.y < bot);
      const cell = (l, r) => rowsOf(mine.filter(i => i.u >= l && i.u < r));
      const upper = rs => joinRow(rs.filter(r => r.y < k.y + 5.5).flatMap(r => r.its)), lower = rs => rs.filter(r => r.y >= k.y + 5.5).map(r => joinRow(r.its)).join(' ');
      const mat = cell(COL.mat, COL.product), pr = cell(COL.product, COL.qty), q = cell(COL.qty, COL.kg);
      const m1 = upper(mat).match(/^(.*?)\s*(\d+(?:\.\d+)?)?$/), low = lower(pr).match(/^(.*?)\s*([\d,.]*)$/);
      const l = { product: nk(`${upper(pr)} ${low[1]}`), mat: m1[1], thick: m1[2] || '', color: lower(mat), len: num(low[2]), cs: num(upper(q).match(/[\d,]+/)?.[0]), qty: num(lower(q).match(/[\d,]+/)?.[0]), kg: num(joinRow(mine.filter(i => i.u >= COL.kg && i.u < COL.order))), order: k.m[1], line: Number(k.m[2]) };
      if (/^付属重量/.test(l.product)) out.kgX += l.kg; else out.lines.push(l);   // 付属重量は品物ではないので、重さだけ使う
    });
  });
  if (!map || !out.lines.length) throw new Error('引取伝票の形ではないPDFのようです。下の欄に手で入れてください');
  const sum = out.lines.reduce((a, l) => a + l.kg, 0) + out.kgX;
  if (!out.date) out.warn.push('引取日が読めませんでした。日付を選んでください');
  if (!out.timing) out.warn.push('「朝一」か「納品時」かが読めませんでした。区分を選んでください');
  if (!out.dest) out.warn.push('引取先が読めませんでした。送り先名を入れてください');
  if (!out.total) out.warn.push('引取総重量が読めませんでした。重さを確かめてください');
  else if (Math.abs(sum - out.total) > Math.max(1, out.lines.length * 0.6)) out.warn.push(`重さの合計が合いません（品目の合計 ${sum.toLocaleString()}kg・伝票の引取総重量 ${out.total.toLocaleString()}kg）。読み落としがないか、PDFと見くらべてください`);
  if (out.lines.some(l => !l.product || !l.qty)) out.warn.push('商品名か数量が読めない行があります。PDFと見くらべてください');
  return out;
}
window.PickupPDF = { read, parse };
})();
