#!/usr/bin/env node
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

const CWD = process.cwd();
const XRAY_BIN = path.join(CWD, 'xray');
const CLOUDFLARED_BIN = path.join(CWD, 'cloudflared');
const CONFIG_FILE = path.join(CWD, 'config.json');
const XRAY_LOG = path.join(CWD, 'xray.log');
const TUNNEL_LOG = path.join(CWD, 'tunnel.log');

let xrayPid = null;
let cloudflaredPid = null;
let currentUUID = null;
let currentTunnelUrl = null;

const log = (m) => console.log(m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function exec(cmd) {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

// PID canlı mı? (kill -0 ile kontrol)
function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const get = (u) => {
      https.get(u, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return get(res.headers.location);
        }
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode} - ${u}`));
          return;
        }
        res.pipe(file);
        file.on('finish', () => file.close(() => resolve()));
      }).on('error', (err) => {
        fs.unlink(dest, () => {});
        reject(err);
      });
    };
    get(url);
  });
}

function isExecutable(f) {
  try { fs.accessSync(f, fs.constants.X_OK); return true; } catch { return false; }
}
function makeExecutable(f) { try { fs.chmodSync(f, 0o755); } catch {} }

function killOldProcesses() {
  try { execSync('pkill -f "xray run" 2>/dev/null || true', { stdio: 'ignore' }); } catch {}
  try { execSync('pkill -f "cloudflared tunnel" 2>/dev/null || true', { stdio: 'ignore' }); } catch {}
}

async function ensureXray() {
  if (!isExecutable(XRAY_BIN)) {
    log('📥 Xray binary indiriliyor...');
    const zipPath = path.join(CWD, 'Xray.zip');
    await downloadFile(
      'https://github.com/XTLS/Xray-core/releases/latest/download/Xray-linux-64.zip',
      zipPath
    );
    execSync(`unzip -oq "${zipPath}" -d "${CWD}"`, { stdio: 'ignore' });
    makeExecutable(XRAY_BIN);
    try { fs.unlinkSync(zipPath); } catch {}
  }
  log(`✅ Xray: ${exec(`"${XRAY_BIN}" version | head -1`)}`);
}

function generateUUID() {
  try {
    const raw = fs.readFileSync('/proc/sys/kernel/random/uuid', 'utf8').trim();
    if (raw) return raw;
  } catch {}
  return crypto.randomUUID();
}

function writeConfig(uuid) {
  log('📝 config.json oluşturuluyor...');
  const config = {
    log: { loglevel: 'warning' },
    policy: {
      levels: { 0: { bufferSize: 4, handshake: 10, connIdle: 120 } },
      system: { statsInboundUplink: false, statsInboundDownlink: false },
    },
    inbounds: [{
      port: 10000,
      listen: '127.0.0.1',
      protocol: 'vless',
      settings: { clients: [{ id: uuid }], decryption: 'none' },
      streamSettings: { network: 'ws', wsSettings: { path: '/' } },
    }],
    outbounds: [{ protocol: 'freedom' }],
  };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

function startXray() {
  log('🚀 Xray başlatılıyor...');
  const out = fs.openSync(XRAY_LOG, 'a');
  const child = spawn(XRAY_BIN, ['run', '-config', CONFIG_FILE], {
    cwd: CWD,
    env: { ...process.env, GOGC: '50', GOMEMLIMIT: '400MiB' },
    stdio: ['ignore', out, out],
    detached: true,
  });
  child.unref();
  xrayPid = child.pid;
  return xrayPid;
}

async function ensureCloudflared() {
  if (!isExecutable(CLOUDFLARED_BIN)) {
    log('📥 Cloudflared indiriliyor...');
    await downloadFile(
      'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64',
      CLOUDFLARED_BIN
    );
    makeExecutable(CLOUDFLARED_BIN);
  }
  log(`✅ Cloudflared: ${exec(`"${CLOUDFLARED_BIN}" --version 2>&1 | head -1`)}`);
}

function startCloudflared() {
  log('🔗 Cloudflared tunnel başlatılıyor (HTTP2)...');
  fs.writeFileSync(TUNNEL_LOG, '');
  const out = fs.openSync(TUNNEL_LOG, 'a');
  const child = spawn(
    CLOUDFLARED_BIN,
    ['tunnel', '--url', 'http://127.0.0.1:10000', '--protocol', 'http2'],
    { cwd: CWD, stdio: ['ignore', out, out], detached: true }
  );
  child.unref();
  cloudflaredPid = child.pid;
  return cloudflaredPid;
}

function extractTunnelUrl() {
  try {
    const c = fs.readFileSync(TUNNEL_LOG, 'utf8');
    const m = c.match(/https:\/\/[a-zA-Z0-9-]*\.trycloudflare\.com/);
    return m ? m[0] : null;
  } catch { return null; }
}

function buildVlessUrl(uuid, tunnelUrl) {
  const host = tunnelUrl.replace(/^https:\/\//, '');
  return `vless://${uuid}@${host}:443?path=/&security=tls&encryption=none&host=${host}&type=ws#Xray-Tunnel`;
}

function writeOutputs(uuid, tunnelUrl) {
  const vlessUrl = buildVlessUrl(uuid, tunnelUrl);
  const encoded = Buffer.from(vlessUrl, 'utf8').toString('base64');
  fs.writeFileSync(path.join(CWD, 'vless-url.txt'), vlessUrl);
  fs.writeFileSync(path.join(CWD, 'tunnel-url.txt'), tunnelUrl);
  return { vlessUrl, encoded };
}

function printInfo(tunnelUrl, vlessUrl, encoded) {
  log('==========================================');
  log('✅ VLESS URL OLUŞTURULDU!');
  log('==========================================');
  log(`🔗 Tunnel: ${tunnelUrl}`);
  log(`📱 VLESS:  ${vlessUrl}`);
  log(`📱 QR:     https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encoded}`);
  log('📁 Dosyalar: vless-url.txt, tunnel-url.txt');
  log('==========================================');
}

async function keepAliveLoop() {
  log('');
  log('⏳ Çalışıyor. Durdurmak için Ctrl+C');
  log('==========================================');

  while (true) {
    await sleep(60000);

    // Cloudflared kontrol + restart
    if (!isAlive(cloudflaredPid)) {
      log('❌ Cloudflared durdu! Yeniden başlatılıyor...');
      startCloudflared();
      await sleep(20000);
      const newUrl = extractTunnelUrl();
      if (newUrl) {
        currentTunnelUrl = newUrl;
        const { vlessUrl } = writeOutputs(currentUUID, currentTunnelUrl);
        log(`🔄 Yeni VLESS: ${vlessUrl}`);
      }
    }

    // Xray kontrol + restart
    if (!isAlive(xrayPid)) {
      log('❌ Xray durdu! Yeniden başlatılıyor...');
      startXray();
      await sleep(3000);
    }

    // Kaynak logu (PID üzerinden)
    if (isAlive(xrayPid)) {
      const stats = exec(`ps -o pcpu,pmem -p ${xrayPid} --no-headers 2>/dev/null`);
      const time = new Date().toTimeString().slice(0, 5);
      log(`[${time}] Xray CPU/RAM: ${stats}`);
    }
  }
}

async function main() {
  log('=== Xray + Cloudflared Tunnel Başlatılıyor ===');

  killOldProcesses();
  await sleep(1000);

  await ensureXray();

  currentUUID = generateUUID();
  log(`✅ UUID: ${currentUUID}`);

  writeConfig(currentUUID);

  xrayPid = startXray();
  await sleep(3000);

  if (!isAlive(xrayPid)) {
    log('❌ Xray başlatılamadı! Log:');
    try { log(fs.readFileSync(XRAY_LOG, 'utf8')); } catch {}
    process.exit(1);
  }
  log(`✅ Xray çalışıyor (PID: ${xrayPid})`);

  await ensureCloudflared();

  cloudflaredPid = startCloudflared();

  log('⏳ 20 saniye bekleniyor...');
  await sleep(20000);

  currentTunnelUrl = extractTunnelUrl();
  if (!currentTunnelUrl) {
    log('❌ Tunnel URL bulunamadı! Loglar:');
    try { log(fs.readFileSync(TUNNEL_LOG, 'utf8')); } catch {}
    process.exit(1);
  }
  log(`✅ Tunnel URL: ${currentTunnelUrl}`);

  const { vlessUrl, encoded } = writeOutputs(currentUUID, currentTunnelUrl);
  printInfo(currentTunnelUrl, vlessUrl, encoded);

  await keepAliveLoop();
}

process.on('SIGINT', () => {
  log('\n🛑 Durduruluyor...');
  try { execSync('pkill -f "xray run" 2>/dev/null || true', { stdio: 'ignore' }); } catch {}
  try { execSync('pkill -f "cloudflared tunnel" 2>/dev/null || true', { stdio: 'ignore' }); } catch {}
  process.exit(0);
});

main().catch((err) => {
  console.error('❌ Hata:', err);
  process.exit(1);
});
