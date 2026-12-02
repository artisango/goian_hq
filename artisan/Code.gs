// ══════════════════════════════════════════════════════════════
//  아티잔 인터내셔널 · 통합 매출일보 플랫폼  (Apps Script 백엔드)
//
//  ■ 설치 (처음 1회)
//   1) 새 구글 스프레드시트를 하나 만든다 (이름 예: "아티잔 플랫폼")
//   2) 확장 프로그램 → Apps Script → 이 파일 내용을 전부 붙여넣고 저장
//   3) 스크립트 속성에 API_TOKEN, EDITOR_PIN 을 등록한다 (설치가이드 참고)
//   4) 배포 → 새 배포 → 유형 "웹 앱" → 실행: 나 / 액세스: 모든 사용자 → 배포
//   5) 나온 웹 앱 URL 을 GitHub 의 config.js 에 붙여넣는다
//
//  ■ 구조
//   - 이 시트의 [브랜드] 탭 : 브랜드별 설정(이름·지점·발주업체)
//   - 이 시트의 [브랜드로고] 탭 : 로고 이미지
//   - 브랜드별 데이터 : [<브랜드>_매출일보], [<브랜드>_근무] 탭
//        (브랜드 담당자 시트를 연결하면 그 시트 안에 만들어진다)
// ══════════════════════════════════════════════════════════════

var CODE_VERSION = '2026-12-02-v4';   // 버전 (수정공지의 버전과 비교하세요)

// ★ 중요: PIN·토큰·API키는 코드에 적지 않고 "스크립트 속성"에 넣습니다.
//   (⚙ 프로젝트 설정 → 스크립트 속성 → 속성 추가)
//     API_TOKEN         : 아무 긴 영문·숫자 (config.js 의 API_TOKEN 과 똑같이)
//     EDITOR_PIN        : 편집기 접속 번호
//     ANTHROPIC_API_KEY : 사진 인식용 키 (사진 인식 안 쓰면 생략 가능)
//   → 나중에 공지로 코드가 바뀌어도 이 파일 전체를 덮어쓰기만 하면 되고, 위 값은 그대로 유지됩니다.
var API_TOKEN  = PropertiesService.getScriptProperties().getProperty('API_TOKEN')  || '';
var EDITOR_PIN = PropertiesService.getScriptProperties().getProperty('EDITOR_PIN') || '';

var BRAND_TAB = '브랜드';
var LOGO_TAB  = '브랜드로고';
var TZ        = 'Asia/Seoul';
var LOGO_CHUNK = 40000;

// ── 사진 인식(명세표/POS 마감) 설정 ──
// API 키는 코드에 적지 말고: Apps Script 왼쪽 ⚙ 프로젝트 설정 → 스크립트 속성 → ANTHROPIC_API_KEY 로 추가하세요.
var SCAN_MODEL = 'claude-sonnet-5-5';
var SCAN_DAILY_LIMIT = 150;      // 하루 최대 인식 횟수(실수·악용으로 요금이 커지는 것 방지)
var SCAN_MAX_IMAGES = 8;
var VENDOR_REG_DAILY_LIMIT = 5;   // 앱(직원)에서 하루에 새로 등록할 수 있는 발주업체 수 (브랜드별)

// 매출일보 탭의 고정 열 (1~24). 25열부터는 발주업체별 열이 자동으로 붙는다.
var FIXED_HEADERS = ['기록ID','제출일시','기입일','지점명','사용자명','총매출','할인합계','순매출','발주합계','특이사항',
  '카드금액','카드건수','현금금액','현금건수','상품권금액','상품권건수',
  '입주사할인','입주사할인건수','고객서비스제공','고객서비스건수','블로거서비스','블로거서비스건수','기타할인','기타할인건수'];
var FIXED_COLS = 24;
var LEGACY_DISC = [['discIpju','입주사할인'],['discService','고객서비스제공'],['discBlogger','블로거서비스'],['discEtc','기타할인']];   // 고정 열 17~24 (금액,건수 쌍)
function defaultDiscounts() { return LEGACY_DISC.map(function(x) { return { id: x[0], name: x[1], active: true }; }); }
var SALE_KEYS = ['card','cash','gift'];                                  // 각각 + 'Amt' / 'Cnt'

