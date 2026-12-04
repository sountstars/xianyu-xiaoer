// 网页后台的真实点击测试：用无头 Chrome（调试协议，零依赖）像人一样输入、点按钮，再核对后端数据。
// 用法: node test/ui-e2e.mjs   需要本机装有 Chrome / Chromium / Edge（可用 CHROME_PATH 指定）
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMockXianyu } from './mock-xianyu.mjs';

const CHROME = process.env.CHROME_PATH || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', 'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(existsSync);
if (!CHROME) { console.log('没有找到 Chrome，跳过界面测试'); process.exit(0); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
let step = 0;
const ok = s => console.log(`✓ ${++step}. ${s}`);

// ---------- 后端：模拟闲鱼 + 模拟大模型 + 模拟通知 + 真实后台 ----------
const xy = await startMockXianyu();
process.env.XY_API_BASE = xy.httpBase; process.env.XY_PASSPORT_BASE = xy.httpBase; process.env.XY_WS_URL = xy.wsUrl;
const llm = createServer((req, res) => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => res.end(JSON.stringify({ choices: [{ message: { content: /便宜/.test(JSON.parse(b).messages.at(-1).content) ? '你心理价位多少' : '在的' } }] }))); });
const hooks = [];
const hook = createServer((req, res) => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => { hooks.push(JSON.parse(b)); res.end('{}'); }); });
await new Promise(r => llm.listen(0, '127.0.0.1', r));
await new Promise(r => hook.listen(0, '127.0.0.1', r));
const { Store } = await import('../src/store.js');
const { Bot } = await import('../src/bot.js');
const { createApp } = await import('../src/web/server.js');
const dir = mkdtempSync(join(tmpdir(), 'xx-ui-'));
const store = new Store(dir);
Object.assign(store.config.reply, { delayMin: 0, delayMax: 0, mergeWindow: 0.3 });
const bot = new Bot(store);
const server = createApp(bot);
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// ---------- 极简 CDP 客户端 ----------
const port = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${join(dir, 'chrome')}`, '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
let wsUrl;
for (let i = 0; i < 100 && !wsUrl; i++) { await sleep(100); try { wsUrl = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page')?.webSocketDebuggerUrl; } catch { /* 还没启动 */ } }
// 任何一步卡住都不能让测试永远挂着（CI 上会一直占着机器）：Chrome 起不来直接失败，整体限时 3 分钟
const killer = setTimeout(() => { console.error('❌ 界面测试超过 3 分钟，强制结束'); chrome.kill('SIGKILL'); process.exit(1); }, 180000);
killer.unref();
if (!wsUrl) { chrome.kill('SIGKILL'); console.error('❌ Chrome 没有启动成功（拿不到调试地址）'); process.exit(1); }
const ws = new WebSocket(wsUrl);
await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Error('连不上 Chrome 调试接口')); setTimeout(() => fail(new Error('连接 Chrome 调试接口超时')), 10000); });
let seq = 0;
const pending = new Map();
const dialogs = [];
ws.onmessage = e => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Page.javascriptDialogOpening') { dialogs.push(m.params.message); cdp('Page.handleJavaScriptDialog', { accept: true }); }
};
const cdp = (method, params = {}) => new Promise(r => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
await cdp('Page.enable');
await cdp('Runtime.enable');
const js = async expr => {
  const r = await cdp('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(`页面脚本出错：${r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text}`);
  return r.result?.result?.value;
};
const until = async (expr, ms = 5000, what = expr) => { const end = Date.now() + ms; while (Date.now() < end) { if (await js(`return Boolean(${expr})`)) return; await sleep(80); } throw new Error(`等待超时：${what}`); };
const go = async hash => { await cdp('Page.navigate', { url: `${base}/?nolive&r=${++seq}#${hash}` }); await until(`document.querySelector('main h1')`, 5000, `打开 ${hash}`); await sleep(150); };
/** 模拟真人输入：赋值并触发 input 事件 */
const type = (sel, value) => js(`const el = document.querySelector(${JSON.stringify(sel)}); el.focus(); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));`);
const click = sel => js(`const el = [...document.querySelectorAll(${JSON.stringify(sel.split('::')[0])})].find(e => ${sel.includes('::') ? `e.textContent.includes(${JSON.stringify(sel.split('::')[1])})` : 'true'}); if (!el) throw new Error('找不到 ${sel.replace(/'/g, '')}'); el.click();`);
/** 等后端数据满足条件（点完保存，请求是异步的，慢机器上要等） */
const waitFor = async (fn, ms = 5000, what = '后端数据') => { const end = Date.now() + ms; while (Date.now() < end) { try { if (fn()) return; } catch { /* 还没就绪 */ } await sleep(80); } throw new Error(`等待超时：${what}`); };
const toast = () => js(`return document.querySelector('#toast').textContent`);

