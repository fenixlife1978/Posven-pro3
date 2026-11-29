const { app, BrowserWindow, ipcMain, dialog, shell, utilityProcess } = require('electron');
const http = require('http');
const https = require('https');
const dgram = require('dgram');
const crypto = require('crypto');
const { X509Certificate } = require('crypto');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { autoUpdater } = require('electron-updater');
const { PosPrinter } = require('electron-pos-printer');

let mainWindow = null;
let splashWindow = null;
let setupWindow = null;
let nextServer = null;
let nextApplication = null; // Retained as null; Next.js runs in serverWorker.
let serverWorker = null;
let serverWorkerPort = null;
let networkConfig = null;
let setupResolver = null;
let serverTls = null;
let trustedServerFingerprint = null;
let lanDiscoveryServer = null;
let serverShuttingDown = false;

const DEFAULT_PORT = 4580;
const LONG_OPERATION_TIMEOUT_MS = 15 * 60 * 1000; // Restauraciones grandes y otras operaciones SQLite prolongadas.

// Una solicitud solo se considera drenada cuando terminó el handler de Next
// y la respuesta HTTP terminó o el cliente desconectó. El cierre nunca debe
// cancelar una transacción SQLite que siga ejecutándose en el handler.
const activeHttpRequests = new Set();
const activeHttpRequestWaiters = [];
const SHUTDOWN_WARNING_MS = 30000;

// La app instalada en Windows no tiene consola visible: sin este registro, un
// fallo del proceso de datos o del certificado TLS no deja ninguna evidencia y
// solo se ve la pantalla de error de la interfaz. Escribir en disco nunca debe
// impedir el arranque, por eso todos los errores del registro se ignoran.
function appendStartupLog(message) {
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(
      path.join(dir, 'posven3-arranque.log'),
      new Date().toISOString() + ' ' + String(message) + os.EOL,
      { encoding: 'utf8' },
    );
  } catch {}
}

function trackHttpRequest(request, response, handler) {
  const state = { handlerDone: false, responseDone: false };
  activeHttpRequests.add(state);
  const releaseIfDone = () => {
    if (!state.handlerDone || !state.responseDone || !activeHttpRequests.delete(state)) return;
    if (activeHttpRequests.size === 0) {
      while (activeHttpRequestWaiters.length) activeHttpRequestWaiters.shift()();
    }
  };
  response.once('finish', () => { state.responseDone = true; releaseIfDone(); });
  response.once('close', () => { state.responseDone = true; releaseIfDone(); });

  try {
    Promise.resolve(handler(request, response))
      .catch(error => {
        console.error('[HTTP] Error no controlado en handler Next.js:', error);
        if (!response.headersSent && !response.destroyed) {
          response.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          response.end(JSON.stringify({ ok: false, error: 'Error interno del servidor POSVEN3.' }));
        } else if (!response.destroyed) {
          response.destroy(error);
        }
      })
      .finally(() => { state.handlerDone = true; releaseIfDone(); });
  } catch (error) {
    state.handlerDone = true;
    if (!response.headersSent && !response.destroyed) {
      response.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ ok: false, error: 'Error interno del servidor POSVEN3.' }));
    }
    releaseIfDone();
  }
}

function waitForActiveHttpRequests() {
  if (activeHttpRequests.size === 0) return Promise.resolve();
  return new Promise(resolve => activeHttpRequestWaiters.push(resolve));
}

function fatalError(title, detail) {
  try { dialog.showErrorBox(title, detail); }
  catch (error) { console.error('[FATAL]', title, detail, error); }
}

function isPrivateIPv4(value) {
  const ip = String(value || '').replace(/^::ffff:/i, '');
  const octets = ip.split('.').map(Number);
  if (octets.length !== 4 || octets.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return octets[0] === 10 ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168) ||
    octets[0] === 127 ||
    (octets[0] === 169 && octets[1] === 254);
}

function isAllowedLanAddress(value) {
  const address = String(value || '').toLowerCase();
  if (address === '::1' || address === '::ffff:127.0.0.1') return true;
  if (isPrivateIPv4(address)) return true;
  return address.startsWith('fc') || address.startsWith('fd') || address.startsWith('fe80:');
}

function getLanIPv4Addresses() {
  const found = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const item of entries || []) {
      // Las direcciones APIPA (169.254.x.x) son privadas para el control de
      // acceso pero no sirven para conectar clientes: saveNetworkConfig ya las
      // rechaza y el servidor no debe anunciarlas como dirección de conexión.
      if (item.family === 'IPv4' && !item.internal && isPrivateIPv4(item.address) && !item.address.startsWith('169.254.')) found.push(item.address);
    }
  }
  return [...new Set(found)];
}

const LAN_DISCOVERY_PORT = 4581;
const LAN_DISCOVERY_REQUEST = 'POSVEN3_DISCOVER_V1';

