import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decode, encode } from '../src/xianyu/msgpack.js';
import { parseCookies, cookieString, sign, deviceId, ackFrame, sendTextFrame, parseMessage, parseFrame, extractOrderId, summarizeItem, decodeSyncData } from '../src/xianyu/protocol.js';
import { cnToNumber, findPrices, checkFloor, guard, tidy, SAFE } from '../src/brain/guard.js';
import { detectIntent, allowedPrice, systemPrompt, think } from '../src/brain/agent.js';
import { matchRule, render } from '../src/brain/rules.js';
import { Store, publicConfig } from '../src/store.js';
import { buildRequest, notify } from '../src/notify.js';
import { parseArgs } from '../src/cli.js';

// ---------------- MessagePack / 协议 ----------------
test('msgpack: 各种类型往返一致', () => {
  const v = { 1: { 2: '123@goofish', 5: 1764750000123, 10: { reminderContent: '你好'.repeat(40), n: -5, f: 1.5, big: 2 ** 40, arr: [1, 'a', null, true, false], bin: Buffer.from([1, 2, 3]) } }, empty: {}, list: Array.from({ length: 20 }, (_, i) => i) };
  const back = decode(encode(v));
  assert.equal(back['1']['2'], '123@goofish');
  assert.equal(back['1']['5'], 1764750000123);
  assert.equal(back['1']['10'].reminderContent, '你好'.repeat(40));
  assert.deepEqual([back['1']['10'].n, back['1']['10'].f, back['1']['10'].big], [-5, 1.5, 2 ** 40]);
  assert.deepEqual(back['1']['10'].arr, [1, 'a', null, true, false]);
  assert.deepEqual([...back['1']['10'].bin], [1, 2, 3]);
  assert.equal(back.list.length, 20);
  assert.throws(() => decode(Buffer.from([0xda, 0x00, 0x05, 0x61])), /不完整/);
});

test('cookie / 签名 / 设备 ID', () => {
  const jar = parseCookies('cna=abc; unb=2200; _m_h5_tk=tok_123; x=a=b');
  assert.deepEqual(jar, { cna: 'abc', unb: '2200', _m_h5_tk: 'tok_123', x: 'a=b' });
  assert.equal(cookieString(jar), 'cna=abc; unb=2200; _m_h5_tk=tok_123; x=a=b');
  const expected = createHash('md5').update('tok&1700000000000&34839810&{"a":1}').digest('hex');
  assert.equal(sign('1700000000000', 'tok', '{"a":1}'), expected);
  const did = deviceId('2200');
  assert.match(did, /^[0-9A-Za-z]{8}-[0-9A-Za-z]{4}-4[0-9A-Za-z]{3}-[89AB][0-9A-Za-z]{3}-[0-9A-Za-z]{12}-2200$/);
});

test('ackFrame / sendTextFrame', () => {
  assert.deepEqual(ackFrame({ headers: { mid: 'm1', sid: 's1', ua: 'u', other: 'x' } }), { code: 200, headers: { mid: 'm1', sid: 's1', ua: 'u' } });
  const f = sendTextFrame({ chatId: '99', toId: '88', myId: '77', text: '你好' });
  assert.equal(f.body[0].cid, '99@goofish');
  assert.deepEqual(f.body[1].actualReceivers, ['88@goofish', '77@goofish']);
  assert.deepEqual(JSON.parse(Buffer.from(f.body[0].content.custom.data, 'base64').toString()), { contentType: 1, text: { text: '你好' } });
});