// ══ 진입점 ═════════════════════════════════════════════════════
function doGet(e)  { return respond(dispatch(e.parameter.action, parseGetParams(e.parameter), e.parameter.token)); }
function doPost(e) {
  var body = {};
  try { body = JSON.parse(e.postData.contents); } catch (err) {}
  return respond(dispatch(body.action, body, body.token));
}
function respond(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function parseGetParams(p) {
  var out = {};
  Object.keys(p).forEach(function(k) {
    try { out[k] = JSON.parse(p[k]); } catch (err) { out[k] = p[k]; }
  });
  return out;
}

function dispatch(action, p, token) {
  try {
    if (!API_TOKEN) return { success: false, error: '스크립트 속성 API_TOKEN 이 아직 등록되지 않았어요.' };
    if (token !== API_TOKEN) return { success: false, error: '인증 실패' };

    // ── 편집기 (PIN 필요) ──
    var editorActions = { editorInfo:1, listBrands:1, getBrand:1, saveBrand:1, deleteBrand:1, applyBrand:1, connectSheet:1 };
    if (editorActions[action]) {
      if (!EDITOR_PIN) return { success: false, error: '스크립트 속성 EDITOR_PIN 이 아직 등록되지 않았어요.' };
      if (String(p.pin) !== String(EDITOR_PIN)) return { success: false, error: 'PIN이 올바르지 않습니다.' };
      if (action === 'editorInfo')   return editorInfo();
      if (action === 'listBrands')   return listBrands();
      if (action === 'getBrand')     return getBrandDraft(p.brandId);
      if (action === 'saveBrand')    return saveBrand(p.brand);
      if (action === 'deleteBrand')  return deleteBrand(p.brandId);
      if (action === 'applyBrand')   return applyBrand(p.brandId);
      if (action === 'connectSheet') return connectSheet(p.brandId, p.sheetRef);
    }

    // ── 매출일보 앱 ──
    if (action === 'getBrandConfig')   return getBrandConfig(p.brandId);
    if (action === 'registerVendor')   return registerVendor(p.brandId, p.name, p.group);
    if (action === 'saveRecord')       return saveRecord(p.brandId, p.data);
    if (action === 'updateRecord')     return updateRecord(p.brandId, p.recordId, p.data);
    if (action === 'deleteRecord' || action === 'deleteByRecordId') return deleteRecord(p.brandId, p.recordId);
    if (action === 'getMyRecords')     return getMyRecords(p.brandId, p.branch, p.userName, p.entryDate);
    if (action === 'getHistory')       return getHistory(p.brandId, p.branch);
    if (action === 'updateNote')       return updateNote(p.brandId, p.recordId, p.note);
    if (action === 'getYoyData')       return getYoyData(p.brandId, p.branch, p.entryDate);
    if (action === 'scanDocument')     return scanDocument(p.brandId, p.kind, p.images);
    return { success: false, error: '알 수 없는 요청: ' + action };
  } catch (err) {
    return { success: false, error: String(err && err.message ? err.message : err) };
  }
}

// ══ 공통 유틸 ══════════════════════════════════════════════════
function num(v) { var n = Number(v); return isNaN(n) ? 0 : n; }
function normDate(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  return String(v).slice(0, 10);
}
function nowStr() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'); }
function platformSS() { return SpreadsheetApp.getActiveSpreadsheet(); }

// ══ 레지스트리 (브랜드 / 로고 탭) ══════════════════════════════
var BRAND_HEADERS = ['브랜드ID','브랜드명','탭접두어','지점(JSON)','발주업체(JSON)','상태','적용본(JSON)','데이터시트ID','수정일시','적용버전','할인항목(JSON)'];

function ensureRegistry() {
  var ss = platformSS();
  var b = ss.getSheetByName(BRAND_TAB);
  if (!b) {
    b = ss.insertSheet(BRAND_TAB);
    b.getRange(1, 1, 1, BRAND_HEADERS.length).setValues([BRAND_HEADERS]).setFontWeight('bold').setBackground('#f3e9d2');
    b.setFrozenRows(1);
  }
  if (!b.getRange(1, BRAND_HEADERS.length).getValue()) b.getRange(1, BRAND_HEADERS.length).setValue(BRAND_HEADERS[BRAND_HEADERS.length - 1]).setFontWeight('bold').setBackground('#f3e9d2');
  var l = ss.getSheetByName(LOGO_TAB);
  if (!l) {
    l = ss.insertSheet(LOGO_TAB);
    l.getRange(1, 1, 1, 4).setValues([['브랜드ID','종류','순번','이미지데이터']]).setFontWeight('bold').setBackground('#f3e9d2');
    l.setFrozenRows(1);
  }
  return { brand: b, logo: l };
}

function readBrands() {
  var reg = ensureRegistry();
  var last = reg.brand.getLastRow();
  if (last < 2) return [];
  var rows = reg.brand.getRange(2, 1, last - 1, BRAND_HEADERS.length).getValues();
  return rows.map(function(r, i) {
    return {
      row: i + 2, brandId: String(r[0]), name: String(r[1]), tabPrefix: String(r[2]),
      branches: safeJson(r[3], []), vendors: safeJson(r[4], []), status: String(r[5] || 'draft'),
      applied: safeJson(r[6], null), dataSheetId: String(r[7] || ''), updatedAt: String(r[8] || ''), version: num(r[9]),
      discounts: safeJson(r[10], null) || defaultDiscounts()
    };
  });
}
function findBrand(brandId) {
  var all = readBrands();
  for (var i = 0; i < all.length; i++) if (all[i].brandId === String(brandId)) return all[i];
  return null;
}
function safeJson(s, dflt) { try { return s ? JSON.parse(s) : dflt; } catch (e) { return dflt; } }

function writeBrandRow(rowNum, b) {
  var reg = ensureRegistry();
  var vals = [[b.brandId, b.name, b.tabPrefix, JSON.stringify(b.branches), JSON.stringify(b.vendors), b.status,
               b.applied ? JSON.stringify(b.applied) : '', b.dataSheetId || '', nowStr(), b.version || 0, JSON.stringify(b.discounts || defaultDiscounts())]];
  if (rowNum) reg.brand.getRange(rowNum, 1, 1, BRAND_HEADERS.length).setValues(vals);
  else reg.brand.getRange(reg.brand.getLastRow() + 1, 1, 1, BRAND_HEADERS.length).setValues(vals);
}

function getLogo(brandId, kind) {
  var reg = ensureRegistry();
  var last = reg.logo.getLastRow();
  if (last < 2) return '';
  var rows = reg.logo.getRange(2, 1, last - 1, 4).getValues()
    .filter(function(r) { return String(r[0]) === String(brandId) && String(r[1]) === kind; })
    .sort(function(a, b) { return num(a[2]) - num(b[2]); });
  return rows.map(function(r) { return String(r[3]); }).join('');
}
function setLogo(brandId, kind, dataUrl) {
  var reg = ensureRegistry();
  var last = reg.logo.getLastRow();
  if (last >= 2) {
    var ids = reg.logo.getRange(2, 1, last - 1, 2).getValues();
    for (var i = ids.length - 1; i >= 0; i--) {
      if (String(ids[i][0]) === String(brandId) && String(ids[i][1]) === kind) reg.logo.deleteRow(i + 2);
    }
  }
  if (!dataUrl) return;
  var rows = [];
  for (var p = 0, n = 0; p < dataUrl.length; p += LOGO_CHUNK, n++) rows.push([brandId, kind, n, dataUrl.substr(p, LOGO_CHUNK)]);
  var start = reg.logo.getLastRow() + 1;
  reg.logo.getRange(start, 4, rows.length, 1).setNumberFormat('@');
  reg.logo.getRange(start, 1, rows.length, 4).setValues(rows);
}

// ══ 편집기 API ═════════════════════════════════════════════════
function editorInfo() {
  var email = '';
  try { email = Session.getEffectiveUser().getEmail(); } catch (e) {}
  return { success: true, ownerEmail: email, platformSheetUrl: platformSS().getUrl() };
}

function listBrands() {
  var out = readBrands().map(function(b) {
    return { brandId: b.brandId, name: b.name, status: b.status, branches: b.branches,
             vendorCount: b.vendors.filter(function(v) { return v.active !== false; }).length,
             version: b.version, dataSheetId: b.dataSheetId, logo: getLogo(b.brandId, 'draft') };
  });
  return { success: true, brands: out };
}

function getBrandDraft(brandId) {
  var b = findBrand(brandId);
  if (!b) return { success: false, error: '브랜드를 찾을 수 없습니다.' };
  return { success: true, brand: { brandId: b.brandId, name: b.name, branches: b.branches, vendors: b.vendors, discounts: b.discounts,
    status: b.status, version: b.version, dataSheetId: b.dataSheetId, tabPrefix: b.tabPrefix, logo: getLogo(b.brandId, 'draft') } };
}

function cleanList(arr) {
  var seen = {}, out = [];
  (arr || []).forEach(function(x) {
    var s = String(x).trim();
    if (s && !seen[s]) { seen[s] = true; out.push(s); }
  });
  return out;
}

function saveBrand(input) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var name = String(input.name || '').trim();
    if (!name) return { success: false, error: '브랜드명을 입력해 주세요.' };
    var branches = cleanList(input.branches);
    // 발주업체: id 는 한번 정해지면 이름을 바꿔도 유지 (과거 데이터 연결용)
    var vendors = [], usedIds = {}, usedNames = {};
    (input.vendors || []).forEach(function(v) {
      var vn = String(v.name || '').trim();
      if (!vn || usedNames[vn]) return;
      usedNames[vn] = true;
      var id = String(v.id || '').trim();
      if (!id || usedIds[id]) id = 'v' + Utilities.getUuid().replace(/-/g, '').slice(0, 8);
      usedIds[id] = true;
      vendors.push({ id: id, name: vn, group: String(v.group || '').trim(), active: v.active !== false });
    });

    // 할인 항목: 발주업체와 같은 방식 (id 고정, 이름 변경 가능, 삭제=숨김)
    var discounts = [], dIds = {}, dNames = {};
    (input.discounts || []).forEach(function(d) {
      var dn = String(d.name || '').trim();
      if (!dn || dNames[dn]) return;
      dNames[dn] = true;
      var id = String(d.id || '').trim();
      if (!id || dIds[id]) id = 'd' + Utilities.getUuid().replace(/-/g, '').slice(0, 8);
      dIds[id] = true;
      discounts.push({ id: id, name: dn, active: d.active !== false });
    });
    if (!discounts.length) discounts = defaultDiscounts();

    var b = input.brandId ? findBrand(input.brandId) : null;
    var isNew = !b;
    if (isNew) {
      b = { brandId: 'b' + Utilities.getUuid().replace(/-/g, '').slice(0, 8), status: 'draft', applied: null, dataSheetId: '', version: 0, row: 0 };
      var prefix = name.replace(/[\\\/\?\*\[\]:]/g, '').slice(0, 20) || b.brandId;
      var taken = {}; readBrands().forEach(function(x) { taken[x.tabPrefix] = true; });
      var cand = prefix, n = 2;
      while (taken[cand]) { cand = prefix + n; n++; }
      b.tabPrefix = cand;
    } else if (b.status === 'applied') {
      b.status = 'modified';
    }
    b.name = name; b.branches = branches; b.vendors = vendors; b.discounts = discounts;
    writeBrandRow(b.row, b);

    if (input.logo !== undefined && input.logo !== null) {
      if (String(input.logo).length > 700000) return { success: false, error: '로고 용량이 너무 큽니다. (더 작은 이미지를 사용해 주세요)' };
      setLogo(b.brandId, 'draft', input.logo);
    }
    return { success: true, brandId: b.brandId, vendors: vendors, discounts: discounts };
  } finally { lock.releaseLock(); }
}

