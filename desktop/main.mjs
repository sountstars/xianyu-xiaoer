// 桌面端：在 Electron 里直接运行回复服务，用独立窗口打开后台页面。
// 关闭窗口只是隐藏到托盘，AI 继续在后台回复；从托盘菜单“退出”才真正停止。
import { app, BrowserWindow, Menu, Notification, Tray, nativeImage, shell } from 'electron';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Bot } from '../src/bot.js';
import { notify } from '../src/notify.js';
import { Store } from '../src/store.js';
import { createApp } from '../src/web/server.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const SMOKE = process.env.XX_SMOKE; // 自测模式：不显示窗口，截图后退出（打包后验证用）
const HIDDEN = Boolean(process.env.XX_HIDDEN); // 测试用：不显示窗口和托盘，一直运行
const GUITEST = Boolean(process.env.XX_GUITEST); // 自测托盘菜单、关窗隐藏、通知、开机自启，然后退出
let trayMenu; // 最近一次的托盘菜单（自测时要用）
const notified = [];
let win, tray, store, bot, server, url;
let quitting = false;

if (!app.requestSingleInstanceLock()) app.quit(); // 只允许开一个，再次打开时唤出已有窗口
app.on('second-instance', () => show());

/** 系统通知 + 用户配置的 Webhook 通知（钉钉、飞书等）都发 */
async function desktopNotify(cfg, event, title, body) {
  if (cfg?.events?.[event] !== false && Notification.isSupported() && !SMOKE && !HIDDEN) {
    const n = new Notification({ title: `鱼小二 · ${title}`, body: String(body).slice(0, 200), silent: GUITEST });
    notified.push(event);
    n.on('click', () => show(event === 'human' ? 'chats' : event === 'account' ? 'accounts' : 'home'));
    n.show();
  }
  return notify(cfg, event, title, body);
}

function show(page) {
  if (!win) return;
  if (page) win.loadURL(`${url}/#${page}`);
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  const needSetup = !store.config.ai.apiKey && store.config.ai.provider !== 'claude';
  win = new BrowserWindow({
    width: 1280, height: 840, minWidth: 900, minHeight: 600, show: false, title: '鱼小二',
    backgroundColor: '#f6f6f3', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  // 第一次打开（还没填 AI Key）直接进设置页
  win.loadURL(`${url}/${needSetup ? '#settings' : '#home'}`);
  win.once('ready-to-show', () => { if (!SMOKE && !HIDDEN && !GUITEST) win.show(); });
  // 后台页面里的外部链接（闲鱼商品页、模型官网）用系统浏览器打开，窗口只显示本地后台
  win.webContents.setWindowOpenHandler(({ url: u }) => { if (/^https?:/.test(u)) shell.openExternal(u); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, u) => { if (!u.startsWith(url)) { e.preventDefault(); if (/^https?:/.test(u)) shell.openExternal(u); } });
  win.on('close', e => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!store.state.hintedTray && Notification.isSupported() && !SMOKE && !GUITEST) {
      new Notification({ title: '鱼小二还在后台运行', body: '会继续自动回复买家。要完全退出，请在托盘 / 菜单栏图标里点“退出”。' }).show();
      store.state.hintedTray = true;
      store.saveState();
    }
  });
}

