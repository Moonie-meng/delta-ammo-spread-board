'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { beijingIso } = require('./time');
const { HttpError } = require('./errors');
const { DATASET_KEYS, buildLeaderboard, getItemSeries, getDailyExport, getOverview } = require('./leaderboard');
const { importCsvToDb, buildLeaderboardCsv, buildDailyCsv } = require('./csv');
const { getWeaponsForAmmo, getAmmoWeaponsCatalog } = require('./ammo-weapons');
const { buildStrategy } = require('./strategy');
const { createIntraday } = require('./intraday');
const { createSixHourForecast } = require('./six-hour');

const MAX_CSV_BYTES = 8 * 1024 * 1024;

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/strategy': ['strategy.html', 'text/html; charset=utf-8'],
  '/strategy.js': ['strategy.js', 'text/javascript; charset=utf-8'],
  '/intraday.js': ['intraday.js', 'text/javascript; charset=utf-8'],
  '/strategy.css': ['strategy.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};

function baseHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'",
    ...extra,
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, baseHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  }));
  res.end(body);
}

function sendBuffer(res, status, body, headers = {}) {
  res.writeHead(status, baseHeaders({
    'Content-Length': body.length,
    ...headers,
  }));
  res.end(body);
}

function attachmentDisposition(asciiName, chineseName) {
  return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(chineseName)}`;
}

function readRawBody(req, limit = MAX_CSV_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;
    req.on('data', (chunk) => {
      if (rejected) return;
      size += chunk.length;
      if (size > limit) {
        rejected = true;
        chunks.length = 0;
        reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', `请求体过大，最大允许 ${Math.round(limit / 1024 / 1024)} MB`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!rejected) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!rejected) reject(err);
    });
  });
}

function timingSafeEqualText(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isLocalRequest(req) {
  if (req.headers['x-forwarded-for'] || req.headers['x-real-ip']) return false;
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function assertCollectAllowed(req, config) {
  if (config.adminToken) {
    const provided = req.headers['x-admin-token'];
    if (!provided || !timingSafeEqualText(provided, config.adminToken)) {
      throw new HttpError(403, 'FORBIDDEN', '手动采集需要正确的 X-Admin-Token 管理令牌');
    }
    return;
  }
  if (!isLocalRequest(req)) {
    throw new HttpError(403, 'FORBIDDEN', '手动采集默认仅允许本机访问；部署到公网时请配置 ADMIN_TOKEN');
  }
}

function paramsFromUrl(url, defaultDataset = 'snapshot') {
  const sp = url.searchParams;
  const read = (key) => {
    const v = sp.get(key);
    return v === null ? undefined : v;
  };
  return {
    dataset: read('dataset') || defaultDataset,
    start: read('start') || undefined,
    end: read('end') || undefined,
    sort: read('sort') || undefined,
    tax: read('tax') || undefined,
    q: read('q') || undefined,
    caliber: read('caliber') || undefined,
    grade: read('grade') || undefined,
  };
}

function authTokenFor(sitePassword) {
  return crypto.createHmac('sha256', sitePassword).update('ammo-board-site-auth-v1').digest('hex');
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function isRequestAuthed(req, sitePassword) {
  if (!sitePassword) return true;
  const expected = authTokenFor(sitePassword);
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.ammo_auth && timingSafeEqualText(cookies.ammo_auth, expected)) return true;
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(auth.slice(6).trim(), 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      const pw = colon >= 0 ? decoded.slice(colon + 1) : decoded;
      return timingSafeEqualText(pw, sitePassword);
    } catch {
      return false;
    }
  }
  return false;
}

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function isSecureRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function renderLoginPage({ error = '' } = {}) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex,nofollow">
<title>访问验证 · 三角洲行动子弹价差榜</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    background: #101c25; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; color: #1d2a33; }
  .card { width: 100%; max-width: 380px; background: #fbf9f5; border-radius: 18px; padding: 28px 26px 24px;
    box-shadow: 0 18px 48px rgba(0,0,0,.28); border: 1px solid #e9e2d5; }
  .eyebrow { font-size: 11px; letter-spacing: 1.4px; font-weight: 700; color: #b46428; margin-bottom: 8px; }
  h1 { margin: 0 0 8px; font-size: 20px; color: #14222d; }
  p.sub { margin: 0 0 20px; font-size: 13px; color: #6b757c; line-height: 1.6; }
  label { display: block; font-size: 13px; font-weight: 700; margin-bottom: 7px; color: #2c3a45; }
  input { width: 100%; height: 44px; padding: 0 13px; border-radius: 10px; border: 1px solid #d5cec2; font-size: 16px;
    background: #fff; outline: none; margin-bottom: 14px; }
  input:focus { border-color: #c96a2b; box-shadow: 0 0 0 3px rgba(201,106,43,.15); }
  button { width: 100%; height: 45px; border: 0; border-radius: 10px; background: #c96a2b; color: #fff; font-size: 15px; font-weight: 700; cursor: pointer; }
  button:active { filter: brightness(.95); }
  .err { margin: 0 0 12px; padding: 9px 12px; border-radius: 9px; background: #fdeee8; color: #b33b1e; font-size: 13px; }
  .foot { margin: 16px 0 0; font-size: 11px; color: #98a0a6; text-align: center; line-height: 1.6; }
</style>
</head>
<body>
  <form class="card" method="post" action="/login">
    <div class="eyebrow">PRIVATE ACCESS</div>
    <h1>三角洲行动 · 子弹价差榜</h1>
    <p class="sub">本站为小范围分享页面，请输入访问密码查看。</p>
    ${error ? `<div class="err">${String(error).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c])}</div>` : ''}
    <label for="password">访问密码</label>
    <input id="password" name="password" type="password" required autocomplete="current-password" autofocus placeholder="输入密码">
    <button type="submit">进入网站</button>
    <div class="foot">登录后 7 天内无需重复输入 · 仅限受邀好友访问</div>
  </form>
</body>
</html>`;
}

