/**
 * ==========================================================================
 * SCアプリ（シフト・スキル統合管理） GAS API【本番版】
 * --------------------------------------------------------------------------
 * ・このWebアプリは Cloudflare Pages Functions（/api）からのみ呼び出される前提です。
 *   秘密キー（PROXY_SECRET）が一致しないリクエストはすべて拒否します。
 * ・利用者の本人確認は「署名付きトークン」で行い、送信者の社員番号・拠点・権限は
 *   リクエストの申告ではなく、トークンと社員マスタから判定します。
 * ・パスワードはハッシュ化（ソルト＋秘密の追加キー）して保存します。
 * ・初回は GASエディタで setupProduction() を1回実行してください（SETUP.md 参照）。
 * ==========================================================================
 */

// ==========================================
// 1. 設定値
// ==========================================
var TZ = 'Asia/Tokyo';

var SESSION_HOURS = 10;               // ログインの有効時間（時間）
var LOGIN_MAX_FAILS_PER_ID = 5;       // 同一社員番号の連続失敗でロック
var LOGIN_MAX_FAILS_PER_IP = 100;     // 同一接続元からの失敗回数でロック（センターのWi-Fiは全員が同じ接続元になるため多めに設定）
var LOGIN_LOCK_SECONDS = 900;         // ロック時間（15分）
var LOCK_WAIT_MS = 3000;              // 書き込み処理の順番待ち（超えたら「混雑」で利用者側が自動再試行）
var REQUEST_CACHE_SECONDS = 21600;    // 同じ送信の二重登録防止の保持時間（6時間＝上限）
var HASH_ITERATIONS = 50;             // パスワードハッシュの反復回数
var CALL_INTERVAL_SECONDS = 20;       // 同じ人の呼出の最短間隔
var MAX_TEXT_LENGTH = 300;            // 自由記入欄の最大文字数
var SHIFT_DEADLINE_DAY = 25;          // 翌月分の希望シフト締切（当月◯日 23:59）※アプリ側と同じ値にすること
var SHIFT_HOURS = [9, 10, 11, 12, 13, 14, 15, 16];
var RECENT_LIKE_ROWS = 15000;         // ログイン時に読む いいね履歴の行数（全員が上限まで送っても約2.8週間分。今週分の判定に十分）
var DEFAULT_LIKE_LIMIT = 5;           // 1週間のいいね送信上限（社員マスタH列が空欄の場合）
// ※ 週は月曜0:00〜日曜23:59（日本時間）。同じ相手へは週1回まで
var LIKE_HISTORY_PAGE_SIZE = 30;      // 「もっと見る」1回で返す件数
var LIKE_HISTORY_MAX_SCAN = 20000;    // 「もっと見る」1回で遡る最大行数
var LIKE_TOTALS_SHEET = 'いいね累計';
var DATA_RETENTION_MONTHS = 24;       // 保存期間（2年）。いいね履歴は対象外（全件保存）
var LUNCH_START_MIN = 12 * 60;        // 昼休憩の時間帯（この時間帯をまたぐ勤務は「休1h」と表示）
var LUNCH_END_MIN = 13 * 60;
var RECENT_ABSENCE_ROWS = 5000;       // ログイン時に読む 欠勤連絡の行数

var VALID_ROLES = ['staff', 'center_admin', 'super_admin'];
var DAY_NAMES_MON_FIRST = ['月', '火', '水', '木', '金', '土', '日'];

// 呼出理由（アプリ側の CALL_REASONS と id を一致させる）
var CALL_REASONS = {
  1: { label: '【緊急】 怪我・トラブル', priority: '高' },
  2: { label: '【優先】 機器不良', priority: '中' },
  3: { label: '【確認】 在庫確認', priority: '低' },
  4: { label: '【相談】 その他', priority: '低' }
};

// 書き込みを伴う処理（排他制御・二重送信防止の対象）
var WRITE_ACTIONS = ['changePassword', 'submitShift', 'sendLike', 'reportAbsence', 'callStaff', 'resolveCall'];

// 社員マスタの列（0始まり）
var COL = {
  ID: 0,          // A 社員番号
  INIT_PW: 1,     // B 初期パスワード（登録後、自動でハッシュ化して消去）
  NAME: 2,        // C 氏名
  CENTER_ID: 3,   // D センターID
  CENTER: 4,      // E センター名
  ROLE: 5,        // F 権限
  WAGE: 6,        // G 時給
  LIKE_LIMIT: 7,  // H 1週間のいいね上限
  HASH: 8,        // I パスワードハッシュ（自動）
  SALT: 9,        // J ソルト（自動）
  MUST_CHANGE: 10,// K 要変更（自動）
  PW_VER: 11,     // L パスワード版（自動）
  DISABLED: 12    // M 利用停止（「停止」または TRUE で停止）
};
var MASTER_HEADERS = ['社員番号', '初期パスワード（登録後自動消去）', '氏名', 'センターID', 'センター名', '権限', '時給', '1週間のいいね上限',
  'パスワードハッシュ（自動）', 'ソルト（自動）', '要変更（自動）', 'パスワード版（自動）', '利用停止'];

