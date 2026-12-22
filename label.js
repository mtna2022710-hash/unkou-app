/* ラベル照合（運行アプリの「照合」画面のカメラ部分）
   梱包ラベルをカメラで読んで「受注番号−行番号」ごとに入数を数える。添付用シートはバーコードで「そろった」にする。
   対象の行・読み取りの記録・画面の更新は、運行アプリが LabelCheck.attach(ctx) で渡す。
   ctx: rows()＝全部の行 / current()＝今照合している行 / scans()＝読み取りの記録（配列） / save(変わった1件) / refresh()
        stats()＝添付用バーコードの学習用 / missMsg(r)＝対象にない荷物を読んだときの言い方 */
(() => {
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let ctx = null;
const rowsAll = () => ctx.rows();
const current = () => ctx.current();
const scans = () => ctx.scans();
const save = change => ctx.save(change);
// 記録を1件足す
function addScan(s) { scans().push(s); save({ add: s }); }
// 受注番号の一覧が変わったか（振り分け・CSV入れ替え）を見るための目印
const rowsKey = () => { const r = rowsAll(); return r.length + '|' + (r[0]?.order || '') + '|' + (r[r.length - 1]?.order || ''); };
// 添付用シートを読んだ行は「att:」付きで覚える（入数は足さない）
function tally() { const t = {}; for (const s of scans()) { const k = `${s.order}-${s.line}`; if (s.att) t['att:' + k] = 1; else t[k] = (t[k] || 0) + s.qty; } return t; }
const isAtt = (r, t) => !!t[`att:${r.order}-${r.line}`];
function stateOf(r, t) { if (isAtt(r, t)) return 'done'; const got = t[`${r.order}-${r.line}`] || 0; return got === 0 ? 'none' : got === r.qty ? 'done' : got > r.qty ? 'over' : 'part'; }

/* ---------- 照合 ---------- */
function judge(r) {
  // r = {order, line, qty}
  const list = current(), hit = list.find(x => x.order === r.order && x.line === r.line);
  if (hit) {
    const got = (tally()[`${r.order}-${r.line}`] || 0) + r.qty;
    return { ok: true, hit, got, over: got > hit.qty };
  }
  return { ok: false, msg: ctx.missMsg(r) };
}

/* ---------- 音 ---------- */
let AC = null;
function beep(ok) {
  try {
    AC ||= new (window.AudioContext || window.webkitAudioContext)();
    const tone = (f, at, d) => { const o = AC.createOscillator(), g = AC.createGain(); o.frequency.value = f; o.connect(g); g.connect(AC.destination); g.gain.setValueAtTime(0.25, AC.currentTime + at); g.gain.exponentialRampToValueAtTime(0.001, AC.currentTime + at + d); o.start(AC.currentTime + at); o.stop(AC.currentTime + at + d); };
    if (ok === 'part') { tone(880, 0, 0.16); } else if (ok) { tone(1320, 0, 0.1); tone(1760, 0.12, 0.14); } else { tone(330, 0, 0.18); tone(330, 0.22, 0.18); }
  } catch (e) {}
}
function flash(kind) { const f = $('flash'); f.className = 'flash ' + kind; setTimeout(() => f.className = 'flash', 350); }

/* ---------- カメラ ---------- */
let lastT = -1, lastTAt = Date.now(), lastBad = null, lastW = 0, stream = null, running = false, pending = null, stable = 0, lastKey = null, emptyCount = 0, partial = 0;
// 時刻の目印：pendAt＝同じ読みが始まった時 / stableAt＝最後に数えた一致 / seenAt＝読み取り済みのラベルを最後に読めた時
//             goneAt＝ラベルが画面から消えた時 / partAt＝入数だけ読めない状態が始まった時 / blurAt＝ぶれ始めた時
let pendAt = 0, stableAt = 0, seenAt = 0, goneAt = 0, partAt = 0, partKey = null, blurAt = 0, softCam = false, readT = -1, readAt = 0;
const HINT = '添付用は、バーコードを枠の中に';
function resetRead() { pending = null; stable = 0; partial = 0; partKey = null; blurAt = 0; goneAt = 0; }
async function openScan() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'ambient'; } catch (e) {}
  try { AC ||= new (window.AudioContext || window.webkitAudioContext)(); AC.resume(); } catch (e) {}
  $('scan').hidden = false; $('result').hidden = true; delete $('result').dataset.sticky; delete $('result').dataset.code; undoing = false; sheetPend = null; lastBad = null; setHint('カメラを起動しています…'); restarts = 0;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560 }, height: { ideal: 1440 } }, audio: false });
  } catch (e) { setHint('カメラを使えませんでした。設定でカメラを許可してください'); return; }
  const v = $('video'); v.srcObject = stream;
  await v.play().catch(() => {}); startDraw(); lastTAt = Date.now();
  setHint('読み取りの準備をしています…（初回は少し時間がかかります）');
  await LabelOCR.init();
  setHint(HINT); updateCount();
  running = true; resetRead(); softCam = false; lastKey = null; emptyCount = 0; loop();
}
function closeScan() { running = false; undoing = false; delete $('result').dataset.sticky; delete $('result').dataset.code; if (stream) stream.getTracks().forEach(t => t.stop()); stream = null; $('scan').hidden = true; ctx.refresh(); }
function setHint(t) { $('hint').textContent = t; }
// 結果の箱は「いま写っている物」の分だけを緑や黄色で出す。紙やラベルが変わった・外れたら「1つ前に読んだ分」と灰色にする。
// 前の「そろった」が出たままだと、次の紙も読めたように見えて、リストでは未完了になるため
let resAt = 0;   // 出している結果の物を、最後に読めた時
function seen() { resAt = Date.now(); $('result').classList.remove('old'); }
function setOld() {
  const el = $('result');
  if (el.hidden || el.dataset.sticky || el.classList.contains('old') || !/\b(ok|warn)\b/.test(el.className)) return;
  el.classList.add('old'); $('guide').classList.remove('hit'); setHint('まだ読めていません。次の分を枠の中に');
}

