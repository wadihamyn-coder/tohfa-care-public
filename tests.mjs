import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { Store } from './store.mjs';
import { createApp } from './http.mjs';

const TEST_SECRET = 'safe-local-only-test-secret-98765';
const makeTmp = () => mkdtempSync(join(tmpdir(), 'tohfa-test-'));
const sha = createHash('sha256').update(TEST_SECRET).digest('hex');

async function withServer(fn) {
  const folder = makeTmp();
  process.env.DATA_DIR = folder;
  process.env.ADMIN_TOKEN_SHA256 = sha;
  delete process.env.ADMIN_TOKEN;
  const calls = [];
  const { server, store } = createApp({
    port: 0,
    mode: 'qr',
    status: () => ({ complaints: { state: 'not_started', qr: null }, new: { state: 'not_started', qr: null } }),
    connect: async (line) => calls.push(line)
  });
  if (!server.listening) await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  try { await fn({ base, store, calls }); }
  finally { await new Promise(resolve => server.close(resolve)); rmSync(folder, { recursive: true, force: true }); }
}

const api = (base, path, options = {}) => fetch(base + path, {
  ...options,
  headers: { 'X-Admin-Token': TEST_SECRET, ...(options.headers || {}) }
});

test('health check works without WhatsApp session or npm packages', async () => {
  await withServer(async ({ base }) => {
    const r = await fetch(base + '/api/status');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { server: true, mode: 'qr' });
  });
});

test('authorization denies missing and incorrect token, accepts correct token', async () => {
  await withServer(async ({ base }) => {
    assert.equal((await fetch(base + '/api/state')).status, 401);
    assert.equal((await fetch(base + '/api/state', { headers: { 'X-Admin-Token': 'wrong-token-but-long-enough' } })).status, 401);
    const valid = await api(base, '/api/state');
    assert.equal(valid.status, 200);
    const data = await valid.json();
    assert.deepEqual(data.employees, []);
  });
});

test('add employee, attendance and assign chat', async () => {
  await withServer(async ({ base, store }) => {
    let r = await api(base, '/api/employee', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'أحمد', dept: 'الشكاوى', start: '09:00', end: '18:00', workDays: [0, 1, 2], deviceLabel: 'جهاز تجريبي' }) });
    assert.equal(r.status, 200);
    const employee = (await r.json()).employee;
    assert.equal(employee.name, 'أحمد');
    r = await api(base, '/api/attendance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: employee.id, action: 'in' }) });
    assert.equal(r.status, 200);
    r = await api(base, '/api/attendance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: employee.id, action: 'out' }) });
    assert.equal(r.status, 200);
    const chat = store.inbound('complaints', '966500000000', 'الطلب متأخر', Date.now() / 1000, 'msg-a');
    assert.equal(chat.urgent, true);
    r = await api(base, '/api/assign', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatId: chat.id, staffId: employee.id }) });
    assert.equal(r.status, 200);
    const data = await (await api(base, '/api/state')).json();
    assert.equal(data.chats[0].staffId, employee.id);
  });
});

test('QR API routes and CORS origin restriction', async () => {
  await withServer(async ({ base, calls }) => {
    const good = { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://wadihamyn-coder.github.io' }, body: JSON.stringify({ line: 'complaints' }) };
    const r = await api(base, '/api/connect', good);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), 'https://wadihamyn-coder.github.io');
    assert.deepEqual(calls, ['complaints']);
    const blocked = await fetch(base + '/api/status', { method: 'OPTIONS', headers: { Origin: 'https://not-allowed.example', 'Access-Control-Request-Method': 'GET' } });
    assert.equal(blocked.status, 403);
  });
});

test('store persists after process restart and ignores duplicate events', () => {
  const folder = makeTmp();
  try {
    const first = new Store(folder);
    first.inbound('complaints', '966555222222', 'متى طلبي', 1770000000, 'msg-1');
    first.inbound('complaints', '966555222222', 'متى طلبي', 1770000000, 'msg-1');
    first.outbound('complaints', '966555222222', 1770000060, 'msg-2');
    const second = new Store(folder);
    assert.equal(second.snapshot().chats.length, 1);
    assert.equal(second.snapshot().chats[0].answered, true);
    assert.equal(second.snapshot().chats[0].wait, 1);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('waiting starts at first unanswered message and first response is preserved',()=>{const folder=makeTmp();try{const store=new Store(folder);store.inbound('new','966500000000','hello',1770000000,'a');store.inbound('new','966500000000','again',1770000120,'b');store.outbound('new','966500000000',1770000180,'c');store.outbound('new','966500000000',1770000300,'d');const chat=store.snapshot().chats[0];assert.equal(chat.wait,3);assert.equal(chat.answeredAt,1770000180000);store.inbound('new','966500000000','new question',1770000360,'e');assert.equal(store.snapshot().chats[0].answered,false);assert.equal(store.snapshot().chats[0].receivedAt,1770000360000);}finally{rmSync(folder,{recursive:true,force:true})}});
test('server-hosted UI permits its script and keeps frame protection',async()=>{await withServer(async({base})=>{const r=await fetch(base+'/');assert.equal(r.status,200);const csp=r.headers.get('content-security-policy');assert.match(csp,/script-src/);assert.match(csp,/frame-ancestors 'none'/);await r.text();});});