function buildTray() {
  const icon = nativeImage.createFromPath(join(here, process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png'));
  tray = new Tray(icon);
  tray.setToolTip('鱼小二 · 闲鱼 AI 客服');
  const refresh = () => {
    const accounts = bot.accountsView();
    const online = accounts.filter(a => a.status === 'online').length;
    tray.setContextMenu(trayMenu = Menu.buildFromTemplate([
      { label: `${online}/${accounts.length} 个账号在线`, enabled: false },
      { type: 'separator' },
      { label: '打开鱼小二', click: () => show() },
      { label: '会话', click: () => show('chats') },
      { label: '设置（AI Key 等）', click: () => show('settings') },
      { type: 'separator' },
      { label: '自动回复', type: 'checkbox', checked: store.config.reply.enabled, click: m => { store.config.reply.enabled = m.checked; store.saveConfig(); } },
      { label: '开机自动启动', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin, click: m => app.setLoginItemSettings({ openAtLogin: m.checked, openAsHidden: true }) },
      { type: 'separator' },
      { label: '退出鱼小二（停止自动回复）', click: () => { quitting = true; app.quit(); } },
    ]));
  };
  refresh();
  bot.on('update', u => { if (u.kind === 'account') refresh(); });
  tray.on('click', () => (process.platform === 'win32' ? show() : tray.popUpContextMenu()));
}

app.whenReady().then(async () => {
  store = new Store(process.env.XX_DATA || join(app.getPath('userData'), 'data'));
  bot = new Bot(store, { notifyImpl: desktopNotify });
  server = createApp(bot);
  // 随机端口，只监听本机，避免和别的程序冲突
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
  if (process.platform === 'darwin' && (SMOKE || HIDDEN)) app.dock?.hide();
  else if (process.platform === 'darwin') app.dock?.setIcon(nativeImage.createFromPath(join(here, 'icon.png')));
  createWindow();
  if (!SMOKE && !HIDDEN) buildTray(); // 自测模式也会建托盘
  bot.startAll();

  if (GUITEST) {
    // 自测桌面端特有的行为：托盘菜单、关窗隐藏、系统通知、开机自启
    const r = {};
    const item = label => trayMenu.items.find(i => i.label.startsWith(label));
    try {
      await new Promise(res => win.webContents.once('did-finish-load', res));
      win.close(); // 关窗应该只是隐藏
      r.closeHides = !win.isDestroyed() && !win.isVisible();
      r.menu = trayMenu.items.filter(i => i.label).map(i => i.label);
      const before = store.config.reply.enabled;
      item('自动回复').click({ checked: !before });
      r.toggleReply = store.config.reply.enabled === !before;
      item('自动回复').click({ checked: before });
      const loginBefore = app.getLoginItemSettings().openAtLogin;
      item('开机自动启动').click({ checked: !loginBefore });
      r.loginItem = app.getLoginItemSettings().openAtLogin === !loginBefore;
      app.setLoginItemSettings({ openAtLogin: loginBefore }); // 恢复原状
      r.loginRestored = app.getLoginItemSettings().openAtLogin === loginBefore;
      r.notifySupported = Notification.isSupported();
      await desktopNotify({ events: {} }, 'human', '自测通知', '这是鱼小二的自测，可以忽略');
      r.notified = notified.includes('human');
      item('会话').click(); // 菜单“会话”：显示窗口并跳到会话页
      await new Promise(res => setTimeout(res, 800));
      r.menuOpensChats = win.webContents.getURL().endsWith('#chats');
      r.ok = r.closeHides && r.toggleReply && r.loginItem && r.loginRestored && r.notified && r.menuOpensChats;
    } catch (e) { r.error = e.message; }
    console.log(JSON.stringify(r));
    // Windows 上 GUI 程序的控制台输出常常拿不到，结果同时写文件（XX_GUITEST 给的是路径时）
    if (process.env.XX_GUITEST !== '1') writeFileSync(process.env.XX_GUITEST, JSON.stringify(r));
    quitting = true; bot.stopAll(); store.flush();
    app.exit(r.ok ? 0 : 1);
  }

  if (SMOKE) {
    // 自测：确认后台接口可用、页面渲染出内容，然后截图退出
    let code = 0;
    try {
      const ov = await (await fetch(`${url}/api/overview`)).json();
      await new Promise(r => win.webContents.once('did-finish-load', r));
      await new Promise(r => setTimeout(r, 1500));
      const text = await win.webContents.executeJavaScript('document.querySelector("main").innerText');
      const img = await win.webContents.capturePage();
      writeFileSync(SMOKE, img.toPNG());
      console.log(JSON.stringify({ ok: true, node: process.versions.node, electron: process.versions.electron, accounts: ov.accounts.length, mainText: text.slice(0, 60) }));
      if (!/设置|总览/.test(text)) throw new Error('页面没有渲染出内容');
    } catch (e) {
      console.error('SMOKE FAIL', e.message);
      code = 1;
    }
    quitting = true;
    bot.stopAll();
    store.flush();
    app.exit(code);
  }
});

app.on('activate', () => show()); // macOS 点程序坞图标
app.on('window-all-closed', e => e.preventDefault?.()); // 窗口全关了也不退出，继续在托盘运行
app.on('before-quit', () => { quitting = true; bot?.stopAll(); store?.flush(); server?.close(); });