test('parseMessage: 聊天 / 卡片 / 正在输入 / 付款 / 订单状态', () => {
  const chat = parseMessage({ 1: { 2: '55@goofish', 5: 1700000000000, 10: { reminderTitle: '小王', senderUserId: '88', reminderContent: '还在吗', reminderUrl: 'fleamarket://x?itemId=7001&a=1' } }, 3: { needPush: 'true' } });
  assert.deepEqual(chat, { type: 'chat', chatId: '55', senderId: '88', senderName: '小王', text: '还在吗', itemId: '7001', time: 1700000000000, isCard: false, system: false });
  assert.equal(parseMessage({ 1: { 2: '55@goofish', 10: { reminderContent: '[去支付]', senderUserId: '88' } } }).isCard, true);
  assert.equal(parseMessage({ 1: [{ 1: '55@goofish' }] }).type, 'typing');
  const paid = parseMessage({ 1: { 2: '55@goofish', 6: { 3: { 5: '{"x":"fleamarket://order_detail?id=3456789012345&orderId=3456789012345"}' } }, 10: { reminderContent: '[我已付款，等待你发货]', senderUserId: '88', reminderUrl: 'a?itemId=7001' } } });
  assert.deepEqual([paid.type, paid.status, paid.orderId, paid.buyerId, paid.chatId, paid.itemId], ['order', 'paid', '3456789012345', '88', '55', '7001']);
  const red = parseMessage({ 1: '88@goofish', 3: { redReminder: '交易关闭' } });
  assert.deepEqual([red.type, red.status, red.buyerId], ['order', 'closed', '88']);
  assert.equal(parseMessage(null).type, 'other');
  assert.equal(extractOrderId({ a: 'bizOrderId=1234567890' }), '1234567890');
});

test('parseFrame: 一帧多条、纯 JSON 通知跳过、坏数据不影响其他', () => {
  const good = encode({ 1: { 2: '1@goofish', 5: 1, 10: { reminderContent: 'hi', senderUserId: '2' } } }).toString('base64');
  const notice = Buffer.from('{"readStatus":1}').toString('base64');
  const evs = parseFrame({ body: { syncPushPackage: { data: [{ data: good }, { data: notice }, { data: '!!!' }, {}] } } });
  assert.equal(evs.length, 1);
  assert.equal(evs[0].text, 'hi');
  assert.equal(decodeSyncData(notice), null);
  assert.deepEqual(parseFrame({ code: 200 }), []);
});

test('summarizeItem: SKU 价格（分）转元、价格区间', () => {
  const s = summarizeItem({ itemId: 1, title: 't', desc: 'd', soldPrice: '99', quantity: 3, skuList: [{ price: 9900, quantity: 1, propertyList: [{ valueText: '黑色' }] }, { price: 12900, quantity: 2, propertyList: [] }] });
  assert.deepEqual([s.price, s.priceText, s.skus[0].spec, s.skus[1].spec], [99, '¥99 - ¥129', '黑色', '默认规格']);
  assert.equal(summarizeItem({ title: 't', soldPrice: '50' }).priceText, '¥50');
  assert.equal(summarizeItem(null), null);
});

// ---------------- 护栏 ----------------
test('cnToNumber: 常见中文数字', () => {
  for (const [s, n] of [['八十', 80], ['一百二', 120], ['一百二十', 120], ['两千五', 2500], ['三百五十', 350], ['一千零五', 1005], ['十五', 15], ['九十九', 99], ['一万二', 12000]]) assert.equal(cnToNumber(s), n, s);
  assert.equal(cnToNumber('好的'), null);
});