function startLanDiscovery(port) {
  if (lanDiscoveryServer) { try { lanDiscoveryServer.close(); } catch {} }
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const lastResponseByIp = new Map();
  socket.on('error', error => console.warn('[LAN discovery] UDP:', error.message));
  socket.on('message', (message, remote) => {
    if (message.length !== Buffer.byteLength(LAN_DISCOVERY_REQUEST) ||
        message.toString('utf8') !== LAN_DISCOVERY_REQUEST ||
        !isAllowedLanAddress(remote.address)) return;
    const now = Date.now();
    for (const [ip, timestamp] of lastResponseByIp) {
      if (now - timestamp > 60000) lastResponseByIp.delete(ip);
    }
    if (now - (lastResponseByIp.get(remote.address) || 0) < 750) return;
    // Bound memory even if a LAN client sends requests with many source IPs.
    if (!lastResponseByIp.has(remote.address) && lastResponseByIp.size >= 512) return;
    lastResponseByIp.set(remote.address, now);
    const response = Buffer.from(JSON.stringify({
      // UDP discovery is intentionally unauthenticated: advertise only
      // connection coordinates, never the TLS trust anchor.
      protocol: LAN_DISCOVERY_REQUEST, port: Number(port), addresses: getLanIPv4Addresses(),
      serverName: os.hostname(),
    }));
    socket.send(response, remote.port, remote.address, error => {
      if (error) console.warn('[LAN discovery] Respuesta fallida:', error.message);
    });
  });
  socket.bind(LAN_DISCOVERY_PORT, '0.0.0.0', () => { try { socket.setBroadcast(true); } catch {} });
  lanDiscoveryServer = socket;
}

function discoverLanServers(timeoutMs = 2200) {
  return new Promise(resolve => {
    const socket = dgram.createSocket('udp4');
    const found = new Map();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      try { socket.close(); } catch {}
      resolve([...found.values()]);
    };
    socket.on('error', finish);
    socket.on('message', message => {
      try {
        const data = JSON.parse(message.toString('utf8'));
        const port = Number(data?.port);
        const addresses = [...new Set((Array.isArray(data?.addresses) ? data.addresses : [])
          .map(String).filter(ip => isPrivateIPv4(ip) && !ip.startsWith('127.') && !ip.startsWith('169.254.')))];
        if (data?.protocol !== LAN_DISCOVERY_REQUEST || !Number.isInteger(port) || port < 1024 || port > 65535 ||
            !addresses.length) return;
        const serverName = String(data.serverName || 'POSVEN3').slice(0, 80);
        const key = serverName + '|' + addresses.join(',') + '|' + port;
        found.set(key, { addresses, port, serverName });
      } catch {}
    });
    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
        socket.send(Buffer.from(LAN_DISCOVERY_REQUEST), LAN_DISCOVERY_PORT, '255.255.255.255', error => { if (error) finish(); });
      } catch { finish(); }
    });
    setTimeout(finish, Math.max(500, Math.min(5000, Number(timeoutMs) || 2200)));
  });
}

function readNetworkConfig() {
  const filename = path.join(app.getPath('userData'), 'posven-network.json');
  try {
    const value = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (value?.mode === 'server') {
      const port = Number(value.port || DEFAULT_PORT);
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) return { mode: 'server', port };
    }
    if (value?.mode === 'client') {
      const host = String(value.host || '').trim();
      const port = Number(value.port || DEFAULT_PORT);
      const fingerprint = String(value.fingerprint || '').replace(/[^a-f0-9]/gi, '').toLowerCase();
      if (isPrivateIPv4(host) && Number.isInteger(port) && port >= 1024 && port <= 65535 && /^[a-f0-9]{64}$/.test(fingerprint)) {
        return { mode: 'client', host, port, fingerprint };
      }
    }
  } catch {}
  return null;
}

