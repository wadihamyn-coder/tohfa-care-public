import http from 'node:http';
import fs from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './store.mjs';

const allowedOrigins = new Set(['https://wadihamyn-coder.github.io']);

export function createApp({ mode = 'qr', webhook, connect, status, port = Number(process.env.SERVER_PORT || process.env.PORT || 3000) } = {}) {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(root, 'data'));
  const store = new Store(dataDir);

  // Keep only a SHA-256 fingerprint of the password in the private config file.
  // Allow a platform secret ADMIN_TOKEN as an alternative.
  const digest = process.env.ADMIN_TOKEN_SHA256;
  const legacy = process.env.ADMIN_TOKEN;
  if (!((typeof digest === 'string' && /^[a-f\d]{64}$/i.test(digest)) || (typeof legacy === 'string' && legacy.length >= 16))) {
    throw new Error('Private admin token is missing or invalid; configure admin.local.json.');
  }
  const expected = typeof digest === 'string' && /^[a-f\d]{64}$/i.test(digest)
    ? Buffer.from(digest, 'hex')
    : createHash('sha256').update(legacy, 'utf8').digest();

  function authorized(req) {
    const value = req.headers['x-admin-token'];
    if (typeof value !== 'string' || value.length < 16 || value.length > 256) return false;
    const provided = createHash('sha256').update(value, 'utf8').digest();
    return timingSafeEqual(provided, expected);
  }
  function headers(req) {
    const origin = req.headers.origin;
    const cors = origin && allowedOrigins.has(origin)
      ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'X-Admin-Token, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' }
      : {};
    return { ...cors, 'Vary': 'Origin', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  }
  function send(req, res, code, value) {
    res.writeHead(code, { ...headers(req), 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
  }
  async function readBody(req) {
    const parts = [];
    let bytes = 0;
    for await (const part of req) {
      bytes += part.length;
      if (bytes > 64 * 1024) { const error = new Error('Too much data'); error.statusCode = 413; throw error; }
      parts.push(part);
    }
    const raw = Buffer.concat(parts).toString('utf8');
    try { return raw ? JSON.parse(raw) : {}; }
    catch { const error = new Error('Invalid JSON'); error.statusCode = 400; throw error; }
  }

  const requests = new Map();
  function isBlocked(req) {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const time = Date.now(), record = requests.get(ip) || { count: 0, until: time + 60000 };
    if (record.until < time) { record.count = 0; record.until = time + 60000; }
    record.count++;
    requests.set(ip, record);
    if (requests.size > 2500) for (const [k, v] of requests) if (v.until < time) requests.delete(k);
    return record.count > 120;
  }
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      const pathname = url.pathname;
      if (req.method === 'OPTIONS') {
        const origin = req.headers.origin;
        if (!origin || !allowedOrigins.has(origin)) return send(req, res, 403, { error: 'Origin not allowed' });
        res.writeHead(204, { ...headers(req), 'Access-Control-Max-Age': '600' });
        return res.end();
      }
      if (isBlocked(req)) return send(req, res, 429, { error: 'Too many requests; try later.' });
      if (pathname === '/api/status' && req.method === 'GET') return send(req, res, 200, { server: true, mode });
      if (pathname === '/webhook' && webhook) return webhook(req, res, store, (r, code, value) => send(req, r, code, value), readBody, url);
      if (pathname.startsWith('/api/')) {
        if (!authorized(req)) return send(req, res, 401, { error: 'رمز الإدارة غير صحيح' });
        if (pathname === '/api/state' && req.method === 'GET') return send(req, res, 200, { ...store.snapshot(), mode, connections: status() });
        if (pathname === '/api/assign' && req.method === 'POST') {
          const body = await readBody(req) || {}; const ok = store.assign(body.chatId, body.staffId);
          return send(req, res, ok ? 200 : 400, { ok, ...(!ok && { error: 'رقم العميل أو الموظف غير صحيح' }) });
        }
        if (pathname === '/api/employee' && req.method === 'POST') {
          const body = await readBody(req), employee = store.employee(body);
          return send(req, res, employee ? 200 : 400, { ok: !!employee, employee: employee || null, ...(!employee && { error: 'بيانات الموظف غير صحيحة' }) });
        }
        if (pathname === '/api/attendance' && req.method === 'POST') {
          const body = await readBody(req) || {}, ok = store.attendance(body.id, body.action);
          return send(req, res, ok ? 200 : 400, { ok, ...(!ok && { error: 'حالة الحضور غير صالحة' }) });
        }
        if (pathname === '/api/connect' && req.method === 'POST') {
          if (mode !== 'qr') return send(req, res, 400, { error: 'ربط الباركود غير متاح' });
          const body = await readBody(req) || {};
          if (!['complaints', 'new'].includes(body.line)) return send(req, res, 400, { error: 'رقم غير معروف' });
          try {
            await connect(body.line, store);
            return send(req, res, 200, { ok: true, message: 'جاري إعداد باركود الربط، حدّث الحالة بعد قليل' });
          } catch (e) {
            // Do not leak configuration, auth files or session keys in HTTP errors.
            console.error('QR connection error:', e.message);
            return send(req, res, 503, { error: 'تعذر بدء الباركود؛ راجع سجل الخادم وتحقق من تثبيت المكتبات وإصدار Node.' });
          }
        }
        return send(req, res, 404, { error: 'المسار غير موجود' });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(req, res, 405, { error: 'طريقة غير مسموحة' });
      if (pathname !== '/' && pathname !== '/index.html') return send(req, res, 404, { error: 'المسار غير موجود' });
      const filename = path.join(root, 'index.html');
      res.writeHead(200, { ...headers(req), 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com blob: data:; img-src 'self' data: blob:; connect-src 'self' https:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(filename).on('error', () => res.destroy()).pipe(res);
    } catch (e) {
      console.error('TOHFA request error:', e.message);
      if (!res.headersSent) return send(req, res, e.statusCode || 500, { error: e.statusCode === 400 ? 'صيغة بيانات غير صحيحة' : e.statusCode === 413 ? 'البيانات كبيرة' : 'تعذر تنفيذ الطلب' });
    }
  });
  server.listen(port, '0.0.0.0', () => console.log('TOHFA QR server ready on port ' + server.address().port));
  return { server, store };
}