// ==========================================
// 2. 共通ヘルパー
// ==========================================
function toStr(v) {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

function isTrue(v) {
  if (v === true) return true;
  var s = toStr(v).toUpperCase();
  return s === 'TRUE' || s === '1' || s === '停止' || s === 'はい';
}

function isValidDate(v) {
  return v instanceof Date && !isNaN(v.getTime());
}

function getCurrentYm() {
  return Utilities.formatDate(new Date(), TZ, 'yyyy-MM');
}

function getTodayKey() {
  return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
}

function getDayNameJa(dateObj) {
  var u = Number(Utilities.formatDate(dateObj, TZ, 'u'));
  return DAY_NAMES_MON_FIRST[u - 1] || '';
}

function normalizeRole(v) {
  var r = toStr(v);
  return VALID_ROLES.indexOf(r) !== -1 ? r : 'staff';
}

/**
 * スプレッドシートに書き込む自由記入テキストの無害化
 * ・長さ制限、制御文字の除去
 * ・「=」「+」「-」「@」で始まる文字列は数式として解釈されないよう先頭に ' を付ける
 */
function safeText(v, maxLen) {
  var s = toStr(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  s = s.slice(0, maxLen || MAX_TEXT_LENGTH);
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return s;
}

function constantTimeEquals(a, b) {
  a = String(a || '');
  b = String(b || '');
  if (!a || !b || a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function bytesToHex(bytes) {
  return bytes.map(function(b) {
    var v = b < 0 ? b + 256 : b;
    return (v < 16 ? '0' : '') + v.toString(16);
  }).join('');
}

function jsonOut(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}

function appError(code, message, extra) {
  var e = new Error(message);
  e.isAppError = true;
  e.payload = { success: false, code: code, message: message };
  if (extra) {
    Object.keys(extra).forEach(function(k) { e.payload[k] = extra[k]; });
  }
  return e;
}

var _secretCache = {};
function getSecret(name) {
  if (_secretCache[name]) return _secretCache[name];
  var v = PropertiesService.getScriptProperties().getProperty(name);
  if (!v) throw appError('CONFIG', 'サーバーの初期設定が完了していません。管理者に連絡してください。');
  _secretCache[name] = v;
  return v;
}

// ==========================================
// 3. パスワード・トークン
// ==========================================
function hashPassword(password, salt) {
  var pepper = getSecret('PASSWORD_PEPPER');
  var h = String(salt) + ':' + String(password);
  for (var i = 0; i < HASH_ITERATIONS; i++) {
    h = bytesToHex(Utilities.computeHmacSha256Signature(h, pepper));
  }
  return h;
}

function validateNewPassword(newPw, userId, currentPw) {
  if (newPw.length < 8 || newPw.length > 64) return 'パスワードは8文字以上64文字以内で設定してください。';
  if (!/[A-Za-z]/.test(newPw) || !/[0-9]/.test(newPw)) return 'パスワードは英字と数字を両方含めてください。';
  if (newPw === userId) return '社員番号と同じパスワードは使用できません。';
  if (newPw === currentPw) return '現在と異なるパスワードを設定してください。';
  if (/\s/.test(newPw)) return 'パスワードに空白は使用できません。';
  return '';
}

function signToken(payloadObj) {
  var body = Utilities.base64EncodeWebSafe(JSON.stringify(payloadObj), Utilities.Charset.UTF_8);
  var sig = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(body, getSecret('SESSION_SECRET')));
  return body + '.' + sig;
}

function verifyToken(token) {
  if (!token || token.length > 2000) return null;
  var parts = token.split('.');
  if (parts.length !== 2) return null;
  var expected = Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(parts[0], getSecret('SESSION_SECRET')));
  if (!constantTimeEquals(expected, parts[1])) return null;
  try {
    var json = Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString('UTF-8');
    var payload = JSON.parse(json);
    if (!payload || typeof payload.exp !== 'number' || payload.exp < Date.now()) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

function issueToken(userId, row, mustChange) {
  var now = Date.now();
  return signToken({
    u: userId,
    pv: toStr(row[COL.PW_VER]) || '1',
    mc: mustChange ? 1 : 0,
    iat: now,
    exp: now + SESSION_HOURS * 3600 * 1000
  });
}

// ==========================================
// 4. 社員マスタ
// ==========================================
function loadMaster(ss) {
  var sheet = ss.getSheetByName('社員マスタ');
  if (!sheet) throw appError('CONFIG', 'シート「社員マスタ」が見つかりません。');
  var lastCol = Math.max(sheet.getLastColumn(), MASTER_HEADERS.length);
  var rows = sheet.getRange(1, 1, Math.max(sheet.getLastRow(), 1), lastCol).getValues();
  var byId = {};
  for (var i = 1; i < rows.length; i++) {
    var id = toStr(rows[i][COL.ID]);
    if (id) byId[id] = { rowNum: i + 1, row: rows[i] };
  }
  return { sheet: sheet, rows: rows, byId: byId };
}

function userFromRow(row) {
  var limitCell = row[COL.LIKE_LIMIT];
  return {
    id: toStr(row[COL.ID]),
    name: toStr(row[COL.NAME]),
    centerId: toStr(row[COL.CENTER_ID]),
    center: toStr(row[COL.CENTER]),
    role: normalizeRole(row[COL.ROLE]),
    hourlyWage: Number(row[COL.WAGE]) || 0,
    weeklyLikeLimit: (limitCell === '' || limitCell === null) ? DEFAULT_LIKE_LIMIT : (Number(limitCell) || 0)
  };
}

function isDisabled(row) {
  return isTrue(row[COL.DISABLED]);
}

/** トークンから本人を特定（社員マスタの最新状態で再確認） */
function authenticate(params, master, allowMustChange) {
  var p = verifyToken(toStr(params.token));
  if (!p) throw appError('AUTH', 'ログインの有効期限が切れました。再度ログインしてください。');
  var entry = master.byId[toStr(p.u)];
  if (!entry || isDisabled(entry.row)) throw appError('AUTH', 'このアカウントは利用できません。管理者に連絡してください。');
  if ((toStr(entry.row[COL.PW_VER]) || '1') !== toStr(p.pv)) {
    throw appError('AUTH', 'パスワードが変更されたため、再度ログインしてください。');
  }
  if (p.mc && !allowMustChange) throw appError('PASSWORD_CHANGE_REQUIRED', 'パスワードの変更が必要です。');
  return userFromRow(entry.row);
}

/** 初期パスワード（B列）をハッシュ化して保存し、B列を消去する（1行分） */
function migrateRowPassword(sheet, rowNum, row) {
  var initPw = toStr(row[COL.INIT_PW]);
  if (!initPw) return false;
  var salt = Utilities.getUuid();
  var hash = hashPassword(initPw, salt);
  var newVer = String((Number(row[COL.PW_VER]) || 0) + 1);
  sheet.getRange(rowNum, COL.INIT_PW + 1).setValue('');
  sheet.getRange(rowNum, COL.HASH + 1, 1, 4).setValues([[hash, salt, true, newVer]]);
  row[COL.INIT_PW] = '';
  row[COL.HASH] = hash;
  row[COL.SALT] = salt;
  row[COL.MUST_CHANGE] = true;
  row[COL.PW_VER] = newVer;
  return true;
}

// ==========================================
// 5. エントリポイント
// ==========================================
function doGet(e) {
  return ContentService.createTextOutput('ok');
}

function doPost(e) {
  var params;
  try {
    params = JSON.parse(e.postData.contents);
  } catch (err) {
    return jsonOut({ success: false, code: 'BAD_REQUEST', message: '不正なリクエストです。' });
  }

  try {
    // Cloudflare（中継）以外からの直接アクセスを拒否
    if (!constantTimeEquals(toStr(params.proxySecret), getSecret('PROXY_SECRET'))) {
      return jsonOut({ success: false, code: 'FORBIDDEN', message: '不正なリクエストです。' });
    }

    var action = toStr(params.action);
    var ss = SpreadsheetApp.getActiveSpreadsheet();

    if (WRITE_ACTIONS.indexOf(action) !== -1) {
      return jsonOut(runWriteAction(action, params, ss));
    }

    switch (action) {
      case 'login':
        return jsonOut(actionLogin(params, ss));
      case 'getInitialData': {
        var master = loadMaster(ss);
        var user = authenticate(params, master, false);
        var data = buildInitialData(ss, user, master);
        data.success = true;
        data.user = user;
        return jsonOut(data);
      }
      case 'getLikeHistory': {
        var master2 = loadMaster(ss);
        var user2 = authenticate(params, master2, false);
        return jsonOut(actionGetLikeHistory(params, ss, user2));
      }
      default:
        return jsonOut({ success: false, code: 'BAD_REQUEST', message: '不正なリクエストです。' });
    }
  } catch (err) {
    if (err && err.isAppError) return jsonOut(err.payload);
    console.error(err && err.stack ? err.stack : err);
    return jsonOut({ success: false, code: 'SERVER_ERROR', message: 'サーバーでエラーが発生しました。時間をおいて再度お試しください。' });
  }
}

/**
 * 書き込み処理の共通ラッパー
 * ・排他制御：順番待ちが LOCK_WAIT_MS を超えたら BUSY（利用者の画面側が自動で再試行）
 *   → 待機中の実行が溜まってGASの同時実行上限に達するのを防ぐ
 * ・二重送信防止：同じ requestId の再送には前回の結果を返す
 * ・チャット通知など時間のかかる処理はロック解除後に実行（_after）
 */
function runWriteAction(action, params, ss) {
  var requestId = toStr(params.requestId).slice(0, 80);
  var cache = CacheService.getScriptCache();
  var cacheKey = requestId ? 'req_' + requestId : '';

  if (cacheKey) {
    var cached = cache.get(cacheKey);
    if (cached) return JSON.parse(cached);
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    throw appError('BUSY', '混み合っています。', { retryable: true });
  }

  var result;
  var after = null;
  try {
    if (cacheKey) {
      var cached2 = cache.get(cacheKey);
      if (cached2) return JSON.parse(cached2);
    }

    var master = loadMaster(ss);
    var user = authenticate(params, master, action === 'changePassword');

    switch (action) {
      case 'changePassword': result = actionChangePassword(params, ss, user, master); break;
      case 'submitShift':    result = actionSubmitShift(params, ss, user); break;
      case 'sendLike':       result = actionSendLike(params, ss, user, master); break;
      case 'reportAbsence':  result = actionReportAbsence(params, ss, user); break;
      case 'callStaff':      result = actionCallStaff(params, ss, user, master); break;
      case 'resolveCall':    result = actionResolveCall(params, ss, user); break;
      default: throw appError('BAD_REQUEST', '不正なリクエストです。');
    }

    if (result && result._after) {
      after = result._after;
      delete result._after;
    }
    if (cacheKey && result && result.success) {
      cache.put(cacheKey, JSON.stringify(result), REQUEST_CACHE_SECONDS);
    }
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }

  if (after) {
    try {
      var extra = after();
      if (extra) Object.keys(extra).forEach(function(k) { result[k] = extra[k]; });
    } catch (e) {
      console.error(e);
    }
  }
  return result;
}

// ==========================================
// 6. ログイン・パスワード
// ==========================================
function actionLogin(params, ss) {
  var id = toStr(params.id).slice(0, 50);
  var pw = toStr(params.password).slice(0, 200);
  if (!id || !pw) throw appError('BAD_REQUEST', '社員番号とパスワードを入力してください。');

  var cache = CacheService.getScriptCache();
  var idKey = 'lf_' + id;
  var ip = toStr(params.clientIp).slice(0, 100);
  var ipKey = ip ? 'lfip_' + ip : '';
  var idFails = Number(cache.get(idKey) || 0);
  var ipFails = ipKey ? Number(cache.get(ipKey) || 0) : 0;

  if (idFails >= LOGIN_MAX_FAILS_PER_ID || ipFails >= LOGIN_MAX_FAILS_PER_IP) {
    throw appError('LOCKED', 'ログインに続けて失敗したため、一時的にロックしています。15分ほど時間をおいてから再度お試しください。');
  }

  var master = loadMaster(ss);
  var entry = master.byId[id];
  var ok = false;

  if (entry && !isDisabled(entry.row)) {
    var storedHash = toStr(entry.row[COL.HASH]);
    var initPw = toStr(entry.row[COL.INIT_PW]);
    if (initPw) {
      // 管理者が初期パスワードを登録（再発行）した直後：照合後にハッシュ化して保存
      if (constantTimeEquals(pw, initPw)) {
        var lock = LockService.getScriptLock();
        if (!lock.tryLock(LOCK_WAIT_MS)) throw appError('BUSY', '混み合っています。', { retryable: true });
        try {
          migrateRowPassword(master.sheet, entry.rowNum, entry.row);
          SpreadsheetApp.flush();
        } finally {
          lock.releaseLock();
        }
        ok = true;
      }
    } else if (storedHash) {
      ok = constantTimeEquals(hashPassword(pw, toStr(entry.row[COL.SALT])), storedHash);
    }
  } else {
    hashPassword(pw, 'dummy-salt'); // 存在しないIDでも処理時間を揃える
  }

  if (!ok) {
    cache.put(idKey, String(idFails + 1), LOGIN_LOCK_SECONDS);
    if (ipKey) cache.put(ipKey, String(ipFails + 1), LOGIN_LOCK_SECONDS);
    throw appError('INVALID_LOGIN', '社員番号またはパスワードが正しくありません。');
  }

  cache.remove(idKey);
  var user = userFromRow(entry.row);
  var mustChange = isTrue(entry.row[COL.MUST_CHANGE]);
  var token = issueToken(user.id, entry.row, mustChange);

  if (mustChange) {
    return { success: true, token: token, mustChangePassword: true, user: user };
  }
  var data = buildInitialData(ss, user, master);
  data.success = true;
  data.token = token;
  data.mustChangePassword = false;
  data.user = user;
  return data;
}

function actionChangePassword(params, ss, user, master) {
  var entry = master.byId[user.id];
  var currentPw = toStr(params.currentPassword).slice(0, 200);
  var newPw = String(params.newPassword || '');

  var storedHash = toStr(entry.row[COL.HASH]);
  if (!storedHash || !constantTimeEquals(hashPassword(currentPw, toStr(entry.row[COL.SALT])), storedHash)) {
    throw appError('INVALID_PASSWORD', '現在のパスワードが正しくありません。');
  }
  var policyError = validateNewPassword(newPw, user.id, currentPw);
  if (policyError) throw appError('WEAK_PASSWORD', policyError);

  var salt = Utilities.getUuid();
  var hash = hashPassword(newPw, salt);
  var newVer = String((Number(entry.row[COL.PW_VER]) || 1) + 1);
  master.sheet.getRange(entry.rowNum, COL.HASH + 1, 1, 4).setValues([[hash, salt, false, newVer]]);
  entry.row[COL.HASH] = hash;
  entry.row[COL.SALT] = salt;
  entry.row[COL.MUST_CHANGE] = false;
  entry.row[COL.PW_VER] = newVer;

  var data = buildInitialData(ss, user, master);
  data.success = true;
  data.token = issueToken(user.id, entry.row, false);
  data.user = user;
  return data;
}

// ==========================================
// 7. ログイン後の初期データ（権限に応じて返却範囲を限定）
// ==========================================
function buildInitialData(ss, user, master) {
  var staffList = [];
  var likeTargets = [];
  for (var j = 1; j < master.rows.length; j++) {
    var row = master.rows[j];
    var rowId = toStr(row[COL.ID]);
    if (!rowId || isDisabled(row)) continue;
    var rowCenter = toStr(row[COL.CENTER]);
    var rowRole = normalizeRole(row[COL.ROLE]);
    if (rowCenter !== user.center) continue;
    var person = { id: rowId, name: toStr(row[COL.NAME]), center: rowCenter };
    if (rowRole === 'center_admin') staffList.push(person);
    if (rowId !== user.id && rowRole !== 'super_admin') likeTargets.push(person);
  }

  var messageGroups = loadMessageGroups(ss);

  // 確定シフト（本人分のみ）
  var confirmedShifts = [];
  var matrixShiftSheet = ss.getSheetByName('確定シフト表');
  if (matrixShiftSheet && matrixShiftSheet.getLastRow() >= 2) {
    var mRange = matrixShiftSheet.getDataRange();
    var mRows = mRange.getValues();
    var mDisp = mRange.getDisplayValues();
    var headers = mRows[0];
    for (var r = 1; r < mRows.length; r++) {
      if (toStr(mRows[r][0]) !== user.id) continue;
      var defaultTask = toStr(mRows[r][3]) || '現場作業';
      for (var c = 4; c < headers.length; c++) {
        var cellVal = toStr(mDisp[r][c]);
        if (!cellVal) continue;
        var dateObj = parseHeaderDate(headers[c]);
        if (!dateObj) continue;
        var parts = cellVal.split('/');
        confirmedShifts.push({
          id: 'cs_' + r + '_' + c,
          date: Utilities.formatDate(dateObj, TZ, 'yyyy-MM-dd'),
          dayOfWeek: getDayNameJa(dateObj),
          timeRange: parts[0].trim(),
          task: parts[1] ? parts[1].trim() : defaultTask
        });
      }
      break;
    }
  }

  // いいね履歴（本部：全件／所長：自センター／パート：本人の送受信分）
  var allMessages = [];
  var likeSentCount = 0;               // 今週（月曜始まり）の送信件数
  var thisWeekKey = getWeekKey(new Date());
  var likeSentToThisWeek = [];
  var likeHistoryCursor = '';
  var likeSheet = ss.getSheetByName('いいね履歴');
  if (likeSheet && likeSheet.getLastRow() >= 2) {
    // 直近の行だけを読む（履歴が増えてもログインが遅くならないようにする）
    var likeRecent = getRecentRows(likeSheet, RECENT_LIKE_ROWS, 7);
    // これより前の行（と保管ファイル）は「もっと見る」で取得
    if (likeRecent.startRow > 2) likeHistoryCursor = 'M:' + likeRecent.startRow;
    var likeRows = likeRecent.values;
    for (var l = likeRows.length - 1; l >= 0; l--) {
      var lr = likeRows[l];
      if (!lr[0]) continue;
      var sentVal = lr[0];
      var fromId = toStr(lr[2]);
      var toIdL = toStr(lr[4]);
      var lCenter = toStr(lr[1]);
      if (fromId === user.id && isValidDate(sentVal) && getWeekKey(sentVal) === thisWeekKey) {
        likeSentCount++;
        if (likeSentToThisWeek.indexOf(toIdL) === -1) likeSentToThisWeek.push(toIdL);
      }
      var canSee = user.role === 'super_admin' ||
        (user.role === 'center_admin' && lCenter === user.center) ||
        toIdL === user.id || fromId === user.id;
      if (!canSee || allMessages.length >= 500) continue;
      allMessages.push({
        id: likeRecent.startRow + l,
        sentAt: isValidDate(sentVal) ? Utilities.formatDate(sentVal, TZ, 'M/d HH:mm') : toStr(sentVal),
        center: lCenter,
        fromId: fromId,
        fromName: toStr(lr[3]),
        toId: toIdL,
        toName: toStr(lr[5]),
        text: toStr(lr[6])
      });
    }
  }

  // メインのシートを最後まで読んだ場合でも、保管ファイルがあれば「もっと見る」を出す
  if (!likeHistoryCursor && getLikeArchiveList().length > 0) likeHistoryCursor = 'A:0:0';

  // 欠勤・遅刻連絡（本部：全件／所長：自センター／パート：本人分）
  var absenceReports = [];
  var aSheet = ss.getSheetByName('欠勤連絡');
  if (aSheet && aSheet.getLastRow() >= 2) {
    var aRecent = getRecentRows(aSheet, RECENT_ABSENCE_ROWS, 8);
    var aRows = aRecent.values;
    var aDisp = aRecent.display;
    for (var a = aRows.length - 1; a >= 0; a--) {
      if (!aRows[a][0]) continue;
      var aCenter = toStr(aRows[a][1]);
      var aUser = toStr(aRows[a][2]);
      if (!(user.role === 'super_admin' || (user.role === 'center_admin' && aCenter === user.center) || aUser === user.id)) continue;
      var rep = {
        id: aRecent.startRow + a,
        center: toStr(aRows[a][1]),
        userId: toStr(aRows[a][2]),
        userName: toStr(aRows[a][3]),
        targetDate: isValidDate(aRows[a][4]) ? Utilities.formatDate(aRows[a][4], TZ, 'yyyy-MM-dd') : toStr(aDisp[a][4]),
        type: toStr(aRows[a][5]),
        reason: toStr(aDisp[a][7]),
        reportedAt: isValidDate(aRows[a][0]) ? Utilities.formatDate(aRows[a][0], TZ, 'HH:mm') : toStr(aDisp[a][0])
      };
      var arr = toStr(aDisp[a][6]);
      if (arr && arr !== '-') rep.arrivalTime = arr;
      var canSeeAbs = user.role === 'super_admin' ||
        (user.role === 'center_admin' && rep.center === user.center) ||
        rep.userId === user.id;
      if (canSeeAbs && absenceReports.length < 300) absenceReports.push(rep);
    }
  }

  return {
    staffList: staffList,
    likeTargets: likeTargets,
    messageGroups: messageGroups,
    confirmedShifts: confirmedShifts,
    allMessages: allMessages,
    absenceReports: absenceReports,
    likeSentCount: likeSentCount,
    likeSentToThisWeek: likeSentToThisWeek,
    likeHistoryCursor: likeHistoryCursor,
    likeTotals: getLikeTotals(ss, user.id),
    workHistory: loadWorkHistorySafely(ss, user)
  };
}

/** 勤務実績（パートのみ）。取得に失敗してもログインは止めない */
function loadWorkHistorySafely(ss, user) {
  if (user.role !== 'staff') return null;
  try {
    return getWorkHistory(ss, user.id);
  } catch (e) {
    console.error(e);
    return { updatedAt: '', months: [], error: true };
  }
}

/** 2行目以降のうち、末尾から最大 maxRows 行を読む */
function getRecentRows(sheet, maxRows, numCols) {
  var lastRow = sheet.getLastRow();
  var startRow = Math.max(2, lastRow - maxRows + 1);
  var n = lastRow - startRow + 1;
  if (n <= 0) return { startRow: startRow, values: [], display: [] };
  var range = sheet.getRange(startRow, 1, n, numCols);
  return { startRow: startRow, values: range.getValues(), display: range.getDisplayValues() };
}

function loadMessageGroups(ss) {
  var msgSheet = ss.getSheetByName('定型メッセージ');
  if (!msgSheet) return [];
  var msgRows = msgSheet.getDataRange().getValues();
  var groupMap = {};
  var order = [];
  for (var k = 1; k < msgRows.length; k++) { // 1行目は見出し
    var cat = toStr(msgRows[k][0]);
    var txt = toStr(msgRows[k][1]);
    if (!cat || !txt) continue;
    if (!groupMap[cat]) { groupMap[cat] = []; order.push(cat); }
    groupMap[cat].push(txt);
  }
  return order.map(function(key) { return { label: key, options: groupMap[key] }; });
}

function parseHeaderDate(h) {
  if (isValidDate(h)) return h;
  var s = toStr(h);
  var full = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (full) return new Date(Number(full[1]), Number(full[2]) - 1, Number(full[3]));
  var md = s.match(/(\d{1,2})\/(\d{1,2})/);
  if (md) return new Date(new Date().getFullYear(), Number(md[1]) - 1, Number(md[2]));
  return null;
}

// ==========================================
// 8. 希望シフト提出（集計表は5分ごとのトリガーで更新）
// ==========================================
function getShiftMonthWindow() {
  var now = new Date();
  var y = Number(Utilities.formatDate(now, TZ, 'yyyy'));
  var m = Number(Utilities.formatDate(now, TZ, 'M'));
  var d = Number(Utilities.formatDate(now, TZ, 'd'));
  var hm = Utilities.formatDate(now, TZ, 'HH:mm:ss');
  var nextY = m === 12 ? y + 1 : y;
  var nextM = m === 12 ? 1 : m + 1;
  var deadlinePassed = d > SHIFT_DEADLINE_DAY || (d === SHIFT_DEADLINE_DAY && hm > '23:59:59');
  return {
    current: y + '-' + ('0' + m).slice(-2),
    next: nextY + '-' + ('0' + nextM).slice(-2),
    nextClosed: deadlinePassed
  };
}

function actionSubmitShift(params, ss, user) {
  var ym = normalizeYearMonthValue(params.targetMonth);
  var win = getShiftMonthWindow();
  if (ym !== win.current && ym !== win.next) throw appError('BAD_REQUEST', '対象月が正しくありません。');
  if (ym === win.next && win.nextClosed) throw appError('DEADLINE', '提出締切を過ぎているため提出できません。');

  var year = Number(ym.slice(0, 4));
  var month = Number(ym.slice(5, 7));
  var daysInMonth = new Date(year, month, 0).getDate();
  var todayKey = getTodayKey();
  var raw = (params.shiftDates && typeof params.shiftDates === 'object') ? params.shiftDates : {};

  var cleaned = {};
  var totalDays = 0;
  var totalHours = 0;
  for (var d = 1; d <= daysInMonth; d++) {
    var key = ym + '-' + ('0' + d).slice(-2);
    if (key < todayKey) continue; // 過去日は受け付けない（以前の提出内容を維持）
    if (new Date(year, month - 1, d).getDay() === 0) continue; // 日曜（定休）
    var list = Array.isArray(raw[key]) ? raw[key] : [];
    var hours = [];
    list.forEach(function(h) {
      var n = Number(h);
      if (SHIFT_HOURS.indexOf(n) !== -1 && hours.indexOf(n) === -1) hours.push(n);
    });
    hours.sort(function(a, b) { return a - b; });
    cleaned[key] = hours;
    if (hours.length > 0) { totalDays++; totalHours += hours.length; }
  }

  var submitSheet = ss.getSheetByName('シフト希望');
  if (!submitSheet) {
    submitSheet = ss.insertSheet('シフト希望');
    submitSheet.appendRow(['提出日時', '社員番号', '氏名', 'センター名', '対象月', '対象期間', '希望日数', '合計時間', '詳細JSON']);
  }
  var lastDay = new Date(year, month, 0).getDate();
  var periodText = year + '年' + month + '月1日 〜 ' + month + '月' + lastDay + '日 分';

  submitSheet.appendRow([
    new Date(), safeText(user.id, 50), safeText(user.name, 100), safeText(user.center, 100),
    "'" + ym, periodText, totalDays, totalHours, JSON.stringify(cleaned)
  ]);

  markSummaryDirty(ym);
  return { success: true, totalDays: totalDays, totalHours: totalHours };
}

function markSummaryDirty(ym) {
  var props = PropertiesService.getScriptProperties();
  var list = [];
  try { list = JSON.parse(props.getProperty('DIRTY_SUMMARY_MONTHS') || '[]'); } catch (e) { list = []; }
  if (list.indexOf(ym) === -1) list.push(ym);
  props.setProperty('DIRTY_SUMMARY_MONTHS', JSON.stringify(list));
}

/** トリガー（5分ごと）：提出があった月の集計表だけを再作成 */
function rebuildDirtySummaries() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return;
  var months = [];
  try {
    var props = PropertiesService.getScriptProperties();
    try { months = JSON.parse(props.getProperty('DIRTY_SUMMARY_MONTHS') || '[]'); } catch (e) { months = []; }
    props.setProperty('DIRTY_SUMMARY_MONTHS', '[]');
  } finally {
    lock.releaseLock();
  }
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  months.forEach(function(ym) { rebuildShiftSummarySheet(ss, ym); });
}

function formatHourSegments(hoursArr) {
  if (!hoursArr || hoursArr.length === 0) return '-';
  var segments = [];
  var start = hoursArr[0];
  var prev = hoursArr[0];
  for (var i = 1; i < hoursArr.length; i++) {
    if (hoursArr[i] === prev + 1) {
      prev = hoursArr[i];
    } else {
      segments.push(start + '-' + (prev + 1));
      start = hoursArr[i];
      prev = hoursArr[i];
    }
  }
  segments.push(start + '-' + (prev + 1));
  return segments.join(', ') + ' (' + hoursArr.length + 'h)';
}

function rebuildShiftSummarySheet(ss, targetMonth) {
  var normalizedMonth = normalizeYearMonthValue(targetMonth);
  if (!/^\d{4}-\d{2}$/.test(normalizedMonth)) return;
  var year = Number(normalizedMonth.slice(0, 4));
  var month = Number(normalizedMonth.slice(5, 7));

  var submitSheet = ss.getSheetByName('シフト希望');
  if (!submitSheet) return;

  var sheetName = '希望シフト集計表_' + normalizedMonth;
  var summarySheet = ss.getSheetByName(sheetName) || ss.insertSheet(sheetName);

  var daysInMonth = new Date(year, month, 0).getDate();
  var dayNames = ['日', '月', '火', '水', '木', '金', '土'];
  var dateKeys = [];
  var dateLabels = [];
  for (var d = 1; d <= daysInMonth; d++) {
    dateKeys.push(normalizedMonth + '-' + ('0' + d).slice(-2));
    dateLabels.push(month + '/' + d + '(' + dayNames[new Date(year, month - 1, d).getDay()] + ')');
  }

  var lastRow = submitSheet.getLastRow();
  var userMergedMap = {};
  var userOrder = [];

  if (lastRow > 1) {
    var monthCol = submitSheet.getRange(2, 5, lastRow - 1, 1).getValues();
    var matched = [];
    for (var i = 0; i < monthCol.length; i++) {
      if (normalizeYearMonthValue(monthCol[i][0]) === normalizedMonth) matched.push(i + 2);
    }
    var matchedRows = [];
    if (matched.length > 0) {
      var ranges = groupConsecutiveRowRanges(matched).map(function(g) { return 'A' + g.startRow + ':I' + g.endRow; });
      submitSheet.getRangeList(ranges).getRanges().forEach(function(rng) {
        rng.getValues().forEach(function(v) { matchedRows.push(v); });
      });
    }

    // 提出順に処理するため、後の提出（最新）で同じ日付が上書きされる
    matchedRows.forEach(function(rowVals) {
      var uId = toStr(rowVals[1]);
      if (!uId) return;
      if (!userMergedMap[uId]) {
        userMergedMap[uId] = { userId: uId, userName: toStr(rowVals[2]), center: toStr(rowVals[3]), shiftDates: {} };
        userOrder.push(uId);
      }
      var rawDates = {};
      try { rawDates = JSON.parse(String(rowVals[8] || '{}')); } catch (e) { rawDates = {}; }
      Object.keys(rawDates).forEach(function(k) {
        if (!Array.isArray(rawDates[k])) return;
        userMergedMap[uId].shiftDates[k] = rawDates[k].map(Number).filter(function(h) { return !isNaN(h); });
      });
    });
  }

  var output = [];
  output.push(['【' + year + '年' + month + '月度 日別・時間帯別 累計人数表】（最終更新 ' + Utilities.formatDate(new Date(), TZ, 'M/d HH:mm') + '）']);
  output.push(['時間帯'].concat(dateLabels));
  SHIFT_HOURS.forEach(function(h) {
    var row = [h + ':00-' + (h + 1) + ':00'];
    dateKeys.forEach(function(dKey) {
      var count = 0;
      userOrder.forEach(function(uId) {
        if ((userMergedMap[uId].shiftDates[dKey] || []).indexOf(h) !== -1) count++;
      });
      row.push(count);
    });
    output.push(row);
  });
  output.push(['']);
  output.push(['【' + year + '年' + month + '月度 担当者別・日別 時間帯一覧表】']);
  output.push(['センター', '社員番号', '氏名', '合計時間'].concat(dateLabels));
  userOrder.forEach(function(uId) {
    var u = userMergedMap[uId];
    var total = 0;
    var cells = dateKeys.map(function(dKey) {
      var arr = u.shiftDates[dKey] || [];
      total += arr.length;
      return formatHourSegments(arr);
    });
    output.push([u.center, u.userId, u.userName, total + 'h'].concat(cells));
  });

  var maxCols = 0;
  output.forEach(function(r) { if (r.length > maxCols) maxCols = r.length; });
  var padded = output.map(function(r) {
    var copy = r.slice();
    while (copy.length < maxCols) copy.push('');
    return copy;
  });
  summarySheet.clear();
  summarySheet.getRange(1, 1, padded.length, maxCols).setValues(padded);
}

// ==========================================
// 9. いいね
// ==========================================
function actionSendLike(params, ss, user, master) {
  var toId = toStr(params.toId).slice(0, 50);
  var text = toStr(params.text);

  var target = master.byId[toId];
  if (!target || isDisabled(target.row) || toId === user.id ||
      toStr(target.row[COL.CENTER]) !== user.center || normalizeRole(target.row[COL.ROLE]) === 'super_admin') {
    throw appError('BAD_REQUEST', '送信相手が正しくありません。');
  }

  // 定型メッセージ以外は受け付けない
  var allowed = [];
  loadMessageGroups(ss).forEach(function(g) { allowed = allowed.concat(g.options); });
  if (allowed.indexOf(text) === -1) throw appError('BAD_REQUEST', 'メッセージが正しくありません。');

  var lSheet = ss.getSheetByName('いいね履歴');
  if (!lSheet) throw appError('CONFIG', 'シート「いいね履歴」が見つかりません。');

  var stat = getLikeStatsThisWeek(lSheet, user.id);
  var sentThisWeek = stat.count;
  if (sentThisWeek >= user.weeklyLikeLimit) {
    throw appError('LIMIT', '今週の送信上限（' + user.weeklyLikeLimit + '件）に達しています。来週の月曜日からまた送信できます。', { sentCount: sentThisWeek });
  }
  // 同じ相手には週1回まで
  if (stat.toIds.indexOf(toId) !== -1) {
    throw appError('ALREADY_SENT', '今週はすでにこの方へ送信しています。同じ方へは週1回まで送れます。', { sentCount: sentThisWeek });
  }

  lSheet.appendRow([
    new Date(), safeText(user.center, 100), safeText(user.id, 50), safeText(user.name, 100),
    safeText(toId, 50), safeText(toStr(target.row[COL.NAME]), 100), safeText(text, 200)
  ]);
  updateLikeTotals(ss, user, toId, toStr(target.row[COL.NAME]));
  return { success: true, sentCount: sentThisWeek + 1 };
}

/** 今週（日本時間・月曜始まり）の送信件数と送信済みの相手 */
function getLikeStatsThisWeek(likeSheet, userId) {
  var result = { count: 0, toIds: [] };
  if (likeSheet.getLastRow() < 2) return result;
  var rows = getRecentRows(likeSheet, RECENT_LIKE_ROWS, 5).values;
  var thisWeekKey = getWeekKey(new Date());
  for (var i = 0; i < rows.length; i++) {
    if (toStr(rows[i][2]) !== userId) continue;
    if (isValidDate(rows[i][0]) && getWeekKey(rows[i][0]) === thisWeekKey) {
      result.count++;
      var t = toStr(rows[i][4]);
      if (result.toIds.indexOf(t) === -1) result.toIds.push(t);
    }
  }
  return result;
}

function countLikesThisWeek(likeSheet, userId) {
  return getLikeStatsThisWeek(likeSheet, userId).count;
}

/** 日時が属する週の月曜日（日本時間）を 'yyyy-MM-dd' で返す */
function getWeekKey(d) {
  var ymd = Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
  var dow = Number(Utilities.formatDate(d, TZ, 'u'));   // 1=月 … 7=日
  var base = new Date(ymd + 'T00:00:00Z');
  base.setUTCDate(base.getUTCDate() - (dow - 1));
  return base.toISOString().slice(0, 10);
}

// ------------------------------------------
// いいね累計（受信・送信の通算件数。いいね履歴は消さずに全件保存）
// ------------------------------------------
function getLikeTotalsSheet(ss) {
  var sheet = ss.getSheetByName(LIKE_TOTALS_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(LIKE_TOTALS_SHEET);
    sheet.getRange(1, 1, 1, 5).setValues([['社員番号', '氏名', '受信累計', '送信累計', '最終更新']]);
    sheet.getRange('A:A').setNumberFormat('@');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function findLikeTotalsRow(sheet, id) {
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var ids = sheet.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) {
    if (toStr(ids[i][0]) === id) return i + 2;
  }
  return 0;
}

function addLikeTotal(sheet, id, name, receivedDelta, sentDelta) {
  var rowNum = findLikeTotalsRow(sheet, id);
  var now = new Date();
  if (rowNum) {
    var cur = sheet.getRange(rowNum, 3, 1, 2).getValues()[0];
    sheet.getRange(rowNum, 2, 1, 4).setValues([[name, (Number(cur[0]) || 0) + receivedDelta, (Number(cur[1]) || 0) + sentDelta, now]]);
  } else {
    sheet.appendRow(["'" + id, name, receivedDelta, sentDelta, now]);
  }
}

function updateLikeTotals(ss, user, toId, toName) {
  var sheet = getLikeTotalsSheet(ss);
  addLikeTotal(sheet, user.id, user.name, 0, 1);
  addLikeTotal(sheet, toId, toName, 1, 0);
}

function getLikeTotals(ss, id) {
  var sheet = ss.getSheetByName(LIKE_TOTALS_SHEET);
  if (!sheet) return { received: 0, sent: 0 };
  var rowNum = findLikeTotalsRow(sheet, id);
  if (!rowNum) return { received: 0, sent: 0 };
  var v = sheet.getRange(rowNum, 3, 1, 2).getValues()[0];
  return { received: Number(v[0]) || 0, sent: Number(v[1]) || 0 };
}

// ------------------------------------------
// いいね履歴の年別保管（メインのシートには直近3か月分だけを残し、それより前は年ごとの保管ファイルへ移す）
//   ・保管ファイル：Googleドライブ「SCアプリ_いいね履歴保管」フォルダに自動作成
//     （例：SCアプリ いいね履歴保管_2027。1ファイルが大きくなりすぎた場合は _2027_2 のように分割）
//   ・毎月1日3時台に自動で移動（cleanupOldData から実行）
//   ・アプリの「もっと見る」は、メインのシート → 新しい保管ファイル → 古い保管ファイルの順にさかのぼる
// ------------------------------------------
var LIKE_ARCHIVE_FOLDER_ID = '15LmoBzXO_tv9qcnN1hMiW41dc3qPCW7j';
var LIKE_MAIN_KEEP_MONTHS = 3;           // メインのシートに残す月数
var LIKE_ARCHIVE_MAX_CELLS = 9000000;    // 保管ファイル1つあたりのセル数の目安（上限1,000万の手前で分割）
var LIKE_ARCHIVE_BATCH_ROWS = 50000;     // 1回に移す最大行数
var LIKE_ARCHIVE_TIME_BUDGET_MS = 4 * 60 * 1000; // 1回の実行で移動処理に使う時間（GASの6分制限の手前）
var LIKE_HEADER = ['送信日時', 'センター名', '送信者ID', '送信者名', '受信者ID', '受信者名', 'メッセージ'];

/** 保管ファイルの一覧（新しい順）：[{ key: '2027', part: 1, id: '...' }, ...] */
function getLikeArchiveList() {
  var raw = PropertiesService.getScriptProperties().getProperty('LIKE_ARCHIVE_FILES') || '[]';
  var list = [];
  try { list = JSON.parse(raw); } catch (e) { list = []; }
  list.sort(function(a, b) {
    if (a.key !== b.key) return a.key < b.key ? 1 : -1;
    return b.part - a.part;
  });
  return list;
}

function saveLikeArchiveList(list) {
  PropertiesService.getScriptProperties().setProperty('LIKE_ARCHIVE_FILES', JSON.stringify(list));
}

function openLikeArchiveSheet(entry) {
  var file = SpreadsheetApp.openById(entry.id);
  return file.getSheets()[0];
}

/** その年の保管先シート（容量を超える場合は新しいファイルを作る） */
function getArchiveSheetForYear(year, incomingRows) {
  var list = getLikeArchiveList();
  var current = null;
  list.forEach(function(e) { if (e.key === year && (!current || e.part > current.part)) current = e; });

  if (current) {
    var sh = openLikeArchiveSheet(current);
    var projected = (sh.getLastRow() + incomingRows) * LIKE_HEADER.length;
    if (projected <= LIKE_ARCHIVE_MAX_CELLS) return sh;
  }
  var part = current ? current.part + 1 : 1;
  var name = 'SCアプリ いいね履歴保管_' + year + (part > 1 ? '_' + part : '');
  var file = SpreadsheetApp.create(name);
  DriveApp.getFileById(file.getId()).moveTo(DriveApp.getFolderById(LIKE_ARCHIVE_FOLDER_ID));
  var sheet = file.getSheets()[0];
  sheet.setName('いいね履歴');
  if (sheet.getMaxColumns() > LIKE_HEADER.length) {
    sheet.deleteColumns(LIKE_HEADER.length + 1, sheet.getMaxColumns() - LIKE_HEADER.length); // 空の列もセル数に数えられるため削除
  }
  sheet.getRange(1, 1, 1, LIKE_HEADER.length).setValues([LIKE_HEADER]);
  sheet.setFrozenRows(1);
  list.push({ key: year, part: part, id: file.getId() });
  saveLikeArchiveList(list);
  return sheet;
}

function sameLikeRow(a, b) {
  var ta = isValidDate(a[0]) ? a[0].getTime() : String(a[0]);
  var tb = isValidDate(b[0]) ? b[0].getTime() : String(b[0]);
  return ta === tb && toStr(a[2]) === toStr(b[2]) && toStr(a[4]) === toStr(b[4]) && toStr(a[6]) === toStr(b[6]);
}

function appendRowsToArchive(sheet, rows) {
  // 前回の処理が途中で止まっていた場合の重複を防ぐ（保管先の最終行と同じ行までは書き込まない）
  var last = sheet.getLastRow();
  if (last >= 2) {
    var tail = sheet.getRange(last, 1, 1, LIKE_HEADER.length).getValues()[0];
    for (var k = rows.length - 1; k >= 0; k--) {
      if (sameLikeRow(rows[k], tail)) { rows = rows.slice(k + 1); break; }
    }
  }
  if (rows.length === 0) return;
  var need = last + rows.length - sheet.getMaxRows();
  if (need > 0) sheet.insertRowsAfter(sheet.getMaxRows(), need);
  var CHUNK = 20000;
  for (var i = 0; i < rows.length; i += CHUNK) {
    var part = rows.slice(i, i + CHUNK);
    sheet.getRange(last + 1 + i, 1, part.length, LIKE_HEADER.length).setValues(part);
  }
}

/** 直近3か月より前のいいね履歴を、年ごとの保管ファイルへ移す */
function archiveOldLikes() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('いいね履歴');
  if (!sheet || sheet.getLastRow() < 2) return 0;
  var now = new Date();
  var cutoff = new Date(now.getFullYear(), now.getMonth() - LIKE_MAIN_KEEP_MONTHS, 1);
  var started = Date.now();
  var moved = 0;

  while (Date.now() - started < LIKE_ARCHIVE_TIME_BUDGET_MS) {
    var lock = LockService.getScriptLock();
    lock.waitLock(60000);
    var n = 0;
    try {
      var last = sheet.getLastRow();
      if (last < 2) break;
      var count = Math.min(last - 1, LIKE_ARCHIVE_BATCH_ROWS);
      var rows = sheet.getRange(2, 1, count, LIKE_HEADER.length).getValues();
      while (n < rows.length && isValidDate(rows[n][0]) && rows[n][0].getTime() < cutoff.getTime()) n++;
      if (n === 0) break;

      // 年ごとにまとめて保管ファイルへ書き込み → 書き込みが終わってからメインのシートから削除
      var i = 0;
      while (i < n) {
        var year = Utilities.formatDate(rows[i][0], TZ, 'yyyy');
        var j = i;
        while (j < n && Utilities.formatDate(rows[j][0], TZ, 'yyyy') === year) j++;
        var target = getArchiveSheetForYear(year, j - i);
        appendRowsToArchive(target, rows.slice(i, j));
        i = j;
      }
      SpreadsheetApp.flush();
      sheet.deleteRows(2, n);
      moved += n;
    } finally {
      lock.releaseLock();
    }
    if (n < LIKE_ARCHIVE_BATCH_ROWS) break;
  }
  Logger.log('いいね履歴を保管ファイルへ移動しました：' + moved + '件');
  return moved;
}

/** いいね履歴を（保管ファイル → メイン の順に）すべて読み、行ごとに処理する */
function forEachLikeRow(ss, callback) {
  var sources = getLikeArchiveList().slice().reverse().map(function(e) { return openLikeArchiveSheet(e); });
  var main = ss.getSheetByName('いいね履歴');
  if (main) sources.push(main);
  sources.forEach(function(sh) {
    var last = sh.getLastRow();
    for (var start = 2; start <= last; start += 20000) {
      var n = Math.min(20000, last - start + 1);
      sh.getRange(start, 1, n, LIKE_HEADER.length).getValues().forEach(callback);
    }
  });
}

/** 管理者用：いいね履歴（保管ファイルを含む全件）から累計を作り直す */
function rebuildLikeTotals() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var map = {};
  var order = [];
  forEachLikeRow(ss, function(r) {
    if (!r[0]) return;
    var f = toStr(r[2]);
    var t = toStr(r[4]);
    [[f, toStr(r[3])], [t, toStr(r[5])]].forEach(function(p) {
      if (p[0] && !map[p[0]]) { map[p[0]] = { name: p[1], rec: 0, sent: 0 }; order.push(p[0]); }
    });
    if (f) map[f].sent++;
    if (t) map[t].rec++;
  });
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var sheet = getLikeTotalsSheet(ss);
    if (sheet.getLastRow() >= 2) sheet.getRange(2, 1, sheet.getLastRow() - 1, 5).clearContent();
    if (order.length > 0) {
      var now = new Date();
      sheet.getRange(2, 1, order.length, 5).setValues(order.map(function(id) {
        return ["'" + id, map[id].name, map[id].rec, map[id].sent, now];
      }));
    }
  } finally {
    lock.releaseLock();
  }
  Logger.log('いいね累計を作り直しました（' + order.length + '名）。');
}

/**
 * 「もっと見る」：本人に届いたいいねを新しい順に取得
 *   cursor：'M:<行>'＝メインのシートのその行より前 ／ 'A:<番号>:<行>'＝保管ファイル（0が最新）のその行より前
 */
function actionGetLikeHistory(params, ss, user) {
  var archives = getLikeArchiveList();
  var cur = parseLikeCursor(toStr(params.cursor));
  if (!cur) return { success: true, items: [], nextCursor: '', hasMore: false };

  var items = [];
  var scanned = 0;
  var CHUNK = 2000;
  var opened = 0;

  while (cur && items.length < LIKE_HISTORY_PAGE_SIZE && scanned < LIKE_HISTORY_MAX_SCAN) {
    var sheet;
    var idBase;
    if (cur.src === 'M') {
      sheet = ss.getSheetByName('いいね履歴');
      idBase = 0;
    } else {
      if (cur.idx >= archives.length || opened >= 3) break;
      sheet = openLikeArchiveSheet(archives[cur.idx]);
      opened++;
      idBase = (cur.idx + 1) * 10000000;
    }
    var before = cur.row > 0 ? Math.min(cur.row, sheet.getLastRow() + 1) : sheet.getLastRow() + 1;

    while (before > 2 && items.length < LIKE_HISTORY_PAGE_SIZE && scanned < LIKE_HISTORY_MAX_SCAN) {
      var start = Math.max(2, before - CHUNK);
      var n = before - start;
      var rows = sheet.getRange(start, 1, n, LIKE_HEADER.length).getValues();
      var stopAt = -1;
      for (var i = rows.length - 1; i >= 0; i--) {
        var r = rows[i];
        if (r[0] && toStr(r[4]) === user.id) {
          items.push({
            id: idBase + start + i,
            sentAt: isValidDate(r[0]) ? Utilities.formatDate(r[0], TZ, 'yyyy/M/d HH:mm') : toStr(r[0]),
            center: toStr(r[1]),
            fromId: toStr(r[2]),
            fromName: toStr(r[3]),
            toId: toStr(r[4]),
            toName: toStr(r[5]),
            text: toStr(r[6])
          });
          if (items.length >= LIKE_HISTORY_PAGE_SIZE) { stopAt = start + i; break; }
        }
      }
      scanned += n;
      before = stopAt > 0 ? stopAt : start;
    }

    if (before > 2) {
      cur = { src: cur.src, idx: cur.idx, row: before };
    } else {
      // このシートは読み終わり → 次（より古い）保管ファイルへ
      var nextIdx = cur.src === 'M' ? 0 : cur.idx + 1;
      cur = nextIdx < archives.length ? { src: 'A', idx: nextIdx, row: 0 } : null;
    }
  }
  return { success: true, items: items, nextCursor: cur ? formatLikeCursor(cur) : '', hasMore: !!cur };
}

function parseLikeCursor(s) {
  var m = s.match(/^M:(\d+)$/);
  if (m) return { src: 'M', idx: -1, row: Number(m[1]) };
  m = s.match(/^A:(\d+):(\d+)$/);
  if (m) return { src: 'A', idx: Number(m[1]), row: Number(m[2]) };
  return null;
}

function formatLikeCursor(c) {
  return c.src === 'M' ? 'M:' + c.row : 'A:' + c.idx + ':' + c.row;
}

// ==========================================
// 10. 欠勤・遅刻連絡
// ==========================================
function actionReportAbsence(params, ss, user) {
  var type = toStr(params.type);
  if (type !== '当日欠勤' && type !== '遅刻') throw appError('BAD_REQUEST', '連絡区分が正しくありません。');

  var targetDate = toStr(params.targetDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) throw appError('BAD_REQUEST', '対象日が正しくありません。');
  var today = getTodayKey();
  var limitObj = new Date();
  limitObj.setDate(limitObj.getDate() + 60);
  var maxKey = Utilities.formatDate(limitObj, TZ, 'yyyy-MM-dd');
  var yObj = new Date();
  yObj.setDate(yObj.getDate() - 1);
  var minKey = Utilities.formatDate(yObj, TZ, 'yyyy-MM-dd');
  if (targetDate < minKey || targetDate > maxKey) throw appError('BAD_REQUEST', '対象日は前日〜60日後の範囲で指定してください。');

  var arrival = '-';
  if (type === '遅刻') {
    arrival = toStr(params.arrivalTime);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(arrival)) throw appError('BAD_REQUEST', '到着予定時刻が正しくありません。');
  }
  var reason = toStr(params.reason);
  if (!reason) throw appError('BAD_REQUEST', '理由を入力してください。');

  var sheet = ss.getSheetByName('欠勤連絡');
  if (!sheet) throw appError('CONFIG', 'シート「欠勤連絡」が見つかりません。');
  sheet.appendRow([
    new Date(), safeText(user.center, 100), safeText(user.id, 50), safeText(user.name, 100),
    targetDate, type, arrival === '-' ? '-' : "'" + arrival, safeText(reason, MAX_TEXT_LENGTH)
  ]);
  return { success: true };
}