function saveNetworkConfig(value) {
  const port = Number(value?.port || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('El puerto debe estar entre 1024 y 65535.');
  let config;
  if (value?.mode === 'server') {
    config = { mode: 'server', port };
  } else if (value?.mode === 'client') {
    const host = String(value?.host || '').trim();
    if (!isPrivateIPv4(host) || host.startsWith('127.') || host.startsWith('169.254.')) {
      throw new Error('Indique la IP privada IPv4 del equipo servidor (por ejemplo, 192.168.1.100).');
    }
    const fingerprint = String(value?.fingerprint || '').replace(/[^a-f0-9]/gi, '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error('Ingrese la huella SHA-256 del certificado que muestra el servidor POSVEN3.');
    config = { mode: 'client', host, port, fingerprint };
  } else {
    throw new Error('Seleccione si este equipo será servidor o cliente.');
  }
  const filename = path.join(app.getPath('userData'), 'posven-network.json');
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  return config;
}

function showNetworkSetup() {
  return new Promise((resolve) => {
    setupResolver = resolve;
    setupWindow = new BrowserWindow({
      width: 560, height: 620, resizable: false, minimizable: false, maximizable: false,
      title: 'Configuración de red POSVEN3', backgroundColor: '#f3f4f6', autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, 'preload.js'), nodeIntegration: false, contextIsolation: true },
    });
    const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>POSVEN3 · Red local</title>
<style>
*{box-sizing:border-box}body{margin:0;padding:28px;background:#f3f4f6;color:#172033;font:15px Segoe UI,Arial,sans-serif}
main{max-width:480px;margin:auto;background:white;border:1px solid #d9dee8;border-radius:14px;padding:25px;box-shadow:0 8px 28px #17203312}
h1{margin:0 0 7px;font-size:25px}p{color:#64748b;line-height:1.5}.choice{display:flex;gap:12px;align-items:flex-start;border:1px solid #dbe2ec;border-radius:10px;padding:14px;margin:12px 0;cursor:pointer}.choice input{margin-top:4px}.choice strong{display:block;margin-bottom:4px}.field{margin:15px 0}.field label{display:block;font-weight:600;margin-bottom:7px}.field input{width:100%;padding:12px;border:1px solid #cbd5e1;border-radius:8px;font:inherit}.hint{font-size:12px;color:#64748b}.hidden{display:none}button{width:100%;border:0;border-radius:9px;padding:13px;background:#174ea6;color:white;font-weight:700;font-size:15px;cursor:pointer;margin-top:10px}#error{color:#b91c1c;min-height:22px;font-size:13px}
</style></head><body><main>
<h1>Configurar POSVEN3</h1><p>Selecciona cómo se conectará esta computadora. La base de datos SQLite estará únicamente en el equipo servidor.</p>
<label class="choice"><input type="radio" name="mode" value="server" checked><span><strong>Este equipo será el SERVIDOR</strong><span class="hint">Aloja SQLite y permite que las demás cajas se conecten por la red local.</span></span></label>
<label class="choice"><input type="radio" name="mode" value="client"><span><strong>Este equipo será CLIENTE</strong><span class="hint">Se conecta a la base de datos del servidor. No crea una base de datos independiente.</span></span></label>
<div id="hostBox" class="field hidden"><label for="host">IP del equipo servidor</label><input id="host" placeholder="192.168.1.100" inputmode="decimal"><div class="hint">Usa la IP local que muestra POSVEN3 en la computadora servidor.</div><button type="button" id="discover" style="background:#0f766e">Buscar servidor automáticamente en la LAN</button><div class="hint" id="discoveryStatus" aria-live="polite"></div><select id="serverChoice" class="hidden" aria-label="Seleccionar servidor encontrado" style="width:100%;padding:10px;border:1px solid #cbd5e1;border-radius:8px;margin-top:8px"></select><label for="fingerprint" style="margin-top:12px">Huella SHA-256 del certificado</label><input id="fingerprint" placeholder="Pega aquí la huella de 64 caracteres"><div class="hint">Debe coincidir exactamente con la huella mostrada en el servidor. No aceptes una huella enviada por un desconocido.</div></div>
<div class="field"><label for="port">Puerto</label><input id="port" type="number" min="1024" max="65535" value="4580"></div>
<div id="error"></div><button id="save">Guardar y continuar</button>
<p class="hint">Recomendación: reserva la IP del servidor en el router para evitar que cambie.</p>
</main><script>
const currentNetwork = ${JSON.stringify(networkConfig || { mode: "server", port: DEFAULT_PORT })};
const initialMode = currentNetwork.mode === 'client' ? 'client' : 'server';
document.querySelector('input[name="mode"][value="' + initialMode + '"]').checked = true;
document.getElementById('port').value = String(currentNetwork.port || ${DEFAULT_PORT});
if (initialMode === 'client') {
  document.getElementById('host').value = currentNetwork.host || '';
  document.getElementById('fingerprint').value = currentNetwork.fingerprint || '';
  document.getElementById('hostBox').classList.remove('hidden');
}
document.getElementById('discover').addEventListener('click',async()=>{const status=document.getElementById('discoveryStatus');const choice=document.getElementById('serverChoice');status.textContent='Buscando equipos POSVEN3 en esta red…';choice.classList.add('hidden');try{const servers=await window.electronAPI.discoverLanServers();if(!servers.length){status.textContent='No se encontró servidor. Verifica que esté encendido y que el firewall permita UDP 4581.';return;}choice.innerHTML='';servers.forEach((server,index)=>{const option=document.createElement('option');option.value=String(index);option.textContent=server.serverName+' — '+server.addresses.join(', ');choice.appendChild(option);});const apply=()=>{const chosen=servers[Number(choice.value)||0];document.getElementById('host').value=chosen.addresses[0];document.getElementById('port').value=chosen.port;document.getElementById('fingerprint').value='';document.querySelector('input[name="mode"][value="client"]').checked=true;hostBox.classList.remove('hidden');status.textContent='Servidor encontrado: '+chosen.serverName+'. La dirección se completó automáticamente; introduce manualmente la huella SHA-256 que ves en la pantalla del servidor.';};choice.onchange=apply;if(servers.length>1){choice.classList.remove('hidden');status.textContent='Se encontraron '+servers.length+' servidores. Selecciona el equipo correcto y compara su huella TLS.';}apply();}catch(e){status.textContent=e.message||'No se pudo buscar el servidor.';}});\n\nconst hostBox=document.getElementById('hostBox');document.querySelectorAll('input[name="mode"]').forEach(el=>el.addEventListener('change',()=>{hostBox.classList.toggle('hidden',document.querySelector('input[name="mode"]:checked').value!=='client')}));
document.getElementById('save').addEventListener('click',async()=>{const mode=document.querySelector('input[name="mode"]:checked').value;const host=document.getElementById('host').value.trim();const fingerprint=document.getElementById('fingerprint').value.trim();const port=Number(document.getElementById('port').value);const error=document.getElementById('error');error.textContent='';try{await window.electronAPI.saveNetworkConfig({mode,host,port,fingerprint})}catch(e){error.textContent=e.message||'No se pudo guardar la configuración.'}});
</script></body></html>`;
    setupWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    setupWindow.on('closed', () => {
      setupWindow = null;
      if (setupResolver) { setupResolver(null); setupResolver = null; }
    });
  });
}

ipcMain.handle('save-network-config', (event, value) => {
  if (!setupWindow || event.sender !== setupWindow.webContents) throw new Error('Solicitud de configuración no autorizada.');
  const config = saveNetworkConfig(value);
  const resolve = setupResolver;
  setupResolver = null;
  if (resolve) resolve(config);
  if (setupWindow && !setupWindow.isDestroyed()) setupWindow.close();
  return { ok: true };
});

// El panel se puede abrir desde Ajustes sin reinstalar. Los cambios de rol,
// IP o puerto se aplican tras reiniciar para no dejar sockets/SQLite a medias.
ipcMain.handle('open-network-settings', async (event) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('Solo la ventana principal puede abrir la configuración LAN.');
  }
  if (setupWindow && !setupWindow.isDestroyed()) {
    setupWindow.focus();
    return { opened: true };
  }
  const updated = await showNetworkSetup();
  if (!updated) return { saved: false };
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'info',
    title: 'Configuración LAN guardada',
    message: 'La nueva configuración de red fue guardada.',
    detail: 'POSVEN3 debe reiniciarse para aplicar el modo servidor/cliente, la IP y el puerto. No se modificará ni eliminará la base SQLite.',
    buttons: ['Reiniciar ahora', 'Más tarde'],
    defaultId: 0,
    cancelId: 1,
  });
  if (result.response === 0) {
    app.relaunch();
    app.quit();
  }
  return { saved: true, restartRequired: true };
});

ipcMain.handle('discover-lan-servers', () => discoverLanServers());

// Refuerzo solicitado por /login al montar después de cerrar sesión. En Windows,
// una recarga completa o un diálogo nativo pueden dejar la ventana activa pero
// sin que el contenido web reciba el teclado; aquí se devuelve de forma explícita
// antes de que la página intente enfocar el campo de usuario.
ipcMain.handle('restore-window-focus', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.focus();
  return true;
});

ipcMain.handle('get-network-info', () => ({
  mode: networkConfig?.mode || 'unknown',
  port: networkConfig?.port || null,
  serverHost: networkConfig?.mode === 'client' ? networkConfig.host : null,
  addresses: networkConfig?.mode === 'server' ? getLanIPv4Addresses() : [],
  fingerprint: networkConfig?.mode === 'server' ? serverTls?.fingerprint || null : networkConfig?.fingerprint || null,
  discoveryPort: LAN_DISCOVERY_PORT,
}));

function normalizeFingerprint(value) { return String(value || '').replace(/[^a-f0-9]/gi, '').toLowerCase(); }

function getCertificateFingerprint(certPem) { return normalizeFingerprint(new X509Certificate(certPem).fingerprint256); }

function ensureServerTls() {
  if (process.platform !== 'win32') throw new Error('La generación automática del certificado TLS requiere Windows.');
  const dataDir = path.join(app.getPath('userData'), 'security');
  fs.mkdirSync(dataDir, { recursive: true });
  const pfxPath = path.join(dataDir, 'posven3-server.pfx');
  const cerPath = path.join(dataDir, 'posven3-server.cer');
  const passwordPath = path.join(dataDir, 'posven3-server.pass');
  const tlsFiles = [pfxPath, cerPath, passwordPath];
  if (!tlsFiles.every(file => fs.existsSync(file))) {
    // Recover cleanly from an interrupted first-time certificate setup.
    // Export-PfxCertificate/Export-Certificate may refuse existing partial
    // outputs, so regenerate the set as one unit rather than mixing files.
    for (const file of tlsFiles) fs.rmSync(file, { force: true });
    const password = crypto.randomBytes(32).toString('base64url');
    const safePfx = pfxPath.replace(/'/g, "''");
    const safeCer = cerPath.replace(/'/g, "''");
    // Explicitly load the Certificate provider: with -NoProfile, some Windows
    // installations do not mount Cert:\\CurrentUser\\My automatically.
    const ps = "$ErrorActionPreference='Stop'; Import-Module Microsoft.PowerShell.Security -ErrorAction Stop; if (-not (Get-PSDrive -Name Cert -ErrorAction SilentlyContinue)) { New-PSDrive -Name Cert -PSProvider Certificate -Root '\\' -ErrorAction Stop | Out-Null }; $store='Cert:\\CurrentUser\\My'; if (-not (Test-Path -LiteralPath $store)) { New-Item -Path $store -Force -ErrorAction Stop | Out-Null }; if (-not (Test-Path -LiteralPath $store)) { throw 'No se pudo inicializar el almacén personal de certificados del usuario actual.' }; $cert=New-SelfSignedCertificate -Subject 'CN=POSVEN3-LAN' -DnsName @('localhost',$env:COMPUTERNAME) -CertStoreLocation $store -KeyAlgorithm RSA -KeyLength 3072 -KeyExportPolicy Exportable -HashAlgorithm SHA256 -NotAfter (Get-Date).AddYears(5); $pwd=ConvertTo-SecureString '" + password + "' -AsPlainText -Force; Export-PfxCertificate -Cert $cert -FilePath '" + safePfx + "' -Password $pwd | Out-Null; Export-Certificate -Cert $cert -FilePath '" + safeCer + "' -Type CERT | Out-Null";
    const result = spawnSync('powershell.exe', ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-Command',ps], { encoding:'utf8', windowsHide:true });
    if (result.status !== 0 || !fs.existsSync(pfxPath) || !fs.existsSync(cerPath)) throw new Error('No se pudo generar el certificado TLS local: ' + String(result.stderr || result.stdout || 'PowerShell falló.'));
    fs.writeFileSync(passwordPath, password, { encoding:'utf8', mode:0o600 });
  }
  const certPem = fs.readFileSync(cerPath);
  return { pfx:fs.readFileSync(pfxPath), passphrase:fs.readFileSync(passwordPath,'utf8'), certPem, fingerprint:getCertificateFingerprint(certPem) };
}

function configurePinnedCertificate(fingerprint, allowedHosts) {
  const expected = normalizeFingerprint(fingerprint);
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('No existe una huella TLS válida para esta conexión.');
  trustedServerFingerprint = expected;
  const { session } = require('electron');
  session.defaultSession.setCertificateVerifyProc((request, callback) => {
    try {
      const host = String(request.hostname || '').toLowerCase();
      const actual = getCertificateFingerprint(request.certificate.data);
      callback(allowedHosts.has(host) && actual === trustedServerFingerprint ? 0 : -2);
    } catch { callback(-2); }
  });
}
function showSplash() {
  try {
    splashWindow = new BrowserWindow({
      width: 420, height: 280, frame: false, transparent: false, resizable: false, movable: false,
      alwaysOnTop: true, backgroundColor: '#E6E1D3',
      webPreferences: { nodeIntegration: false, contextIsolation: true },
    });
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:#E6E1D3;font-family:system-ui,sans-serif;color:#1f2937;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px}
.logo{font-size:34px;font-weight:900;letter-spacing:1px}.sub{font-size:12px;opacity:.65;text-transform:uppercase;letter-spacing:2px}
.bar{width:220px;height:6px;background:rgba(0,0,0,.08);border-radius:3px;overflow:hidden;margin-top:8px}.bar:before{content:"";display:block;width:40%;height:100%;background:linear-gradient(90deg,transparent,#6366f1,transparent);animation:slide 1.2s linear infinite}@keyframes slide{from{transform:translateX(-100%)}to{transform:translateX(350%)}}
</style></head><body><div class="logo">PosVEN Pro</div><div class="sub">Cargando sistema…</div><div class="bar"></div></body></html>`;
    splashWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    splashWindow.on('closed', () => { splashWindow = null; });
  } catch (error) { console.warn('No se pudo mostrar splash:', error); }
}

function closeSplash() {
  if (splashWindow && !splashWindow.isDestroyed()) { splashWindow.close(); splashWindow = null; }
}

function createWindow(appUrl) {
  closeSplash();
  mainWindow = new BrowserWindow({
    width: 1280, height: 800, minWidth: 1024, minHeight: 768,
    icon: path.join(__dirname, 'public/posven-logo.png'), title: 'PosVEN Pro - Punto de Venta',
    show: false, backgroundColor: '#E6E1D3', autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), nodeIntegration: false, contextIsolation: true,
      webSecurity: true, spellcheck: false, backgroundThrottling: false,
    },
  });
  mainWindow.loadURL(appUrl).catch(error => fatalError('Error cargando POSVEN3', String(error)));
  const readyTimeout = setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) showSplash();
  }, 1500);
  mainWindow.once('ready-to-show', () => {
    clearTimeout(readyTimeout); closeSplash(); mainWindow.show(); mainWindow.focus();
  });
  // Electron puede devolver el foco a la ventana nativa después de un diálogo
  // del sistema sin dejar enfocado el contenido web. Recuperar el foco del
  // webContents conserva el campo activo y permite volver a escribir en Login.
  mainWindow.on('focus', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.focus();
  });
  // El cierre de sesión recarga la ventana con window.location.replace('/login').
  // Tras esa recarga (o tras cerrar un diálogo nativo) la ventana puede seguir
  // activa mientras el contenido web queda sin foco de teclado: el formulario de
  // acceso se ve pero no admite escritura. webContents.focus() no activa ni
  // eleva la ventana, así que se aplica siempre que la carga termina y no se
  // condiciona a isFocused(): justo después del logout esa comprobación puede
  // ser falsa y era la que dejaba el caso sin corregir.
  mainWindow.webContents.on('did-finish-load', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.focus();
  });
  mainWindow.webContents.on('dom-ready', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.focus();
  });
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    console.error('did-fail-load:', errorCode, errorDescription, validatedURL);
    if (errorCode !== -3) fatalError('No se pudo cargar POSVEN3', errorDescription + ' (código ' + errorCode + ')\nURL: ' + validatedURL);
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('render-process-gone:', details);
    fatalError('La app se cerró inesperadamente', 'Motivo: ' + (details.reason || 'desconocido') + '\nCódigo: ' + (details.exitCode ?? 'n/a'));
  });
  mainWindow.webContents.on('console-message', (_event, level, message) => console.log('🖥️ Renderizado:', message));
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  if (app.isPackaged) {
    mainWindow.setMenu(null);
    autoUpdater.checkForUpdatesAndNotify().catch(error => console.error('Update error:', error));
  }
  mainWindow.on('closed', () => { mainWindow = null; });
}