function createRequestHandler({ db, config, scheduler = null, moligodScheduler = null, market = null, logger = console, now = () => new Date() }) {
  const site = config.site || {};
  const sitePassword = String(config.sitePassword || '').trim();
  const loginAttempts = new Map();
  const intraday = createIntraday(db, moligodScheduler?.client, now);
  const forecast = createSixHourForecast(db, intraday, now);
  const defaultDataset = site.defaultDataset || 'snapshot';
  const allowedDatasets = Array.isArray(site.enabledDatasets) ? site.enabledDatasets : null;
  const csvImportEnabled = site.enableCsvImport !== false;
  const orziceCollectEnabled = site.enableOrziceCollect !== false;

  function readParams(url) {
    const params = paramsFromUrl(url, defaultDataset);
    if (allowedDatasets && DATASET_KEYS.includes(params.dataset) && !allowedDatasets.includes(params.dataset)) {
      throw new HttpError(404, 'DATASET_NOT_AVAILABLE', '该数据源已停用：本站仅提供每日最高/最低日线（自动更新）');
    }
    return params;
  }

  function sendLoginPage(res, status, error) {
    const body = Buffer.from(renderLoginPage({ error }), 'utf8');
    res.writeHead(status, baseHeaders({
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    }));
    res.end(body);
  }

  return async function handle(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const pathname = url.pathname;
      const method = req.method || 'GET';

      // ── 可选访问密码门（设置 SITE_PASSWORD 时启用；/api/health 留给云探活）──
      if (sitePassword && pathname !== '/api/health') {
        if (pathname === '/login') {
          if (method === 'GET') { sendLoginPage(res, 200, ''); return; }
          if (method === 'POST') {
            const ip = clientIp(req);
            const nowMs = now().getTime();
            const rec = loginAttempts.get(ip);
            if (rec && nowMs < rec.resetAt && rec.count >= 8) {
              sendLoginPage(res, 429, '输错次数较多，请 10 分钟后再试');
              return;
            }
            const raw = await readRawBody(req, 16384);
            const inputPw = new URLSearchParams(raw.toString('utf8')).get('password') || '';
            if (timingSafeEqualText(inputPw, sitePassword)) {
              loginAttempts.delete(ip);
              const cookie = [
                `ammo_auth=${authTokenFor(sitePassword)}`,
                'Path=/',
                'HttpOnly',
                'SameSite=Lax',
                'Max-Age=604800',
              ].concat(isSecureRequest(req) ? ['Secure'] : []).join('; ');
              res.writeHead(302, baseHeaders({
                Location: '/',
                'Set-Cookie': cookie,
                'Content-Length': '0',
                'Cache-Control': 'no-store',
              }));
              res.end();
              return;
            }
            const nextCount = rec && nowMs < rec.resetAt ? rec.count + 1 : 1;
            loginAttempts.set(ip, { count: nextCount, resetAt: nowMs + 10 * 60 * 1000 });
            sendLoginPage(res, 401, '密码不正确，请重新输入');
            return;
          }
          throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET / POST');
        }
        if (pathname === '/logout') {
          res.writeHead(302, baseHeaders({
            Location: '/login',
            'Set-Cookie': 'ammo_auth=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
            'Content-Length': '0',
          }));
          res.end();
          return;
        }
        if (!isRequestAuthed(req, sitePassword)) {
          if (pathname.startsWith('/api/')) {
            throw new HttpError(401, 'AUTH_REQUIRED', '请先输入访问密码');
          }
          sendLoginPage(res, 200, '');
          return;
        }
      }

      // ── 静态资源 ────────────────────────────────────────────────
      if (!pathname.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') {
          throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET / HEAD');
        }
        const entry = STATIC_FILES[pathname];
        if (!entry) {
          const notFound = Buffer.from('404 Not Found', 'utf8');
          sendBuffer(res, 404, method === 'HEAD' ? Buffer.alloc(0) : notFound, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          return;
        }
        const [filename, contentType] = entry;
        const body = await fsp.readFile(path.join(config.publicDir, filename));
        res.writeHead(200, baseHeaders({
          'Content-Type': contentType,
          'Content-Length': body.length,
          'Cache-Control': 'no-cache',
        }));
        res.end(method === 'HEAD' ? undefined : body);
        return;
      }

      // ── API ────────────────────────────────────────────────────
      if (pathname === '/api/health') {
        if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET');
        sendJson(res, 200, {
          ok: true,
          server_time: now().toISOString(),
          beijing_time: beijingIso(now()),
          snapshot_loaded: Boolean(db.prepare(`SELECT 1 AS x FROM datasets WHERE key = 'snapshot'`).get()),
        });
        return;
      }

      if (pathname === '/api/overview') {
        if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET');
        const overview = getOverview(db, { scheduler, moligodScheduler, config, now: now() });
        if (market) overview.market = market.status();
        sendJson(res, 200, overview);
        return;
      }

      if (pathname === '/api/ammo-weapons') {
        if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET');
        sendJson(res, 200, getAmmoWeaponsCatalog());
        return;
      }

      if (pathname === '/api/intraday') {
        if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET');
        if (allowedDatasets && !allowedDatasets.includes('moligod')) {
          throw new HttpError(404, 'DATASET_NOT_AVAILABLE', '分时数据源已停用');
        }
        const id = url.searchParams.get('item');
        const data = await intraday(id, url.searchParams.get('range'));
        if (url.searchParams.get('forecast') === '6h') {
          try {
            const points = market?.forecast?.(id) || await forecast(id, data);
            data.forecast = points.slice(0, { '24h': 4, '7d': 28, '30d': 120 }[data.range]);
          } catch (error) {
            logger.warn?.('[forecast] 小时行情暂不可用', error.code || 'FORECAST_UNAVAILABLE');
            data.forecast = [];
          }
        }
        sendJson(res, 200, data);
        return;
      }

      if (pathname === '/api/strategy') {
        if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET');
        if (allowedDatasets && !allowedDatasets.includes('moligod')) {
          throw new HttpError(404, 'DATASET_NOT_AVAILABLE', '日线数据源已停用');
        }
        const tax = url.searchParams.get('tax') ?? 13;
        sendJson(res, 200, market ? market.board(tax, now()) : buildStrategy(db, tax, now()));
        return;
      }

      if (pathname === '/api/leaderboard') {
        if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET');
        const data = buildLeaderboard(db, readParams(url), { now: now() });
        sendJson(res, 200, data);
        return;
      }

      const seriesMatch = /^\/api\/item\/([^/]+)\/series$/.exec(pathname);
      if (seriesMatch) {
        if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET');
        let itemId;
        try {
          itemId = decodeURIComponent(seriesMatch[1]);
        } catch {
          throw new HttpError(400, 'INVALID_ITEM_ID', '物品编号编码无效');
        }
        const params = readParams(url);
        params.itemId = itemId;
        const data = getItemSeries(db, params, { now: now() });
        data.weapons = getWeaponsForAmmo({ id: itemId, name: data.item?.name });
        sendJson(res, 200, data);
        return;
      }

      if (pathname === '/api/export/leaderboard.csv') {
        if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET');
        const data = buildLeaderboard(db, readParams(url), { now: now() });
        const csv = buildLeaderboardCsv(data);
        sendBuffer(res, 200, Buffer.from(csv, 'utf8'), {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': attachmentDisposition('ammo-spread-leaderboard.csv', '子弹价差排行榜.csv'),
          'Cache-Control': 'no-store',
          'X-Export-Count': String(data.items.length),
        });
        return;
      }

      if (pathname === '/api/export/daily.csv') {
        if (method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 GET');
        const data = getDailyExport(db, readParams(url), { now: now() });
        const csv = buildDailyCsv(data.rows, Boolean(data.labels.sampled));
        sendBuffer(res, 200, Buffer.from(csv, 'utf8'), {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': attachmentDisposition('ammo-daily-prices.csv', '每日原始行情.csv'),
          'Cache-Control': 'no-store',
          'X-Export-Count': String(data.rows.length),
        });
        return;
      }

      if (pathname === '/api/import/csv') {
        if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST');
        if (!csvImportEnabled) throw new HttpError(404, 'FEATURE_DISABLED', 'CSV 导入功能已移除，本站日线由服务端自动更新');
        const raw = await readRawBody(req, MAX_CSV_BYTES);
        if (raw.length === 0) throw new HttpError(400, 'CSV_EMPTY', '请求体为空，请上传 CSV 文件内容');
        const text = raw.toString('utf8');
        let filename = null;
        const filenameHeader = req.headers['x-filename'];
        if (filenameHeader) {
          try {
            filename = decodeURIComponent(String(filenameHeader));
          } catch {
            filename = String(filenameHeader);
          }
        }
        const result = importCsvToDb(db, text, { filename, now: now() });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/live/collect') {
        if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST');
        if (!orziceCollectEnabled) throw new HttpError(404, 'FEATURE_DISABLED', 'Orzice 自动采集已移除，本站日线由服务端自动更新');
        assertCollectAllowed(req, config);
        if (!scheduler) throw new HttpError(503, 'LIVE_UNAVAILABLE', '自动采集调度器未初始化');
        const result = await scheduler.trigger({ manual: true });
        if (result.ok) {
          sendJson(res, 200, { ok: true, result });
          return;
        }
        if (result.code === 'LIVE_NOT_CONFIGURED') {
          sendJson(res, 400, { error: { code: result.code, message: result.error } });
          return;
        }
        if (result.code === 'ALREADY_RUNNING') {
          sendJson(res, 409, { error: { code: result.code, message: result.error } });
          return;
        }
        if (result.code === 'COOLDOWN') {
          sendJson(
            res,
            429,
            { error: { code: result.code, message: result.error, details: { retry_after_seconds: result.retry_after_seconds } } },
            { 'Retry-After': String(result.retry_after_seconds || 1) }
          );
          return;
        }
        sendJson(res, 502, {
          error: { code: result.code || 'COLLECT_FAILED', message: result.error || '采集失败，未写入任何行情' },
        });
        return;
      }

      if (pathname === '/api/moligod/collect') {
        if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST');
        assertCollectAllowed(req, config);
        if (!moligodScheduler) throw new HttpError(503, 'MOLIGOD_UNAVAILABLE', 'MOLIGOD 同步调度器未初始化');
        const result = await moligodScheduler.trigger({ manual: true });
        if (result.ok) {
          sendJson(res, 200, { ok: true, result });
          return;
        }
        if (result.code === 'ALREADY_RUNNING') {
          sendJson(res, 409, { error: { code: result.code, message: result.error } });
          return;
        }
        if (result.code === 'COOLDOWN') {
          sendJson(
            res,
            429,
            { error: { code: result.code, message: result.error, details: { retry_after_seconds: result.retry_after_seconds } } },
            { 'Retry-After': String(result.retry_after_seconds || 1) }
          );
          return;
        }
        sendJson(res, 502, {
          error: { code: result.code || 'MOLIGOD_FAILED', message: result.error || '同步失败，未覆盖已有历史行情' },
        });
        return;
      }

      throw new HttpError(404, 'API_NOT_FOUND', '接口不存在');
    } catch (err) {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status = Number.isInteger(err?.status) ? err.status : 500;
      if (status >= 500 && !err?.code) {
        logger?.error?.('[http] 未处理错误：', err);
      }
      const payload = {
        error: {
          code: err?.code || 'INTERNAL_ERROR',
          message: status >= 500 && !err?.code ? '服务器内部错误' : err?.message || '请求失败',
          details: err?.details ?? null,
        },
      };
      if (err?.code === 'PAYLOAD_TOO_LARGE') {
        // 对端可能还在上传，尽量返回后关闭连接
        payload.error.message = err.message;
      }
      sendJson(res, status, payload, err?.code === 'PAYLOAD_TOO_LARGE' ? { Connection: 'close' } : {});
    }
  };
}

module.exports = { createRequestHandler, STATIC_FILES, MAX_CSV_BYTES };