function updateCount() { const t = tally(), list = current(); $('scan-count').textContent = `${list.filter(r => stateOf(r, t) === 'done').length} / ${list.length}行`; }

// 映像はSafariに映させず、アプリが1コマずつ画面の板（canvas）に描く。
// iPhoneのSafariは、たまに映像を枠の中で小さく描いて、黒い帯や歪みが出るため。
// 読み取る場所も同じ計算で決めるので、見えている枠＝読む場所になる。
let restarts = 0, drawing = false, vctx = null, fps = 0, fpsN = 0, fpsAt = 0, lastDrawT = -1, lastDrawAt = 0;
const vidInfo = () => { const v = $('video'); return `映像 ${v.videoWidth}x${v.videoHeight}・描画 ${fps}コマ/秒・再起動${restarts}`; };
// 映像を画面いっぱい（はみ出す分は切る）に置いたときの、大きさとずれ
function coverMap() {
  const v = $('video'), vw = v.videoWidth, vh = v.videoHeight, sc = $('scan');
  const W = sc.clientWidth || window.innerWidth, H = sc.clientHeight || window.innerHeight;
  if (!vw || !vh || !W || !H) return null;
  const s = Math.max(W / vw, H / vh);
  return { v, vw, vh, W, H, s, ox: (W - vw * s) / 2, oy: (H - vh * s) / 2 };
}
function drawFrame(now) {
  if ($('scan').hidden) { drawing = false; return; }
  requestAnimationFrame(drawFrame);
  const m = coverMap(), v = $('video');
  if (!m || v.readyState < 2) return;
  /* 多くても1秒に約30回。新しいコマが来ていなければ0.2秒に1回だけ描く */
  if (now - lastDrawAt < 30) return;
  if (v.currentTime === lastDrawT && now - lastDrawAt < 200) return;
  lastDrawT = v.currentTime; lastDrawAt = now;
  const c = $('view'), dpr = Math.min(2, window.devicePixelRatio || 1), cw = Math.round(m.W * dpr), ch = Math.round(m.H * dpr);
  if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
  vctx ||= c.getContext('2d', { alpha: false });
  /* 画面に入る部分だけを映像から切り出して、板いっぱいに描く */
  const sw = m.W / m.s, sh = m.H / m.s;
  try { vctx.drawImage(v, (m.vw - sw) / 2, (m.vh - sh) / 2, sw, sh, 0, 0, cw, ch); } catch (e) { return; }
  fpsN++; if (now - fpsAt >= 1000) { fps = fpsN; fpsN = 0; fpsAt = now; }
}
function startDraw() { if (!drawing) { drawing = true; requestAnimationFrame(drawFrame); } }
function grabGuide() {
  const m = coverMap(); if (!m) return null;
  const sr = $('scan').getBoundingClientRect(), g = $('guide').getBoundingClientRect();
  const mg = 0.1; // 枠の外も少し含める（少しはみ出しても四隅が入るように）
  let sx = (g.left - sr.left - m.ox) / m.s - g.width / m.s * mg, sy = (g.top - sr.top - m.oy) / m.s - g.height / m.s * mg;
  let sw = g.width / m.s * (1 + 2 * mg), sh = g.height / m.s * (1 + 2 * mg);
  sx = Math.max(0, sx); sy = Math.max(0, sy); sw = Math.min(m.vw - sx, sw); sh = Math.min(m.vh - sy, sh);
  // 同じ1枚の作業用画像を使い回し、幅は最大1400pxに縮める（メモリを食わないように）
  const k = Math.min(1, 1400 / sw), c = grabCanvas;
  c.width = Math.round(sw * k); c.height = Math.round(sh * k);
  c.getContext('2d').drawImage(m.v, sx, sy, sw, sh, 0, 0, c.width, c.height); return c;
}
const grabCanvas = document.createElement('canvas');
async function loop() {
  let fails = 0;
  while (running) {
    if (document.hidden || undoing) { await new Promise(r => setTimeout(r, undoing ? 100 : 500)); lastTAt = Date.now(); continue; }
    // カメラが止まっていたら（映像が来ない・止められた）立ち上げ直す
    const tr = stream && stream.getVideoTracks()[0], v = $('video');
    if (v.paused) v.play().catch(() => {});
    if (v.currentTime !== lastT) { lastT = v.currentTime; lastTAt = Date.now(); }
    if (!tr || tr.readyState === 'ended' || Date.now() - lastTAt > 4000) { await restartCamera(); lastTAt = Date.now(); continue; }
    if (tr.muted || !v.videoWidth) { await new Promise(r => setTimeout(r, 200)); continue; }
    // 同じコマは2回読まない（新しいコマが来たらすぐ読む）
    if (v.currentTime === readT && Date.now() - readAt < 250) { await new Promise(r => setTimeout(r, 12)); continue; }
    readT = v.currentTime; readAt = Date.now();
    const c = grabGuide(); let busy = false;
    if (c) {
      lastW = c.width;
      try {
        const sh = await LabelOCR.readSheet(c, null, sheetPend && sheetPend.code);
        if (!running) return;
        if (undoing) continue;
        if (sh) { handleSheet(sh); blurAt = 0; }
        else {
          const r = await LabelOCR.readLabel(c, null, { known: knownSet(), twins: twinSet(), maxSoft: softCam ? SOFT_MAX : SOFT });
          if (!running) return;
          if (undoing) continue;
          if (r.soft <= SOFT) softCam = false;
          busy = r.quad;
          if (r.blur) handleBlur(r); else { blurAt = 0; handle(r); }
        }
        if (Date.now() - resAt > 700) setOld();
        fails = 0;
      }
      catch (e) { console.error(e); if (++fails >= 5) { fails = 0; await restartCamera(); } }
    }
    // ラベルが写っているあいだは休まず読む。写っていないときは休んで、電池と熱をおさえる
    await new Promise(r => setTimeout(r, busy ? 25 : 120));
  }
}
// ぶれの大きさの上限。ふだんは SOFT まで。どうしてもくっきりしないカメラのときだけ SOFT_MAX まで許す
const SOFT = 15, SOFT_MAX = 22;
function handleBlur(r) {
  const now = Date.now();
  if (!r.quad) { blurAt = 0; unread(false); return; }
  blurAt ||= now; goneAt = 0; dropOld(now);
  if (now - blurAt > 2500) softCam = true;
  if (lastKey && now - seenAt > 2500) releaseKey();
  if (now - blurAt > 600 && !$('result').dataset.sticky) setHint('ぶれています。少しのあいだ止めてください');
}
// 途中まで読めた記録は1.5秒で捨てる（そのあいだの読めないコマは気にしない）
function dropOld(now) { if (pending && now - stableAt > 1500) { pending = null; stable = 0; } }
function releaseKey() { lastKey = null; $('guide').classList.remove('hit'); }
// 読めなかったコマ。読み取り済みのラベルがまだ写っているのに、一瞬読めなかっただけで「次のラベル」と数えないよう、
// ラベルが0.5秒消えるか、写っていても2.5秒読めないときだけ、次のラベルを受け付ける
function unread(quad) {
  const now = Date.now(); emptyCount++; dropOld(now);
  goneAt = quad ? 0 : goneAt || now;
  if (lastKey ? (goneAt && now - goneAt >= 500) || now - seenAt > 2500 : emptyCount >= 2) releaseKey();
}
let restarting = false;
async function restartCamera() {
  if (restarting || !running) return; restarting = true;
  try {
    setHint('カメラを立ち上げ直しています…');
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 2560 }, height: { ideal: 1440 } }, audio: false });
    // 古い映像の表示をそのまま使うと、縦横の比率がずれて黒い帯や歪みが出ることがあるので、映像の部品ごと作り直す
    restarts++;
    const old = $('video'); old.srcObject = null;
    const v = old.cloneNode(false); v.removeAttribute('style'); v.muted = true; v.playsInline = true; old.replaceWith(v);
    v.srcObject = stream; lastT = -1; lastDrawT = -1; await v.play().catch(() => {}); startDraw();
    setHint(HINT);
  } catch (e) { setHint('カメラを使えませんでした。閉じてもう一度開いてください'); await new Promise(r => setTimeout(r, 1500)); }
  finally { restarting = false; }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && running) { const v = $('video'); v.play().catch(() => {}); } });
