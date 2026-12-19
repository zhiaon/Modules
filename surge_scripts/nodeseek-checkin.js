/* NodeSeek 鸡腿签到 v1.9.4 — Surge JavaScriptCore.
 * Local-only cron + board-response capture. No interactive sign-in entry.
 * No redirects, POST retries, raw response logging or remote notifications.
 */
(function () {
  'use strict';
  var ORIGIN = 'https://www.nodeseek.com';
  var PAGE = ORIGIN + '/board';
  var BOARD = ORIGIN + '/api/attendance/board?page=1';
  var API = ORIGIN + '/api/attendance?random=true';
  var KEY = {
    auth: 'minis_nodeseek_v1_auth', state: 'minis_nodeseek_v1_state',
    daily: 'minis_nodeseek_v1_daily', lock: 'minis_nodeseek_v1_lock',
    expiryWarn: 'minis_nodeseek_v1_expiry_warn'
  };
  var completed = false;
  var cfg = null;
  var inRequest = typeof $request !== 'undefined';
  var DEFAULT_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';

  function end(result) {
    if (completed) return;
    completed = true;
    $done(inRequest ? {} : (result || {}));
  }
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
  function parseArgs() {
    var p = String(typeof $argument === 'string' ? $argument : '').split('|');
    if (p.length < 6) throw failure('bad_config', '模块参数不完整，请检查模块编辑页');
    var tgToken = '', tgChat = '', manualParts;
    if (p.length >= 8) {
      tgToken = String(p[p.length - 2] || '').trim();
      tgChat = String(p[p.length - 1] || '').trim();
      manualParts = p.slice(5, p.length - 2);
    } else {
      manualParts = p.slice(5);
    }
    var c = {
      mode: real(p[0]), auto: bool(real(p[1]) || 'true', '开启自动签到', true),
      capture: bool(real(p[2]) || 'true', '开启Cookie抓取', true), time: real(p[3]).replace(/\s+/g, ' '),
      notifyFail: bool(p[4].trim(), '开启失败通知', true), manual: real(manualParts.join('|')),
      tgToken: real(tgToken),
      tgChat: real(tgChat)
    };
    if (!c.time) c.time = '0 8 * * *';
    if (!/^(?:[0-5]?\d) (?:[01]?\d|2[0-3]) \* \* \*$/.test(c.time)) {
      throw failure('bad_config', '签到执行时间须为每日一次，例如 0 8 * * * 或 30 7 * * *');
    }
    if (c.mode !== 'auto' && c.mode !== 'capture') {
      throw failure('bad_config', '脚本入口无效，请重新安装本模块');
    }
    return c;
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
    // Cookie names are not an authentication contract. Prefer known stable
    // identifiers solely for local cache affinity; server board state validates login.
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
  function authFor(c) {
    var saved = read(KEY.auth);
    if (c.manual) {
      var manual = cookieInfo(c.manual);
      manual.ua = saved && saved.tag === manual.tag && uaSafe(saved.ua) ? saved.ua : DEFAULT_UA;
      manual.source = '手动参数'; return manual;
    }
    if (!saved || typeof saved.cookie !== 'string') {
      throw failure('no_cookie', '尚无 Cookie：请开启抓取并登录访问 NodeSeek，或手动填写 Cookie');
    }
    var a = cookieInfo(saved.cookie);
    a.ua = uaSafe(saved.ua) ? saved.ua : DEFAULT_UA;
    a.source = '自动抓取'; return a;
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
  function expiryReminder(c) {
    var a;
    try { a = authFor(c); } catch (_) { return; }
    var expiry = cookieExpiry(a.cookie);
    if (!expiry) return;
    var left = expiry - Date.now();
    if (left <= 0 || left > 3 * 86400000) return;
    var warned = read(KEY.expiryWarn);
    if (warned && warned.expiry === expiry) return;
    if (!write(KEY.expiryWarn, {expiry: expiry, at: Date.now()})) return;
    var days = Math.max(1, Math.ceil(left / 86400000));
    var expText = cnTime(expiry);
    var html = ['⚠️ <b>NodeSeek Cookie 即将过期</b>', '━━━━━━━━━━━━━━', '⏳ 剩余约 <b>' + days + ' 天</b>', '📅 预计过期：' + htmlEsc(expText), '🔁 请重新登录 NodeSeek 并访问 board 抓取 Cookie'].join('\n');
    tgNotify(html);
  }
  function rewardHtml(result) {
    var gain = result && result.gain;
    var lines = ['🍗 <b>NodeSeek 每日签到</b>', '━━━━━━━━━━━━━━', '✅ 今日签到成功', '🎲 奖励模式：随机（试试手气）'];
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
    var lines = ['❌ <b>NodeSeek 签到失败</b>', '━━━━━━━━━━━━━━', '📝 原因：' + htmlEsc(result && result.message)];
    var t = cnTime(result && result.at);
    if (t) lines.push('🕗 时间：' + t);
    return lines.join('\n');
  }
  function notifyResult(result) {
    if (result.status === 'success') announce(rewardText(result), rewardHtml(result), '今日签到成功 · 随机奖励');
    else if (result.status === 'failed' && notifyFailureEnabled()) announce('原因：' + result.message, failHtml(result), '签到失败');
  }
  function stateFor(a) {
    var s = read(KEY.state);
    return s && s.tag === a.tag ? s : null;
  }
  function capture(c) {
    if (!c.capture) return {status: 'capture_disabled'};
    var r = $request;
    if (!r || !/^https:\/\/www\.nodeseek\.com\/api\/attendance\/board\?page=[1-9]\d*$/i.test(String(r.url || '')) ||
        !/^GET$/i.test(String(r.method || ''))) return {status: 'capture_ignored'};
    if (typeof $response === 'undefined' || !$response) return {status: 'capture_ignored'};
    try {
      boardState({status: Number($response.status || $response.statusCode), body: $response.body});
    } catch (_) { return {status: 'capture_ignored'}; }
    var a;
    try { a = cookieInfo(header(r.headers, 'cookie')); } catch (_) { return {status: 'capture_ignored'}; }
    var ua = header(r.headers, 'user-agent');
    if (!uaSafe(ua)) return {status: 'capture_ignored'};
    var old = read(KEY.auth);
    var changed = !old || old.tag !== a.tag;
    if (!changed && old.cookie === a.cookie && old.ua === ua) return {status: 'capture_unchanged'};
    a.ua = ua; a.at = Date.now();
    if (!write(KEY.auth, a)) {
      if (c.notifyFail) announce('Cookie 抓取失败\nSurge 本地存储写入失败');
      return {status: 'capture_failed'};
    }
    if (changed) announce('Cookie 已保存到 Surge 本机\n' + (c.manual ? '当前优先使用手动 Cookie；清空手动参数后使用抓取值' : '将在设定时间自动签到'));
    return {status: 'captured'};
  }
  function acquire() {
    var old = read(KEY.lock), now = Date.now();
    if (old && Number.isFinite(old.until) && old.until > now && old.until < now + 120000) return null;
    var guard = {owner: now + '-' + Math.random().toString(36).slice(2), until: now + 55000};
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
  function sameAuth(a) {
    try { return authFor(cfg).tag === a.tag; } catch (_) { return false; }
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
          if (!sameAuth(a)) return finish(failure('account_changed', 'Cookie 已变更；旧登录态请求结果未记入当前状态，请打开网站确认'));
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
    if (!(r.status >= 200 && r.status < 300)) throw failure('http_error', '接口返回 HTTP ' + (Number.isFinite(r.status) ? r.status : '未知') + '，未自动重试');
    var j;
    try { j = typeof r.body === 'string' ? JSON.parse(r.body) : null; } catch (_) {}
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw failure('unknown_response', '接口未返回有效 JSON；可能需要网站验证，结果未确认');
    return j;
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
      throw failure('board_failed', '无法读取今日签到状态，请打开 NodeSeek 查看，未发送签到请求');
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
    if (j.success === false) throw failure('business_failed', '网站拒绝了签到请求，请打开 NodeSeek 查看详细原因，未自动重试');
    throw failure('unknown_response', '签到接口返回结构无法确认，未自动重试');
  }
  function wasAttempted(daily, tag, today) {
    return !!(daily && ((daily.day === today && daily.tag === tag) ||
      (daily.day === today && daily.accounts && Object.prototype.hasOwnProperty.call(daily.accounts, tag))));
  }
  async function sign(c) {
    if (!c.auto) return {status: 'disabled', message: '自动签到已关闭'};
    var a = null, guard = null, result, authError = null;
    var today = dayCN(), tag = '';
    try {
      try { a = authFor(c); tag = a.tag; }
      catch (e) { authError = e; tag = c.manual ? fingerprint(c.manual) : ''; }
      var prev = a ? stateFor(a) : null;
      if (prev && prev.day === today && (prev.status === 'success' || prev.status === 'already')) {
        return {status: 'cached', message: '今日已签到，未发送请求'};
      }
      var daily = read(KEY.daily);
      if (wasAttempted(daily, tag, today)) return {status: 'skipped', message: '今日已自动执行过一次，不重复请求'};
      guard = acquire();
      if (!guard) return {status: 'busy', message: '已有签到正在执行，请稍后查看结果'};
      daily = read(KEY.daily);
      if (wasAttempted(daily, tag, today)) return {status: 'skipped', message: '今日已自动执行过一次，不重复请求'};
      var accounts = {};
      if (daily && daily.day === today) {
        if (daily.accounts && typeof daily.accounts === 'object') {
          Object.keys(daily.accounts).forEach(function (k) { accounts[k] = daily.accounts[k]; });
        }
        if (typeof daily.tag === 'string') accounts[daily.tag] = daily.at || Date.now();
      }
      accounts[tag] = Date.now();
      if (!write(KEY.daily, {day: today, tag: tag, at: Date.now(), accounts: accounts})) {
        throw failure('storage_failed', '无法保存每日执行记录，未发送签到请求');
      }
      if (authError) throw authError;
      if (!owns(guard)) throw failure('lock_lost', '执行锁已失效，未发送签到请求');
      result = boardState(await request(a, guard, 'GET', BOARD));
      if (result.status === 'unclaimed') {
        attendanceResult(await request(a, guard, 'POST', API));
        var verified = boardState(await request(a, guard, 'GET', BOARD));
        if (verified.status !== 'already') {
          throw failure('unconfirmed', '签到后未查到今日签到记录；结果未确认，请打开网站查看，未自动重试');
        }
        result = {status: 'success', message: '签到成功', gain: verified.gain, order: verified.order};
      }
    } catch (e) {
      result = {status: 'failed', code: e && e.nsCode || 'internal_error',
        message: e && e.nsCode ? e.message : '脚本执行异常，请查看模块设置，未自动重试'};
    } finally { release(guard); }
    result.at = Date.now(); result.day = today; result.mode = 'auto';
    if (a) { var exp = cookieExpiry(a.cookie); if (exp) result.cookieExpiry = exp; }
    if ((a && sameAuth(a)) || (!a && authError)) {
      result.tag = tag;
      if (!write(KEY.state, result)) {
        result = {status: 'failed', code: 'storage_failed', message: '签到结果无法保存；请打开网站核实，勿立即重复签到', at: Date.now(), day: today, mode: 'auto'};
      }
    }
    notifyResult(result);
    return result;
  }
  async function main() {
    try {
      cfg = parseArgs();
      if (cfg.mode === 'capture') {
        if (inRequest) capture(cfg);
        return end();
      }
      if (inRequest) return end();
      try { expiryReminder(cfg); } catch (_) {}
      end(await sign(cfg));
    } catch (e) {
      var r = {status: 'failed', code: e && e.nsCode || 'internal_error', message: e && e.nsCode ? e.message : '脚本执行异常，请检查模块设置'};
      if (!inRequest) notifyResult(r);
      end(r);
    }
  }
  main();
})();
