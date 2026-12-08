/**
 * Sổ tài chính gia đình – máy chủ (Google Apps Script)
 *
 * Trang web (GitHub Pages) gọi vào đây bằng POST. Dữ liệu lưu thành một file JSON
 * trong Google Drive của chủ tài khoản, mỗi ngày giữ một bản sao lưu.
 *
 * Đăng nhập bằng mã PIN (đặt trong Cài đặt dự án → Thuộc tính tập lệnh):
 *   PIN_NHI     – mã PIN của Nhi (người quản lý, toàn quyền)
 *   PIN_THEANH  – mã PIN của Thế Anh (người theo dõi)
 * Đổi PIN thì mọi máy đang nhớ đăng nhập của người đó phải nhập lại PIN.
 *
 * Quyền (kiểm tra ở đây, không tin trình duyệt):
 *  - Nhi: toàn quyền.
 *  - Thế Anh: xem tất cả, gửi đề xuất chi, ghi khoản nợ mới.
 *    Chỉ khi Nhi bật followerLogExpense: ghi chi thực tế, hoàn ứng.
 */

var PEOPLE = { N: { person: 'Nhi', role: 'manager', pin: 'PIN_NHI' }, T: { person: 'Thế Anh', role: 'follower', pin: 'PIN_THEANH' } };
var FOLDER_NAME = 'So tai chinh gia dinh - du lieu';
var MAX_FAIL = 5, LOCK_MIN = 15, KEEP_BACKUPS = 120;

function doGet() { return out_({ status: 200, ok: true, app: 'so-tai-chinh' }); }

function doPost(e) {
  var b;
  try { b = JSON.parse((e && e.postData && e.postData.contents) || '{}'); }
  catch (x) { return out_({ status: 400, error: 'Dữ liệu gửi lên không đọc được.' }); }
  try { return out_(handle_(b)); }
  catch (x) { return out_({ status: 500, error: 'Lỗi máy chủ: ' + (x && x.message ? x.message : x) }); }
}

function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function props_() { return PropertiesService.getScriptProperties(); }

function handle_(b) {
  if (b.action === 'login') return login_(b.person, b.pin);
  var who = verify_(b.token);
  if (!who) return { status: 401, error: 'Phiên đăng nhập đã hết hạn hoặc mã PIN đã đổi. Hãy nhập lại PIN.' };
  if (b.action === 'ver') return { status: 200, etag: ver_() };
  if (b.action === 'get') return { status: 200, state: readState_(), etag: ver_(), role: who.role, person: who.person };
  if (b.action === 'put') return put_(who, b);
  return { status: 400, error: 'Thao tác không hợp lệ.' };
}

