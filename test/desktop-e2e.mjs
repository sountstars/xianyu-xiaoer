// 桌面端端到端：启动打包好的应用（不显示窗口），连模拟闲鱼和模拟大模型，验证在 Electron 里能真正收发、守价、存数据。
// 用法: node test/desktop-e2e.mjs [应用可执行文件路径]
//   macOS 默认 release/mac-arm64/鱼小二.app/Contents/MacOS/鱼小二
//   Windows 用 release/win-unpacked/鱼小二.exe
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMockXianyu } from './mock-xianyu.mjs';

const bin = process.argv[2] || (process.platform === 'win32' ? 'release/win-unpacked/鱼小二.exe' : 'release/mac-arm64/鱼小二.app/Contents/MacOS/鱼小二');
if (!existsSync(bin)) { console.error(`找不到应用：${bin}，先运行 npm run dist:mac 或 dist:win`); process.exit(2); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms, what) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(50); } throw new Error(`等待超时：${what}`); }

const llm = createServer((req, res) => {
  let b = ''; req.on('data', d => { b += d; });
  req.on('end', () => {
    const j = JSON.parse(b);
    const u = j.messages.at(-1).content;
    const reply = /成色/.test(u) ? '9 成新，配件齐全' : /出吗/.test(u) ? (j.messages[0].content.includes('第 1 次讲价') ? '你心理价位多少' : '那 60 元给你吧') : '在的';
    res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
  });
});
await new Promise(r => llm.listen(0, '127.0.0.1', r));
const xy = await startMockXianyu();

const data = mkdtempSync(join(tmpdir(), 'xx-desktop-'));
writeFileSync(join(data, 'config.json'), JSON.stringify({
  ai: { provider: 'openai', baseUrl: `http://127.0.0.1:${llm.address().port}/v1`, apiKey: 'sk-test', model: 'm' },
  reply: { delayMin: 0, delayMax: 0, mergeWindow: 0.3 },
  accounts: [{ id: 'acc1', name: '测试号', cookie: xy.cookie, enabled: true }],
  items: { '700000000001': { floorPrice: 80 } },
}));
const app = spawn(bin, [], { env: { ...process.env, XX_HIDDEN: '1', XX_DATA: data, XY_API_BASE: xy.httpBase, XY_PASSPORT_BASE: xy.httpBase, XY_WS_URL: xy.wsUrl }, stdio: 'pipe' });
let appLog = '';
app.stdout.on('data', d => { appLog += d; });
app.stderr.on('data', d => { appLog += d; });
const sent = chat => xy.sent.filter(s => s.chatId === chat).map(s => s.text);

try {
  await until(() => xy.registered.length > 0, 20000, '应用连上闲鱼');
  console.log('✓ 打包后的应用在 Electron 里连上闲鱼（令牌续签 + WebSocket 注册）');
  xy.pushChat({ chatId: 'd1', senderId: '33', text: '在吗' });
  await until(() => sent('d1').length === 1, 8000, '关键词回复');
  xy.pushChat({ chatId: 'd1', senderId: '33', text: '成色怎么样' });
  await until(() => sent('d1').length === 2, 8000, 'AI 回复');
  assert.equal(sent('d1')[1], '9 成新，配件齐全');
  console.log('✓ 关键词回复、AI 回复正常');
  xy.pushChat({ chatId: 'd2', senderId: '34', text: '50 出吗' });
  await until(() => sent('d2').length === 1, 8000, '第一轮');
  xy.pushChat({ chatId: 'd2', senderId: '34', text: '55 出吗' });
  await until(() => sent('d2').length === 2, 8000, '第二轮');
  assert.match(sent('d2')[1], /最低100/, `底价护栏应生效，实际：${sent('d2')[1]}`);
  console.log('✓ 讲价护栏生效（AI 说 60 元被拦，改为最低 100）');
  // 只允许开一个：再打开一次，第二个应该马上自己退出（并唤出第一个的窗口）
  const second = spawn(bin, [], { env: { ...process.env, XX_HIDDEN: '1', XX_DATA: data }, stdio: 'ignore' });
  const code2 = await Promise.race([new Promise(r => second.on('exit', c => r(c))), sleep(8000).then(() => 'timeout')]);
  if (code2 === 'timeout') second.kill('SIGKILL');
  assert.notEqual(code2, 'timeout', '第二个实例应该自动退出');
  assert.equal(app.exitCode, null, '第一个实例要继续运行');
  console.log('✓ 只能开一个：重复打开时第二个自动退出，第一个继续运行');
  await sleep(800); // 等防抖保存
  app.kill('SIGTERM');
  await new Promise(r => app.on('exit', r));
  const state = JSON.parse(readFileSync(join(data, 'state.json'), 'utf8'));
  assert.ok(state.conversations['acc1:d1'].messages.length >= 4, '聊天记录已保存');
  const cfg = JSON.parse(readFileSync(join(data, 'config.json'), 'utf8'));
  assert.match(cfg.accounts[0].cookie, /_m_h5_tk=9f8e7d6c/, '续签后的 Cookie 已写回');
  console.log('✓ 退出后聊天记录和更新后的 Cookie 都保存了');
  console.log('\n桌面端端到端通过');
} catch (e) {
  console.error('❌', e.message, '\n应用日志：\n', appLog.slice(-2000));
  process.exitCode = 1;
} finally {
  if (app.exitCode === null) app.kill('SIGKILL');
  await xy.close();
  llm.close();
  rmSync(data, { recursive: true, force: true });
}
