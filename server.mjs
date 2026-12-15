/** QR WhatsApp bridge. Uses an unofficial library: use only where hosting and WhatsApp terms permit. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from './http.mjs';

// Read local server-only secrets even when Wispbyte starts server.mjs directly.
// Never publish admin.local.json or customer sessions to GitHub.
import { readFileSync, existsSync, chmodSync } from 'node:fs';

const root = path.dirname(fileURLToPath(import.meta.url));
const secretFile = path.join(root, 'admin.local.json');
if (existsSync(secretFile)) {
  let settings;
  try { settings = JSON.parse(readFileSync(secretFile, 'utf8')); }
  catch { throw new Error('Invalid private admin.local.json JSON'); }
  try { chmodSync(secretFile, 0o600); } catch { /* restricted hosting filesystem */ }
  if (!process.env.ADMIN_TOKEN && !process.env.ADMIN_TOKEN_SHA256 &&
      typeof settings.adminTokenHash === 'string') {
    process.env.ADMIN_TOKEN_SHA256 = settings.adminTokenHash;
  }
  if (!process.env.DATA_DIR && typeof settings.dataDir === 'string') {
    process.env.DATA_DIR = settings.dataDir;
  }
}
if (!process.env.ADMIN_TOKEN && !process.env.ADMIN_TOKEN_SHA256) {
  throw new Error('ADMIN_TOKEN or private admin.local.json is required');
}
const dataDir = path.resolve(process.env.DATA_DIR || path.join(root, 'data'));
const sockets = new Map();
const states = { complaints: { state: 'not_started', qr: null }, new: { state: 'not_started', qr: null } };
const running = new Set(), timers = new Map(), watchdogs = new Map();
function clearWatchdog(line){if(watchdogs.has(line)){clearTimeout(watchdogs.get(line));watchdogs.delete(line);}}
const retry = { complaints: 0, new: 0 };
let libs;
async function getLibraries() {
  if (!libs) {
    libs = Promise.all([
      import('@whiskeysockets/baileys'), import('qrcode'), import('pino')
    ]).then(([wa, qrcode, pino]) => ({
      makeWASocket: wa.default,
      DisconnectReason: wa.DisconnectReason,
      useMultiFileAuthState: wa.useMultiFileAuthState,
      QRCode: qrcode.default || qrcode,
      logger: (pino.default || pino)({ level: 'silent' })
    })).catch(e => { libs = null; throw e; });
  }
  return libs;
}
function phoneFromJid(jid) {
  if (!jid || jid.includes('@g.us') || jid === 'status@broadcast') return null;
  if (jid.endsWith('@lid')) return 'معرّف ' + jid.split('@')[0];
  const raw = jid.split('@')[0].split(':')[0];
  return /^\d{7,15}$/.test(raw) ? raw : null;
}
function messageText(msg) {
  const m = msg?.message || {};
  const body = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m;
  return body.conversation || body.extendedTextMessage?.text || body.imageMessage?.caption || body.videoMessage?.caption || '[رسالة غير نصية]';
}
function timestampSeconds(value) {
  const ts = value?.low ?? value;
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? n : Date.now() / 1000;
}

async function connect(line, store) {
  if (!Object.prototype.hasOwnProperty.call(states, line)) throw new Error('unknown line');
  if (running.has(line) || states[line].state === 'connected') return;
  if (timers.has(line)) { clearTimeout(timers.get(line)); timers.delete(line); }
  running.add(line);
  states[line] = { state: 'connecting', qr: null };
  try {
    const { makeWASocket, DisconnectReason, useMultiFileAuthState, QRCode, logger } = await getLibraries();
    if (!makeWASocket || !useMultiFileAuthState) throw new Error('Baileys package is incompatible');
    const authPath = path.join(dataDir, 'auth-' + line);
    fs.mkdirSync(authPath, { recursive: true, mode: 0o700 });
    const { state, saveCreds } = await useMultiFileAuthState(authPath);
    const sock = makeWASocket({ auth: state, logger, syncFullHistory: false, markOnlineOnConnect: false });
    const previous = sockets.get(line);
    if (previous && previous !== sock) try { previous.end(undefined); } catch { /* no active socket */ }
    sockets.set(line, sock);
    clearWatchdog(line);
    watchdogs.set(line,setTimeout(()=>{if(sockets.get(line)!==sock||!running.has(line))return;running.delete(line);sockets.delete(line);states[line]={state:'error',qr:null};try{sock.end(undefined);}catch{}},180000));
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async update => {
      try {
        if (sockets.get(line) !== sock) return;
        if (update.qr) { const qr=await QRCode.toDataURL(update.qr,{margin:2,width:340}); if(sockets.get(line)!==sock||states[line].state==='connected')return; states[line]={state:'qr_ready',qr}; }
        if (update.connection === 'open') {
          states[line] = { state: 'connected', qr: null };
          clearWatchdog(line); running.delete(line); retry[line] = 0;
          console.log('TOHFA WhatsApp line connected:', line);
        }
        if (update.connection === 'close') {
          clearWatchdog(line);
          const code = update.lastDisconnect?.error?.output?.statusCode;
          states[line] = { state: code === DisconnectReason.loggedOut ? 'logged_out' : 'disconnected', qr: null };
          running.delete(line);
          if (code !== DisconnectReason.loggedOut) {
            const seconds = Math.min(120, 5 * 2 ** Math.min(retry[line]++, 5));
            console.warn('WhatsApp connection lost:', line, 'code:', code, 'reconnecting in', seconds, 's');
            if (!timers.has(line)) {
              timers.set(line, setTimeout(() => { timers.delete(line); connect(line, store).catch(e => console.error('QR retry:', e.message)); }, seconds * 1000));
            }
          }
        }
      } catch (e) { console.error('WhatsApp connection update:', e.message); }
    });
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (sockets.get(line)!==sock || type !== 'notify') return;
      for (const m of messages || []) {
        try {
          const number = phoneFromJid(m?.key?.remoteJid);
          if (!number || !m?.message || !m?.key) continue;
          const stamp = timestampSeconds(m.messageTimestamp), id = m.key.id || null;
          if (m.key.fromMe) store.outbound(line, number, stamp, id);
          else store.inbound(line, number, messageText(m), stamp, id);
        } catch (e) { console.warn('Message skipped:', e.message); }
      }
    });
  } catch (e) {
    states[line] = { state: 'error', qr: null };
    running.delete(line);
    console.error('TOHFA QR init failed:', e.message);
    throw e;
  }
}

const { server, store } = createApp({ mode: 'qr', connect, status: () => states });
for (const line of ['complaints', 'new']) {
  const saved = path.join(dataDir, 'auth-' + line, 'creds.json');
  if (fs.existsSync(saved)) connect(line, store).catch(e => console.error('Session restore failed:', line, e.message));
}
process.on('SIGTERM', () => {
  for (const timer of timers.values()) clearTimeout(timer);
  for (const timer of watchdogs.values()) clearTimeout(timer);
  for (const sock of sockets.values()) try { sock.end(undefined); } catch { /* closed */ }
  server.close();
});
