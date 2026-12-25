/**
 * AgentRouter -> 本地 OpenAI 兼容桥
 * 监听 127.0.0.1:8791（可用环境变量 AGENTROUTER_BRIDGE_PORT 覆盖），把 dsh 请求转发到 https://agentrouter.org/v1
 * 走手机 SOCKS5（127.0.0.1:10811），自动拉起手机 gost 并 adb forward。
 * Key 从 %USERPROFILE%\\.dsh\\.credentials.yaml 的 AGENTROUTER_API_KEY 读取。
 */
const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { SocksProxyAgent } = require('socks-proxy-agent');

const PORT = Number(process.env.AGENTROUTER_BRIDGE_PORT || 8791);
const HOST = '127.0.0.1';
const UPSTREAM = 'agentrouter.org';
const CRED_FILE = process.env.AGENTROUTER_CRED_FILE || path.join(process.env.USERPROFILE, '.dsh', '.credentials.yaml');
const ADB = process.env.ADB_PATH || 'C:\\Windows\\adb.exe';
const SOCKS_HOST = '127.0.0.1';
const SOCKS_PORT = Number(process.env.AGENTROUTER_SOCKS_PORT || 10811);
const SOCKS = process.env.AGENTROUTER_SOCKS || `socks5h://${SOCKS_HOST}:${SOCKS_PORT}`;
const LOG_FILE = path.join(__dirname, 'agentrouter-bridge.log');
const MAX_BODY = Number(process.env.AGENTROUTER_BRIDGE_MAX_BODY || 32 * 1024 * 1024);

const socksAgent = new SocksProxyAgent(SOCKS, { keepAlive: true });
let tunnelCheckedAt = 0;
let tunnelOk = false;

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch {}
  console.log(line);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 20000 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || stdout || err.message).trim()));
      else resolve((stdout || '').trim());
    });
  });
}

function tcpProbe(host, port, timeoutMs = 800) {
  return new Promise(resolve => {
    const sock = net.connect({ host, port });
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

async function ensureTunnel() {
  if (Date.now() - tunnelCheckedAt < 5000 && tunnelOk) return true;
  tunnelCheckedAt = Date.now();
  tunnelOk = await tcpProbe(SOCKS_HOST, SOCKS_PORT, 800);
  if (tunnelOk) return true;
  log('手机通道未就绪，尝试拉起 gost + adb forward…');
  try {
    await run(ADB, ['shell', 'nohup /data/local/tmp/gost -L=socks5://127.0.0.1:7890 >/dev/null 2>&1 &']);
    await sleep(1500);
    await run(ADB, ['forward', `tcp:${SOCKS_PORT}`, 'tcp:7890']);
    tunnelOk = await tcpProbe(SOCKS_HOST, SOCKS_PORT, 1500);
    log(tunnelOk ? '手机通道已恢复' : '手机通道仍未连通');
  } catch (e) {
    tunnelOk = false;
    log('手机通道拉起失败：' + e.message);
  }
  return tunnelOk;
}

function readKey() {
  try {
    const text = fs.readFileSync(CRED_FILE, 'utf8');
    const m = text.match(/AGENTROUTER_API_KEY:\s*([^\s#]+)/);
    return m ? m[1].trim() : '';
  } catch (e) {
    return '';
  }
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  if (req.url === '/health') {
    const up = await ensureTunnel();
    return sendJson(res, 200, { ok: true, upstream: UPSTREAM, socks: SOCKS, tunnelUp: up, keyLoaded: !!readKey() });
  }

  const key = readKey();
  if (!key) return sendJson(res, 500, { error: 'AGENTROUTER_API_KEY missing in ' + CRED_FILE });

  await ensureTunnel();

  const chunks = [];
  let total = 0;
  let tooBig = false;
  req.on('data', chunk => {
    total += chunk.length;
    if (total > MAX_BODY) { tooBig = true; return; }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (tooBig) return sendJson(res, 413, { error: `请求体超过上限（${MAX_BODY} 字节）` });
    const body = chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'authorization' || lower === 'content-length') continue;
      headers[k] = v;
    }
    headers['host'] = UPSTREAM;
    headers['authorization'] = `Bearer ${key}`;
    if (body.length) headers['content-length'] = String(body.length);

    const upstream = https.request({
      host: UPSTREAM,
      path: req.url,
      method: req.method,
      headers,
      agent: socksAgent,
    }, (ures) => {
      res.writeHead(ures.statusCode || 502, ures.headers);
      ures.pipe(res);
    });

    upstream.on('error', (e) => {
      log('上游请求失败：' + e.message);
      if (!res.headersSent) sendJson(res, 502, { error: 'AgentRouter upstream failed: ' + e.message });
      else res.destroy();
    });

    if (body.length) upstream.write(body);
    upstream.end();
  });
});

server.listen(PORT, HOST, async () => {
  log(`AgentRouter 桥已启动 http://${HOST}:${PORT}/v1（上游 ${UPSTREAM}，出口 ${SOCKS}）`);
  await ensureTunnel();
});

setInterval(() => { ensureTunnel().catch(() => {}); }, 30000).unref();
