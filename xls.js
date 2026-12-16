/* 古い形式のExcel（.xls）を読む。Excel 95（文字はShift-JIS）と Excel 97〜2003 の両方。
   XLSRead.isXls(buf) … .xls か
   XLSRead.rows(buf)  … いちばん左のシートを、文字の表（[[セル, …], …]）にして返す。読めないときは Error */
const XLSRead = (() => {
  const isXls = buf => { const b = new Uint8Array(buf, 0, Math.min(8, buf.byteLength)); return b.length === 8 && b[0] === 0xD0 && b[1] === 0xCF && b[2] === 0x11 && b[3] === 0xE0; };
  const FREE = 0xFFFFFFFC, bad = m => new Error(m || 'Excelファイルを読めませんでした。もう一度書き出してください');

  // .xls の中から、表の入った部分（Book / Workbook）を取り出す
  function bookStream(buf) {
    const v = new DataView(buf), u = new Uint8Array(buf), ss = 1 << v.getUint16(30, true), ms = 1 << v.getUint16(32, true);
    const max = Math.ceil(buf.byteLength / ss) + 2;
    const sec = n => { const a = (n + 1) * ss; if (a >= u.length) throw bad(); return u.subarray(a, Math.min(u.length, a + ss)); };
    const ints = a => { const o = [], d = new DataView(a.buffer, a.byteOffset, a.byteLength); for (let i = 0; i + 4 <= a.byteLength; i += 4) o.push(d.getUint32(i, true)); return o; };
    const join = list => { const o = new Uint8Array(list.reduce((n, a) => n + a.length, 0)); let p = 0; list.forEach(a => { o.set(a, p); p += a.length; }); return o; };
    const fl = []; for (let i = 0; i < 109; i++) { const x = v.getUint32(76 + i * 4, true); if (x < FREE) fl.push(x); }
    for (let d = v.getUint32(68, true), g = 0; d < FREE; ) { if (++g > max) throw bad(); const a = ints(sec(d)); d = a.pop(); a.forEach(x => { if (x < FREE) fl.push(x); }); }
    const fat = fl.flatMap(f => ints(sec(f)));
    const chain = s => { const o = []; for (let g = 0; s < FREE; s = fat[s]) { if (s === undefined || ++g > max) throw bad(); o.push(sec(s)); } return join(o); };
    const dir = chain(v.getUint32(48, true)), dv = new DataView(dir.buffer), ent = {}; let root = null;
    for (let i = 0; i + 128 <= dir.length; i += 128) {
      const n = dv.getUint16(i + 64, true); if (!n) continue;
      const name = new TextDecoder('utf-16le').decode(dir.subarray(i, i + n - 2)), e = { start: dv.getUint32(i + 116, true), size: dv.getUint32(i + 120, true) };
      ent[name] = e; if (dir[i + 66] === 5) root = e;
    }
    const e = ent.Workbook || ent.Book; if (!e || !root) throw bad();
    if (e.size >= v.getUint32(56, true)) return chain(e.start).slice(0, e.size);
    const mini = chain(root.start), mfat = ints(chain(v.getUint32(60, true))), o = [];
    for (let s = e.start, g = 0; s < FREE; s = mfat[s]) { if (s === undefined || ++g > mfat.length + 2) throw bad(); o.push(mini.subarray(s * ms, (s + 1) * ms)); }
    return join(o).slice(0, e.size);
  }

  function rows(buf) {
    const b = bookStream(buf), dv = new DataView(b.buffer), U16 = p => dv.getUint16(p, true), U32 = p => dv.getUint32(p, true);
    const sjis = new TextDecoder('shift_jis'), u16 = new TextDecoder('utf-16le');
    const latin = a => { let s = ''; for (const c of a) s += String.fromCharCode(c); return s; };
    const each = (p, f) => { while (p + 4 <= b.length) { const t = U16(p), n = U16(p + 2); if (f(t, p + 4, n) === false) return; p += 4 + n; } };
    let v8 = false, first = null; const sst = []; let seg = null;
    each(0, (t, p, n) => {
      if (t === 0x809 && p === 4) v8 = U16(p) >= 0x600;
      if (t === 0x2F) throw bad('パスワードのかかったExcelは読めません。パスワードを外して書き出してください');
      if (t === 0x85 && first === null && b[p + 4] === 0 && b[p + 5] === 0) first = U32(p);   // いちばん左の、隠れていないシート
      if (t === 0xFC) seg = [[p, p + n]]; else if (t === 0x3C && seg) seg.push([p, p + n]); else if (seg) { readSST(seg); seg = null; }
      return t !== 0x0A;
    });
    // 共通の文字一覧（97〜2003形式）。長いと次の部品にまたがるので、つなぎながら読む
    function readSST(seg) {
      let k = 0, q = seg[0][0] + 8; const total = U32(seg[0][0] + 4);
      const take = n => { const o = []; while (n--) { if (q >= seg[k][1]) { if (!seg[++k]) throw bad(); q = seg[k][0]; } o.push(b[q++]); } return o; };
      for (let i = 0; i < total; i++) {
        const h = take(3); let n = h[0] | h[1] << 8, w = h[2] & 1, skip = 0, s = '';
        if (h[2] & 8) { const a = take(2); skip += (a[0] | a[1] << 8) * 4; } if (h[2] & 4) { const a = take(4); skip += a[0] | a[1] << 8 | a[2] << 16 | a[3] << 24; }
        while (n) {
          if (q >= seg[k][1]) { if (!seg[++k]) throw bad(); w = b[seg[k][0]] & 1; q = seg[k][0] + 1; }
          const m = Math.min(n, Math.floor((seg[k][1] - q) / (w ? 2 : 1))); if (!m) throw bad();
          const a = b.subarray(q, q + m * (w ? 2 : 1)); s += w ? u16.decode(a) : latin(a); q += a.length; n -= m;
        }
        take(skip); sst.push(s);
      }
    }
    if (first === null) throw bad();
    const out = [], set = (r, c, x) => { (out[r] ||= [])[c] = String(x); };
    const rk = v => { let x; if (v & 2) x = (v | 0) >> 2; else { const t = new DataView(new ArrayBuffer(8)); t.setUint32(4, v & 0xFFFFFFFC, true); x = t.getFloat64(0, true); } return v & 1 ? x / 100 : x; };
    const str = (p, n) => v8 ? (b[p] & 1 ? u16.decode(b.subarray(p + 1, p + 1 + n * 2)) : latin(b.subarray(p + 1, p + 1 + n))) : sjis.decode(b.subarray(p, p + n));
    let depth = 0, wait = null;
    each(first, (t, p, n) => {
      if (t === 0x809) depth++; else if (t === 0x0A) { if (--depth <= 0) return false; }
      if (depth !== 1) return;                                     // シートに貼ったグラフの中は見ない
      const r = n >= 4 ? U16(p) : 0, c = n >= 4 ? U16(p + 2) : 0;
      if (t === 0x204 || t === 0xD6) set(r, c, str(p + 8, U16(p + 6)));                      // 文字
      else if (t === 0xFD) set(r, c, sst[U32(p + 6)] ?? '');                                 // 文字（一覧から）
      else if (t === 0x203) set(r, c, dv.getFloat64(p + 6, true));                           // 数字
      else if (t === 0x27E) set(r, c, rk(U32(p + 6)));
      else if (t === 0xBD) for (let i = 0; i < Math.floor((n - 6) / 6); i++) set(r, c + i, rk(U32(p + 6 + i * 6)));
      else if (t === 0x06) { if (U16(p + 12) === 0xFFFF) { if (b[p + 6] === 0) wait = [r, c]; } else set(r, c, dv.getFloat64(p + 6, true)); }   // 計算式の答え
      else if (t === 0x207 && wait) { set(wait[0], wait[1], str(p + 2, U16(p))); wait = null; }
    });
    return Array.from(out, r => Array.from(r || [], x => x ?? '')).filter(r => r.some(x => x.trim() !== ''));
  }
  return { isXls, rows };
})();