// ==========================================
// 11. 社員呼出・解除
// ==========================================
function getWebhookUrl(center) {
  var raw = PropertiesService.getScriptProperties().getProperty('CHAT_WEBHOOKS') || '{}';
  var map = {};
  try { map = JSON.parse(raw); } catch (e) { map = {}; }
  var url = toStr(map[center]) || toStr(map['default']);
  return url.indexOf('https://chat.googleapis.com/') === 0 ? url : '';
}

/** true=送信成功 / false=送信失敗 / null=通知先未設定 */
function sendChatMessage(center, text) {
  var url = getWebhookUrl(center);
  if (!url) return null;
  try {
    var res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({ text: text }),
      muteHttpExceptions: true
    });
    return res.getResponseCode() === 200;
  } catch (e) {
    return false;
  }
}

function getPriorityRank(p) {
  p = toStr(p);
  if (p.indexOf('高') !== -1 || p.indexOf('緊急') !== -1) return 1;
  if (p.indexOf('中') !== -1 || p.indexOf('優先') !== -1) return 2;
  return 3;
}

function getPriorityBadge(p) {
  var r = getPriorityRank(p);
  return r === 1 ? '🔴【高】' : r === 2 ? '🟡【中】' : '🔵【低】';
}

function actionCallStaff(params, ss, user, master) {
  var reason = CALL_REASONS[Number(params.reasonId)];
  if (!reason) throw appError('BAD_REQUEST', '呼出内容が正しくありません。');

  var targetId = toStr(params.targetStaffId) || 'all';
  var targetName = user.center + 'センター 社員全員';
  if (targetId !== 'all') {
    var t = master.byId[targetId];
    if (!t || isDisabled(t.row) || toStr(t.row[COL.CENTER]) !== user.center || normalizeRole(t.row[COL.ROLE]) !== 'center_admin') {
      throw appError('BAD_REQUEST', '呼出先が正しくありません。');
    }
    targetName = toStr(t.row[COL.NAME]);
  }

  var cache = CacheService.getScriptCache();
  var rateKey = 'call_' + user.id;
  if (cache.get(rateKey)) throw appError('TOO_SOON', '続けて呼び出すことはできません。少し時間をおいてから再度お試しください。');
  cache.put(rateKey, '1', CALL_INTERVAL_SECONDS);

  var callSheet = ss.getSheetByName('呼出履歴');
  if (!callSheet) {
    callSheet = ss.insertSheet('呼出履歴');
    callSheet.appendRow(['呼出日時', 'センター', '発信者ID', '発信者名', '宛先', '理由', '優先度', '対応状況', '対応完了日時', '呼出ID']);
  }
  var now = new Date();
  var callId = 'CALL_' + now.getTime() + '_' + Utilities.getUuid().slice(0, 8);
  callSheet.appendRow([
    now, safeText(user.center, 100), safeText(user.id, 50), safeText(user.name, 100),
    safeText(targetName, 100), reason.label, reason.priority, '未対応', '', callId
  ]);

  var pending = rebuildPendingCallsSheet(ss).filter(function(item) { return item.center === user.center; });
  var lines = pending.slice(0, 10).map(function(item, idx) {
    return (idx + 1) + '. ' + getPriorityBadge(item.priority) + ' ' + item.targetName + ' / ' + item.reason + '（' + item.calledAtLabel + '）';
  });
  var message = getPriorityBadge(reason.priority) + ' *【現場呼出・未対応】*\n' +
    '・時刻：' + Utilities.formatDate(now, TZ, 'HH:mm') + '\n' +
    '・拠点：' + user.center + 'センター\n' +
    '・宛先：*' + targetName + '*\n' +
    '・内容：' + reason.label + '\n' +
    '・発信者：' + user.name + ' さん\n' +
    '・現在の未対応件数：*' + pending.length + '件*\n' +
    (lines.length ? '\n*▼ 未対応リスト（優先度順）*\n' + lines.join('\n') : '');

  return {
    success: true,
    callId: callId,
    notified: null,
    _after: function() { return { notified: sendChatMessage(user.center, message) }; }
  };
}

