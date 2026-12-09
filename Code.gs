var SPREADSHEET_ID = "14I4Bgj87pJX7hu6PL4M2DhKysAphvf6ArQMp88SDfA4";

// ---------------------------------------------------------------------------
// Setup (once): Project Settings > Script properties > add API_KEY = a long random string.
// The page sends it as ?key=... on reads and as "key" in the POST body.
// If API_KEY is not set, access stays open (so nothing breaks before you set it).
//
// Cache: the full transaction list is kept in CacheService so most opens skip
// reading the sheet. Any write clears it.
//
// Encoding repair: text that was damaged on import (UTF-8 read as Windows-1252,
// e.g. "â–º" instead of "►") is repaired when served. To fix the sheet itself,
// run previewRepair() (changes nothing) and then applyRepair() from the editor.
// ---------------------------------------------------------------------------

var CACHE_KEY = "tx_v4";
var CACHE_TTL = 21600;   // seconds (6 hours, the maximum)
var CACHE_CHUNK = 30000; // characters per cache entry (limit is 100KB each; Thai text is up to 3 bytes/char)
var MAX_BODY = 10000;    // bytes accepted by doPost for a transaction
var MAX_SETTINGS = 300000; // characters accepted for a settings save (budgets, groups, categories, schedules...)
var SET_CHUNK = 2500;      // characters per script property (limit 9KB each; Thai text is up to 3 bytes/char)

// ---- App settings shared by every device (kept in Script Properties as chunks, not in the sheet) ----
function readSettings_(prefix) {
  prefix = prefix || "S2";
  var p = PropertiesService.getScriptProperties().getProperties();
  var n = parseInt(p[prefix + "_n"], 10) || 0, json = "";
  for (var i = 0; i < n; i++) json += p[prefix + "_" + i] || "";
  return { ts: parseInt(p[prefix + "_ts"], 10) || 0, json: json };
}

function writeSettings_(prefix, ts, json) {
  var props = PropertiesService.getScriptProperties();
  var old = parseInt(props.getProperty(prefix + "_n"), 10) || 0;
  var out = {}, n = 0;
  out[prefix + "_ts"] = String(parseInt(ts, 10) || Date.now());
  for (var i = 0; i < json.length; i += SET_CHUNK) { out[prefix + "_" + n] = json.slice(i, i + SET_CHUNK); n++; }
  out[prefix + "_n"] = String(n);
  props.setProperties(out);
  for (var j = n; j < old; j++) props.deleteProperty(prefix + "_" + j);
}

// Saves the new settings and keeps the previous copy as a backup (read it with ?settings=bak).
function saveSettings_(ts, json) {
  var cur = readSettings_("S2");
  if (cur.json) writeSettings_("B2", cur.ts, cur.json);
  writeSettings_("S2", ts, json);
}

// Admin saves merge key by key (the newer copy of each key wins): a device that sends only some keys can never wipe the others.
function mergeAdminSettings_(ts, json) {
  var cur = readSettings_("S2"), have = jparse_(cur.json, {}) || {}, inc = jparse_(json, {}) || {};
  Object.keys(have).forEach(function (k) { if (typeof have[k] === "string") have[k] = { v: have[k], ts: cur.ts || 1 }; });
  Object.keys(inc).forEach(function (k) {
    var x = inc[k]; if (typeof x === "string") x = { v: x, ts: parseInt(ts, 10) || Date.now() };
    if (!x || typeof x.v !== "string") return;
    if (!have[k] || (x.ts || 0) > (have[k].ts || 0)) have[k] = { v: x.v, ts: x.ts || Date.now() };
  });
  saveSettings_(ts, JSON.stringify(have));
}

// ?restore=1 (admin key): copies back from the last backup every key that is now missing or empty in the live settings.
function restoreFromBackup_() {
  var cur = readSettings_("S2"), live = jparse_(cur.json, {}) || {}, bak = readSettings_("B2"), old = jparse_(bak.json, {}) || {}, back = [], now = Date.now();
  var empty = function (v) { return v === undefined || v === null || ["", "{}", "[]", "null"].indexOf(String(v).trim()) >= 0; };
  Object.keys(old).forEach(function (k) {
    var o = old[k]; if (typeof o === "string") o = { v: o, ts: bak.ts || 1 };
    var l = live[k]; if (typeof l === "string") l = { v: l, ts: cur.ts || 1 };
    if (o && !empty(o.v) && (!l || empty(l.v))) { live[k] = { v: o.v, ts: now }; back.push(k); }
  });
  // account groups: if the live map lost groups that the backup still has (e.g. it was replaced by a map with only a few groups), add them back; nothing live is removed
  var lo = live[SUB_KEY_], bo = old[SUB_KEY_];
  if (lo && bo && typeof lo.v === "string" && typeof bo.v === "string" && back.indexOf(SUB_KEY_) < 0) {
    var lm = jparse_(lo.v, {}) || {}, bm = jparse_(bo.v, {}) || {}, added = false;
    Object.keys(bm).forEach(function (m) {
      var key = Object.keys(lm).filter(function (x) { return x.toLowerCase() === m.toLowerCase(); })[0];
      var inAny = function (a) { return Object.keys(lm).some(function (x) { return (lm[x] || []).some(function (y) { return String(y).toLowerCase() === String(a).toLowerCase(); }); }); };
      if (!key) { lm[m] = (bm[m] || []).filter(function (a) { return !inAny(a); }); added = true; return; }   // an account that already sits in some group stays there
      (bm[m] || []).forEach(function (a) { if (!inAny(a)) { lm[key].push(a); added = true; } });
    });
    if (added) { live[SUB_KEY_] = { v: JSON.stringify(lm), ts: now }; back.push(SUB_KEY_ + " (merged)"); }
  }
  if (back.length) saveSettings_(now, JSON.stringify(live));
  return back;
}