function deleteBrand(brandId) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var b = findBrand(brandId);
    if (!b) return { success: false, error: '브랜드를 찾을 수 없습니다.' };
    setLogo(b.brandId, 'draft', '');
    setLogo(b.brandId, 'applied', '');
    ensureRegistry().brand.deleteRow(b.row);
    return { success: true, note: '데이터 탭(' + b.tabPrefix + '_매출일보 등)은 지우지 않았습니다. 필요 없으면 직접 삭제하세요.' };
  } finally { lock.releaseLock(); }
}

function applyBrand(brandId) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var b = findBrand(brandId);
    if (!b) return { success: false, error: '브랜드를 찾을 수 없습니다.' };
    if (!b.branches.length) return { success: false, error: '지점을 1개 이상 등록해 주세요.' };
    b.version = (b.version || 0) + 1;
    b.applied = { name: b.name, branches: b.branches, vendors: b.vendors, discounts: b.discounts, version: b.version, appliedAt: nowStr() };
    b.status = 'applied';
    setLogo(b.brandId, 'applied', getLogo(b.brandId, 'draft'));
    var warn = '';
    try { ensureBrandSheets(b); } catch (e) { warn = '데이터 시트 준비 중 문제: ' + e.message; }
    writeBrandRow(b.row, b);
    return { success: true, version: b.version, warning: warn };
  } finally { lock.releaseLock(); }
}

