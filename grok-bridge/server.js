'use strict';
/**
 * Grok 订阅通道 -> OpenAI 兼容本地端口
 * 把 dsh 的请求转发到 https://cli-chat-proxy.grok.com/v1
 * 走手机 SOCKS5（127.0.0.1:10811），自动补客户端版本头、自动刷新登录令牌。
 *
 * 启动: node server.js   (默认监听 127.0.0.1:8787)
 */
const http = require('http');
const https = require('https');
const net = require('net');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { SocksProxyAgent } = require('socks-proxy-agent');

const PORT = Number(process.env.GROK_BRIDGE_PORT || 8787);
const HOST = '127.0.0.1';
const UPSTREAM = 'cli-chat-proxy.grok.com';
const AUTH_FILE = process.env.GROK_AUTH_FILE || path.join(process.env.USERPROFILE, '.grok', 'auth.json');
const SOCKS = process.env.GROK_BRIDGE_SOCKS || 'socks5h://127.0.0.1:10811';
const SOCKS_HOST = '127.0.0.1';
const SOCKS_PORT = Number(process.env.GROK_BRIDGE_SOCKS_PORT || 10811);
const ADB = process.env.ADB_PATH || 'C:\\Windows\\adb.exe';
const CLIENT_VERSION = process.env.GROK_CLIENT_VERSION || '1.0.106';
const MAX_BODY = Number(process.env.GROK_BRIDGE_MAX_BODY || 32 * 1024 * 1024);

const socksAgent = new SocksProxyAgent(SOCKS, { keepAlive: true });
let cached = null;
let refreshing = null;
let tunnelCheckedAt = 0;
let tunnelOk = false;

function tcpProbe(host, port, timeout = 900) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(timeout, () => done(false));
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
  });
}

function run(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout) => resolve({ ok: !err, out: String(stdout || '') }));
  });
}

async function repairTunnel() {
  const st = await run(ADB, ['devices']);
  if (!/device\s*$/m.test(st.out.trim()) && !/\tdevice/.test(st.out)) return false;
  const pid = await run(ADB, ['shell', 'pidof gost']);
  if (!pid.out.trim()) {
    log('手机端 gost 未运行，尝试拉起…');
    await run(ADB, ['shell', 'nohup /data/local/tmp/gost -L=socks5://127.0.0.1:7890 >/dev/null 2>&1 &']);
    await new Promise((r) => setTimeout(r, 1500));
  }
  await run(ADB, ['forward', 'tcp:10811', 'tcp:7890']);
  return true;
}

async function ensureTunnel(force) {
  if (!force && Date.now() - tunnelCheckedAt < 5000) return tunnelOk;
  tunnelCheckedAt = Date.now();
  tunnelOk = await tcpProbe(SOCKS_HOST, SOCKS_PORT, 800);
  if (tunnelOk) return true;
  log('手机通道未就绪，尝试自动修复…');
  if (await repairTunnel()) {
    await new Promise((r) => setTimeout(r, 800));
    tunnelOk = await tcpProbe(SOCKS_HOST, SOCKS_PORT, 1500);
  }
  if (tunnelOk) log('手机通道已恢复');
  else log('手机未连接或 USB 调试未开');
  return tunnelOk;
}

function log(...a) {
  const t = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`[${t}]`, ...a);
}

function loadAuth(force) {
  if (cached && !force) return cached;
  const raw = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
  const entryKey = Object.keys(raw).find((k) => raw[k] && raw[k].key);
  if (!entryKey) throw new Error('auth.json 里找不到登录令牌');
  const o = raw[entryKey];
  cached = {
    fileKey: entryKey,
    raw,
    key: o.key,
    refreshToken: o.refresh_token,
    clientId: o.oidc_client_id,
    userId: o.user_id,
    email: o.email,
    expiresAt: o.expires_at ? Date.parse(o.expires_at) : 0,
  };
  return cached;
}

function saveAuth(auth, accessToken, newRefresh, expiresInSec) {
  const entry = auth.raw[auth.fileKey];
  entry.key = accessToken;
  if (newRefresh) entry.refresh_token = newRefresh;
  entry.expires_at = new Date(Date.now() + (expiresInSec || 3600) * 1000).toISOString().replace('Z', 'Z');
  const tmp = AUTH_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(auth.raw, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, AUTH_FILE);
  cached = null;
}