function actionResolveCall(params, ss, user) {
  var callId = toStr(params.callId).slice(0, 100);
  var status = toStr(params.status) === '取消' ? '取消' : '対応済';
  var sheet = ss.getSheetByName('呼出履歴');
  if (!sheet || !callId) throw appError('BAD_REQUEST', '呼出IDが正しくありません。');

  var rows = sheet.getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) {
    if (toStr(rows[i][9]) !== callId) continue;
    var rowCenter = toStr(rows[i][1]);
    var allowed = toStr(rows[i][2]) === user.id ||
      (user.role === 'center_admin' && rowCenter === user.center) ||
      user.role === 'super_admin';
    if (!allowed) throw appError('FORBIDDEN', 'この呼出を解除する権限がありません。');

    var current = toStr(rows[i][7]);
    if (current === '対応済' || current === '取消' || current === '完了') return { success: true };

    sheet.getRange(i + 1, 8, 1, 2).setValues([[status, new Date()]]);
    rebuildPendingCallsSheet(ss);
    var msg = '✅ *【呼出解除：' + status + '】*\n・拠点：' + rowCenter + 'センター\n・内容：' + toStr(rows[i][5]) + '\n・発信者：' + toStr(rows[i][3]) + ' さん';
    return { success: true, _after: function() { sendChatMessage(rowCenter, msg); return null; } };
  }
  throw appError('NOT_FOUND', '該当する呼出が見つかりません。');
}

