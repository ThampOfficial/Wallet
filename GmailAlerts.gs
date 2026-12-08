/**
 * Scotia card alerts (forwarded from Hotmail to this Gmail) -> Wallet.
 * A STANDALONE Apps Script project in the Gmail account that receives the alerts (script.google.com > New project).
 *
 * Setup (once):
 *  1. Project Settings > Script properties: WALLET_URL = your Wallet web app URL (ends in /exec),
 *     API_KEY = the same API_KEY as in the Wallet script (leave out if the Wallet script has none).
 *  2. Run testParse() and read the log: it parses a sample text, posts nothing.
 *  3. Run dryRun(): logs what would be added from the last 3 days, posts nothing.
 *  4. Run installTrigger() once (approve the Gmail + external-request permissions): checks mail every 5 minutes.
 */
var CARDS = {            // digits that appear in the email (first 4 or last 4) -> Wallet account name
  '5307': 'Momentum master', '3438': 'Momentum master',
  '4537': 'Momentum Visa',   '1491': 'Momentum Visa',
  '4536': 'Scotia POM',      '8704': 'Scotia POM'
};
var QUERY = 'newer_than:3d (subject:"Authorization on your" OR subject:"Purchase on your" OR "Authorization of")';

function parseAlert_(subject, body) {
  var text = String(subject || '') + '\n' + String(body || '').replace(/\s+/g, ' ');
  var m = text.match(/(Authorization|Purchase|Withdrawal)\s+of\s+(US)?\$\s?([\d,]+\.\d{2})\s+(?:at|on|to)\s+(.+?)\s*(?:;|\.\s|\s+call\s|\s+on\s+(?:\d|card|your|the|account)|\s+(?:card|account|visa|mastercard)\b|\s+if\s|$)/i);
  if (!m) return { error: 'no amount/merchant' };
  var account = null, re = /(?<!\d)(\d{4})(?!\d)/g, d;
  while ((d = re.exec(text)) !== null) if (CARDS[d[1]]) { account = CARDS[d[1]]; break; }
  if (!account) return { error: 'card digits not found' };
  return { amount: -parseFloat(m[3].replace(/,/g, '')), currency: m[2] ? 'USD' : 'CAD', merchant: m[4].trim(), account: account, kind: m[1] };
}

function processAlerts_(dry) {
  var props = PropertiesService.getScriptProperties();
  var url = props.getProperty('WALLET_URL'), key = props.getProperty('API_KEY') || '';
  if (!url && !dry) throw new Error('Set WALLET_URL in Script properties');
  var done = JSON.parse(props.getProperty('DONE') || '[]'), added = 0;
  GmailApp.search(QUERY, 0, 50).forEach(function (th) {
    th.getMessages().forEach(function (msg) {
      var id = 'gm' + msg.getId();
      if (done.indexOf(id) >= 0) return;
      var p = parseAlert_(msg.getSubject(), msg.getPlainBody());
      if (p.error) { Logger.log('skip %s: %s | %s', id, p.error, msg.getSubject()); return; }
      var tx = { key: key, id: id, datetime: msg.getDate().toISOString(), account: p.account, category: '', description: p.merchant, payee: p.merchant,
                 amount: p.amount, currency: p.currency, memo: '📧 auto from Scotia alert (' + p.kind + ' - amount may differ from final)' };
      if (dry) { Logger.log('WOULD ADD %s', JSON.stringify(tx)); return; }
      var res = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', payload: JSON.stringify(tx), muteHttpExceptions: true, followRedirects: true });
      var ok = false; try { ok = JSON.parse(res.getContentText()).status === 'success'; } catch (e) {}
      if (ok) { done.push(id); added++; } else Logger.log('post failed for %s: %s', id, res.getContentText().slice(0, 200));
    });
  });
  if (!dry) props.setProperty('DONE', JSON.stringify(done.slice(-300)));
  Logger.log('added %s', added);
}

function checkAlerts() { processAlerts_(false); }
function dryRun() { processAlerts_(true); }
function testParse() {
  Logger.log(JSON.stringify(parseAlert_('Authorization on your credit account', 'Authorization of $30.27 at FUJIYA JAPANESE FOODS on card 4537; call 1-800-472-6842 if unauthorized')));
}
function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'checkAlerts') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('checkAlerts').timeBased().everyMinutes(5).create();
}