/* ---------- Đăng nhập bằng PIN ---------- */
function codeOf_(person) { for (var c in PEOPLE) if (PEOPLE[c].person === person) return c; return null; }
function secret_() {
  var p = props_(), s = p.getProperty('SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); p.setProperty('SECRET', s); }
  return s;
}
function sign_(code, pin) {
  var raw = Utilities.computeHmacSha256Signature(code + '|' + pin, secret_());
  return Utilities.base64EncodeWebSafe(raw).replace(/=+$/, '');
}
function login_(person, pin) {
  var code = codeOf_(person);
  if (!code) return { status: 400, error: 'Hãy chọn Nhi hoặc Thế Anh.' };
  var real = String(props_().getProperty(PEOPLE[code].pin) || '').trim();
  if (!real) return { status: 403, error: 'Chưa đặt mã PIN cho ' + person + '. Chủ tài khoản cần thêm ' + PEOPLE[code].pin + ' trong Thuộc tính tập lệnh.' };
  var cache = CacheService.getScriptCache(), key = 'fail_' + code, fails = +(cache.get(key) || 0);
  if (fails >= MAX_FAIL) return { status: 429, error: 'Nhập sai quá nhiều lần. Thử lại sau ' + LOCK_MIN + ' phút.' };
  if (String(pin == null ? '' : pin).trim() !== real) {
    cache.put(key, String(fails + 1), LOCK_MIN * 60);
    return { status: 403, error: 'Mã PIN không đúng.' + (fails + 1 >= MAX_FAIL ? ' Đã khóa ' + LOCK_MIN + ' phút.' : ' Còn ' + (MAX_FAIL - fails - 1) + ' lần thử.') };
  }
  cache.remove(key);
  var w = PEOPLE[code];
  return { status: 200, token: code + '.' + sign_(code, real), person: w.person, role: w.role };
}
function verify_(token) {
  token = String(token || '');
  var i = token.indexOf('.'); if (i < 1) return null;
  var code = token.slice(0, i), w = PEOPLE[code]; if (!w) return null;
  var real = String(props_().getProperty(w.pin) || '').trim(); if (!real) return null;
  return token.slice(i + 1) === sign_(code, real) ? w : null;
}

/* ---------- Lưu trữ trong Google Drive ---------- */
function folder_() {
  var p = props_(), id = p.getProperty('FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (x) {} }
  var f = DriveApp.createFolder(FOLDER_NAME);
  p.setProperty('FOLDER_ID', f.getId());
  return f;
}
function dataFile_(create) {
  var p = props_(), id = p.getProperty('DATA_FILE_ID');
  if (id) { try { return DriveApp.getFileById(id); } catch (x) {} }
  if (!create) return null;
  var f = folder_().createFile('so-tai-chinh.json', 'null', 'application/json');
  p.setProperty('DATA_FILE_ID', f.getId());
  return f;
}
function readState_() {
  var f = dataFile_(false); if (!f) return null;
  var t = f.getBlob().getDataAsString('UTF-8');
  return t && t !== 'null' ? JSON.parse(t) : null;
}
function ver_() { return props_().getProperty('VER') || null; }

/* ---------- Ghi sổ ---------- */
function put_(who, b) {
  var next = b && b.state;
  if (!next || typeof next !== 'object' || !Array.isArray(next.incomes)) return { status: 400, error: 'Dữ liệu không hợp lệ.' };
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { status: 503, error: 'Máy chủ đang bận, thử lại sau.' };
  try {
    var cur = readState_(), ver = ver_();
    if ((b.etag || null) !== (ver || null)) return { status: 409, error: 'conflict', state: cur, etag: ver };
    if (!cur && who.role !== 'manager') return { status: 403, error: 'Nhi cần mở sổ lần đầu trước.' };
    if (who.role === 'follower') {
      var err = followerCheck_(cur, next);
      if (err) return { status: 403, error: err };
    }
    // nhật ký thao tác: máy chủ ghi ai và lúc nào cho các dòng mới; dòng cũ giữ nguyên
    var oldLog = cur && Array.isArray(cur.log) ? cur.log : [];
    if (!Array.isArray(next.log)) next.log = oldLog;
    var k = cur ? newLogCount_(oldLog, next.log) : next.log.length;
    if (k < 0) {
      if (who.role !== 'manager') return { status: 403, error: 'Không được sửa nhật ký thao tác.' };
      k = 0; next.log = oldLog;
    }
    var at = new Date().toISOString();
    var added = cur ? next.log.slice(0, k).map(function (x) { var c = strip_(x); c.by = who.person; c.at = at; return c; }) : [];
    next.log = cur ? added.concat(oldLog.slice(0, next.log.length - k)).slice(0, 500) : next.log.slice(0, 500);

    backup_(cur);
    dataFile_(true).setContent(JSON.stringify(next));
    var v = String(Date.now()) + '-' + Math.floor(Math.random() * 1e6);
    props_().setProperty('VER', v);
    return { status: 200, ok: true, etag: v };
  } finally { lock.releaseLock(); }
}

/* mỗi ngày giữ một bản sao lưu: bản sổ trước lần ghi đầu tiên trong ngày */
function backup_(cur) {
  if (!cur) return;
  var day = Utilities.formatDate(new Date(), 'Asia/Ho_Chi_Minh', 'yyyy-MM-dd'), p = props_();
  if (p.getProperty('BK_DAY') === day) return;
  var dir = folder_(), it = dir.getFoldersByName('sao-luu'), bk = it.hasNext() ? it.next() : dir.createFolder('sao-luu');
  bk.createFile('so-tai-chinh-' + day + '.json', JSON.stringify(cur), 'application/json');
  p.setProperty('BK_DAY', day);
  var files = [], fi = bk.getFiles();
  while (fi.hasNext()) files.push(fi.next());
  files.sort(function (a, b) { return a.getName() < b.getName() ? 1 : -1; });
  files.slice(KEEP_BACKUPS).forEach(function (f) { f.setTrashed(true); });
}

/* ---------- Kiểm tra quyền của Thế Anh ---------- */
function same_(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function empty_(v) { return v == null || (Array.isArray(v) ? v.length === 0 : typeof v === 'object' && Object.keys(v).length === 0); }
function omit_(o, ks) { var c = {}; for (var k in o) if (ks.indexOf(k) < 0) c[k] = o[k]; return c; }
function strip_(x) { return x && typeof x === 'object' ? omit_(x, ['by', 'email', 'at']) : x; }

/* phần mảng cũ phải giữ nguyên, chỉ được thêm phần tử mới ở cuối */
function appendOnly_(o, n, name) {
  if (!Array.isArray(n) || n.length < o.length) return 'Không được xóa ' + name + '.';
  if (!same_(n.slice(0, o.length), o)) return 'Không được sửa hay hủy ' + name + ' đã có.';
  if (n.slice(o.length).some(function (x) { return x && x.voided; })) return 'Dữ liệu mới không hợp lệ.';
  return '';
}
/* số dòng nhật ký mới thêm ở đầu (nhật ký cũ giữ nguyên, có thể bị cắt bớt dòng cũ nhất) */
function newLogCount_(o, n) {
  if (!Array.isArray(n)) return -1;
  var so = o.map(strip_), sn = n.map(strip_);
  for (var k = 0; k <= sn.length; k++) {
    var rest = sn.slice(k);
    if (same_(rest, so.slice(0, rest.length)) && (rest.length === so.length || n.length >= 500)) return k;
  }
  return -1;
}
function followerCheck_(oldS, newS) {
  if (!oldS) return 'Nhi cần mở sổ lần đầu trước.';
  var canLog = !!(oldS.settings && oldS.settings.followerLogExpense);
  var keys = {}; Object.keys(oldS).concat(Object.keys(newS)).forEach(function (k) { keys[k] = 1; });
  for (var k in keys) {
    var o = oldS[k], n = newS[k];
    if (same_(o, n) || (o === undefined && empty_(n))) continue;
    if (k === 'log') { if (newLogCount_(o || [], n) < 0) return 'Không được sửa nhật ký thao tác.'; continue; }
    if (k === 'proposals') {
      var e1 = appendOnly_(o || [], n, 'đề xuất'); if (e1) return e1;
      var add = n.slice((o || []).length);
      for (var i = 0; i < add.length; i++) { var x = add[i];
        if (x.proposer !== 'Thế Anh' || x.approval !== 'pending' || x.decisionNote || x.decidedAt || x.catId)
          return 'Đề xuất mới phải do Thế Anh gửi và ở trạng thái chờ duyệt.'; }
      continue;
    }
    if (k === 'debts') { var e2 = appendOnly_(o || [], n, 'khoản nợ'); if (e2) return e2; continue; }
    if (k === 'refunds') {
      if (!canLog) return 'Nhi chưa bật quyền ghi chi thực tế cho Thế Anh.';
      var e3 = appendOnly_(o || [], n, 'khoản hoàn ứng'); if (e3) return e3;
      continue;
    }
    if (k === 'expenses') {
      if (!canLog) return 'Nhi chưa bật quyền ghi chi thực tế cho Thế Anh.';
      var ol = o || [];
      if (!Array.isArray(n) || n.length < ol.length) return 'Không được xóa khoản chi.';
      for (var j = 0; j < ol.length; j++) {
        var a = ol[j], bb = n[j];
        if (same_(a, bb)) continue;
        // chỉ được cập nhật số tiền và trạng thái chốt của khoản tạm ứng khi hoàn ứng
        if (!a.advance || a.voided || bb.voided || !same_(omit_(a, ['amount', 'advClosed']), omit_(bb, ['amount', 'advClosed'])))
          return 'Không được sửa hay hủy khoản chi đã có.';
        var refunded = (newS.refunds || []).filter(function (r) { return r.expenseId === a.id && !r.voided; }).reduce(function (s, r) { return s + r.amount; }, 0);
        if (bb.amount !== a.advanceGiven - refunded || (a.advClosed && !bb.advClosed)) return 'Số hoàn ứng không khớp.';
      }
      var addE = n.slice(ol.length);
      for (var m = 0; m < addE.length; m++) {
        if (addE[m].voided) return 'Dữ liệu mới không hợp lệ.';
        if (addE[m].proposalId) return 'Chỉ Nhi được giải ngân đề xuất.';
        if (addE[m].exception) return 'Chỉ Nhi được duyệt chi ngoại lệ.';
      }
      continue;
    }
    return 'Bạn không có quyền thay đổi phần này (' + k + ').';
  }
  return '';
}

/* Chạy thử một lần trong trình soạn thảo để cấp quyền Drive (không bắt buộc). */
function kiemTra() {
  Logger.log('PIN Nhi: ' + (props_().getProperty('PIN_NHI') ? 'đã đặt' : 'CHƯA ĐẶT'));
  Logger.log('PIN Thế Anh: ' + (props_().getProperty('PIN_THEANH') ? 'đã đặt' : 'CHƯA ĐẶT'));
  Logger.log('Thư mục dữ liệu: ' + folder_().getUrl());
}