// ---- Repair text whose UTF-8 bytes were read as Windows-1252/Latin-1 (e.g. "â–º" for "►", "à¸à¸¥" for Thai) ----
var CP1252_REV_ = {0x20AC:0x80,0x201A:0x82,0x0192:0x83,0x201E:0x84,0x2026:0x85,0x2020:0x86,0x2021:0x87,0x02C6:0x88,0x2030:0x89,0x0160:0x8A,0x2039:0x8B,0x0152:0x8C,0x017D:0x8E,0x2018:0x91,0x2019:0x92,0x201C:0x93,0x201D:0x94,0x2022:0x95,0x2013:0x96,0x2014:0x97,0x02DC:0x98,0x2122:0x99,0x0161:0x9A,0x203A:0x9B,0x0153:0x9C,0x017E:0x9E,0x0178:0x9F};

function strictUtf8_(b) {
  var out = '', i = 0, n = b.length;
  while (i < n) {
    var c = b[i++];
    if (c < 0x80) { out += String.fromCharCode(c); continue; }
    var need, cp;
    if (c >= 0xC2 && c <= 0xDF) { need = 1; cp = c & 0x1F; }
    else if (c >= 0xE0 && c <= 0xEF) { need = 2; cp = c & 0x0F; }
    else if (c >= 0xF0 && c <= 0xF4) { need = 3; cp = c & 0x07; }
    else return null;
    if (i + need > n) return null;
    for (var k = 0; k < need; k++) {
      var x = b[i++];
      if ((x & 0xC0) !== 0x80) return null;
      cp = (cp << 6) | (x & 0x3F);
    }
    if ((need === 2 && cp < 0x800) || (need === 3 && cp < 0x10000) || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return null;
    out += String.fromCodePoint(cp);
  }
  return out;
}

function fixMojibakeOnce_(s) {
  var bytes = [], high = false;
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i), b;
    if (c < 0x80) b = c;
    else if (c <= 0xFF) { b = c; high = true; }
    else if (CP1252_REV_[c] !== undefined) { b = CP1252_REV_[c]; high = true; }
    else return s; // contains real Thai/emoji/etc: not mojibake
    bytes.push(b);
  }
  if (!high) return s;
  var out = strictUtf8_(bytes);
  return out === null ? s : out;
}

function fixMojibake(s) {
  if (typeof s !== 'string' || !s) return s;
  for (var pass = 0; pass < 3; pass++) {
    var t = fixMojibakeOnce_(s);
    if (t === s) break;
    s = t;
  }
  return s;
}

function safeEq_(a, b) {
  a = String(a || ""); b = String(b || "");
  var r = a.length ^ b.length;
  for (var i = 0; i < Math.max(a.length, b.length); i++) r |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return r === 0;
}

function authOk_(key) {
  var expected = PropertiesService.getScriptProperties().getProperty("API_KEY");
  if (!expected) return true;
  return safeEq_(key, expected);
}

// ---------------------------------------------------------------------------
// Two people, one sheet. Script properties: API_KEY (you, sees everything) and PARTNER_KEY (partner).
// With PARTNER_KEY set, API_KEY must be set too. The partner key only ever receives:
//  - rows of accounts tagged as hers (or shared "x:NN"), never yours
//  - your expenses as daily totals per category (no account, shop, memo) so shared budgets can count them
//  - the shared settings (categories, currencies, shared budgets), her own settings, and only her part of the account tree
// and can only write to her own accounts. Without PARTNER_KEY everything behaves as before.
// ---------------------------------------------------------------------------
var SHARED_KEYS_ = ["wallet_categories_map", "wallet_currencies_map", "wallet_default_currency"];
var SCH_KEY_ = "wallet_schedule_data";
var PERSONAL_KEYS_ = ["wallet_acc_flags", "wallet_interest_data", "wallet_forecast"];
var BUD_KEY_ = "wallet_budgets_data", SUB_KEY_ = "wallet_subaccounts_map", OWN_KEY_ = "wallet_owners";

function roleOf_(key) {
  var props = PropertiesService.getScriptProperties();
  var admin = props.getProperty("API_KEY"), partner = props.getProperty("PARTNER_KEY");
  if (!admin) return partner ? null : "me";            // a partner key without an admin key: nobody gets in without it
  if (safeEq_(key, admin)) return "me";
  if (partner && safeEq_(key, partner)) return "p";
  return null;
}

