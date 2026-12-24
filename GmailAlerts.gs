/**
 * Scotia card alerts in this Gmail -> Wallet, as rows waiting for review ("รอตรวจ" card on the Accounts tab).
 * A STANDALONE Apps Script project in the Gmail account that receives the alerts (script.google.com > New project).
 *
 * Setup (once):
 *  1. Project Settings > Script properties: WALLET_URL = your Wallet web app URL (ends in /exec),
 *     API_KEY = your own Wallet access key (never write either of them in this file: the repo is public).
 *  2. Run dryRun(): logs what would happen, writes nothing. (Approve the Gmail + external-request permissions.)
 *  3. Run installTrigger() once: checks mail every 10 minutes.
 *
 * An alert is NOT added when Wallet already has the same amount within 3 days (typed by hand, on any card, also when split
 * over several categories), or when it belongs to a schedule (HANDLED_BY_SCHEDULE).
 */
var START = new Date('2026-12-21T00:00:00-07:00');   // older alerts were checked by hand
var WAIT_MIN = 30;       // give you time to type it yourself first
var DAYS = 3;
var REVIEW = '[REVIEW] ';   // index.html looks for this at the start of the memo
var FROM_ALERT = /Scotia alert/i;   // stays in the memo after you accept the row
var CARDS = {            // digits that appear in the email (first 4 or last 4) -> Wallet account name
  '5307': 'Momentum master', '3438': 'Momentum master',
  '4537': 'Momentum Visa',   '1491': 'Momentum Visa',
  '4536': 'Scotia POM',      '8704': 'Scotia POM'
};
var DEBIT_ACCOUNT = 'Scotia POM';   // ScotiaCard (debit) purchases come out of this account
var HANDLED_BY_SCHEDULE = [   // exact amounts only: a price change shows up for review
  { re: /^PHONEBOX/i, amount: 39.20 },
  { re: /^APPLE\.COM/i, amount: 33.59 }
];
var CATEGORY = [
  [/ANTHROPIC|CLAUDE/i, 'Exclude ► Other'],
  [/COSTCO|T&T|SAFEWAY|NESTERS|SUPERMARKET|SAVE.?ON|WALMART|NO FRILLS/i, 'Food & Dining ► Groceries'],
  [/IMPARK|PARKING|PAYBYPHONE|EASYPARK/i, 'Transportation ► Parking'],
  [/SUSHI|RESTAURANT|CUISINE|JOLLIBEE|FOOD COURT|KATSU|CAFE|COFFEE/i, 'Food & Dining ► Restaurants']
];
var QUERY = 'from:infoalerts@scotiabank.com (subject:Authorization OR subject:"Interac Debit") newer_than:4d';

function parseAlert_(subject, body) {
  var text = String(body || '').replace(/\s+/g, ' ');
  var d = text.match(/Interac\W{0,6}\s*Debit\W{0,3}\s*transaction\s+of\s+(?:CAD\s*)?\$\s?([\d,]+\.\d{2})/i);   // debit alerts name no shop and no card digits
  if (d) return { amount: parseFloat(d[1].replace(/,/g, '')), currency: 'CAD', merchant: 'Interac Debit', account: DEBIT_ACCOUNT };
  var m = text.match(/(?:authorization|purchase)\b[^$.]{0,60}?\s(?:for|of)\s+(US)?\s?\$\s?([\d,]+\.\d{2})(?:\s?(USD|CAD))?\s+at\s+(.+?)\s+on\s+(?:account|card)\s+(\d{4})(?!\d)/i);
  if (!m) return { error: 'wording not recognised: ' + text.replace(/^.*?(Hi |Your )/i, '$1').slice(0, 160) };
  if (!CARDS[m[5]]) return { error: 'unknown card ' + m[5] };
  return { amount: parseFloat(m[2].replace(/,/g, '')), currency: m[1] || /usd/i.test(m[3] || '') ? 'USD' : 'CAD', merchant: m[4].trim(), account: CARDS[m[5]] };
}

function guessCategory_(merchant, txs) {
  if (merchant === 'Interac Debit') return '';   // no shop name in these alerts: nothing to guess from
  var past = txs.filter(function (t) { return t.category && String(t.payee || t.description || '').toLowerCase() === merchant.toLowerCase() && String(t.memo).indexOf(REVIEW.trim()) !== 0; });   // same shop as last time (its name is in the payee or the description)
  var mine = past.filter(function (t) { return !/^exclude/i.test(t.category); });   // a purchase shared with Exclude: suggest your half's category
  if (past.length) return (mine.length ? mine : past).pop().category;
  for (var j = 0; j < CATEGORY.length; j++) if (CATEGORY[j][0].test(merchant)) return CATEGORY[j][1];
  return '';
}

function dayNo_(s) {   // "dd/MM/yyyy" or "yyyy-MM-dd" -> day number
  var m = String(s).match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); if (m) return Date.UTC(+m[3], m[2] - 1, +m[1]) / 864e5;
  m = String(s).match(/^(\d{4})-(\d{1,2})-(\d{1,2})/); return m ? Date.UTC(+m[1], m[2] - 1, +m[3]) / 864e5 : NaN;
}

