'use strict';
/* のりかえ比較 — 乗り換え駅をピン留めして接続を比べる個人用ツール。
   ルート設定はすべて localStorage（端末内）に保存される。 */

// ---------- 時刻表データの準備 ----------
const SERVICES = TT.services.map(s => {
  const runs = {};
  for (const kind of ['wd', 'hol']) {
    runs[kind] = {};
    for (const d of ['E', 'W']) {
      runs[kind][d] = s[kind][d].map(r => ({ type: r[0], dest: r[1], times: new Map(r[2]) }));
    }
  }
  return { id: s.id, name: s.name, stations: s.stations,
           idx: new Map(s.stations.map((n, i) => [n, i])), runs };
});
const STATION_ORDER = [];
for (const s of SERVICES) for (const n of s.stations) if (!STATION_ORDER.includes(n)) STATION_ORDER.push(n);

// ---------- 状態 ----------
const LS = { routes: 'nk_routes', active: 'nk_active', mode: 'nk_mode', day: 'nk_day', token: 'nk_odpt_token', boarded: 'nk_boarded' };
let routes = [];
try { routes = JSON.parse(localStorage.getItem(LS.routes) || '[]'); } catch (e) { routes = []; }
let activeRoute = Math.min(parseInt(localStorage.getItem(LS.active) || '0', 10) || 0, Math.max(routes.length - 1, 0));
let mode = localStorage.getItem(LS.mode) || 'fast';           // 'fast' | 'easy'
let daySetting = localStorage.getItem(LS.day) || 'auto';      // 'auto' | 'wd' | 'hol'
let delayState = { ok: false, reason: 'no-token', per: {} };
// ヒーローのカウントダウン対象（分）。null のとき秒ティッカーは動かない。
let heroDepMin = null;
// カウントダウンの単位ラベルの末尾（'発車' | '到着'）。乗車中プログレスでは
// 次の停車駅への「到着」カウントダウンになる。
let heroCdSuffix = '発車';

// 時刻指定モード: null = 現在時刻。指定時は { dateStr, timeStr, minutes, autoKind, display }。
// 端末には保存しない（リロードで現在時刻モードに戻る）。
let timeSpec = null;

// ---------- 乗車状態（「乗った」ボタン） ----------
// boarded = { routeIdx, dir, kind, dateStr, transfers, fixed: [{svcId, dep}], legIdx }
// fixed は乗車済みレグ（0..legIdx）の列車固定情報。legIdx が今乗っているレグ。
// パターンは押した時点の推奨パターンで固定する。localStorage に保存し、
// 同じ運行日で目的地到着前なら再読み込みでも復元する。
let boarded = null;
try { boarded = JSON.parse(localStorage.getItem(LS.boarded) || 'null'); } catch (e) { boarded = null; }
if (!boarded || typeof boarded !== 'object' || !Array.isArray(boarded.fixed) || !Array.isArray(boarded.transfers)) boarded = null;
function saveBoarded() { if (boarded) localStorage.setItem(LS.boarded, JSON.stringify(boarded)); }
function clearBoarded() { boarded = null; localStorage.removeItem(LS.boarded); }
// 運行日（3時前は前日扱い、serviceNow と同じ）の日付文字列。
function serviceDateStr() {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (now.getHours() < 3) d.setDate(d.getDate() - 1);
  return dateStrOf(d);
}

// ---------- 色設計（表示専用） ----------
// パターン列ごとの固有色（最大3パターン）
const PATTERN_COLORS = ['#ff6a1a', '#ff6a1a', '#ff6a1a'];
// 事業者の公式ラインカラーに近い色（サービスID単位）
const LINE_COLORS = {
  dento: '#2dd4bf',   // 東急田園都市線 ティール系
  chiyoda: '#00c389', // 東京メトロ千代田線 グリーン
  joban: '#4cc38a',   // JR常磐線 エメラルドグリーン
  ginza: '#ff9500', marunouchi: '#e60012', 'marunouchi-honancho': '#e60012',
  hibiya: '#9ca3af', 'tobu-is': '#e60012', tozai: '#009ad6',
  yurakucho: '#c1a470', fukutoshin: '#9c5e31', namboku: '#00ac9b',
  mita: '#00418e', asakusa: '#ec6e65', shinjuku: '#6dbc35',
  'keio-sagami': '#dd0077', 'keio-takao': '#dd0077', 'keio-inokashira': '#00418e',
  'oedo-a': '#b6007a', 'oedo-b': '#b6007a', 'oedo-c': '#b6007a',
  'yamanote-a': '#80c241', 'yamanote-b': '#80c241', keihintohoku: '#00b2e5',
  chuo: '#f15a22', 'sobu-local': '#ffd400', saikyo: '#00ac84', keiyo: '#c9252f',
  yokosuka: '#0078c8', tokaido: '#f68b1e', utsunomiya: '#f68b1e', takasaki: '#ff9e2c',
  toyoko: '#da0442', ikegami: '#f08300', tamagawa: '#009944', setagaya: '#33a02c',
  odakyu: '#2288cc', 'odakyu-enoshima': '#2288cc', 'odakyu-tama': '#2288cc',
  'seibu-ikebukuro': '#ee7a00', 'seibu-shinjuku': '#009ad6', 'tobu-tojo': '#00418e',
  keisei: '#005bac', 'keisei-oshiage': '#005bac', keikyu: '#e60012',
  'keikyu-kurihama': '#e60012', sotetsu: '#00418e', 'sotetsu-izumino': '#00418e'
};
function lineDot(svcId) {
  return '<span class="line-dot" style="--lc:' + (LINE_COLORS[svcId] || '#8fa1b5') + '"></span>';
}

function saveRoutes() {
  localStorage.setItem(LS.routes, JSON.stringify(routes));
  localStorage.setItem(LS.active, String(activeRoute));
}

// ---------- 方向（行き／帰り） ----------
// route.dir: 'iki' = 登録どおり origin→dest（既定）、'kaeri' = origin と dest を入れ替えた向き。
// 方向はルートオブジェクトに持たせて nk_routes に一緒に保存する。
// 既存の保存データには dir が無いので、その場合は 'iki'（登録どおり）として扱う。
function routeDir(route) { return route && route.dir === 'kaeri' ? 'kaeri' : 'iki'; }
function effectiveRoute(route) {
  if (!route || routeDir(route) === 'iki') return route;
  return {
    name: route.name,
    origin: route.dest,
    dest: route.origin,
    patterns: route.patterns.map(trs => trs.slice().reverse())
  };
}
function setDir(d) {
  const r = routes[activeRoute];
  if (!r) return;
  r.dir = d;
  saveRoutes();
  render();
}

// ---------- 時刻ユーティリティ ----------
function fmt(m) {
  if (m == null || !isFinite(m)) return '--:--';
  return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
}
function waitTxt(w) {
  if (w >= 60) return Math.floor(w / 60) + '時間' + (w % 60 ? (w % 60) + '分' : '');
  return w + '分';
}
function serviceNow() {
  const now = new Date();
  let minutes = now.getHours() * 60 + now.getMinutes();
  const date = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (now.getHours() < 3) { minutes += 1440; date.setDate(date.getDate() - 1); }
  const dow = date.getDay();
  return { minutes, autoKind: (dow === 0 || dow === 6) ? 'hol' : 'wd' };
}
// 検索の起点となる時刻。指定モードでは指定日時の分・曜日種別を返す。
// 3時より前の時刻は serviceNow と同じく前日のダイヤ（+1440分）として扱う。
function activeMoment() {
  if (timeSpec) return { minutes: timeSpec.minutes, autoKind: timeSpec.autoKind };
  return serviceNow();
}
function currentKind() { return daySetting === 'auto' ? activeMoment().autoKind : daySetting; }