function jparse_(s, dflt) { try { var v = JSON.parse(s); return v === null || v === undefined ? dflt : v; } catch (e) { return dflt; } }

// settings blob = { key: { v: "<string>", ts: number } }
function readBlob_(prefix) {
  var s = readSettings_(prefix), d = jparse_(s.json, {}) || {};
  Object.keys(d).forEach(function (k) { if (typeof d[k] === "string") d[k] = { v: d[k], ts: s.ts || 1 }; });
  return { ts: s.ts, data: d };
}
function writeBlob_(prefix, data) {
  var json = JSON.stringify(data), ts = Date.now();
  if (prefix === "S2") saveSettings_(ts, json); else writeSettings_(prefix, ts, json);
}

function ownerCtx_() {
  var d = readBlob_("S2").data;
  return { owners: jparse_((d[OWN_KEY_] || {}).v, {}) || {}, subs: jparse_((d[SUB_KEY_] || {}).v, {}) || {} };
}
function mainOf_(ctx, acc) {
  var a = String(acc).toLowerCase(), ms = Object.keys(ctx.subs);
  for (var i = 0; i < ms.length; i++) {
    if (ms[i].toLowerCase() === a) return ms[i];
    var l = ctx.subs[ms[i]] || [];
    for (var j = 0; j < l.length; j++) if (String(l[j]).toLowerCase() === a) return ms[i];
  }
  return null;
}
function ownerOfAcc_(ctx, acc) { var m = mainOf_(ctx, acc); return ctx.owners["S:" + acc] || (m && ctx.owners["M:" + m]) || "me"; }
// "g" = yours, lent to her (a card she also uses): she can add to it and sees only the rows she added herself (ids start with PID_).
var PID_ = "pw";
function partnerSees_(ctx, acc) { var o = ownerOfAcc_(ctx, acc); return o === "p" || o === "g" || /^x:/.test(o); }
function isGuest_(ctx, acc) { return ownerOfAcc_(ctx, acc) === "g"; }
function herId_(id) { return String(id || "").indexOf(PID_) === 0; }
function knownAccount_(ctx, acc) { return !!(mainOf_(ctx, acc) || ctx.owners["S:" + acc] || ctx.owners["M:" + acc]); }
function accountInSheet_(name) {
  var sheet = getSheet_(), last = sheet.getLastRow(), n = String(name).toLowerCase();
  if (last < 2) return false;
  var v = sheet.getRange(2, 3, last - 1, 1).getValues();
  for (var i = 0; i < v.length; i++) if (String(v[i][0]).trim().toLowerCase() === n) return true;
  return false;
}

// What the partner receives instead of the full list.
function partnerTransactions_(all) {
  var ctx = ownerCtx_(), vis = {}, out = [], agg = {};
  all.forEach(function (t) {
    var a = t.account; if (!(a in vis)) vis[a] = partnerSees_(ctx, a);
    if (vis[a] && isGuest_(ctx, a) && !herId_(t.id)) {   // your own row on a card she shares: only the masked daily total
      if (t.transfers || !(t.amount < 0) || /^exclude/i.test(t.category || "")) return;
    } else if (vis[a]) {
      if (t.transfers) {   // her side of a transfer to/from you: keep the row, hide the name of your account
        if (!(t.transfers in vis)) vis[t.transfers] = partnerSees_(ctx, t.transfers);
        if (!vis[t.transfers]) { t = JSON.parse(JSON.stringify(t)); t.transfers = "(อีกฝั่ง)"; }
      }
      out.push(t); return;
    }
    if (t.transfers || !(t.amount < 0) || /^exclude/i.test(t.category || "")) return;   // only plain expenses reach the shared budgets
    var k = t.date + "|" + (t.category || "") + "|" + t.currency;
    if (!agg[k]) agg[k] = { date: t.date, time: "12:00 AM", account: "(อีกฝั่ง)", category: t.category || "", description: "", payee: "", transfers: "", amount: 0, currency: t.currency, memo: "", id: "agg|" + k, masked: true };
    agg[k].amount = Math.round((agg[k].amount + t.amount) * 100) / 100;
  });
  Object.keys(agg).forEach(function (k) { out.push(agg[k]); });
  return out;
}

