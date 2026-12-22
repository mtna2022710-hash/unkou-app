/* ラベル読み取り：受注番号・行番号（黒四角の白抜き数字）・入数
   ラベルの配置（ラベルの外枠を 0〜1 とした位置）
     上段の左：受注番号「123456789 −」と、その右の黒四角に行番号
     右下　　：入数の数字
   読み方：まず印刷の罫線ぜんぶを型（FORM）に重ねて欄の場所を決める（findForm → readByForm）。
     型が合わないコマだけ、紙の端を手がかりにする前からの読み方（readByPaper）を使う
*/
const LabelOCR = (() => {
  let worker = null, ready = null;

  function init(onProgress) {
    if (ready) return ready;
    ready = makeWorker(onProgress).then(w => { worker = w; }, e => { ready = null; throw e; });
    return ready;
  }
  async function makeWorker(onProgress) {
    const w = await Tesseract.createWorker('eng', 1, { logger: m => onProgress && onProgress(m) });
    await w.setParameters({ tessedit_char_whitelist: '0123456789-', tessedit_pageseg_mode: '7' });
    return w;
  }

  // 作業用の画像は1回の読み取りごとに片づける（iPhoneは画像用メモリが少なく、溜まると真っ黒になって読めなくなる）
  let made = [];
  const mk = (w, h) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); made.push(c); return c; };
  function freeAll(keep) { for (const c of made) if (!keep || !keep.includes(c)) { c.width = 0; c.height = 0; } made = []; }

  function grayOf(c) {
    const { data } = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height);
    const g = new Uint8ClampedArray(c.width * c.height);
    for (let i = 0, j = 0; i < data.length; i += 4, j++) g[j] = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
    return g;
  }
  function otsu(g) {
    const hist = new Array(256).fill(0); for (const v of g) hist[v]++;
    const total = g.length; let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, best = 0, t = 128;
    for (let i = 0; i < 256; i++) {
      wB += hist[i]; if (!wB) continue; const wF = total - wB; if (!wF) break;
      sumB += i * hist[i]; const mB = sumB / wB, mF = (sum - sumB) / wF, v = wB * wF * (mB - mF) ** 2;
      if (v > best) { best = v; t = i; }
    }
    return t;
  }
  // 白黒にした配列（1=黒）
  function binarize(c) { const g = grayOf(c), t = otsu(g), b = new Uint8Array(g.length); for (let i = 0; i < g.length; i++) b[i] = g[i] <= t ? 1 : 0; return { w: c.width, h: c.height, b }; }
  function binToCanvas(bin, x0 = 0, x1 = bin.w, invert = false) {
    const w = x1 - x0, c = mk(w + 40, bin.h + 40), ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    const img = ctx.getImageData(0, 0, c.width, c.height);
    for (let y = 0; y < bin.h; y++) for (let x = x0; x < x1; x++) {
      let d = bin.b[y * bin.w + x]; if (invert) d = 1 - d;
      const k = ((y + 20) * c.width + (x - x0 + 20)) * 4; const v = d ? 0 : 255;
      img.data[k] = img.data[k + 1] = img.data[k + 2] = v; img.data[k + 3] = 255;
    }
    ctx.putImageData(img, 0, 0); return c;
  }
  function cropScaled(src, sx, sy, sw, sh, outH) {
    const scale = outH / sh, c = mk(sw * scale, outH);
    const ctx = c.getContext('2d'); ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height); return c;
  }

  // ダンボールの上の白いラベルの外枠を探す（見つからなければ画像全体）
  function findLabelBox(src) {
    const W = src.width, H = src.height, s = 200 / Math.max(W, H), w = Math.round(W * s), h = Math.round(H * s);
    const c = mk(w, h); c.getContext('2d').drawImage(src, 0, 0, w, h);
    const g = grayOf(c), seen = new Uint8Array(w * h);
    // 明るい側をもう一度分けて、白いラベルと明るめのダンボールを区別する
    let t = otsu(g);
    const hi = g.filter(v => v > t);
    if (hi.length > 50) {
      const t2 = otsu(hi); let a = 0, na = 0, bsum = 0, nb = 0;
      for (const v of hi) { if (v > t2) { a += v; na++; } else { bsum += v; nb++; } }
      if (na && nb && a / na - bsum / nb > 35) t = t2;
    }
    let best = null;
    for (let i = 0; i < w * h; i++) {
      if (seen[i] || g[i] <= t) continue;
      const q = [i]; seen[i] = 1; let n = 0, x0 = w, y0 = h, x1 = 0, y1 = 0;
      while (q.length) {
        const p = q.pop(), x = p % w, y = (p / w) | 0; n++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (const nb of [p - 1, p + 1, p - w, p + w]) {
          if (nb < 0 || nb >= w * h || seen[nb]) continue;
          if ((nb === p - 1 && x === 0) || (nb === p + 1 && x === w - 1)) continue;
          if (g[nb] > t) { seen[nb] = 1; q.push(nb); }
        }
      }
      if (!best || n > best.n) best = { n, x0, y0, x1, y1 };
    }
    if (!best || (best.x1 - best.x0) * (best.y1 - best.y0) < w * h * 0.15) return { x: 0, y: 0, w: W, h: H };
    return { x: best.x0 / s, y: best.y0 / s, w: (best.x1 - best.x0 + 1) / s, h: (best.y1 - best.y0 + 1) / s };
  }

  /* ---------- ラベルの傾き直し ----------
     ラベルの四辺に線を当てはめて四隅を求め、読む場所をまっすぐにして切り出す。
     白い紙と茶色いダンボールの差がはっきり出るよう、3色のうち一番暗い色で比べる（ダンボールは青が暗い）。 */
  // 四隅の候補を、よさそうな順に返す（どれが本物かは、行番号の黒四角があるかで決める）
  function findQuads(src) {
    const W = src.width, H = src.height, s = Math.min(1, 320 / Math.max(W, H)), w = Math.round(W * s), h = Math.round(H * s);
    const c = mk(w, h); c.getContext('2d').drawImage(src, 0, 0, w, h);
    const d = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data, g = new Uint8ClampedArray(w * h);
    for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = Math.min(d[i], d[i + 1], d[i + 2]);
    const t1 = otsu(g), hi = g.filter(v => v > t1), ts = [t1];
    if (hi.length > 50) { const t2 = otsu(hi); ts.push((t1 + t2) >> 1, t2); const top = hi.filter(v => v > t2); if (top.length > 50) ts.push((t2 + otsu(top)) >> 1); }
    const all = []; for (const t of ts) all.push(...quadsAt(g, w, h, t));
    all.sort((a, b) => b.score - a.score);
    const out = []; for (const q of all) if (out.length < 5 && !out.some(o => o.p.every((c, k) => Math.hypot(c[0] - q.p[k][0], c[1] - q.p[k][1]) < 5))) out.push(q);
    return out.map(q => ({ score: q.score, deg: q.deg, guess: q.guess, p: q.p.map(([x, y]) => [x / s, y / s]) }));  // 左上・右上・右下・左下
  }
  const RATIO = 1.66;  // ラベルの横÷縦
  function quadsAt(g, w, h, t) {
    const seen = new Uint8Array(w * h), out = [];
    for (let i = 0; i < w * h; i++) {
      if (seen[i] || g[i] <= t) continue;
      const q = [i]; seen[i] = 1; let n = 0;
      const L = new Int16Array(h).fill(w), R = new Int16Array(h).fill(-1), T = new Int16Array(w).fill(h), B = new Int16Array(w).fill(-1);
      while (q.length) {
        const p = q.pop(), x = p % w, y = (p / w) | 0; n++;
        if (x < L[y]) L[y] = x; if (x > R[y]) R[y] = x; if (y < T[x]) T[x] = y; if (y > B[x]) B[x] = y;
        if (x > 0 && !seen[p - 1] && g[p - 1] > t) { seen[p - 1] = 1; q.push(p - 1); }
        if (x < w - 1 && !seen[p + 1] && g[p + 1] > t) { seen[p + 1] = 1; q.push(p + 1); }
        if (y > 0 && !seen[p - w] && g[p - w] > t) { seen[p - w] = 1; q.push(p - w); }
        if (y < h - 1 && !seen[p + w] && g[p + w] > t) { seen[p + w] = 1; q.push(p + w); }
      }
      if (n < w * h * 0.12) continue;
      const pts = (a, lo) => { const r = []; for (let k = 0; k < a.length; k++) if (lo ? a[k] < (a === T ? h : w) : a[k] >= 0) r.push([k, a[k] + (lo ? 0 : 1)]); const m = Math.floor(r.length * 0.07); return r.slice(m, r.length - m); };
      const top = fitLine(pts(T, true)), bot = fitLine(pts(B, false)), lef = fitLine(pts(L, true)), rig = fitLine(pts(R, false));
      if (!top || top.ok < 0.5 || top.at(w / 2) < 1) continue;
      const okB = bot && bot.ok >= 0.5 && bot.at(w / 2) <= h - 1 && Math.abs(top.a - bot.a) <= 0.2;
      // 横線 y=ax+b と 縦線 x=cy+d の交点
      const X = (u, v) => { const y = (u.a * v.b + u.b) / (1 - u.a * v.a); return [v.a * y + v.b, y]; };
      const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
      const okL = lef && lef.ok >= 0.5 && lef.at(h / 2) >= 1, okR = rig && rig.ok >= 0.5 && rig.at(h / 2) <= w - 1;
      const add = (p, fit, guess) => {
        const ww = (dist(p[0], p[1]) + dist(p[3], p[2])) / 2, hh = (dist(p[0], p[3]) + dist(p[1], p[2])) / 2, ar = ww / hh;
        if (ar < 1.3 || ar > 2.1 || ww * hh < w * h * 0.12) return;
        let area = 0; for (let k = 0; k < 4; k++) { const a = p[k], b = p[(k + 1) % 4]; area += a[0] * b[1] - b[0] * a[1]; } area = Math.abs(area) / 2;
        if (!guess) { const fill = n / area; if (fill < 0.55 || fill > 1.12) return; }
        // 真ん中に近く、形のきれいなものを優先
        const cx = (p[0][0] + p[2][0]) / 2 / w - 0.5, cy = (p[0][1] + p[2][1]) / 2 / h - 0.5;
        out.push({ p, guess, score: fit - Math.hypot(cx, cy) * 0.5 - Math.abs(Math.log(ar / RATIO)) * 0.8 - (guess ? 0.2 : 0), deg: Math.atan(top.a) * 180 / Math.PI });
      };
      // 下の明るい物とつながって下の端が分からないときは、上と左右の端と、縦横の比から決める
      if (okL && okR && Math.abs(lef.a - rig.a) <= 0.3) { const a = X(top, lef), b = X(top, rig), len = dist(a, b) / RATIO, dn = (q, l) => { const k = len / Math.hypot(1, l.a); return [q[0] + k * l.a, q[1] + k]; }; add([a, b, dn(b, rig), dn(a, lef)], Math.min(top.ok, lef.ok, rig.ok), true); }
      if (!okB) continue;
      if (okL && okR && Math.abs(lef.a - rig.a) <= 0.3) add([X(top, lef), X(top, rig), X(bot, rig), X(bot, lef)], Math.min(top.ok, bot.ok, lef.ok, rig.ok), false);
      // となりの白いラベルとくっついて片側の端が分からないときは、分かる側の端と、ラベルの縦横の比から決める
      const go = (q, l, len) => { const k = len / Math.hypot(1, l.a); return [q[0] + k, q[1] + k * l.a]; };
      if (okL) { const a = X(top, lef), d = X(bot, lef), len = dist(a, d) * RATIO; add([a, go(a, top, len), go(d, bot, len), d], Math.min(top.ok, bot.ok, lef.ok), true); }
      if (okR) { const b = X(top, rig), c = X(bot, rig), len = dist(b, c) * RATIO; add([go(b, top, -len), b, c, go(c, bot, -len)], Math.min(top.ok, bot.ok, rig.ok), true); }
    }
    return out;
  }
  // 点の並びに線を当てはめる（はみ出した点は無視する）。ok＝線にのった点の割合
  function fitLine(p) {
    const n = p.length; if (n < 20) return null;
    let best = null; const st = Math.max(1, Math.floor(n / 24)), half = Math.floor(n * 0.3);
    for (let i = 0; i < n; i += st) for (let j = i + half; j < n; j += st) {
      const a = (p[j][1] - p[i][1]) / (p[j][0] - p[i][0]); if (Math.abs(a) > 0.45) continue;
      const b = p[i][1] - a * p[i][0]; let k = 0; for (const q of p) if (Math.abs(q[1] - a * q[0] - b) < 1.3) k++;
      if (!best || k > best.k) best = { a, b, k };
    }
    if (!best) return null;
    let sx = 0, sy = 0, sxx = 0, sxy = 0, m = 0;
    for (const q of p) if (Math.abs(q[1] - best.a * q[0] - best.b) < 1.3) { sx += q[0]; sy += q[1]; sxx += q[0] * q[0]; sxy += q[0] * q[1]; m++; }
    const den = m * sxx - sx * sx, a = den ? (m * sxy - sx * sy) / den : best.a, b = (sy - a * sx) / m;
    return { a, b, ok: m / n, at: v => a * v + b };
  }
  // ラベルの中の位置（0〜1）→ 写真の位置
  function mapper(q) {
    const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q.p, dx1 = x1 - x2, dx2 = x3 - x2, sx = x0 - x1 + x2 - x3, dy1 = y1 - y2, dy2 = y3 - y2, sy = y0 - y1 + y2 - y3;
    const den = dx1 * dy2 - dx2 * dy1, g = (sx * dy2 - dx2 * sy) / den, h = (dx1 * sy - sx * dy1) / den;
    const a = x1 - x0 + g * x1, b = x3 - x0 + h * x3, d = y1 - y0 + g * y1, e = y3 - y0 + h * y3;
    return (u, v) => { const k = g * u + h * v + 1; return [(a * u + b * v + x0) / k, (d * u + e * v + y0) / k]; };
  }
  // ラベルの中の四角い場所（u,v＝左上、uw,vh＝大きさ）を、まっすぐにして高さ outH で切り出す
  function cropLabel(src, q, lb, u, v, uw, vh, outH) {
    if (!q) return cropScaled(src, lb.x + lb.w * u, lb.y + lb.h * v, lb.w * uw, lb.h * vh, outH);
    const M = mapper(q), A = M(u, v), B = M(u + uw, v), C = M(u, v + vh), D = M(u + uw, v + vh);
    // 横と縦の向きは、向かい合う辺の平均（せまい範囲なので、遠近のゆがみはこれで十分小さい）
    const ex = [(B[0] - A[0] + D[0] - C[0]) / 2, (B[1] - A[1] + D[1] - C[1]) / 2], ey = [(C[0] - A[0] + D[0] - B[0]) / 2, (C[1] - A[1] + D[1] - B[1]) / 2];
    const O = [(A[0] + B[0] + C[0] + D[0]) / 4 - (ex[0] + ey[0]) / 2, (A[1] + B[1] + C[1] + D[1]) / 4 - (ex[1] + ey[1]) / 2];
    const outW = outH * Math.hypot(...ex) / Math.hypot(...ey), c = mk(outW, outH), ctx = c.getContext('2d');
    const a = ex[0] / c.width, b = ex[1] / c.width, cc = ey[0] / c.height, d = ey[1] / c.height, det = a * d - b * cc;
    ctx.imageSmoothingQuality = 'high';
    ctx.setTransform(d / det, -b / det, -cc / det, a / det, (cc * O[1] - d * O[0]) / det, (b * O[0] - a * O[1]) / det);
    ctx.drawImage(src, 0, 0); ctx.setTransform(1, 0, 0, 1, 0, 0); return c;
  }

  /* ---------- 型合わせ ----------
     ラベルは1種類だけで、印刷された罫線の並びはいつも同じ。紙のどこに印字されていても読めるよう、
     紙の端ではなく、罫線ぜんぶを型（下の FORM）に重ねて、欄の場所を決める。
     u＝横（印刷の枠の左端0〜右端1）、v＝縦（上端0〜下端1） */
  const FORM = {
    // 横線：[v, 左端u, 右端u]
    rows: [[0.0885, 0.02, 0.98], [0.27, 0.02, 0.98], [0.375, 0.02, 0.98], [0.479, 0.02, 0.56], [0.824, 0.02, 0.98], [1, 0.02, 0.98]],
    // 縦線：[u, 上端v, 下端v]
    cols: [[0.134, 0.11, 0.98], [0.575, 0.39, 0.81], [0.775, 0.84, 0.98], [0.8646, 0.84, 0.98]],
    // 右端の縦線：印刷機によって、少し内側に引かれているものがある
    right: [1, 0.969],
    box: [0.2915, 0.368], ratio: 1.526,
  };
  const quadOf = p => ({ p });
  // 罫線の位置（型の点 u,v → 写真の点 x,y、向き nx,ny の方向だけ合えばよい）から、枠の四隅を求める
  function solveCorners(p0, obs) {
    let p = p0.map(c => c.slice());
    for (let it = 0; it < 4; it++) {
      const M = mapper(quadOf(p)), base = obs.map(o => M(o.u, o.v)), e = 0.5, J = [];
      for (let k = 0; k < 8; k++) { const q = p.map(c => c.slice()); q[k >> 1][k & 1] += e; const Q = mapper(quadOf(q)); J.push(obs.map((o, i) => { const r = Q(o.u, o.v); return ((r[0] - base[i][0]) * o.nx + (r[1] - base[i][1]) * o.ny) / e; })); }
      const res = obs.map((o, i) => (o.x - base[i][0]) * o.nx + (o.y - base[i][1]) * o.ny);
      const A = [];
      for (let a = 0; a < 8; a++) { const row = []; for (let b = 0; b < 8; b++) { let s = a === b ? 0.02 : 0; for (let i = 0; i < obs.length; i++) s += J[a][i] * J[b][i] * obs[i].w; row.push(s); } let s = 0; for (let i = 0; i < obs.length; i++) s += J[a][i] * res[i] * obs[i].w; row.push(s); A.push(row); }
      for (let c = 0; c < 8; c++) { let m = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[m][c])) m = r; [A[c], A[m]] = [A[m], A[c]]; if (Math.abs(A[c][c]) < 1e-9) return null;
        for (let r = 0; r < 8; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < 9; k++) A[r][k] -= f * A[c][k]; } }
      let mv = 0; for (let k = 0; k < 8; k++) { const d = A[k][8] / A[k][k]; p[k >> 1][k & 1] += d; mv = Math.max(mv, Math.abs(d)); }
      if (!isFinite(mv)) return null; if (mv < 0.1) break;
    }
    return p;
  }
  // 型合わせ用に、少し縮めた白黒の写真
  function smallGray(src) {
    const s = Math.min(1, 900 / Math.max(src.width, src.height)), c = mk(src.width * s, src.height * s), x = c.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingQuality = 'high'; x.drawImage(src, 0, 0, c.width, c.height);
    return { g: grayOf(c), w: c.width, h: c.height, s: c.width / src.width };
  }
  const px = (im, x, y) => { const { g, w, h } = im; if (x < 0 || y < 0 || x > w - 1.01 || y > h - 1.01) return -1; const a = x | 0, b = y | 0, fx = x - a, fy = y - b, i = b * w + a; return (g[i] * (1 - fx) + g[i + 1] * fx) * (1 - fy) + (g[i + w] * (1 - fx) + g[i + w + 1] * fx) * fy; };
  // 横の罫線を写真全体から探し、並び方が型と合うものを選んで、枠の四隅の見当をつける（紙の端が見えていなくてもよい）
  function guessByRules(im) {
    const { w, h } = im, N = 40, xs = [], runs = [], cx = w / 2, maxT = Math.max(4, h * 0.03);
    for (let k = 0; k < N; k++) {
      const x = Math.round(w * (0.06 + 0.88 * (k + 0.5) / N)), col = []; xs.push(x);
      const at = y => im.g[y * w + x], d = Math.max(3, Math.round(h * 0.008));
      let s = -1;
      for (let y = d; y < h - d; y++) {
        const v = at(y), dk = Math.max(at(y - d), at(y - (d >> 1))) - v > 22 || (s >= 0 && v < at(s - d) - 22);
        if (dk && s < 0) s = y;
        if (s >= 0 && !dk) { if (y - s <= maxT && at(Math.min(h - 1, y + 1)) - v >= -8) { let best = s; for (let i = s; i < y; i++) if (at(i) < at(best)) best = i; let a = best, b = best; const th = at(best) + 14; while (a > s && at(a - 1) < th) a--; while (b < y - 1 && at(b + 1) < th) b++; col.push((a + b) / 2); } s = -1; }
      }
      runs.push(col);
    }
    // 離れた2本の縦の並びの点を結んで、同じ直線に点がたくさんのるものを集める
    const SA = 0.015, SB = 2.5, votes = new Map();
    for (let i = 0; i < N; i++) for (const gap of [6, 11]) { const j = i + gap; if (j >= N) continue; const dx = xs[j] - xs[i];
      for (const p of runs[i]) for (const q of runs[j]) { const a = (q - p) / dx; if (Math.abs(a) > 0.42) continue; const b = p + a * (cx - xs[i]), key = Math.round(a / SA) * 10000 + Math.round(b / SB) + 5000; votes.set(key, (votes.get(key) || 0) + 1); } }
    const top = [...votes.entries()].filter(v => v[1] >= 4).sort((a, b) => b[1] - a[1]).slice(0, 160), lines = [];
    for (const [key] of top) {
      const ia = Math.round((key - 5000) / 10000); let a = ia * SA, b = (key - 5000 - ia * 10000) * SB, n = 0;
      for (let it = 0; it < 3; it++) { let sx = 0, sy = 0, sxx = 0, sxy = 0; n = 0; const tol = it ? 2 : 3.5;
        for (let k = 0; k < N; k++) { let bst = null; const e = a * (xs[k] - cx) + b; for (const y of runs[k]) if (Math.abs(y - e) < tol && (bst === null || Math.abs(y - e) < Math.abs(bst - e))) bst = y; if (bst !== null) { const x = xs[k] - cx; sx += x; sy += bst; sxx += x * x; sxy += x * bst; n++; } }
        const den = n * sxx - sx * sx; if (n < 8 || !den) { n = 0; break; } a = (n * sxy - sx * sy) / den; b = (sy - a * sx) / n; }
      if (n < 10 || lines.some(l => Math.abs(l.b - b) < 4 && Math.abs(l.a - a) < 0.05)) continue;
      lines.push({ a, b, n });
    }
    lines.sort((x, y) => y.n - x.n); lines.length = Math.min(lines.length, 16); lines.sort((x, y) => x.b - y.b);
    if (lines.length < 4) return [];
    // 3本を型の3本とみなし、残りの線も型どおりの所にあるかで選ぶ。遠近があるので、間隔は b=(p·v+q)/(r·v+1) で合わせる
    const T = FORM.rows.map(r => r[0]), W = [1, 1, 1, 0.6, 1, 1], hyp = [];
    for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) for (let k = j + 1; k < lines.length; k++) {
      const [A, B, C] = [lines[i], lines[j], lines[k]]; if (C.b - A.b < h * 0.3) continue;
      const sl = (C.a - A.a) / (C.b - A.b); if (Math.abs(A.a + sl * (B.b - A.b) - B.a) > 0.03) continue;
      for (let l = 0; l < 4; l++) for (let m = l + 1; m < 5; m++) for (let n = m + 1; n < 6; n++) {
        if (T[n] - T[l] < 0.5) continue;
        // p v + q - b r v = b の3元連立
        const v1 = T[l], v2 = T[m], v3 = T[n], b1 = A.b, b2 = B.b, b3 = C.b;
        const d21 = b2 - b1, d31 = b3 - b1, c21 = b2 * v2 - b1 * v1, c31 = b3 * v3 - b1 * v1, D = (v2 - v1) * -c31 + (v3 - v1) * c21; if (Math.abs(D) < 1e-9) continue;
        const pp = (d21 * -c31 + d31 * c21) / D, rr = ((v2 - v1) * d31 - (v3 - v1) * d21) / D, qq = b1 + b1 * rr * v1 - pp * v1;
        if (Math.abs(rr) > 0.7) continue; const f = v => (pp * v + qq) / (rr * v + 1), H = f(1) - f(0); if (H < h * 0.35 || H > h * 1.05 || f(0) < -h * 0.1 || f(1) > h * 1.1) continue;
        let sc = 0; const got = [];
        for (let t = 0; t < 6; t++) { const e = f(T[t]), ea = A.a + sl * (e - A.b); let g = null; for (const L of lines) if (Math.abs(L.b - e) < H * 0.012 + 1 && Math.abs(L.a - ea) < 0.035 && (!g || L.n > g.n)) g = L; if (g) { sc += W[t] * Math.min(1, g.n / 22) - Math.abs(g.b - e) / H * 5; got.push([T[t], g]); } }
        sc -= Math.abs(rr) * 0.5; if (got.length >= 4) hyp.push({ sc, f, got, a: e => A.a + sl * (e - A.b) });
      }
    }
    hyp.sort((x, y) => y.sc - x.sc);
    const out = [];
    for (const H of hyp) {
      if (out.length >= 4) break; if (out.some(o => Math.abs(o.t - H.f(0)) < h * 0.03 && Math.abs(o.b - H.f(1)) < h * 0.03)) continue;
      // 罫線の左右の端から、枠の左右を決める
      const L = [], R = [];
      for (const [v, g] of H.got) { if (v === 0.479) continue;
        const on = x => { const y = g.a * (x - cx) + g.b, r = 2; let lo = 255; for (let i = -r; i <= r; i++) { const z = px(im, x, y + i); if (z >= 0 && z < lo) lo = z; } const d = Math.max(5, h * 0.018); return Math.max(px(im, x, y - d), px(im, x, y + d)) - lo > 22; };
        let run = null, bst = null; const gap = w * 0.035; for (let x = 2; x < w - 2; x += 2) if (on(x)) { if (run && x - run[1] <= gap) run[1] = x; else run = [x, x]; if (!bst || run[1] - run[0] > bst[1] - bst[0]) bst = run; }
        if (bst) { L.push([g.a * (bst[0] - cx) + g.b, bst[0]]); R.push([g.a * (bst[1] - cx) + g.b, bst[1]]); }
      }
      const side = P => { let best = null; for (let i = 0; i < P.length; i++) for (let j = 0; j < P.length; j++) { if (P[j][0] - P[i][0] < h * 0.12) continue; const c = (P[j][1] - P[i][1]) / (P[j][0] - P[i][0]); if (Math.abs(c) > 0.6) continue; let s = 0; for (const q of P) { const e = Math.abs(P[i][1] + c * (q[0] - P[i][0]) - q[1]); s += Math.max(0, 1 - e / (w * 0.02)); } s += (P[j][0] - P[i][0]) / h * 0.5; if (!best || s > best.s) best = { s, c, d: P[i][1] - c * P[i][0] }; } return best; };
      const l = side(L), r = side(R); if (!l || !r) continue;
      const X = (v, s) => { const b = H.f(v), a = H.a(b), y = (b + a * (s.d - cx)) / (1 - a * s.c); return [s.c * y + s.d, y]; };
      const q = [X(0, l), X(0, r), X(1, r), X(1, l)], wd = (Math.hypot(q[1][0] - q[0][0], q[1][1] - q[0][1]) + Math.hypot(q[2][0] - q[3][0], q[2][1] - q[3][1])) / 2, ht = (Math.hypot(q[3][0] - q[0][0], q[3][1] - q[0][1]) + Math.hypot(q[2][0] - q[1][0], q[2][1] - q[1][1])) / 2;
      if (wd / ht < 0.9 || wd / ht > 3) continue;
      out.push({ p: q, t: H.f(0), b: H.f(1), sc: H.sc });
    }
    return out.map(o => o.p);
  }
  // 紙の四隅から、枠の四隅の見当をつける（紙の中での印字のだいたいの場所）
  function guessByPaper(paper) { const M = mapper(quadOf(paper)); return [M(0.058, 0.02), M(0.943, 0.02), M(0.943, 0.96), M(0.058, 0.96)]; }
  // 型の点(u,v)にあたる罫線が、見当 M の中の (pu,pv) に見つかった、という記録
  function ruleAt(M, u, v, pu, pv, hor) { const q = M(pu, pv), r = hor ? M(pu, pv + 0.01) : M(pu + 0.01, pv), L = Math.hypot(r[0] - q[0], r[1] - q[1]); return { u, v, x: q[0], y: q[1], nx: (r[0] - q[0]) / L, ny: (r[1] - q[1]) / L, w: 1 }; }
  // 枠の四隅の見当から始めて、罫線の並びを型に重ねる。返り値 p＝印刷の枠の四隅（縮めた写真の位置）、fit＝罫線が型にのった割合
  function fitForm(im, p0) {
    const M = mapper(quadOf(p0)), U = u => u, V = v => v;
    // 1) 帯ごとに、線の並び（間隔の比）がいちばん合う位置と大きさを探す
    const comb = (across, a0, a1, lines) => {
      const n = 300, lo = -0.16, st = 1.36 / n, d = Math.round((across ? 0.009 : 0.013) / st), I = new Float32Array(n), R = new Float32Array(n), K = 14;
      for (let j = 0; j < K; j++) { const a = a0 + (a1 - a0) * (j + 0.5) / K;
        for (let i = 0; i < n; i++) { const b = lo + i * st, q = across ? M(b, a) : M(a, b); I[i] = px(im, q[0], q[1]); }
        for (let i = d; i < n - d; i++) { if (I[i] < 0 || I[i - d] < 0 || I[i + d] < 0) continue; const r = Math.min(I[i - d], I[i + d]) - I[i]; if (r > 0) R[i] += Math.min(r, 60); } }
      let best = null;
      for (let s = 0.84; s <= 1.18; s += 0.01) for (let o = -0.12; o <= 0.13; o += 0.004) {
        let t = 0; for (const l of lines) { const i = Math.round((o + s * l - lo) / st); t += i > 0 && i < n - 1 ? Math.max(R[i], R[i - 1], R[i + 1]) : 0; }
        t -= (Math.abs(s - 1) * 1.5 + Math.abs(o)) * K * 60 * 0.4;
        if (!best || t > best.t) best = { t, o, s };
      }
      return best;
    };
    const obs = [], add = (...a) => obs.push(ruleAt(M, ...a));
    for (const [a, b] of [[0.16, 0.28], [0.4, 0.55], [0.6, 0.75], [0.88, 0.97]]) {
      const ls = FORM.rows.filter(r => r[2] > b).map(r => r[0]), c = comb(false, U(a), U(b), ls); for (const l of ls) add((a + b) / 2, l, U((a + b) / 2), c.o + c.s * l, true);
    }
    const vs = [];
    for (const right of FORM.right) {
      const o = []; let t = 0;
      for (const [a, b] of [[0.4, 0.58], [0.62, 0.8], [0.85, 0.93]]) {
        const ls = [...FORM.cols.filter(r => r[1] < a && r[2] > b).map(r => r[0]), right], c = comb(true, V(a), V(b), ls); t += c.t; for (const l of ls) o.push([l, (a + b) / 2, c.o + c.s * l, V((a + b) / 2), false]);
      }
      vs.push({ t, o, right });
    }
    // 右端の縦線は2通りあるので、合いそうな方から試し、よくのった方を使う
    vs.sort((a, b) => b.t - a.t); const A = refine(im, M, obs, vs[0]); if (A && A.fit > 0.93) return A;
    const B = refine(im, M, obs, vs[1]); return B && (!A || B.fit > A.fit) ? B : A;
  }
  function refine(im, M, rows, V) {
    const obs = rows.slice(), right = V.right; for (const o of V.o) obs.push(ruleAt(M, ...o));
    let p = solveCorners([M(0, 0), M(1, 0), M(1, 1), M(0, 1)], obs); if (!p) return null;
    // 2) 罫線の上に点を並べ、近くの黒い線の中心へ少しずつ寄せていく
    let fit = 0;
    for (const rad of [0.03, 0.018, 0.011, 0.007]) {
      const F = mapper(quadOf(p)), o2 = []; let all = 0;
      const line = (hor, at, from, to, n) => {
        const found = [];
        for (let k = 0; k < n; k++) {
          const t = from + (to - from) * (k + 0.5) / n, c = hor ? F(t, at) : F(at, t), e = hor ? F(t, at + 0.01) : F(at + 0.01, t); all++;
          let nx = (e[0] - c[0]) / 0.01, ny = (e[1] - c[1]) / 0.01; const L = Math.hypot(nx, ny); nx /= L; ny /= L;
          const len = L * (hor ? 1 : 1 / FORM.ratio), r = Math.max(2.5, rad * len), pad = 0.016 * len + 1.5, m = Math.ceil((r + pad) * 2), I = [];
          for (let i = -m; i <= m; i++) I.push(px(im, c[0] + nx * i / 2, c[1] + ny * i / 2));
          let hi = 0, lw = 255; for (const v of I) if (v >= 0) { if (v > hi) hi = v; if (v < lw) lw = v; } if (hi - lw < 22) continue;
          const th = (hi + lw) / 2; let bst = null, s = -1;
          for (let i = 0; i <= I.length; i++) { const dk = i < I.length && I[i] >= 0 && I[i] < th; if (dk && s < 0) s = i; if (!dk && s >= 0) { if (s > 0 && i < I.length && I[i] >= 0 && I[s - 1] >= 0 && i - s <= 0.024 * len * 2 + 4) { const z = ((s + i - 1) / 2 - m) / 2; if (Math.abs(z) <= r && (!bst || Math.abs(z) < Math.abs(bst))) bst = z; } s = -1; } }
          if (bst === null) continue;
          found.push({ u: hor ? t : at, v: hor ? at : t, x: c[0] + nx * bst, y: c[1] + ny * bst, nx, ny, z: bst, w: 1 });
        }
        // 同じ線の中で大きく外れた点（文字など）は捨てる
        if (found.length < 3) return 0;
        const zs = found.map(f => f.z).sort((a, b) => a - b), md = zs[zs.length >> 1];
        let c = 0; for (const f of found) if (Math.abs(f.z - md) < Math.max(2, rad * 250)) { o2.push(f); c++; }
        return c;
      };
      for (const [v, a, b] of FORM.rows) line(true, v, a, b, b > 0.7 ? 22 : 13);
      for (const [u, a, b] of [...FORM.cols, [right, 0.11, 0.98]]) line(false, u, a, b, b - a > 0.5 ? 18 : b - a > 0.3 ? 11 : 6);
      if (rad < 0.015) {
        // 行番号の黒四角の左右のふち
        for (const v of [0.02, 0.032, 0.044, 0.056, 0.068]) for (const [u, dir] of [[FORM.box[0], 1], [FORM.box[1], -1]]) {
          const c = F(u, v), e = F(u + 0.01, v), L = Math.hypot(e[0] - c[0], e[1] - c[1]), nx = (e[0] - c[0]) / L, ny = (e[1] - c[1]) / L, r = Math.round(2.6 * L), I = [];
          for (let i = -r * 2; i <= r * 2; i++) I.push(px(im, c[0] + nx * dir * i / 2, c[1] + ny * dir * i / 2));
          const hi = Math.max(...I), lo = Math.min(...I.filter(z => z >= 0)); if (hi - lo < 40) continue;
          const th = (hi + lo) / 2, i = I.findIndex((z, k) => k > 0 && z >= 0 && z < th && I[k - 1] >= th && k + 3 < I.length && I[k + 3] < th); if (i > 0) { const z = (i - 0.5 - r * 2) / 2 * dir; o2.push({ u, v, x: c[0] + nx * z, y: c[1] + ny * z, nx, ny, w: 1 }); }
        }
      }
      if (o2.length < 40) return null;
      let q = solveCorners(p, o2); if (!q) return null;
      const G = mapper(quadOf(q)); let good = 0; for (const o of o2) { const c = G(o.u, o.v), r = Math.abs((o.x - c[0]) * o.nx + (o.y - c[1]) * o.ny); o.r = r; o.w = 1 / (1 + (r / 1.2) ** 2); if (r < 1.6) good++; } all = Math.max(all, o2.length);
      q = solveCorners(q, o2); if (!q) return null;
      p = q; fit = good / all;
    }
    return { p, fit, right };
  }

  // 上段の帯の中で、黒四角（行番号）の左右の位置を探す
  function findBlackBox(bin) {
    const { w, h, b } = bin, dark = [];
    for (let x = 0; x < w; x++) { let n = 0; for (let y = 0; y < h; y++) n += b[y * w + x]; dark.push(n / h > 0.45); }
    const runs = []; let s = -1;
    for (let x = 0; x <= w; x++) {
      const d = x < w && dark[x];
      if (d && s < 0) s = x;
      if (!d && s >= 0) { if (x - s > w * 0.012) runs.push([s, x]); s = -1; }
    }
    const merged = [];
    for (const r of runs) { const last = merged[merged.length - 1]; if (last && r[0] - last[1] < w * 0.05) last[1] = r[1]; else merged.push([...r]); }
    // 受注番号の右にある、幅がそれなりの黒い塊
    const cands = merged.filter(r => r[0] > w * 0.3 && r[1] - r[0] > h * 0.5);
    return cands.length ? cands[0] : null;
  }

  // 数字の形の見本（黒＝1, 20x30）
  let TPL = null;
  // 太字と普通の2種類（黒四角・入数は太字、受注番号は普通の太さ）
  function templates() {
    if (TPL) return TPL;
    TPL = [];
    for (const weight of ['bold', 'normal']) for (const d of '0123456789') {
      const c = mk(160, 180), ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 160, 180); ctx.fillStyle = '#000';
      ctx.font = `${weight} 130px Arial, Helvetica, sans-serif`; ctx.textBaseline = 'top'; ctx.fillText(d, 20, 10);
      const bin = binarize(c); TPL.push({ d, t: normalize(bin, bboxOf(bin)) });
    }
    return TPL;
  }
  function bboxOf(bin) { let x0 = bin.w, y0 = bin.h, x1 = -1, y1 = -1; for (let y = 0; y < bin.h; y++) for (let x = 0; x < bin.w; x++) if (bin.b[y * bin.w + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } return x1 < 0 ? null : { x0, y0, x1, y1 }; }
  function normalize(bin, bb) {
    const out = new Uint8Array(20 * 30), bw = bb.x1 - bb.x0 + 1, bh = bb.y1 - bb.y0 + 1;
    for (let y = 0; y < 30; y++) for (let x = 0; x < 20; x++) {
      const sx = bb.x0 + Math.min(bw - 1, Math.floor((x + 0.5) * bw / 20)), sy = bb.y0 + Math.min(bh - 1, Math.floor((y + 0.5) * bh / 30));
      out[y * 20 + x] = bin.b[sy * bin.w + sx];
    }
    return out;
  }
  // 細い罫線を消す（白黒の「開く」処理）
  function opening(bin, r) {
    const { w, h, b } = bin, er = new Uint8Array(w * h), out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let all = 1; for (let dy = -r; dy <= r && all; dy++) for (let dx = -r; dx <= r; dx++) { const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= w || yy >= h || !b[yy * w + xx]) { all = 0; break; } }
      er[y * w + x] = all;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let any = 0; for (let dy = -r; dy <= r && !any; dy++) for (let dx = -r; dx <= r; dx++) { const xx = x + dx, yy = y + dy; if (xx >= 0 && yy >= 0 && xx < w && yy < h && er[yy * w + xx]) { any = 1; break; } }
      out[y * w + x] = any;
    }
    return { w, h, b: out };
  }
  // 黒四角の中の白抜き数字を読む
  function readBoxDigits(bin, box) {
    const [s, e] = box, w = e - s, h = bin.h, inv = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) inv[y * w + x] = 1 - bin.b[y * bin.w + s + x];
    const img = { w, h, b: inv }, r = readInk(img, 0.3); if (!r) return null;
    // 数字の左右に、読まれなかった白い字が残っていたら使わない（「25」の2が欠けて「5」になるのを防ぐ）
    const ink = trimEdges(img), ds = r.each, x0 = Math.min(...ds.map(c => c.x0)), x1 = Math.max(...ds.map(c => c.x1)), y0 = Math.min(...ds.map(c => c.y0)), y1 = Math.max(...ds.map(c => c.y1)), H = y1 - y0 + 1;
    let n = 0; for (let y = y0; y <= y1; y++) for (let x = 0; x < w; x++) if (x < x0 - 3 || x > x1 + 3) n += ink.b[y * w + x];
    if (n > H * H * 0.6 * 0.05) return null;
    // 行番号は黒い四角のまん中に印字される。片寄っていたら、桁を1つ読み落としている（「16」の1が消えて「6」など）
    r.off = Math.abs((x0 + x1) / 2 - (w - 1) / 2) / w;
    // 細い「1」は、線を消す処理で消えてしまうことがある（「12」が「2」になる）。
    // 読んだ数字のすぐ横に、数字の高さの白い縦線（上下は黒い四角）が残っていたら、桁を読み落としているので使わない
    { const K = Math.round(H * 0.6), a = Math.max(0, s - K), b = Math.min(bin.w, e + K), m = Math.max(2, Math.round(H * 0.25)), ya = Math.max(0, y0 - m), yb = Math.min(h - 1, y1 + m);
      let run = 0, best = 0;
      for (let x = a; x < b; x++) {
        let ok = false;
        if (x < s + x0 - 2 || x > s + x1 + 2) { let band = 0, out = 0, no = 0; for (let y = ya; y <= yb; y++) { const v = 1 - bin.b[y * bin.w + x]; if (y >= y0 && y <= y1) band += v; else { out += v; no++; } } ok = band / H > 0.6 && out / Math.max(1, no) < 0.25; }
        run = ok ? run + 1 : 0; if (run > best) best = run;
      }
      r.lost = best / H > 0.1; }
    // 形の似た数字（5と6、9と0、3と8など）は、穴の数と位置で確かめる
    // 数字は縦長。高さと同じくらい横に広い形は、にじんで別の形になっている（にじんだ9が0に見えるなど）
    r.shapeOk = ds.every(c => holesFit(c) && (c.x1 - c.x0 + 1) < (c.y1 - c.y0 + 1) * 0.95);
    // 次点が形の似た数字なら、はっきり差がついたときだけ（それ以外は今までどおり）
    r.clear = ds.every(c => c.mg >= (LOOKALIKE.has([c.d, c.rank[1][0]].sort().join('')) ? 0.05 : 0.03));
    return r;
  }
  // 形の似た数字の組で、穴の数でも見分けられないもの（5と6・3と8のように穴で見分けられる組は holesFit で確かめる）
  const LOOKALIKE = new Set(['35', '17', '13', '09', '06', '69', '49']);
  // 数字の穴（まわりを囲まれたすき間）の数と位置が、その数字らしいか
  function holesFit(c) {
    const { w, h, b } = c.m, seen = new Uint8Array(w * h), hs = [];
    const fill = (i0, rec) => { const q = [i0]; seen[i0] = 1; let n = 0, sy = 0, top = h, bot = 0, edge = false;
      while (q.length) { const p = q.pop(), x = p % w, y = (p / w) | 0; n++; sy += y; if (y < top) top = y; if (y > bot) bot = y; if (x === 0 || y === 0 || x === w - 1 || y === h - 1) edge = true;
        for (const nb of [p - 1, p + 1, p - w, p + w]) { if (nb < 0 || nb >= w * h || seen[nb] || b[nb]) continue; if ((nb === p - 1 && x === 0) || (nb === p + 1 && x === w - 1)) continue; seen[nb] = 1; q.push(nb); } }
      if (rec && !edge && n >= w * h * 0.025) hs.push({ cy: sy / n / h, tall: (bot - top + 1) / h }); };
    for (let i = 0; i < w * h; i++) if (!b[i] && !seen[i]) fill(i, true);
    const k = hs.length, one = hs[0];
    switch (c.d) {
      case '0': return k === 1 && one.tall > 0.5;
      case '6': return k === 1 && one.cy > 0.55 && one.tall < 0.6;
      case '9': return k === 1 && one.cy < 0.45 && one.tall < 0.6;
      case '8': return k === 2;
      case '4': return k <= 1;
      default: return k === 0;   // 1・2・3・5・7 には穴がない
    }
  }
  // 黒＝1 の画像から、太い数字だけを形で読む（細い線は消す）
  // 1つのかたまりを数字の見本と比べる。似ている順の [数字, 点] を返す
  function rankDigit(c, w) {
    const cw = c.x1 - c.x0 + 1, ch = c.y1 - c.y0 + 1, sub = new Uint8Array(cw * ch);
    for (const p of c.pts) sub[((p / w | 0) - c.y0) * cw + (p % w - c.x0)] = 1;
    const m = { w: cw, h: ch, b: sub }, n = normalize(m, { x0: 0, y0: 0, x1: cw - 1, y1: ch - 1 }), per = {};
    for (const { d, t } of templates()) { let k = 0; for (let q = 0; q < 600; q++) k += n[q] === t[q] ? 1 : 0; per[d] = Math.max(per[d] || 0, k / 600); }
    return { m, ranked: Object.entries(per).sort((x, y) => y[1] - x[1]) };
  }
  // 受注番号の数字：となりの数字とインクがくっついて1つのかたまりになっていたら（「00」など）、数字のはばで分ける。
  // 数字は同じ間かくで並んでいて、間かくは高さの約0.73倍。切る場所は、分けた数字が見本に一番よく合う所
  function splitWide(c, w) {
    const cw = c.x1 - c.x0 + 1, ch = c.y1 - c.y0 + 1, n = Math.round((cw + ch * 0.05) / (ch * 0.73));
    if (n < 2 || n > 4) return [];
    const memo = {}, piece = (a, e) => {
      const key = a + '_' + e; if (key in memo) return memo[key];
      const q = { x0: w, y0: 1e9, x1: 0, y1: 0, pts: [], split: true };
      for (const p of c.pts) { const x = p % w, y = (p / w) | 0; if (x - c.x0 < a || x - c.x0 >= e) continue; q.pts.push(p); if (x < q.x0) q.x0 = x; if (x > q.x1) q.x1 = x; if (y < q.y0) q.y0 = y; if (y > q.y1) q.y1 = y; }
      q.s = q.pts.length && q.y1 - q.y0 > ch * 0.8 ? rankDigit(q, w).ranked[0][1] : 0;
      return memo[key] = q;
    };
    let best = null;
    const go = (k, a, list, sum) => {
      if (k === n) { const q = piece(a, cw), t = sum + q.s; if (!best || t > best.t) best = { t, list: [...list, q] }; return; }
      for (let o = -3; o <= 3; o++) { const e = Math.round(cw * k / n + o * ch * 0.05); if (e <= a) continue; const q = piece(a, e); go(k + 1, e, [...list, q], sum + q.s); }
    };
    go(1, 0, [], 0);
    return best ? best.list.filter(q => q.s) : [];
  }
  const readOrder = img => readInk(img, 0.3, 120, true);
  function readInk(img, minH, rDiv = 60, split = false) {
    const { w, h } = img;
    const op = opening(img, Math.max(1, Math.round(h / rDiv)));
    const seen = new Uint8Array(w * h), comps = [];
    for (let i = 0; i < w * h; i++) {
      if (seen[i] || !op.b[i]) continue;
      const q = [i]; seen[i] = 1; const pts = []; let x0 = w, y0 = h, x1 = 0, y1 = 0;
      while (q.length) {
        const p = q.pop(), x = p % w, y = (p / w) | 0; pts.push(p);
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (const nb of [p - 1, p + 1, p - w, p + w]) {
          if (nb < 0 || nb >= w * h || seen[nb]) continue;
          if ((nb === p - 1 && x === 0) || (nb === p + 1 && x === w - 1)) continue;
          if (op.b[nb]) { seen[nb] = 1; q.push(nb); }
        }
      }
      if (x0 > 0 && y0 > 0 && x1 < w - 1 && y1 < h - 1 && (y1 - y0) > h * minH && (x1 - x0) < w * 0.8) { const c = { x0, y0, x1, y1, pts }; if ((x1 - x0) < (y1 - y0) * 1.1) comps.push(c); else if (split) comps.push(...splitWide(c, w)); }
    }
    comps.sort((a, b) => a.x0 - b.x0);
    let digits = '', minScore = 1, minMargin = 1; const each = [];
    for (const c of comps) {
      const { m, ranked } = rankDigit(c, w), cw = m.w, ch = m.h;
      const best = { d: ranked[0][0], sc: ranked[0][1] }, second = ranked[1][1];
      // 「1」は細いので、少しの太さの違いで点が下がる。はばが高さの半分もない数字は「1」だけなので、次点と差があれば確かとみなす
      if (best.d === '1' && cw < ch * 0.5 && best.sc >= 0.7 && best.sc - second >= 0.08) best.sc = Math.max(best.sc, 0.85);
      if (c.split && (best.sc < 0.72 || best.sc - second < 0.015)) continue; // 分けた数字は、はっきりしなければ使わない
      digits += best.d; minScore = Math.min(minScore, best.sc); minMargin = Math.min(minMargin, best.sc - second); each.push({ d: best.d, sc: best.sc, mg: best.sc - second, x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, m, rank: ranked });
    }
    return digits ? { digits, score: minScore, margin: minMargin, each } : null;
  }

  /* ---------- 入数 ----------
     右下の欄を広めに切り出し、左右の縦線を見つけてその中だけを読む。
     数字が切れている・欠けているおそれがあるときは、読めた分だけで決めずに why を返す（数えない）。 */
  const QX = 0.765, QW = 0.235, QY = 0.75, QH = 0.25;
  function readQty(crop) {
    const raw = binarize(crop), { w, h, b } = raw, U = u => Math.round((u - QX) / QW * w);
    // 縦線：となりの列も合わせて、黒が欄の高さ近くまで続く所（数字の高さでは届かない長さ）
    const rule = new Uint8Array(w);
    for (let x = 1; x < w - 1; x++) { let run = 0, top = 0; for (let y = 0; y < h; y++) { const i = y * w + x; if (b[i] || b[i - 1] || b[i + 1]) { if (++run > top) top = run; } else run = 0; } rule[x] = top > h * 0.44 ? 1 : 0; }
    // 欄の左右の線の組（幅はラベルの約10％）を右から順に試す。ラベルの外枠が少しずれて分かっていても、線を基準に読める
    const lines = []; for (let x = 1; x < w - 1; x++) if (rule[x]) { const l = lines[lines.length - 1]; if (l && x - l[1] < w * 0.02) l[1] = x; else lines.push([x, x]); }
    const pairs = [];
    for (let j = lines.length - 1; j > 0; j--) for (let i = j - 1; i >= 0; i--) { const u = (lines[j][0] - lines[i][1]) / w * QW; if (u > 0.075 && u < 0.125 && lines[j][0] > U(0.875) && lines[i][1] > U(0.79)) pairs.push([lines[i][1], lines[j][0]]); }
    for (const [l, r] of pairs) { const q = readCell(crop, raw, l, r, U, true); if (q.digits) return q; }
    // 組で見つからないときは、決まった場所のあたりで片方ずつ探す
    let xl = -1, xr = -1;
    for (let x = U(0.825); x < U(0.885); x++) if (rule[x]) xl = x;
    for (let x = w - 2; x > U(0.915); x--) if (rule[x]) xr = x;
    return readCell(crop, raw, xl, xr, U, false);
  }
  // 左の線 xl と右の線 xr（見えなければ -1）のあいだを読む
  function readCell(crop, raw, xl, xr, U, pair) {
    const { w, h } = raw;
    const x0 = xl >= 0 ? xl + 2 : 0, x1 = xr >= 0 ? xr - 1 : w, cell = sliceCols(raw, x0, x1), ink = trimEdges(cell);
    const r = readInk(ink, 0.12, 160); if (!r) return { why: 'none', rule: xl >= 0 };
    // 左の線が見えていれば、欄の中の数字はぜんぶ1つの数。見えないときだけ、「入数」の字を混ぜないよう右端からすき間の小さい並びをとる
    // （「1」は細くて左右にすき間ができるので、数字1つ分のはばまでは続いているとみなす）
    const e = r.each, hh = Math.max(...e.map(c => c.y1 - c.y0 + 1)), dw = hh * 0.6; let k = e.length - 1;
    while (k > 0 && (xl >= 0 || e[k].x0 - e[k - 1].x1 < dw)) k--;
    const use = e.slice(k), first = use[0], last = use[use.length - 1];
    const res = { digits: use.map(c => c.d).join(''), score: Math.min(...use.map(c => c.sc)), margin: Math.min(...use.map(c => c.mg)), rule: xl >= 0, ink: null };
    res.ink = { w: cell.w, h, b: ink.b.slice() };
    for (let y = 0; y < h; y++) for (let x = 0; x < cell.w; x++) if (x < first.x0 - 3 || x > last.x1 + 3) res.ink.b[y * cell.w + x] = 0;
    // 数字のすぐ左・すぐ右に、読まれなかった黒が残っていないか
    const y0 = Math.min(...use.map(c => c.y0)), y1 = Math.max(...use.map(c => c.y1)), H = y1 - y0 + 1;
    const dirty = (a, z) => { let n = 0; for (let y = y0; y <= y1; y++) for (let x = Math.max(0, Math.round(a)); x < Math.min(cell.w, Math.round(z)); x++) n += cell.b[y * cell.w + x]; return n > H * dw * 0.05; };
    const edge = Math.max(2, h * 0.02);  // 縦線のにじみは数えない
    if (first.x0 < dw * 0.12 && xl < 0) res.why = 'cut';
    else if (dirty(xl >= 0 ? edge : first.x0 - dw, first.x0 - 2)) res.why = 'left';
    else if (dirty(last.x1 + 3, Math.min(xr >= 0 ? cell.w - edge : cell.w, last.x1 + dw * 0.6))) res.why = 'right';
    else if (use.some(c => c.y1 - c.y0 + 1 < hh * 0.8) || hh < h * 0.14 || hh > h * 0.5) res.why = 'size';
    // 入数は右づめの印字。右にあきがあれば、右の桁が光などで消えている
    else if (pair ? cell.w - last.x1 > (U(0.05) - U(0)) : last.x1 + x0 < U(0.9)) res.why = 'short';
    else if (glare(grayOf(crop), w, x0, cell, first, last, y0, y1, dw)) res.why = 'glare';
    return res;
  }

  // 数字の横が、欄のほかの所の紙より白く光っていないか（透明テープなどの反射で、数字が丸ごと消えることがある）
  function glare(g, w, x0, cell, first, last, y0, y1, dw) {
    const paper = []; for (let y = 0; y < cell.h; y += 3) for (let x = 4; x < cell.w - 4; x += 3) { const i = y * cell.w + x; if (!cell.b[i] && !cell.b[i - 4] && !cell.b[i + 4] && !(y > 3 && cell.b[i - 4 * cell.w]) && !(y < cell.h - 4 && cell.b[i + 4 * cell.w])) paper.push(g[y * w + x0 + x]); }
    if (paper.length < 50) return false;
    paper.sort((a, b) => a - b); const p = paper[Math.floor(paper.length * 0.4)], over = p + Math.max(7, (255 - p) * 0.35);
    if (over > 253) return false;   // 紙全体が白く飛んでいるときは区別できない
    const lit = (a, z) => { let run = 0; for (let x = Math.max(3, Math.round(a)); x < Math.min(cell.w - 3, Math.round(z)); x++) { let n = 0; for (let y = y0; y <= y1; y++) n += g[y * w + x0 + x]; if (n / (y1 - y0 + 1) > over) { if (++run >= dw * 0.15) return true; } else run = 0; } return false; };
    return lit(first.x0 - dw * 2.4, first.x0 - 1) || lit(last.x1 + 1, last.x1 + dw * 1.2);
  }


  // 型の中の四角い場所を、遠近も直して切り出した白黒の濃さ（H＝枠の高さを何画素にするか）
  function warpGray(src, F, u0, u1, v0, v1, H) {
    const w = Math.round((u1 - u0) * H * FORM.ratio), h = Math.round((v1 - v0) * H), c = [F(u0, v0), F(u1, v0), F(u1, v1), F(u0, v1)];
    const ax = Math.max(0, Math.floor(Math.min(...c.map(p => p[0]))) - 1), ay = Math.max(0, Math.floor(Math.min(...c.map(p => p[1]))) - 1), bx = Math.min(src.width, Math.ceil(Math.max(...c.map(p => p[0]))) + 2), by = Math.min(src.height, Math.ceil(Math.max(...c.map(p => p[1]))) + 2);
    if (bx - ax < 8 || by - ay < 8) return null;
    const d = src.getContext('2d', { willReadFrequently: true }).getImageData(ax, ay, bx - ax, by - ay).data, W = bx - ax, hh = by - ay, s = new Uint8ClampedArray(W * hh);
    for (let i = 0, j = 0; j < s.length; i += 4, j++) s[j] = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    const im = { g: s, w: W, h: hh }, g = new Uint8ClampedArray(w * h); let out = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const q = F(u0 + (x + 0.5) / w * (u1 - u0), v0 + (y + 0.5) / h * (v1 - v0)), v = px(im, q[0] - ax, q[1] - ay); if (v < 0) out++; g[y * w + x] = v < 0 ? 0 : v; }
    return { g, w, h, out: out / g.length, X: u => (u - u0) / (u1 - u0) * w, Y: v => (v - v0) / (v1 - v0) * h };
  }
  const cut = (c, t) => { const b = new Uint8Array(c.g.length); for (let i = 0; i < b.length; i++) b[i] = c.g[i] <= t ? 1 : 0; return { w: c.w, h: c.h, b }; };
  // 上の段（受注番号と行番号の黒四角）
  function formTop(src, F) {
    const c = warpGray(src, F, -0.01, 0.45, -0.02, 0.115, 1163); if (!c) return null;
    const bin = cut(c, otsu(c.g)), { w, h, b } = bin;
    // 段のまん中から上下へ、罫線（黒が横に続く行）に当たるまで
    const cols = []; for (let x = Math.round(c.X(0.02)); x < c.X(0.27); x += 2) cols.push(x); for (let x = Math.round(c.X(0.395)); x < w; x += 2) cols.push(x);
    const dark = y => { let n = 0; for (const x of cols) n += b[y * w + x]; return n / cols.length > 0.5; };
    let y0 = Math.round(c.Y(0.044)), y1 = y0; while (y0 > 0 && !dark(y0)) y0--; while (y1 < h - 1 && !dark(y1)) y1++;
    if (y1 - y0 < h * 0.35 || y1 - y0 > h * 0.8) return { c };
    const tb = sliceRows(bin, y0 + 2, y1 - 1), H = tb.h, m = Math.max(2, Math.round(H * 0.08));
    // 黒四角：数字の上下のふちが黒い列の続き。白い縦すじ（印刷のかすれ）で切れていてもつなぐ
    const full = x => { let n = 0; for (let y = 0; y < m; y++) n += tb.b[y * w + x] + tb.b[(H - 1 - y) * w + x]; return n >= m * 1.6; };
    const runs = []; for (let x = Math.round(c.X(0.24)); x < c.X(0.43); x++) if (full(x)) { const l = runs[runs.length - 1]; if (l && x - l[1] <= w * 0.02) l[1] = x + 1; else runs.push([x, x + 1]); }
    const U = (x) => x / w * 0.46, box = runs.find(r => U(r[1] - r[0]) > 0.055 && U(r[1] - r[0]) < 0.1 && Math.abs((r[0] + r[1]) / 2 - c.X(0.33)) < w * 0.07) || null;
    if (!box) return { c, tb };
    // 受注番号の所は、そこだけの明るさで白黒に分け直す（片側だけ光ったりぼけたりしていても読めるように）
    const left = Math.max(0, Math.round(c.X(0.006))), oa = Math.round(c.X(0.02)), ob = box[0] - 4, part = new Uint8ClampedArray((ob - oa) * H);
    for (let y = 0; y < H; y++) for (let x = oa; x < ob; x++) part[y * (ob - oa) + x - oa] = c.g[(y0 + 2 + y) * w + x];
    // 黒四角の中も、そこだけの明るさで分け直す。mode＝白い縦すじが数字にかかった所の埋め方、bias＝白黒の境目のずらし
    const wb = box[1] - box[0], pb = new Uint8ClampedArray(wb * H); for (let y = 0; y < H; y++) for (let x = 0; x < wb; x++) pb[y * wb + x] = c.g[(y0 + 2 + y) * w + box[0] + x];
    const tq = otsu(pb); let streak = 0;
    const boxBin = (bias, either) => {
      const o = { w, h: H, b: tb.b.slice() }, B = o.b; streak = 0;
      for (let y = 0; y < H; y++) for (let x = box[0]; x < box[1]; x++) B[y * w + x] = c.g[(y0 + 2 + y) * w + x] <= tq + bias ? 1 : 0;
      const fl = x => { let n = 0; for (let y = 0; y < m; y++) n += B[y * w + x] + B[(H - 1 - y) * w + x]; return n >= m * 1.6; };
      // 上下のふちまで白い細い列＝印刷のすじ。左右の色から埋め直す
      const ss = []; for (let x = box[0] + 1; x < box[1] - 1;) { if (fl(x)) { x++; continue; } let e = x; while (e < box[1] - 1 && !fl(e)) e++; if (e - x <= w * 0.012) ss.push([x, e]); x = e; }
      for (const [x, e] of ss) { streak += e - x; for (let y = 0; y < H; y++) { const l = B[y * w + x - 1], r = B[y * w + e], v = either ? (l && r ? 1 : 0) : (l || r ? 1 : 0); for (let k = x; k < e; k++) B[y * w + k] = v; } }
      return o;
    };
    const fixed = { w, h: H, b: tb.b.slice() };
    const t = otsu(part); for (let y = 0; y < H; y++) for (let x = left; x < box[0]; x++) fixed.b[y * w + x] = c.g[(y0 + 2 + y) * w + x] <= t ? 1 : 0;
    return { c, tb: fixed, box, boxBin, left, get streak() { return streak; } };
  }
  // 右下の入数の欄。欄の四辺を見つけて、その中にあるものをそのまま読む
  function formQty(src, F, right, bias = 0) {
    const c = warpGray(src, F, 0.83, 1.02, 0.79, 1.025, 1000); if (!c) return { why: 'none' };
    const raw = cut(c, otsu(c.g) + bias), { w, h, b } = raw, ya = Math.round(c.Y(0.85)), yb = Math.round(c.Y(0.975));
    const colDark = x => { let n = 0; for (let y = ya; y < yb; y++) { const i = y * w + x; if (b[i] || b[i - 1] || b[i + 1]) n++; } return n / (yb - ya) > 0.72; };
    const near = (from, to, step, f) => { for (let x = Math.round(from); step > 0 ? x < to : x > to; x += step) if (f(x)) { let e = x; while (f(e + step) && Math.abs(e - x) < w * 0.08) e += step; return e; } return -1; };
    // 左の縦線：型の位置のまわり。右の縦線：左の線から数字2つ分より右で、最初に出てくる線
    let xl = -1; for (const d of [0.012, 0.03]) { if (xl < 0) xl = near(Math.max(2, c.X(0.8646 - d)), c.X(0.8646 + d), 1, colDark); }
    const lx = xl >= 0 ? xl : c.X(0.8646); let xr = -1; for (let x = Math.round(lx + (c.X(0.08) - c.X(0))); x < w - 2; x++) if (colDark(x)) { xr = x; break; }
    if (xr >= 0 && Math.abs(xr - c.X(right)) > c.X(0.035) - c.X(0)) xr = -1;
    const ca = Math.round(lx) + 4, cb = Math.round(xr >= 0 ? xr : c.X(right)) - 3, rowDark = y => { let n = 0; for (let x = ca; x < cb; x++) { const i = y * w + x; if (b[i]) n++; } return n / (cb - ca) > 0.6; };
    let yt = -1, yd = -1; for (let y = Math.round(c.Y(0.8)); y < c.Y(0.85); y++) if (rowDark(y)) yt = y; for (let y = Math.round(c.Y(1.02)) - 1; y > c.Y(0.96); y--) if (rowDark(y)) yd = y;
    const ra = Math.round(yt >= 0 ? yt : c.Y(0.824)) + 3, rb = Math.round(yd >= 0 ? yd : c.Y(1)) - 2, cw = cb - ca, ch = rb - ra, cell = { w: cw, h: ch, b: new Uint8Array(cw * ch) }, g = new Uint8ClampedArray(cw * ch);
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) { cell.b[y * cw + x] = b[(ra + y) * w + ca + x]; g[y * cw + x] = c.g[(ra + y) * w + ca + x]; }
    const sides = (xl >= 0) + (xr >= 0) + (yt >= 0) + (yd >= 0), base = { rule: xl >= 0, sides, c, cell };
    const ink = trimEdges(cell), r = readInk(ink, 0.14, 160); if (!r) return { why: 'none', ...base };
    const e = r.each, first = e[0], last = e[e.length - 1], y0 = Math.min(...e.map(d => d.y0)), y1 = Math.max(...e.map(d => d.y1)), hh = y1 - y0 + 1, dw = hh * 0.6, one = c.X(1) - c.X(0);
    const res = { digits: r.digits, score: r.score, margin: r.margin, ink, ...base, gap: (cw - last.x1) / one, hr: hh / ch, cy: (y0 + y1) / 2 / ch };
    // 欄の中に、数字として読まなかった黒が残っていないか
    let rest = 0; for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) if (ink.b[y * cw + x] && !e.some(d => x >= d.x0 - 3 && x <= d.x1 + 3 && y >= d.y0 - 3 && y <= d.y1 + 3)) rest++;
    // 欄の端につながった黒（指や影）が、数字の横にかぶっていないか。縦線のにじみは数えない
    const eg = Math.max(3, cw * 0.05), over = (a, z) => { let n = 0; for (let y = y0; y <= y1; y++) for (let x = Math.round(a); x < z; x++) n += cell.b[y * cw + x]; return n > hh * dw * 0.06; };
    if (over(eg, first.x0 - 2) || over(last.x1 + 3, cw - eg)) rest = 1e9;
    if (xl < 0 && xr < 0) res.why = 'cut';
    else if (rest > hh * dw * 0.06 || r.digits[0] === '0') res.why = 'left';   // 0で始まる入数はない＝左の桁が消えている
    else if (e.some(d => d.y1 - d.y0 + 1 < hh * 0.8) || res.hr < 0.2 || res.hr > 0.48 || res.cy < 0.25 || res.cy > 0.65) res.why = 'size';
    // 入数は右づめ。右の線とのあいだに数字1つ分のあきがあれば、右の桁が光などで消えている
    else if (res.gap > 0.037 || res.gap < 0.004) res.why = 'short';
    else if (glare(g, cw, 0, cell, first, last, y0, y1, dw)) res.why = 'glare';
    return res;
  }
  // 型合わせ：罫線から見当 → 紙の四隅から見当 の順に試し、罫線が十分のったものを使う
  function findForm(src, quads) {
    const im = smallGray(src); let best = null;
    const go = p => { const f = fitForm(im, p); if (f && (!best || f.fit > best.fit)) best = f; return best && best.fit >= 0.75; };
    if (!guessByRules(im).some(go)) quads().slice(0, 3).some(q => go(guessByPaper(q.p.map(z => z.map(v => v * im.s)))));
    return best && best.fit >= 0.7 ? { p: best.p.map(z => z.map(v => v / im.s)), fit: best.fit, right: best.right } : null;
  }

  // 文字読み取りの部品は、使い続けるとメモリが増えるので、150回ごとに新しいものに替える。
  // 替えるあいだ読み取りが止まらないよう、裏で用意しておいて、できたら次の読み取りの前に入れ替える
  let uses = 0, making = false, spare = null;
  async function ocrDigits(canvas) {
    if (spare) { const old = worker; worker = spare; spare = null; uses = 0; old.terminate().catch(() => {}); }
    const { data } = await worker.recognize(canvas);
    if (++uses >= 150 && !making && !spare) { making = true; makeWorker().then(w => { spare = w; }, () => { uses = 100; }).finally(() => { making = false; }); }
    return (data.text || '').replace(/\s+/g, '');
  }

  // 1枚の画像（canvas）からラベルを読む
  async function readLabel(src, debug, opts) {
    try { return await readLabelInner(src, debug, opts || {}); }
    finally { freeAll(debug ? keepForDebug : null); keepForDebug = null; }
  }
  let keepForDebug = null;
  async function readLabelInner(src, debug, opts) {
    await init();
    let qz = null; const quadsOf = () => qz || (qz = findQuads(src));
    const f = opts.noForm ? null : findForm(src, quadsOf);
    if (f) { const r = await readByForm(src, f, debug, opts); if (r) return r; }
    return readByPaper(src, quadsOf(), debug, opts);
  }
  // 型が合ったラベルを読む
  async function readByForm(src, f, debug, opts) {
    const F = mapper(f), T = formTop(src, F); if (!T || !T.box) return null;
    const soft = softOf(T.c.g, T.c.w, T.c.h);
    if (opts.maxSoft && soft > opts.maxSoft) return { blur: true, soft, quad: true };
    const { tb, box, left } = T; let order = null, line = null, lineScore = 0, qty = null, rawOrder = '', shapeOrder = '';
    const os = readOrder(sliceCols(tb, left, box[0])); if (os) shapeOrder = os.digits;
    if (!(opts.known && opts.known.has(shapeOrder)) || (opts.twins && opts.twins.has(shapeOrder))) {
      rawOrder = await ocrDigits(binToCanvas(tb, left, box[0]));
      const m = rawOrder.match(/\d{9}/); if (m) order = m[0];
    }
    // 行番号：はっきり読めなければ、白黒の境目やすじの埋め方を変えて読み直す。
    // どれか1つでも、それなりの形で違う数字に読めたら決めない（5と6など、すじ1本で変わる数字があるため）
    let ld = readBoxDigits(T.boxBin(0, false), box); const okL = r => r && r.score >= 0.78 && !(T.streak > 0 && r.each.some(c => c.d === '7' && c.rank[1][0] === '1' && c.mg < 0.15)) && r.clear && r.shapeOk && !r.lost && r.off < 0.07;
    { const all = [ld]; if (T.streak > 0) all.push(readBoxDigits(T.boxBin(0, true), box));
      if (!okL(ld)) all.push(readBoxDigits(T.boxBin(18, false), box), readBoxDigits(T.boxBin(-18, false), box));
      const g = all.find(okL); ld = g && g.digits[0] !== '0' && all.every(r => !r || r.score < 0.72 || r.digits === g.digits) ? g : null; }
    if (okL(ld)) { line = Number(ld.digits); lineScore = ld.score; }
    // 入数も同じ
    const okQ = r => r.digits && !r.why && r.score >= 0.82 && r.margin >= 0.03;
    let q = formQty(src, F, f.right);
    if (!okQ(q)) { const all = [q, ...[-22, 18].map(b => formQty(src, F, f.right, b))], g = all.find(okQ); if (g && all.every(r => !r.digits || r.score < 0.72 || r.digits === g.digits)) q = g; }
    const sure = q.digits && q.score >= 0.82 && q.margin >= 0.03; let rawQty = '';
    if (q.digits && !q.why && !sure) rawQty = await ocrDigits(binToCanvas(q.ink));
    const mq = rawQty.replace(/-/g, '').match(/\d{1,4}/);
    if (q.digits && !q.why && (sure || (mq && q.score > 0.72 && q.digits === mq[0]))) qty = Number(q.digits);
    if (debug) debug({ form: f, T, ld, q, soft, rawOrder, shapeOrder, rawQty });
    return { order, orderDigits: rawOrder.replace(/\D/g, ''), shapeOrder, line, qty, lineScore, soft, quad: true, form: f.fit, qtyWhy: q.why || null };
  }
  // 型が合わなかったときの読み方（紙の端を手がかりにする）
  async function readByPaper(src, quads, debug, opts) {
    const lb = quads.length ? null : findLabelBox(src);
    // 上段（受注番号と黒四角）：ラベル上部を広めに切り出し、上下の太い罫線にはさまれた帯を探す
    const topOf = quad => {
      const strip = cropLabel(src, quad, lb, 0, 0, 0.6, 0.26, 320), soft = softness(strip);
      if (opts.maxSoft && soft > opts.maxSoft) return { quad, soft, blur: true };
      const sb = binarize(strip), band = findTopBand(sb), tb = sliceRows(sb, band[0], band[1]), box = findBlackBox(tb), u = box ? (box[0] + box[1]) / 2 / tb.w * 0.6 : 0;
      return { quad, soft, tb, box, good: u > 0.29 && u < 0.46 };
    };
    // 四隅の候補のうち、行番号の黒四角が決まった場所にあるものを使う（ラベルの中の枠線などを外枠と間違えないため）
    let T = topOf(quads[0] || null), at = 0;
    for (let k = 1; k < quads.length && !T.good; k++) { const t = topOf(quads[k]); if (t.good || (T.blur && !t.blur)) { T = t; at = k; } }
    const { quad, soft, tb, box } = T;
    // ぶれたコマは読まずに次のコマを待つ（読み違いも、時間のかかる文字読み取りも減らせる）
    if (T.blur) return { blur: true, soft, quad: !!quad };
    let order = null, line = null, lineScore = 0, qty = null, rawOrder = '', rawQty = '', shapeOrder = '', rawLine = null;
    if (box) {
      const x0 = firstPaperCol(tb, box[0]);
      // まず数字の形で読む。データにある受注番号と一致すれば、重い文字読み取りは省く
      const os = readOrder(sliceCols(tb, x0, box[0]));
      if (os) shapeOrder = os.digits;
      // 似た番号（1桁違い）がデータにあるときは、形が一致しても文字読み取りでも確かめる
      if (!(opts.known && opts.known.has(shapeOrder)) || (opts.twins && opts.twins.has(shapeOrder))) {
        rawOrder = await ocrDigits(binToCanvas(tb, x0, box[0]));
        const m = rawOrder.match(/\d{9}/); if (m) order = m[0];
      }
      // 行番号は、形がはっきりして（次点と差がある）、穴の形も合い、四角のまん中にあるときだけ決める
      const ld = rawLine = readBoxDigits(tb, box); if (ld && ld.score >= 0.78 && ld.clear && ld.shapeOk && !ld.lost && ld.off < 0.07) { line = Number(ld.digits); lineScore = ld.score; }
    }
    const top = binToCanvas(tb);
    // 右下（入数）
    let q = cropLabel(src, quad, lb, QX, QY, QW, QH, 240), qs = readQty(q);
    // 入数の欄が見つからないのは、下の明るい物とつながって下の端を間違えているのかもしれない。上の段が合うほかの候補でも試す
    if (quad && T.good && (!qs.digits || qs.why)) for (let k = at + 1, n = 0; k < quads.length && n < 2; k++) {
      if (!topOf(quads[k]).good) continue; n++;
      const c = cropLabel(src, quads[k], lb, QX, QY, QW, QH, 240), r = readQty(c); if (r.digits && !r.why && r.rule) { q = c; qs = r; break; }
    }
    const sure = qs.digits && qs.score >= 0.82 && qs.margin >= 0.03;
    if (qs.digits && !qs.why && !sure) rawQty = await ocrDigits(binToCanvas(qs.ink));
    const mq = rawQty.replace(/-/g, '').match(/\d{1,4}/);
    // 数字の形がはっきり読めたか、文字読み取りと一致したときだけ入数とする。切れ・欠けのおそれがあれば使わない。
    // ラベルの四隅が分からなかったときは、欄の縦線が見えていること（＝左が切れていないこと）も条件にする
    if (qs.digits && !qs.why && (quad || qs.rule) && (sure || (mq && qs.score > 0.72 && qs.digits === mq[0]))) qty = Number(qs.digits);
    rawQty += ` / 形:${qs.digits ? qs.digits + '(' + qs.score.toFixed(2) + ',' + qs.margin.toFixed(2) + ')' : '-'}${qs.why ? '×' + qs.why : ''}`;
    if (debug) { keepForDebug = [top, q]; debug({ label: lb, quad, box, rawLine, rawOrder, shapeOrder, rawQty, top, q, soft }); }
    return { order, orderDigits: rawOrder.replace(/\D/g, ''), shapeOrder, line, qty, lineScore, soft, quad: !!quad, qtyWhy: qs.why || null };
  }
  // ぼけ・ぶれの大きさ：白から黒へ変わりきるまでの幅（画素）。くっきりしているほど小さい。
  // 手ぶれは向きがあるので、横と縦の両方で測って悪いほうをとる
  const softness = c => softOf(grayOf(c), c.width, c.height);
  function softOf(g, w, h) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < g.length; i += 3) hist[g[i]]++;
    const pct = (a, f) => { let n = 0; for (const v of a) n += v; let k = 0; for (let i = 0; i < 256; i++) { k += a[i]; if (k >= n * f) return i; } return 255; };
    const span = pct(hist, 0.9) - pct(hist, 0.03); if (span < 20) return 99;
    const dir = (o, sx, sy) => { const sl = new Uint32Array(256); let m = 0; for (let y = 2; y < h - 2; y += sy) for (let x = 2; x < w - 2; x += sx) { const i = y * w + x, d = Math.abs(g[i + o] - g[i - o]); if (d > 12) { sl[d]++; m++; } } return m < 50 ? 99 : span * 4 / Math.max(1, pct(sl, 0.9)); };
    return Math.max(dir(2, 1, 3), dir(2 * w, 3, 1));
  }
  // 行ごとの黒の割合から、横の太い罫線を見つけ、いちばん上の段（罫線と罫線のあいだ）を返す
  function findTopBand(bin) {
    const { w, h, b } = bin, rule = [];
    for (let y = 0; y < h; y++) { let n = 0; for (let x = 0; x < w; x++) n += b[y * w + x]; rule.push(n / w > 0.5); }
    const lines = []; let s = -1;
    for (let y = 0; y <= h; y++) { const r = y < h && rule[y]; if (r && s < 0) s = y; if (!r && s >= 0) { lines.push([s, y]); s = -1; } }
    // 罫線どうしの間で、高さがほどよい最初の帯（ラベル高さの5〜15％ ≒ この帯の20〜60％）
    for (let i = 0; i < lines.length - 1; i++) {
      const top = lines[i][1], bot = lines[i + 1][0], hh = bot - top;
      if (hh > h * 0.18 && hh < h * 0.62) return [top + 1, bot - 1];
    }
    // 見つからなければ、上から15％〜55％あたり
    return [Math.round(h * 0.08), Math.round(h * 0.52)];
  }
  function sliceCols(bin, x0, x1) { const w = Math.max(1, x1 - x0), h = bin.h, b = new Uint8Array(w * h); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) b[y * w + x] = bin.b[y * bin.w + x0 + x]; return { w, h, b }; }
  function sliceRows(bin, y0, y1) { const { w } = bin, h = Math.max(1, y1 - y0); return { w, h, b: bin.b.slice(y0 * w, (y0 + h) * w) }; }
  // 左端のダンボールなど（ほぼ黒い列）を飛ばして、紙の部分が始まる列
  function firstPaperCol(bin, limit) {
    const { w, h, b } = bin;
    for (let x = 0; x < limit; x++) { let n = 0; for (let y = 0; y < h; y++) n += b[y * w + x]; if (n / h < 0.3) return x; }
    return 0;
  }
  function trimEdges(bin) {
    const { w, h } = bin, b = bin.b.slice();
    // 縁に触れている黒（罫線）を消す
    const stack = [];
    for (let x = 0; x < w; x++) { stack.push(x, (h - 1) * w + x); }
    for (let y = 0; y < h; y++) { stack.push(y * w, y * w + w - 1); }
    while (stack.length) { const p = stack.pop(); if (p < 0 || p >= w * h || !b[p]) continue; b[p] = 0; const x = p % w; if (x > 0) stack.push(p - 1); if (x < w - 1) stack.push(p + 1); stack.push(p - w, p + w); }
    return { w, h, b };
  }

  /* ---------- 添付用シート（バーコード） ----------
     シートの右下に「受注番号 ― 行番号」の印字と、その下に Code39 のバーコード（受注番号9桁＋2桁）がある。
     バーコードの場所を探してそこだけ読み、真上の印字（行番号）も読む。
     作業完了報告つきの指図書は、右下のバーコードが18桁（受注番号9桁＋2桁＋ほかの7桁）。頭の11桁だけを使う。
     同じ紙に「受注番号だけ（9桁）」のバーコードなどもあるので、形の合うものを優先して選ぶ。 */
  const SHEET = /^(\d{9})(\d{2})(\d{7})?$/;
  let ZR = null;
  function zxReader() {
    if (ZR || typeof ZXing === 'undefined') return ZR;
    const hints = new Map();
    hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [ZXing.BarcodeFormat.CODE_39]);
    hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
    ZR = new ZXing.MultiFormatReader(); ZR.setHints(hints); return ZR;
  }
  // 縦じま（横方向に明暗がよく変わり、縦方向には変わらない所）が固まっている場所を探す
  function findBarcodes(src) {
    const s = Math.min(1, 1400 / src.width), w = Math.round(src.width * s), h = Math.round(src.height * s);
    const c = mk(w, h); c.getContext('2d').drawImage(src, 0, 0, w, h);
    const g = grayOf(c), C = 8, cw = Math.floor(w / C), ch = Math.floor(h / C);
    if (cw < 4 || ch < 2) return [];
    const gx = new Float32Array(cw * ch), gy = new Float32Array(cw * ch);
    for (let y = 1; y < ch * C - 1; y += 2) { const row = ((y / C) | 0) * cw;
      for (let x = 1; x < cw * C - 1; x++) { const k = row + ((x / C) | 0), p = y * w + x;
        gx[k] += Math.abs(g[p + 1] - g[p - 1]); gy[k] += Math.abs(g[p + w] - g[p - w]); } }
    const n = C * C / 2, m = new Uint8Array(cw * ch);
    for (let k = 0; k < m.length; k++) { const ax = gx[k] / n, ay = gy[k] / n; m[k] = ax > 30 && ax > ay * 2.5 ? 1 : 0; }
    // 太いバーで穴があくので、横に2マスまでつなぐ
    const mm = m.slice();
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) if (!m[y * cw + x]) {
      let l = 0, r = 0; for (let d = 1; d <= 2; d++) { if (x - d >= 0 && m[y * cw + x - d]) l = 1; if (x + d < cw && m[y * cw + x + d]) r = 1; }
      if (l && r) mm[y * cw + x] = 1;
    }
    const seen = new Uint8Array(cw * ch), out = [];
    for (let i = 0; i < cw * ch; i++) {
      if (seen[i] || !mm[i]) continue;
      const q = [i]; seen[i] = 1; let cnt = 0, x0 = cw, y0 = ch, x1 = 0, y1 = 0;
      while (q.length) {
        const p = q.pop(), x = p % cw, y = (p / cw) | 0; cnt++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (const nb of [p - 1, p + 1, p - cw, p + cw]) {
          if (nb < 0 || nb >= cw * ch || seen[nb] || !mm[nb]) continue;
          if ((nb === p - 1 && x === 0) || (nb === p + 1 && x === cw - 1)) continue;
          seen[nb] = 1; q.push(nb);
        }
      }
      let bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (bw >= 20 && !(bw >= bh * 2.5 && cnt >= bw * bh * 0.4)) {
        // テープや枠線とつながって形がくずれたとき：横に長く続く段だけを取り出す
        const rows = []; for (let y = y0; y <= y1; y++) { let a = -1, best = [0, 0]; for (let x = x0; x <= x1 + 1; x++) { const on = x <= x1 && mm[y * cw + x]; if (on && a < 0) a = x; if (!on && a >= 0) { if (x - a > best[0]) best = [x - a, a]; a = -1; } } rows.push(best); }
        let top = -1, pick = null;
        for (let j = 0; j <= rows.length; j++) { const on = j < rows.length && rows[j][0] >= 20; if (on && top < 0) top = j;
          if (!on && top >= 0) { if (!pick || j - top > pick[1] - pick[0]) pick = [top, j]; top = -1; } }
        if (pick) { const part = rows.slice(pick[0], pick[1]), a = Math.min(...part.map(r => r[1])), b = Math.max(...part.map(r => r[1] + r[0]));
          x0 = a; bw = b - a; y0 += pick[0]; bh = pick[1] - pick[0]; cnt = part.reduce((n, r) => n + r[0], 0); }
      }
      if (bw >= 20 && bw >= bh * 2.5 && cnt >= bw * bh * 0.4) /* 幅160px以上（小さいものは文字の並び） */ out.push({ x: x0 * C / s, y: y0 * C / s, w: bw * C / s, h: bh * C / s, cnt });
    }
    return out.sort((a, b) => b.cnt - a.cnt).slice(0, 3);
  }
  function decodeAt(src, b) {
    const R = zxReader(); if (!R) return null;
    const mx = b.w * 0.3 + 16, my = b.h * 0.6 + 8;  // 斜めや端の取りこぼしに備えて広めに
    const sx = Math.max(0, b.x - mx), sy = Math.max(0, b.y - my), sw = Math.min(src.width - sx, b.w + 2 * mx), sh = Math.min(src.height - sy, b.h + 2 * my);
    // 細いバーは大きさによって読めないことがあるので、拡大して何通りか試す
    for (const up of [1, 2, 2.5]) {
      const k = Math.min(up * Math.max(1, 500 / sw), 2400 / sw), c = mk(sw * k, sh * k), ctx = c.getContext('2d');
      ctx.imageSmoothingQuality = 'high'; ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
      try { return R.decode(new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(new ZXing.HTMLCanvasElementLuminanceSource(c)))).getText(); }
      catch (e) {} finally { R.reset(); c.width = c.height = 0; }
    }
    return null;
  }
  // 余白がなくても読める Code39（数字だけ）の読み取り。バーコードのすぐ横にテープや枠線があると、上の部品では読めないため。
  // 数字はどれも「太い黒2本＋太いすき間1つ」なので、1文字の中で比べて決める。はっきりしない文字があればその線は捨てる。
  // 何本もの横線で読み、同じ答えが3本以上・次点の3倍以上そろったときだけ使う。
  const C39 = {};
  for (const [ch, p] of Object.entries({ 0: 'nnnwwnwnn', 1: 'wnnwnnnnw', 2: 'nnwwnnnnw', 3: 'wnwwnnnnn', 4: 'nnnwwnnnw', 5: 'wnnwwnnnn', 6: 'nnwwwnnnn', 7: 'nnnwnnwnw', 8: 'wnnwnnwnn', 9: 'nnwwnnwnn', '*': 'nwnnwnwnn' })) C39[p] = ch;
  // ぼやけた細い線をくっきりさせる（まわりの平均との差を強める）
  function sharpen(v, amount, r) {
    const n = v.length, acc = new Float32Array(n + 1), out = new Float32Array(n); for (let i = 0; i < n; i++) acc[i + 1] = acc[i] + v[i];
    for (let i = 0; i < n; i++) { const a = Math.max(0, i - r), b = Math.min(n, i + r + 1); out[i] = v[i] + amount * (v[i] - (acc[b] - acc[a]) / (b - a)); }
    return out;
  }
  function scanLine(v) {
    // 明るさの並び → 黒と白の境目（まわりの明るさに合わせた線で区切り、境目は小数で求める）
    const n = v.length, R = 22, edges = []; let on = false;
    const th = new Float32Array(n);
    for (let i = 0; i < n; i++) { let lo = 255, hi = 0; for (let j = Math.max(0, i - R); j <= Math.min(n - 1, i + R); j++) { if (v[j] < lo) lo = v[j]; if (v[j] > hi) hi = v[j]; } th[i] = hi - lo < 24 ? lo - 1 : (lo + hi) / 2; }
    for (let i = 0; i < n; i++) { const d = v[i] < th[i]; if (d !== on) { const a = i ? v[i - 1] - th[i - 1] : 1, b = v[i] - th[i]; edges.push(i - (a !== b ? Math.min(1, Math.max(0, b / (b - a))) : 0)); on = d; } }
    const w = []; for (let i = 1; i < edges.length; i++) w.push(edges[i] - edges[i - 1]);  // 0番目＝黒
    const charAt = k => {
      if (k + 9 > w.length) return null;
      const e = w.slice(k, k + 9), bars = [0, 2, 4, 6, 8].sort((a, b) => e[b] - e[a]), sp = [1, 3, 5, 7].sort((a, b) => e[b] - e[a]);
      if (e[bars[1]] < e[bars[2]] * 1.25 || e[sp[0]] < e[sp[1]] * 1.25) return null;
      const t = Array(9).fill('n'); t[bars[0]] = t[bars[1]] = t[sp[0]] = 'w';
      const ch = C39[t.join('')]; return ch ? { ch, w: e.reduce((a, b) => a + b, 0) } : null;
    };
    for (let k = 0; k + 9 <= w.length; k += 2) {
      const st = charAt(k); if (!st || st.ch !== '*') continue;
      let out = '', last = st.w;
      for (let j = k + 10; ; j += 10) {
        const c = charAt(j);
        if (!c || Math.abs(c.w - last) > last * 0.18 || w[j - 1] > c.w * 0.35) { out = ''; break; }
        if (c.ch === '*') break;
        out += c.ch; last = c.w;
      }
      if (out) return out;
    }
    return null;
  }
  const SHARP = [1.5, 4, 10];  // くっきりさせる強さ（弱い順に試す）
  function decodeLines(src, b) {
    const mx = 24, sx = Math.max(0, b.x - mx), sw = Math.min(src.width - sx, b.w + 2 * mx), sy = Math.max(0, b.y), sh = Math.min(src.height - sy, b.h);
    const k = Math.min(4, 1500 / sw), c = mk(sw * k, sh);  // 幅をいつも1500pxほどにそろえて、太さの見方を一定にする
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high'; ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
    const g = grayOf(c), W = c.width, H = c.height, votes = {};
    for (const tilt of [0, 0.02, -0.02, 0.04, -0.04, 0.065, -0.065]) {  // 傾き 0〜約4度
      for (let f = 0.12; f < 0.9; f += 0.08) {
        const v = new Float32Array(W);
        for (let x = 0; x < W; x++) { const y = f * H + (x - W / 2) / k * tilt; let sum = 0; for (let d = -2; d <= 2; d++) sum += g[Math.min(H - 1, Math.max(0, Math.round(y + d))) * W + x]; v[x] = sum / 5; }
        for (const a of SHARP) { const t = scanLine(sharpen(v, a, 4)); if (t) { votes[t] = (votes[t] || 0) + 1; break; } }
      }
      const top = Object.entries(votes).sort((x, y) => y[1] - x[1]);
      if (top[0] && top[0][1] >= 3 && top[0][1] >= 3 * (top[1] ? top[1][1] : 0)) return top[0][0];
    }
    return null;
  }
  // 1枚の画像から添付用シートを読む。バーコードが無ければ null
  // again＝前のコマで読めたバーコード。印字の行番号を読むのは時間がかかるので、2コマ続けて同じに読めたときだけにする
  async function readSheet(src, debug, again) {
    try { return await readSheetInner(src, debug, again); }
    finally { freeAll(debug ? keepForDebug : null); keepForDebug = null; }
  }
  async function readSheetInner(src, debug, again) {
    if (!zxReader()) return null;
    let code = null, box = null;
    for (const b of findBarcodes(src)) {
      const t = decodeAt(src, b) || decodeLines(src, b); if (!t) continue;
      const v = t.replace(/\*/g, '').trim(), ok = SHEET.test(v);
      if (ok || !code) { code = v; box = b; }
      if (ok) break;
    }
    if (!code) return null;
    const m = code.match(SHEET);
    const res = { code, order: m ? m[1] : null, suffix: m ? Number(m[2]) : null, printed: '', printedLine: null };
    if (!m) { res.orderOnly = /^\d{9}$/.test(code); return res; }
    if (m[3]) return res;  // 18桁の形は、真上に行番号の印字がない（行番号はバーコードで決める）
    if (again !== undefined && again !== code) return res;
    // バーコードの真上の印字「123456789 ― 3」を読む
    await init();
    const tx = Math.max(0, box.x - box.w * 0.1), ty = Math.max(0, box.y - box.h * 1.9), tw = Math.min(src.width - tx, box.w * 1.15), th = Math.max(4, box.y + box.h * 0.1 - ty);
    const tc = cropScaled(src, tx, ty, tw, th, 130), tb = trimEdges(binarize(tc));  // 枠線やバーコードの頭は消す
    // 数字の形で読む → だめなら文字読み取り。受注番号の部分はバーコードと照らし合わせ、その後ろを行番号とする
    const shape = readInk(tb, 0.3, 120);
    res.printed = shape ? shape.digits : '';
    res.printedLine = lineAfter(res.printed, res.order);
    if (res.printedLine == null) { res.printed = await ocrDigits(binToCanvas(tb)); res.printedLine = lineAfter(res.printed, res.order); }
    if (debug) { const top = binToCanvas(tb); keepForDebug = [top]; debug({ box, top }); }
    return res;
  }
  // 「123456789-3」「1234567893」などから、受注番号（1〜2桁の読み違いは許す）の後ろの行番号を取り出す
  function lineAfter(text, order) {
    const t = String(text || '').replace(/[^\d-]/g, '');
    const near = a => a.length >= 9 && lev(a, order) <= 2;
    const dash = t.lastIndexOf('-');
    if (dash > 0) { const head = t.slice(0, dash).replace(/-/g, ''), tail = t.slice(dash + 1); if (/^\d{1,2}$/.test(tail) && near(head)) return Number(tail) || null; }
    const d = t.replace(/-/g, '');
    // 桁が欠けた読みは使わない（後ろの数字を行番号と取り違えるため）
    for (const n of [9, 10]) { const tail = d.slice(n); if (d.length > n && tail.length <= 2 && near(d.slice(0, n))) return Number(tail) || null; }
    return null;
  }
  function lev(a, b) {
    const m = a.length, n = b.length, dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
    for (let j = 1; j <= n; j++) dp[0][j] = j;
    for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) dp[i][j] = Math.min(dp[i-1][j] + 1, dp[i][j-1] + 1, dp[i-1][j-1] + (a[i-1] === b[j-1] ? 0 : 1));
    return dp[m][n];
  }

  return { init, readLabel, readSheet, _dbg: { readInk, trimEdges, binarize, opening, findBarcodes, findQuads, cropLabel, readQty, fitForm, guessByRules, guessByPaper, smallGray, mapper, FORM, findForm, formTop, formQty, readBoxDigits } };
})();
