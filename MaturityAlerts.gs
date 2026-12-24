/**
 * Email 1 month before something on the Wallet "Interest" tab matures (deposit, bond, insurance, lottery bond).
 * Second file in the same Apps Script project as GmailAlerts.gs: it uses the same WALLET_URL and API_KEY
 * script properties and the same permissions. Run matDryRun() (sends nothing), then matInstall() once.
 *
 * No names, dates or addresses in this file (the repo is public). The list and the address to mail are read from
 * Wallet's own settings ('wallet_private' + your edits in the app) on every run. Script property MATURITY_EMAIL, if set, wins.
 */
var MAT_KIND = { dep: 'เงินฝาก', bond: 'หุ้นกู้', govt: 'พันธบัตร', ins: 'ประกัน', lot: 'สลาก', fund: 'กองทุน / หุ้น', gold: 'ทอง' };

function matSetting_(all, k) { var x = all[k]; x = x && x.v !== undefined ? x.v : x; return x ? JSON.parse(x) || {} : {}; }

// base = the starting list, d = Wallet's saved edits (ov = changed, add = new, del = removed) -> [{kind, name, date}]
function matList_(base, d) {
  d = d || {}; var ov = d.ov || {}, add = d.add || [], del = d.del || [], out = [], own = {}, seen = {};
  add.forEach(function (x) { if (x) own[x.a] = x; });
  var push = function (it) {
    if (!it || seen[it.a] || del.indexOf(it.a) >= 0) return;
    seen[it.a] = true; var dates = {};
    [it.e].concat((it.pay || []).filter(function (p) { return p[2] === 'p'; }).map(function (p) { return p[0]; })).forEach(function (x) {   // maturity, and other days when principal is paid
      x = String(x || '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(x) && !dates[x]) { dates[x] = true; out.push({ kind: it.k, name: it.a, date: x }); }
    });
  };
  (base || []).forEach(function (s) {
    var o = Object.assign({}, ov[s.a], own[s.a]), it = Object.assign({}, s, o);
    if ('e' in o && o.e !== s.e) it.pay = [];   // date changed in the app: only the new date counts
    push(it);
  });
  add.forEach(push);
  return out;
}

function matMonthBefore_(iso) {   // 2027-03-31 -> 2027-02-28
  var p = iso.split('-').map(Number), last = new Date(Date.UTC(p[0], p[1] - 1, 0)).getUTCDate();
  return new Date(Date.UTC(p[0], p[1] - 2, Math.min(p[2], last))).toISOString().slice(0, 10);
}

// Due = less than a month left, not past, not mailed yet. An item added late is still mailed.
function matDue_(list, today, sent) {
  return list.filter(function (x) { return matMonthBefore_(x.date) <= today && x.date >= today && sent.indexOf(x.name + '|' + x.date) < 0; })
             .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
}

function matRead_() {
  var props = PropertiesService.getScriptProperties(), url = (props.getProperty('WALLET_URL') || '').trim(), key = (props.getProperty('API_KEY') || '').trim();
  if (!url) throw new Error('Set WALLET_URL in Project Settings > Script properties');
  var res = UrlFetchApp.fetch(url + (url.indexOf('?') < 0 ? '?' : '&') + 'settings=1&key=' + encodeURIComponent(key), { muteHttpExceptions: true });
  var r = null; try { r = JSON.parse(res.getContentText()); } catch (e) {}
  if (!r || r.role !== 'me' || !r.settings) throw new Error('Could not read Wallet settings: HTTP ' + res.getResponseCode() + (r && r.message ? ', ' + r.message : ''));
  var all = JSON.parse(r.settings.json || '{}'), priv = matSetting_(all, 'wallet_private');
  if (!priv.interest) throw new Error('wallet_private is missing from the Wallet settings');   // a failed run is mailed to you by Google; silence would hide it
  var to = (props.getProperty('MATURITY_EMAIL') || priv.mail || '').trim();
  if (!to) throw new Error('No address: set MATURITY_EMAIL in Project Settings > Script properties');
  return { to: to, list: matList_(priv.interest, matSetting_(all, 'wallet_interest_data')) };
}

function matRun_(dry) {
  var props = PropertiesService.getScriptProperties(), m = matRead_(), list = m.list, today = Utilities.formatDate(new Date(), 'America/Vancouver', 'yyyy-MM-dd');
  var sent = JSON.parse(props.getProperty('MAT_SENT') || '[]'), due = matDue_(list, today, sent);
  if (dry) {
    Logger.log('To: %s | %s dates read | due now: %s', m.to, list.length, due.length);
    list.sort(function (a, b) { return a.date < b.date ? -1 : 1; }).forEach(function (x) { Logger.log('%s  mail on %s  %s', x.date, matMonthBefore_(x.date), x.name); });
    return;
  }
  if (!due.length) { Logger.log('nothing due'); return; }
  var lines = due.map(function (x) {
    var days = Math.round((Date.parse(x.date) - Date.parse(today)) / 864e5);
    return '- ' + x.name + ' (' + (MAT_KIND[x.kind] || x.kind || '') + ') ครบกำหนด ' + x.date.split('-').reverse().join('/') + ' (อีก ' + days + ' วัน)';
  });
  GmailApp.sendEmail(m.to, 'Wallet: ใกล้ครบกำหนด ' + (due.length === 1 ? due[0].name : due.length + ' รายการ'),
    'รายการใน Wallet ที่จะครบกำหนดภายใน 1 เดือน\n\n' + lines.join('\n') + '\n\nดูรายละเอียดในแท็บ Interest: https://thampofficial.github.io/Wallet/');
  props.setProperty('MAT_SENT', JSON.stringify(sent.concat(due.map(function (x) { return x.name + '|' + x.date; })).slice(-100)));
  Logger.log('mailed %s item(s)', due.length);
}

function checkMaturity() { matRun_(false); }
function matDryRun() { matRun_(true); }
function matInstall() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'checkMaturity') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('checkMaturity').timeBased().everyDays(1).atHour(8).inTimezone('America/Vancouver').create();
  matRun_(false);
}

// Sends one sample mail to the real address, to check that it arrives. Does not mark anything as mailed.
function matTestMail() {
  var to = matRead_().to;
  GmailApp.sendEmail(to, 'Wallet: ทดสอบเมลเตือนครบกำหนด',
    'นี่คือเมลทดสอบ ยังไม่มีรายการไหนใกล้ครบกำหนด\n\nเมลจริงจะหน้าตาแบบนี้:\n- ชื่อรายการ (พันธบัตร) ครบกำหนด 01/10/2028 (อีก 30 วัน)\n\nดูรายละเอียดในแท็บ Interest: https://thampofficial.github.io/Wallet/');
  Logger.log('test mail sent to %s', to);
}