function budgetsFor_(role, S, P, ctx) {
  var sb = jparse_((S[BUD_KEY_] || {}).v, []) || [], pb = jparse_((P[BUD_KEY_] || {}).v, []) || [];
  var items = sb.filter(function (b) { return b && b.scope !== "me"; }).map(function (b) {
    var c = JSON.parse(JSON.stringify(b)); delete c.scope;
    if (c.excludeAccs) c.excludeAccs = c.excludeAccs.filter(function (a) { return partnerSees_(ctx, a); });   // never reveal names of your accounts
    return c;
  }).concat(pb.map(function (b) { b.scope = "p"; return b; }));
  return { v: JSON.stringify(items), ts: Math.max((S[BUD_KEY_] || {}).ts || 0, (P[BUD_KEY_] || {}).ts || 0) };
}
// Schedules: items marked scope "shared" (made by you) are seen and can be paid by both; everything else is personal to its owner.
function schedFor_(S, P, ctx) {
  var sb = jparse_((S[SCH_KEY_] || {}).v, []) || [], pb = jparse_((P[SCH_KEY_] || {}).v, []) || [];
  var items = sb.filter(function (x) { return x && x.scope === "shared"; }).map(function (x) {
    var c = JSON.parse(JSON.stringify(x));   // an account of yours is blanked: she picks which of hers pays
    if (c.account && !partnerSees_(ctx, c.account)) c.account = "";
    if (c.transferTo && !partnerSees_(ctx, c.transferTo)) c.transferTo = "";
    return c;
  }).concat(pb.map(function (x) { if (x && x.scope !== "her") delete x.scope; return x; }));
  return { v: JSON.stringify(items), ts: Math.max((S[SCH_KEY_] || {}).ts || 0, (P[SCH_KEY_] || {}).ts || 0) };
}
function subsFor_(ctx) {
  var out = {};
  Object.keys(ctx.subs).forEach(function (m) {
    var keep = (ctx.subs[m] || []).filter(function (s) { return partnerSees_(ctx, s); });
    var mo = ctx.owners["M:" + m];
    if (keep.length || mo === "p" || /^x:/.test(mo || "")) out[m] = keep;
  });
  return out;
}
function settingsFor_(role) {
  if (role === "me") {
    var base = readSettings_("S2"), PB = readBlob_("P2"), her = (jparse_((PB.data[SCH_KEY_] || {}).v, []) || []).filter(function (x) { return x && x.scope === "her"; });
    if (!her.length) return base;
    var bd = jparse_(base.json, {}) || {}, own = (jparse_((bd[SCH_KEY_] || {}).v, []) || []).filter(function (x) { return x && x.scope !== "her"; });
    bd[SCH_KEY_] = { v: JSON.stringify(own.concat(her)), ts: Math.max((bd[SCH_KEY_] || {}).ts || 0, (PB.data[SCH_KEY_] || {}).ts || 0) };
    return { ts: Math.max(base.ts || 0, PB.ts || 0), json: JSON.stringify(bd) };   // her schedules marked "ของแฟน" are shown to you read-only
  }
  var ctx = ownerCtx_(), S = readBlob_("S2"), P = readBlob_("P2"), data = {};
  SHARED_KEYS_.forEach(function (k) { if (S.data[k]) data[k] = S.data[k]; });
  PERSONAL_KEYS_.forEach(function (k) { if (P.data[k]) data[k] = P.data[k]; });
  data[BUD_KEY_] = budgetsFor_(role, S.data, P.data, ctx);
  data[SCH_KEY_] = schedFor_(S.data, P.data, ctx);
  if (S.data[SUB_KEY_]) data[SUB_KEY_] = { v: JSON.stringify(subsFor_(ctx)), ts: S.data[SUB_KEY_].ts };
  var ow = {};   // her accounts and the shared splits (x:60 = 60% yours, 40% hers); never the tags of your own accounts
  Object.keys(ctx.owners).forEach(function (k) { var v = ctx.owners[k]; if (v === "p" || v === "g" || /^x:/.test(v)) ow[k] = v; });
  if (S.data[OWN_KEY_]) data[OWN_KEY_] = { v: JSON.stringify(ow), ts: S.data[OWN_KEY_].ts };
  return { ts: Math.max(S.ts, P.ts), json: JSON.stringify(data) };
}