function parseSheetId(ref) {
  var s = String(ref || '').trim();
  var m = s.match(/\/d\/([a-zA-Z0-9_-]{20,})/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]{20,}$/.test(s)) return s;
  return '';
}

function connectSheet(brandId, sheetRef) {
  var b = findBrand(brandId);
  if (!b) return { success: false, error: '브랜드를 찾을 수 없습니다.' };
  var id = parseSheetId(sheetRef);
  var email = ''; try { email = Session.getEffectiveUser().getEmail(); } catch (e) {}
  if (!id) {
    // 비우면 플랫폼 시트 자체를 사용
    b.dataSheetId = '';
  } else {
    try { SpreadsheetApp.openById(id).getName(); }
    catch (e) { return { success: false, error: '시트를 열 수 없습니다. 해당 시트를 ' + (email || '이 스크립트 소유 계정') + ' 에게 "편집자"로 공유했는지 확인해 주세요.' }; }
    b.dataSheetId = id;
  }
  var ctxBrand = b;
  if (!b.applied) b.applied = { name: b.name, branches: b.branches, vendors: b.vendors, discounts: b.discounts, version: 0 };
  ensureBrandSheets({ tabPrefix: b.tabPrefix, dataSheetId: b.dataSheetId, applied: b.applied });
  writeBrandRow(b.row, b);
  var ss = b.dataSheetId ? SpreadsheetApp.openById(b.dataSheetId) : platformSS();
  return { success: true, sheetName: ss.getName(), sheetUrl: ss.getUrl() };
}

// ══ 브랜드 데이터 시트 ═════════════════════════════════════════
function dataSS(b) { return b.dataSheetId ? SpreadsheetApp.openById(b.dataSheetId) : platformSS(); }

// 매출일보 탭 + 발주업체/할인 항목별 열을 준비한다 (없으면 만들고, 이름이 바뀌었으면 헤더를 고친다)
//  - 발주업체 열 : 헤더 메모 = 업체id
//  - 추가 할인 열 : 헤더 메모 = 'D:'+할인id (금액), 'D:'+할인id+'#c' (건수)   ※ 기본 4종은 고정 열 17~24 사용
function appliedDiscounts(cfg) { return (cfg && cfg.discounts && cfg.discounts.length) ? cfg.discounts : defaultDiscounts(); }