// Expenses already in Wallet: every row, and every split purchase (same date, time and account) as one total.
function expenseGroups_(txs) {
  var g = {}, out = [];
  txs.forEach(function (t) {
    if (!(t.amount < 0) || t.transfers || /^gm/.test(t.id || '') || FROM_ALERT.test(t.memo || '') || /^Adjustment/i.test(t.category || '')) return;   // a row that came from an alert (waiting or accepted) explains only that alert
    var o = { ids: [t.id], cents: Math.round(-t.amount * 100), day: dayNo_(t.date), currency: t.currency };
    out.push(o);
    var k = [t.date, t.time, t.account, t.currency].join('|'); (g[k] = g[k] || []).push(o);
  });
  Object.keys(g).forEach(function (k) {
    if (g[k].length < 2) return;
    out.push({ ids: [].concat.apply([], g[k].map(function (o) { return o.ids; })), cents: g[k].reduce(function (a, o) { return a + o.cents; }, 0), day: g[k][0].day, currency: g[k][0].currency });
  });
  return out;
}

// One Wallet entry can explain only one alert, so two equal purchases are not mistaken for one.
function findExisting_(p, day, groups, used) {
  var hit = groups.filter(function (o) {
    return o.cents === Math.round(p.amount * 100) && o.currency === p.currency && Math.abs(o.day - day) <= DAYS && !o.ids.some(function (id) { return used.indexOf(id) >= 0; });
  }).sort(function (a, b) { return Math.abs(a.day - day) - Math.abs(b.day - day); })[0];
  return hit ? hit.ids : null;
}

function processAlerts_(dry) {
  var lock = LockService.getScriptLock(); if (!lock.tryLock(1000)) return;
  try {
    var props = PropertiesService.getScriptProperties(), url = (props.getProperty('WALLET_URL') || '').trim(), key = (props.getProperty('API_KEY') || '').trim();
    if (!url) throw new Error('Set WALLET_URL (and API_KEY) in Project Settings > Script properties');
    var done = JSON.parse(props.getProperty('DONE') || '[]'), used = JSON.parse(props.getProperty('USED') || '[]'), todo = [], now = Date.now();
    GmailApp.search(QUERY, 0, 50).forEach(function (th) {
      th.getMessages().forEach(function (msg) {
        var id = 'gm' + msg.getId(), at = msg.getDate();
        if (at < START || now - at > 4 * 864e5 || now - at < WAIT_MIN * 6e4 || done.indexOf(id) >= 0) return;
        if (!/infoalerts@scotiabank\.com>?\s*$/i.test(msg.getFrom()) || !/authorization|interac debit/i.test(msg.getSubject())) return;
        todo.push({ id: id, at: at, msg: msg });
      });
    });
    if (!todo.length) { Logger.log('nothing new'); return; }
    todo.sort(function (a, b) { return a.at - b.at; });

    var res = UrlFetchApp.fetch(url + (url.indexOf('?') < 0 ? '?' : '&') + 'nocache=1&key=' + encodeURIComponent(key), { muteHttpExceptions: true });
    var data = null; try { data = JSON.parse(res.getContentText()); } catch (e) {}
    if (!data || data.role === 'p' || !data.transactions) throw new Error('Could not read Wallet: ' + (!key ? 'API_KEY is empty' : data && data.message === 'unauthorized' ? 'API_KEY is not the Wallet access key (' + key.length + ' characters saved)' : data && data.role === 'p' ? 'API_KEY is the partner key, use your own' : 'HTTP ' + res.getResponseCode() + ', ' + (data ? 'reply has: ' + Object.keys(data).join(', ') : 'not a Wallet reply: ' + res.getContentText().replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').slice(0, 150))));   // never add without the duplicate check
    var groups = expenseGroups_(data.transactions), tz = Session.getScriptTimeZone();

    todo.forEach(function (x) {
      var p = parseAlert_(x.msg.getSubject(), x.msg.getPlainBody()), finish = function () { if (dry) return; done.push(x.id); props.setProperties({ DONE: JSON.stringify(done.slice(-300)), USED: JSON.stringify(used.slice(-300)) }); };
      if (p.error) { Logger.log('SKIP %s | %s', p.error, x.msg.getSubject()); return; }
      var label = p.merchant + ' ' + p.amount.toFixed(2) + ' ' + p.account;
      if (HANDLED_BY_SCHEDULE.some(function (h) { return h.re.test(p.merchant) && h.amount === p.amount; })) { Logger.log('SCHEDULE %s', label); finish(); return; }
      var ids = findExisting_(p, dayNo_(Utilities.formatDate(x.at, tz, 'yyyy-MM-dd')), groups, used);
      if (ids) { Logger.log('ALREADY THERE %s', label); used = used.concat(ids); finish(); return; }
      if (dry) { Logger.log('WOULD ADD %s [%s]', label, guessCategory_(p.merchant, data.transactions)); return; }
      var tx = { key: key, id: x.id, datetime: x.at.toISOString(), account: p.account, category: guessCategory_(p.merchant, data.transactions), description: p.merchant, payee: p.merchant,
                 amount: -p.amount, currency: p.currency, memo: REVIEW + 'Scotia alert' };
      var r = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', payload: JSON.stringify(tx), muteHttpExceptions: true });
      var ok = false; try { ok = JSON.parse(r.getContentText()).status === 'success'; } catch (e) {}
      if (ok) { Logger.log('ADDED %s', label); finish(); } else Logger.log('post failed, will retry: %s', label);
    });
  } finally { lock.releaseLock(); }
}

function checkAlerts() { processAlerts_(false); }
function dryRun() { processAlerts_(true); }
function testRecent() { START = new Date(0); processAlerts_(true); }   // reads the last 4 days of real alerts and the Wallet key; writes nothing
function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'checkAlerts') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('checkAlerts').timeBased().everyMinutes(10).create();
  processAlerts_(false);
}