async function startLocalNextServer(port) {
  const dataDir = path.join(app.getPath('userData'), 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const sqlitePath = path.join(dataDir, 'posven-pro3.sqlite');
  process.env.POSVEN_SQLITE_PATH = sqlitePath;
  serverTls = ensureServerTls();

  // Next.js y better-sqlite3 viven en un UtilityProcess separado. Una consulta
  // síncrona o una importación pesada ya no bloquea el hilo de interfaz Electron.
  serverWorker = utilityProcess.fork(path.join(app.getAppPath(), 'server-worker.js'), [], {
    serviceName: 'POSVEN3 SQLite Server',
    stdio: 'pipe',
    env: {
      ...process.env,
      POSVEN_SQLITE_PATH: sqlitePath,
      POSVEN_NEXT_DIR: app.getAppPath(),
    },
  });
  const activeWorker = serverWorker;
  serverWorker.stdout?.on('data', chunk => {
    const line = String(chunk).trimEnd();
    console.log('[POSVEN3 server]', line);
    appendStartupLog('[servidor] ' + line);
  });
  serverWorker.stderr?.on('data', chunk => {
    const line = String(chunk).trimEnd();
    console.error('[POSVEN3 server]', line);
    appendStartupLog('[servidor:error] ' + line);
  });
  serverWorker.on('error', error => {
    console.error('[POSVEN3 server] Error del proceso utility:', error);
    appendStartupLog('[servidor:error] ' + (error?.message || String(error)));
  });
  serverWorker.on('exit', code => {
    if (serverWorker === activeWorker && !serverShuttingDown) {
      serverWorker = null;
      serverWorkerPort = null;
      console.error('[POSVEN3 server] El proceso SQLite terminó inesperadamente:', code);
      appendStartupLog('[servidor] El proceso SQLite terminó inesperadamente con código ' + code);
      fatalError('Servidor POSVEN3 detenido', 'El proceso independiente de datos se cerró inesperadamente. Las operaciones nuevas no se aceptarán. Reinicia la aplicación y verifica el registro de Windows.');
    }
  });

  serverWorkerPort = await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('El proceso independiente del servidor SQLite excedió 60 segundos al iniciar.')), 60000);
    serverWorker.once('message', message => {
      if (message?.type === 'ready' && Number.isInteger(message.port)) finish(null, message.port);
      else if (message?.type === 'error') finish(new Error(message.error || 'No se pudo iniciar el servidor SQLite.'));
    });
    serverWorker.once('exit', code => finish(new Error('El proceso del servidor SQLite terminó durante el inicio (código ' + code + ').')));
  });

  nextServer = https.createServer({ pfx:serverTls.pfx, passphrase:serverTls.passphrase, minVersion:'TLSv1.2' }, (request, response) => {
    if (serverShuttingDown) {
      response.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Connection': 'close', 'Retry-After': '5' });
      response.end(JSON.stringify({ ok: false, error: 'El servidor POSVEN3 está cerrando. Reintenta cuando vuelva a estar disponible.' }));
      return;
    }
    const hostHeader = String(request.headers.host || '').trim().toLowerCase();
    let requestHost = '';
    let requestPort = 0;
    try {
      const parsedHost = new URL('https://' + hostHeader);
      requestHost = parsedHost.hostname.replaceAll('[', '').replaceAll(']', '');
      requestPort = Number(parsedHost.port || 443);
    } catch {}
    const configuredPort = Number(port);
    const allowedHosts = new Set(['localhost', '127.0.0.1', '::1', ...getLanIPv4Addresses()]);
    if (!allowedHosts.has(requestHost) || requestPort !== configuredPort) {
      response.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ ok: false, error: 'Host no autorizado para el servidor POSVEN3.' }));
      return;
    }
    const requestPath = request.url?.split('?')[0] || '/';
    const isApiMutation = requestPath.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(String(request.method || 'GET').toUpperCase());
    if (isApiMutation) {
      const origin = String(request.headers.origin || '').trim();
      let originMatchesHost = false;
      try {
        const parsedOrigin = new URL(origin);
        originMatchesHost = parsedOrigin.protocol === 'https:' && parsedOrigin.host.toLowerCase() === hostHeader;
      } catch {}
      if (!originMatchesHost) {
        response.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify({ ok: false, error: 'Origen no autorizado para modificar datos de POSVEN3.' }));
        return;
      }
    }
    const remote = request.socket.remoteAddress || '';
    if (!isAllowedLanAddress(remote)) {
      response.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ ok: false, error: 'Acceso permitido únicamente desde la red local.' }));
      return;
    }
    request.headers['x-posven-client-ip'] = remote;
    const proxy = (incoming, outgoing) => new Promise((resolve, reject) => {
      const upstream = http.request({
        hostname: '127.0.0.1',
        port: serverWorkerPort,
        path: incoming.url || '/',
        method: incoming.method || 'GET',
        headers: {
          ...incoming.headers,
          host: incoming.headers.host,
          'x-forwarded-host': incoming.headers.host,
          'x-forwarded-proto': 'https',
        },
      }, upstreamResponse => {
        outgoing.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.statusMessage, upstreamResponse.headers);
        upstreamResponse.on('end', resolve);
        upstreamResponse.on('error', reject);
        upstreamResponse.pipe(outgoing);
      });
      upstream.setTimeout(LONG_OPERATION_TIMEOUT_MS, () => upstream.destroy(new Error('La operación superó el límite de espera de 15 minutos del servidor de datos.')));
      upstream.on('error', error => {
        if (!outgoing.headersSent && !outgoing.destroyed) {
          outgoing.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          outgoing.end(JSON.stringify({ ok: false, error: 'El proceso del servidor de datos no está disponible. Reintenta.' }));
        }
        reject(error);
      });
      incoming.on('aborted', () => upstream.destroy(new Error('El cliente canceló la solicitud.')));
      incoming.pipe(upstream);
    });
    trackHttpRequest(request, response, proxy);
  });

  // El cuerpo de solicitudes grandes debe poder llegar completo al proxy local.
  nextServer.requestTimeout = LONG_OPERATION_TIMEOUT_MS;

  await new Promise((resolve, reject) => {
    nextServer.once('error', reject);
    nextServer.listen(port, '0.0.0.0', resolve);
  });
  startLanDiscovery(port);
  const address = nextServer.address();
  if (!address || typeof address === 'string') throw new Error('No se pudo abrir el servidor LAN de POSVEN3.');
  return address.port;
}