function scanCols(sales) {
  var lastCol = Math.max(sales.getLastColumn(), FIXED_COLS);
  var notes = sales.getRange(1, 1, 1, lastCol).getNotes()[0];
  var heads = sales.getRange(1, 1, 1, lastCol).getValues()[0];
  var m = { colOf: {}, dAmt: {}, dCnt: {}, lastCol: lastCol, heads: heads };
  LEGACY_DISC.forEach(function(x, i) { m.dAmt[x[0]] = 17 + i * 2; m.dCnt[x[0]] = 18 + i * 2; });
  for (var c = FIXED_COLS; c < lastCol; c++) {
    var n = notes[c]; if (!n) continue;
    if (n.indexOf('D:') === 0) {
      if (/#c$/.test(n)) m.dCnt[n.slice(2, -2)] = c + 1; else m.dAmt[n.slice(2)] = c + 1;
    } else m.colOf[n] = c + 1;
  }
  return m;
}

function ensureBrandSheets(b) {
  var ss = dataSS(b);
  var sales = ss.getSheetByName(b.tabPrefix + '_매출일보');
  if (!sales) {
    sales = ss.insertSheet(b.tabPrefix + '_매출일보');
    sales.getRange(1, 1, 1, FIXED_COLS).setValues([FIXED_HEADERS]).setFontWeight('bold').setBackground('#f3e9d2');
    sales.setFrozenRows(1);
  }
  var m = scanCols(sales);
  var lastCol = m.lastCol;
  function addCol(label, note) {
    lastCol++;
    sales.getRange(1, lastCol).setValue(label).setNote(note).setFontWeight('bold').setBackground('#f3e9d2');
    return lastCol;
  }
  ((b.applied && b.applied.vendors) || []).forEach(function(v) {
    var label = '발주_' + v.name;
    if (m.colOf[v.id]) { if (m.heads[m.colOf[v.id] - 1] !== label) sales.getRange(1, m.colOf[v.id]).setValue(label); }
    else m.colOf[v.id] = addCol(label, v.id);
  });
  var legacy = {}; LEGACY_DISC.forEach(function(x) { legacy[x[0]] = true; });
  appliedDiscounts(b.applied).forEach(function(d) {
    if (legacy[d.id]) {   // 기본 4종은 고정 열 — 이름이 바뀌면 헤더만 고친다
      var fi = LEGACY_DISC.map(function(x) { return x[0]; }).indexOf(d.id);
      if (m.heads[16 + fi * 2] !== d.name) { sales.getRange(1, 17 + fi * 2).setValue(d.name); sales.getRange(1, 18 + fi * 2).setValue(d.name + '건수'); }
      return;
    }
    var la = '할인_' + d.name, lc = '할인건수_' + d.name;
    if (m.dAmt[d.id]) {
      if (m.heads[m.dAmt[d.id] - 1] !== la) sales.getRange(1, m.dAmt[d.id]).setValue(la);
      if (m.dCnt[d.id] && m.heads[m.dCnt[d.id] - 1] !== lc) sales.getRange(1, m.dCnt[d.id]).setValue(lc);
    } else {
      m.dAmt[d.id] = addCol(la, 'D:' + d.id);
      m.dCnt[d.id] = addCol(lc, 'D:' + d.id + '#c');
    }
  });
  return { sales: sales, colOf: m.colOf, dAmt: m.dAmt, dCnt: m.dCnt };
}

// 앱 요청용: 적용된 브랜드의 컨텍스트 (시트, 업체/할인 열 번호)
function brandCtx(brandId) {
  var b = findBrand(brandId);
  if (!b || !b.applied) throw new Error('적용된 브랜드가 아닙니다. (편집기에서 "적용"을 먼저 해주세요)');
  var ss = dataSS(b);
  var sales = ss.getSheetByName(b.tabPrefix + '_매출일보');
  var m = sales ? scanCols(sales) : null;
  var need = !m || (b.applied.vendors || []).some(function(v) { return !m.colOf[v.id]; })
    || appliedDiscounts(b.applied).some(function(d) { return !m.dAmt[d.id] || !m.dCnt[d.id]; });
  if (need) { var made = ensureBrandSheets(b); sales = made.sales; m = scanCols(sales); }
  return { brand: b, cfg: b.applied, sales: sales, colOf: m.colOf, dAmt: m.dAmt, dCnt: m.dCnt, width: Math.max(sales.getLastColumn(), FIXED_COLS) };
}

function readRecent(sheet, maxRows, width) {
  var last = sheet.getLastRow();
  if (last < 2) return [];
  var start = Math.max(2, last - maxRows + 1);
  return sheet.getRange(start, 1, last - start + 1, width).getValues().map(function(r, i) { r.__row = start + i; return r; });
}

// ══ 앱: 설정 ══════════════════════════════════════════════════
function getBrandConfig(brandId) {
  var b = findBrand(brandId);
  if (!b) return { success: false, error: '등록되지 않은 브랜드입니다.' };
  if (!b.applied) return { success: false, error: '아직 적용되지 않은 브랜드입니다.' };
  return { success: true, brandId: b.brandId, name: b.applied.name, branches: b.applied.branches,
           vendors: b.applied.vendors, discounts: appliedDiscounts(b.applied), version: b.applied.version, logo: getLogo(b.brandId, 'applied') };
}

// ══ 앱: 발주업체 자동 등록 (명세표 사진 인식 후 직원이 등록) ═════
function vendorKey(n) {
  return String(n || '').toLowerCase().replace(/\(주\)|㈜|\(유\)|\(합\)|주식회사|유한회사|\(사\)/g, '').replace(/[\s\.\-_·,()]/g, '');
}
function registerVendor(brandId, name, group) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var b = findBrand(brandId);
    if (!b || !b.applied) return { success: false, error: '적용된 브랜드가 아닙니다.' };
    name = String(name || '').replace(/\s+/g, ' ').trim();
    group = String(group || '').trim();
    if (!name) return { success: false, error: '업체명을 입력해 주세요.' };
    if (name.length > 30) return { success: false, error: '업체명이 너무 깁니다. (30자 이내)' };
    var key = vendorKey(name);
    if (!key) return { success: false, error: '업체명을 확인해 주세요.' };
    var applied = b.applied.vendors || [];
    // 이미 쓰는 업체와 같으면 막는다 ((주) 표기·띄어쓰기 차이 무시)
    for (var i = 0; i < applied.length; i++) {
      if (vendorKey(applied[i].name) === key && applied[i].active !== false)
        return { success: false, error: '이미 등록된 업체입니다: ' + applied[i].name, existingId: applied[i].id };
    }
    // 묶음은 기존 묶음만 선택 가능 (새 묶음은 편집기에서만)
    if (group) {
      var okGroup = applied.some(function(v) { return v.active !== false && v.group === group; });
      if (!okGroup) return { success: false, error: '존재하지 않는 묶음입니다.' };
    }
    // 숨김 처리돼 있던 같은 업체는 되살린다 (과거 기록 유지)
    var revived = null;
    for (var j = 0; j < applied.length; j++) if (vendorKey(applied[j].name) === key) revived = applied[j];
    // 하루 등록 한도 (실수·남용 방지)
    var props = PropertiesService.getScriptProperties();
    var ck = 'reg_' + b.brandId + '_' + Utilities.formatDate(new Date(), TZ, 'yyyyMMdd');
    var used = num(props.getProperty(ck));
    if (used >= VENDOR_REG_DAILY_LIMIT) return { success: false, error: '오늘 새 업체 등록 가능 횟수를 모두 사용했어요. 담당 매니저에게 편집기에서 추가를 요청해 주세요.' };

    var vendor;
    if (revived) { revived.active = true; revived.group = group; vendor = revived; }
    else {
      // 편집기 초안에 같은 이름이 이미 있으면 같은 id를 쓴다 (나중에 적용해도 중복되지 않게)
      var draftSame = (b.vendors || []).filter(function(v) { return vendorKey(v.name) === key; })[0];
      vendor = { id: draftSame ? draftSame.id : 'v' + Utilities.getUuid().replace(/-/g, '').slice(0, 8), name: draftSame ? draftSame.name : name, group: group, active: true };
      applied.push(vendor);
    }
    b.applied.vendors = applied;
    var dv = (b.vendors || []).filter(function(v) { return v.id === vendor.id; })[0];
    if (dv) { dv.active = true; dv.group = vendor.group; dv.name = vendor.name; }
    else { b.vendors = (b.vendors || []).concat([{ id: vendor.id, name: vendor.name, group: vendor.group, active: true }]); }
    writeBrandRow(b.row, b);
    ensureBrandSheets(b);
    props.setProperty(ck, String(used + 1));
    return { success: true, vendor: { id: vendor.id, name: vendor.name, group: vendor.group }, revived: !!revived };
  } finally { lock.releaseLock(); }
}