function rebuildPendingCallsSheet(ss) {
  var callSheet = ss.getSheetByName('呼出履歴');
  if (!callSheet) return [];
  var pendingSheet = ss.getSheetByName('未対応呼出一覧') || ss.insertSheet('未対応呼出一覧');

  var rows = callSheet.getDataRange().getValues();
  var items = [];
  for (var i = 1; i < rows.length; i++) {
    var status = toStr(rows[i][7]) || '未対応';
    if (status === '対応済' || status === '完了' || status === '取消') continue;
    var at = rows[i][0];
    var hasDate = isValidDate(at);
    var priority = toStr(rows[i][6]) || '低';
    items.push({
      rank: getPriorityRank(priority),
      ts: hasDate ? at.getTime() : i,
      rowNum: i + 1,
      calledAt: hasDate ? at : toStr(at),
      calledAtLabel: hasDate ? Utilities.formatDate(at, TZ, 'MM/dd HH:mm') : toStr(at),
      center: toStr(rows[i][1]),
      fromName: toStr(rows[i][3]),
      targetName: toStr(rows[i][4]),
      reason: toStr(rows[i][5]),
      priority: priority,
      status: status,
      callId: toStr(rows[i][9])
    });
  }
  items.sort(function(a, b) { return a.rank !== b.rank ? a.rank - b.rank : a.ts - b.ts; });

  var out = [['優先度', '呼出日時', 'センター', '宛先', '内容', '発信者', '対応状況', '元シート行番号', '呼出ID']];
  items.forEach(function(it) {
    out.push([it.priority, it.calledAt, it.center, it.targetName, it.reason, it.fromName, it.status, it.rowNum, it.callId]);
  });
  pendingSheet.clear();
  pendingSheet.getRange(1, 1, out.length, out[0].length).setValues(out);
  if (out.length > 1) pendingSheet.getRange(2, 2, out.length - 1, 1).setNumberFormat('yyyy/MM/dd HH:mm:ss');
  return items;
}