async function stopServerWorker() {
  const worker = serverWorker;
  serverWorker = null;
  serverWorkerPort = null;
  if (!worker) return;
  await new Promise(resolve => {
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { try { worker.kill(); } catch {} finish(); }, 15000);
    worker.once('exit', finish);
    try { worker.postMessage({ type: 'shutdown' }); }
    catch { try { worker.kill(); } catch {} finish(); }
  });
}

async function verifyServer(host, port, expectedFingerprint) {
  const expected = normalizeFingerprint(expectedFingerprint);
  if (!/^[a-f0-9]{64}$/.test(expected)) throw new Error('Falta la huella de seguridad del servidor.');
  const url = 'https://' + host + ':' + port + '/api/pos/health';
  const body = await new Promise((resolve, reject) => {
    const req = https.get(url, { rejectUnauthorized:false, timeout:6000, minVersion:'TLSv1.2' }, response => {
      const peer = response.socket.getPeerCertificate(true);
      const actual = peer?.raw ? normalizeFingerprint(crypto.createHash('sha256').update(peer.raw).digest('hex')) : '';
      if (actual !== expected) { response.destroy(new Error('La huella TLS del servidor no coincide. Conexión rechazada.')); return; }
      let raw=''; response.setEncoding('utf8'); response.on('data', chunk => raw += chunk);
      response.on('end', () => { try { if (response.statusCode < 200 || response.statusCode >= 300) throw new Error('El servidor respondió con HTTP ' + response.statusCode + '.'); resolve(JSON.parse(raw)); } catch(error) { reject(error); } });
    });
    req.on('timeout', () => req.destroy(new Error('Tiempo de espera agotado al verificar el servidor.')));
    req.on('error', reject);
  });
  if (body?.ok !== true || body?.database !== 'sqlite') throw new Error('La IP indicada no corresponde a un servidor POSVEN3 SQLite disponible.');
  return url.replace('/api/pos/health', '');
}