// ══ 앱: 저장/수정/삭제 ════════════════════════════════════════
function buildRow(ctx, data, recordId, submittedAt, prev) {
  var row = new Array(ctx.width).fill('');
  var sale = {}, totalSales = 0, discount = 0;
  SALE_KEYS.forEach(function(k) { sale[k + 'Amt'] = num(data[k + 'Amt']); sale[k + 'Cnt'] = num(data[k + 'Cnt']); totalSales += sale[k + 'Amt']; });
  var order = 0;
  var vmap = data.vendors || {};
  Object.keys(ctx.colOf).forEach(function(id) {
    var col = ctx.colOf[id];
    var v = (vmap[id] !== undefined) ? num(vmap[id]) : (prev ? num(prev[col - 1]) : 0);   // 입력에 없는 업체(숨김 처리된 업체)는 기존값 유지
    row[col - 1] = v; order += v;
  });
  // 할인: 입력에 없는 항목(숨김 처리된 항목)은 기존값 유지
  Object.keys(ctx.dAmt).forEach(function(id) {
    var a = (data[id] !== undefined) ? num(data[id]) : (prev ? num(prev[ctx.dAmt[id] - 1]) : 0);
    var c = (data[id + 'Cnt'] !== undefined) ? num(data[id + 'Cnt']) : (prev && ctx.dCnt[id] ? num(prev[ctx.dCnt[id] - 1]) : 0);
    row[ctx.dAmt[id] - 1] = a; if (ctx.dCnt[id]) row[ctx.dCnt[id] - 1] = c;
    discount += a;
  });
  var base = [recordId, submittedAt, data.entryDate, data.branch, data.userName, totalSales, discount, totalSales - discount, order, data.note || '',
    sale.cardAmt, sale.cardCnt, sale.cashAmt, sale.cashCnt, sale.giftAmt, sale.giftCnt];
  for (var i = 0; i < base.length; i++) row[i] = base[i];
  return row;
}

function validateData(ctx, data) {
  if (!data) throw new Error('데이터가 없습니다.');
  if (ctx.cfg.branches.indexOf(data.branch) < 0) throw new Error('등록되지 않은 지점입니다: ' + data.branch);
  if (!data.userName) throw new Error('사용자명이 없습니다.');
  if (!data.entryDate) throw new Error('기입일이 없습니다.');
}

function saveRecord(brandId, data) {
  var ctx = brandCtx(brandId);
  validateData(ctx, data);
  var recordId = 'REC-' + Utilities.getUuid().replace(/-/g, '').slice(0, 12).toUpperCase();
  var row = buildRow(ctx, data, recordId, nowStr(), null);
  ctx.sales.getRange(ctx.sales.getLastRow() + 1, 1, 1, ctx.width).setValues([row]);
  return { success: true, recordId: recordId, accumulated: calcAccumulated(ctx, data.branch, data.entryDate) };
}

function findRecordRow(ctx, recordId) {
  var last = ctx.sales.getLastRow();
  if (last < 2) return 0;
  var ids = ctx.sales.getRange(1, 1, last, 1).getValues();
  for (var i = ids.length - 1; i >= 1; i--) if (String(ids[i][0]) === String(recordId)) return i + 1;
  return 0;
}

function updateRecord(brandId, recordId, data) {
  var ctx = brandCtx(brandId);
  validateData(ctx, data);
  var rowNum = findRecordRow(ctx, recordId);
  if (!rowNum) return { success: false, error: '수정할 기록을 찾을 수 없습니다.' };
  var prev = ctx.sales.getRange(rowNum, 1, 1, ctx.width).getValues()[0];
  var row = buildRow(ctx, data, recordId, String(prev[1]), prev);
  ctx.sales.getRange(rowNum, 1, 1, ctx.width).setValues([row]);
  return { success: true, recordId: recordId, accumulated: calcAccumulated(ctx, data.branch, data.entryDate) };
}

function deleteRecord(brandId, recordId) {
  var ctx = brandCtx(brandId);
  var rowNum = findRecordRow(ctx, recordId);
  if (rowNum) ctx.sales.deleteRow(rowNum);
  return { success: true };
}

function updateNote(brandId, recordId, note) {
  var ctx = brandCtx(brandId);
  var rowNum = findRecordRow(ctx, recordId);
  if (!rowNum) return { success: false, error: '기록을 찾을 수 없습니다.' };
  ctx.sales.getRange(rowNum, 10).setValue(note || '');
  return { success: true };
}

// ══ 앱: 조회 ══════════════════════════════════════════════════
function rowToRecord(ctx, r) {
  var vendors = {};
  Object.keys(ctx.colOf).forEach(function(id) { vendors[id] = num(r[ctx.colOf[id] - 1]); });
  var rec = { recordId: String(r[0]), entryDate: normDate(r[2]), branch: r[3], userName: r[4],
    totalSales: num(r[5]), discount: num(r[6]), netSales: num(r[7]), dailyOrderTotal: num(r[8]), note: String(r[9] || ''),
    cardAmt: num(r[10]), cardCnt: num(r[11]), cashAmt: num(r[12]), cashCnt: num(r[13]), giftAmt: num(r[14]), giftCnt: num(r[15]),
    vendors: vendors };
  Object.keys(ctx.dAmt).forEach(function(id) {
    rec[id] = num(r[ctx.dAmt[id] - 1]); rec[id + 'Cnt'] = ctx.dCnt[id] ? num(r[ctx.dCnt[id] - 1]) : 0;
  });
  return rec;
}