// 読んだ数字の並びに、データにある受注番号が含まれていればそれを使う（罫線が数字に読まれても大丈夫なように）
// 数字の形での読み（shapeOrder）と文字読み取り（orderDigits）が、別々の受注番号を指したら決めない。
// 1桁違いの受注番号がデータにある（＝似た番号がある）ときは、2つの読み方が同じ番号を指したときだけ決める。
function resolveOrder(r) {
  const K = knownOrders();
  const kOf = x => !x ? null : K.includes(x) ? x : (K.find(o => x.includes(o)) || null);
  const a = kOf(r.shapeOrder), b = kOf(r.orderDigits);
  if (a && b && a !== b) { r.order = null; r.orderHow = 'conflict'; r.twinOf = `${a}か${b}`; return r; }
  const exact = a || b;
  if (exact) {
    // 片方の読み方が1桁だけ読み違えていても、その形がほかのどの受注番号からも2桁以上ちがえば、同じ番号を指しているとみなす
    const same = x => !!x && x.length === exact.length && diff(x, exact) <= 1 && K.every(o => o === exact || diff(x, o) >= 2);
    if (twinSet().has(exact) && !((a === exact || same(r.shapeOrder)) && (b === exact || same(r.orderDigits)))) { r.order = null; r.orderHow = 'twin'; r.twinOf = exact; return r; }
    r.order = exact; r.orderHow = 'exact'; return r;
  }
  // 1〜2桁の読み違いなら、データにある受注番号のうち一番近いもの（ほかと紛れないときだけ）
  const cands = [r.shapeOrder, r.orderDigits].filter(x => x && x.length >= 7 && x.length <= 11);
  let best = null, second = 99;
  const pool = K;
  for (const c of cands) for (const o of pool) {
    const d = lev(c, o);
    if (!best || d < best.d) { if (best && best.o !== o) second = Math.min(second, best.d); best = { o, d }; }
    else if (o !== best.o) second = Math.min(second, d);
  }
  if (best && best.d <= 2 && second >= best.d + 2 && !twinSet().has(best.o)) { r.order = best.o; r.orderHow = 'near'; }
  else r.order = null;
  return r;
}
function diff(a, b) { if (a.length !== b.length) return 99; let d = 0; for (let i = 0; i < a.length; i++) d += a[i] !== b[i]; return d; }
function lev(a, b) {
  const m = a.length, n = b.length, dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) dp[i][j] = Math.min(dp[i-1][j] + 1, dp[i][j-1] + 1, dp[i-1][j-1] + (a[i-1] === b[j-1] ? 0 : 1));
  return dp[m][n];
}
let KO = null, KOsrc = null;
let KS = null, KSsrc = null;
function knownSet() { const k = rowsKey(); if (KSsrc !== k) { KSsrc = k; KS = new Set(knownOrders()); } return KS; }
// 1桁だけ違う受注番号がほかにもある番号（読み違いで取り違えやすい）
let TW = null, TWsrc = null;
function twinSet() {
  const key = rowsKey(); if (TWsrc === key) return TW; TWsrc = key; TW = new Set(); const K = knownOrders();
  for (let i = 0; i < K.length; i++) for (let j = i + 1; j < K.length; j++) {
    const x = K[i], y = K[j]; if (x.length !== y.length) continue;
    let d = 0; for (let k = 0; k < x.length && d < 2; k++) if (x[k] !== y[k]) d++;
    if (d === 1) { TW.add(x); TW.add(y); }
  }
  return TW;
}
function knownOrders() { const k = rowsKey(); if (KOsrc !== k) { KOsrc = k; KO = [...new Set(rowsAll().map(x => x.order))].filter(o => /^\d{6,}$/.test(o)); } return KO; }
function handle(r) {
  const raw = `読み：受注 ${r.shapeOrder || '―'} / ${r.orderDigits || '―'}・行 ${r.line ?? '―'}・入数 ${r.qty ?? '―'}（${lastW}px・${vidInfo()}）`;
  r = resolveOrder(r);
  $('readout').textContent = raw;
  const guide = $('guide'), now = Date.now();
  if (!r.order || !r.line) {
    unread(r.quad);
    if (!$('result').dataset.sticky) setHint(r.order ? (r.quad ? `受注番号 ${r.order} … 行番号を読んでいます` : 'ラベル全体を枠の中に入れてください') : r.twinOf ? `受注番号を確かめています…（${r.twinOf}）` : r.quad ? 'ラベルを読んでいます…' : HINT);
    return;
  }
  emptyCount = 0; goneAt = 0;
  const row = `${r.order}-${r.line}-`, key = row + (r.qty ?? '?'), same = !!lastKey && lastKey.startsWith(row);
  if (same) { seenAt = now; seen(); }
  // 続けて同じに読めた回数。ほとんど同じ瞬間のコマは1回と数える。入数だけ読めなかったコマは、はさまっても気にしない
  dropOld(now);
  if (key === pending) { if (now - stableAt >= 80) { stable++; stableAt = now; } }
  else if (r.qty != null || !pending || !pending.startsWith(row)) { pending = key; stable = 1; pendAt = stableAt = now; }
  if (same) {
    // 同じ行で入数の違うラベル＝別の荷物。足しても伝票の数を超えないときだけ、4回同じに読めたら続けて数える
    const h = current().find(x => x.order === r.order && x.line === r.line), got = tally()[`${r.order}-${r.line}`] || 0, rest = h ? h.qty - got : 0;
    const next = r.qty != null && key !== lastKey && /-\d+$/.test(lastKey) && rest > 0 && r.qty <= rest;
    if (!next || stable < 4 || now - pendAt < 700) {
      setHint(rest > 0 ? `読み取り済み。この行はまだあと ${rest}` : '読み取り済み。次のラベルへ');
      return;
    }
  }
  if (r.qty == null) {
    setHint(r.qtyWhy === 'glare' ? '入数が光っています。角度を少し変えてください' : r.quad ? `受注番号 ${r.order}・行${r.line} … 入数を読んでいます` : 'ラベル全体を枠の中に入れてください');
    if (partKey !== row) { partKey = row; partial = 0; partAt = now; }
    if (++partial >= 4 && now - partAt >= 1500) askQty(r);
    return;
  }
  partial = 0; partKey = null;
  if (stable < (twinSet().has(r.order) ? 3 : 2)) { setHint(`受注番号 ${r.order}・行${r.line}・入数 ${r.qty} を確認中…`); return; }
  const j = judge(r);
  if (!j.ok) {
    // まちがいの警告は、3回続けて同じ読みのときだけ。ラベルはロックしない（正しく読めたらすぐ数える）
    if (stable < 3 || now - pendAt < 400 || key === lastBad) return;
    lastBad = key; showResult(r, j); return;
  }
  lastKey = key; seenAt = now; lastBad = null; guide.classList.add('hit');
  addScan({ order: r.order, line: r.line, qty: r.qty, t: Date.now() });
  showResult(r, j); updateCount();
}
function showResult(r, j) {
  const el = $('result'); delete el.dataset.code;
  if (j.ok) {
    const rest = j.hit.qty - j.got;   // まだ足りない数（0なら、この行はそろった）
    el.className = 'result ' + (rest === 0 ? 'ok' : 'warn');
    el.innerHTML = `<div class="row between"><span class="pill ${j.over ? 'p-bad' : j.got === j.hit.qty ? 'p-ok' : 'p-warn'}">${j.over ? '数が多い' : j.got === j.hit.qty ? 'そろった' : `まだ足りない・あと ${rest}`}</span><span class="k">${esc(r.order)}</span></div>
      <div class="t">行${r.line}　${esc(j.hit.product)}</div>
      <div class="row between"><span>入数 <b style="font-size:20px">${r.qty}</b></span><span>合計 <b style="font-size:20px">${j.got}</b> / ${j.hit.qty}</span></div>${rest >= r.qty ? `<button class="btn" id="r-more">同じ荷物をもう1つ数える（入数 ${r.qty}）</button>` : ''}`;
    const more = $('r-more');
    if (more) more.onclick = () => { addScan({ order: r.order, line: r.line, qty: r.qty, t: Date.now() }); showResult(r, judgeAfter(r, r.qty)); updateCount(); };
    beep(j.over ? false : rest > 0 ? 'part' : true); flash(j.over ? 'bad' : rest > 0 ? 'part' : 'ok');
  } else {
    el.className = 'result bad';
    el.innerHTML = `<div class="t">${esc(j.msg)}</div><div class="k">読み取り：${esc(r.order)} − 行${r.line} ・ 入数 ${r.qty ?? '？'}　（読み間違いなら、もう一度かざしてください）</div>`;
    beep(false); flash('bad');
  }
  el.hidden = false; delete el.dataset.sticky; seen();
}
function askQty(r) {
  const list = current(), hit = list.find(x => x.order === r.order && x.line === r.line); if (!hit) return;
  const got = tally()[`${r.order}-${r.line}`] || 0, rest = Math.max(1, hit.qty - got), el = $('result'), id = `q:${r.order}-${r.line}`;
  if (el.dataset.sticky === id && !el.hidden) return;   // 出したままなら作り直さない（入れている途中の数字を消さないため）
  el.className = 'result warn'; el.dataset.sticky = id; delete el.dataset.code;
  el.innerHTML = `<div class="t">行${r.line}　${esc(hit.product)}</div><div class="k">入数がはっきり読めません。ラベルの入数を見て入れてください（この行はあと ${rest}）</div>
    <div class="row"><input id="q-num" type="number" inputmode="numeric" min="1" placeholder="入数" style="flex:1;min-width:0;font-size:20px;text-align:center"><button class="btn primary" id="q-add">この数で数える</button></div>
    <div class="row"><button class="btn" id="q-rest">入数 ${rest} で数える</button><button class="btn" id="q-skip">やめる</button></div>`;
  el.hidden = false;
  const add = q => { addScan({ order: r.order, line: r.line, qty: q, t: Date.now(), manualQty: true }); lastKey = `${r.order}-${r.line}-?`; seenAt = Date.now(); partial = 0; partKey = null; $('guide').classList.add('hit'); showResult({ ...r, qty: q }, judgeAfter(r, q)); updateCount(); };
  $('q-add').onclick = () => { const q = Math.floor(Number($('q-num').value)); if (q >= 1 && q <= 9999) add(q); else $('q-num').focus(); };
  $('q-rest').onclick = () => add(rest);
  $('q-skip').onclick = () => { delete el.dataset.sticky; el.hidden = true; partial = 0; partKey = null; };
}
function judgeAfter(r, q) { const hit = current().find(x => x.order === r.order && x.line === r.line); const got = tally()[`${r.order}-${r.line}`] || 0; return { ok: true, hit, got, over: got > hit.qty }; }