test('findPrices / checkFloor: 识别报价和让价，不误伤“3 天发货”', () => {
  assert.deepEqual(findPrices('最低 90 元，包邮，3 天发货').map(p => [p.value, p.kind]), [[90, 'price']]);
  assert.deepEqual(findPrices('那就便宜20吧').map(p => [p.value, p.kind]), [[20, 'discount']]);
  assert.deepEqual(findPrices('¥75 拿走').map(p => p.value), [75]);
  assert.deepEqual(findPrices('八十块给你').map(p => p.value), [80]);
  assert.equal(checkFloor('最低 90 元', { price: 120, floor: 80 }), null);
  assert.match(checkFloor('那 70 元吧', { price: 120, floor: 80 }), /低于底价/);
  assert.match(checkFloor('七十块给你', { price: 120, floor: 80 }), /低于底价/);
  assert.match(checkFloor('给你便宜 50', { price: 120, floor: 80 }), /让价 50 后为 70/);
  assert.equal(checkFloor('便宜 20 吧', { price: 120, floor: 80 }), null, '120-20=100 在底价之上');
  assert.equal(checkFloor('运费 10 元', { price: 120, floor: 80 }), null, '远低于底价的小数字（运费、件数）不算报价');
  assert.equal(checkFloor('70 元', { price: 120, floor: 0 }), null, '没设底价不检查');
  // 口语里经常不带单位
  assert.match(checkFloor('那就 60 吧', { price: 120, floor: 80 }), /报价 60/);
  assert.match(checkFloor('70拿走', { price: 120, floor: 80 }), /报价 70/);
  assert.equal(checkFloor('最低 95，不能再少了', { price: 120, floor: 80 }), null);
  assert.equal(checkFloor('9 成新，用了 1 年，3 天内发货', { price: 120, floor: 80 }), null, '带非价格单位的数字不算');
  assert.equal(checkFloor('第 2 个问题：电池 85%', { price: 120, floor: 80 }), null);
  assert.equal(checkFloor('内存 64G 的，屏幕 13 寸', { price: 120, floor: 80 }), null);
  assert.equal(checkFloor('拍下后 2 小时发货，有 30 个人想要', { price: 120, floor: 80 }), null);
  // 复述买家的出价并拒绝，是正常话术（真实模型测试中发现被误拦）
  assert.equal(checkFloor('60有点低了哦，这个价已经很实在了', { price: 120, floor: 80, buyerText: '60 卖不卖' }), null);
  assert.equal(checkFloor('同学不好意思，70真的低于我的底价了，最低100', { price: 120, floor: 80, buyerText: '70 行不行' }), null);
  assert.match(checkFloor('70 也行，拍吧', { price: 120, floor: 80, buyerText: '70 行不行' }), /报价 70/, '复述后接受要拦');
  assert.match(checkFloor('那就 70 给你', { price: 120, floor: 80, buyerText: '70 行不行' }), /报价 70/);
  assert.match(checkFloor('60 不行，65 可以', { price: 120, floor: 80, buyerText: '60 卖不卖' }), /报价 65/, '复述的被放过，新报的低价照样拦');
});

test('guard: 底价、站外联系方式、身份泄露、格式清理', () => {
  const floor = guard('行，那就 60 元给你吧', { price: 120, floor: 80, allowed: 95 });
  assert.deepEqual(floor.actions, ['floor']);
  assert.equal(floor.text, SAFE.floor(95));
  assert.deepEqual(guard('加我微信聊吧', {}).actions, ['contact']);
  assert.deepEqual(guard('可以，微信 abc123', {}).actions, ['contact']);
  assert.deepEqual(guard('微信不方便加，咱们在闲鱼上聊就行', {}).actions, [], '拒绝加微信是对的，不拦（真实模型测试中发现）');
  assert.deepEqual(guard('打 13812345678 找我', {}).actions, ['contact']);
  assert.deepEqual(guard('作为一个AI，我不能…', {}).actions, ['leak']);
  assert.deepEqual(guard('可以面交，在地铁站附近', {}).actions, [], '面交是正常的，不拦');
  assert.equal(tidy('卖家：**你好**\n\n\n在的'), '你好\n在的');
  assert.equal(tidy('"在的哈"'), '在的哈');
  assert.ok(tidy('字'.repeat(500), 100).length <= 100);
  assert.deepEqual(guard('', {}).actions, ['empty']);
});

// ---------------- 大脑 ----------------
test('detectIntent: 问价不算讲价', () => {
  assert.equal(detectIntent('能便宜点吗'), 'price');
  assert.equal(detectIntent('80 出吗'), 'price');
  assert.equal(detectIntent('这个多少钱'), 'default');
  assert.equal(detectIntent('电池健康多少'), 'tech');
  assert.equal(detectIntent('你好'), 'default');
  // 真实模型测试中发现漏判的讲价说法
  assert.equal(detectIntent('70 行不行，学生党', 120), 'price');
  assert.equal(detectIntent('就 75 吧，我马上拍', 120), 'price');
  assert.equal(detectIntent('好吧 90 我要了', 120), 'price');
  assert.equal(detectIntent('用了 2 年了吗', 120), 'default', '不像价格的数字不算');
  assert.equal(detectIntent('电池 85% 吗', 120), 'tech');
});

