import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, Menu, Tray, shell, nativeImage, dialog } from 'electron';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, '..');

// Prevent child-process ICU descriptor / GPU disk cache errors on Windows
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
if (process.env.WA_USER_DATA_DIR) {
  app.setPath('userData', path.resolve(process.env.WA_USER_DATA_DIR));
}

function getUserDataDir() {
  return process.env.WA_USER_DATA_DIR ? path.resolve(process.env.WA_USER_DATA_DIR) : app.getPath('userData');
}

function writeAppLog(line) {
  try {
    const dir = getUserDataDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'app.log'), `[${new Date().toISOString()}] ${line}\n`);
  } catch { /* ignore */ }
}

writeAppLog(`Booting Electron (packaged=${app.isPackaged})...`);

const gotLock = process.env.WA_SKIP_SINGLE_INSTANCE === '1' ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  writeAppLog('Exiting: another instance already holds single-instance lock.');
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let tray = null;
let isQuitting = false;

function ensurePackagedFiles() {
  if (!app.isPackaged && !process.env.WA_USER_DATA_DIR) return;
  const userData = getUserDataDir();
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(path.join(userData, 'data'), { recursive: true });
  fs.mkdirSync(path.join(userData, 'config'), { recursive: true });

  const copyIfMissing = (src, dest) => {
    if (fs.existsSync(src) && !fs.existsSync(dest)) {
      fs.copyFileSync(src, dest);
    }
  };

  const resDir = app.isPackaged ? process.resourcesPath : APP_DIR;
  copyIfMissing(path.join(resDir, 'config.yaml'), path.join(userData, 'config.yaml'));
  copyIfMissing(path.join(resDir, '.env.example'), path.join(userData, '.env'));

  process.env.WA_ROOT_DIR = userData;
  process.env.WA_ENV_PATH = path.join(userData, '.env');
  process.env.DATA_DIR = path.join(userData, 'data');
}

async function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/api/status`);
      if (res.ok) return true;
    } catch { /* server not listening yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function createWindow(dashboardUrl) {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 920,
    minHeight: 620,
    backgroundColor: '#0b1120',
    title: 'WhatsApp AI Agent',
    autoHideMenuBar: true,
    webPreferences: {
      plugins: true,
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  mainWindow.loadURL(dashboardUrl);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(dashboardUrl)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1000,
          height: 760,
          backgroundColor: '#0b1120',
          autoHideMenuBar: true,
          webPreferences: { plugins: true, nodeIntegration: false, contextIsolation: true }
        }
      };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting && tray) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

function createTray(dashboardUrl) {
  try {
    // 16x16 green rounded square SVG data URL for system tray
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#16a34a"/><text x="16" y="22" font-family="Arial" font-size="16" font-weight="bold" fill="#ffffff" text-anchor="middle">W</text></svg>`;
    const icon = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
    tray = new Tray(icon);
    tray.setToolTip('WhatsApp AI Agent');
    tray.setContextMenu(Menu.buildFromTemplate([
      {
        label: 'Open Dashboard',
        click: () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
          } else {
            createWindow(dashboardUrl);
          }
        }
      },
      { type: 'separator' },
      {
        label: 'Quit WhatsApp AI Agent',
        click: () => {
          isQuitting = true;
          app.quit();
        }
      }
    ]));
    tray.on('double-click', () => {
      if (mainWindow) {
        mainWindow.show();
        mainWindow.focus();
      }
    });
  } catch { /* tray optional */ }
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.on('before-quit', async () => {
  isQuitting = true;
  try {
    const db = await import('../src/db.js');
    db.closeDb();
  } catch { /* ignore */ }
});

app.whenReady().then(async () => {
  try {
    ensurePackagedFiles();
    writeAppLog('Starting WhatsApp AI Agent...');
    process.env.DASHBOARD_ENABLED = 'true';
    process.env.DASHBOARD_HOST = '127.0.0.1';
    const port = process.env.DASHBOARD_PORT || '3200';
    process.env.DASHBOARD_PORT = port;
    const dashboardUrl = `http://127.0.0.1:${port}`;

    // Start the full wa-agent backend (SQLite, Baileys, Drive sync, Dashboard HTTP server)
    import('../src/index.js').catch((err) => {
      writeAppLog(`Backend error: ${err.stack || err.message}`);
      console.error('Backend error:', err);
    });

    const ready = await waitForServer(dashboardUrl);
    writeAppLog(`Dashboard ready: ${ready} (${dashboardUrl})`);
    createTray(dashboardUrl);
    createWindow(dashboardUrl);
  } catch (err) {
    writeAppLog(`Startup fatal: ${err.stack || err.message}`);
    dialog.showErrorBox('WhatsApp AI Agent failed to start', err.message || String(err));
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !tray) {
    app.quit();
  }
});