app.whenReady().then(async () => {
  try {
    if (!app.isPackaged) {
      process.env.POSVEN_SQLITE_PATH ||= path.join(app.getPath('userData'), 'data', 'posven-pro3-dev.sqlite');
      createWindow('http://localhost:9002');
      return;
    }

    networkConfig = readNetworkConfig() || await showNetworkSetup();
    if (!networkConfig) { app.quit(); return; }
    appendStartupLog('[arranque] Modo ' + networkConfig.mode + ' puerto ' + networkConfig.port);

    if (networkConfig.mode === 'server') {
      const port = await startLocalNextServer(networkConfig.port);
      appendStartupLog('[arranque] Servidor local listo en https://127.0.0.1:' + port);
      configurePinnedCertificate(serverTls.fingerprint, new Set(['localhost','127.0.0.1','::1',...getLanIPv4Addresses()]));
      createWindow('https://127.0.0.1:' + port);
      const addresses = getLanIPv4Addresses();
      dialog.showMessageBox({
        type: 'info', title: 'Servidor POSVEN3 activo',
        message: 'Esta computadora está funcionando como servidor local.',
        detail: 'Direcciones para conectar las PC clientes:\n' +
          (addresses.length ? addresses.map(ip => 'https://' + ip + ':' + port).join('\n') : 'No se detectó una IP privada IPv4. Verifica la conexión de red.') +
          '\n\nHuella SHA-256 del certificado (compártela por un canal seguro):\n' + serverTls.fingerprint.match(/.{1,2}/g).join(':') + '\n\nMantén esta computadora encendida para que las demás cajas puedan operar.',
      });
    } else {
      let url;
      try {
        url = await verifyServer(networkConfig.host, networkConfig.port, networkConfig.fingerprint);
        configurePinnedCertificate(networkConfig.fingerprint, new Set([networkConfig.host]));
      } catch (connectionError) {
        await dialog.showMessageBox({
          type: 'warning',
          title: 'Servidor POSVEN3 no localizado',
          message: 'No se pudo conectar con ' + networkConfig.host + ':' + networkConfig.port + '.',
          detail: 'Comprueba que la PC servidor esté encendida y en la misma red. Si cambió su IP, actualiza aquí la dirección para volver a conectar.',
          buttons: ['Configurar conexión', 'Salir'],
          defaultId: 0,
          cancelId: 1,
        }).then(async result => {
          if (result.response === 0) networkConfig = await showNetworkSetup();
          else networkConfig = null;
        });
        if (!networkConfig) { app.quit(); return; }
        if (networkConfig.mode === 'server') {
          const port = await startLocalNextServer(networkConfig.port);
          configurePinnedCertificate(serverTls.fingerprint, new Set(['localhost','127.0.0.1','::1',...getLanIPv4Addresses()]));
          createWindow('https://127.0.0.1:' + port);
          const addresses = getLanIPv4Addresses();
          dialog.showMessageBox({
            type: 'info', title: 'Servidor POSVEN3 activo',
            message: 'Esta computadora está funcionando como servidor local.',
            detail: 'Direcciones para conectar las PC clientes:\n' +
              (addresses.length ? addresses.map(ip => 'https://' + ip + ':' + port).join('\n') : 'No se detectó una IP privada IPv4. Verifica la conexión de red.') +
              '\n\nHuella SHA-256 del certificado (compártela por un canal seguro):\n' + serverTls.fingerprint.match(/.{1,2}/g).join(':') +
              '\n\nMantén esta computadora encendida para que las demás cajas puedan operar.',
          });
          return;
        }
        url = await verifyServer(networkConfig.host, networkConfig.port, networkConfig.fingerprint);
        configurePinnedCertificate(networkConfig.fingerprint, new Set([networkConfig.host]));
      }
      createWindow(url);
    }

    app.on('activate', () => {
      if (mainWindow === null && networkConfig) {
        if (networkConfig.mode === 'client') createWindow('https://' + networkConfig.host + ':' + networkConfig.port);
        else if (nextServer?.address()) createWindow('https://127.0.0.1:' + networkConfig.port);
      }
    });
  } catch (error) {
    appendStartupLog('[arranque] Fallo: ' + (error?.stack || String(error)));
    fatalError('No se pudo iniciar POSVEN3', String(error));
    app.quit();
  }
});