// serviceNow の秒版。3時前は前日ダイヤ扱いで +86400 秒。
function serviceNowSec() {
  const now = new Date();
  let s = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
  if (now.getHours() < 3) s += 86400;
  return s;
}

function fmtRemainSec(s) {
  if (s < 0) s = 0;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  if (h > 0) return 'あと ' + h + '時間' + m + '分' + ss + '秒';
  return 'あと ' + m + '分' + ss + '秒';
}

// 1秒ごとにヒーローのカウントダウンだけを更新する（全体再描画はしない）。
function tickCount() {
  if (heroDepMin == null || timeSpec) return;
  const numEl = document.querySelector('.cd-num');
  if (!numEl) return;
  const remSec = heroDepMin * 60 - serviceNowSec();
  if (remSec < 0) { render(); return; }
  numEl.textContent = Math.floor(remSec / 60);
  const unitEl = document.querySelector('.cd-unit');
  if (unitEl) unitEl.textContent = '分' + String(remSec % 60).padStart(2, '0') + '秒後 ' + heroCdSuffix;
  const destEl = document.querySelector('.cd-dest');
  if (destEl) destEl.textContent = ' — ' + fmtRemainSec(remSec);
}
function dateStrOf(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function makeSpec(dateStr, timeStr) {
  const dp = dateStr.split('-').map(Number);
  const tp = timeStr.split(':').map(Number);
  if (dp.length !== 3 || tp.length !== 2 || dp.some(isNaN) || tp.some(isNaN)) return null;
  const svc = new Date(dp[0], dp[1] - 1, dp[2]);
  let minutes = tp[0] * 60 + tp[1];
  if (tp[0] < 3) { minutes += 1440; svc.setDate(svc.getDate() - 1); }
  const dow = svc.getDay();
  return { dateStr, timeStr, minutes, autoKind: (dow === 0 || dow === 6) ? 'hol' : 'wd',
           display: new Date(dp[0], dp[1] - 1, dp[2]) };
}
function minTransfer(st) {
  const info = TRANSFER_INFO[st];
  return info ? info.min : DEFAULT_MIN_TRANSFER;
}
function median(arr) {
  const a = [...arr].sort((x, y) => x - y);
  return a.length ? a[Math.floor(a.length / 2)] : 0;
}

// ---------- 経路計算 ----------
function chooseLegCands(a, b, prevSvcId, kind) {
  const cands = [];
  for (const svc of SERVICES) {
    if (!svc.idx.has(a) || !svc.idx.has(b)) continue;
    const ia = svc.idx.get(a), ib = svc.idx.get(b);
    if (ia === ib) continue;
    const dir = ia < ib ? 'E' : 'W';
    const rs = svc.runs[kind][dir].filter(r => r.times.has(ia) && r.times.has(ib));
    if (!rs.length) continue;
    const med = median(rs.map(r => Math.abs(r.times.get(ib) - r.times.get(ia))));
    cands.push({ svc, dir, ia, ib, med });
  }
  cands.sort((x, y) => ((x.svc.id === prevSvcId) - (y.svc.id === prevSvcId)) || (x.med - y.med));
  return cands;
}
function chooseLeg(a, b, prevSvcId, kind) {
  return chooseLegCands(a, b, prevSvcId, kind)[0] || null;
}
function resolveLegs(points, kind) {
  const legs = []; let prev = null;
  for (let i = 0; i < points.length - 1; i++) {
    const cands = chooseLegCands(points[i], points[i + 1], prev, kind);
    if (!cands.length) return null;
    // 主サービス（cands[0]）を leg 本体とし、全候補をフォールバック用に保持する。
    // 主サービスの列車が尽きた時間帯でも、同じ区間を走る別サービス
    // （例: 松戸→取手の各停が終わった後の常磐快速）で接続を続けられるようにするため。
    const leg = cands[0];
    for (const c of cands) c.sorted = svcRunsSorted(c, kind);
    leg.cands = cands;
    legs.push(leg); prev = leg.svc.id;
  }
  return legs;
}
const _sortedCache = new Map();
function svcRunsSorted(leg, kind) {
  const key = leg.svc.id + '|' + kind + '|' + leg.dir + '|' + leg.ia + '|' + leg.ib;
  if (_sortedCache.has(key)) return _sortedCache.get(key);
  const rs = leg.svc.runs[kind][leg.dir]
    .filter(r => r.times.has(leg.ia) && r.times.has(leg.ib))
    .sort((x, y) => x.times.get(leg.ia) - y.times.get(leg.ia));
  _sortedCache.set(key, rs);
  return rs;
}
// firstRun を legs[0] の列車として、points 間の接続を最後までたどる。
// 各レグは主サービスを優先し、接続できる列車がない場合に限り候補サービスを
// 優先順に試す（主サービスで接続できるケースの挙動は従来と同一）。
function simulate(legs, points, kind, firstRun) {
  let cur = firstRun;
  let curCand = legs[0]; // leg0 は行生成と一致する主サービス固定。到着時刻の駅indexは実際に乗った候補のものを使う
  const waits = []; const used = [legs[0].svc.id];
  const hops = [{ st: points[0], dep: firstRun.times.get(legs[0].ia), type: firstRun.type, dest: firstRun.dest }];
  // 表示専用の記録：実際に乗った列車ごとの内訳（乗車駅・発時刻・種別・行き先・降車駅・着時刻）。
  // 計算の判定には使わない。ヒーローのレグ内訳とマトリクスの「下車」表示に使う。
  const legInfo = [{ board: points[0], dep: firstRun.times.get(legs[0].ia), type: firstRun.type, dest: firstRun.dest, svcId: legs[0].svc.id, alight: points[1], arr: null }];
  for (let li = 1; li < legs.length; li++) {
    const leg = legs[li];
    const arr = cur.times.get(curCand.ib);
    if (arr == null) return null;
    legInfo[li - 1].arr = arr;
    const ready = arr + minTransfer(points[li]);
    let nxt = null, nxtCand = null;
    for (const cand of leg.cands) {
      for (const r of cand.sorted) {
        if (r.times.get(cand.ia) >= ready) { nxt = r; nxtCand = cand; break; }
      }
      if (nxt) break;
    }
    if (!nxt) return null;
    waits.push(nxt.times.get(nxtCand.ia) - arr);
    used.push(nxtCand.svc.id);
    hops.push({ st: points[li], dep: nxt.times.get(nxtCand.ia), type: nxt.type, dest: nxt.dest });
    legInfo.push({ board: points[li], dep: nxt.times.get(nxtCand.ia), type: nxt.type, dest: nxt.dest, svcId: nxtCand.svc.id, alight: points[li + 1], arr: null });
    cur = nxt; curCand = nxtCand;
  }
  const arrDest = cur.times.get(curCand.ib);
  if (arrDest == null) return null;
  legInfo[legInfo.length - 1].arr = arrDest;
  return { arr: arrDest, waits, used, hops, legInfo };
}
function patternEase(transfers) {
  if (!transfers.length) return { score: 100, label: '乗り換えなし' };
  let mn = Infinity, pinLabel = '';
  for (const st of transfers) {
    const info = TRANSFER_INFO[st];
    const e = info ? info.ease : EASE_NEUTRAL;
    if (e < mn) mn = e;
  }
  const pin = transfers[transfers.length - 1];
  const pinInfo = TRANSFER_INFO[pin];
  pinLabel = pinInfo ? pinInfo.easeLabel : '構造メモなし';
  return { score: mn - 10 * (transfers.length - 1), label: pinLabel };
}
function patternLabel(transfers) {
  if (!transfers.length) return '直通';
  return transfers.join('・') + ' 経由';
}
function delayOf(svcId) {
  if (!delayState.ok) return { min: 0, suspended: false };
  return delayState.per[svcId] || { min: 0, suspended: false };
}
function applyDelays(res) {
  let add = 0, susp = false;
  for (const svcId of new Set(res.used)) {
    const d = delayOf(svcId);
    add += d.min; susp = susp || d.suspended;
  }
  return { arrAdj: res.arr + add, suspended: susp, delayAdd: add };
}

// ルート全体の計算: 直近の行（最大5）と、パターンごとの最終便
function computeRoute(route, kind, nowMin) {
  const patterns = route.patterns.map(trs => {
    const points = [route.origin, ...trs, route.dest];
    return { transfers: trs, points, legs: resolveLegs(points, kind) };
  });
  // 行候補: 各パターンの第1レグの列車を集める
  const rowMap = new Map();
  for (const p of patterns) {
    if (!p.legs) continue;
    const leg0 = p.legs[0];
    for (const r of leg0.sorted) {
      const dep = r.times.get(leg0.ia);
      if (dep < nowMin) continue;
      const key = leg0.svc.id + '|' + leg0.dir + '|' + dep + '|' + r.type + '|' + r.dest;
      if (!rowMap.has(key)) rowMap.set(key, { run: r, svcId: leg0.svc.id, dir: leg0.dir, dep });
    }
  }
  const candRows = [...rowMap.values()].sort((a, b) => a.dep - b.dep);
  const rows = [];
  for (const row of candRows) {
    const cells = patterns.map(p => {
      if (!p.legs) return null;
      const leg0 = p.legs[0];
      if (leg0.svc.id !== row.svcId || leg0.dir !== row.dir) return null;
      if (row.run.times.get(leg0.ia) !== row.dep) return null;
      const res = simulate(p.legs, p.points, kind, row.run);
      if (!res) return null;
      const adj = applyDelays(res);
      return { res, arrAdj: adj.arrAdj, suspended: adj.suspended, delayAdd: adj.delayAdd,
               pinWait: res.waits.length ? res.waits[res.waits.length - 1] : 0,
               dur: res.arr - row.dep };
    });
    if (cells.some(Boolean)) rows.push({ ...row, cells });
    if (rows.length >= 5) break;
  }
  // パターンごとの最終便（当日ダイヤ全体から）
  const lasts = patterns.map(p => {
    if (!p.legs) return null;
    let last = null;
    for (const r of p.legs[0].sorted) {
      if (simulate(p.legs, p.points, kind, r)) last = r.times.get(p.legs[0].ia);
    }
    return last;
  });
  return { patterns, rows, lasts };
}
function winnerIndex(row, patterns, useDelay) {
  let best = -1, bestKey = null;
  row.cells.forEach((c, i) => {
    if (!c) return;
    const arr = useDelay ? c.arrAdj : c.res.arr;
    const key = [c.suspended && useDelay ? 1 : 0, arr];
    if (bestKey === null || key[0] < bestKey[0] || (key[0] === bestKey[0] && key[1] < bestKey[1])) {
      best = i; bestKey = key;
    }
  });
  return best;
}
function recommendedIndex(row, patterns) {
  if (mode === 'easy') {
    let best = -1, bestScore = -Infinity, bestArr = Infinity;
    row.cells.forEach((c, i) => {
      // 乗り換え待ちが極端に長い接続（本数が極端に少ない直通など）は「楽」とはみなさない
      if (!c || c.pinWait > 60) return;
      const sc = patternEase(patterns[i].transfers).score - (c.suspended ? 1000 : 0);
      if (sc > bestScore || (sc === bestScore && c.arrAdj < bestArr)) {
        best = i; bestScore = sc; bestArr = c.arrAdj;
      }
    });
    if (best >= 0) return best;
    return winnerIndex(row, patterns, true);
  }
  return winnerIndex(row, patterns, true);
}

// ---------- 描画 ----------
const $ = sel => document.querySelector(sel);

function renderRouteBar() {
  const bar = $('#route-bar');
  bar.innerHTML = '';
  routes.forEach((r, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'route-tab' + (i === activeRoute ? ' active' : '');
    const er = effectiveRoute(r);
    b.textContent = (er.origin && er.dest) ? er.origin + ' → ' + er.dest : '未設定のルート';
    b.addEventListener('click', () => { activeRoute = i; saveRoutes(); render(); });
    bar.appendChild(b);
  });
  const s = document.createElement('button');
  s.type = 'button'; s.className = 'route-settings-btn'; s.textContent = '設定';
  s.addEventListener('click', showSettings);
  bar.appendChild(s);
}

function renderHero(route, data, kind, nowMin) {
  const hero = $('#hero');
  const dayLabel = kind === 'wd' ? '平日ダイヤ' : '土休日ダイヤ';
  if (!route) {
    hero.style.removeProperty('--pc');
    hero.innerHTML = '<div class="hero-label"><span>NEXT TRAIN</span></div>' +
      '<div class="hero-empty">ルートが未登録です<div class="sub">「設定」から出発駅・目的地・乗り換えパターンを登録してください。</div></div>';
    return;
  }
  // 乗車中はヒーローを乗車表示に切り替える（現在時刻モードのみ）。
  if (!timeSpec && boarded && boarded.routeIdx === activeRoute && boarded.dir === routeDir(routes[activeRoute])) {
    const j = buildBoardedJourney(route);
    if (j) { renderBoardedHero(hero, route, j, nowMin); return; }
  }
  if (!data) {
    hero.style.removeProperty('--pc');
    hero.innerHTML = '<div class="hero-label"><span>NEXT TRAIN</span></div>' +
      '<div class="hero-empty">駅が未選択です<div class="sub">「設定」から路線を選んで、出発駅・目的地・乗り換え駅を設定してください。</div></div>';
    return;
  }
  if (!data.rows.length) {
    hero.style.removeProperty('--pc');
    let lastTxt = '';
    const lastDeps = data.lasts.filter(x => x != null);
    if (lastDeps.length) lastTxt = '<div class="sub">' + (timeSpec ? '指定日の' : '本日の') + '最終便は ' + fmt(Math.max(...lastDeps)) + ' 発でした。</div>';
    hero.innerHTML = '<div class="hero-label"><span>NEXT TRAIN</span><span class="hero-day">' + dayLabel + '</span></div>' +
      '<div class="hero-empty">' + (timeSpec ? '指定した日時の電車は終了しました' : '本日の電車は終了しました') + lastTxt + '</div>';
    return;
  }
  const row = data.rows[0];
  const ri = recommendedIndex(row, data.patterns);
  hero.style.setProperty('--pc', PATTERN_COLORS[Math.max(ri, 0) % PATTERN_COLORS.length]);
  const cell = row.cells[ri];
  const pat = data.patterns[ri];
  const remain = row.dep - nowMin;
  const remainSec = timeSpec ? 0 : row.dep * 60 - serviceNowSec();
  const remainTxt = fmtRemainSec(remainSec);
  heroDepMin = timeSpec ? null : row.dep;
  heroCdSuffix = '発車';
  const fastest = winnerIndex(row, data.patterns, true);
  const diff = cell && fastest >= 0 && row.cells[fastest] ? cell.arrAdj - row.cells[fastest].arrAdj : 0;
  let html = '<div class="hero-label"><span>NEXT TRAIN — ' + escapeHtml(route.origin) + ' 発</span>' +
    '<span class="hero-day">' + dayLabel + '</span></div>';
  let countHtml;
  if (timeSpec) {
    const wdays = ['日', '月', '火', '水', '木', '金', '土'];
    const dd = timeSpec.display;
    countHtml = '<div class="hero-count"><div class="num spec-num">' + (dd.getMonth() + 1) + '/' + dd.getDate() + '</div>' +
      '<div class="unit">（' + wdays[dd.getDay()] + '）' + escapeHtml(timeSpec.timeStr) + ' 指定</div></div>';
  } else {
    countHtml = '<div class="hero-count"><div class="num cd-num">' + Math.max(Math.floor(remainSec / 60), 0) + '</div><div class="unit cd-unit">分' + String(Math.max(remainSec, 0) % 60).padStart(2, '0') + '秒後 発車</div></div>';
  }
  html += '<div class="hero-main"><div class="hero-time">' + fmt(row.dep) + '</div>' + countHtml + '</div>';
  html += '<div class="hero-train">' + lineDot(row.svcId) + escapeHtml(row.run.type) + ' ' + escapeHtml(row.run.dest) + '行き' +
    (timeSpec ? '' : '<span class="dest cd-dest"> — ' + remainTxt + '</span>') + '</div>';
  if (cell) {
    html += '<div class="hero-result"><span class="pat">' + escapeHtml(patternLabel(pat.transfers)) + '</span>' +
      '<span class="arr"><b>' + fmt(cell.arrAdj) + '</b> ' + escapeHtml(route.dest) + '着' +
      '<span class="sub">' + (diff === 0 ? '最速パターン' : '最速より +' + diff + '分') +
      ' ・ 所要' + cell.dur + '分 ・ 乗換待ち' + cell.pinWait + '分' +
      (cell.delayAdd ? ' ・ 遅延約' + cell.delayAdd + '分を含む概算' : '') + '</span></span></div>';
  }
  if (cell && cell.res.legInfo && cell.res.legInfo.length) {
    html += '<div class="hero-legs">';
    cell.res.legInfo.forEach((lg, i) => {
      if (i > 0) {
        html += '<div class="leg-xfer"><span class="xfer-label">乗り換え</span>' +
          '<span class="xfer-wait">待ち ' + cell.res.waits[i - 1] + '分</span></div>';
      }
      html += '<div class="leg-row">' + lineDot(lg.svcId) + '<div class="leg-body">' +
        '<div class="leg-main"><b>' + escapeHtml(lg.board) + '</b> ' + fmt(lg.dep) + '発' +
        '<span class="leg-arrow">→</span><b>' + escapeHtml(lg.alight) + '</b> ' + fmt(lg.arr) + '着</div>' +
        '<div class="leg-sub">' + escapeHtml(lg.type) + ' ' + escapeHtml(lg.dest) + '行き</div>' +
        '</div></div>';
    });
    html += '</div>';
  }
  if (cell && !timeSpec) {
    html += '<div class="hero-actions"><button type="button" class="btn board-btn" id="board-btn">乗った</button></div>';
  }
  if (nowMin >= 22 * 60 && ri >= 0 && data.lasts[ri] != null) {
    const lastRemain = data.lasts[ri] - nowMin;
    html += '<div class="hero-last"><span>このパターンの最終便 <b>' + fmt(data.lasts[ri]) + ' 発</b></span>' +
      (timeSpec ? '' : '<span>あと <b>' + Math.max(lastRemain, 0) + '分</b></span>') + '</div>';
  }
  hero.innerHTML = html;
  const bb = document.getElementById('board-btn');
  if (bb) bb.addEventListener('click', () => startBoarding(data, ri, kind));
}

// ---------- 乗車状態の計算と描画 ----------
// 「乗った」を押した時点のヒーロー（先頭行×推奨パターン）から乗車を開始する。
function startBoarding(data, ri, kind) {
  const row = data.rows[0];
  const cell = row && row.cells[ri];
  if (!cell || !cell.res || !cell.res.legInfo || !cell.res.legInfo.length) return;
  const li0 = cell.res.legInfo[0];
  boarded = {
    routeIdx: activeRoute,
    dir: routeDir(routes[activeRoute]),
    kind: kind,
    dateStr: serviceDateStr(),
    transfers: data.patterns[ri].transfers.slice(),
    fixed: [{ svcId: li0.svcId, dep: li0.dep }],
    legIdx: 0
  };
  saveBoarded();
  render();
}
// 乗車中プログレス用: そのレグで実際に乗る列車の停車駅リスト
// （乗車駅→降車駅、進行順。通過駅は含まない）。時刻は遅延込み。
function legStops(run, cand, delayMin) {
  const stops = [];
  const step = cand.ia < cand.ib ? 1 : -1;
  for (let ix = cand.ia; ; ix += step) {
    const t = run.times.get(ix);
    if (t != null) stops.push({ name: cand.svc.stations[ix], min: t, adj: t + delayMin });
    if (ix === cand.ib) break;
  }
  return stops;
}
// 乗車中の旅程を組み立てる。乗車済みレグは固定した列車でたどり、
// 未乗車レグは「遅延込み到着＋最低乗換時間」を満たす最初の電車を毎回選び直す
// （遅延が変われば接続も自動で組み直される）。
// 乗車状態を破棄するのは「運行日が変わった」「目的地の到着（遅延込み）を過ぎた」
// 場合だけ。固定した列車がデータ側で見つからない場合は、そのレグを未乗車として
// 再解決（ready 以降の最初の列車）にフォールバックし、状態は消さない。
// 未乗車レグの接続が無い場合は broken で返す。
function buildBoardedJourney(eroute) {
  if (!boarded) return null;
  if (boarded.dateStr !== serviceDateStr()) { clearBoarded(); return null; }
  const points = [eroute.origin, ...boarded.transfers, eroute.dest];
  if (points.some(p => !p)) return null;
  const legs = resolveLegs(points, boarded.kind);
  if (!legs) return null;
  const nowMin = serviceNow().minutes;
  const infos = [];
  let prevArrAdj = null;
  // レグ i の列車を1本選ぶ。乗車済みレグは固定列車を優先し、見つからなければ
  // ready 以降の最初の列車で再解決する。1本も選べなければ null。
  function pickRun(i, leg) {
    if (i <= boarded.legIdx) {
      const fx = boarded.fixed[i];
      if (fx) {
        for (const cand of leg.cands) {
          const found = cand.sorted.find(r => cand.svc.id === fx.svcId && r.times.get(cand.ia) === fx.dep);
          if (found && found.times.get(cand.ib) != null) return { run: found, cand };
        }
      }
      const ready = i === 0
        ? (fx && fx.dep != null ? fx.dep : nowMin)
        : prevArrAdj + minTransfer(points[i]);
      for (const cand of leg.cands) {
        for (const r of cand.sorted) {
          if (r.times.get(cand.ia) >= ready && r.times.get(cand.ib) != null) return { run: r, cand };
        }
      }
      return null;
    }
    let ready = prevArrAdj + minTransfer(points[i]);
    // 表示中の接続だけは「今からでも乗れる電車」に寄せる（押し忘れ対策）。
    if (i === boarded.legIdx + 1) ready = Math.max(ready, nowMin);
    for (const cand of leg.cands) {
      for (const r of cand.sorted) {
        if (r.times.get(cand.ia) >= ready && r.times.get(cand.ib) != null) return { run: r, cand };
      }
    }
    return null;
  }
  for (let i = 0; i < legs.length; i++) {
    const picked = pickRun(i, legs[i]);
    if (!picked) {
      // 1レグ目から組めない場合は状態を残したまま通常表示に落とす。
      if (!infos.length) return null;
      return { broken: true, points, infos, legIdx: Math.min(boarded.legIdx, infos.length - 1), kind: boarded.kind, finalArrAdj: null };
    }
    const run = picked.run, candUsed = picked.cand;
    const dep = run.times.get(candUsed.ia);
    const arr = run.times.get(candUsed.ib);
    const d = delayOf(candUsed.svc.id);
    infos.push({ svcId: candUsed.svc.id, type: run.type, dest: run.dest,
                 board: points[i], dep, alight: points[i + 1], arr,
                 arrAdj: arr + d.min, delayMin: d.min, suspended: d.suspended,
                 stops: legStops(run, candUsed, d.min) });
    prevArrAdj = arr + d.min;
  }
  const finalArrAdj = infos[infos.length - 1].arrAdj;
  // 目的地の到着（遅延込み）を過ぎたら自動解除する。
  if (nowMin >= finalArrAdj) { clearBoarded(); return null; }
  return { broken: false, points, infos, legIdx: boarded.legIdx, kind: boarded.kind, finalArrAdj };
}
function boardedLegsHtml(j) {
  let html = '<div class="hero-legs">';
  j.infos.forEach((lg, i) => {
    if (i > 0) {
      html += '<div class="leg-xfer"><span class="xfer-label">乗り換え</span>' +
        '<span class="xfer-wait">待ち ' + Math.max(j.infos[i].dep - j.infos[i - 1].arrAdj, 0) + '分</span></div>';
    }
    const cls = i < j.legIdx ? ' done' : (i === j.legIdx ? ' riding' : '');
    const tag = i < j.legIdx ? '<span class="leg-tag done-tag">済</span>'
      : (i === j.legIdx ? '<span class="leg-tag">乗車中</span>' : '');
    html += '<div class="leg-row' + cls + '">' + lineDot(lg.svcId) + '<div class="leg-body">' +
      '<div class="leg-main"><b>' + escapeHtml(lg.board) + '</b> ' + fmt(lg.dep) + '発' +
      '<span class="leg-arrow">→</span><b>' + escapeHtml(lg.alight) + '</b> ' + fmt(lg.arrAdj) + '着' + tag + '</div>' +
      '<div class="leg-sub">' + escapeHtml(lg.type) + ' ' + escapeHtml(lg.dest) + '行き' +
      (lg.delayMin ? ' ・ 遅延約' + lg.delayMin + '分（着時刻は遅延込み）' : '') +
      (lg.suspended ? ' ・ 運休・見合わせ情報あり' : '') + '</div>' +
      '</div></div>';
  });
  html += '</div>';
  return html;
}
function boardedActionsHtml(canAdvance) {
  return '<div class="hero-actions">' +
    (canAdvance ? '<button type="button" class="btn board-btn" id="board-next-btn">乗った</button>' : '') +
    '<button type="button" class="btn ghost board-btn" id="alight-btn">降りた</button></div>';
}
function attachBoardedButtons(j) {
  const nb = document.getElementById('board-next-btn');
  if (nb) nb.addEventListener('click', () => {
    const nxt = j.infos[j.legIdx + 1];
    if (!nxt || !boarded) return;
    boarded.fixed[j.legIdx + 1] = { svcId: nxt.svcId, dep: nxt.dep };
    boarded.legIdx++;
    saveBoarded();
    render();
  });
  const ab = document.getElementById('alight-btn');
  if (ab) ab.addEventListener('click', () => { clearBoarded(); render(); });
}
function renderBoardedHero(hero, eroute, j, nowMin) {
  const dayLabel = j.kind === 'wd' ? '平日ダイヤ' : '土休日ダイヤ';
  hero.style.setProperty('--pc', PATTERN_COLORS[0]);
  const cur = j.infos[j.legIdx];
  let html;
  if (j.broken) {
    heroDepMin = null;
    html = '<div class="hero-label"><span>乗車中 — ' + escapeHtml(cur.board) + ' 発</span>' +
      '<span class="hero-day">' + dayLabel + '</span></div>' +
      '<div class="hero-empty">この先の接続が見つかりません<div class="sub">' +
      escapeHtml(cur.alight) + ' ' + fmt(cur.arrAdj) + '着予定です。駅の案内を確認してください。</div></div>' +
      boardedLegsHtml(j) + boardedActionsHtml(false);
    hero.innerHTML = html;
    attachBoardedButtons(j);
    return;
  }
  if (nowMin < cur.arrAdj) {
    // 乗車中プログレス: いま乗っている列車の「次の停車駅」を表示する。
    // 停車駅の時刻を過ぎるたびに再描画で次駅へ進む（秒ティックが境界で render を呼ぶ）。
    const stops = cur.stops && cur.stops.length ? cur.stops : [{ name: cur.alight, adj: cur.arrAdj }];
    const nowSec = serviceNowSec();
    let nIdx = -1;
    for (let k = 1; k < stops.length; k++) {
      if (stops[k].adj * 60 > nowSec) { nIdx = k; break; }
    }
    if (nIdx < 0) nIdx = stops.length - 1;
    const nStop = stops[nIdx];
    // 次の停車駅から降車駅までの停車回数（降車駅を含む）。
    const remainStops = stops.length - nIdx;
    const remainSec = nStop.adj * 60 - nowSec;
    heroDepMin = nStop.adj;
    heroCdSuffix = '到着';
    html = '<div class="hero-label"><span>乗車中 — 次の停車駅</span>' +
      '<span class="hero-day">' + dayLabel + '</span></div>' +
      '<div class="hero-main"><div class="hero-time">' + fmt(nStop.adj) + '</div>' +
      '<div class="hero-count"><div class="num cd-num">' + Math.max(Math.floor(remainSec / 60), 0) + '</div>' +
      '<div class="unit cd-unit">分' + String(Math.max(remainSec, 0) % 60).padStart(2, '0') + '秒後 到着</div></div></div>' +
      '<div class="hero-station">' + escapeHtml(nStop.name) + '</div>' +
      '<div class="hero-train">' + lineDot(cur.svcId) + escapeHtml(cur.type) + ' ' + escapeHtml(cur.dest) + '行き' +
      '<span class="dest cd-dest"> — ' + fmtRemainSec(remainSec) + '</span></div>' +
      '<div class="hero-result"><span class="pat">乗車中</span>' +
      '<span class="arr"><b>' + fmt(j.finalArrAdj) + '</b> ' + escapeHtml(eroute.dest) + '着' +
      '<span class="sub">あと' + remainStops + '駅で' + escapeHtml(cur.alight) + '下車 ・ ' +
      escapeHtml(cur.board) + ' ' + fmt(cur.dep) + '発の電車に乗車中' +
      (cur.delayMin ? ' ・ 遅延約' + cur.delayMin + '分を含む概算' : '') + '</span></span></div>' +
      boardedLegsHtml(j) + boardedActionsHtml(false);
    hero.innerHTML = html;
    attachBoardedButtons(j);
    return;
  }
  // 降車駅への到着時刻を過ぎた: 次のレグの接続表示に切り替える
  // （「乗った」の押し忘れでも、接続側の表示に自然に進む）。
  const nxt = j.infos[j.legIdx + 1];
  const remainSec = nxt.dep * 60 - serviceNowSec();
  heroDepMin = nxt.dep;
  heroCdSuffix = '発車';
  html = '<div class="hero-label"><span>NEXT TRAIN — ' + escapeHtml(nxt.board) + ' 発</span>' +
    '<span class="hero-day">' + dayLabel + '</span></div>' +
    '<div class="hero-main"><div class="hero-time">' + fmt(nxt.dep) + '</div>' +
    '<div class="hero-count"><div class="num cd-num">' + Math.max(Math.floor(remainSec / 60), 0) + '</div>' +
    '<div class="unit cd-unit">分' + String(Math.max(remainSec, 0) % 60).padStart(2, '0') + '秒後 発車</div></div></div>' +
    '<div class="hero-train">' + lineDot(nxt.svcId) + escapeHtml(nxt.type) + ' ' + escapeHtml(nxt.dest) + '行き' +
    '<span class="dest cd-dest"> — ' + fmtRemainSec(remainSec) + '</span></div>' +
    '<div class="hero-result"><span class="pat">乗車中</span>' +
    '<span class="arr"><b>' + fmt(j.finalArrAdj) + '</b> ' + escapeHtml(eroute.dest) + '着' +
    '<span class="sub">' + escapeHtml(cur.board) + ' ' + fmt(cur.dep) + '発の電車に乗車中 ・ ' +
    escapeHtml(cur.alight) + ' ' + fmt(cur.arrAdj) + '着予定' +
    (cur.delayMin ? ' ・ 遅延約' + cur.delayMin + '分を含む概算' : '') + '</span></span></div>' +
    boardedLegsHtml(j) + boardedActionsHtml(true);
  hero.innerHTML = html;
  attachBoardedButtons(j);
}

function renderDelayBar(route, data) {
  const bar = $('#delay-bar');
  if (!delayState.ok) {
    bar.className = 'delay-bar';
    bar.textContent = delayState.reason === 'no-token'
      ? '遅延情報なし（ODPTトークン未設定 — 設定画面で登録できます）'
      : '遅延情報なし（運行情報を取得できませんでした）';
    return;
  }
  const usedSvcs = new Set();
  if (data) for (const p of data.patterns) if (p.legs) for (const l of p.legs) usedSvcs.add(l.svc.id);
  const parts = [];
  let alert = false;
  for (const svc of SERVICES) {
    if (!usedSvcs.has(svc.id)) continue;
    const d = delayOf(svc.id);
    const nm = lineDot(svc.id) + svc.name;
    if (d.suspended) { parts.push(nm + '：<b>運休・見合わせ情報あり</b>'); alert = true; }
    else if (d.min > 0) { parts.push(nm + '：<b>遅延 約' + d.min + '分</b>'); alert = true; }
    else parts.push(nm + '：平常運転');
  }
  // 遅延による順位逆転の検出（先頭行で判定）
  let reversal = '';
  if (data && data.rows.length) {
    const row = data.rows[0];
    const wPlain = winnerIndex(row, data.patterns, false);
    const wDelay = winnerIndex(row, data.patterns, true);
    if (wPlain >= 0 && wDelay >= 0 && wPlain !== wDelay) {
      reversal = ' — <b>遅延のため「' + escapeHtml(patternLabel(data.patterns[wDelay].transfers)) + '」が最速</b>';
      alert = true;
    }
  }
  bar.className = 'delay-bar' + (alert ? ' alert' : '');
  bar.innerHTML = (parts.length ? parts.join(' ／ ') : '遅延情報なし') + reversal;
}

function renderMatrix(route, data, kind) {
  const mx = $('#matrix');
  const empty = $('#matrix-empty');
  mx.innerHTML = '';
  if (!route) { empty.hidden = false; empty.textContent = 'ルートが未登録です。設定から登録してください。'; return; }
  if (!data) { empty.hidden = false; empty.textContent = '駅が未選択です。設定から路線と駅を選んでください。'; return; }
  if (!data.rows.length) { empty.hidden = false; empty.textContent = '表示できる電車がありません。ルート設定と時刻を確認してください。'; return; }
  empty.hidden = true;
  const np = data.patterns.length;
  mx.style.gridTemplateColumns = '92px ' + Array(np).fill('1fr').join(' ');
  // ヘッダ行
  mx.appendChild(cellEl('head dep-head', '<div class="pat-name">' + escapeHtml(route.origin) + ' 発</div><div class="pat-ease">' + (kind === 'wd' ? '平日' : '土休日') + '</div>'));
  data.patterns.forEach((p, i) => {
    const ez = patternEase(p.transfers);
    // ピン表示は「全パターン中で最も出現が少ない＝そのパターンを特徴づける乗り換え駅」。
    // 方向を逆転させても（行き）共通駅ではなく分岐駅が表示される。
    const counts = {};
    for (const q of data.patterns) for (const t of q.transfers) counts[t] = (counts[t] || 0) + 1;
    let pin = p.transfers[p.transfers.length - 1];
    for (const t of p.transfers) if ((counts[t] || 0) <= (counts[pin] || 0)) pin = t;
    const pc = PATTERN_COLORS[i % PATTERN_COLORS.length];
    const dots = p.legs ? '<div class="leg-dots">' + p.legs.map(l => lineDot(l.svc.id)).join('') + '</div>' : '';
    let headHtml;
    if (p.transfers.length === 0) {
      headHtml = '<div class="pat-name"><span class="pat-dot"></span>直通</div><div class="pat-ease">乗り換えなし</div>' + dots;
    } else {
      const easeLine = TRANSFER_INFO[pin] ? '楽さ：' + TRANSFER_INFO[pin].easeLabel : '構造メモなし';
      headHtml = '<div class="pat-name"><span class="pat-dot"></span>' + escapeHtml(pin) + ' 経由</div>' +
        '<div class="pat-ease">' + escapeHtml(easeLine) + '<br>乗換 最低' + minTransfer(pin) + '分</div>' +
        '<div class="pat-chain">' + escapeHtml(p.transfers.join('・')) + '</div>' + dots;
    }
    mx.appendChild(cellEl('head pat', headHtml, pc));
  });
  // データ行
  for (const row of data.rows) {
    const rec = recommendedIndex(row, data.patterns);
    const fastest = winnerIndex(row, data.patterns, true);
    const fastArr = fastest >= 0 && row.cells[fastest] ? row.cells[fastest].arrAdj : null;
    const isLastRow = data.lasts.some((l, i) => l != null && l === row.dep && row.cells[i]);
    let depHtml = '<div class="dep-time">' + fmt(row.dep) + (isLastRow ? '<span class="badge-last">最終</span>' : '') + '</div>' +
      '<div class="dep-train">' + lineDot(row.svcId) + escapeHtml(row.run.type) + '<br>' + escapeHtml(row.run.dest) + '行き</div>';
    mx.appendChild(cellEl('dep', depHtml));
    row.cells.forEach((c, i) => {
      const pc = PATTERN_COLORS[i % PATTERN_COLORS.length];
      if (!c) { mx.appendChild(cellEl('na', '<span class="na-text">接続なし</span>', pc)); return; }
      const diff = fastArr != null ? c.arrAdj - fastArr : 0;
      const lastBadge = data.lasts[i] != null && data.lasts[i] === row.dep ? '<span class="badge-last">最終</span>' : '';
      const suspBadge = c.suspended ? '<span class="badge-susp">運休情報</span>' : '';
      const easyBadge = (mode === 'easy' && i === rec) ? '<span class="badge-easy">楽</span>' : '';
      // 第1レグの降車駅（このパターンで最初に降りる駅と時刻）。直通パターンは目的地そのものなので出さない。
      // 第1レグの列車の行き先は左端の発車列に表示済みのため、セル側は降車駅に絞る。
      const leg1 = (c.res.legInfo && c.res.legInfo.length > 1) ? c.res.legInfo[0] : null;
      const leg1Html = leg1 ? '<div class="cell-sub leg1">' + escapeHtml(leg1.alight) + ' ' + fmt(leg1.arr) + ' 下車</div>' : '';
      const html = '<div class="arr-time">' + fmt(c.arrAdj) + '<span class="arr-label">着</span>' + lastBadge + suspBadge + easyBadge + '</div>' +
        leg1Html +
        '<div class="cell-sub">待ち ' + waitTxt(c.pinWait) + '</div>' +
        '<div class="cell-sub"><span class="diff' + (diff === 0 ? ' zero' : '') + '">' + (diff === 0 ? '最速' : '+' + diff + '分') + '</span></div>';
      mx.appendChild(cellEl(i === rec ? 'win' : '', html, pc));
    });
  }
}
function cellEl(cls, html, pc) {
  const d = document.createElement('div');
  d.className = 'mcell ' + cls;
  if (pc) d.style.setProperty('--pc', pc);
  d.innerHTML = html;
  return d;
}

function renderNotes(route) {
  const wrap = $('#transfer-notes');
  wrap.innerHTML = '';
  if (!route) return;
  const seen = new Set();
  for (const trs of route.patterns) for (const st of trs) {
    if (!st || seen.has(st)) continue; seen.add(st);
    const info = TRANSFER_INFO[st];
    const card = document.createElement('div');
    card.className = 'note-card';
    if (info) {
      card.innerHTML = '<h3>' + escapeHtml(st) + ' の乗り換え<span class="ease">楽さ：' + escapeHtml(info.easeLabel) + '</span></h3>' +
        '<p>' + escapeHtml(info.note) + '</p><p>最低乗り換え時間の目安：<span class="min">' + info.min + '分</span>（これ未満の接続は候補から除外）</p>';
    } else {
      card.innerHTML = '<h3>' + escapeHtml(st) + ' の乗り換え<span class="ease">構造メモなし</span></h3>' +
        '<p>最低乗り換え時間は標準の<span class="min">' + DEFAULT_MIN_TRANSFER + '分</span>で計算しています。</p>';
    }
    wrap.appendChild(card);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function syncTimeSpecUI() {
  $('#ts-now').classList.toggle('active', !timeSpec);
  $('#ts-spec').classList.toggle('active', !!timeSpec);
  $('#ts-panel').hidden = !timeSpec;
  if (!timeSpec) return;
  const today = new Date();
  const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
  $('#ts-today').classList.toggle('active', timeSpec.dateStr === dateStrOf(today));
  $('#ts-tomorrow').classList.toggle('active', timeSpec.dateStr === dateStrOf(tomorrow));
  // 入力中の欄は上書きしない（定期再描画で選択が飛ばないように）
  if (document.activeElement !== $('#ts-date')) $('#ts-date').value = timeSpec.dateStr;
  if (document.activeElement !== $('#ts-time')) $('#ts-time').value = timeSpec.timeStr;
}

function render() {
  const real = serviceNow();
  const start = activeMoment();
  const kind = currentKind();
  $('#clock').textContent = fmt(real.minutes % 1440);
  renderRouteBar();
  $('#mode-fast').classList.toggle('active', mode === 'fast');
  $('#mode-easy').classList.toggle('active', mode === 'easy');
  $('#day-auto').classList.toggle('active', daySetting === 'auto');
  $('#day-wd').classList.toggle('active', daySetting === 'wd');
  $('#day-hol').classList.toggle('active', daySetting === 'hol');
  syncTimeSpecUI();
  const route = routes[activeRoute] || null;
  const eroute = route ? effectiveRoute(route) : null;
  const dir = routeDir(route);
  $('#dir-iki').classList.toggle('active', dir === 'iki');
  $('#dir-kaeri').classList.toggle('active', dir === 'kaeri');
  $('#dir-bar').style.display = route ? '' : 'none';
  const ready = !!eroute && routeReady(eroute);
  const compRoute = ready ? Object.assign({}, eroute, { patterns: eroute.patterns.filter(p => p.every(t => t)) }) : null;
  const data = compRoute ? computeRoute(compRoute, kind, start.minutes) : null;
  renderHero(eroute, data, kind, start.minutes);
  renderDelayBar(eroute, data);
  renderMatrix(eroute, data, kind);
  renderNotes(compRoute || { patterns: [] });
}

// ---------- 設定画面 ----------
// ルートが計算可能か: 出発駅・目的地が選ばれていて、未選択駅を含まないパターンが1つ以上ある
function routeReady(route) {
  if (!route || !route.origin || !route.dest) return false;
  return route.patterns.some(p => p.every(t => t));
}
// 駅の選択は2段階（路線→駅）。路線の選択状態はフィールドごとに保持する。
const lineChoice = {};
function fieldKey(ri, f, pi, si) { return ri + '|' + f + '|' + (pi === undefined ? '' : pi) + '|' + (si === undefined ? '' : si); }
function defaultLineFor(station) {
  if (!station) return '';
  const svc = SERVICES.find(s => s.idx.has(station));
  return svc ? svc.id : '';
}
function stationField(ri, f, value, pi, si) {
  const key = fieldKey(ri, f, pi, si);
  let line = lineChoice[key];
  if (line === undefined) line = defaultLineFor(value);
  const svc = SERVICES.find(s => s.id === line) || null;
  const piAttr = pi === undefined ? '' : ' data-pi="' + pi + '"';
  const siAttr = si === undefined ? '' : ' data-si="' + si + '"';
  let html = '<span class="station-field"><select class="line-sel" data-lf="' + f + '" data-ri="' + ri + '"' + piAttr + siAttr + '>' +
    '<option value="">路線を選ぶ</option>' +
    SERVICES.map(s => '<option value="' + s.id + '"' + (s.id === line ? ' selected' : '') + '>' + escapeHtml(s.name) + '</option>').join('') +
    '</select>';
  html += '<select class="st-sel" data-f="' + f + '" data-ri="' + ri + '"' + piAttr + siAttr + '>' +
    '<option value="">' + (svc ? '駅を選ぶ' : 'まず路線を選んでください') + '</option>';
  if (svc) html += svc.stations.map(n => '<option value="' + escapeHtml(n) + '"' + (n === value ? ' selected' : '') + '>' + escapeHtml(n) + '</option>').join('');
  html += '</select></span>';
  return html;
}
function showSettings() {
  $('#view-main').hidden = true;
  $('#view-settings').hidden = false;
  buildSettings();
  window.scrollTo(0, 0);
}
function hideSettings() {
  $('#view-settings').hidden = true;
  $('#view-main').hidden = false;
  saveRoutes();
  render();
  window.scrollTo(0, 0);
}
function buildSettings() {
  const wrap = $('#route-editors');
  wrap.innerHTML = '';
  routes.forEach((r, ri) => {
    const ed = document.createElement('div');
    ed.className = 'route-editor';
    let html = '<h3>ルート ' + (ri + 1) + '<button type="button" class="icon-btn" data-act="del-route" data-ri="' + ri + '" aria-label="ルートを削除">×</button></h3>';
    html += '<label class="field-label">ルート名</label><input type="text" data-f="name" data-ri="' + ri + '" value="' + escapeHtml(r.name || '') + '" placeholder="例：帰宅">';
    html += '<label class="field-label">出発駅</label>' + stationField(ri, 'origin', r.origin);
    html += '<label class="field-label">目的地</label>' + stationField(ri, 'dest', r.dest);
    r.patterns.forEach((trs, pi) => {
      html += '<div class="pattern-editor"><div class="p-head"><span>パターン ' + (pi + 1) + '（乗り換え駅の並び）</span>' +
        '<button type="button" class="icon-btn" data-act="del-pattern" data-ri="' + ri + '" data-pi="' + pi + '" aria-label="パターンを削除">×</button></div>';
      trs.forEach((st, si) => {
        html += '<div class="transfer-row">' + stationField(ri, 'transfer', st, pi, si) +
          '<button type="button" class="icon-btn" data-act="del-transfer" data-ri="' + ri + '" data-pi="' + pi + '" data-si="' + si + '" aria-label="乗り換え駅を削除">−</button></div>';
      });
      html += '<button type="button" class="btn ghost small" data-act="add-transfer" data-ri="' + ri + '" data-pi="' + pi + '">＋ 乗り換え駅を追加</button></div>';
    });
    if (r.patterns.length < 3) html += '<button type="button" class="btn ghost small" data-act="add-pattern" data-ri="' + ri + '">＋ パターンを追加（最大3）</button>';
    ed.innerHTML = html;
    wrap.appendChild(ed);
  });
  $('#odpt-token').value = localStorage.getItem(LS.token) || '';
}
document.addEventListener('change', e => {
  const t = e.target;
  if (t.id === 'odpt-token') { localStorage.setItem(LS.token, t.value.trim()); delayState = { ok: false, reason: 'no-token', per: {} }; fetchDelays(); return; }
  const ri = parseInt(t.dataset.ri || '-1', 10);
  if (ri < 0 || !routes[ri]) return;
  if (t.classList && t.classList.contains('line-sel')) {
    const f = t.dataset.lf;
    lineChoice[fieldKey(ri, f, t.dataset.pi, t.dataset.si)] = t.value;
    const svc = SERVICES.find(s => s.id === t.value) || null;
    const cur = f === 'origin' ? routes[ri].origin : f === 'dest' ? routes[ri].dest : routes[ri].patterns[+t.dataset.pi][+t.dataset.si];
    if (!svc || !svc.idx.has(cur)) {
      if (f === 'origin') routes[ri].origin = '';
      else if (f === 'dest') routes[ri].dest = '';
      else routes[ri].patterns[+t.dataset.pi][+t.dataset.si] = '';
    }
    saveRoutes(); buildSettings(); return;
  }
  if (t.dataset.f === 'name') routes[ri].name = t.value;
  else if (t.dataset.f === 'origin') routes[ri].origin = t.value;
  else if (t.dataset.f === 'dest') routes[ri].dest = t.value;
  else if (t.dataset.f === 'transfer') routes[ri].patterns[+t.dataset.pi][+t.dataset.si] = t.value;
  saveRoutes();
});
document.addEventListener('click', e => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const ri = +b.dataset.ri, pi = +b.dataset.pi, si = +b.dataset.si;
  const act = b.dataset.act;
  if (act === 'del-route') { routes.splice(ri, 1); if (activeRoute >= routes.length) activeRoute = Math.max(routes.length - 1, 0); }
  else if (act === 'add-pattern') routes[ri].patterns.push(['']);
  else if (act === 'del-pattern') routes[ri].patterns.splice(pi, 1);
  else if (act === 'add-transfer') routes[ri].patterns[pi].push('');
  else if (act === 'del-transfer') routes[ri].patterns[pi].splice(si, 1);
  saveRoutes(); buildSettings();
});
$('#add-route').addEventListener('click', () => {
  routes.push({ name: '', origin: '', dest: '', patterns: [[]] });
  saveRoutes(); buildSettings();
});
$('#settings-close').addEventListener('click', hideSettings);
$('#dir-iki').addEventListener('click', () => setDir('iki'));
$('#dir-kaeri').addEventListener('click', () => setDir('kaeri'));
$('#mode-fast').addEventListener('click', () => { mode = 'fast'; localStorage.setItem(LS.mode, mode); render(); });
$('#mode-easy').addEventListener('click', () => { mode = 'easy'; localStorage.setItem(LS.mode, mode); render(); });
$('#day-auto').addEventListener('click', () => { daySetting = 'auto'; localStorage.setItem(LS.day, daySetting); render(); });
$('#day-wd').addEventListener('click', () => { daySetting = 'wd'; localStorage.setItem(LS.day, daySetting); render(); });
$('#day-hol').addEventListener('click', () => { daySetting = 'hol'; localStorage.setItem(LS.day, daySetting); render(); });
// 時刻指定（保存しない。リロードで解除される）
function enableSpec() {
  const now = new Date();
  const dv = dateStrOf(now);
  const tv = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  $('#ts-date').value = dv;
  $('#ts-time').value = tv;
  timeSpec = makeSpec(dv, tv);
  render();
}
function quickSpecDay(offset) {
  const d = new Date(); d.setDate(d.getDate() + offset);
  const dv = dateStrOf(d);
  let tv = $('#ts-time').value;
  if (!tv) { tv = '08:00'; $('#ts-time').value = tv; }
  $('#ts-date').value = dv;
  timeSpec = makeSpec(dv, tv);
  render();
}
function specFromInputs() {
  const spec = makeSpec($('#ts-date').value || '', $('#ts-time').value || '');
  if (spec) { timeSpec = spec; render(); }
}
// 手動更新：遅延情報を即時再取得し、再計算・再描画する。
$('#refresh-btn').addEventListener('click', async () => {
  const b = $('#refresh-btn');
  if (b.disabled) return;
  b.disabled = true; b.classList.add('updating'); b.textContent = '更新中…';
  try { await fetchDelays(); } catch (e) { /* fetchDelays 内で処理済み */ }
  b.disabled = false; b.classList.remove('updating'); b.textContent = '↻ 更新';
  render();
});
$('#ts-now').addEventListener('click', () => { timeSpec = null; render(); });
$('#ts-spec').addEventListener('click', () => { if (!timeSpec) enableSpec(); });
$('#ts-today').addEventListener('click', () => quickSpecDay(0));
$('#ts-tomorrow').addEventListener('click', () => quickSpecDay(1));
$('#ts-date').addEventListener('change', specFromInputs);
$('#ts-time').addEventListener('change', specFromInputs);

// ---------- 遅延情報（ODPT） ----------
async function fetchDelays() {
  const token = (localStorage.getItem(LS.token) || '').trim();
  if (!token) { delayState = { ok: false, reason: 'no-token', per: {} }; render(); return; }
  const ops = ['odpt:Operator:TokyoMetro', 'odpt:Operator:Toei', 'odpt:Operator:Tokyu', 'odpt:Operator:JR-East',
    'odpt:Operator:Odakyu', 'odpt:Operator:Keio', 'odpt:Operator:Seibu', 'odpt:Operator:Tobu',
    'odpt:Operator:Keisei', 'odpt:Operator:Keikyu', 'odpt:Operator:Sotetsu',
    'odpt:Operator:YokohamaMinatomiraiRailway', 'odpt:Operator:SaitamaRailway', 'odpt:Operator:TokyoWaterfrontAreaRapidTransit'];
  try {
    const settled = await Promise.all(ops.map(op =>
      fetch('https://api.odpt.org/api/v4/odpt:TrainInformation?odpt:operator=' + encodeURIComponent(op) +
            '&acl:consumerKey=' + encodeURIComponent(token))
        .then(r => { if (!r.ok) throw new Error('http ' + r.status); return r.json(); })
        .catch(() => [])));
    const results = settled;
    const per = {};
    for (const items of results) {
      if (!Array.isArray(items)) continue;
      for (const it of items) {
        const rail = it['odpt:railway']; if (!rail) continue;
        for (const svcId of Object.keys(ODPT_RAILWAYS)) {
          if (!ODPT_RAILWAYS[svcId].includes(rail)) continue;
          const st = it['odpt:trainInformationStatus'] || '';
          const tx = it['odpt:trainInformationText'];
          const text = (tx && (tx.ja || tx.en)) || '';
          let mins = 0, susp = false;
          const joined = st + ' ' + text;
          if (/運休|見合わせ/.test(joined)) susp = true;
          else if (/遅延|遅れ/.test(joined)) {
            const m = joined.match(/(\d+)\s*分/g);
            mins = m ? Math.max(...m.map(x => parseInt(x, 10))) : 10;
          }
          const cur = per[svcId] || { min: 0, suspended: false };
          cur.min = Math.max(cur.min, mins); cur.suspended = cur.suspended || susp;
          per[svcId] = cur;
        }
      }
    }
    delayState = { ok: true, per, at: Date.now() };
  } catch (err) {
    delayState = { ok: false, reason: 'fetch-error', per: {} };
  }
  render();
}

// ---------- 起動 ----------
render();
fetchDelays();
setInterval(render, 20000);
setInterval(tickCount, 1000);
setInterval(fetchDelays, 300000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });
