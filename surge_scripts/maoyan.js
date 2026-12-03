/* 猫眼票房与影讯 v1.0.2 | 公开 GET 数据，开售提醒与购票直达，不执行下单。 */
(function () {
  'use strict';
  const VERSION = 'v1.0.2';
  const PREFIX = 'maoyan.info.v1.';
  const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile Safari/604.1';
  const BRAND = '猫眼';
  const ROOT_HOST = 'maoyan.com';
  const MOBILE_HOST = 'm.maoyan.com';
  const BOX_HOST = 'piaofang.maoyan.com';
  const BOX_URL = 'https://' + BOX_HOST + '/dashboard-ajax/movie?orderType=0';
  const HOT_BASE = 'https://' + MOBILE_HOST + '/ajax/movieOnInfoList?ci=';
  const COMING_BASE = 'https://' + MOBILE_HOST + '/ajax/comingList?ci=';
  function allowedTicketUrl(text) {
    if (typeof text !== 'string' || !/^https:\/\//i.test(text) || /\s/.test(text) || /[|\\\x00-\x1f]/.test(text)) return false;
    const authority = text.slice(8).split(/[/?#]/, 1)[0].toLowerCase();
    if (!authority || authority.indexOf('@') >= 0) return false;
    const host = authority.replace(/:443$/, '');
    return host === ROOT_HOST || host.slice(-(ROOT_HOST.length + 1)) === '.' + ROOT_HOST;
  }
  let finished = false;
  function done(value) { if (!finished) { finished = true; $done(value || {}); } }
  function clean(x, n) { return String(x == null ? '' : x).replace(/[\r\n\t\x00-\x1f]/g, ' ').trim().slice(0, n || 70); }
  function read(key) { try { const s = $persistentStore.read(key); return s ? JSON.parse(s) : null; } catch (_) { return null; } }
  function write(key, value) { try { return $persistentStore.write(JSON.stringify(value), key) === true; } catch (_) { return false; } }
  function args(text) {
    const out = Object.create(null);
    String(text || '').split('|').forEach(function (part) {
      const i = part.indexOf('=');
      if (i > 0) { const key = part.slice(0, i).trim(); if (Object.prototype.hasOwnProperty.call(out, key)) throw new Error('参数重复'); out[key] = part.slice(i + 1).trim(); }
    });
    const allowed = ['mode', 'city_id', 'top', 'ticket_name', 'sale_time', 'ticket_url', 'lead_minutes', 'reminder', 'auto_ticket'];
    Object.keys(out).forEach(function (k) { if (allowed.indexOf(k) < 0) throw new Error('未知参数：' + clean(k)); });
    return out;
  }
  function bool(x, fallback) { if (x == null || x === '') return fallback; if (x === 'true') return true; if (x === 'false') return false; throw new Error('开关请填写 true 或 false'); }
  function integer(x, fallback, min, max) { if (x == null || x === '') return fallback; if (!/^\d+$/.test(x)) throw new Error('数字参数格式错误'); const v = Number(x); if (!Number.isSafeInteger(v) || v < min || v > max) throw new Error('数字参数超出范围'); return v; }
  function clock(t) { const d = new Date(t + 8 * 3600000); return d.toISOString().slice(11, 16); }
  function dateText(t) { return new Date(t + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ') + ' 北京时间'; }
  function compact(n) { if (n == null || n === '') return '未知'; const v = Number(n); if (!Number.isFinite(v) || v < 0) return '未知'; return v >= 10000 ? (v / 10000).toFixed(1).replace(/\.0$/, '') + '万' : String(Math.round(v)); }
  function unit(o) { return o && o.num != null && o.unit != null ? clean(o.num, 20) + clean(o.unit, 8) : ''; }
  function timeValue(text) {
    if (!text || text === '-') return null;
    let s = String(text).trim().replace(' ', 'T');
    if (!/[Zz]|[+-]\d\d:\d\d$/.test(s)) s += '+08:00';
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?\+08:00$/.exec(s);
    if (!m) throw new Error('sale_time 请使用 YYYY-MM-DD HH:mm[:ss]（北京时间）');
    const parts = m.slice(1).map(function (x) { return Number(x || 0); });
    const local = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]));
    if (local.getUTCFullYear() !== parts[0] || local.getUTCMonth() + 1 !== parts[1] || local.getUTCDate() !== parts[2] || local.getUTCHours() !== parts[3] || local.getUTCMinutes() !== parts[4] || local.getUTCSeconds() !== parts[5]) throw new Error('sale_time 不是有效日期');
    return local.getTime() - 8 * 3600000;
  }
  function ticketUrl(text) {
    if (!text || text === '-') return '';
    if (text.length > 2048 || !allowedTicketUrl(text)) throw new Error('购票链接请使用猫眼官方 HTTPS 地址');
    return text;
  }
  function request(url) {
    return new Promise(function (resolve, reject) {
      $httpClient.get({url: url, timeout: 10, headers: {'User-Agent': UA, 'Accept': 'application/json'}, 'auto-cookie': false}, function (error, response, body) {
        if (error) { reject(new Error('网络请求失败')); return; }
        const status = Number(response && (response.status || response.statusCode));
        if (status !== 200) { reject(new Error('数据源 HTTP ' + (status || '异常'))); return; }
        try { const d = JSON.parse(String(body)); if (!d || typeof d !== 'object') throw new Error(); resolve(d); } catch (_) { reject(new Error('数据源不是有效 JSON')); }
      });
    });
  }
  function parse(mode, d) {
    if (mode === 'box') {
      const ml = d.movieList;
      if (!ml || !Array.isArray(ml.list) || !ml.nationBoxInfo) throw new Error('票房数据结构变化');
      const rows = ml.list.filter(function (m) { return m && m.movieInfo && m.movieInfo.movieName; }).slice(0, 30).map(function (m) {
        return {name: clean(m.movieInfo.movieName), box: unit(m.boxSplitUnit) || (Number.isFinite(Number(m.box)) ? (Number(m.box) / 1000000).toFixed(2) + '万' : '未知'), rate: clean(m.boxRate), sum: clean(m.sumBoxDesc)};
      });
      if (!rows.length) throw new Error('票房数据为空');
      const sourceAt = Number(ml.updateInfo && ml.updateInfo.updateTimestamp);
      return {rows: rows, total: unit(ml.nationBoxInfo.nationBoxSplitUnit) || '未知', sourceAt: Number.isFinite(sourceAt) && sourceAt > 0 ? sourceAt : Date.now()};
    }
    const source = mode === 'hot' ? d.movieList : d.coming;
    if (!Array.isArray(source)) throw new Error('影讯数据结构变化');
    const rows = source.filter(function (m) { return m && typeof m.nm === 'string' && m.nm.trim(); }).slice(0, 30).map(function (m) {
      const score = Number(m.sc);
      return {name: clean(m.nm), date: clean(m.rt, 20), score: score > 0 && score <= 10 ? score.toFixed(1) : '未开分', wish: compact(m.wish), info: clean(m.showInfo, 80)};
    });
    if (!rows.length) throw new Error('影讯数据为空');
    return {rows: rows, sourceAt: Date.now()};
  }
  async function dataPanel(mode, a) {
    let city = null;
    if (a.city_id && a.city_id !== '-') city = integer(a.city_id, 1, 1, 99999);
    else if (mode !== 'box') throw new Error('请先在模块参数中填写城市编号（city_id）');
    const top = integer(a.top, 5, 1, 10);
    const spec = {
      box: {title: BRAND + '实时票房', url: BOX_URL, ttl: 60000},
      hot: {title: BRAND + '正在热映', url: HOT_BASE + city, ttl: 300000},
      coming: {title: BRAND + '即将上映', url: COMING_BASE + city + '&token=&limit=10', ttl: 900000}
    }[mode];
    const key = PREFIX + mode + '.' + (mode === 'box' ? 'all' : city), now = Date.now();
    let cached = read(key), payload = null, note = '', stale = false;
    if (cached && (!cached.data || !Array.isArray(cached.data.rows) || !cached.data.rows.length || !Number.isFinite(cached.at) || cached.at > now)) cached = null;
    if (cached && now - cached.at < spec.ttl && (typeof $trigger === 'undefined' || $trigger !== 'button')) {
      payload = cached.data; note = '缓存 ' + clock(cached.at);
    } else {
      try {
        payload = parse(mode, await request(spec.url));
        if (!write(key, {at: now, data: payload})) note = '缓存写入失败';
      } catch (e) {
        if (!cached || now - cached.at > 86400000) throw e;
        payload = cached.data; note = clean(e.message) + '；旧缓存 ' + dateText(cached.at); stale = true;
      }
    }
    const lines = [];
    if (mode === 'box') lines.push('实时大盘 ' + payload.total);
    else lines.push('城市 ID ' + city + ' · 仅显示接口首批前 ' + Math.min(top, payload.rows.length) + ' 部');
    payload.rows.slice(0, top).forEach(function (m, i) {
      lines.push((i + 1) + '. ' + m.name);
      if (mode === 'box') lines.push('今日 ' + m.box + ' · 占比 ' + m.rate + ' · 累计 ' + m.sum);
      else if (mode === 'hot') lines.push('评分 ' + m.score + ' · ' + (m.info || m.date));
      else lines.push((m.date || '日期待定') + ' · 想看 ' + m.wish);
    });
    lines.push(note || ('更新 ' + clock(payload.sourceAt) + ' · 北京时间'));
    const result = {title: spec.title, content: lines.join('\n'), style: stale ? 'alert' : 'info'};
    done(result);
  }
  function fingerprint(s) { let n = 2166136261; for (let i = 0; i < s.length; i++) { n ^= s.charCodeAt(i); n = Math.imul(n, 16777619); } return (n >>> 0).toString(16); }
  function ticket(mode, a) {
    const enabled = bool(a.reminder, false), auto = bool(a.auto_ticket, false);
    const lead = integer(a.lead_minutes, 20, 0, 1440), name = !a.ticket_name || a.ticket_name === '-' ? '未填写活动' : clean(a.ticket_name);
    if (name.indexOf('|') >= 0) throw new Error('ticket_name 不可包含分隔符');
    const sale = timeValue(a.sale_time), url = ticketUrl(a.ticket_url), now = Date.now();
    const lines = [name];
    lines.push(enabled ? '开售提醒：开启' : '开售提醒：关闭');
    if (sale != null) {
      const minutes = Math.ceil((sale - now) / 60000);
      lines.push('开售 ' + dateText(sale));
      lines.push(minutes > 0 ? '距离开售约 ' + minutes + ' 分钟' : (now - sale < 600000 ? '已到你填写的开售时间' : '填写的开售时间已过'));
    } else lines.push('请填写 sale_time 与 ticket_url');
    lines.push(url ? '点本面板刷新按钮发送购票直达通知' : '购票链接：未填写');
    lines.push(auto ? 'auto_ticket=true：自动下单未接入，不执行购票' : '自动下单：未接入（开关默认关闭）');
    let style = auto ? 'alert' : 'info';
    if (enabled && (sale == null || !url)) { lines.push('提醒未就绪：开售时间和官方链接均必填'); style = 'alert'; }
    if (mode === 'remind' && enabled && sale != null && url) {
      const signature = fingerprint([name, sale, url, lead].join('|'));
      const key = PREFIX + 'reminder.state';
      const old = read(key);
      const state = old && old.signature === signature ? old : {signature: signature};
      let stage = '', body = '';
      if (now >= sale && now < sale + 1200000 && !state.openSentAt) { stage = 'openSentAt'; body = '已到你填写的开售时间，请点击前往购票。'; }
      else if (lead > 0 && now >= sale - lead * 60000 && now < sale && !state.leadSentAt) { stage = 'leadSentAt'; body = '距离你填写的开售时间约 ' + Math.max(1, Math.ceil((sale - now) / 60000)) + ' 分钟。'; }
      if (stage) {
        state[stage] = now;
        if (!write(key, state)) { console.log('猫眼提醒：去重记录写入失败，未发送通知'); done({reminder: 'storage-error'}); return; }
        try { $notification.post('猫眼开售提醒', name, body + '\n不查询余票、不自动下单或支付。', {action: 'open-url', url: url}); }
        catch (_) { delete state[stage]; write(key, state); throw new Error('系统通知发送失败'); }
        done({reminder: stage === 'openSentAt' ? 'sale-time' : 'advance', autoOrder: false}); return;
      }
    }
    if (mode === 'remind') { done({reminder: enabled ? 'idle' : 'disabled', autoOrder: false}); return; }
    const result = {title: '猫眼开售与购票', content: lines.join('\n'), style: style};
    if (url && typeof $trigger !== 'undefined' && $trigger === 'button') {
      $notification.post('猫眼购票入口', name, '点击本通知打开你填写的官方购票链接。', {action: 'open-url', url: url});
    }
    done(result);
  }
  async function main() {
    const a = args(typeof $argument === 'string' ? $argument : '');
    const panelNames = {'票房': 'box', '热映': 'hot', '待映': 'coming', '开售提醒': 'ticket'};
    const panelMode = typeof $input !== 'undefined' && $input && $input.purpose === 'panel' ? panelNames[$input.panelName] : '';
    const mode = panelMode || a.mode || 'box';
    if (mode === 'ticket' || mode === 'remind') ticket(mode, a);
    else if (['box', 'hot', 'coming'].indexOf(mode) >= 0) await dataPanel(mode, a);
    else throw new Error('未知运行模式');
  }
  main().catch(function (e) { done({title: '猫眼票房与影讯', content: clean(e && e.message ? e.message : '执行异常') + '\n' + VERSION, style: 'error'}); });
})();
