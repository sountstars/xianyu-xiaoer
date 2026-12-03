// 端到端：真实启动 存储 + 机器人 + 网页后台，连接模拟闲鱼（协议和真实一致）、模拟大模型、模拟通知机器人，
// 把一个卖家一天会遇到的情况全部走一遍。用法：node test/e2e.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMockXianyu } from './mock-xianyu.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 5000, what = '条件') {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(40); }
  throw new Error(`等待超时：${what}`);
}
let step = 0;
const ok = name => console.log(`✓ ${++step}. ${name}`);

// ---------- 模拟大模型：根据提示词和买家的话给出“剧本”回复，并记录收到的请求 ----------
const llmCalls = [];
const llm = createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', () => {
    const j = JSON.parse(body);
    llmCalls.push(j);
    const user = j.messages.at(-1).content;
    const sys = j.messages[0].content;
    let reply = '亲，在的，有什么可以帮你～';
    if (/成色|电池/.test(user)) reply = '9 成新，电池健康，配件都在哈';
    if (/便宜|出吗|拿/.test(user)) reply = sys.includes('第 1 次讲价') ? '你心理价位多少呀' : '那就 60 元给你吧'; // 故意越过底价，测试护栏
    if (/微信/.test(user)) reply = '可以，加我微信 abc123 细聊';
    if (/谢谢/.test(user)) reply = '[NO_REPLY]';
    if (/超时/.test(user)) { res.statusCode = 500; return res.end('{"error":"boom"}'); }
    res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
  });
});
// ---------- 模拟通知机器人 ----------
const notes = [];
const hook = createServer((req, res) => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => { notes.push(JSON.parse(b)); res.end('{}'); }); });
await new Promise(r => llm.listen(0, '127.0.0.1', r));
await new Promise(r => hook.listen(0, '127.0.0.1', r));

const xy = await startMockXianyu();
process.env.XY_API_BASE = xy.httpBase;
process.env.XY_PASSPORT_BASE = xy.httpBase;
process.env.XY_WS_URL = xy.wsUrl;

const { Store } = await import('../src/store.js');
const { Bot } = await import('../src/bot.js');
const { createApp } = await import('../src/web/server.js');