/* ---------- 添付用シート ---------- */
// バーコード末尾2桁は「行番号−1」（0から数える）。末尾2桁＋1 が行番号（見本3枚で確かめ済み）
const lineOfCode = r => r.suffix + 1;
function learn(r, line) {
  const a = ctx.stats(), d = line - r.suffix;
  if ((a.log || []).some(x => x.code === r.code)) return;  // 同じシートは1回だけ数える
  if (d === 0) a.same = (a.same || 0) + 1; else if (d === 1) a.plus1 = (a.plus1 || 0) + 1; else a.other = (a.other || 0) + 1;
  (a.log ||= []).push({ code: r.code, line }); if (a.log.length > 20) a.log.shift();
}
// どの行のシートか決める：バーコード（末尾2桁＋1）で決める。印字の行番号が読めて食い違ったときだけ選んでもらう
function resolveSheet(r) {
  const rowsOf = rowsAll().filter(x => x.order === r.order);
  if (!rowsOf.length) return { msg: `データにない受注番号です（${r.order}）` };
  const has = l => rowsOf.some(x => x.line === l);
  const line = lineOfCode(r), p = r.printedLine && has(r.printedLine) ? r.printedLine : null;
  if (p && p !== line && has(line)) return { choices: [line, p], differ: true };
  if (has(line)) return { line, how: p === line ? 'printed' : 'code' };
  if (p) return { line: p, how: 'printed' };
  return { msg: `この受注番号に、行${line}がありません（バーコード ${r.code}）` };
}
let sheetPend = null;
function handleSheet(r) {
  $('readout').textContent = `読み：添付用 バーコード ${r.code}・印字 ${r.printed || '―'}（行 ${r.printedLine ?? '―'}）（${lastW}px・${vidInfo()}）`;
  emptyCount = 0; pending = null; stable = 0; partial = 0;
  const key = 'att-' + r.code;
  if (lastKey === key) { sheetPend = null; seen(); if (!$('result').dataset.sticky) setHint('添付用は読み取り済み。次へ'); return; }
  // 一瞬読めなかっただけで、同じ紙がまだ写っている（もう一度「読んだ」とは言わない）
  if ($('result').dataset.code === r.code && !$('result').hidden && r.order && isAtt({ order: r.order, line: Number($('result').dataset.line) }, tally())) { lastKey = key; sheetPend = null; seen(); $('guide').classList.add('hit'); setHint('添付用は読み取り済み。次へ'); return; }
  if (sheetPend && Date.now() - sheetPend.t > 3000) sheetPend = null;   // 間があいたら数え直す
  // 新しい指図書には、受注番号だけのバーコードもある。行が決まらないので、右下のほうを読んでもらう
  if (r.orderOnly) { if (!$('result').dataset.sticky) setHint('受注番号だけのバーコードです。紙の右下のバーコードを枠に入れてください'); return; }
  if (!r.order) {
    // 切れ端だけ読めたときに注意を出さないよう、2回続けて同じに読めたときだけ知らせる
    if (!sheetPend || sheetPend.code !== r.code) { sheetPend = { code: r.code, n: 1, last: null, t: Date.now() }; return; }
    if (lastBad !== key) { lastBad = key; showSheetBad(r, `このバーコードは添付用の形ではありません（${r.code}）`); }
    return;
  }
  // 行番号はバーコードで決まるので待たない。印字の行番号がバーコードと違って読めたときだけ、
  // 読み間違いでないか確かめる（2回続けて同じに読めたら信じる。3回までに確かめられなければバーコードを使う）
  if (!sheetPend || sheetPend.code !== r.code) sheetPend = { code: r.code, n: 0, last: null, t: 0 };
  sheetPend.n++; sheetPend.t = Date.now();
  if (sheetPend.n === 2) setOld();   // 別の紙に変わった
  // このバーコードには読み違いを見つける仕組み（検査用の数字）がないので、どの形も2コマ続けて同じに読めてから決める
  if (sheetPend.n < 2) { setHint(`添付用 ${r.order} … 確かめています`); return; }
  if (r.printedLine && r.printedLine !== lineOfCode(r) && sheetPend.last !== r.printedLine) {
    sheetPend.last = r.printedLine; r.printedLine = null;
    if (sheetPend.n < 4) { setHint(`添付用 ${r.order} … 行番号を確かめています`); return; }
  }
  const v = resolveSheet(r);
  if (v.choices) { lastKey = key; askLine(r, v.choices, v.differ); return; }
  if (v.msg) { if (lastBad !== key) { lastBad = key; showSheetBad(r, v.msg); } return; }
  commitSheet(r, v.line, v.how);
}
function commitSheet(r, line, how) {
  lastKey = 'att-' + r.code; lastBad = null; sheetPend = null;
  const j = judge({ order: r.order, line, qty: 0 });
  if (!j.ok) { showSheetBad(r, j.msg, line); return; }
  const already = isAtt(j.hit, tally());
  if (!already) {
    if (how === 'printed' || how === 'chosen') learn(r, line);
    addScan({ order: r.order, line, qty: 0, att: true, code: r.code, how, t: Date.now() });
  }
  // 本当に記録に入ったのを確かめてから「そろった」を出す
  if (!isAtt(j.hit, tally())) { showSheetBad(r, '記録できませんでした。もう一度読んでください', line); lastKey = null; return; }
  $('guide').classList.add('hit');
  const el = $('result'); delete el.dataset.sticky; el.className = 'result ' + (already ? 'warn' : 'ok');
  el.innerHTML = `<div class="row between"><span class="pill ${already ? 'p-warn' : 'p-ok'}">${already ? 'この紙は前に読んであります' : 'そろった'}</span><span class="k">添付用・${esc(r.order)}</span></div>
    <div class="t">行${line}　${esc(j.hit.product)}</div>
    <div>数量 <b style="font-size:20px">${j.hit.qty}</b> <span class="k">← シートの受注数量と同じか見てください</span></div>
    <div class="k">バーコード ${esc(r.code)}</div>`;
  el.dataset.code = r.code; el.dataset.line = line;
  el.hidden = false; seen(); beep(already ? 'part' : true); flash(already ? 'part' : 'ok'); updateCount();
}
function showSheetBad(r, msg, line) {
  const el = $('result'); delete el.dataset.code; delete el.dataset.sticky; el.className = 'result bad';
  el.innerHTML = `<div class="t">${esc(msg)}</div><div class="k">添付用：${esc(r.order || '')}${line ? ` − 行${line}` : ''}（バーコード ${esc(r.code)}）</div>`;
  el.hidden = false; beep(false); flash('bad');
}
// 行番号が決められないとき：シートを見て選んでもらう
function askLine(r, lines, differ) {
  const el = $('result'); delete el.dataset.code; el.className = 'result warn'; el.dataset.sticky = '1';
  el.innerHTML = `<div class="t">添付用 ${esc(r.order)}</div><div class="k">${differ ? `バーコードでは行${lines[0]}、印字は行${lines[1]}と読めました。` : '行番号が読めません。'}シートの「部番」を見て選んでください</div>
    ${lines.map(l => { const x = rowsAll().find(y => y.order === r.order && y.line === l); return `<button class="btn" data-pick="${l}" style="justify-content:flex-start;text-align:left">行${l}　${esc(x ? x.product : '')}　数量 ${x ? x.qty : '?'}</button>`; }).join('')}
    <button class="btn" id="pick-skip">やめる</button>`;
  el.hidden = false; beep(false);
  el.querySelectorAll('[data-pick]').forEach(b => b.onclick = () => commitSheet(r, Number(b.dataset.pick), 'chosen'));
  $('pick-skip').onclick = () => { delete el.dataset.sticky; el.hidden = true; lastKey = null; sheetPend = null; };
}