// Cierre ordenado del servidor local antes de terminar Electron.
// Primero deja de aceptar conexiones nuevas, permite terminar las solicitudes
// activas y después libera el servidor Next.js. SQLite se cierra al finalizar
// el proceso, una vez que ya no quedan manejadores HTTP ejecutándose.
async function shutdownLocalServer() {
  // Close the dispatch gate before draining the requests already admitted.
  serverShuttingDown = true;
  if (lanDiscoveryServer) {
    try { lanDiscoveryServer.close(); } catch (error) { console.warn('[SHUTDOWN] UDP discovery:', error); }
    lanDiscoveryServer = null;
  }
  const server = nextServer;
  nextServer = null;

  if (server?.listening) {
    const serverClosed = new Promise((resolve) => {
      try {
        // Detiene nuevas conexiones; las solicitudes ya admitidas siguen vivas.
        server.close((error) => {
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') {
            console.error('[SHUTDOWN] Error cerrando servidor HTTPS:', error);
          }
          resolve();
        });
        // Las conexiones keep-alive sin solicitudes no deben bloquear el cierre.
        server.closeIdleConnections?.();
      } catch (error) {
        console.error('[SHUTDOWN] No se pudo iniciar el cierre HTTPS:', error);
        resolve();
      }
    });

    let warningTimer;
    const warningElapsed = new Promise(resolve => {
      warningTimer = setTimeout(() => resolve(true), SHUTDOWN_WARNING_MS);
    });
    const drained = await Promise.race([
      waitForActiveHttpRequests().then(() => true),
      warningElapsed,
    ]);
    clearTimeout(warningTimer);

    if (!drained) {
      console.warn('[SHUTDOWN] Continúan solicitudes HTTP activas:', activeHttpRequests.size);
      try {
        await dialog.showMessageBox({
          type: 'warning',
          title: 'POSVEN3 está terminando operaciones',
          message: 'Hay operaciones que todavía no han terminado.',
          detail: 'El servidor seguirá esperando sin interrumpir las solicitudes ni las transacciones SQLite. No apagues el equipo ni fuerces el cierre mientras se completa este proceso.',
          buttons: ['Continuar esperando'],
          defaultId: 0,
          noLink: true,
        });
      } catch (error) {
        console.warn('[SHUTDOWN] No se pudo mostrar el aviso de espera:', error);
      }
      await waitForActiveHttpRequests();
    }

    // Solo después de que los handlers terminaron se eliminan sockets
    // keep-alive restantes. Nunca se abortan conexiones con operaciones activas.
    server.closeAllConnections?.();
    await serverClosed;
  }

  // Las solicitudes externas ya fueron drenadas; ahora cerramos Next.js y
  // SQLite dentro del proceso utility independiente.
  await stopServerWorker();
  nextApplication = null;

  serverTls = null;
  trustedServerFingerprint = null;
}

