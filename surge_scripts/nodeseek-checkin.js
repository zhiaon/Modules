/* NodeSeek 鸡腿签到 v2.0.5 — Surge JavaScriptCore.
 * Local multi-account cron + getInfo response capture. No interactive sign-in entry.
 * No redirects, raw response logging or remote notification retries.
 * HTTP 5xx 只做有限重试，且先复查今日记录确认未签到后才重发签到请求。
 */
(function () {
  'use strict';
  var ORIGIN = 'https://www.nodeseek.com';
  var PAGE = ORIGIN + '/board';
  var SETTING = ORIGIN + '/setting';
  var BOARD = ORIGIN + '/api/attendance/board?page=1';
  var MAX_ATTEMPTS = 2;
  // 签到 POST 失败（5xx/超时）后的重试等待：2s、15s、45s，累计约 1 分钟，用于跨过整点高峰或短时风控。
  var POST_RETRY_DELAYS = [2000, 15000, 45000];
  var TASK_BUDGET = 112000;
  var ACCOUNT_DELAY = 3000;
  var KEY = {
    accounts: 'minis_nodeseek_v2_accounts',
    states: 'minis_nodeseek_v2_states',
    daily: 'minis_nodeseek_v2_daily',
    expiryWarn: 'minis_nodeseek_v2_expiry_warn',
    lock: 'minis_nodeseek_v2_lock',
    legacyAuth: 'minis_nodeseek_v1_auth'
  };
  var completed = false;
  var cfg = null;
  var inRequest = typeof $request !== 'undefined';
  var START = Date.now();
  var DEFAULT_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';

  function end(result) {
    if (completed) return;
    completed = true;
    $done(inRequest ? {} : (result || {}));
  }
  function remaining() { return TASK_BUDGET - (Date.now() - START); }
  function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }
  function read(key) {
    try { var s = $persistentStore.read(key); return s ? JSON.parse(s) : null; }
    catch (_) { return null; }
  }
  function write(key, value) {
    try { return $persistentStore.write(JSON.stringify(value), key) === true; }
    catch (_) { return false; }
  }
  function failure(code, text) {
    var e = new Error(text); e.nsCode = code; return e;
  }
  // 模块参数默认值是「填写…」占位文案；用户没有真正填写时视同留空。
  function real(value) {
    var v = String(typeof value === 'string' ? value : '').trim();
    if (v === '-' || v === '""') return '';
    if (/^填写/.test(v)) return '';
    return v;
  }
  function bool(value, name, fallback) {
    if (value === 'true') return true;
    if (value === 'false') return false;
    if (value === '' && typeof fallback === 'boolean') return fallback;
    throw failure('bad_config', name + '仅支持 true 或 false');
  }
  function parseCron(raw) {
    var t = String(raw || '').trim().replace(/\s+/g, ' ');
    if (!t) t = '0 8 * * *';
    var f = t.split(' ');
    if (f.length !== 5 || f[2] !== '*' || f[3] !== '*' || f[4] !== '*') {
      throw failure('bad_config', '签到执行时间须为每日一次或两次，例如 0 8 * * * 或 0 8,20 * * *');
    }
    function field(value, max, name) {
      if (!/^\d{1,2}(?:,\d{1,2})?$/.test(value)) throw failure('bad_config', '签到执行时间' + name + '格式无效');
      var arr = value.split(',').map(Number);
      arr.forEach(function (n, i) {
        if (!Number.isInteger(n) || n < 0 || n > max) throw failure('bad_config', '签到执行时间' + name + '超出范围');
        if (arr.indexOf(n) !== i) throw failure('bad_config', '签到执行时间' + name + '存在重复值');
      });
      return arr;
    }
    var mins = field(f[0], 59, '分钟');
    var hours = field(f[1], 23, '小时');
    var count = mins.length * hours.length;
    if (count < 1 || count > 2) throw failure('bad_config', '签到执行时间每天只支持一个或两个时刻，例如 0 8 * * * 或 0 8,20 * * *');
    return t;
  }
  function parseArgs() {
    var p = String(typeof $argument === 'string' ? $argument : '').split('|');
    if (p.length < 6) throw failure('bad_config', '模块参数不完整，请检查模块编辑页');
    var random = true, tgToken = '', tgChat = '', manualParts;
    if (p.length >= 9) {
      random = bool(p[5].trim(), '随机签到', true);
      manualParts = p.slice(6, p.length - 2);
      tgToken = String(p[p.length - 2] || '').trim();
      tgChat = String(p[p.length - 1] || '').trim();
    } else if (p.length >= 8) {
      manualParts = p.slice(5, p.length - 2);
      tgToken = String(p[p.length - 2] || '').trim();
      tgChat = String(p[p.length - 1] || '').trim();
    } else {
      manualParts = p.slice(5);
    }
    var c = {
      mode: real(p[0]), auto: bool(real(p[1]) || 'true', '开启自动签到', true),
      capture: bool(real(p[2]) || 'true', '开启Cookie抓取', true), time: parseCron(real(p[3])),
      notifyFail: bool(p[4].trim(), '开启失败通知', true), random: random,
      manual: real(manualParts.join('|')), tgToken: real(tgToken), tgChat: real(tgChat)
    };
    if (c.mode !== 'auto' && c.mode !== 'capture') {
      throw failure('bad_config', '脚本入口无效，请重新安装本模块');
    }
    // Scripting 小组件「抓 CK 开关」运行时覆盖：on/off，未设置时跟随模块参数。
    var rtCapture = runtimeCapture();
    if (rtCapture !== null) c.capture = rtCapture;
    return c;
  }
  function runtimeCapture() {
    try {
      var v = String($persistentStore.read('ns_capture_switch') || '').trim().toLowerCase();
      if (v === 'on' || v === 'true' || v === '1') return true;
      if (v === 'off' || v === 'false' || v === '0') return false;
    } catch (_) {}
    return null;
  }
  function notifyFailureEnabled() {
    if (cfg) return cfg.notifyFail;
    var p = String(typeof $argument === 'string' ? $argument : '').split('|');
    return String(p[4] || '').trim() !== 'false';
  }
  function header(headers, name) {
    if (!headers || typeof headers !== 'object') return '';
    if (Array.isArray(headers)) {
      return headers.filter(function (h) { return h && String(h.field).toLowerCase() === name; })
        .map(function (h) { return String(h.value); }).join('; ');
    }
    var keys = Object.keys(headers);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === name) {
        return Array.isArray(headers[keys[i]]) ? headers[keys[i]].join('; ') : String(headers[keys[i]] || '');
      }
    }
    return '';
  }
  function cookieInfo(raw) {
    var cookie = typeof raw === 'string' ? raw.trim().replace(/^cookie\s*:\s*/i, '') : '';
    if (!cookie || cookie.length > 16384 || /[\r\n\x00]/.test(cookie)) {
      throw failure('bad_cookie', 'Cookie 格式无效：请填写完整单行 Cookie');
    }
    var parts = cookie.split(';').map(function (p) { return p.trim(); }).filter(Boolean);
    if (!parts.length || parts.some(function (p) { return !/^[^=;,\s]+=[^;\r\n]*$/.test(p); }) ||
        !parts.some(function (p) { return p.indexOf('=') < p.length - 1; })) {
      throw failure('bad_cookie', 'Cookie 格式无效：请填写完整 Cookie 请求头内容');
    }
    var stable = parts.filter(function (p) { return /^(?:smac|session)=.+$/.test(p); });
    return {cookie: cookie, tag: fingerprint((stable.length ? stable : parts).slice().sort().join(';'))};
  }
  function fingerprint(s) {
    var a = 2166136261, b = 5381;
    for (var i = 0; i < s.length; i++) {
      a = Math.imul(a ^ s.charCodeAt(i), 16777619) >>> 0;
      b = ((b * 33) ^ s.charCodeAt(i)) >>> 0;
    }
    return a.toString(16) + '-' + b.toString(16) + '-' + s.length;
  }
  function uaSafe(ua) {
    return typeof ua === 'string' && ua.length > 0 && ua.length <= 1024 && !/[\r\n\x00]/.test(ua);
  }
  function b64urlDecode(input) {
    var s = String(input || '').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    if (!s || !/^[A-Za-z0-9+/]+$/.test(s)) return null;
    var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    var bytes = [], buf = 0, bits = 0;
    for (var i = 0; i < s.length; i++) {
      buf = (buf << 6) | chars.indexOf(s.charAt(i));
      bits += 6;
      if (bits >= 8) { bits -= 8; bytes.push((buf >> bits) & 255); }
    }
    var out = '';
    for (var j = 0; j < bytes.length;) {
      var c = bytes[j++];
      if (c < 128) out += String.fromCharCode(c);
      else if (c >= 192 && c < 224 && j < bytes.length) out += String.fromCharCode(((c & 31) << 6) | (bytes[j++] & 63));
      else if (c >= 224 && c < 240 && j + 1 < bytes.length) out += String.fromCharCode(((c & 15) << 12) | ((bytes[j++] & 63) << 6) | (bytes[j++] & 63));
      else if (c >= 240 && c < 248 && j + 2 < bytes.length) {
        var cp = ((c & 7) << 18) | ((bytes[j++] & 63) << 12) | ((bytes[j++] & 63) << 6) | (bytes[j++] & 63);
        cp -= 65536;
        out += String.fromCharCode(55296 + (cp >> 10), 56320 + (cp & 1023));
      } else return null;
    }
    return out;
  }
  // NodeSeek 登录 Cookie 的 pjwt 载荷含 {id, name}，可直接取得站点用户名（含手动/旧版 Cookie）。
  function pjwtInfo(raw) {
    var m = /(?:^|;\s*)pjwt=([^;]+)/.exec(String(raw || ''));
    if (!m) return null;
    var token = m[1];
    try { token = decodeURIComponent(token); } catch (_) {}
    var segs = token.split('.');
    for (var i = 0; i < segs.length && i < 2; i++) {
      var json = b64urlDecode(segs[i]);
      if (!json) continue;
      try {
        var o = JSON.parse(json);
        if (!o || typeof o !== 'object') continue;
        var name = typeof o.name === 'string' ? o.name.trim() : '';
        var uid = o.id == null ? '' : String(o.id).trim();
        if (name || uid) return {name: name, uid: uid};
      } catch (_) {}
    }
    return null;
  }
  function placeholderName(name) {
    return !name || /^(?:账号#\d+|手动#\d+|UID:\d*)$/.test(name);
  }
  function accountName(info, storedName, alias, uid) {
    if (info && info.name) return info.name;
    var s = String(storedName || '').trim();
    if (!placeholderName(s)) return s;
    if (alias) return alias;
    var u = (info && info.uid) || String(uid || '');
    return u ? 'UID:' + u : 'NodeSeek 账号';
  }
  function dayCN() { return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10); }
  function htmlEsc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function tgNotify(html) {
    try {
      if (!cfg || !cfg.tgToken || !cfg.tgChat) return;
      if (!/^[0-9]+:[A-Za-z0-9_-]{20,}$/.test(cfg.tgToken)) return;
      $httpClient.post({
        url: 'https://api.telegram.org/bot' + cfg.tgToken + '/sendMessage',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: cfg.tgChat, text: html, parse_mode: 'HTML', disable_web_page_preview: true })
      }, function () {});
    } catch (_) {}
  }
  function announce(body, tgHtml, subtitle) {
    try { $notification.post('NodeSeek 鸡腿签到', subtitle || '', body, {'url': PAGE}); } catch (_) {}
    tgNotify(tgHtml == null ? htmlEsc(body) : tgHtml);
  }
  function cnTime(ts) {
    try { return new Date((Number.isFinite(ts) ? ts : Date.now()) + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' '); }
    catch (_) { return ''; }
  }
  function rewardText(result) {
    var gain = result && result.gain;
    if (typeof gain === 'number' && Number.isFinite(gain)) {
      var word = gain < 5 ? '有点少' : (gain === 5 ? '正常发挥' : '不错哦');
      return '今日收益 ' + gain + ' 个鸡腿（' + word + '）';
    }
    return '今日收益以网站显示为准';
  }
  function cookieExpiry(cookie) {
    var m = /(?:^|;\s*)smac=(\d+)-/.exec(String(cookie || ''));
    if (!m) return null;
    var login = Number(m[1]) * 1000;
    if (!Number.isFinite(login) || login <= 0) return null;
    return login + 2592000000;
  }
  function rewardModeText() {
    return cfg && cfg.random === false ? '固定（5 个鸡腿）' : '随机（试试手气）';
  }
  function rewardModeShort() {
    return cfg && cfg.random === false ? '固定奖励' : '随机奖励';
  }
  function localBody(result, ok) {
    var lines = [];
    if (result && result.name) lines.push('账号：' + result.name);
    if (ok) lines.push(rewardText(result));
    else lines.push('原因：' + (result && result.message || '未知错误'));
    return lines.join('\n');
  }
  function rewardHtml(result) {
    var gain = result && result.gain;
    var lines = ['🍗 <b>NodeSeek 每日签到</b>', '━━━━━━━━━━━━━━'];
    if (result && result.name) lines.push('👤 账号：<b>' + htmlEsc(result.name) + '</b>');
    lines.push('✅ 今日签到成功', '🎲 奖励模式：' + rewardModeText());
    if (typeof gain === 'number' && Number.isFinite(gain)) {
      var word = gain < 5 ? '有点少' : (gain === 5 ? '正常发挥' : '不错哦');
      lines.push('💰 今日收益：<b>' + gain + ' 个鸡腿</b>（' + word + '）');
    } else {
      lines.push('💰 今日收益：以网站显示为准');
    }
    if (result && typeof result.order === 'number' && Number.isFinite(result.order)) lines.push('🏆 当前排名：第 <b>' + result.order + '</b> 名');
    if (result && typeof result.cookieExpiry === 'number' && Number.isFinite(result.cookieExpiry)) {
      var leftDays = Math.ceil((result.cookieExpiry - Date.now()) / 86400000);
      if (leftDays > 0) lines.push('🍪 Cookie 剩余：<b>' + leftDays + ' 天</b>（至 ' + htmlEsc(cnTime(result.cookieExpiry).slice(0, 10)) + '）');
    }
    lines.push('🕗 签到时间：' + htmlEsc(cnTime(result && result.at)));
    return lines.join('\n');
  }
  function failHtml(result) {
    var lines = ['❌ <b>NodeSeek 签到失败</b>', '━━━━━━━━━━━━━━'];
    if (result && result.name) lines.push('👤 账号：<b>' + htmlEsc(result.name) + '</b>');
    lines.push('📝 原因：' + htmlEsc(result && result.message));
    var t = cnTime(result && result.at);
    if (t) lines.push('🕗 时间：' + t);
    return lines.join('\n');
  }
  function notifyResult(result) {
    if (result.status === 'success') {
      announce(localBody(result, true), rewardHtml(result), '今日签到成功 · ' + rewardModeShort());
    } else if (result.status === 'failed' && notifyFailureEnabled() && !result.repeatFailure) {
      announce(localBody(result, false), failHtml(result), '签到失败');
    }
  }
  function expiryReminder(c, accounts) {
    var warned = read(KEY.expiryWarn);
    if (!warned || typeof warned !== 'object' || Array.isArray(warned)) warned = {};
    var changed = false, now = Date.now();
    (accounts || []).forEach(function (a) {
      if (!a || a.invalid) return;
      var expiry = cookieExpiry(a.cookie);
      if (!expiry) return;
      var left = expiry - now;
      if (left <= 0 || left > 3 * 86400000) return;
      if (warned[a.key] === expiry) return;
      warned[a.key] = expiry; changed = true;
      var days = Math.max(1, Math.ceil(left / 86400000));
      var html = ['⚠️ <b>NodeSeek Cookie 即将过期</b>', '━━━━━━━━━━━━━━', '👤 账号：<b>' + htmlEsc(a.name) + '</b>', '⏳ 剩余约 <b>' + days + ' 天</b>', '📅 预计过期：' + htmlEsc(cnTime(expiry)), '🔁 请重新登录 NodeSeek 并访问设置页抓取 Cookie'].join('\n');
      tgNotify(html);
    });
    if (changed) write(KEY.expiryWarn, warned);
  }
  function loadAccounts(c) {
    var stored = read(KEY.accounts);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) stored = {};
    if (!Object.keys(stored).length) {
      var legacy = read(KEY.legacyAuth);
      if (legacy && typeof legacy.cookie === 'string') {
        try {
          var lv = cookieInfo(legacy.cookie);
          var lkey = 'legacy_' + lv.tag;
          var linfo = pjwtInfo(lv.cookie);
          stored[lkey] = {key: lkey, uid: (linfo && linfo.uid) || '', name: accountName(linfo, '', '', ''), cookie: lv.cookie, tag: lv.tag, ua: uaSafe(legacy.ua) ? legacy.ua : DEFAULT_UA, at: Date.now()};
          write(KEY.accounts, stored);
        } catch (_) {}
      }
    }
    var accounts = [], seen = Object.create(null);
    function add(a) {
      if (seen[a.key]) return;
      seen[a.key] = true;
      accounts.push(a);
    }
    if (c.manual) {
      var items = String(c.manual).split('|||').map(function (x) { return x.trim(); }).filter(Boolean);
      items.forEach(function (item, index) {
        var alias = '', raw = item;
        var eq = item.indexOf('='), semi = item.indexOf(';');
        if (eq > 0 && (semi < 0 || eq < semi)) {
          var first = item.slice(0, eq).trim();
          if (!/^(?:smac|session|cf_clearance|__cf_bm|_ga|_gid|pjwt|hmti_|colorscheme)$/i.test(first)) {
            alias = first; raw = item.slice(eq + 1).trim();
          }
        }
        var fallbackName = alias || '无效 Cookie';
        try {
          var v = cookieInfo(raw);
          var info = pjwtInfo(v.cookie);
          var ua = DEFAULT_UA, matched = null;
          Object.keys(stored).forEach(function (k) {
            var sa = stored[k];
            if (sa && typeof sa === 'object' && sa.tag === v.tag) {
              matched = sa;
              if (uaSafe(sa.ua)) ua = sa.ua;
            }
          });
          var name = accountName(info, matched && matched.name, alias, matched && matched.uid);
          add({key: 'manual_' + (alias || v.tag), uid: (info && info.uid) || (matched && matched.uid) || '', name: name, cookie: v.cookie, tag: v.tag, ua: ua});
        } catch (e) {
          add({key: 'manual_' + (alias || ('invalid_' + index)), uid: '', name: fallbackName, invalid: true, error: e});
        }
      });
      if (accounts.length) return accounts;
    }
    var dirty = false;
    Object.keys(stored).forEach(function (k) {
      var a = stored[k];
      if (!a || typeof a !== 'object') return;
      var key = a.key || k;
      var base = {
        key: key, uid: String(a.uid || ''),
        name: accountName(null, a.name, '', a.uid),
        ua: uaSafe(a.ua) ? a.ua : DEFAULT_UA
      };
      try {
        var v = cookieInfo(a.cookie);
        var info = pjwtInfo(v.cookie);
        base.name = accountName(info, a.name, '', a.uid);
        if (info && info.uid) base.uid = info.uid;
        add({key: base.key, uid: base.uid, name: base.name, cookie: v.cookie, tag: v.tag, ua: base.ua});
      } catch (e) {
        add({key: base.key, uid: base.uid, name: base.name, invalid: true, error: e, ua: base.ua});
      }
      if (base.name !== String(a.name || '') || base.uid !== String(a.uid || '')) {
        a.name = base.name; a.uid = base.uid; dirty = true;
      }
    });
    if (dirty) write(KEY.accounts, stored);
    if (!accounts.length) throw failure('no_cookie', '尚无 Cookie：请开启抓取并登录访问 NodeSeek 设置页抓取，或手动填写 Cookie');
    return accounts;
  }
  function accountStillMatches(a, c) {
    try {
      var list = loadAccounts(c);
      for (var i = 0; i < list.length; i++) {
        if (!list[i].invalid && list[i].tag === a.tag && list[i].cookie === a.cookie) return true;
      }
    } catch (_) {}
    return false;
  }
  function capture(c) {
    if (!c.capture) return {status: 'capture_disabled'};
    var r = $request, url = String(r && r.url || '');
    var m = url.match(/^https:\/\/www\.nodeseek\.com\/api\/account\/getInfo\/(\d+)\?/i);
    if (!r || !/^GET$/i.test(String(r.method || '')) || !m ||
        !/(?:[?&])signature=1(?:&|$)/.test(url) || !/(?:[?&])phone=1(?:&|$)/.test(url)) {
      return {status: 'capture_ignored'};
    }
    if (typeof $response === 'undefined' || !$response) return {status: 'capture_ignored'};
    var status = Number($response.status || $response.statusCode);
    if (!(status >= 200 && status < 300)) return {status: 'capture_ignored'};
    var body;
    try { body = typeof $response.body === 'string' ? JSON.parse($response.body) : null; } catch (_) { return {status: 'capture_ignored'}; }
    if (!body || body.success !== true || !body.detail || typeof body.detail !== 'object') return {status: 'capture_ignored'};
    var uid = body.detail.member_id == null ? '' : String(body.detail.member_id).trim();
    if (!uid || uid !== m[1]) return {status: 'capture_ignored'};
    var name = typeof body.detail.member_name === 'string' ? body.detail.member_name.trim() : '';
    if (!name) name = 'UID:' + uid;
    var a;
    try { a = cookieInfo(header(r.headers, 'cookie')); } catch (_) { return {status: 'capture_ignored'}; }
    var ua = header(r.headers, 'user-agent');
    if (!uaSafe(ua)) return {status: 'capture_ignored'};
    var accounts = read(KEY.accounts);
    if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) accounts = {};
    var key = 'uid_' + uid;
    var prev = accounts[key] || null;
    Object.keys(accounts).forEach(function (k) {
      if (k !== key && accounts[k] && accounts[k].tag === a.tag) {
        if (!prev) prev = accounts[k];
        delete accounts[k];
      }
    });
    var changed = !prev || prev.cookie !== a.cookie || prev.ua !== ua || prev.name !== name || prev.uid !== uid;
    if (!changed) return {status: 'capture_unchanged'};
    accounts[key] = {key: key, uid: uid, name: name, cookie: a.cookie, tag: a.tag, ua: ua, at: Date.now()};
    if (!write(KEY.accounts, accounts)) {
      if (c.notifyFail) announce('Cookie 抓取失败\nSurge 本地存储写入失败');
      return {status: 'capture_failed'};
    }
    announce((prev ? '账号已更新：' : '账号已收录：') + name + '\n当前共保存 ' + Object.keys(accounts).length + ' 个账号' +
      (c.manual ? '\n当前优先使用手动 Cookie；清空手动参数后使用抓取值' : ''));
    return {status: 'captured'};
  }
  function acquire() {
    var old = read(KEY.lock), now = Date.now();
    if (old && Number.isFinite(old.until) && old.until > now && old.until < now + 180000) return null;
    var guard = {owner: now + '-' + Math.random().toString(36).slice(2), until: now + 115000};
    if (!write(KEY.lock, guard)) throw failure('storage_failed', 'Surge 本地存储不可写，未发送签到请求');
    var check = read(KEY.lock);
    return check && check.owner === guard.owner ? guard : null;
  }
  function owns(guard) {
    var x = read(KEY.lock);
    return x && x.owner === guard.owner && x.until > Date.now();
  }
  function release(guard) {
    if (!guard) return;
    var x = read(KEY.lock);
    if (x && x.owner === guard.owner) write(KEY.lock, {owner: '', until: 0});
  }
  function request(a, guard, method, url) {
    return new Promise(function (resolve, reject) {
      var settled = false, timer;
      function finish(err, data) {
        if (settled || completed) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (err) reject(err); else resolve(data);
      }
      timer = setTimeout(function () { finish(failure('network_timeout', '请求超时；结果未确认，请先打开网站查看，未自动重试')); }, 15000);
      try {
        var options = {url: url, headers: {'Cookie': a.cookie, 'User-Agent': a.ua, 'Origin': ORIGIN,
          'Referer': PAGE, 'Accept': 'application/json'}, timeout: 12,
          'auto-redirect': false, 'auto-cookie': false};
        var fn = $httpClient[String(method || 'GET').toLowerCase()];
        if (typeof fn !== 'function') return finish(failure('api_unavailable', 'Surge HTTP API 不支持 ' + method));
        fn.call($httpClient, options, function (error, response, data) {
          if (settled || completed) return;
          if (!owns(guard)) return finish(failure('lock_lost', '执行锁已失效；结果未确认，请打开网站查看'));
          if (!accountStillMatches(a, cfg)) return finish(failure('account_changed', 'Cookie 已变更；旧登录态请求结果未记入当前状态，请打开网站确认'));
          if (error) return finish(failure('network_error', '网络请求失败；结果未确认，请先打开网站查看，未自动重试'));
          finish(null, {status: Number(response && (response.status || response.statusCode)), body: data});
        });
      } catch (_) { finish(failure('network_error', '无法发送网络请求，未自动重试')); }
    });
  }
  function parseJSON(r) {
    if (r.status >= 300 && r.status < 400) throw failure('redirect', '接口发生跳转，已停止；请登录 NodeSeek 后重新抓取 Cookie');
    if (r.status === 401) throw failure('unauthorized', '登录态失效，请重新登录并抓取 Cookie');
    if (r.status === 403) throw failure('forbidden', '请求被拒绝或需网站验证，请在浏览器完成验证后重新抓取 Cookie');
    if (r.status === 429) throw failure('rate_limited', '请求过于频繁，请稍后手动处理，未自动重试');
    if (!(r.status >= 200 && r.status < 300)) {
      // NodeSeek 把「今天已完成签到」这类业务失败也以 HTTP 500 + JSON 返回，这里取出站点原文。
      var ej;
      try { ej = typeof r.body === 'string' ? JSON.parse(r.body) : null; } catch (_) {}
      var em = ej && typeof ej === 'object' && !Array.isArray(ej) && typeof ej.message === 'string' ? ej.message.trim() : '';
      var e = failure('http_error', '接口返回 HTTP ' + (Number.isFinite(r.status) ? r.status : '未知') + (em ? '：' + em : ''));
      e.status = r.status; e.apiMessage = em;
      throw e;
    }
    var j;
    try { j = typeof r.body === 'string' ? JSON.parse(r.body) : null; } catch (_) {}
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw failure('unknown_response', '接口未返回有效 JSON；可能需要网站验证，结果未确认');
    return j;
  }
  function transientError(e) {
    if (!e || !e.nsCode) return false;
    if (e.nsCode === 'http_error') return typeof e.status === 'number' && e.status >= 500;
    return e.nsCode === 'network_error' || e.nsCode === 'network_timeout';
  }
  function alreadySignedMessage(msg) {
    return /已(?:经)?完成签到|请勿重复|已签到|重复签到/.test(String(msg || ''));
  }
  // 状态查询（只读）：5xx 或网络错误时有限重试，避免整点高峰的偶发失败直接判死。
  async function boardCheck(a, guard) {
    var tries = 3, last = null;
    for (var i = 0; i < tries; i++) {
      try { return boardState(await request(a, guard, 'GET', BOARD)); }
      catch (e) {
        last = e;
        if (!transientError(e)) throw e;
        if (i === tries - 1 || remaining() < 25000) { e.retried = i > 0; throw e; }
        await sleep(1500 * (i + 1));
      }
    }
    throw last;
  }
  function boardState(r) {
    var j = parseJSON(r), msg = typeof j.message === 'string' ? j.message : '';
    if (/wrong page|未登录|尚未登录|请先登录|登录(?:已)?(?:失效|过期)|not\s+logged\s+in|unauthori[sz]ed|forbidden/i.test(msg)) {
      throw failure('unauthorized', '登录态无效或需要网站验证，请重新登录并抓取 Cookie');
    }
    if (Object.prototype.hasOwnProperty.call(j, 'error') || Object.prototype.hasOwnProperty.call(j, 'errors') ||
        (Object.prototype.hasOwnProperty.call(j, 'success') && typeof j.success !== 'boolean') ||
        (Object.prototype.hasOwnProperty.call(j, 'code') && j.code !== 0 && j.code !== 200)) {
      throw failure('unknown_response', '状态接口含错误或未知标记，未发送签到请求');
    }
    if (j.success === false) {
      throw failure('board_failed', '无法读取今日签到状态' + (msg ? '：' + msg : '') + '，未发送签到请求');
    }
    if (/\berror\b|\bfail(?:ed|ure)?\b|拒绝|异常|错误|denied|expired|login\s+required/i.test(msg)) {
      throw failure('board_failed', '状态接口报告错误，未发送签到请求');
    }
    if (!Object.prototype.hasOwnProperty.call(j, 'record')) throw failure('unknown_response', '状态接口缺少签到记录，未发送签到请求');
    if (j.record === null) return {status: 'unclaimed'};
    if (j.record && typeof j.record === 'object' && !Array.isArray(j.record)) {
      var gain = typeof j.record.gain === 'number' && Number.isFinite(j.record.gain) && j.record.gain >= 0 ? j.record.gain : null;
      var order = typeof j.order === 'number' && Number.isFinite(j.order) && j.order >= 0 ? j.order : null;
      return {status: 'already', message: '今日已签到', gain: gain, order: order};
    }
    throw failure('unknown_response', '状态接口返回了无法识别的签到记录，未发送签到请求');
  }
  function attendanceResult(r) {
    var j = parseJSON(r);
    if (j.success === true && !Object.prototype.hasOwnProperty.call(j, 'error') && !Object.prototype.hasOwnProperty.call(j, 'errors')) return;
    var msg = typeof j.message === 'string' ? j.message.trim() : '';
    if (j.success === false) {
      // 200 + success:false 时站点把原因写在 message；「已完成签到」按已签处理，交由复查确认。
      if (alreadySignedMessage(msg)) throw failure('already_signed', '站点称已完成签到' + (msg ? '：' + msg : ''));
      throw failure('business_failed', '网站拒绝了签到请求' + (msg ? '：' + msg : '') + '，未自动重试');
    }
    throw failure('unknown_response', '签到接口返回结构无法确认，未自动重试');
  }
  function loadStates() {
    var s = read(KEY.states);
    return s && typeof s === 'object' && !Array.isArray(s) ? s : {};
  }
  function loadDaily(today) {
    var d = read(KEY.daily);
    if (!d || typeof d !== 'object' || d.day !== today || !d.accounts || typeof d.accounts !== 'object' || Array.isArray(d.accounts)) {
      return {day: today, accounts: {}};
    }
    return d;
  }
  function markAttempt(today, key) {
    var d = loadDaily(today), rec = d.accounts[key] || {};
    d.accounts[key] = {attempts: (Number(rec.attempts) || 0) + 1, postPossible: rec.postPossible === true, at: Date.now()};
    if (!write(KEY.daily, d)) throw failure('storage_failed', '无法保存每日执行记录，未发送签到请求');
    return d.accounts[key];
  }
  function markPost(today, key) {
    var d = loadDaily(today), rec = d.accounts[key] || {attempts: 1};
    rec.attempts = Number(rec.attempts) || 1;
    rec.postPossible = true;
    rec.at = Date.now();
    d.accounts[key] = rec;
    if (!write(KEY.daily, d)) throw failure('storage_failed', '无法保存签到执行记录，未发送签到请求');
  }
  async function signOne(a, c, guard, today) {
    var states = loadStates();
    var prev = states[a.key] || null;
    if (prev && prev.day === today && (prev.status === 'success' || prev.status === 'already')) {
      return {status: 'cached', message: '今日已签到，未发送请求', gain: prev.gain, name: a.name, key: a.key, at: Date.now(), day: today};
    }
    var prevFailed = !!(prev && prev.day === today && prev.status === 'failed');
    var daily = loadDaily(today);
    var rec = daily.accounts[a.key] || {};
    var attempts = Number(rec.attempts) || 0;
    if (attempts >= MAX_ATTEMPTS) {
      return {status: 'skipped', message: '今日已达到最大执行次数', name: a.name, key: a.key, at: Date.now(), day: today, repeatFailure: prevFailed};
    }
    if (remaining() < 25000) {
      return {status: 'deferred', message: '剩余时间不足，本次未执行', name: a.name, key: a.key, at: Date.now(), day: today};
    }
    var result;
    if (a.invalid) {
      try { markAttempt(today, a.key); } catch (_) {}
      result = {status: 'failed', code: a.error && a.error.nsCode || 'bad_cookie', message: a.error && a.error.message || 'Cookie 格式无效'};
    } else {
      var queryOnly = rec.postPossible === true;
      try {
        markAttempt(today, a.key);
        if (!owns(guard)) throw failure('lock_lost', '执行锁已失效；结果未确认，请打开网站查看');
        var got = await boardCheck(a, guard);
        if (got.status === 'already') {
          if (queryOnly) result = {status: 'success', message: '签到成功（复查确认）', gain: got.gain, order: got.order, supplemented: true};
          else result = {status: 'already', message: '今日已签到', gain: got.gain, order: got.order};
        } else {
          if (queryOnly) throw failure('post_unconfirmed', '此前已尝试签到，但未查到今日签到记录，请手动确认，未自动重试');
          if (remaining() < 20000) throw failure('task_timeout', '剩余时间不足，未发送签到请求');
          markPost(today, a.key);
          var postErr = null, signed = false, postTries = 0;
          for (var p = 0; p <= POST_RETRY_DELAYS.length && !signed; p++) {
            postErr = null; postTries++;
            try {
              attendanceResult(await request(a, guard, 'POST', ORIGIN + '/api/attendance?random=' + (c.random ? 'true' : 'false')));
              signed = true;
              break;
            } catch (e) {
              // 站点回 USER NOT FOUND 说明登录态已失效（getInfo / unread-count 同样 500），重试无意义。
              if (e && e.nsCode === 'http_error' && /USER NOT FOUND/i.test(e.apiMessage || '')) {
                throw failure('unauthorized', '登录态失效（站点返回 USER NOT FOUND），请重新登录并访问设置页抓取 Cookie');
              }
              var already = !!(e && ((e.nsCode === 'http_error' && alreadySignedMessage(e.apiMessage)) || e.nsCode === 'already_signed'));
              if (!already && !transientError(e)) throw e;
              postErr = e;
              // 结果未知（5xx/超时）或站点称已签到：先复查今日记录，已签到即算成功；未签到才延时重试。
              var st = null;
              try { st = await boardCheck(a, guard); } catch (e2) { if (!transientError(e2)) throw e2; }
              if (st && st.status === 'already') { postErr = null; signed = true; break; }
              if (p < POST_RETRY_DELAYS.length) {
                var wait = POST_RETRY_DELAYS[p];
                if (remaining() <= wait + 20000) break;
                await sleep(wait);
              }
            }
          }
          if (postErr) { postErr.retried = postTries > 1; throw postErr; }
          var verified = await boardCheck(a, guard);
          if (verified.status !== 'already') throw failure('unconfirmed', '签到后未查到今日签到记录；结果未确认，请打开网站查看，未自动重试');
          result = {status: 'success', message: '签到成功', gain: verified.gain, order: verified.order};
        }
      } catch (e) {
        var emsg = e && e.nsCode ? e.message : '脚本执行异常，请查看模块设置，未自动重试';
        if (e && e.nsCode === 'http_error') emsg += e.retried ? '；已重试仍失败' : '；未自动重试';
        result = {status: 'failed', code: e && e.nsCode || 'internal_error', message: emsg};
      }
    }
    result.at = Date.now(); result.day = today; result.name = a.name; result.key = a.key;
    if (!a.invalid) {
      var exp = cookieExpiry(a.cookie);
      if (exp) result.cookieExpiry = exp;
    }
    if (prevFailed && result.status === 'failed') result.repeatFailure = true;
    if (a.invalid || accountStillMatches(a, c)) {
      var all = loadStates();
      all[a.key] = result;
      if (!write(KEY.states, all)) {
        result = {status: 'failed', code: 'storage_failed', message: '签到结果无法保存；请打开网站核实，勿立即重复签到', at: Date.now(), day: today, name: a.name, key: a.key, repeatFailure: prevFailed};
      }
    } else {
      result = {status: 'failed', code: 'account_changed', message: 'Cookie 已变更；旧登录态请求结果未记入当前状态，请打开网站确认', at: Date.now(), day: today, name: a.name, key: a.key, repeatFailure: prevFailed};
    }
    notifyResult(result);
    return result;
  }
  async function signAll(c) {
    if (!c.auto) return {status: 'disabled', message: '自动签到已关闭'};
    var accounts;
    try { accounts = loadAccounts(c); }
    catch (e) {
      var fr = {status: 'failed', code: e && e.nsCode || 'no_cookie', message: e && e.nsCode ? e.message : '尚无 Cookie', at: Date.now(), day: dayCN()};
      notifyResult(fr);
      return fr;
    }
    try { expiryReminder(c, accounts); } catch (_) {}
    var guard = null;
    try {
      guard = acquire();
      if (!guard) return {status: 'busy', message: '已有签到任务正在运行，本次跳过'};
      var today = dayCN(), results = [];
      for (var i = 0; i < accounts.length; i++) {
        var a = accounts[i], res;
        if (i > 0 && remaining() < 20000) {
          results.push({status: 'deferred', message: '剩余时间不足，本次未执行', name: a.name, key: a.key, at: Date.now(), day: today});
          continue;
        }
        try { res = await signOne(a, c, guard, today); }
        catch (e) {
          res = {status: 'failed', code: e && e.nsCode || 'internal_error', message: e && e.nsCode ? e.message : '脚本执行异常，请查看模块设置', at: Date.now(), day: today, name: a.name, key: a.key};
          notifyResult(res);
        }
        results.push(res);
        if (i + 1 < accounts.length && remaining() > ACCOUNT_DELAY + 20000) await sleep(ACCOUNT_DELAY);
      }
      return {status: 'ok', day: today, results: results};
    } finally { release(guard); }
  }
  async function main() {
    try {
      cfg = parseArgs();
      if (cfg.mode === 'capture') {
        if (inRequest) capture(cfg);
        return end();
      }
      if (inRequest) return end();
      end(await signAll(cfg));
    } catch (e) {
      var r = {status: 'failed', code: e && e.nsCode || 'internal_error', message: e && e.nsCode ? e.message : '脚本执行异常，请检查模块设置', at: Date.now(), day: dayCN()};
      if (!inRequest) notifyResult(r);
      end(r);
    }
  }
  main();
})();