// ==========================================
// 12. 汎用関数
// ==========================================
function normalizeYearMonthValue(val) {
  if (!val) return '';
  if (isValidDate(val)) return Utilities.formatDate(val, TZ, 'yyyy-MM');
  var m = String(val).trim().match(/(\d{4})\D+(\d{1,2})/);
  return m ? m[1] + '-' + ('0' + Number(m[2])).slice(-2) : '';
}

function groupConsecutiveRowRanges(rowNumbers) {
  if (!rowNumbers || rowNumbers.length === 0) return [];
  var sorted = rowNumbers.slice().sort(function(a, b) { return a - b; });
  var groups = [];
  var s = sorted[0];
  var e = sorted[0];
  for (var i = 1; i < sorted.length; i++) {
    if (sorted[i] === e + 1) { e = sorted[i]; } else { groups.push({ startRow: s, endRow: e }); s = sorted[i]; e = sorted[i]; }
  }
  groups.push({ startRow: s, endRow: e });
  return groups;
}

// ==========================================
// 14. 勤務実績の取込（MC事務時管「勤務表」CSV → アプリの勤務実績タブ）
// ------------------------------------------
// 運用：毎日午前中に MC事務時管から当月の勤務表CSVをダウンロードし、
//       Googleドライブ「SCアプリ_勤怠CSV（MC事務時管）/01_取込待ち」に置く
//   → 毎日11時台にトリガーで自動取込（パート・フルタイム従業員のみ）
//   → 取り込んだファイルは「02_取込済み」、失敗したファイルは「03_エラー」へ自動で移動
// ==========================================
var ATTENDANCE_FOLDER_IDS = {
  INBOX: '1fZoGeQogT_iRIyGu5DhJ8h1uhn400KxG', // 01_取込待ち
  DONE: '1FEMbdMutLaWvlVny0qQ5aXwS6eEdjWrC',  // 02_取込済み
  ERROR: '1WY1KYxiKDyeUwsKKYAoOnjOcSQdbaD1W'  // 03_エラー
};

// 取込対象の社員区分コード（MC事務時管の「社員区分コード」）
//   パート     ：33＝パート(10) ／ 53＝パート（本社10） ／ 64＝パート（1）
//   フルタイム ：32＝フルタイム(10) ／ 52＝フルタイム（本社10） ／ 63＝フルタイム（1）
//   ※ 社員（01・51・54・55）・特別（56）は取り込まない
var ATTENDANCE_TARGET_TYPE_CODES = ['32', '33', '52', '53', '63', '64'];

var ATTENDANCE_SHEET_PREFIX = '勤務実績_';   // 月別シート名（例：勤務実績_2026-12）
var ATTENDANCE_KEEP_MONTHS = 24;             // 保持する月数（2年）
var ATTENDANCE_MONTHS_TO_SHOW = 24;          // アプリに返す月数
var ATTENDANCE_FILE_KEEP_DAYS = 14;          // 取込済みCSVの保管日数（過ぎたらゴミ箱へ。1ファイル約13MBのため短めに設定）
var ATTENDANCE_IMPORT_HOUR = 11;             // 自動取込の時刻（11時台に実行）
var ATTENDANCE_LOG_SHEET = '勤怠取込ログ';

// CSVの列名（列の並びが変わっても列名で探す）
var ATT_COLS = {
  month: '月度', dept: '所属名', empCode: '社員コード', empName: '社員名',
  typeCode: '社員区分コード', typeName: '社員区分', date: '年月日', dow: '曜日',
  dayType: '出勤区分', leave: '休暇区分', rawIn: '出勤', rawOut: '退勤',
  inTime: '出勤時刻', outTime: '退勤時刻', work: '勤務', overtime: '残業',
  holWork: '休出勤務', holOver: '休出残業', actual: '実勤務時間数'
};

/** 社員番号の表記ゆれ（先頭の0）を除いて比較用にそろえる：0001234 → 1234 */
function normalizeEmpCode(v) {
  return toStr(v).replace(/^0+(?=\d)/, '');
}

/** 「8:30」→ 510（分） */
function hmToMinutes(v) {
  var s = toStr(v);
  var m = s.match(/^(-?)(\d{1,3}):(\d{2})$/);
  if (!m) return 0;
  var n = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === '-' ? -n : n;
}