// Partner saves settings: each key goes to its own home; nothing of yours can be read or overwritten.
function savePartnerSettings_(jsonStr) {
  var sub = jparse_(jsonStr, {}) || {}, S = readBlob_("S2"), P = readBlob_("P2"), ctx = ownerCtx_(), now = Date.now();
  var newer = function (cur, inc) { return !cur || (inc.ts || 0) > (cur.ts || 0); };
  var ownersChanged = false;
  var norm = function (k) { var x = sub[k]; if (typeof x === "string") x = { v: x, ts: now }; return x && typeof x.v === "string" ? x : null; };
  SHARED_KEYS_.forEach(function (k) { var x = norm(k); if (x && newer(S.data[k], x)) S.data[k] = { v: x.v, ts: x.ts || now }; });
  PERSONAL_KEYS_.forEach(function (k) { var x = norm(k); if (x && newer(P.data[k], x)) P.data[k] = { v: x.v, ts: x.ts || now }; });
  var xb = norm(BUD_KEY_);
  if (xb && newer(budgetsFor_("p", S.data, P.data, ctx), xb)) {
    var items = jparse_(xb.v, []) || [], oldS = jparse_((S.data[BUD_KEY_] || {}).v, []) || [];
    var shared = [], mine = [];
    items.forEach(function (b) {
      if (!b || typeof b !== "object") return;
      if (b.scope === "p") { mine.push(b); return; }
      delete b.scope;
      var orig = oldS.filter(function (o) { return o && o.title === b.title && o.scope !== "me"; })[0];
      if (orig && orig.excludeAccs) {   // put back the exclusions for accounts she cannot see
        var hid = orig.excludeAccs.filter(function (a) { return !partnerSees_(ctx, a); });
        b.excludeAccs = (b.excludeAccs || []).concat(hid);
      }
      shared.push(b);
    });
    var merged = [], used = {};   // keep your budgets where they were, put her edits of shared ones in the same place
    oldS.forEach(function (o) {
      if (!o) return;
      if (o.scope === "me") { merged.push(o); return; }
      for (var i = 0; i < shared.length; i++) if (!used[i] && shared[i].title === o.title) { used[i] = true; merged.push(shared[i]); return; }
    });
    shared.forEach(function (b, i) { if (!used[i]) merged.push(b); });
    S.data[BUD_KEY_] = { v: JSON.stringify(merged), ts: xb.ts || now };
    P.data[BUD_KEY_] = { v: JSON.stringify(mine), ts: xb.ts || now };
  }
  var xc = norm(SCH_KEY_);
  if (xc && newer(schedFor_(S.data, P.data, ctx), xc)) {
    var sitems = jparse_(xc.v, []) || [], oldSch = jparse_((S.data[SCH_KEY_] || {}).v, []) || [];
    var sharedIn = [], personal = [], usedS = {}, mergedS = [];
    sitems.forEach(function (b) { if (!b || typeof b !== "object") return; if (b.scope === "shared") sharedIn.push(b); else { if (b.scope !== "her") delete b.scope; personal.push(b); } });   // "her" = hers, and you see it too
    oldSch.forEach(function (o) {
      if (!o) return;
      if (o.scope !== "shared") { mergedS.push(o); return; }   // yours stay as they are
      var at = -1; for (var i = 0; i < sharedIn.length; i++) if (!usedS[i] && sharedIn[i].title === o.title) { at = i; break; }
      if (at < 0) { if (!o.endDate) mergedS.push(o); return; }   // she cannot remove a shared one, only finish its last payment
      usedS[at] = true;
      var r = JSON.parse(JSON.stringify(o)), nd = String(sharedIn[at].startDate || "").slice(0, 10);
      if (nd && nd > String(o.startDate).slice(0, 10)) r.startDate = nd;   // paying rolls the due date forward: the only change she may make
      mergedS.push(r);
    });
    S.data[SCH_KEY_] = { v: JSON.stringify(mergedS), ts: xc.ts || now };
    P.data[SCH_KEY_] = { v: JSON.stringify(personal), ts: xc.ts || now };
  }
  var xs = norm(SUB_KEY_);
  if (xs && newer({ ts: S.data[SUB_KEY_] ? S.data[SUB_KEY_].ts : 0 }, xs)) {
    var submitted = jparse_(xs.v, {}) || {}, cur = ctx.subs, next = {}, owners = ctx.owners;
    Object.keys(cur).forEach(function (m) {   // everything that is not purely hers stays as it is: yours, and shared accounts she cannot delete
      var hid = (cur[m] || []).filter(function (s) { return ownerOfAcc_(ctx, s) !== "p"; });
      if (hid.length || !(m in subsFor_(ctx))) next[m] = hid;
    });
    Object.keys(submitted).forEach(function (m) {
      var list = Array.isArray(submitted[m]) ? submitted[m] : [];
      var mainExisted = Object.keys(cur).some(function (x) { return x.toLowerCase() === m.toLowerCase(); });
      list.forEach(function (s) {
        s = String(s);
        if (knownAccount_(ctx, s) ? !partnerSees_(ctx, s) : accountInSheet_(s)) return;   // yours: she cannot claim it
        var dup = Object.keys(next).some(function (x) { return next[x].some(function (y) { return String(y).toLowerCase() === s.toLowerCase(); }); });
        if (dup) return;
        if (!knownAccount_(ctx, s)) { owners["S:" + s] = "p"; ownersChanged = true; }
        var key = Object.keys(next).filter(function (x) { return x.toLowerCase() === m.toLowerCase(); })[0] || m;
        next[key] = (next[key] || []).concat([s]);
      });
      if (!mainExisted && !(m in next) ) { next[m] = []; }
      if (!mainExisted && !owners["M:" + m]) { owners["M:" + m] = "p"; ownersChanged = true; }
    });
    S.data[SUB_KEY_] = { v: JSON.stringify(next), ts: xs.ts || now };
  }
  if (ownersChanged) S.data[OWN_KEY_] = { v: JSON.stringify(ctx.owners), ts: now };
  writeBlob_("P2", P.data);
  writeBlob_("S2", S.data);
}

// Admin saves: his settings go to S2 as before; partner-only budget items can never end up there.
function cleanAdminSettings_(jsonStr) {
  var d = jparse_(jsonStr, null); if (!d || typeof d !== "object") return jsonStr;
  var b = d[BUD_KEY_]; if (b && typeof b.v === "string") { var it = jparse_(b.v, null); if (Array.isArray(it)) { b.v = JSON.stringify(it.filter(function (x) { return x && x.scope !== "p"; })); } }
  var sc = d[SCH_KEY_]; if (sc && typeof sc.v === "string") { var si = jparse_(sc.v, null); if (Array.isArray(si)) sc.v = JSON.stringify(si.filter(function (x) { return x && x.scope !== "her"; })); }   // hers live in her own store
  return JSON.stringify(d);
}