$('close-scan').onclick = closeScan;
// 取り消し：読んだ分を新しい順に出して、名前を見て選んでもらう（続けて押して、関係ない伝票の「そろった」まで消さないため）
let undoing = false;
const UNDO_MAX = 6;
function showUndo(gone) {
  undoing = true;
  const el = $('result'), list = scans().slice(-UNDO_MAX).reverse();
  el.className = 'result warn'; el.dataset.sticky = 'undo'; delete el.dataset.code;
  const name = s => { const x = rowsAll().find(y => y.order === s.order && y.line === s.line); return `行${s.line}　${esc(x ? x.product : '')}`; };
  const what = s => s.att ? '添付用・そろった' : `入数 ${s.qty}`;
  const back = s => { const x = current().find(y => y.order === s.order && y.line === s.line); return x && stateOf(x, tally()) === 'none'; };
  el.innerHTML = `<div class="t">${gone ? '取り消しました' : list.length ? 'どれを取り消しますか' : '取り消せる記録がありません'}</div>
    ${gone ? `<div class="k">${esc(gone.order)}　${name(gone)}（${what(gone)}）${back(gone) ? '<br>この行は、リストで「まだ」に戻りました' : ''}</div>` : ''}
    <div class="undo-list">${list.map((s, i) => `<div class="undo-row"><div><b>${name(s)}</b><span class="k">${esc(s.order)}・${what(s)}</span></div><button class="btn" data-undo="${i}">取り消す</button></div>`).join('')}</div>
    <button class="btn primary" id="undo-done">読み取りに戻る</button>`;
  el.hidden = false;
  el.querySelectorAll('[data-undo]').forEach(b => b.onclick = () => {
    const s = list[Number(b.dataset.undo)], arr = scans(), i = arr.findIndex(x => x.t === s.t && x.order === s.order && x.line === s.line);
    if (i >= 0) save({ del: arr.splice(i, 1)[0] });
    updateCount(); showUndo(s);
  });
  $('undo-done').onclick = endUndo;
}
function endUndo() { if (!undoing) return; undoing = false; const el = $('result'); delete el.dataset.sticky; el.hidden = true; lastKey = null; lastBad = null; sheetPend = null; resetRead(); $('guide').classList.remove('hit'); setHint(HINT); }
$('undo-scan').onclick = () => { if (undoing) endUndo(); else showUndo(); };

window.LabelCheck = { attach(c) { ctx = c; }, open: openScan, isOpen: () => running, tally, stateOf, isAtt };
})();
