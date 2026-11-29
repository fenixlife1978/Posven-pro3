const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const login = fs.readFileSync(path.join(root, 'src/app/login/page.tsx'), 'utf8');
const store = fs.readFileSync(path.join(root, 'src/lib/db-store.ts'), 'utf8');
const desktop = fs.readFileSync(path.join(root, 'main.js'), 'utf8');

test('login descarta el identificador de sesión de pestaña anterior antes de validar sesión', () => {
  const clear = login.indexOf('sessionStorage.removeItem(POSVEN_TAB_SESSION_KEY)');
  const install = login.indexOf('installLoginTabSessionFetch();', clear);
  const check = login.indexOf('fetch("/api/auth/session"', install);
  assert.ok(clear >= 0, 'debe limpiar el identificador anterior');
  assert.ok(install > clear, 'debe instalar el fetch después de limpiar');
  assert.ok(check > install, 'debe comprobar la sesión después de limpiar');
});

test('login tiene límite de espera y cancela las peticiones al desmontar', () => {
  assert.match(login, /AbortController/);
  assert.match(login, /setTimeout\(\(\) => controller\.abort\(\), 10000\)/);
  assert.match(login, /controller\.abort\(\)/);
});

test('el login enfoca el campo una sola vez al presentar el formulario', () => {
  assert.match(login, /requestAnimationFrame/);
  assert.match(login, /field\.focus\(\{ preventScroll: true \}\)/);
  assert.match(login, /posven-login-identifier/);
  assert.match(login, /posven-login-password/);
  assert.doesNotMatch(login, /delays = \[0, 80, 220, 450, 850\]/);
  assert.doesNotMatch(login, /setTimeout\(focusField/);
  // Los campos nunca se bloquean ni se desbloquean por código: el login ya no
  // necesita redes de seguridad sobre disabled/readOnly ni reenfoques por clic.
  assert.doesNotMatch(login, /disabled=\{false\}/);
  assert.doesNotMatch(login, /field\.disabled = false/);
  assert.doesNotMatch(login, /readOnly=\{false\}/);
  assert.doesNotMatch(login, /unlockLoginFields/);
  assert.doesNotMatch(login, /ensureFieldFocus/);
  assert.doesNotMatch(login, /reactivateLoginForm/);
  assert.doesNotMatch(login, /restoreWindowFocus/);
  assert.match(login, /pointer-events-none absolute left-4/);
});

test('sondeos SQLite de fondo se serializan y se suspenden con ventana oculta', () => {
  assert.match(store, /sqlitePollingTaskActive/);
  assert.match(store, /document\.visibilityState === 'hidden'/);
  assert.match(store, /document\.addEventListener\('visibilitychange'/);
});

test('Electron devuelve el foco del teclado al contenido web al recuperar la ventana', () => {
  assert.match(desktop, /mainWindow\.on\('focus',[\s\S]*?mainWindow\.webContents\.focus\(\)/);
});

test('el cierre de sesión recupera el foco tras la recarga completa de /login', () => {
  // La ventana sigue activa tras window.location.replace('/login'), por lo que
  // el evento 'focus' no se dispara: el foco del contenido debe restaurarse en
  // cada carga completa (did-finish-load) y no solo al recuperar la ventana.
  assert.match(desktop, /webContents\.on\('did-finish-load',[\s\S]*?webContents\.focus\(\)/);
  // Justo después del logout isFocused() puede ser falso y dejaba el login sin
  // teclado; la restauración del foco no puede depender de esa comprobación.
  assert.doesNotMatch(desktop, /if \(!mainWindow\.isFocused\(\)\) return;/);
});

test('el cierre de sesión se confirma dentro de la app y no con un diálogo nativo', () => {
  const page = fs.readFileSync(path.join(root, 'src/app/page.tsx'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'preload.js'), 'utf8');
  // confirm() abre una ventana modal del sistema que puede dejar el login sin
  // foco de teclado; la confirmación ahora es un AlertDialog de la propia app.
  assert.doesNotMatch(page, /confirm\('¿Cerrar sesión del sistema\?'\)/);
  assert.match(page, /<AlertDialog open=\{logoutConfirmOpen\}/);
  assert.match(page, /const requestLogout = \(\) => setLogoutConfirmOpen\(true\)/);
  assert.match(page, /<AlertDialogAction onClick=\{handleLogout\}/);
  const dialogMounts = page.match(/\{logoutConfirmDialog\}/g) || [];
  assert.ok(dialogMounts.length >= 2, 'la confirmación debe estar en la apertura de caja y en la pantalla principal');
  const directLogoutUses = page.match(/onClick=\{handleLogout\}/g) || [];
  assert.equal(directLogoutUses.length, 1, 'solo la acción del diálogo debe ejecutar el cierre de sesión');
  // Refuerzos de foco que ya no hacen falta: sin diálogo nativo, la única
  // restauración necesaria es la del contenido web tras una recarga completa.
  assert.doesNotMatch(desktop, /restore-window-focus/);
  assert.doesNotMatch(desktop, /webContents\.on\('dom-ready'/);
  assert.doesNotMatch(preload, /restoreWindowFocus/);
});

test('los avisos previos a volver al login se muestran dentro de la app', () => {
  const page = fs.readFileSync(path.join(root, 'src/app/page.tsx'), 'utf8');
  // alert() abre una ventana modal del sistema igual que confirm(): el acceso
  // restringido y los fallos de apertura de caja deben avisar con un toast de
  // la propia app para no dejar el login sin foco de teclado.
  assert.doesNotMatch(page, /\balert\(/);
  assert.match(page, /import \{ toast \} from '@\/hooks\/use-toast'/);
  const destructiveToasts = page.match(/variant: 'destructive'/g) || [];
  assert.ok(destructiveToasts.length >= 3, 'los tres avisos deben usar el toast de la app');
  assert.match(page, /title: 'Acceso restringido'/);
  assert.match(page, /Su usuario no tiene una caja asignada\./);
  assert.match(page, /title: 'No se puede abrir la caja'/);
  assert.match(page, /No se pudo identificar la caja asignada en SQLite local/);
  assert.match(page, /title: 'No se abrió la caja'/);
  assert.match(page, /SQLite local no confirmó la apertura\. La caja permanece cerrada\./);
  // El aviso de acceso restringido se lanza antes de regresar al login.
  const restricted = page.indexOf("title: 'Acceso restringido'");
  const backToLogin = page.indexOf("router.push('/login')", restricted);
  assert.ok(restricted >= 0 && backToLogin > restricted, 'el aviso debe mostrarse antes de volver al login');
});
