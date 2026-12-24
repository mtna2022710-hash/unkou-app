/* Firebase（みんなで共有するデータ置き場）とのやりとり
   ・ログイン（メール＋パスワード）。members/{メール} に登録された人だけ使える
   ・担当（役割）：admin＝管理者 / driver＝ドライバー / shipper＝荷主の事務（配送状況を見る・納品追加・連絡チャット・データの取り込みとキャンセル）
   ・共有するもの：配送データ（items）、積み込みの照合（loads）、メンバー（members）、
     点呼（rollcalls）・アルコール検知器の写真（photos）・給油（fuels）・報告（reports）・整備記録（maint）・日常点検（dailychecks）・帰庫報告（returns）・連絡チャット（chat）
   ・どの記録も3年より古いものは消す（管理者がログインした時に1日1回） */
(function () {
'use strict';
const CFG = window.FIREBASE_CONFIG;
const KEEP_MONTHS = 36;   // 記録はすべて3年残す
const WINDOW_DAYS = 7;    // 取り込みで受け付けるのは、7日前から先の分だけ
const DRIVER_DAYS = 10;   // ドライバーの画面に読み込む配送データ：10日前から先（読み込み回数の節約。長い休みの前に積んだ宵積も入るように）
const PAST_DAYS = 14;     // 管理者・荷主様は、配送状況で過去2週間分も見られる
const REC_DAYS = 40;      // 点呼・給油・報告を画面に読み込むのは40日分（管理画面の「この1ヶ月」用）
const CHAT_MAX = 300;     // チャットは新しい300件を読み込む
const PHOTO_PX = 1024;    // 写真は長い辺を1024pxに縮めて保存（数値が読める大きさ）
const ROLE = { admin: '管理者', driver: 'ドライバー', shipper: '荷主様' };
// 役職（担当とは別に付ける。いくつでも）。点呼の確認印は運行管理者・補助者、整備記録の確認印は整備管理者・補助者
const POSTS = ['運行管理者', '運行管理補助者', '整備管理者', '整備管理補助者'];

let chatReady = false, A = null, db = null, auth = null, unsubs = [], ready = { members: false, items: false }, pendingRender = false;
const C = window.Cloud = { on: false, role: null, email: null, name: '', posts: [], members: [], form: null, edit: null, confirmDel: null, busy: false };

const drives = m => m.role === 'driver' || (m.role === 'admin' && m.alsoDriver === true);   // 管理者でも「ドライバーも兼ねる」なら運転する人
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const daysAgo = n => { const d = new Date(); d.setDate(d.getDate() - n); return ymd(d); };
const monthsAgo = n => { const d = new Date(), day = d.getDate(); d.setDate(1); d.setMonth(d.getMonth() - n); d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); return ymd(d); };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const docId = s => String(s).replace(/[\/\s#?\[\]]/g, '_').slice(0, 300);
const nameKey = s => String(s || '').normalize('NFKC').replace(/\s/g, '');
const ts = () => firebase.firestore.FieldValue.serverTimestamp();
const $app = () => document.getElementById('app');

function errText(e) {
  const c = e && e.code || '';
  if (/invalid-credential|wrong-password|user-not-found|invalid-login/.test(c)) return 'メールアドレスかパスワードが違います';
  if (/invalid-email/.test(c)) return 'メールアドレスの形がおかしいです';
  if (/too-many-requests/.test(c)) return '何度も間違えたので、少し時間をおいてください';
  if (/network/.test(c) || /unavailable/.test(c)) return '電波がつながっていません';
  if (/permission-denied/.test(c)) return 'この操作をする権限がありません';
  if (/email-already-in-use/.test(c)) return 'このメールアドレスはもうログイン登録されています';
  if (/weak-password/.test(c)) return 'パスワードは6文字以上にしてください';
  return (e && e.message) || 'うまくいきませんでした';
}

/* ---------- 起動 ---------- */
C.start = function (api) {
  A = api;
  injectCSS();
  if (!window.firebase || !CFG) { A.render(); return; }
  firebase.initializeApp(CFG);
  auth = firebase.auth(); db = firebase.firestore();
  db.enablePersistence({ synchronizeTabs: true }).catch(() => {});   // 電波が切れても見られる・書いた分は後で送る
  screen('<div class="cl-box"><div class="k">読み込み中…</div></div>');
  auth.onAuthStateChanged(async u => {
    stopAll();
    if (!u) { C.on = false; showLogin(); return; }
    const email = (u.email || '').toLowerCase();
    let m = null;
    try { const s = await db.collection('members').doc(email).get(); if (s.exists) m = s.data(); }
    catch (e) { if (!/permission-denied/.test(e.code || '')) { screen(`<div class="cl-box"><b>読み込めませんでした</b><div class="k">${esc(errText(e))}</div><button class="btn" data-cact="reload">もう一度</button> <button class="btn" data-cact="logout">ログアウト</button></div>`); return; } }
    if (!m || !ROLE[m.role]) { screen(`<div class="cl-box"><b>${esc(email)} はまだメンバー登録されていません</b><div class="k">管理者に「従業員・車両」の画面で登録してもらってください。</div><button class="btn" data-cact="logout">ログアウト</button></div>`); return; }
    C.on = true; C.email = email; C.role = m.role; C.name = m.name || email; C.posts = m.posts || [];
    enter();
  });
  document.addEventListener('click', onClick);
  document.addEventListener('input', onInput);
  document.addEventListener('change', onInput);
  document.addEventListener('submit', e => { if (e.target.id === 'cl-login') { e.preventDefault(); login(); } if (e.target.id === 'cl-pwform') { e.preventDefault(); changePw(); } });
  document.addEventListener('visibilitychange', dayCheck);
  window.addEventListener('pageshow', dayCheck);
  window.addEventListener('focus', dayCheck);
  setInterval(dayCheck, 20000);
  // 入力中は画面を描き直さない（打っている字が消えないように）。入力欄から離れたら描き直す
  document.addEventListener('focusout', () => setTimeout(() => { if (pendingRender && !typing()) { pendingRender = false; A.render(); } }, 0));
};

function stopAll() { unsubs.forEach(f => f()); unsubs = []; ready = { members: false, items: false }; }
function screen(html) { document.body.classList.add('cl-pre'); $app().innerHTML = html; }
const typing = () => { const a = document.activeElement; return !!(a && $app().contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== 'file' && (a.id !== 'board-q' || a.dataset.ime)); };   // 検索欄は描き直してもカーソルが戻るので、変換中だけ待つ
function rerender() {
  if (!C.on || !ready.members || !ready.items) return;
  document.body.classList.remove('cl-pre');
  if (typing()) { pendingRender = true; return; }
  A.render();
}

/* ---------- ログイン画面 ---------- */
function showLogin(msg) {
  screen(`<form class="cl-box" id="cl-login" autocomplete="on">
    <div class="cl-brand">前陸運送 運行アプリ</div>
    <label class="f">メールアドレス<input class="inp" id="cl-email" type="email" autocomplete="username" inputmode="email" required></label>
    <label class="f">パスワード<input class="inp" id="cl-pw" type="password" autocomplete="current-password" required></label>
    <div class="cl-msg" id="cl-msg" role="alert">${msg ? esc(msg) : ''}</div>
    <button class="btn primary block" type="submit" id="cl-go">ログイン</button>
    <button class="cl-link" type="button" data-cact="forgot">パスワードを忘れたとき</button>
  </form>`);
}
async function login() {
  const email = document.getElementById('cl-email').value.trim(), pw = document.getElementById('cl-pw').value;
  const msg = document.getElementById('cl-msg'), go = document.getElementById('cl-go');
  go.disabled = true; msg.textContent = 'ログイン中…';
  try { await auth.signInWithEmailAndPassword(email, pw); }
  catch (e) { msg.textContent = errText(e); go.disabled = false; }
}

/* ---------- ログイン後：データの受け取りを始める ---------- */
function enter() {
  const S = A.S;
  S.real = null; S.items = []; S.canceled = []; S.areas = null; S.places = {}; S.loads = {}; S.drivers = []; S.staff = []; S.vehicles = [];
  S.rollcalls = []; S.fuels = []; S.reports = []; S.maint = []; S.dailychecks = []; S.returns = []; S.dc = null; S.rc = null; S.chat = []; S.lastRead = {}; chatReady = false;
  if (S.d) { S.d.screen = null; S.d.form = {}; S.d.tab = 'home'; }   // 前の人の画面を引き継がない
  try { S.loadStats = JSON.parse(localStorage.getItem('mu.loadstats') || '{}'); } catch (e) { S.loadStats = {}; }
  S.view = C.role === 'driver' ? 'driver' : 'admin';
  if (C.role === 'driver') S.me = C.email;
  if (C.role === 'shipper' || !['board', 'yoi', 'add', 'records', 'master'].includes(S.a.page)) S.a.page = 'board';
  let first = true, firstMembers = true;
  document.body.dataset.role = C.role;
  resendLoads();

  unsubs.push(db.collection('members').onSnapshot(qs => {
    C.members = qs.docs.map(d => ({ ...d.data(), email: d.id })).sort((a, b) => (a.name || '').localeCompare(b.name || '', 'ja'));
    S.drivers = C.members.filter(drives).map(m => ({ id: m.email, name: m.name || m.email, vehicle: m.vehicle || '', license: m.license || '', tel: m.tel || '', role: m.role === 'admin' ? '管理者・ドライバー' : 'ドライバー' }));
    const self = S.drivers.findIndex(d => d.id === C.email); if (self > 0) S.drivers.unshift(...S.drivers.splice(self, 1));   // 自分をいちばん上に
    S.staff = C.members.filter(m => !drives(m)).map(m => ({ name: m.name || m.email, role: ROLE[m.role] || m.role }));
    S.drivers.forEach(d => { if (d.vehicle && !S.vehicles.find(v => v.no === d.vehicle)) S.vehicles.push({ no: d.vehicle, meter: 0 }); });
    const mine = C.members.find(m => m.email === C.email);
    if (!mine) { auth.signOut(); return; }                       // 登録を消されたらログアウト
    if (mine.role !== C.role) { location.reload(); return; }     // 担当が変わったら入り直す
    C.name = mine.name || C.email; C.posts = mine.posts || [];
    if (C.role !== 'driver' && !S.drivers.find(d => d.id === S.me)) S.me = S.drivers[0]?.id || '';
    // 管理者でドライバーも兼ねる人は、スマホで開いたら自分のドライバー画面から始める
    const selfDrives = C.role === 'admin' && drives(mine);
    if (selfDrives && (firstMembers || !C.selfDrives)) S.me = C.email;   // 兼ねるようにした時も、自分の画面を最初に
    if (selfDrives && firstMembers && !matchMedia('(min-width: 1000px)').matches) S.view = 'driver';
    C.selfDrives = selfDrives; firstMembers = false;
    readMarks();
    ready.members = true; rerender();
  }, e => A.toast('メンバーを読み込めません：' + errText(e))));

  unsubs.push(db.collection('items').where('date', '>=', daysAgo(C.role === 'driver' ? DRIVER_DAYS : PAST_DAYS)).onSnapshot(qs => {
    const all = qs.docs.map(d => ({ ...d.data(), id: d.id })), off = i => i.cancel && i.status !== '完了';   // 届け終わった行は、届けた方を優先
    S.items = all.filter(i => !off(i)); S.canceled = all.filter(off);   // キャンセルの行は軒数・重さ・照合に入れない
    setDates(first); first = false;
    ready.items = true; rerender();
  }, e => A.toast('配送データを読み込めません：' + errText(e))));

  // 引取先の名前と住所（引取のPDFを入れたときに使う）
  if (C.role !== 'driver') unsubs.push(db.collection('meta').doc('places').onSnapshot(d => { S.places = (d.exists && d.data().map) || {}; }, () => {}));
  // 方面ごとの担当（取り込みのとき、新しい行に自動で担当を入れる）
  if (C.role !== 'driver') unsubs.push(db.collection('meta').doc('areas').onSnapshot(d => { S.areas = (d.exists && d.data().map) || {}; rerender(); }, () => {}));

  // 照合の記録。ドライバーは自分の分だけ、管理者は全員分
  const lq = C.role === 'driver' ? db.collection('loads').where('driver', '==', C.email) : db.collection('loads').where('date', '>=', daysAgo(1));
  unsubs.push(lq.onSnapshot(qs => {
    qs.docs.forEach(d => {
      const scans = withPending(d.id, d.data().scans || []), cur = S.loads[d.id];
      if (cur) { if (JSON.stringify(cur) !== JSON.stringify(scans)) { cur.length = 0; cur.push(...scans); } }
      else S.loads[d.id] = scans.slice();
    });
    rerender();
  }, e => A.toast('照合の記録を読み込めません：' + errText(e))));

  // 点呼・給油・報告・点検（荷主の事務は見ない）
  if (C.role !== 'shipper') {
    const byDate = (a, b) => String(b.date).localeCompare(String(a.date));
    const rec = (coll, q, after) => unsubs.push(q.onSnapshot(qs => {
      S[coll] = qs.docs.map(d => ({ ...d.data(), id: d.id })).sort(byDate);
      if (after) after(); rerender();
    }, e => A.toast('記録を読み込めません：' + errText(e))));
    rec('rollcalls', db.collection('rollcalls').where('date', '>=', daysAgo(REC_DAYS)));
    rec('fuels', db.collection('fuels').where('date', '>=', daysAgo(REC_DAYS)));
    rec('reports', db.collection('reports').where('date', '>=', daysAgo(REC_DAYS)));
    rec('dailychecks', db.collection('dailychecks').where('date', '>=', daysAgo(REC_DAYS)));
    rec('returns', db.collection('returns').where('date', '>=', daysAgo(REC_DAYS)));
    rec('maint', db.collection('maint'), () => A.pruneMaint());
  }
  // 連絡チャット（荷主の事務も入る）
  unsubs.push(db.collection('chat').orderBy('at', 'desc').limit(CHAT_MAX).onSnapshot(qs => {
    S.chat = qs.docs.map(d => ({ ...d.data(), id: d.id })).sort((a, b) => a.at - b.at);
    chatReady = true; readMarks(); rerender();
  }, e => A.toast('チャットを読み込めません：' + errText(e))));

  if (C.role === 'admin') prune();
}
// 今日＝本当の今日。明日＝今日より後で、データにあるいちばん近い納期（なければ暦の明日）
function setDates(first) {
  const t = ymd(new Date()), n = new Date(); n.setDate(n.getDate() + 1);
  const ds = [...new Set([...A.S.items, ...A.S.canceled].map(i => i.date))].sort();
  const tm = ds.find(d => d > t) || ymd(n);
  const changed = t !== A.TODAY;
  if (!first && changed && LabelCheck.isOpen()) return;   // カメラで照合している途中は、日付が変わってもリストを入れ替えない（閉じたら dayCheck で変わる）
  A.setDates(t, tm);
  if (first || changed) { A.S.d.date = t; A.S.a.date = t; if (first) A.S.a.ydate = null; if (A.S.a.add && A.S.a.add.date < t) A.S.a.add.date = t; }
}
// 開きっぱなしで日付が変わったら、今日・明日を進める（データが動かないと届かないので、自分で時計を見る）
function dayCheck() {
  if (!C.on || !ready.items || document.hidden || ymd(new Date()) === A.TODAY || LabelCheck.isOpen()) return;
  setDates(false); rerender();
}

/* ---------- 書き込み ---------- */
function commit(ops) {   // ops: [kind, id, data] を500件ずつまとめて送る
  const out = [];
  for (let i = 0; i < ops.length; i += 450) {
    const b = db.batch();
    ops.slice(i, i + 450).forEach(([k, id, data]) => {
      const ref = db.collection('items').doc(id);
      if (k === 'set') b.set(ref, { ...data, upd: ts() }); else if (k === 'update') b.update(ref, { ...data, upd: ts() }); else b.delete(ref);
    });
    out.push(b.commit());
  }
  return Promise.all(out).catch(e => { A.toast('保存できませんでした：' + errText(e)); throw e; });
}
const pick = (o, keys) => Object.fromEntries(keys.map(k => [k, o[k] ?? '']));
const ITEM_KEYS = ['date', 'order', 'line', 'dest', 'code', 'site', 'by', 'addr1', 'addr2', 'tel', 'kind', 'area', 'mat', 'thick', 'color', 'product', 'len', 'qty', 'kg', 'driver', 'driverName', 'status', 'doneAt', 'manual'];
const PICK_KEYS = ['pickup', 'cs', 'kgX', 'src', 'twinOf'];   // 引取だけの項目：引取の印・ケース数・付属の重さ・PDFから・2台目のもと
C.savePlaces = map => C.on && db.collection('meta').doc('places').set({ map, by: C.name, at: stampNow() }).catch(e => A.toast('引取先を保存できませんでした：' + errText(e)));
C.updateItems = (items, keys) => C.on && commit(items.map(it => ['update', it.id, pick(it, keys)])).catch(() => {});
C.setItems = items => C.on && commit(items.map(it => ['set', it.id, pick(it, [...ITEM_KEYS, 'manualBy', ...PICK_KEYS.filter(k => it[k])])])).catch(() => {});   // manualBy＝手で追加した人
C.deleteItems = ids => C.on && commit(ids.map(id => ['delete', id])).catch(() => {});
C.newId = () => 'M-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// 点呼・給油・報告・点検の記録を1件送る
C.addRecord = (coll, rec) => { if (!C.on) return; db.collection(coll).add({ ...rec, upd: ts() }).catch(e => A.toast('記録を保存できませんでした：' + errText(e))); };

// 確認印を押す（st＝印の中身）／取り消す（st＝null）。何件でもまとめて
C.stamp = (coll, ids, st, field = 'stamp') => {
  if (!C.on) return;
  const val = st || firebase.firestore.FieldValue.delete();
  for (let i = 0; i < ids.length; i += 450) {
    const b = db.batch();
    ids.slice(i, i + 450).forEach(id => b.update(db.collection(coll).doc(id), { [field]: val }));
    b.commit().catch(e => A.toast('確認印を保存できませんでした：' + errText(e)));
  }
};

// 写真（アルコール検知器・トラブル報告）：縮めてから、データベースに1枚ずつ保存する（写真の置き場所は有料プランが要るため）
C.savePhoto = (url, meta) => {
  const ref = db.collection('photos').doc();
  const img = new Image();
  img.onload = () => {
    const k = Math.min(1, PHOTO_PX / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    let q = 0.7, data = c.toDataURL('image/jpeg', q);
    while (data.length > 900000 && q > 0.3) { q -= 0.15; data = c.toDataURL('image/jpeg', q); }
    ref.set({ ...meta, data, upd: ts() }).catch(e => A.toast('写真を保存できませんでした：' + errText(e)));
  };
  img.onerror = () => A.toast('写真を読み込めませんでした。もう一度撮ってください');
  img.src = url;
  return ref.id;
};
function showPhoto(id) {
  let o = document.getElementById('cl-photo');
  if (!o) { o = document.createElement('div'); o.id = 'cl-photo'; o.setAttribute('role', 'dialog'); o.setAttribute('aria-label', '写真'); o.onclick = () => o.remove(); document.body.appendChild(o); }
  o.innerHTML = '<div class="k">読み込み中…</div>';
  db.collection('photos').doc(id).get().then(s => {
    if (!o.isConnected) return;
    o.innerHTML = s.exists ? `<img src="${s.data().data}" alt="${s.data().kind === 'report' ? 'トラブル報告の写真' : 'アルコール検知器の写真'}"><div class="cap">${esc(s.data().date || '')}・タップで閉じる</div>` : '<div class="k">写真がまだ届いていません（撮った人のスマホが電波につながると届きます）</div>';
  }, e => { o.innerHTML = `<div class="k">${esc(errText(e))}</div>`; });
}

// チャット：送る。既読はこの端末ごとに覚えておく
C.sendChat = msg => {
  if (!C.on) return;
  const d = new Date(), at = Date.now();
  msg.at = at; msg.name = C.role === 'admin' ? '管理（' + C.name + '）' : C.role === 'shipper' ? '荷主様（' + C.name + '）' : C.name;
  db.collection('chat').add({ from: msg.from, name: msg.name, t: msg.t, text: msg.text, at, date: `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}` }).catch(e => A.toast('送れませんでした：' + errText(e)));
  markAt(msg.from, at); if (C.role === 'admin' && A.S.me) markAt(A.S.me, at);
};
const readKey = id => `mu.read.${C.email}.${id}`;
function markAt(id, at) { try { localStorage.setItem(readKey(id), String(at)); } catch (e) {} }
C.markRead = id => { const last = A.S.chat[A.S.chat.length - 1]; if (last && last.at) markAt(id, last.at); };
function readMarks() {   // 覚えている既読の時刻から、何件目まで読んだかを出す
  const S = A.S, ids = [...new Set(['admin', ...S.drivers.map(d => d.id), C.email])];
  ids.forEach(id => {
    let at = Number(localStorage.getItem(readKey(id)));
    if (!at) { if (!chatReady) return; at = S.chat.length ? S.chat[S.chat.length - 1].at : 1; markAt(id, at); }   // 初めての端末は、今までの分を既読にする（チャットが届いてから）
    S.lastRead[id] = S.chat.filter(m => (m.at || 0) <= at).length;
  });
}

// 照合：読んだ1件だけを足す（取り消しは1件だけ引く）。まるごと書き直すと、同じログインの別のスマホが読んだ分を消してしまうため。
//   change: { add: 記録 } / { del: 記録 } / { clear: true }
// 送り終わるまで、スマホ（localStorage）にも控えを残す。送る前にアプリを閉じても、保存に失敗しても、次に開いたときに送り直す。
// 同じ記録を2回送っても1件のまま（arrayUnion / arrayRemove）なので、数が増えることはない
const sending = new Map();   // まだ送り終わっていない分（key → [change]）。届いたデータに重ねて、画面から消えるのを防ぐ
const unsentKey = () => 'mu.unsent.' + C.email;
function keepUnsent() {
  const o = {}; sending.forEach((v, k) => { const w = v.filter(c => !c.clear); if (w.length) o[k] = w; });
  try { if (Object.keys(o).length) localStorage.setItem(unsentKey(), JSON.stringify(o)); else localStorage.removeItem(unsentKey()); } catch (e) {}
}
const sameScan = (a, b) => a.t === b.t && a.order === b.order && a.line === b.line;
function withPending(key, scans) {
  let out = scans.slice();
  (sending.get(key) || []).forEach(c => {
    if (c.clear) out = [];
    else if (c.add) { if (!out.some(s => sameScan(s, c.add))) out.push(c.add); }
    else if (c.del) out = out.filter(s => !sameScan(s, c.del));
  });
  return out;
}
C.saveLoad = (key, change) => {
  if (!C.on || !change) return;
  // やり直し＝それまでの分は送り直さない。取り消し＝まだ送れていない同じ記録は、もう送り直さない
  const before = (sending.get(key) || []).filter(c => !change.clear && !(change.del && c.add && sameScan(c.add, change.del)));
  sending.set(key, [...before, change]); keepUnsent();
  sendLoad(key, change, 0);
};
function sendLoad(key, change, tries) {
  const [date, driver, tab] = key.split('|'), F = firebase.firestore.FieldValue, who = C.email;
  const scans = change.clear ? [] : change.add ? F.arrayUnion(change.add) : F.arrayRemove(change.del);
  db.collection('loads').doc(key).set({ date, driver, tab, scans, upd: ts() }, { merge: true }).then(() => {
    if (C.email !== who) return;
    sending.set(key, (sending.get(key) || []).filter(c => c !== change)); keepUnsent();
  }, e => {
    if (!C.on || C.email !== who || !(sending.get(key) || []).includes(change)) return;
    A.toast('照合をまだ送れていません（スマホには残っています）：' + errText(e));
    if (tries < 5) setTimeout(() => { if (C.on && C.email === who && (sending.get(key) || []).includes(change)) sendLoad(key, change, tries + 1); }, 5000 * (tries + 1));
  });
}
// ログインしたとき：前に送りきれなかった今日の分を画面に戻して、送り直す
function resendLoads() {
  sending.clear();
  let o = {}; try { o = JSON.parse(localStorage.getItem(unsentKey()) || '{}') || {}; } catch (e) {}
  Object.entries(o).forEach(([key, list]) => { if (key.split('|')[0] >= daysAgo(0) && Array.isArray(list)) sending.set(key, list); });
  keepUnsent();
  sending.forEach((list, key) => { A.S.loads[key] = withPending(key, []); list.forEach(c => sendLoad(key, c, 0)); });
}

/* ---------- 配送データの取り込み（荷主様のExcel・CSV → みんなの配送データ）：荷主様だけ ----------
   ファイルは「その日の全部」が入っている約束。ファイルにない行はキャンセルの印を付ける（データは消さない） */
const stampNow = () => { const d = new Date(); return `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const areaKey = a => String(a || '').normalize('NFKC').replace(/\s/g, '');
const placeKey = it => A.stopKey({ ...it, driver: '', driverName: '' });   // 担当に関係なく、同じ日・同じ届け先
const BODY_KEYS = ['date', 'order', 'line', 'dest', 'code', 'site', 'by', 'addr1', 'addr2', 'tel', 'kind', 'area', 'mat', 'thick', 'color', 'product', 'len', 'qty', 'kg'];
// 取り込むと何が変わるかを調べる（まだ何も書き換えない）
C.planImport = function (r) {
  const S = A.S, cutoff = daysAgo(WINDOW_DAYS), rows = r.parsed.filter(p => p.date >= cutoff);
  const byName = new Map(S.drivers.map(d => [nameKey(d.name), d.id]));
  const every = [...S.items, ...S.canceled], existing = new Map(every.filter(i => !i.manual).map(i => [i.id, i])), offIds = new Set(S.canceled.map(i => i.id));
  const atPlace = new Map();   // 同じ届け先にもう決まっている担当
  S.items.forEach(i => { if (i.driver) { const k = placeKey(i); (atPlace.get(k) || atPlace.set(k, new Set()).get(k)).add(i.driver); } });
  const areas = Object.fromEntries(areaInfo().map(x => [x.a, x.driver]));
  const guess = p => { const s = atPlace.get(placeKey(p)); if (s && s.size === 1) return [...s][0]; return areas[areaKey(p.area)] || ''; };
  const p = { rows: rows.length, skipped: r.parsed.length - rows.length, added: [], changed: [], revived: [], canceled: [], kept: [], blocked: [], unknown: new Set(), noDriver: 0, ops: [] };
  const seen = new Set(), oldDates = new Set([...existing.values()].map(i => i.date));
  rows.forEach(q => {
    let id = docId(`${q.date}_${q.order}_${q.line}`), n = 2;
    while (seen.has(id)) id = docId(`${q.date}_${q.order}_${q.line}_${n++}`);
    seen.add(id);
    const ex = existing.get(id), match = q.driverName ? byName.get(nameKey(q.driverName)) || '' : '';
    if (q.driverName && !match) p.unknown.add(q.driverName);
    if (ex && offIds.has(id) && ex.cancel.via !== 'file') { p.blocked.push(ex); return; }   // アプリでキャンセルした行は、古いファイルで復活させない
    const driver = (ex && ex.driver) || match || guess(q);
    if (!driver) p.noDriver++;
    if (!ex) {
      const doc = { ...q, driverName: q.driverName || '', driver, manual: false };
      p.ops.push(['set', id, pick(doc, ITEM_KEYS)]); p.added.push(doc); return;
    }
    const up = {};   // 変わった所だけ送る（同じ時にドライバーが押した「完了」を上書きしない）
    BODY_KEYS.forEach(k => { if (String(ex[k] ?? '') !== String(q[k] ?? '')) up[k] = q[k] ?? ''; });
    const body = Object.keys(up).length > 0;
    if (!ex.driver && driver) up.driver = driver;
    if (q.status === '完了' && ex.status !== '完了') { up.status = '完了'; up.doneAt = q.doneAt || ''; }
    if (offIds.has(id)) { up.cancel = firebase.firestore.FieldValue.delete(); p.revived.push({ ...ex, ...q, id }); }
    else if (body) p.changed.push(q);
    if (Object.keys(up).length) p.ops.push(['update', id, up]);
  });
  // ファイルにない行＝キャンセル。過ぎた日と、届け終わった行はそのまま
  const dates = new Set(rows.map(q => q.date));
  existing.forEach((i, id) => {
    if (!dates.has(i.date) || i.date < A.TODAY || seen.has(id) || offIds.has(id)) return;
    if (i.status === '完了') { p.kept.push(i); return; }
    p.canceled.push(i); p.ops.push(['update', id, { cancel: cancelMark('file') }]);
  });
  p.notify = p.added.filter(q => oldDates.has(q.date));   // その日の最初の取り込みでは、追加のお知らせを流さない
  // 引取は、同じ届け先でも納品とは別の荷物なので、引取どうしだけくらべる
  const pk = i => i.pickup || i.kind === '引取', manual = new Map(S.items.filter(i => i.manual).map(i => [`${pk(i)}|${placeKey(i)}`, i.dest]));
  p.twice = [...new Set(p.added.map(q => manual.get(`${pk(q)}|${placeKey(q)}`)).filter(Boolean))];   // 「納品追加」と同じ届け先
  return p;
};
C.importCSV = async function (r) {
  r.busy = true; A.render();
  try {
    if (!A.S.areas) { const d = await db.collection('meta').doc('areas').get(); A.S.areas = (d.exists && d.data().map) || {}; }
    const p = C.planImport(r);
    await commit(p.ops);
    db.collection('meta').doc('import').set({ file: r.name, at: stampNow(), by: C.name, rows: p.rows }).catch(() => {});
    notice([['キャンセル', p.canceled], ['キャンセル取り消し', p.revived], ['追加', p.notify]]);
    r.applied = true;
    r.result = { rows: p.rows, added: p.added.length, changed: p.changed.length, canceled: p.canceled.length, revived: p.revived.length, kept: p.kept.length, blocked: p.blocked.length, skipped: p.skipped, noDriver: p.noDriver, twice: p.twice, unknown: [...p.unknown] };
    A.toast(`${p.rows}行を取り込みました`);
  } catch (e) { r.error = errText(e); }
  r.busy = false; A.render();
};

/* ---------- キャンセル・元に戻す：荷主様だけ（守りのルールでも止めている） ---------- */
const cancelMark = via => ({ by: C.name, email: C.email, at: stampNow(), via });
C.cancelItems = items => items.length && commit(items.map(i => ['update', i.id, { cancel: cancelMark('app') }]))
  .then(() => { notice([['キャンセル', items]]); A.toast(`${items.length}件をキャンセルにしました`); }).catch(() => {});
C.restoreItems = items => items.length && commit(items.map(i => ['update', i.id, { cancel: firebase.firestore.FieldValue.delete() }]))
  .then(() => { notice([['キャンセル取り消し', items]]); A.toast(`${items.length}件を元に戻しました`); }).catch(() => {});

// 連絡チャットに1通で流す。キャンセル＝送り先・受注番号-行番号・商品名・入り数／追加＝送り先・商品名・入り数。今日から先の分だけ
const NOTICE_MAX = 20;
function notice(parts) {
  const out = [];
  parts.forEach(([title, items]) => {
    const by = new Map();
    items.filter(i => A.dueOf(i) >= A.TODAY).forEach(i => (by.get(i.date) || by.set(i.date, []).get(i.date)).push(i));
    [...by.keys()].sort().forEach(d => {
      const ls = by.get(d).sort((a, b) => String(a.dest).localeCompare(String(b.dest), 'ja') || String(a.order).localeCompare(String(b.order)) || a.line - b.line);
      out.push([`【${title}】${Number(d.slice(5, 7))}/${Number(d.slice(8))}`,
        ...ls.slice(0, NOTICE_MAX).map(i => '・' + [i.dest, title === '追加' ? '' : `${i.order}-${i.line}`, i.product, `入り数${i.qty}`].filter(Boolean).join('　')),
        ...(ls.length > NOTICE_MAX ? [`ほか${ls.length - NOTICE_MAX}件`] : [])].join('\n'));
    });
  });
  if (out.length) { A.chatPost(out.join('\n\n')); A.render(); }
}

/* ---------- 担当エリア（データの「運送会社名称」＝方面）：メンバーの表で管理者が決める ----------
   1つのエリアの担当は1人。まだ決めていないエリアは、最近の配送の8割以上を運んでいる人を担当とみなす */
function areaInfo() {
  const S = A.S, saved = {}, seen = new Map();
  Object.entries(S.areas || {}).forEach(([k, v]) => { saved[areaKey(k)] = v; seen.set(areaKey(k), {}); });
  S.items.forEach(i => {
    const a = areaKey(i.area); if (!a) return;
    const m = seen.get(a) || seen.set(a, {}).get(a);
    if (i.driver) (m[i.driver] ||= new Set()).add(placeKey(i));
  });
  const real = id => S.drivers.some(d => d.id === id) ? id : '';
  return [...seen].sort((x, y) => x[0].localeCompare(y[0], 'ja')).map(([a, m]) => {
    const n = Object.entries(m).map(([id, s]) => [id, s.size]).sort((x, y) => y[1] - x[1]), all = n.reduce((t, x) => t + x[1], 0);
    return { a, driver: real(a in saved ? saved[a] : n.length && n[0][1] >= all * .8 ? n[0][0] : '') };
  });
}
// エリアの担当を変える（id＝新しい担当。空なら担当なし）。今日から先の未割り当てにも、その担当を入れる
function setArea(a, id) {
  const S = A.S, before = S.areas, map = {};
  areaInfo().forEach(x => { if (x.driver) map[x.a] = x.driver; });
  Object.entries(before || {}).forEach(([k, v]) => { if (!(areaKey(k) in map)) map[areaKey(k)] = v; });
  map[a] = id; S.areas = map;
  db.collection('meta').doc('areas').set({ map, by: C.name, at: stampNow() }).catch(e => { S.areas = before; A.toast('保存できませんでした：' + errText(e)); A.render(); });
  const ch = id ? S.items.filter(i => !i.driver && A.dueOf(i) >= A.TODAY && i.status !== '完了' && areaKey(i.area) === a) : [];
  ch.forEach(i => i.driver = id); if (ch.length) C.updateItems(ch, ['driver']);
  const who = S.drivers.find(d => d.id === id);
  A.toast(who ? `${a}の担当を${who.name}さんにしました${ch.length ? `（未割り当ての${ch.length}品目にも入れました）` : ''}` : `${a}の担当を外しました`);
}
function areaCell(m) {
  if (!drives(m)) return '<span class="k">—</span>';
  const ls = areaInfo(), mine = ls.filter(x => x.driver === m.email).map(x => x.a), open = C.areaOpen === m.email;
  return `<button class="inp cl-area" data-cact="areaopen" data-id="${esc(m.email)}" aria-expanded="${open}" aria-label="${esc(m.name || '')}さんの担当エリア"><span>${mine.length ? mine.map(esc).join('、') : '<span class="k">なし</span>'}</span><i aria-hidden="true">${open ? '▴' : '▾'}</i></button>
    ${open ? `<div class="cl-arealist">${ls.map(x => { const o = x.driver && x.driver !== m.email && A.S.drivers.find(d => d.id === x.driver); return `<label><input type="checkbox" data-carea="${esc(x.a)}" data-id="${esc(m.email)}" ${x.driver === m.email ? 'checked' : ''}><span>${esc(x.a)}${o ? `<small>${esc(o.name)}さん</small>` : ''}</span></label>`; }).join('') || '<span class="k">配送データが入ると、エリアが出てきます</span>'}</div>` : ''}`;
}

/* ---------- 3年より古い記録を消す（管理者・1日1回） ---------- */
async function prune() {
  const today = ymd(new Date()), key = 'mu.pruned';
  if (localStorage.getItem(key) === today) return;
  const cut = monthsAgo(KEEP_MONTHS);
  try {
    for (const coll of ['items', 'loads', 'rollcalls', 'photos', 'fuels', 'reports', 'maint', 'dailychecks', 'returns', 'chat']) {
      for (let i = 0; i < 40; i++) {
        const qs = await db.collection(coll).where('date', '<', cut).limit(400).get();
        if (qs.empty) break;
        const b = db.batch(); qs.docs.forEach(d => b.delete(d.ref)); await b.commit();
      }
    }
    localStorage.setItem(key, today);
  } catch (e) { /* 次にログインした時にまたやる */ }
}

/* ---------- 上の帯（名前・ログアウト） ---------- */
C.topbar = function () {
  const S = A.S;
  document.getElementById('data-tag').textContent = `${C.name}（${ROLE[C.role]}）`;
  document.getElementById('data-note').innerHTML = `<button class="cl-link" data-cact="pwopen">パスワードを変える</button><button class="cl-link" data-cact="logout">ログアウト</button>`;
  document.getElementById('me-wrap').innerHTML = C.role === 'admin' && S.view === 'driver' && S.drivers.length
    ? `<label class="note"><select id="me" aria-label="ドライバー切替">${S.drivers.map(d => `<option value="${esc(d.id)}" ${d.id === S.me ? 'selected' : ''}>${d.id === C.email ? '自分（' + esc(d.name) + '）のドライバー画面' : esc(d.name) + 'さんの画面を見る'}</option>`).join('')}</select></label>` : '';
};
C.noDriver = () => `<div class="cl-box"><b>ドライバーがまだ登録されていません</b><div class="k">「従業員・車両」でドライバーを登録すると、ここでドライバーの画面を確かめられます。</div></div>`;

/* ---------- パスワードを変える（本人） ---------- */
function pwDialog() {
  let o = document.getElementById('cl-pwdlg');
  if (o) o.remove();
  o = document.createElement('div'); o.id = 'cl-pwdlg'; o.setAttribute('role', 'dialog'); o.setAttribute('aria-modal', 'true'); o.setAttribute('aria-label', 'パスワードを変える');
  o.innerHTML = `<form class="cl-box" id="cl-pwform">
    <b style="font-size:17px">パスワードを変える</b>
    <label class="f">今のパスワード<input class="inp" id="cl-pw0" type="password" autocomplete="current-password" required></label>
    <label class="f">新しいパスワード <small class="k">6文字以上</small><input class="inp" id="cl-pw1" type="password" autocomplete="new-password" minlength="6" required></label>
    <label class="f">新しいパスワード（もう一度）<input class="inp" id="cl-pw2" type="password" autocomplete="new-password" minlength="6" required></label>
    <label class="row" style="gap:6px;font-size:14px"><input type="checkbox" id="cl-pwshow"> パスワードを表示する</label>
    <div class="cl-msg" id="cl-pwmsg" role="alert"></div>
    <div class="row" style="gap:10px"><button class="btn primary" type="submit" id="cl-pwgo">変える</button><button class="btn" type="button" data-cact="pwclose">やめる</button></div>
  </form>`;
  document.body.appendChild(o);
  document.getElementById('cl-pwshow').onchange = e => ['cl-pw0', 'cl-pw1', 'cl-pw2'].forEach(id => document.getElementById(id).type = e.target.checked ? 'text' : 'password');
  document.getElementById('cl-pw0').focus();
}
async function changePw() {
  const p0 = document.getElementById('cl-pw0').value, p1 = document.getElementById('cl-pw1').value, p2 = document.getElementById('cl-pw2').value;
  const msg = document.getElementById('cl-pwmsg'), go = document.getElementById('cl-pwgo');
  if (p1.length < 6) { msg.textContent = '新しいパスワードは6文字以上にしてください'; return; }
  if (p1 !== p2) { msg.textContent = '新しいパスワードが2つで違っています'; return; }
  if (p1 === p0) { msg.textContent = '今のパスワードと同じです'; return; }
  go.disabled = true; msg.textContent = '変えています…';
  try {
    const u = auth.currentUser;
    await u.reauthenticateWithCredential(firebase.auth.EmailAuthProvider.credential(u.email, p0));   // 本人か確かめてから
    await u.updatePassword(p1);
    document.getElementById('cl-pwdlg').remove();
    A.toast('パスワードを変えました。次のログインから新しいパスワードです');
  } catch (e) {
    msg.textContent = /invalid-credential|wrong-password/.test(e.code || '') ? '今のパスワードが違います' : errText(e);
    go.disabled = false;
  }
}

/* ---------- 従業員（メンバー）の管理：管理者だけ ---------- */
const blank = () => ({ email: '', name: '', role: 'driver', alsoDriver: false, posts: [], vehicle: '', tel: '', license: '', pw: '' });
const postBoxes = (which, posts, role) => role === 'shipper' ? '<span class="k">—</span>' : `<div class="cl-posts">${POSTS.map(p => `<label><input type="checkbox" data-cpost="${p}" data-which="${which}" ${(posts || []).includes(p) ? 'checked' : ''}> ${p}</label>`).join('')}</div>`;
const postText = m => (m.posts || []).filter(p => POSTS.includes(p)).join('<br>');
C.membersHTML = function () {
  const f = C.form || (C.form = blank()), rows = C.members;
  const roleSel = (attr, v) => `<select class="inp" ${attr}>${Object.entries(ROLE).map(([k, n]) => `<option value="${k}" ${v === k ? 'selected' : ''}>${n}</option>`).join('')}</select>`;
  return `<h2>従業員・車両</h2>
  <div class="k">ここに登録した人だけがアプリにログインできます。担当で見られる画面が変わります（荷主様は配送状況と宵積み状況を見る・納品追加・連絡チャット・データの取り込みとキャンセルだけ）。</div>
  <div class="tblwrap"><table class="cl-mem"><thead><tr><th>氏名</th><th>メールアドレス</th><th>担当</th><th>役職</th><th>担当車両</th><th>担当エリア</th><th>電話番号</th><th>免許の期限</th><th></th></tr></thead><tbody>
  ${rows.map(m => C.edit && C.edit.email === m.email ? `<tr>
      <td><input class="inp" data-ce="name" value="${esc(C.edit.name)}"></td><td>${esc(m.email)}</td>
      <td>${m.email === C.email ? ROLE[m.role] : roleSel('data-ce="role"', C.edit.role)}${(m.email === C.email ? m.role : C.edit.role) === 'admin' ? `<label class="row" style="gap:6px;font-size:13px;margin-top:6px"><input type="checkbox" data-ce="alsoDriver" ${C.edit.alsoDriver ? 'checked' : ''}> ドライバーも兼ねる</label>` : ''}</td>
      <td>${postBoxes('e', C.edit.posts, m.email === C.email ? m.role : C.edit.role)}</td>
      <td><input class="inp" data-ce="vehicle" value="${esc(C.edit.vehicle)}" style="width:90px"></td>
      <td>${areaCell(m)}</td>
      <td><input class="inp" data-ce="tel" type="tel" value="${esc(C.edit.tel)}" placeholder="090-0000-0000" style="width:150px"></td>
      <td><input class="inp" data-ce="license" type="date" value="${esc(C.edit.license)}"></td>
      <td class="row" style="gap:6px"><button class="mini" data-cact="msave">保存</button><button class="mini" data-cact="mcancel">やめる</button></td></tr>`
    : `<tr><td><b>${esc(m.name || '')}</b></td><td>${esc(m.email)}</td><td>${esc(ROLE[m.role] || m.role)}${drives(m) && m.role === 'admin' ? '・ドライバー' : ''}</td><td>${postText(m)}</td><td>${esc(m.vehicle || '')}</td><td>${areaCell(m)}</td><td style="white-space:nowrap">${esc(m.tel || '')}</td><td>${m.license ? esc(m.license.replace(/-/g, '/')) : ''}</td>
      <td class="row" style="gap:6px"><button class="mini" data-cact="medit" data-id="${esc(m.email)}">直す</button>${m.email === C.email ? '' : C.confirmDel === m.email
        ? `<button class="mini danger" data-cact="mdel" data-id="${esc(m.email)}">本当に外す</button><button class="mini" data-cact="mdelno">やめる</button>`
        : `<button class="mini" data-cact="mdelask" data-id="${esc(m.email)}">外す</button>`}</td></tr>`).join('')}
  </tbody></table></div>
  ${(free => `<div class="k">担当エリアを選ぶと、荷主様がデータを取り込んだ時に担当が自動で入ります。${free.length ? `<br><b style="color:var(--bad)">担当がいないエリア：${free.map(x => esc(x.a)).join('、')}</b>` : ''}</div>`)(areaInfo().filter(x => !x.driver))}
  <div class="card stack" style="gap:12px"><b>メンバーを追加</b>
    <div class="fgrid">
      <label class="f">メールアドレス <span class="req">必須</span><input class="inp" data-cf="email" type="email" value="${esc(f.email)}" placeholder="例 driver@example.com"></label>
      <label class="f">氏名 <span class="req">必須</span><input class="inp" data-cf="name" value="${esc(f.name)}" placeholder="フルネーム（CSVの担当ドライバー名と同じ書き方）"></label>
      <label class="f">担当${roleSel('data-cf="role"', f.role)}${f.role === 'admin' ? `<label class="row" style="gap:6px;font-size:13px;margin-top:4px"><input type="checkbox" data-cf="alsoDriver" ${f.alsoDriver ? 'checked' : ''}> ドライバーも兼ねる</label>` : ''}</label>
      <div class="f">役職（いくつでも・なしでもOK）${postBoxes('f', f.posts, f.role)}</div>
      <label class="f">担当車両<input class="inp" data-cf="vehicle" value="${esc(f.vehicle)}" placeholder="例 1155"></label>
      <label class="f">電話番号<input class="inp" data-cf="tel" type="tel" value="${esc(f.tel)}" placeholder="例 090-0000-0000"></label>
      <label class="f">免許証の有効期限<input class="inp" data-cf="license" type="date" value="${esc(f.license)}"></label>
      <label class="f">最初のパスワード<input class="inp" data-cf="pw" type="text" autocomplete="off" value="${esc(f.pw)}" placeholder="6文字以上"></label>
    </div>
    <div class="k">役職がある人は、点呼（運行管理者・補助者）や日常点検（両方）・整備記録（整備管理者・補助者）に、氏名の電子印で確認印を押せます。<br>パスワードを入れると、ログインもここで作ります（本人に伝えてください）。空のままなら、Firebaseの画面で作ったログインに担当だけ付けます。<br>「外す」とアプリに入れなくなります（ログイン自体を消すときはFirebaseの画面で）。</div>
    <button class="btn primary" style="align-self:flex-start" data-cact="madd" ${C.busy ? 'disabled' : ''}>${C.busy ? '登録中…' : '登録する'}</button>
  </div>`;
};
async function addMember() {
  const f = C.form, email = f.email.trim().toLowerCase(), name = f.name.trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !name) { A.toast('メールアドレスと氏名を入れてください'); return; }
  if (C.members.find(m => m.email === email)) { A.toast('このメールアドレスはもう登録されています'); return; }
  if (f.pw && f.pw.length < 6) { A.toast('パスワードは6文字以上にしてください'); return; }
  C.busy = true; A.render();
  let note = '';
  try {
    if (f.pw) {   // 自分がログアウトしないように、別の入口でログインを作る
      const sub = firebase.apps.find(a => a.name === 'maker') || firebase.initializeApp(CFG, 'maker');
      await sub.auth().setPersistence(firebase.auth.Auth.Persistence.NONE);
      try { await sub.auth().createUserWithEmailAndPassword(email, f.pw); await sub.auth().signOut(); }
      catch (e) { if (/email-already-in-use/.test(e.code || '')) note = '（ログインはもうあったので、パスワードは変わっていません）'; else throw e; }
    }
    await db.collection('members').doc(email).set({ name, role: f.role, alsoDriver: f.role === 'admin' && !!f.alsoDriver, posts: f.role === 'shipper' ? [] : (f.posts || []), vehicle: f.vehicle.trim(), tel: (f.tel || '').trim(), license: f.license || '' });
    A.toast(`${name}さんを登録しました${note}`);
    C.form = blank();
  } catch (e) { A.toast('登録できませんでした：' + errText(e)); }
  C.busy = false; A.render();
}

/* ---------- ボタン・入力 ---------- */
function onClick(e) {
  const b = e.target.closest('[data-cact]'); if (!b) return;
  const a = b.dataset.cact;
  if (a === 'logout') { stopAll(); auth.signOut(); return; }
  if (a === 'reload') { location.reload(); return; }
  if (a === 'forgot') {
    const email = (document.getElementById('cl-email')?.value || '').trim(), msg = document.getElementById('cl-msg');
    if (!email) { msg.textContent = '先にメールアドレスを入れてから押してください'; return; }
    auth.sendPasswordResetEmail(email).then(() => msg.textContent = `${email} にパスワードを決め直すメールを送りました（迷惑メールも見てください）`, err => msg.textContent = errText(err));
    return;
  }
  if (a === 'madd') { addMember(); return; }
  if (a === 'photo') { showPhoto(b.dataset.id); return; }
  if (a === 'pwopen') { pwDialog(); return; }
  if (a === 'pwclose') { document.getElementById('cl-pwdlg')?.remove(); return; }
  if (a === 'medit') { const m = C.members.find(x => x.email === b.dataset.id); C.edit = { email: m.email, name: m.name || '', role: m.role, alsoDriver: m.alsoDriver === true, posts: (m.posts || []).slice(), vehicle: m.vehicle || '', tel: m.tel || '', license: m.license || '' }; C.confirmDel = null; }
  else if (a === 'areaopen') C.areaOpen = C.areaOpen === b.dataset.id ? null : b.dataset.id;
  else if (a === 'mcancel') C.edit = null;
  else if (a === 'msave') {
    const ed = C.edit; if (!ed.name.trim()) { A.toast('氏名を入れてください'); return; }
    const data = { name: ed.name.trim(), vehicle: ed.vehicle.trim(), tel: (ed.tel || '').trim(), license: ed.license || '' };
    if (ed.email !== C.email) data.role = ed.role;
    const r = data.role || C.members.find(x => x.email === ed.email)?.role;
    data.alsoDriver = r === 'admin' && !!ed.alsoDriver;
    data.posts = r === 'shipper' ? [] : (ed.posts || []);
    db.collection('members').doc(ed.email).update(data).then(() => A.toast('直しました'), err => A.toast('保存できませんでした：' + errText(err)));
    C.edit = null;
  }
  else if (a === 'mdelask') C.confirmDel = b.dataset.id;
  else if (a === 'mdelno') C.confirmDel = null;
  else if (a === 'mdel') { const id = b.dataset.id; db.collection('members').doc(id).delete().then(() => A.toast('メンバーから外しました'), err => A.toast(errText(err))); C.confirmDel = null; }
  A.render();
}
function onInput(e) {
  const el = e.target;
  const v = el.type === 'checkbox' ? el.checked : el.value;
  if (el.dataset.carea) {   // 担当エリアのチェック（押したらすぐ保存）
    if (e.type === 'change') { setArea(el.dataset.carea, v ? el.dataset.id : ''); A.render(); } return;
  }
  if (el.dataset.cpost) {   // 役職のチェック
    const t = el.dataset.which === 'e' ? C.edit : C.form; if (!t) return;
    const set = new Set(t.posts || []); if (v) set.add(el.dataset.cpost); else set.delete(el.dataset.cpost);
    t.posts = POSTS.filter(p => set.has(p)); return;
  }
  if (el.dataset.cf && C.form) C.form[el.dataset.cf] = v;
  if (el.dataset.ce && C.edit) C.edit[el.dataset.ce] = v;
  if (e.type === 'change' && (el.dataset.cf === 'role' || el.dataset.ce === 'role')) A.render();
}

function injectCSS() {
  const s = document.createElement('style');
  s.textContent = `
  body.cl-pre .switch{display:none}
  .cl-box{max-width:400px;margin:12vh auto 0;background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:24px;display:flex;flex-direction:column;gap:14px}
  .cl-brand{font-size:20px;font-weight:700;text-align:center;margin-bottom:4px}
  .cl-box .inp{font-size:16px}
  .cl-msg{min-height:1.2em;color:var(--bad);font-size:14px}
  .cl-link{background:none;border:0;color:var(--info);text-decoration:underline;font:inherit;font-size:13px;padding:4px;cursor:pointer;align-self:center}
  #cl-pwdlg{position:fixed;inset:0;z-index:50;background:rgba(0,0,0,.45);overflow:auto;padding:16px}
  #cl-pwdlg .cl-box{margin-top:8vh}
  #data-note .cl-link + .cl-link{margin-left:10px}
  .cl-posts{display:flex;flex-direction:column;gap:4px;font-size:13px;white-space:nowrap}
  .cl-posts label{display:flex;align-items:center;gap:6px}
  .admin .cl-posts{font-size:15px}
  .admin table.cl-mem{font-size:15px}
  .admin .cl-mem th,.admin .cl-mem td{padding:12px 9px}
  .admin .cl-mem td:nth-child(2){font-size:13px;word-break:break-all;min-width:9em}
  .admin .cl-mem td:nth-child(3){min-width:5.5em}
  .cl-mem [data-ce=name],.cl-mem select[data-ce=role]{min-width:8em}
  .cl-mem td.row{flex-direction:column;align-items:flex-start}
  .cl-mem .cl-area{font-size:15px;padding:8px 10px}
  .cl-area{display:flex;justify-content:space-between;align-items:center;gap:8px;min-width:150px;max-width:200px;text-align:left;cursor:pointer}
  .cl-area i{font-style:normal;color:var(--muted)}
  .cl-arealist{display:flex;flex-direction:column;gap:2px;margin-top:4px;border:1px solid var(--line);border-radius:8px;background:var(--surface);padding:6px 10px;max-height:260px;overflow:auto;max-width:200px}
  .cl-arealist label{display:flex;align-items:center;gap:8px;min-height:38px;cursor:pointer}
  .cl-arealist small{display:block;color:var(--muted);font-size:12px}
  .wrap:has(.admin) #data-note .cl-link{font-size:15px}
  #cl-photo{position:fixed;inset:0;z-index:50;background:rgba(0,0,0,.85);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:16px;color:#fff}
  #cl-photo img{max-width:100%;max-height:85vh;border-radius:8px}
  #cl-photo .cap,#cl-photo .k{color:#fff;font-size:14px}
  body[data-role="driver"] .switch .seg, body[data-role="shipper"] .switch .seg{display:none}`;
  document.head.appendChild(s);
}
})();