function deny_() {
  return json_({ status: "error", message: "unauthorized" });
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function getSheet_() {
  return SpreadsheetApp.openById(SPREADSHEET_ID).getActiveSheet();
}

function cellText_(v, tz, fmt) {
  // a text column that Sheets turned into a real date (e.g. "1/5") comes back as a Date
  if (v instanceof Date) return Utilities.formatDate(v, tz, fmt || "dd/MM/yyyy");
  return v === null || v === undefined ? "" : fixMojibake(String(v));
}

function toAmount_(v) {
  if (typeof v === "number") return isFinite(v) ? v : 0;
  var n = parseFloat(String(v === null || v === undefined ? "" : v).replace(/[,\s\u202f\u00a0]/g, ""));
  return isFinite(n) ? n : 0;
}

// Column K holds a short id per row so the page can edit/delete exactly that row later.
function newId_() { return "w" + Utilities.getUuid().replace(/-/g, "").slice(0, 12); }

function ensureIds_(sheet, lastRow) {
  if (lastRow < 2) return;
  var rng = sheet.getRange(2, 11, lastRow - 1, 1);
  var vals = rng.getValues(), changed = false;
  for (var i = 0; i < vals.length; i++) {
    if (!String(vals[i][0] || "").trim()) { vals[i][0] = newId_(); changed = true; }
  }
  if (!changed) return;
  rng.setNumberFormat("@");
  rng.setValues(vals);
  if (!String(sheet.getRange(1, 11).getValue() || "").trim()) sheet.getRange(1, 11).setValue("ID");
}

// Read the sheet and build the objects the page receives.
function readTransactions_(canWrite) {
  var sheet = getSheet_();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  if (canWrite) ensureIds_(sheet, lastRow);
  var tz = sheet.getParent().getSpreadsheetTimeZone() || Session.getScriptTimeZone();
  var rows = sheet.getRange(2, 1, lastRow - 1, 11).getValues(); // A..K, header skipped
  // Date (A) and Time (B) are read exactly as shown in the sheet. Real Date cells would otherwise be
  // re-formatted here and swap day/month (e.g. shown "12/10/2026" = 12 Oct, but the cell holds 10 Dec),
  // and time-only cells come back as 1899 dates with a timezone offset that shifts the minutes.
  var shown = sheet.getRange(2, 1, lastRow - 1, 2).getDisplayValues();
  var transactions = [];

  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    if (row[0]) {
      transactions.push({
        date: String(shown[i][0]).trim().split('T')[0],
        time: String(shown[i][1]).trim(),
        account: cellText_(row[2], tz, ""),      // C: Account
        category: cellText_(row[3], tz, ""),     // D: Category
        description: cellText_(row[4], tz, ""),  // E: Description
        payee: cellText_(row[5], tz, ""),        // F: Payee
        transfers: cellText_(row[6], tz, ""),    // G: Transfers
        amount: toAmount_(row[7]),               // H: Amount
        currency: cellText_(row[8], tz, "") || "THB", // I: Currency
        memo: cellText_(row[9], tz, ""),         // J: Memo
        id: String(row[10] || "").trim()         // K: Id
      });
    }
  }
  return transactions;
}

function cacheGet_() {
  try {
    var cache = CacheService.getScriptCache();
    var n = parseInt(cache.get(CACHE_KEY + "_n"), 10);
    if (!n) return null;
    var keys = [];
    for (var i = 0; i < n; i++) keys.push(CACHE_KEY + "_" + i);
    var parts = cache.getAll(keys);
    var out = [];
    for (var j = 0; j < n; j++) {
      var p = parts[keys[j]];
      if (p === null || p === undefined) return null; // an entry expired or was evicted
      out.push(p);
    }
    return out.join("");
  } catch (err) {
    return null;
  }
}

function cachePut_(jsonString) {
  try {
    var obj = {};
    var n = 0;
    var start = 0;
    while (start < jsonString.length) {
      var end = Math.min(start + CACHE_CHUNK, jsonString.length);
      // never cut between the two halves of an emoji
      if (end < jsonString.length) {
        var c = jsonString.charCodeAt(end - 1);
        if (c >= 0xD800 && c <= 0xDBFF) end--;
      }
      obj[CACHE_KEY + "_" + n] = jsonString.substring(start, end);
      n++;
      start = end;
    }
    obj[CACHE_KEY + "_n"] = String(n);
    CacheService.getScriptCache().putAll(obj, CACHE_TTL);
  } catch (err) {
    // too big or cache unavailable: just run without cache
  }
}

function cacheClear_() {
  try {
    CacheService.getScriptCache().remove(CACHE_KEY + "_n");
  } catch (err) {}
}

// Run this from the editor (select clearCache, press Run) after editing the sheet by hand,
// so the page picks the change up immediately instead of waiting for the 6 h cache to expire.
function clearCache() {
  cacheClear_();
  Logger.log("Cache cleared");
}