function getMyRecords(brandId, branch, userName, entryDate) {
  var ctx = brandCtx(brandId);
  var rows = readRecent(ctx.sales, 600, ctx.width).filter(function(r) {
    return r[3] === branch && String(r[4]) === String(userName) && normDate(r[2]) === normDate(entryDate);
  });
  return { success: true, rows: rows.map(function(r) { return rowToRecord(ctx, r); }) };
}

function getHistory(brandId, branch) {
  var ctx = brandCtx(brandId);
  var rows = readRecent(ctx.sales, 400, ctx.width).filter(function(r) { return r[3] === branch; })
    .map(function(r) { return rowToRecord(ctx, r); });
  rows.sort(function(a, b) { return a.entryDate < b.entryDate ? 1 : a.entryDate > b.entryDate ? -1 : 0; });
  return { success: true, rows: rows.slice(0, 30) };
}

function calcAccumulated(ctx, branch, entryDateStr) {
  var rows = readRecent(ctx.sales, 4000, ctx.width);
  var ymd = normDate(entryDateStr), ym = ymd.slice(0, 7);
  var t = { totalSales: 0, totalDiscount: 0, totalNetSales: 0, totalOrderAmt: 0 };
  var vt = {};
  Object.keys(ctx.colOf).forEach(function(id) { vt[id] = 0; });
  rows.forEach(function(r) {
    if (r[3] !== branch) return;
    var d = normDate(r[2]);
    if (d.slice(0, 7) !== ym || d > ymd) return;
    t.totalSales += num(r[5]); t.totalDiscount += num(r[6]); t.totalNetSales += num(r[7]); t.totalOrderAmt += num(r[8]);
    Object.keys(ctx.colOf).forEach(function(id) { vt[id] += num(r[ctx.colOf[id] - 1]); });
  });
  var vr = {};
  Object.keys(vt).forEach(function(id) { vr[id] = t.totalSales > 0 ? (vt[id] / t.totalSales * 100).toFixed(1) : '0.0'; });
  t.costRate = t.totalSales > 0 ? (t.totalOrderAmt / t.totalSales * 100).toFixed(1) : '0.0';
  t.vendorTotals = vt; t.vendorRates = vr;
  return t;
}

function sumPeriod(rows, branch, from, to) {
  var s = 0, o = 0;
  rows.forEach(function(r) {
    if (r[3] !== branch) return;
    var d = normDate(r[2]);
    if (d < from || d > to) return;
    s += num(r[5]); o += num(r[8]);
  });
  return { totalSales: s, totalOrder: o, costRate: s > 0 ? (o / s * 100).toFixed(1) : '0.0' };
}

function getYoyData(brandId, branch, entryDate) {
  var ctx = brandCtx(brandId);
  var rows = readRecent(ctx.sales, 4000, ctx.width);
  var d = normDate(entryDate);
  var y = Number(d.slice(0, 4)), m = d.slice(5, 7), day = d.slice(8, 10);
  var cur = sumPeriod(rows, branch, y + '-' + m + '-01', d);
  var pre = sumPeriod(rows, branch, (y - 1) + '-' + m + '-01', (y - 1) + '-' + m + '-' + day);
  return { success: true, curYear: y, preYear: y - 1, month: Number(m), day: Number(day), current: cur, previous: pre };
}


// ══ 사진 인식 (명세표 / POS 영업마감) ═════════════════════════
// 처음 1회: Apps Script 에서 이 함수를 선택해 실행 → 외부 서비스 연결 권한 승인
function authorizeScan() { UrlFetchApp.fetch('https://api.anthropic.com', { muteHttpExceptions: true }); return 'ok'; }

function scanDocument(brandId, kind, images) {
  var b = findBrand(brandId);
  if (!b || !b.applied) return { success: false, error: '적용된 브랜드가 아닙니다.' };
  if (kind !== 'purchase' && kind !== 'sales') return { success: false, error: '인식 종류가 올바르지 않습니다.' };
  if (!images || !images.length) return { success: false, error: '사진이 없습니다.' };
  if (images.length > SCAN_MAX_IMAGES) return { success: false, error: '사진은 한 번에 ' + SCAN_MAX_IMAGES + '장까지 가능합니다.' };
  var key = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!key) return { success: false, error: 'API 키가 아직 등록되지 않았어요. (스크립트 속성 ANTHROPIC_API_KEY)' };

  // 하루 사용 횟수 제한
  var lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    var props = PropertiesService.getScriptProperties();
    var dk = 'scan_' + Utilities.formatDate(new Date(), TZ, 'yyyyMMdd');
    var used = num(props.getProperty(dk));
    if (used >= SCAN_DAILY_LIMIT) return { success: false, error: '오늘 사진 인식 가능 횟수를 모두 사용했어요.' };
    props.setProperty(dk, String(used + 1));
  } finally { lock.releaseLock(); }

  var content = [];
  images.forEach(function(img) {
    var m = String(img).match(/^data:(image\/[a-z+]+);base64,(.+)$/);
    if (m) content.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
  });
  if (!content.length) return { success: false, error: '이미지 형식을 읽을 수 없습니다.' };
  content.push({ type: 'text', text: kind === 'purchase' ? purchasePrompt(b.applied.vendors) : salesPrompt() });

  var resp = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    payload: JSON.stringify({ model: SCAN_MODEL, max_tokens: 3000, messages: [{ role: 'user', content: content }] })
  });
  var code = resp.getResponseCode(), text = resp.getContentText();
  if (code !== 200) {
    var msg = ''; try { msg = JSON.parse(text).error.message; } catch (e) {}
    return { success: false, error: '사진 인식 서버 오류(' + code + ') ' + msg };
  }
  var out = '';
  try { out = JSON.parse(text).content.map(function(c) { return c.text || ''; }).join(''); } catch (e) {}
  var i = out.indexOf('{'), j = out.lastIndexOf('}');
  if (i < 0 || j < i) return { success: false, error: '사진에서 내용을 읽지 못했어요. 더 밝고 선명하게 다시 찍어주세요.' };
  var data;
  try { data = JSON.parse(out.slice(i, j + 1)); } catch (e) { return { success: false, error: '인식 결과를 해석하지 못했어요. 다시 시도해 주세요.' }; }
  return { success: true, kind: kind, data: data };
}