function httpsJson(opts, body) {
  return new Promise((resolve, reject) => {
    const req = https.request({ ...opts, agent: socksAgent }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    req.setTimeout(45000, () => req.destroy(new Error('刷新令牌超时')));
    if (body) req.write(body);
    req.end();
  });
}

async function refreshToken(force) {
  const auth = loadAuth(force);
  if (!force && auth.expiresAt && auth.expiresAt - Date.now() > 5 * 60 * 1000) return auth;
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const cur = loadAuth(true);
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: cur.refreshToken,
      client_id: cur.clientId,
    }).toString();
    const r = await httpsJson(
      {
        host: 'auth.x.ai',
        path: '/oauth2/token',
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'content-length': Buffer.byteLength(form),
        },
      },
      form,
    );
    if (r.status !== 200 || !r.json || !r.json.access_token) {
      throw new Error(`刷新令牌失败 HTTP ${r.status}: ${(r.text || '').slice(0, 200)}`);
    }
    saveAuth(cur, r.json.access_token, r.json.refresh_token, r.json.expires_in);
    log('令牌已刷新');
    return loadAuth(true);
  })().finally(() => { refreshing = null; });
  return refreshing;
}

function upstreamHeaders(auth, extra) {
  return {
    authorization: `Bearer ${auth.key}`,
    'x-grok-client-version': CLIENT_VERSION,
    'x-grok-client-mode': 'headless',
    'x-userid': auth.userId,
    'x-email': auth.email,
    accept: extra.accept || 'application/json',
    'accept-encoding': 'identity',
    ...(extra.contentType ? { 'content-type': extra.contentType } : {}),
    ...(extra.contentLength ? { 'content-length': extra.contentLength } : {}),
    'user-agent': `grok/${CLIENT_VERSION}`,
  };
}

function forward(req, res, body, auth, attempt = 0) {
  const headers = upstreamHeaders(auth, {
    accept: req.headers.accept,
    contentType: req.headers['content-type'],
    contentLength: body ? body.length : 0,
  });
  const up = https.request(
    { host: UPSTREAM, path: req.url, method: req.method, headers, agent: socksAgent },
    (ur) => {
      if (ur.statusCode === 401 && attempt === 0) {
        ur.resume();
        refreshToken(true)
          .then((fresh) => forward(req, res, body, fresh, 1))
          .catch((e) => {
            res.writeHead(502, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: String(e.message || e) } }));
          });
        return;
      }
      res.writeHead(ur.statusCode || 502, ur.headers);
      ur.pipe(res);
    },
  );
  up.on('error', (e) => {
    log('上游错误', e.message);
    if (/ECONNREFUSED|socket hang up|ETIMEDOUT/.test(e.message)) tunnelOk = false;
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `连接 Grok 通道失败: ${e.message}` } }));
    } else {
      res.end();
    }
  });
  up.setTimeout(600000, () => up.destroy(new Error('Grok 响应超时')));
  if (body) up.write(body);
  up.end();
}

const server = http.createServer(async (req, res) => {
  if (req.url === '/health' || req.url === '/') {
    try {
      const a = loadAuth();
      const up = await tcpProbe(SOCKS_HOST, SOCKS_PORT, 800);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, account: a.email, expiresAt: new Date(a.expiresAt).toISOString(), socks: SOCKS, tunnelUp: up }));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: String(e.message || e) }));
    }
    return;
  }

  const chunks = [];
  let total = 0;
  let tooBig = false;
  req.on('data', (c) => {
    total += c.length;
    if (total > MAX_BODY) { tooBig = true; return; }
    chunks.push(c);
  });
  req.on('end', async () => {
    if (tooBig) {
      res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { message: `请求体超过上限（${MAX_BODY} 字节）` } }));
      return;
    }
    const body = chunks.length ? Buffer.concat(chunks) : null;
    try {
      if (!(await ensureTunnel(false))) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '手机通道没连上：请用数据线把手机插到电脑，确认 USB 调试已开，然后重试（桥会自动恢复）。' } }));
        return;
      }
      const auth = await refreshToken(false);
      forward(req, res, body, auth);
    } catch (e) {
      log('请求失败', e.message);
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(e.message || e) } }));
    }
  });
});

server.listen(PORT, HOST, () => {
  log(`Grok 桥已启动 http://${HOST}:${PORT}/v1  (上游 ${UPSTREAM}, 出口 ${SOCKS})`);
  try {
    const a = loadAuth();
    log(`账号 ${a.email}, 令牌到期 ${new Date(a.expiresAt).toISOString()}`);
  } catch (e) {
    log('读取登录信息失败:', e.message);
  }
});