/** CSV1行を分解（ダブルクォート対応） */
function parseCsvLine(line) {
  var out = [];
  var cur = '';
  var inQ = false;
  for (var i = 0; i < line.length; i++) {
    var ch = line.charAt(i);
    if (inQ) {
      if (ch === '"') {
        if (line.charAt(i + 1) === '"') { cur += '"'; i++; } else { inQ = false; }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function readCsvText(blob) {
  var text;
  try {
    text = blob.getDataAsString('Windows-31J'); // Shift_JIS（Windows拡張文字を含む）
  } catch (e) {
    text = blob.getDataAsString('Shift_JIS');
  }
  return text.replace(/^﻿/, '');
}

/** CSVテキストを解析し、月別・社員別の勤務実績にまとめる */
function parseAttendanceCsvText(text, todayKey) {
  var lines = text.split(/\r\n|\n|\r/);
  if (lines.length < 2) throw new Error('CSVにデータがありません。');

  var header = parseCsvLine(lines[0]).map(function(h) { return toStr(h); });
  var idx = {};
  Object.keys(ATT_COLS).forEach(function(key) {
    var pos = header.indexOf(ATT_COLS[key]);
    if (pos === -1) throw new Error('列「' + ATT_COLS[key] + '」が見つかりません。MC事務時管の「勤務表」CSVか確認してください。');
    idx[key] = pos;
  });

  // 対象の社員区分コードを含む行だけを詳しく解析（処理時間の短縮）
  var quickKeys = ATTENDANCE_TARGET_TYPE_CODES.map(function(c) { return ',' + c + ','; });
  var byMonth = {};
  var targetRows = 0;

  for (var i = 1; i < lines.length; i++) {
    var line = lines[i];
    if (!line) continue;
    var hit = false;
    for (var q = 0; q < quickKeys.length; q++) {
      if (line.indexOf(quickKeys[q]) !== -1) { hit = true; break; }
    }
    if (!hit) continue;

    var c = parseCsvLine(line);
    if (ATTENDANCE_TARGET_TYPE_CODES.indexOf(toStr(c[idx.typeCode])) === -1) continue;
    targetRows++;

    var dm = toStr(c[idx.date]).match(/^(\d{4})\D(\d{1,2})\D(\d{1,2})/);
    if (!dm) continue;
    var dateKey = dm[1] + '-' + ('0' + dm[2]).slice(-2) + '-' + ('0' + dm[3]).slice(-2);
    if (dateKey >= todayKey) continue; // 当日・未来日は勤務が確定していないため除外

    var month = normalizeYearMonthValue(c[idx.month]) || dateKey.slice(0, 7);
    var code = normalizeEmpCode(c[idx.empCode]);
    if (!code) continue;

    var actual = hmToMinutes(c[idx.actual]);
    var worked = actual + hmToMinutes(c[idx.overtime]) + hmToMinutes(c[idx.holWork]) + hmToMinutes(c[idx.holOver]);
    var leave = toStr(c[idx.leave]);
    var rawIn = toStr(c[idx.rawIn]);
    var rawOut = toStr(c[idx.rawOut]);
    var start = toStr(c[idx.inTime]) || rawIn;
    var end = toStr(c[idx.outTime]) || rawOut;
    var hasPunch = !!(rawIn || rawOut);

    if (worked <= 0 && !hasPunch && !leave) continue; // 休日などは表示しない

    var timeRange;
    if (worked <= 0 && !hasPunch && leave) {
      var leaveMin = hmToMinutes(c[idx.work]);
      timeRange = leave + (leaveMin > 0 ? '（' + toStr(c[idx.work]) + '）' : '');
    } else if (start && end) {
      // ※ CSVに休憩時間の列がないため、昼休憩の時間帯（12:00〜13:00）をまたぐ勤務は「休1h」と表示（表示のみ。実働は計算済みの値）
      var crossesLunch = hmToMinutes(start) <= LUNCH_START_MIN && hmToMinutes(end) >= LUNCH_END_MIN;
      timeRange = start + ' - ' + end + (crossesLunch ? ' (休1h)' : '');
    } else if (start) {
      timeRange = start + ' - （退勤打刻なし）';
    } else {
      timeRange = '（出勤打刻なし） - ' + end;
    }

    if (!byMonth[month]) byMonth[month] = {};
    var people = byMonth[month];
    if (!people[code]) {
      people[code] = {
        code: code,
        rawCode: toStr(c[idx.empCode]),
        name: toStr(c[idx.empName]),
        dept: toStr(c[idx.dept]),
        typeName: toStr(c[idx.typeName]),
        workDays: 0,
        totalMinutes: 0,
        records: []
      };
    }
    var p = people[code];
    var rec = {
      date: dateKey.slice(5, 7) + '/' + dateKey.slice(8, 10) + ' (' + toStr(c[idx.dow]) + ')',
      key: dateKey,
      minutes: Math.max(0, worked),
      timeRange: timeRange
    };
    if (leave) rec.leave = leave;
    p.records.push(rec);
    if (worked > 0) {
      p.workDays++;
      p.totalMinutes += worked;
    }
  }

  return { byMonth: byMonth, targetRows: targetRows };
}

/** 月別シートを更新（同じ社員の行は上書き、ファイルにいない社員の行は残す） */
function writeAttendanceMonthSheet(ss, month, people, importedAt, fileName) {
  var name = ATTENDANCE_SHEET_PREFIX + month;
  var header = ['社員番号', '元の社員コード', '氏名', '所属', '社員区分', '出勤日数', '実働分合計', '日別データ', '取込日時', '取込ファイル'];
  var merged = {};

  var oldSheet = ss.getSheetByName(name);
  if (oldSheet && oldSheet.getLastRow() >= 2) {
    var old = oldSheet.getRange(2, 1, oldSheet.getLastRow() - 1, header.length).getValues();
    old.forEach(function(r) {
      var k = normalizeEmpCode(r[0]);
      if (k) merged[k] = r;
    });
  }
  Object.keys(people).forEach(function(code) {
    var p = people[code];
    p.records.sort(function(a, b) { return a.key < b.key ? -1 : 1; });
    var recs = p.records.map(function(r) {
      var o = { date: r.date, minutes: r.minutes, timeRange: r.timeRange };
      if (r.leave) o.leave = r.leave;
      return o;
    });
    merged[code] = [code, p.rawCode, p.name, p.dept, p.typeName, p.workDays, p.totalMinutes, JSON.stringify(recs), importedAt, fileName];
  });

  var codes = Object.keys(merged).sort(function(a, b) { return Number(a) - Number(b) || (a < b ? -1 : 1); });
  var rows = [header].concat(codes.map(function(k) { return merged[k]; }));

  // 一時シートに書いてから差し替える（取込中にアプリが空の実績を読まないようにする）
  var tmpName = name + '_更新中';
  var tmp = ss.getSheetByName(tmpName);
  if (tmp) ss.deleteSheet(tmp);
  tmp = ss.insertSheet(tmpName);
  tmp.getRange(1, 1, rows.length, 2).setNumberFormat('@');
  tmp.getRange(1, 1, rows.length, header.length).setValues(rows);
  tmp.setFrozenRows(1);
  if (oldSheet) ss.deleteSheet(oldSheet);
  tmp.setName(name);
  return codes.length;
}

function appendAttendanceLog(ss, values) {
  var sheet = ss.getSheetByName(ATTENDANCE_LOG_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(ATTENDANCE_LOG_SHEET);
    sheet.appendRow(['実行日時', 'ファイル名', '結果', '対象月', '対象者数', '取込日数', 'メッセージ']);
    sheet.setFrozenRows(1);
  }
  sheet.appendRow([new Date()].concat(values));
}

/** 1ファイル分の取込 */
function importAttendanceFile(ss, file) {
  var todayKey = getTodayKey();
  var parsed = parseAttendanceCsvText(readCsvText(file.getBlob()), todayKey);
  var months = Object.keys(parsed.byMonth).sort();
  if (parsed.targetRows === 0) {
    throw new Error('パート・フルタイム従業員（社員区分コード ' + ATTENDANCE_TARGET_TYPE_CODES.join('・') + '）の行がありません。');
  }
  var importedAt = Utilities.formatDate(new Date(), TZ, 'yyyy/MM/dd HH:mm');
  var persons = 0;
  var days = 0;
  months.forEach(function(month) {
    var people = parsed.byMonth[month];
    Object.keys(people).forEach(function(k) { days += people[k].records.length; });
    persons += Object.keys(people).length;
    writeAttendanceMonthSheet(ss, month, people, importedAt, file.getName());
  });
  return { months: months, persons: persons, days: days };
}

/**
 * ★ 毎日11時台にトリガーで実行：「01_取込待ち」のCSVをすべて取り込む
 *   手動で今すぐ取り込みたい場合も、この関数を実行してください
 */
function importAttendanceCsv() {
  var cache = CacheService.getScriptCache();
  if (cache.get('att_import_running')) {
    Logger.log('別の取込処理が実行中のため、今回はスキップしました。');
    return;
  }
  cache.put('att_import_running', '1', 1800);

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  try {
    var inbox = DriveApp.getFolderById(ATTENDANCE_FOLDER_IDS.INBOX);
    var doneFolder = DriveApp.getFolderById(ATTENDANCE_FOLDER_IDS.DONE);
    var errorFolder = DriveApp.getFolderById(ATTENDANCE_FOLDER_IDS.ERROR);

    var files = [];
    var it = inbox.getFiles();
    while (it.hasNext()) {
      var f = it.next();
      if (/\.csv$/i.test(f.getName()) || f.getMimeType() === 'text/csv') files.push(f);
    }
    files.sort(function(a, b) { return a.getDateCreated().getTime() - b.getDateCreated().getTime(); });

    if (files.length === 0) {
      appendAttendanceLog(ss, ['', '対象なし', '', '', '', '「01_取込待ち」にCSVがありませんでした（本日のダウンロード忘れの可能性）']);
    }

    var stamp = Utilities.formatDate(new Date(), TZ, 'yyyyMMdd_HHmm');
    files.forEach(function(file) {
      var fileName = file.getName();
      try {
        var r = importAttendanceFile(ss, file);
        file.setName(stamp + '_' + fileName);
        file.moveTo(doneFolder);
        appendAttendanceLog(ss, [fileName, '成功', r.months.join(', '), r.persons, r.days, '']);
      } catch (e) {
        file.setName(stamp + '_エラー_' + fileName);
        file.moveTo(errorFolder);
        appendAttendanceLog(ss, [fileName, 'エラー', '', '', '', String(e && e.message ? e.message : e)]);
      }
    });

    cleanupAttendanceSheets(ss);
    cleanupAttendanceFiles(doneFolder);
    PropertiesService.getScriptProperties().setProperty('ATTENDANCE_VERSION', String(Date.now()));
    PropertiesService.getScriptProperties().setProperty('ATTENDANCE_UPDATED_AT', Utilities.formatDate(new Date(), TZ, 'M/d HH:mm'));
  } finally {
    cache.remove('att_import_running');
  }
}

/** 保持期間を過ぎた月別シートを削除 */
function cleanupAttendanceSheets(ss) {
  var re = new RegExp('^' + ATTENDANCE_SHEET_PREFIX + '\\d{4}-\\d{2}$');
  var names = ss.getSheets().map(function(s) { return s.getName(); }).filter(function(n) { return re.test(n); });
  names.sort().reverse();
  names.slice(ATTENDANCE_KEEP_MONTHS).forEach(function(n) { ss.deleteSheet(ss.getSheetByName(n)); });
}

/** 保管期間を過ぎた取込済みCSVをゴミ箱へ（個人情報を不要に残さないため） */
function cleanupAttendanceFiles(doneFolder) {
  var limit = Date.now() - ATTENDANCE_FILE_KEEP_DAYS * 24 * 3600 * 1000;
  var it = doneFolder.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    if (f.getDateCreated().getTime() < limit) f.setTrashed(true);
  }
}

/** ログイン時：本人の勤務実績（月別）を返す */
function getWorkHistory(ss, userId) {
  var code = normalizeEmpCode(userId);
  var props = PropertiesService.getScriptProperties();
  var version = props.getProperty('ATTENDANCE_VERSION') || '0';
  var updatedAt = props.getProperty('ATTENDANCE_UPDATED_AT') || '';
  var cache = CacheService.getScriptCache();
  var cacheKey = 'wh_' + version + '_' + code;
  var cached = cache.get(cacheKey);
  if (cached) return JSON.parse(cached);

  var re = new RegExp('^' + ATTENDANCE_SHEET_PREFIX + '(\\d{4})-(\\d{2})$');
  var sheets = ss.getSheets().filter(function(s) { return re.test(s.getName()); });
  sheets.sort(function(a, b) { return a.getName() < b.getName() ? 1 : -1; });

  var months = [];
  sheets.slice(0, ATTENDANCE_MONTHS_TO_SHOW).forEach(function(sheet) {
    var last = sheet.getLastRow();
    if (last < 2) return;
    var idxKey = 'whidx_' + version + '_' + sheet.getName();
    var index = null;
    var idxCached = cache.get(idxKey);
    if (idxCached) {
      index = JSON.parse(idxCached);
    } else {
      index = {};
      sheet.getRange(2, 1, last - 1, 1).getValues().forEach(function(r, i) {
        index[normalizeEmpCode(r[0])] = i + 2;
      });
      var s = JSON.stringify(index);
      if (s.length < 90000) cache.put(idxKey, s, 21600);
    }
    var rowNum = index[code];
    if (!rowNum) return;
    var row = sheet.getRange(rowNum, 1, 1, 10).getValues()[0];
    var m = sheet.getName().match(re);
    var records = [];
    try { records = JSON.parse(String(row[7] || '[]')); } catch (e) { records = []; }
    months.push({
      key: m[1] + '-' + m[2],
      monthLabel: m[1] + '年' + Number(m[2]) + '月度',
      workDays: Number(row[5]) || 0,
      totalMinutes: Number(row[6]) || 0,
      records: records
    });
  });

  var result = { updatedAt: updatedAt, months: months };
  var out = JSON.stringify(result);
  if (out.length < 90000) cache.put(cacheKey, out, 21600);
  return result;
}

/** ★ 勤務実績の取込を初めて使うときに1回実行：トリガー（毎日11時台）とログシートを作成 */
function setupAttendanceImport() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'importAttendanceCsv') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('importAttendanceCsv')
    .timeBased()
    .atHour(ATTENDANCE_IMPORT_HOUR)
    .nearMinute(0)
    .everyDays(1)
    .inTimezone(TZ)
    .create();

  // フォルダにアクセスできるか確認（初回はGoogleドライブへのアクセス許可が求められます）
  DriveApp.getFolderById(ATTENDANCE_FOLDER_IDS.INBOX).getName();
  DriveApp.getFolderById(ATTENDANCE_FOLDER_IDS.DONE).getName();
  DriveApp.getFolderById(ATTENDANCE_FOLDER_IDS.ERROR).getName();

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss.getSheetByName(ATTENDANCE_LOG_SHEET)) appendAttendanceLog(ss, ['', '設定', '', '', '', '勤務実績の自動取込（毎日' + ATTENDANCE_IMPORT_HOUR + '時台）を設定しました']);
  Logger.log('勤務実績の自動取込（毎日' + ATTENDANCE_IMPORT_HOUR + '時台）を設定しました。スクリプトのタイムゾーン: ' + Session.getScriptTimeZone());
}