let shutdownStarted = false;
let shutdownComplete = false;

app.on('before-quit', (event) => {
  if (shutdownComplete) return;
  event.preventDefault();
  if (shutdownStarted) return;
  shutdownStarted = true;

  shutdownLocalServer()
    .catch((error) => console.error('[SHUTDOWN] Cierre local incompleto:', error))
    .finally(() => {
      shutdownComplete = true;
      app.quit();
    });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

ipcMain.on('print-ticket', (_event, printData) => {
  const options = {
    preview: false, width: '80mm', margins: { top: 0, bottom: 0, left: 0, right: 0 },
    printerName: 'Roccia RC-8002', timeOutPerLine: 400, silent: true,
  };
  PosPrinter.print(printData, options)
    .then(() => console.log('✅ Impresión completada en Roccia RC-8002'))
    .catch(error => console.error('❌ Error de hardware en Roccia:', error));
});

ipcMain.handle('select-backup-file', async () => {
  if (!mainWindow || mainWindow.isDestroyed()) return { canceled: true };
  try {
    // Abrir desde Documentos evita heredar Descargas como carpeta inicial,
    // que puede bloquear el diálogo cuando Windows está indexando/sincronizando.
    let defaultPath = app.getPath('documents');
    try { await fs.promises.access(defaultPath, fs.constants.R_OK); }
    catch { defaultPath = app.getPath('userData'); }
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Seleccionar respaldo POSVEN',
      defaultPath,
      buttonLabel: 'Validar respaldo',
      properties: ['openFile'],
      filters: [
        { name: 'Respaldos POSVEN', extensions: ['json'] },
        { name: 'Todos los archivos', extensions: ['*'] },
      ],
    });
    if (result.canceled || !result.filePaths?.[0]) return { canceled: true };
    const selectedPath = result.filePaths[0];
    const stat = await fs.promises.stat(selectedPath);
    // Sin tope de tamaño por defecto: la cantidad de ventas, movimientos o MB
    // no debe impedir cargar un respaldo. Solo un operador que configure
    // POSVEN_MAX_BACKUP_BYTES aplica un límite técnico explícito.
    const configuredMaxBytes = Number(process.env.POSVEN_MAX_BACKUP_BYTES);
    const hasConfiguredLimit = Number.isSafeInteger(configuredMaxBytes) && configuredMaxBytes >= 1024 * 1024;
    if (!stat.isFile() || stat.size <= 0 || (hasConfiguredLimit && stat.size > configuredMaxBytes)) {
      throw new Error(hasConfiguredLimit
        ? 'El respaldo supera el límite de tamaño configurado en POSVEN_MAX_BACKUP_BYTES.'
        : 'El archivo de respaldo está vacío o no es un archivo válido.');
    }
    return {
      canceled: false,
      name: path.basename(selectedPath),
      content: await fs.promises.readFile(selectedPath, 'utf8'),
    };
  } catch (error) {
    console.error('[POSVEN3] Error seleccionando respaldo:', error);
    return { canceled: false, error: error?.message || 'No se pudo leer el archivo seleccionado.' };
  }
});

ipcMain.handle('get-app-version', () => app.getVersion());