function purchasePrompt(vendors) {
  var list = (vendors || []).filter(function(v) { return v.active !== false; })
    .map(function(v) { return '- id=' + v.id + ' / 이름=' + v.name + (v.group ? ' / 묶음=' + v.group : ''); }).join('\n');
  return '첨부된 사진은 한국 식당의 거래명세표(납품/매입 명세서)입니다. 손글씨일 수도 있고, 사진이 회전되었거나, 여러 업체가 섞여 있거나, 한 명세표가 여러 장(Page 1/2, 2/2)일 수 있습니다.\n\n'
   + '등록된 발주업체:\n' + list + '\n\n'
   + '규칙:\n'
   + '1) 공급자(공급하는 쪽) 상호 기준으로 명세표를 묶어 업체별 1건으로 만드세요. 공급받는 자(식당)는 무시합니다.\n'
   + '2) vendorId: 위 등록 업체 중 같은 업체를 고르세요. 이름이 비슷한 서로 다른 업체(예: 마린푸드와 주식회사 마린)를 혼동하지 마세요. 확실치 않으면 null.\n'
   + '3) total = 이번 거래(이 명세표)로 새로 발생한 지급 금액만입니다. 부가세가 있으면 포함하세요.\n'
   + '   - 전잔액/전잔금/전잔고/전일미수/이월/미수금/총미수잔액/현잔액/현잔고/후잔/누계 등 이전 외상이 더해진 "합계"는 쓰지 마세요. 이번 거래 금액은 「매출합계·합계·총합계액·출고금액」 처럼 이번 전표의 품목 합계를 뜻하는 칸입니다. (예: 이번 거래 606,000 + 전잔액 1,148,400 = 합계 1,754,400 이면 total은 606,000)\n'
   + '   - 반품·차감 줄(음수 금액)은 이미 반영된 소계/합계를 쓰세요.\n'
   + '   - 명세표가 여러 장이면 마지막 장의 총합계액이 있으면 그것을, 없으면 모든 장의 품목 합계액을 더하세요. 같은 장을 두 번 더하지 마세요.\n'
   + '   - 공병·용기 보증금이 따로 있는 주류 명세표는: (매출합계 = 상품+부가세+보증금) 에서 회수합계(회수한 공병·용기 금액)를 뺀 실지불액을 total로 하고, note에 "보증금 포함, 회수 차감"이라고 적으세요.\n'
   + '   - 전표에 "Page 1/5" 처럼 장 수가 적혀 있어도, 사진에 품목 합계(합계·출고금액)가 보이고 품목 금액의 합과 맞으면 그 금액을 total로 하세요. 합계가 안 보이는 장만 찍힌 경우에만 note에 "일부 장만 촬영된 것 같아요"라고 적고 confidence를 낮추세요.\n'
   + '4) supply=공급가액, vat=부가세(면세/없으면 0). date=YYYY-MM-DD(손글씨면 읽히는 대로).\n'
   + '5) 손글씨 숫자는 품목 금액 합계와 합계란이 서로 맞는지 검산하고, 맞지 않거나 흐리면 confidence를 낮추고 note에 이유를 쓰세요.\n'
   + '6) 금액은 쉼표 없는 정수(원). 읽을 수 없는 값은 null. 지어내지 마세요.\n\n'
   + '오직 JSON만 출력: {"invoices":[{"supplier":"","vendorId":null,"total":0,"supply":0,"vat":0,"date":"","pages":1,"confidence":"high","note":""}]}';
}

function salesPrompt() {
  return '첨부된 사진은 한국 식당 POS의 [영업마감내역] 영수증입니다(휘어지거나 흐릿할 수 있음). 아래 JSON으로만 답하세요.\n\n'
   + '- businessDate: 영업일자(YYYY-MM-DD)\n'
   + '- totalSales: 총매출액(할인 차감 전), totalCount: 총매출 건수\n'
   + '- discountTotal: 할인금액 합계, netSales: 순매출액\n'
   + '- payments: 영업매출내역의 결제수단별 {amount,count}. card=신용카드 본줄, cash=현금 본줄, gift=상품권(없으면 0). 앞에 "-"가 붙은 하위 줄(현금영수증, 임의등록)은 본줄에 포함된 내역이니 따로 더하지 마세요.\n'
   + '- discounts: 할인내역에서 건수나 금액이 0이 아닌 줄만 [{label,amount,count}] (영수증에 인쇄된 이름 그대로, 읽기 어려우면 가장 가까운 한글로)\n'
   + '금액은 쉼표 없는 정수(원). 읽을 수 없으면 null이고 지어내지 마세요. 값들이 서로 맞지 않으면(예: 결제합계≠순매출) note에 한국어로 적으세요.\n\n'
   + '{"businessDate":"","totalSales":0,"totalCount":0,"discountTotal":0,"netSales":0,"payments":{"card":{"amount":0,"count":0},"cash":{"amount":0,"count":0},"gift":{"amount":0,"count":0}},"discounts":[{"label":"","amount":0,"count":0}],"note":""}';
}