// ==========================================
// 13. 管理者用：初期設定・運用関数（GASエディタから実行）
// ==========================================

/** ① 最初に1回実行：秘密キーの生成・シート整備・パスワード移行・トリガー設定 */
function setupProduction() {
  initSecrets();
  setupSheets();
  migratePasswords();
  setupTriggers();
  setupAttendanceImport();
  Logger.log('初期設定が完了しました。ログに表示された PROXY_SECRET を Cloudflare の環境変数に設定してください。');
}

/** 秘密キーを生成（既にあれば上書きしない） */
function initSecrets() {
  var props = PropertiesService.getScriptProperties();
  ['PROXY_SECRET', 'SESSION_SECRET', 'PASSWORD_PEPPER'].forEach(function(name) {
    if (!props.getProperty(name)) {
      props.setProperty(name, (Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''));
    }
  });
  if (!props.getProperty('CHAT_WEBHOOKS')) {
    props.setProperty('CHAT_WEBHOOKS', JSON.stringify({ '伊勢原': '' })); // 空欄＝通知停止
  }
  Logger.log('PROXY_SECRET（Cloudflareに設定する値）: ' + props.getProperty('PROXY_SECRET'));
}

/** シートの見出し・書式・タイムゾーンを整備 */
function setupSheets() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  ss.setSpreadsheetTimeZone(TZ);

  var master = ss.getSheetByName('社員マスタ');
  if (master) {
    if (master.getMaxColumns() < MASTER_HEADERS.length) {
      master.insertColumnsAfter(master.getMaxColumns(), MASTER_HEADERS.length - master.getMaxColumns());
    }
    master.getRange(1, 1, 1, MASTER_HEADERS.length).setValues([MASTER_HEADERS]);
    master.getRange('A:B').setNumberFormat('@'); // 社員番号・初期パスワードを文字列で扱う
    master.setFrozenRows(1);
  }

  var defs = {
    'シフト希望': ['提出日時', '社員番号', '氏名', 'センター名', '対象月', '対象期間', '希望日数', '合計時間', '詳細JSON'],
    '欠勤連絡': ['連絡日時', 'センター名', '社員番号', '氏名', '対象日', '区分', '到着予定時刻', '理由'],
    'いいね履歴': ['送信日時', 'センター名', '送信者ID', '送信者名', '受信者ID', '受信者名', 'メッセージ'],
    '呼出履歴': ['呼出日時', 'センター', '発信者ID', '発信者名', '宛先', '理由', '優先度', '対応状況', '対応完了日時', '呼出ID']
  };
  Object.keys(defs).forEach(function(name) {
    var sh = ss.getSheetByName(name) || ss.insertSheet(name);
    sh.getRange(1, 1, 1, defs[name].length).setValues([defs[name]]);
    sh.setFrozenRows(1);
  });
  ss.getSheetByName('シフト希望').getRange('E:E').setNumberFormat('@');

  var msg = ss.getSheetByName('定型メッセージ');
  if (msg && toStr(msg.getRange(1, 1).getValue()) !== 'カテゴリ') {
    msg.insertRowBefore(1);
    msg.getRange(1, 1, 1, 2).setValues([['カテゴリ', 'メッセージ']]);
  }

  var conf = ss.getSheetByName('確定シフト表');
  if (conf && conf.getMaxRows() >= 2 && conf.getMaxColumns() >= 5) {
    var rng = conf.getRange(2, 5, conf.getMaxRows() - 1, conf.getMaxColumns() - 4);
    var disp = rng.getDisplayValues();
    rng.setNumberFormat('@');
    rng.setValues(disp);
  }
  rebuildPendingCallsSheet(ss);
}

/**
 * ② 初期パスワードのハッシュ化（B列に入っている値を処理し、B列を消去）
 *   ・新規登録やパスワード再発行時は、B列に一時パスワードを入力してこの関数を実行
 *   ・該当者は次回ログイン時にパスワード変更が必須になります
 */
function migratePasswords() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var master = loadMaster(ss);
    var count = 0;
    for (var r = 1; r < master.rows.length; r++) {
      var rowData = master.rows[r];
      if (toStr(rowData[COL.ID]) === '') continue;
      if (migrateRowPassword(master.sheet, r + 1, rowData)) count++;
    }
    SpreadsheetApp.flush();
    Logger.log(count + '件の初期パスワードをハッシュ化しました。');
  } finally {
    lock.releaseLock();
  }
}

/** ③ 集計表更新トリガー（5分ごと）の設定 */
/**
 * 保存期間（2年）を過ぎたデータの削除（毎月1日の3時台に自動実行）
 *   対象：シフト希望・欠勤連絡・呼出履歴の古い行、希望シフト集計表の古い月のシート
 *   ※ いいね履歴・いいね累計は削除しない（全件保存）
 */
function cleanupOldData() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var now = new Date();
  var cutoff = new Date(now.getFullYear(), now.getMonth() - DATA_RETENTION_MONTHS, 1); // この日付より前を削除
  var cutoffYm = Utilities.formatDate(cutoff, TZ, 'yyyy-MM');
  var lock = LockService.getScriptLock();
  lock.waitLock(60000);
  var log = [];
  try {
    ['シフト希望', '欠勤連絡', '呼出履歴'].forEach(function(name) {
      var sheet = ss.getSheetByName(name);
      if (!sheet || sheet.getLastRow() < 2) return;
      var dates = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
      var n = 0;
      // 行は日時の古い順に並んでいるため、先頭から期限切れの行数を数える
      while (n < dates.length && isValidDate(dates[n][0]) && dates[n][0].getTime() < cutoff.getTime()) n++;
      if (n > 0) {
        sheet.deleteRows(2, n);
        log.push(name + ' ' + n + '行');
      }
    });
    var re = /^希望シフト集計表_(\d{4}-\d{2})$/;
    ss.getSheets().forEach(function(sh) {
      var m = sh.getName().match(re);
      if (m && m[1] < cutoffYm) {
        log.push(sh.getName());
        ss.deleteSheet(sh);
      }
    });
    rebuildPendingCallsSheet(ss); // 呼出履歴の行番号が変わるため作り直す
  } finally {
    lock.releaseLock();
  }
  // いいね履歴は削除せず、直近3か月より前を年別の保管ファイルへ移す
  try {
    var moved = archiveOldLikes();
    if (moved > 0) log.push('いいね履歴 ' + moved + '件を保管ファイルへ移動');
  } catch (e) {
    console.error(e);
    log.push('いいね履歴の保管でエラー：' + e.message);
  }
  Logger.log('保存期間（' + DATA_RETENTION_MONTHS + 'か月）を過ぎたデータを削除しました: ' + (log.join('、') || 'なし'));
}

function setupTriggers() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'rebuildDirtySummaries') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('rebuildDirtySummaries').timeBased().everyMinutes(5).create();
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'cleanupOldData') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('cleanupOldData').timeBased().onMonthDay(1).atHour(3).inTimezone(TZ).create();
  Logger.log('集計表の自動更新（5分ごと）と、古いデータの整理（毎月1日3時台）のトリガーを設定しました。');
}

/** 管理者用：スプレッドシートの使用セル数を確認（上限は1,000万セル） */
function reportSpreadsheetUsage() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var total = 0;
  var lines = [];
  ss.getSheets().forEach(function(sh) {
    var cells = sh.getMaxRows() * sh.getMaxColumns();
    total += cells;
    lines.push(sh.getName() + '：' + cells.toLocaleString() + 'セル（データ ' + sh.getLastRow() + '行）');
  });
  lines.sort();
  Logger.log(lines.join('\n'));
  Logger.log('合計：' + total.toLocaleString() + 'セル（上限1,000万セルの' + (total / 100000).toFixed(1) + '%）');
}

/** ★ 2026/12/10 更新の反映用：GASを貼り替えた後に1回実行（トリガーの再設定と、いいね累計の作成、保管フォルダの確認） */
function applyLatestUpdate() {
  setupTriggers();
  rebuildLikeTotals();
  DriveApp.getFolderById(LIKE_ARCHIVE_FOLDER_ID).getName(); // 保管フォルダへのアクセス確認（権限の承認）
  Logger.log('更新の反映が完了しました。');
}

/** 特定の社員番号のログインロックを解除（例：unlockLogin('1234')） */
function unlockLogin(id) {
  CacheService.getScriptCache().remove('lf_' + toStr(id));
  Logger.log('ロックを解除しました: ' + id);
}

/** 全員を強制ログアウト（トークン署名キーを再生成） */
function forceLogoutAll() {
  PropertiesService.getScriptProperties().setProperty('SESSION_SECRET',
    (Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''));
  Logger.log('全員のログインを無効化しました。');
}

/** Google Chat 通知テスト（例：testChatNotification('伊勢原')） */
function testChatNotification(center) {
  var r = sendChatMessage(center || '伊勢原', '✅ *【連携テスト】* SCアプリからの通知テストです。');
  Logger.log(r === null ? '通知先が未設定です（通知停止中）。' : r ? '送信成功' : '送信失敗');
}