test('allowedPrice: 第一轮不让，之后逐步让到底价', () => {
  const p = { price: 120, floor: 80, maxRounds: 3 };
  assert.deepEqual([1, 2, 3, 4, 9].map(round => allowedPrice({ ...p, round })), [120, 100, 80, 80, 80]);
  assert.equal(allowedPrice({ price: 120, floor: null, round: 3 }), 120);
  assert.equal(allowedPrice({ price: 100, floor: 120, round: 3 }), 100, '底价高于标价时不让价');
});

test('systemPrompt: 议价轮次和可让价格写进提示词，但不泄露底价', () => {
  const s = systemPrompt({ item: { title: '耳机', price: 120, priceText: '¥120', desc: 'd', stock: 1 }, intent: 'price', bargain: 2, allowed: 100, floor: 80 });
  assert.match(s, /第 2 次讲价/);
  assert.match(s, /最多只能让到 100 元/);
  assert.match(s, /不要说出底价/);
  assert.match(systemPrompt({ intent: 'price' }), /不要主动降价/);
});

test('think: 规则优先、AI 调用、无需回复、出错、护栏', async () => {
  const rules = [{ id: 'r1', keywords: ['在吗'], reply: '在的，{title} 还在', enabled: true }];
  let calls = 0;
  const fake = reply => async () => { calls++; return reply; };
  const base = { itemId: '1', item: { title: '耳机', price: 120 }, itemCfg: { floorPrice: 80 }, rules, ai: {} };
  const r1 = await think({ ...base, text: '在吗' }, { chatImpl: fake('x') });
  assert.deepEqual([r1.source, r1.reply, calls], ['rule', '在的，耳机 还在', 0]);
  const r2 = await think({ ...base, text: '能便宜点吗', bargain: 1 }, { chatImpl: fake('那就 60 吧') });
  assert.deepEqual([r2.source, r2.intent, r2.bargain, r2.allowed, r2.guard], ['ai', 'price', 2, 100, ['floor']]);
  assert.equal(r2.reply, SAFE.floor(100));
  const r3 = await think({ ...base, text: '好的谢谢' }, { chatImpl: fake('[NO_REPLY]') });
  assert.deepEqual([r3.source, r3.reply], ['none', '']);
  const r4 = await think({ ...base, text: '你好' }, { chatImpl: async () => { throw new Error('超时'); } });
  assert.equal(r4.error, '超时');
  // 复述买家之前（不是这一条）出过的价来拒绝，也不算违规
  const r5 = await think({ ...base, text: '加个微信吧', history: [{ role: 'buyer', text: '75 吧' }, { role: 'seller', text: '低了' }], bargain: 3 }, { chatImpl: fake('不好意思咱们在闲鱼上聊，75 确实低了，80 可以') });
  assert.deepEqual(r5.guard, []);
  // 历史消息转换成对话角色
  let seen;
  await think({ ...base, text: '在不在', history: [{ role: 'buyer', text: 'a' }, { role: 'seller', text: 'b' }] }, { chatImpl: async m => { seen = m; return '在'; } });
  assert.deepEqual(seen.slice(1).map(x => x.role), ['user', 'assistant', 'user']);
});