try {
  // 1. 首次进入总览：出现新手引导
  await go('home');
  assert.ok(await js(`return document.body.innerText.includes('还差几步就能开始')`));
  ok('首次打开显示新手引导');

  // 2. 设置 AI：点预设按钮自动填地址，填 Key，保存
  await go('settings');
  await click('button::DeepSeek');
  assert.equal(await js(`return document.querySelector('#aiBase').value`), 'https://api.deepseek.com/v1');
  await type('#aiBase', `http://127.0.0.1:${llm.address().port}/v1`);
  await type('#aiKey', 'sk-ui-test-9999');
  await click('button[onclick="saveAi()"]');
  await until(`document.querySelector('#toast').textContent.includes('已保存')`);
  assert.deepEqual([store.config.ai.provider, store.config.ai.model, store.config.ai.apiKey], ['openai', 'deepseek-chat', 'sk-ui-test-9999']);
  await go('settings');
  assert.equal(await js(`return document.querySelector('#aiKey').value`), '••••9999', '再次打开只显示末尾 4 位');
  await click('button[onclick="saveAi()"]'); // 原样保存打码的 Key 不能把真 Key 覆盖掉
  await until(`document.querySelector('#toast').textContent.includes('已保存')`);
  assert.equal(store.config.ai.apiKey, 'sk-ui-test-9999');
  ok('设置页：点“DeepSeek”自动填地址和模型，填 Key 保存；再次打开打码显示，原样保存不会覆盖真 Key');

  // 3. 回复策略和通知
  await type('#rMin', '0'); await type('#rMax', '0'); await type('#rWelcome', '你好，{title} 还在的');
  await click('button[onclick="saveReply()"]');
  await waitFor(() => store.config.reply.welcome === '你好，{title} 还在的', 5000, '回复策略保存');
  assert.equal(store.config.reply.welcome, '你好，{title} 还在的');
  await js(`document.querySelector('#nType').value = 'webhook'`);
  await type('#nUrl', `http://127.0.0.1:${hook.address().port}/`);
  await click('button[onclick="saveNotify()"]');
  await waitFor(() => store.config.notify.type === 'webhook', 5000, '通知配置保存');
  await click('button::发送测试');
  await until(`document.querySelector('#toast').textContent.includes('测试通知已发送')`);
  assert.equal(hooks.at(-1).title, '测试通知');
  ok('回复策略保存生效；通知配置保存后点“发送测试”，Webhook 真的收到了');

  // 4. 添加账号（粘贴 Cookie）→ 连上闲鱼
  await go('accounts');
  await type('#accName', '界面测试号');
  await type('#accCookie', 'no-unb-here');
  await click('button.primary::添加并连接');
  await until(`document.querySelector('#toast').textContent.includes('unb')`, 3000, 'Cookie 格式错误提示');
  await type('#accCookie', xy.cookie);
  await click('button.primary::添加并连接');
  await waitFor(() => store.config.accounts.length === 1, 5000, '账号已添加');
  await go('accounts');
  await until(`document.body.innerText.includes('在线')`, 6000, '账号在线');
  ok('添加账号：Cookie 格式不对会提示；正确的 Cookie 添加后显示“在线”');

  // 5. 商品：添加、设底价、开自动发货、补卡密；底价高于标价要报错
  await go('items');
  await type('#newItem', 'https://www.goofish.com/item?id=700000000001&spm=x');
  await click('button.primary::添加');
  await until(`document.querySelector('#f-700000000001')`, 3000, '商品卡片出现');
  await type('#p-700000000001', '120'); await type('#f-700000000001', '150');
  await js(`[...document.querySelectorAll('button.primary')].find(b => b.textContent === '保存').click()`);
  await until(`document.querySelector('#toast').textContent.includes('底价不能高于标价')`, 3000, '底价校验提示');
  await type('#f-700000000001', '80');
  await type('#n-700000000001', '支持面交');
  await js(`document.querySelector('#de-700000000001').checked = true`);
  await type('#da-700000000001', 'CARD-1\nCARD-2\n\n');
  await js(`[...document.querySelectorAll('button.primary')].find(b => b.textContent === '保存').click()`);
  await waitFor(() => store.config.items['700000000001'].delivery?.cards?.length === 2, 5000, '商品保存');
  const it = store.config.items['700000000001'];
  assert.deepEqual([it.price, it.floorPrice, it.notes, it.delivery.enabled, it.delivery.cards], [120, 80, '支持面交', true, ['CARD-1', 'CARD-2']]);
  ok('商品：粘贴商品链接自动识别 ID；底价高于标价会提示；底价、说明、自动发货、卡密都保存了');

  // 6. 关键词规则：添加一条、保存；空规则要报错
  await go('rules');
  const n0 = store.config.rules.length;
  await click('button::添加规则');
  await click('button.primary::保存');
  await until(`document.querySelector('#toast').textContent.includes('缺少关键词或回复')`, 3000, '空规则提示');
  await js(`const rows = document.querySelectorAll('#rbody tr'); const r = rows[rows.length - 1]; const i = r.querySelector('input'); i.value = '包邮吗，包邮'; i.dispatchEvent(new Event('input')); const t = r.querySelector('textarea'); t.value = '不包邮哦'; t.dispatchEvent(new Event('input'));`);
  await click('button.primary::保存');
  await waitFor(() => store.config.rules.length === n0 + 1, 5000, '规则保存');
  assert.deepEqual(store.config.rules.at(-1).keywords, ['包邮吗', '包邮']);
  ok('关键词规则：空规则会提示；新规则保存后生效');

  // 7. 沙盒：输入、发送、看到回复和意图标签
  await go('sandbox');
  await type('#sbText', '能便宜点吗');
  await click('.compose button.primary');
  await until(`document.querySelectorAll('#sbMsgs .bub').length >= 2`, 8000, '沙盒回复');
  const sb = await js(`return document.querySelector('#sbMsgs').innerText`);
  assert.match(sb, /你心理价位多少/);
  assert.match(sb, /意图 price/);
  ok('沙盒：发送后显示 AI 回复和意图标签');

  // 8. 会话：买家消息显示（包括恶意 HTML 不被执行）、手动回复、接管开关
  xy.pushChat({ chatId: 'u1', senderId: '3300000009', senderName: '<img src=x onerror=window.__xss=1>', text: '<script>window.__xss=2</script>你好' });
  await sleep(1500);
  await go('chats');
  await until(`document.querySelector('.citem')`, 5000, '会话出现');
  assert.equal(await js(`return window.__xss`), undefined, '买家发来的 HTML 不能被执行');
  assert.equal(await js(`return document.querySelectorAll('.cview img, .clist img').length`), 0);
  assert.ok(await js(`return document.querySelector('#msgs').innerText.includes('<script>window.__xss=2</script>你好')`), '原样显示为文字');
  await type('#reply', '我是本人，马上回你');
  await click('.compose button.primary');
  await until(`document.querySelector('#msgs').innerText.includes('我是本人，马上回你')`, 3000);
  assert.ok(xy.sent.some(s => s.text === '我是本人，马上回你'));
  await js(`const s = document.querySelector('.chead input[type=checkbox]'); s.checked = true; s.dispatchEvent(new Event('change'))`);
  await waitFor(() => Object.values(store.state.conversations).find(c => c.chatId === 'u1')?.manualUntil > Date.now(), 5000, '接管开关');
  const u1 = Object.values(store.state.conversations).find(c => c.chatId === 'u1');
  assert.ok(u1.manualUntil > Date.now(), '接管开关打开后，会话进入人工模式');
  ok('会话：恶意 HTML 原样显示不执行；后台手动回复真的发出去了；人工接管开关生效');

  // 9. 订单页、日志页能打开
  await go('orders'); await go('logs');
  assert.ok(await js(`return document.body.innerText.includes('上线')`));
  ok('订单页、日志页正常');

  // 10. 设置后台密码 → 退出后需要登录；错误密码提示，正确密码进入
  await go('settings');
  await type('#pwd', 'ui-pass');
  await js(`[...document.querySelectorAll('main .card')].find(c => c.innerText.includes('后台密码')).querySelector('button.primary').click()`);
  await until(`document.querySelector('#toast').textContent.includes('已保存')`, 3000, '密码已保存');
  assert.equal(store.config.password, 'ui-pass');
  await sleep(400);
  await cdp('Network.clearBrowserCookies');
  await cdp('Page.navigate', { url: `${base}/?nolive#home` });
  await until(`getComputedStyle(document.querySelector('#login')).display !== 'none'`, 5000, '登录框');
  await type('#pw', 'wrong');
  await click('#login button');
  await until(`document.querySelector('#toast').textContent.includes('密码不对')`, 3000);
  await type('#pw', 'ui-pass');
  await click('#login button');
  await until(`getComputedStyle(document.querySelector('#login')).display === 'none' && document.querySelector('main h1')`, 5000, '登录成功');
  ok('后台密码：设置后需要登录，错误密码提示，正确密码进入');

  // 11. 删除账号要二次确认
  await go('accounts');
  await click('button.danger::删除');
  await waitFor(() => store.config.accounts.length === 0, 5000, '删除账号');
  assert.match(dialogs.at(-1) || '', /删除账号「界面测试号」/);
  assert.equal(store.config.accounts.length, 0);
  ok('删除账号弹出确认框（显示账号名），确认后删除');

  console.log(`\n界面测试全部 ${step} 项通过`);
} catch (e) {
  console.error('❌', e.message);
  process.exitCode = 1;
} finally {
  ws.close();
  chrome.kill();
  bot.stopAll();
  store.flush();
  server.close(); llm.close(); hook.close();
  await xy.close();
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