const dir = mkdtempSync(join(tmpdir(), 'xp-e2e-'));
const store = new Store(dir);
Object.assign(store.config.ai, { provider: 'openai', baseUrl: `http://127.0.0.1:${llm.address().port}/v1`, apiKey: 'sk-test', model: 'm' });
Object.assign(store.config.reply, { delayMin: 0, delayMax: 0, mergeWindow: 0.4, maxPerMinute: 30 });
store.config.notify = { type: 'webhook', url: `http://127.0.0.1:${hook.address().port}/`, events: {} };
store.config.items['700000000001'] = { floorPrice: 80, bargainRounds: 3, notes: '支持面交，同城当天发货' };
store.config.items['700000000002'] = { title: '视频会员月卡', price: 15, delivery: { enabled: true, cards: ['CARD-AAA', 'CARD-BBB'], template: '卡密：{card}', confirm: true } };
store.config.accounts.push({ id: 'acc1', name: '测试号', cookie: xy.cookie, enabled: true });
const bot = new Bot(store);
const server = createApp(bot);
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const api = async (path, body, headers = {}) => {
  const res = await fetch(base + path, body === undefined ? { headers } : { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
};
const sentTo = chatId => xy.sent.filter(s => s.chatId === chatId).map(s => s.text);
const BUYER = '3300000001';

try {
  // 1. 连接：令牌过期自动续签 → 拿 IM token（签名正确）→ WebSocket 注册
  bot.startAll();
  await until(() => bot.accountsView()[0].status === 'online', 5000, '上线').catch(e => { console.log(bot.accountsView(), store.state.logs, { tokenCalls: xy.tokenCalls, signErrors: xy.signErrors, fresh: xy.issuedFreshToken, reg: xy.registered }); throw e; });
  // “在线”在发出注册后就标记，模拟服务器收到注册是异步的，慢机器上要等一下（CI 上 macOS 出现过）
  await until(() => xy.registered.length === 1, 3000, '服务端收到注册');
  assert.ok(xy.issuedFreshToken, '应该经历一次令牌过期并自动续签');
  assert.equal(xy.signErrors, 0, '签名必须正确');
  assert.deepEqual(xy.registered, [xy.imToken]);
  assert.match(xy.lastWsCookie, /unb=2200000001/);
  assert.match(store.config.accounts[0].cookie, /_m_h5_tk=9f8e7d6c5b4a39281706f5e4d3c2b1a0_/, '新令牌写回配置');
  ok('上线：自动续签令牌、签名正确、WebSocket 注册成功、Cookie 写回');

  // 2. 关键词规则：不调用大模型
  xy.pushChat({ chatId: 'c1', senderId: BUYER, text: '在吗' });
  await until(() => sentTo('c1').length === 1, 3000, '规则回复');
  assert.equal(sentTo('c1')[0], '在的，有什么想了解的直接问哈～');
  assert.equal(llmCalls.length, 0);
  await until(() => xy.acks > 0, 2000, 'ack');
  ok('关键词回复（没有调用大模型），服务端推送都有 ack');

  // 2b. 回复还在“模拟打字”时买家又发了一条：两条都要回，后一条不能被吞掉（演示时发现的 bug）
  xy.pushChat({ chatId: 'c13', senderId: BUYER, text: '在吗' });
  await sleep(700); // 合并窗口 0.4 秒已过，第一条的回复正在打字延迟中
  xy.pushChat({ chatId: 'c13', senderId: BUYER, text: '成色怎么样' });
  await until(() => sentTo('c13').length === 2, 6000, '两条都回复');
  assert.deepEqual(sentTo('c13'), ['在的，有什么想了解的直接问哈～', '9 成新，电池健康，配件都在哈']);
  ok('回复过程中买家追问，追问不会被吞掉');

  // 3. 机器人自己发的消息被服务端回推，不能当成“卖家本人回复”而暂停会话
  await sleep(300);
  assert.equal(store.state.conversations['acc1:c1'].manualUntil, 0);
  ok('机器人回推的消息不会误判为人工回复');

  // 4. 商品问题：拉取商品详情（只拉一次）、带卖家补充说明调用大模型
  xy.pushChat({ chatId: 'c1', senderId: BUYER, text: '成色怎么样，电池还行吗' });
  await until(() => sentTo('c1').length === 2, 3000, 'AI 回复');
  assert.equal(sentTo('c1')[1], '9 成新，电池健康，配件都在哈');
  const first = llmCalls.find(c => /电池还行吗/.test(c.messages.at(-1).content));
  const sys = first.messages[0].content;
  assert.match(sys, /索尼 WH-1000XM4/);
  assert.match(sys, /支持面交，同城当天发货/);
  assert.deepEqual(first.messages.slice(1).map(m => m.role), ['user', 'assistant', 'user'], '带上了之前的对话');
  assert.equal(store.config.items['700000000001'].title, '索尼 WH-1000XM4 降噪耳机 9 成新', '商品标题自动记录');
  ok('商品问题：读取商品详情和卖家说明，带上下文调用大模型');

  // 5. 买家连发两条：合并成一次回复
  const before = llmCalls.length;
  xy.pushChat({ chatId: 'c2', senderId: BUYER, text: '你好' });
  await sleep(100);
  xy.pushChat({ chatId: 'c2', senderId: BUYER, text: '这个还有吗' });
  await until(() => sentTo('c2').length === 1, 3000, '合并回复');
  await sleep(600);
  assert.equal(sentTo('c2').length, 1);
  assert.equal(llmCalls.length, before + 1);
  assert.match(llmCalls.at(-1).messages.at(-1).content, /你好\n这个还有吗/);
  assert.equal(xy.itemCalls, 1, '商品详情有缓存，不重复请求');
  ok('买家连发多条，合并成一次回复；商品详情有缓存');

  // 6. 讲价：第一轮不让价；第二轮大模型越过底价，护栏拦截
  xy.pushChat({ chatId: 'c3', senderId: BUYER, text: '能便宜点吗' });
  await until(() => sentTo('c3').length === 1, 3000, '第一轮讲价');
  assert.equal(sentTo('c3')[0], '你心理价位多少呀');
  xy.pushChat({ chatId: 'c3', senderId: BUYER, text: '50 出吗' });
  await until(() => sentTo('c3').length === 2, 3000, '第二轮讲价');
  assert.equal(sentTo('c3')[1], '这个价确实给不了哈，最低100，诚心要的话可以直接拍～', '护栏把“60 元”换成本轮可让的价格');
  assert.equal(store.state.conversations['acc1:c3'].bargain, 2);
  assert.ok(store.state.logs.some(l => /护栏拦截（floor）/.test(l.text)));
  ok('讲价：第一轮不让价，AI 报出低于底价的 60 元被拦截，改为本轮最多让到 100');

  // 7. 站外联系方式被拦截；“谢谢”不需要回复
  xy.pushChat({ chatId: 'c4', senderId: BUYER, text: '有微信吗' });
  await until(() => sentTo('c4').length === 1, 3000, '联系方式');
  assert.match(sentTo('c4')[0], /直接在闲鱼上聊/);
  xy.pushChat({ chatId: 'c4', senderId: BUYER, text: '好的谢谢' });
  await sleep(1000);
  assert.equal(sentTo('c4').length, 1);
  ok('“加微信”被护栏拦截；“谢谢”判断为不需要回复');

  // 8. 人工接管：卖家在手机上发“。”→ 暂停；再发一次 → 恢复
  xy.pushChat({ chatId: 'c5', senderId: xy.userId, senderName: '我', text: '。' });
  await until(() => store.state.conversations['acc1:c5']?.manualUntil > Date.now(), 2000, '接管');
  xy.pushChat({ chatId: 'c5', senderId: BUYER, text: '在吗在吗' });
  await sleep(900);
  assert.equal(sentTo('c5').length, 0, '接管期间不自动回复');
  await until(() => notes.some(n => /人工接管中/.test(n.title)), 3000, '接管期间来消息要通知卖家');
  xy.pushChat({ chatId: 'c5', senderId: xy.userId, text: '。' });
  await until(() => store.state.conversations['acc1:c5'].manualUntil === 0, 2000, '恢复');
  ok('发“。”接管 / 恢复，接管期间的新消息会通知');

  // 9. 卖家本人在手机上回复了 → 这个会话 AI 自动暂停
  xy.pushChat({ chatId: 'c6', senderId: BUYER, text: '你好呀' });
  await until(() => sentTo('c6').length === 1, 3000);
  xy.pushChat({ chatId: 'c6', senderId: xy.userId, text: '我自己来回答你哈' });
  await until(() => store.state.conversations['acc1:c6'].manualUntil > Date.now(), 2000, '自动暂停');
  xy.pushChat({ chatId: 'c6', senderId: BUYER, text: '好呀那多少钱' });
  await sleep(900);
  assert.equal(sentTo('c6').length, 1);
  ok('你本人在手机上回复后，该会话 AI 自动暂停');

  // 10. 过期消息（重连后积压的）不回复；正在输入、系统卡片不处理
  xy.pushChat({ chatId: 'c7', senderId: BUYER, text: '十分钟前的消息', time: Date.now() - 600_000 });
  xy.pushTyping('c7');
  xy.pushChat({ chatId: 'c7', senderId: BUYER, text: '[去支付]' });
  await sleep(900);
  assert.equal(sentTo('c7').length, 0);
  ok('过期消息、正在输入、系统卡片都不会触发回复');

  // 11. AI 出错：不乱回，通知卖家
  xy.pushChat({ chatId: 'c8', senderId: BUYER, text: '测试超时' });
  await until(() => notes.some(n => /AI 没能回复/.test(n.title)), 3000, '出错通知');
  assert.equal(sentTo('c8').length, 0);
  ok('大模型出错时不发消息，并通知卖家');

  // 12. 付款 → 自动发卡密 → 闲鱼确认发货；重复推送只发一次
  xy.pushChat({ chatId: 'c9', senderId: BUYER, text: '会员卡还有吗', itemId: '700000000002' });
  await until(() => sentTo('c9').length === 1, 3000);
  xy.pushPaid({ chatId: 'c9', buyerId: BUYER, orderId: '4100000000001', itemId: '700000000002' });
  await until(() => xy.consigned.length === 1, 3000, '确认发货');
  xy.pushPaid({ chatId: 'c9', buyerId: BUYER, orderId: '4100000000001', itemId: '700000000002' });
  await sleep(800);
  assert.deepEqual(sentTo('c9').slice(1), ['卡密：CARD-AAA']);
  assert.deepEqual(xy.consigned, ['4100000000001']);
  assert.deepEqual(store.config.items['700000000002'].delivery.cards, ['CARD-BBB']);
  const order = store.state.orders['4100000000001'];
  assert.deepEqual([order.status, order.delivered, order.confirmed, order.card], ['paid', true, true, 'CARD-AAA']);
  await until(() => notes.some(n => /已自动发货/.test(n.title)) && notes.some(n => /库存不足/.test(n.title)), 3000, '发货和库存通知');
  ok('付款后自动发卡密并确认发货；重复的付款消息不会重复发货；库存不足提醒');

  // 13. 卡密用完：不发货，提醒手动处理
  xy.pushPaid({ chatId: 'c10', buyerId: '3300000002', orderId: '4100000000002', itemId: '700000000002' });
  xy.pushPaid({ chatId: 'c11', buyerId: '3300000003', orderId: '4100000000003', itemId: '700000000002' });
  await until(() => notes.some(n => /卡密没库存了/.test(n.title)), 3000, '没库存');
  assert.equal(xy.consigned.length, 2);
  assert.equal(store.state.orders['4100000000003'].delivered, undefined);
  ok('卡密用完后的订单不发货，并提醒手动发货');

  // 14. 没配置自动发货的商品付款：提醒发货
  xy.pushPaid({ chatId: 'c1', buyerId: BUYER, orderId: '4100000000009', itemId: '700000000001' });
  await until(() => notes.some(n => /买家已付款，请发货/.test(n.title)), 3000);
  ok('普通商品付款，通知卖家发货');

  // 15. 断线自动重连
  const regs = xy.registered.length;
  xy.dropAll();
  await until(() => xy.registered.length > regs && bot.accountsView()[0].status === 'online', 8000, '重连');
  xy.pushChat({ chatId: 'c12', senderId: BUYER, text: '在吗' });
  await until(() => sentTo('c12').length === 1, 3000);
  ok('断线后自动重连，重连后正常回复');

  // 15b. 发送频率限制：每分钟上限 2 条（测试把一分钟缩成 1.5 秒），第 3 条要等窗口滑过去才发
  const oldRate = store.config.reply.maxPerMinute;
  store.config.reply.maxPerMinute = 2;
  bot.rateWindowMs = 1500;
  await sleep(1600); // 让之前的发送记录滑出窗口
  const t0 = Date.now();
  const sentBeforeRate = xy.sent.length;
  for (const c of ['r1', 'r2', 'r3']) xy.pushChat({ chatId: c, senderId: BUYER, text: '在吗' });
  await until(() => xy.sent.length - sentBeforeRate === 2, 3000, '前两条');
  const firstTwo = Date.now() - t0;
  await until(() => xy.sent.length - sentBeforeRate === 3, 5000, '第三条');
  const third = Date.now() - t0;
  assert.ok(third - firstTwo >= 900, `第三条应被限流延后，实际只晚了 ${third - firstTwo}ms`);
  assert.ok(store.state.logs.some(l => /发送太频繁/.test(l.text)));
  store.config.reply.maxPerMinute = oldRate;
  bot.rateWindowMs = 60000;
  ok(`发送频率限制：超过上限后延后发送（第 3 条晚了 ${third - firstTwo}ms）`);

  // 15c. 多账号同时在线：消息各回各的，停掉一个不影响另一个
  const cookie2 = xy.cookie.replace('unb=2200000001', 'unb=2200000002');
  store.config.accounts.push({ id: 'acc2', name: '小号', cookie: cookie2, enabled: true });
  bot.startAccount('acc2');
  await until(() => bot.accountsView().every(a => a.status === 'online'), 8000, '两个账号都在线');
  xy.pushChat({ chatId: 'm2', senderId: BUYER, text: '在吗', toUser: '2200000002' });
  xy.pushChat({ chatId: 'm1', senderId: BUYER, text: '在吗' });
  await until(() => sentTo('m1').length === 1 && sentTo('m2').length === 1, 5000, '两个账号各自回复');
  assert.equal(xy.sent.find(s => s.chatId === 'm2').from, '2200000002', '小号的会话由小号回复');
  assert.equal(xy.sent.find(s => s.chatId === 'm1').from, '2200000001');
  assert.ok(store.state.conversations['acc2:m2'] && store.state.conversations['acc1:m1']);
  bot.stopAccount('acc2');
  xy.pushChat({ chatId: 'm3', senderId: BUYER, text: '在吗' });
  await until(() => sentTo('m3').length === 1, 5000, '停掉小号后主号照常');
  store.config.accounts = store.config.accounts.filter(a => a.id !== 'acc2');
  ok('多账号同时在线：各回各的会话，停掉一个不影响另一个');

  // 16. 网页后台接口
  const ov = await api('/api/overview');
  assert.equal(ov.body.accounts[0].status, 'online');
  assert.ok(ov.body.today.received > 5 && ov.body.today.replied > 5 && ov.body.today.delivered === 2, JSON.stringify(ov.body.today));
  assert.ok(!JSON.stringify(ov.body).includes('unb=2200000001'), '后台接口不能返回 Cookie 原文');
  assert.ok(!JSON.stringify(ov.body).includes('sk-test'), '后台接口不能返回 API Key 原文');
  const convs = (await api('/api/conversations')).body;
  assert.ok(convs.length >= 10);
  const c3 = (await api('/api/conversation?key=acc1%3Ac3')).body;
  assert.equal(c3.messages.length, 4);
  assert.equal((await api('/api/conversation/send', { key: 'acc1:c3', text: '95 给你，最低了' })).status, 200);
  assert.equal(sentTo('c3').at(-1), '95 给你，最低了');
  assert.equal((await api('/api/conversation/manual', { key: 'acc1:c3', on: true })).body.manual, true);
  ok('后台：总览统计、会话列表和详情、手动发消息、接管开关；不泄露 Cookie 和 Key');

  // 17. 后台设置的校验
  assert.equal((await api('/api/item', { id: 'abc' })).status, 400);
  assert.equal((await api('/api/item', { id: '700000000003', price: 50, floorPrice: 60 })).status, 400, '底价高于标价要拒绝');
  assert.equal((await api('/api/rules', { rules: [{ keywords: '', reply: 'x' }] })).status, 400);
  assert.equal((await api('/api/rules', { rules: [{ keywords: '[', match: 'regex', reply: 'x' }] })).status, 400);
  const saved = await api('/api/rules', { rules: [{ keywords: '包邮吗，包邮', reply: '包邮的', enabled: true }] });
  assert.deepEqual(saved.body[0].keywords, ['包邮吗', '包邮']);
  assert.equal((await api('/api/accounts', { name: 'x', cookie: 'no-unb' })).status, 400);
  await api('/api/settings', { ai: { apiKey: '••••test' }, reply: { delayMin: -5, maxPerMinute: 999 } });
  assert.equal(store.config.ai.apiKey, 'sk-test', '提交打码的 Key 不会覆盖真实 Key');
  assert.deepEqual([store.config.reply.delayMin, store.config.reply.maxPerMinute], [0, 60], '数值被限制在合理范围');
  const added = await api('/api/item', { id: '700000000002', delivery: { addCards: 'NEW-1\n\nNEW-2\n' } });
  assert.deepEqual(added.body.delivery.cards, ['NEW-1', 'NEW-2']);
  ok('后台输入校验：商品 ID、底价、规则、正则、Cookie、打码 Key、数值范围、补卡密');

  // 18. 沙盒试聊（不连闲鱼、不发送）
  const sentBefore = xy.sent.length;
  const sb = (await api('/api/sandbox', { text: '能便宜点吗', itemId: '700000000001', bargain: 1 })).body;
  assert.deepEqual([sb.intent, sb.bargain, sb.guard], ['price', 2, ['floor']]);
  assert.equal(xy.sent.length, sentBefore);
  assert.equal((await api('/api/sandbox', { text: '' })).status, 400);
  ok('沙盒试聊走完整逻辑但不会发出消息');

  // 19. 后台密码 + 防跨站请求
  await api('/api/settings', { password: 'p@ss' });
  assert.equal((await api('/api/overview')).status, 401);
  assert.equal((await api('/api/login', { password: 'wrong' })).status, 401);
  const lg = await api('/api/login', { password: 'p@ss' });
  const cookie = lg.headers.get('set-cookie').split(';')[0];
  assert.equal((await api('/api/overview', undefined, { cookie })).status, 200);
  assert.equal((await api('/api/rules', { rules: [] }, { cookie, origin: 'https://evil.example' })).status, 403);
  assert.match(await (await fetch(base + '/')).text(), /鱼小二/);
  ok('后台密码登录、未登录拦截、跨站请求拦截');

  // 20. 风控：不尝试绕过，停止并通知；在后台更新 Cookie 后恢复
  xy.mode = 'risk';
  xy.dropAll();
  await until(() => bot.accountsView()[0].status === 'risk', 8000, '风控');
  // 通知是异步发的（CI 上 Windows 出现过检查时还没到）
  await until(() => notes.some(n => /已停止/.test(n.title) && /风控/.test(n.body)), 5000, '风控通知');
  xy.mode = 'ok';
  await api('/api/account/update', { id: 'acc1', cookie: xy.cookie }, { cookie });
  await until(() => bot.accountsView()[0].status === 'online', 8000, '恢复');
  ok('触发风控时停止并通知（不尝试绕过），在后台更新 Cookie 后恢复上线');

  // 21. 登录失效
  xy.mode = 'expired';
  bot.startAccount('acc1');
  const hl = xy.hasLoginCalls || 0;
  await until(() => bot.accountsView()[0].status === 'expired', 8000, '失效');
  assert.equal((xy.hasLoginCalls || 0) - hl, 1, '续登接口返回“登录态已失效”时只试一次，不能误判为成功反复重试');
  ok('登录失效时停止并提示更新 Cookie');

  console.log(`\n全部 ${step} 个场景通过（大模型被调用 ${llmCalls.length} 次，发出消息 ${xy.sent.length} 条，通知 ${notes.length} 条）`);
} finally {
  bot.stopAll();
  store.flush();
  server.close();
  llm.close();
  hook.close();
  await xy.close();
  rmSync(dir, { recursive: true, force: true });
}