function doGet(e) {
  var role = roleOf_(e && e.parameter ? e.parameter.key : "");
  if (!role) return deny_();
  if (e && e.parameter && e.parameter.nocache === "1") cacheClear_();   // ...&nocache=1 forces a fresh read

  if (e && e.parameter && (e.parameter.settings === "1" || e.parameter.settings === "bak")) return json_({ settings: e.parameter.settings === "bak" ? (role === "me" ? readSettings_("B2") : { ts: 0, json: "" }) : settingsFor_(role), role: role });

  if (e && e.parameter && e.parameter.restore === "1" && role === "me") {
    var rl = LockService.getScriptLock();
    if (!rl.tryLock(20000)) return json_({ status: "error", message: "busy, try again" });
    try { return json_({ status: "success", restored: restoreFromBackup_() }); } finally { rl.releaseLock(); }
  }

  var jsonString = cacheGet_();

  if (jsonString === null) {
    // Cache miss: rebuild under a lock so a write can't slip in between
    // reading the sheet and storing the cache.
    var lock = LockService.getScriptLock();
    var locked = lock.tryLock(20000);
    try {
      jsonString = locked ? cacheGet_() : null;
      if (jsonString === null) {
        jsonString = JSON.stringify({ transactions: readTransactions_(locked) });
        if (locked) cachePut_(jsonString);
      }
    } finally {
      if (locked) lock.releaseLock();
    }
  }

  if (role === "p") jsonString = JSON.stringify({ role: "p", transactions: partnerTransactions_(JSON.parse(jsonString).transactions) });
  else jsonString = jsonString.replace(/^\{/, '{"role":"me",');
  var callback = (e && e.parameter) ? e.parameter.callback : null;
  if (callback && /^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(callback)) {
    return ContentService.createTextOutput(callback + '(' + jsonString + ');')
                         .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(jsonString).setMimeType(ContentService.MimeType.JSON);
}

// Clean text for a cell: repair encoding, cap length. Cells are written as plain text
// (see doPost), so a value like "=IMPORTXML(...)" is stored as text, never run as a formula.
function textField_(v, max) {
  return fixMojibake(String(v === null || v === undefined ? "" : v)).slice(0, max);
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    var raw = e && e.postData ? e.postData.contents : "";
    if (!raw || raw.length > MAX_SETTINGS) return json_({ status: "error", message: "bad request" });
    var data = JSON.parse(raw);
    if (!data || typeof data !== "object") return json_({ status: "error", message: "bad request" });
    var role = roleOf_(data.key);
    if (!role) return deny_();

    if (data.action === "saveSettings") {
      if (typeof data.json !== "string") return json_({ status: "error", message: "bad request" });
      JSON.parse(data.json);   // must be valid JSON
      if (!lock.tryLock(20000)) return json_({ status: "error", message: "busy, try again" });
      locked = true;
      if (role === "p") savePartnerSettings_(data.json); else mergeAdminSettings_(data.ts, cleanAdminSettings_(data.json));
      return json_({ status: "success" });
    }
    if (raw.length > MAX_BODY) return json_({ status: "error", message: "bad request" });

    if (data.action === "deleteTx") {
      var delId = String(data.id || "").trim();
      if (!delId) return json_({ status: "error", message: "bad request" });
      if (!lock.tryLock(20000)) return json_({ status: "error", message: "busy, try again" });
      locked = true;
      var dsheet = getSheet_(), dlast = dsheet.getLastRow();
      if (dlast >= 2) {
        var ids = dsheet.getRange(2, 11, dlast - 1, 1).getValues();
        for (var q = ids.length - 1; q >= 0; q--) {
          if (String(ids[q][0]).trim() === delId) {
            if (role === "p") {
              var dctx = ownerCtx_(), dacc = String(dsheet.getRange(q + 2, 3).getValue()).trim();
              if (!partnerSees_(dctx, dacc) || (isGuest_(dctx, dacc) && !herId_(delId))) return json_({ status: "error", message: "not allowed" });
            }
            dsheet.deleteRow(q + 2); break;
          }
        }
      }
      cacheClear_();
      return json_({ status: "success" });
    }

    var amount = toAmount_(data.amount);
    if (Math.abs(amount) > 1e12) return json_({ status: "error", message: "bad amount" });
    var tz = Session.getScriptTimeZone();
    var dt;
    if (data.datetime) dt = new Date(data.datetime);
    else if (/^\d{4}-\d{2}-\d{2}/.test(String(data.date || ""))) {
      // the page sends the chosen date (yyyy-MM-dd) and time (HH:mm[:ss])
      var tm = String(data.time || "00:00").match(/^(\d{1,2}):(\d{2})/);
      var hh = tm ? ("0" + tm[1]).slice(-2) : "00", mi = tm ? tm[2] : "00";
      try { dt = Utilities.parseDate(String(data.date).slice(0, 10) + " " + hh + ":" + mi, tz, "yyyy-MM-dd HH:mm"); } catch (err) { dt = new Date(NaN); }
    } else dt = new Date(Date.now());
    if (isNaN(dt.getTime())) return json_({ status: "error", message: "bad date" });

    // แยกวันที่กับเวลาจาก datetime
    var datePart = Utilities.formatDate(dt, tz, "dd/MM/yyyy");
    var timePart = Utilities.formatDate(dt, tz, "hh:mm a");

    locked = lock.tryLock(20000);
    if (!locked) return json_({ status: "error", message: "busy, try again" });

    if (role === "p") {   // she can only add to her own accounts (a brand-new account name becomes hers)
      var pctx = ownerCtx_(), pacc = textField_(data.account, 120).trim();
      if (!pacc) return json_({ status: "error", message: "not allowed" });
      if (knownAccount_(pctx, pacc) ? !partnerSees_(pctx, pacc) : accountInSheet_(pacc)) return json_({ status: "error", message: "not allowed" });
      if (isGuest_(pctx, pacc) && !herId_(data.id)) return json_({ status: "error", message: "not allowed" });   // a card of yours she shares: only her own rows
      if (!knownAccount_(pctx, pacc)) {
        var sb = readBlob_("S2"); pctx.owners["S:" + pacc] = "p";
        sb.data[OWN_KEY_] = { v: JSON.stringify(pctx.owners), ts: Date.now() }; writeBlob_("S2", sb.data);
      }
    }
    var sheet = getSheet_();
    var newId = textField_(data.id, 40);
    if (newId) {   // the page may re-send a row it is not sure arrived: never add the same id twice
      var lastR = sheet.getLastRow();
      if (lastR >= 2) {
        var existing = sheet.getRange(2, 11, lastR - 1, 1).getValues();
        for (var z = existing.length - 1; z >= 0; z--) if (String(existing[z][0]).trim() === newId) return json_({ status: "success", duplicate: true });
      }
    }
    var r = sheet.getLastRow() + 1;
    sheet.getRange(r, 1, 1, 7).setNumberFormat("@");   // A-G as plain text
    sheet.getRange(r, 9, 1, 3).setNumberFormat("@");   // I-K as plain text
    sheet.getRange(r, 1, 1, 11).setValues([[
      datePart,                              // A: Date
      timePart,                              // B: Time
      textField_(data.account, 120),         // C: Account
      textField_(data.category, 120),        // D: Category
      textField_(data.description, 300),     // E: Description
      textField_(data.payee, 120),           // F: Payee
      textField_(data.transfers, 120),       // G: Transfers
      amount,                                // H: Amount
      textField_(data.currency || "THB", 8), // I: Currency
      textField_(data.memo, 500),            // J: Memo
      newId || newId_()                      // K: Id
    ]]);

    cacheClear_();
    return json_({ status: "success" });
  } catch (error) {
    cacheClear_();
    return json_({ status: "error", message: "server error" });
  } finally {
    if (locked) lock.releaseLock();
  }
}

// ---------------------------------------------------------------------------
// One-time repair of text that was damaged when the data was imported.
// 1) File > Make a copy of the spreadsheet first.
// 2) Run previewRepair(): it only logs how many cells would change and shows examples.
// 3) Run applyRepair() to write the fixed text back.
// ---------------------------------------------------------------------------
var REPAIR_COLS_ = [3, 4, 5, 6, 7, 10]; // C, D, E, F, G, J (text columns)

function scanRepair_() {
  var sheet = getSheet_();
  var lastRow = sheet.getLastRow();
  var changes = [];
  if (lastRow < 2) return { sheet: sheet, changes: changes };
  var rows = sheet.getRange(2, 1, lastRow - 1, 10).getValues();
  for (var i = 0; i < rows.length; i++) {
    for (var k = 0; k < REPAIR_COLS_.length; k++) {
      var c = REPAIR_COLS_[k];
      var v = rows[i][c - 1];
      if (typeof v === "string" && v) {
        var f = fixMojibake(v);
        if (f !== v) changes.push({ row: i + 2, col: c, from: v, to: f });
      }
    }
  }
  return { sheet: sheet, changes: changes };
}

function previewRepair() {
  var res = scanRepair_();
  Logger.log("Cells that would be repaired: " + res.changes.length);
  for (var i = 0; i < Math.min(res.changes.length, 25); i++) {
    var c = res.changes[i];
    Logger.log("R" + c.row + "C" + c.col + ": " + c.from + "  =>  " + c.to);
  }
}

function applyRepair() {
  var res = scanRepair_();
  if (!res.changes.length) { Logger.log("Nothing to repair."); return; }
  var sheet = res.sheet;
  // write each affected column once, as plain text
  var byCol = {};
  res.changes.forEach(function (c) { (byCol[c.col] = byCol[c.col] || []).push(c); });
  var lastRow = sheet.getLastRow();
  Object.keys(byCol).forEach(function (col) {
    var rng = sheet.getRange(2, Number(col), lastRow - 1, 1);
    var vals = rng.getValues();
    byCol[col].forEach(function (c) { vals[c.row - 2][0] = c.to; });
    rng.setNumberFormat("@");
    rng.setValues(vals);
  });
  cacheClear_();
  Logger.log("Repaired cells: " + res.changes.length);
}
