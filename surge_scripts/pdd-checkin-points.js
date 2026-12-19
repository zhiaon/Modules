/* 拼多多打卡积分 v1.0.1 — Surge JavaScriptCore
 * 本地 cron + http-request 抓取。
 * 登录凭证（AccessToken / Cookie / anti-token / UA）仅保存在本机 $persistentStore，
 * 不写入源码、日志、通知，也不发送给第三方，仅用于请求 m.pinduoduo.net。
 */
(function () {
  'use strict';

  var TITLE = '拼多多打卡积分';
  var STATE_KEY = 'minis_pdd_bybt_v1_state';
  var API_BASE = 'https://m.pinduoduo.net/proxy/api/api';
  var DEFAULT_PAGE = 'https://m.pinduoduo.net/tandy_vase.html?__rp_name=xbrand_points_landing&_pdd_fs=1&_pdd_tc=ffffff&_pdd_sbs=1&access_from=home&anchor_module=point_sign_module';
  var DEFAULT_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Model/iPhone15,3 phh_ios_version/8.35.0 phh_ios_build/202612071710 pversion/0';
  var DEFAULT_CRON = '0 8 * * *';

  var inRequest = typeof $request !== 'undefined' && $request !== null;
  var finished = false;

  function finish(result) {
    if (finished) return;
    finished = true;
    if (typeof $done === 'function') $done(result || {});
  }
  function log(text) {
    try { console.log('[' + TITLE + '] ' + text); } catch (_) {}
  }
  function errText(e) {
    return (e && (e.message || e.error)) || String(e || '未知错误');
  }
  function cfgError(text) {
    var e = new Error(text);
    e.isConfig = true;
    return e;
  }

  /* ---------- 参数 ---------- */

  // 模块参数默认值是「填写…」占位文案，未真正填写时视同留空；- 也表示未填写。
  function real(value) {
    var v = String(value == null ? '' : value).trim();
    if (!v || v === '-' || v === '""') return '';
    if (/^填写/.test(v)) return '';
    return v;
  }
  function bool(value, name, fallback) {
    var v = real(value);
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (!v) return fallback;
    throw cfgError(name + '仅支持 true 或 false');
  }
  function validCron(expr) {
    var parts = String(expr || '').split(' ');
    if (parts.length !== 5 && parts.length !== 6) return false;
    for (var i = 0; i < parts.length; i++) {
      if (!/^[0-9A-Za-z*\/,?-]+$/.test(parts[i])) return false;
    }
    return true;
  }
  function parseArgs() {
    var raw = String(typeof $argument === 'string' ? $argument : '');
    var p = raw.split('|');
    var mode = String(p[0] || '').trim();
    if (mode !== 'cron' && mode !== 'capture') {
      throw cfgError('脚本入口无效，请重新安装本模块');
    }
    if (p.length < 6) throw cfgError('模块参数不完整，请检查模块参数');
    var cron = real(p[3]).replace(/\s+/g, ' ') || DEFAULT_CRON;
    if (mode === 'cron' && !validCron(cron)) {
      throw cfgError('打卡执行时间须为 5 段或 6 段 Cron，例如 0 8 * * *');
    }
    return {
      mode: mode,
      auto: bool(p[1], '开启自动打卡', true),
      capture: bool(p[2], '开启Token抓取', true),
      cron: cron,
      notifyFail: bool(p[4], '开启失败通知', true),
      // 手动值放最后并用 | 连接，避免 Cookie 中罕见字符把参数切碎。
      manual: real(p.slice(5).join('|'))
    };
  }

  /* ---------- 存储 ---------- */

  function loadState() {
    try {
      var raw = $persistentStore.read(STATE_KEY);
      var obj = raw ? JSON.parse(raw) : null;
      return obj && typeof obj === 'object' ? obj : {};
    } catch (_) {
      return {};
    }
  }
  function saveState(state) {
    try {
      return $persistentStore.write(JSON.stringify(state), STATE_KEY) === true;
    } catch (_) {
      return false;
    }
  }
  function copyMap(src) {
    var out = {};
    if (!src || typeof src !== 'object') return out;
    Object.keys(src).forEach(function (k) { out[k] = String(src[k] == null ? '' : src[k]); });
    return out;
  }
  function mergeCookies(dst, src) {
    var changed = false;
    Object.keys(src || {}).forEach(function (key) {
      var val = String(src[key] == null ? '' : src[key]);
      if (!val) return;
      if (String(dst[key] == null ? '' : dst[key]) !== val) {
        dst[key] = val;
        changed = true;
      }
    });
    return changed;
  }

  /* ---------- 通用工具 ---------- */

  function notify(subtitle, body) {
    try { $notification.post(TITLE, subtitle || '', body || ''); } catch (_) {}
  }
  function notifyFail(cfg, subtitle, body) {
    if (cfg && cfg.notifyFail) notify(subtitle, body);
  }
  function dayCN() {
    return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  }
  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }
  function num(value, fallback) {
    var n = Number(value);
    return isFinite(n) ? n : fallback;
  }
  function header(headers, name) {
    if (!headers || typeof headers !== 'object') return '';
    var target = String(name).toLowerCase();
    if (Object.prototype.toString.call(headers) === '[object Array]') {
      return headers.filter(function (h) { return h && String(h.field).toLowerCase() === target; })
        .map(function (h) { return String(h.value == null ? '' : h.value); }).join('; ');
    }
    var keys = Object.keys(headers);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === target) {
        var v = headers[keys[i]];
        return Object.prototype.toString.call(v) === '[object Array]' ? v.join('; ') : String(v == null ? '' : v);
      }
    }
    return '';
  }
  function parseCookie(raw) {
    var map = {};
    String(raw == null ? '' : raw).split(';').forEach(function (part) {
      var idx = part.indexOf('=');
      if (idx <= 0) return;
      var key = part.slice(0, idx).trim();
      var val = part.slice(idx + 1).trim();
      if (!key || !/^[A-Za-z0-9_.\-]+$/.test(key)) return;
      if (/[\r\n\x00]/.test(val) || val.length > 4096) return;
      map[key] = val;
    });
    return map;
  }
  function cookieLine(map) {
    return Object.keys(map || {}).filter(function (k) {
      return map[k] !== undefined && map[k] !== null && map[k] !== '';
    }).map(function (k) { return k + '=' + map[k]; }).join('; ');
  }

  /* ---------- 抓取登录凭证（http-request） ---------- */

  function capture(cfg) {
    if (!cfg || !cfg.capture) return;
    var req = $request || {};
    var url = String(req.url || '');
    // 忽略本脚本自己发出的查询/打卡请求，避免循环抓取。
    if (!url || /\/proxy\/api\//i.test(url)) return;

    var headers = req.headers || {};
    var isApiHost = /^https?:\/\/api\.pinduoduo\.com\//i.test(url);
    var bucketName = isApiHost ? 'apiCookies' : 'cookies';
    var st = loadState();
    if (!st[bucketName] || typeof st[bucketName] !== 'object') st[bucketName] = {};
    if (!st.cookies || typeof st.cookies !== 'object') st.cookies = {};

    var oldToken = String(st.token || '');
    var dirty = false;

    var cookieRaw = header(headers, 'cookie');
    if (cookieRaw.length > 0 && cookieRaw.length <= 16384) {
      var parsed = parseCookie(cookieRaw);
      if (Object.keys(parsed).length && mergeCookies(st[bucketName], parsed)) dirty = true;
    }

    var web = st.cookies || {};
    var hdrToken = header(headers, 'accesstoken').trim();
    if (hdrToken && hdrToken.length >= 8 && !/[\r\n\x00]/.test(hdrToken)) {
      if (hdrToken !== oldToken) {
        st.token = hdrToken;
        st.cookies = web;
        st.cookies.PDDAccessToken = hdrToken;
        dirty = true;
      }
    } else if (!oldToken && web.PDDAccessToken) {
      st.token = web.PDDAccessToken;
      dirty = true;
    }

    var uidMatch = url.match(/[?&]pdduid=(\d+)/);
    var uidCandidate = (uidMatch && uidMatch[1] !== '0' ? uidMatch[1] : '') ||
      (web.pdd_user_id && web.pdd_user_id !== '0' ? web.pdd_user_id : '');
    if (uidCandidate && uidCandidate !== '0' && uidCandidate !== st.uid) {
      st.uid = uidCandidate;
      dirty = true;
    }
    if (web.pdd_user_uin && web.pdd_user_uin !== st.uin) {
      st.uin = web.pdd_user_uin;
      dirty = true;
    }

    var anti = header(headers, 'anti-token').trim();
    if (anti && anti.length >= 20 && anti.length <= 16384 && !/[\r\n\x00]/.test(anti) && anti !== st.antiToken) {
      st.antiToken = anti;
      dirty = true;
    }

    var ua = header(headers, 'user-agent').trim();
    if (ua && !isApiHost && /iPhone|iPad|Android/i.test(ua) && ua.length <= 1024 && !/[\r\n\x00]/.test(ua) && ua !== st.ua) {
      st.ua = ua;
      dirty = true;
    }

    var referer = header(headers, 'referer').trim();
    if (referer && /xbrand_points_landing|tandy_vase/i.test(referer) && referer.length <= 2048 &&
        !/[\r\n\x00]/.test(referer) && referer !== st.pageUrl) {
      st.pageUrl = referer;
      dirty = true;
    }

    var tokenChanged = !!(st.token && st.token !== oldToken);
    if (dirty) {
      st.updatedAt = Date.now();
      if (tokenChanged) {
        // 换了账号/重新登录后，今日的跳过标记失效。
        st.lastRunDate = '';
        st.lastResult = '';
      }
      saveState(st);
      if (tokenChanged) {
        log('Token 已' + (oldToken ? '更新' : '获取') + '，Cookie 项数=' + Object.keys(st.cookies || {}).length +
          '，anti-token=' + (st.antiToken ? '有' : '无'));
        if (!oldToken) notify('Token 获取成功', '登录凭证已保存，将按设定时间自动打卡');
        else notify('Token 已更新', '已捕获新的登录凭证');
      }
    }
  }

  /* ---------- 打卡请求 ---------- */

  function parseManual(manual) {
    if (!manual) return null;
    if (/[\r\n\x00]/.test(manual) || manual.length > 16384) {
      throw cfgError('手动填写的 Token 格式无效，请填写单行内容');
    }
    var looksCookie = manual.indexOf(';') >= 0 || /PDDAccessToken=/i.test(manual) || /(?:^|&)pdd_user_id=/i.test(manual);
    if (looksCookie) {
      var cookies = parseCookie(manual.replace(/^cookie\s*:\s*/i, ''));
      var token = cookies.PDDAccessToken || '';
      if (!token) throw cfgError('手动填写的 Cookie 中缺少 PDDAccessToken');
      return { cookies: cookies, token: token };
    }
    if (manual.length < 8 || /\s/.test(manual)) throw cfgError('手动填写的 Token 格式无效');
    return { cookies: {}, token: manual };
  }

  // 基于已保存的凭证，叠加手动 Token/Cookie，得到本次请求用的临时状态。
  function authState(st, cfg) {
    var a = {
      cookies: copyMap(st.cookies),
      token: String(st.token || ''),
      uid: String(st.uid || ''),
      uin: String(st.uin || ''),
      antiToken: String(st.antiToken || ''),
      ua: String(st.ua || ''),
      pageUrl: String(st.pageUrl || '')
    };
    var manual = parseManual(cfg.manual);
    if (manual) {
      if (manual.cookies && Object.keys(manual.cookies).length) {
        mergeCookies(a.cookies, manual.cookies);
        if (manual.cookies.PDDAccessToken) a.token = manual.cookies.PDDAccessToken;
        if (manual.cookies.pdd_user_id && manual.cookies.pdd_user_id !== '0') a.uid = manual.cookies.pdd_user_id;
        if (manual.cookies.pdd_user_uin) a.uin = manual.cookies.pdd_user_uin;
      }
      if (manual.token && manual.token.length >= 8) a.token = manual.token;
    }
    return a;
  }

  function buildCookie(a) {
    var map = copyMap(a.cookies);
    if (a.token) map.PDDAccessToken = a.token;
    if (a.uid) map.pdd_user_id = a.uid;
    if (a.uin) map.pdd_user_uin = a.uin;
    return cookieLine(map);
  }

  function post(a, path, payload) {
    var url = API_BASE + path + (path.indexOf('?') >= 0 ? '&' : '?') +
      'pdduid=' + encodeURIComponent(a.uid || '0');
    var headers = {
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh-Hans;q=0.9',
      'Content-Type': 'application/json;charset=UTF-8',
      'Origin': 'https://m.pinduoduo.net',
      'Referer': a.pageUrl || DEFAULT_PAGE,
      'User-Agent': a.ua || DEFAULT_UA,
      'Cookie': buildCookie(a),
      'p-mode': '1'
    };
    if (a.antiToken) headers['anti-token'] = a.antiToken;
    return new Promise(function (resolve, reject) {
      $httpClient.post({
        url: url,
        headers: headers,
        body: JSON.stringify(payload || {}),
        timeout: 20,
        'auto-cookie': false,
        'auto-redirect': false
      }, function (err, resp, data) {
        if (err) {
          reject(new Error(String(err)));
          return;
        }
        var body = data == null ? '' : String(data);
        var json = null;
        try { json = JSON.parse(body); } catch (_) { json = null; }
        resolve({ status: resp ? resp.status : 0, body: body, json: json });
      });
    });
  }

  function respCode(json) {
    if (!json || typeof json !== 'object') return null;
    if (json.error_code !== undefined && json.error_code !== null) return num(json.error_code, null);
    if (json.errorCode !== undefined && json.errorCode !== null) return num(json.errorCode, null);
    return null;
  }
  function respMsg(json) {
    if (!json || typeof json !== 'object') return '';
    return String(json.error_msg || json.errorMsg || json.message || json.toast || '');
  }
  function isAuthFail(json) {
    var code = respCode(json);
    return code === 40001 || code === 40003 || code === 43058;
  }
  function isRisk(json) {
    var code = respCode(json);
    var msg = respMsg(json);
    return code === 54001 || code === 54002 || code === 54003 || code === 43042 || code === 10018 ||
      /风控|验证|拦截|频繁|异常|anti/i.test(msg);
  }

  function analyzeIndex(json) {
    var root = (json && (json.result || json.data)) || {};
    var signIn = root.signIn || root.sign_in || {};
    var rawList = signIn.sevenSignItemList || signIn.seven_sign_item_list || [];
    var list = Object.prototype.toString.call(rawList) === '[object Array]' ? rawList : [];
    var btn = signIn.signBtnStatus !== undefined ? num(signIn.signBtnStatus, -1) : num(signIn.sign_btn_status, -1);
    var today = null;
    var i, it;
    for (i = 0; i < list.length; i++) {
      it = list[i];
      if (it && (it.todayItem === true || it.today_item === true)) { today = it; break; }
    }
    if (!today) {
      for (i = 0; i < list.length; i++) {
        it = list[i];
        if (it && (num(it.status, -1) === 0 || num(it.status, -1) === 3)) { today = it; break; }
      }
    }
    var status = today ? num(today.status, -1) : -1;
    var isDraw = !!(today && (today.isDraw === true || today.is_draw === true));
    var state = 'unknown';
    if (isDraw) state = 'draw';
    else if (today && status === 0) state = 'can';
    else if (today && (status === 1 || status === 3)) state = 'signed';
    else if (!today && btn === 0) state = 'can';
    else if (!today && btn > 0) state = 'signed';
    else if (status === 4) state = 'notSign';
    var daysRaw = signIn.signInStatus !== undefined ? signIn.signInStatus : signIn.sign_in_status;
    var days = daysRaw !== undefined && daysRaw !== null && daysRaw !== '' && isFinite(Number(daysRaw)) ? Number(daysRaw) : null;
    var pointRaw = root.point !== undefined ? root.point : root.userPoint;
    var point = pointRaw !== undefined && pointRaw !== null && pointRaw !== '' && isFinite(Number(pointRaw)) ? Number(pointRaw) : null;
    return {
      state: state,
      status: status,
      btn: btn,
      isDraw: isDraw,
      days: days,
      point: point,
      hasSignModule: !!(root.signIn || root.sign_in)
    };
  }
  function summary(info) {
    var parts = [];
    if (info && info.point !== null && info.point !== undefined) parts.push('积分：' + info.point);
    if (info && info.days !== null && info.days !== undefined) parts.push('连续打卡：' + info.days + ' 天');
    return parts.join('\n');
  }
  function withSummary(text, info) {
    var extra = summary(info);
    if (!extra) return text;
    return text ? text + '\n' + extra : extra;
  }

  /* ---------- 定时打卡 ---------- */

  function runCron(cfg) {
    var st = loadState();
    var today = dayCN();

    // 每个北京时间自然日成功打卡一次后，重复调度静默跳过。
    if (st.lastRunDate === today && st.lastResult === 'signed') {
      log('今日已成功打卡，跳过重复调度');
      return Promise.resolve();
    }

    var a;
    try {
      a = authState(st, cfg);
    } catch (e) {
      notifyFail(cfg, '配置错误', errText(e));
      return Promise.resolve();
    }
    if (!a.token && !a.uid) {
      notifyFail(cfg, '未获取到 Token', '请先打开拼多多 App → 百亿补贴会员页（打卡页）一次，脚本会自动抓取登录凭证');
      return Promise.resolve();
    }
    if (!a.token || !a.uid) {
      notifyFail(cfg, 'Token 不完整', '缺少 ' + (!a.token ? 'PDDAccessToken' : 'pdd_user_id') +
        '，请打开拼多多百亿补贴会员页一次，或手动填写完整 Token/Cookie');
      return Promise.resolve();
    }
    log('开始打卡：uid=' + a.uid + '，token 长度=' + a.token.length + '，anti-token=' + (a.antiToken ? '有' : '无'));

    return post(a, '/brand-burberry/bybt_point/index', { access_from: 'home', isPostRisk: true }).then(function (indexRes) {
      log('index HTTP=' + indexRes.status + ' body=' + String(indexRes.body || '').slice(0, 200));

      if (isAuthFail(indexRes.json)) {
        notifyFail(cfg, '登录凭证已失效', '请打开拼多多 App → 百亿补贴会员页一次，自动抓取新 Token；或手动填写 Token');
        return;
      }
      if (!indexRes.json || indexRes.json.success === false) {
        var msg = respMsg(indexRes.json) || ('HTTP ' + indexRes.status);
        var code = respCode(indexRes.json);
        notifyFail(cfg, isRisk(indexRes.json) ? '打卡被风控' : '查询状态失败',
          (code !== null ? '错误码：' + code + '\n' : '') + msg);
        return;
      }

      var before = analyzeIndex(indexRes.json);
      log('状态=' + before.state + '，btn=' + before.btn + '，今日status=' + before.status +
        '，积分=' + before.point + '，连续=' + before.days);

      function persist(result) {
        var cur = loadState();
        cur.lastRunDate = today;
        cur.lastResult = result;
        cur.lastRunAt = Date.now();
        saveState(cur);
      }

      if (before.state === 'signed') {
        notify('今日已打卡', summary(before) || '明日可继续打卡');
        persist('signed');
        return;
      }
      if (before.state === 'draw') {
        notify('今日为打卡抽奖日', withSummary('已跳过，不自动抽奖', before));
        persist('draw');
        return;
      }
      if (before.state !== 'can') {
        notifyFail(cfg, '今日暂不可打卡',
          withSummary(before.hasSignModule ? '未返回可打卡状态' : '页面未返回打卡模块', before));
        persist('unknown');
        return;
      }

      return post(a, '/brand-burberry/bybt_point/manual_sign', { is_draw: false, isPostRisk: true }).then(function (signRes) {
        log('manual_sign HTTP=' + signRes.status + ' body=' + String(signRes.body || '').slice(0, 200));

        if (isAuthFail(signRes.json)) {
          notifyFail(cfg, '登录凭证已失效', '请打开拼多多 App → 百亿补贴会员页一次，自动抓取新 Token；或手动填写 Token');
          return;
        }
        if (!signRes.json || signRes.json.success === false) {
          var signMsg = respMsg(signRes.json) || ('HTTP ' + signRes.status);
          var signCode = respCode(signRes.json);
          if (/已打卡|已签到|已签|重复/.test(signMsg)) {
            notify('今日已打卡', withSummary(signMsg, before));
            persist('signed');
            return;
          }
          notifyFail(cfg, isRisk(signRes.json) ? '打卡被风控' : '打卡失败',
            (signCode !== null ? '错误码：' + signCode + '\n' : '') + signMsg);
          return;
        }

        var signResult = (signRes.json && (signRes.json.result || {})) || {};
        var toast = String(signResult.toast || signRes.json.toast || '').trim();

        return sleep(1000).then(function () {
          return post(a, '/brand-burberry/bybt_point/index', { access_from: 'home', isPostRisk: true }).then(function (again) {
            if (again.json && again.json.success !== false && !isAuthFail(again.json)) {
              return analyzeIndex(again.json);
            }
            return null;
          }, function (e) {
            log('复查失败：' + errText(e));
            return null;
          });
        }).then(function (after) {
          var finalInfo = after || before;
          var lines = [];
          if (toast) lines.push(toast);
          if (finalInfo.point !== null && before.point !== null && finalInfo.point !== before.point) {
            var delta = finalInfo.point - before.point;
            lines.push('积分：' + before.point + ' → ' + finalInfo.point + '（+' + delta + '）');
          } else if (finalInfo.point !== null) {
            lines.push('积分：' + finalInfo.point);
          }
          if (finalInfo.days !== null && finalInfo.days !== undefined) lines.push('连续打卡：' + finalInfo.days + ' 天');
          notify('打卡成功', lines.join('\n') || '打卡完成');
          persist('signed');
        });
      });
    });
  }

  /* ---------- 入口 ---------- */

  var cfg = null;
  var cfgErr = null;
  try {
    cfg = parseArgs();
  } catch (e) {
    cfgErr = e;
  }

  if (inRequest) {
    // http-request 脚本无论成功失败都必须放行请求。
    try {
      if (cfg) capture(cfg);
      else log('参数错误，跳过抓取：' + errText(cfgErr));
    } catch (e) {
      log('抓取异常：' + errText(e));
    }
    finish({});
  } else {
    if (cfgErr) {
      log('参数错误：' + errText(cfgErr));
      notifyFail({ notifyFail: true }, '模块参数错误', errText(cfgErr));
      finish({});
    } else if (!cfg.auto) {
      log('已关闭自动打卡，本次不执行');
      finish({});
    } else {
      runCron(cfg).then(function () {
        finish({});
      }, function (e) {
        log('定时任务异常：' + errText(e));
        notifyFail(cfg, '打卡异常', errText(e));
        finish({});
      });
    }
  }
})();