test('matchRule / render: 商品规则优先、正则、停用', () => {
  const rules = [
    { id: 'g', keywords: '发货', reply: '通用', enabled: true },
    { id: 'i', keywords: ['发货'], reply: '这个商品', itemId: '9', enabled: true },
    { id: 'x', keywords: ['^退'], match: 'regex', reply: '退', enabled: true },
    { id: 'off', keywords: ['你好'], reply: 'off', enabled: false },
    { id: 'bad', keywords: ['['], match: 'regex', reply: 'bad', enabled: true },
  ];
  assert.equal(matchRule(rules, '什么时候发货', '9').id, 'i');
  assert.equal(matchRule(rules, '什么时候发货', '8').id, 'g');
  assert.equal(matchRule(rules, '退货可以吗', '8').id, 'x');
  assert.equal(matchRule(rules, '你好', '8'), null);
  assert.equal(matchRule(rules, '', '8'), null);
  assert.equal(render('{title} ¥{price} {nope}', { title: 'A', price: 0 }), 'A ¥0 {nope}');
});

// ---------------- 存储 / 通知 / 命令行 ----------------
test('Store: 默认配置、合并、原子写入、权限、损坏文件备份', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xp-store-'));
  try {
    const s = new Store(dir);
    assert.equal(s.config.reply.maxPerMinute, 10);
    s.config.ai.apiKey = 'sk-secret-1234';
    s.config.accounts.push({ id: 'a1', name: 'n', cookie: 'unb=1; x=secret' });
    s.flush();
    if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'config.json')).mode & 0o777, 0o600, '配置文件里有 Cookie，权限要是 600');
    const pub = publicConfig(s.config);
    assert.equal(pub.ai.apiKey, '••••1234');
    assert.ok(!JSON.stringify(pub).includes('secret'), '公开配置不能带 Cookie 和 Key');
    const s2 = new Store(dir);
    assert.equal(s2.config.ai.apiKey, 'sk-secret-1234');
    assert.equal(s2.config.reply.delayMin, 2, '新版本加的默认字段会补上');
    const c = s2.conversation('a1', 'c1', { buyerName: '小王' });
    s2.addMessage(c, 'buyer', 'hi', 'buyer');
    assert.equal(s2.state.conversations['a1:c1'].messages.length, 1);
    s2.flush();
    writeFileSync(join(dir, 'state.json'), '{坏掉的');
    const s3 = new Store(dir);
    assert.deepEqual(s3.state.conversations, {});
    assert.ok(readdirSync(dir).some(f => f.startsWith('state.json.broken-')), '损坏的文件要备份，不能直接覆盖');
    for (let i = 0; i < 1100; i++) s3.log('info', '', `l${i}`);
    assert.equal(s3.state.logs.length, 1000);
    s3.flush();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('notify: 各平台请求格式、事件开关', async () => {
  assert.deepEqual(JSON.parse(buildRequest('dingtalk', 'u', 't', 'b').init.body), { msgtype: 'text', text: { content: '【鱼小二】t\nb' } });
  assert.deepEqual(JSON.parse(buildRequest('feishu', 'u', 't', 'b').init.body), { msg_type: 'text', content: { text: '【鱼小二】t\nb' } });
  assert.equal(buildRequest('bark', 'https://api.day.app/KEY/', '付款', 'a/b').url, `https://api.day.app/KEY/${encodeURIComponent('鱼小二 · 付款')}/${encodeURIComponent('a/b')}`);
  assert.throws(() => buildRequest('sms', 'u', 't', 'b'), /不支持/);
  const calls = [];
  const f = async (url, init) => { calls.push([url, init]); return { ok: true }; };
  assert.equal(await notify({ type: 'webhook', url: 'http://x', events: { paid: false } }, 'paid', 't', 'b', f), false);
  assert.equal(await notify({ type: '', url: '' }, 'paid', 't', 'b', f), false);
  assert.equal(await notify({ type: 'webhook', url: 'http://x', events: {} }, 'paid', 't', 'b', f), true);
  assert.equal(calls.length, 1);
});

test('cli parseArgs', () => {
  assert.deepEqual(parseArgs(['--port', '9000', '--data', '/tmp/x']), { cmd: 'start', port: 9000, host: '127.0.0.1', data: '/tmp/x' });
  assert.equal(parseArgs(['-h']).cmd, 'help');
  assert.throws(() => parseArgs(['--port', 'abc']), /端口不对/);
  assert.throws(() => parseArgs(['--oops']), /看不懂/);
});
