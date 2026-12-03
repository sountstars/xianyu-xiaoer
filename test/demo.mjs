// 演示模式：启动模拟闲鱼 + 后台，灌入几段对话，方便看界面、截图。不需要真实账号。
// 用法：node test/demo.mjs [端口]   然后浏览器打开 http://127.0.0.1:端口
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { startMockXianyu } from './mock-xianyu.mjs';

const xy = await startMockXianyu();
process.env.XY_API_BASE = xy.httpBase;
process.env.XY_PASSPORT_BASE = xy.httpBase;
process.env.XY_WS_URL = xy.wsUrl;
const { Store } = await import('../src/store.js');
const { Bot } = await import('../src/bot.js');
const { createApp } = await import('../src/web/server.js');

// 一个按关键词给出合理回复的“演示大模型”
const llm = createServer((req, res) => {
  let b = '';
  req.on('data', d => { b += d; });
  req.on('end', () => {
    const j = JSON.parse(b);
    const u = j.messages.at(-1).content;
    const sys = j.messages[0].content;
    const allowed = sys.match(/最多只能让到 (\d+) 元/)?.[1];
    let r = '在的，有什么想了解的直接问哈';
    if (/成色|电池|划痕/.test(u)) r = '9 成新，没有磕碰，电池健康 92%，配件都在';
    else if (/便宜|出吗|最低/.test(u)) r = sys.includes('第 1 次讲价') ? '已经很实在啦，你心理价位多少？' : `诚心要的话 ${allowed} 可以，不能再少了`;
    else if (/面交|自提/.test(u)) r = '可以面交，工作日晚上地铁站附近都行';
    res.end(JSON.stringify({ choices: [{ message: { content: r } }] }));
  });
});
await new Promise(r => llm.listen(0, '127.0.0.1', r));

const store = new Store(mkdtempSync(join(tmpdir(), 'xp-demo-')));
Object.assign(store.config.ai, { provider: 'openai', baseUrl: `http://127.0.0.1:${llm.address().port}/v1`, apiKey: 'sk-demo-0000', model: 'qwen-plus' });
Object.assign(store.config.reply, { delayMin: 0, delayMax: 0, mergeWindow: 0.3 });
store.config.items['700000000001'] = { title: '索尼 WH-1000XM4 降噪耳机 9 成新', price: 120, floorPrice: 80, bargainRounds: 3, notes: '自用一年，无磕碰，配件齐全；支持面交（地铁 2 号线），同城当天发货' };
store.config.items['700000000002'] = { title: '视频会员月卡（自动发货）', price: 15, delivery: { enabled: true, cards: ['VIP-8F2K-11', 'VIP-3JQ9-22', 'VIP-7LMX-33', 'VIP-0PZA-44', 'VIP-5RTY-55'], template: '感谢购买～你的兑换码：{card}\n打开 App → 我的 → 兑换即可', confirm: true } };
store.config.accounts.push({ id: 'acc1', name: '数码闲置号', cookie: xy.cookie, enabled: true });
const bot = new Bot(store);
const server = createApp(bot);
const port = Number(process.argv[2]) || 8090;
await new Promise(r => server.listen(port, '127.0.0.1', r));
bot.startAll();
const sleep = ms => new Promise(r => setTimeout(r, ms));
await sleep(800);

const talk = async (chatId, name, buyer, lines, itemId = '700000000001') => {
  for (const t of lines) { xy.pushChat({ chatId, senderId: buyer, senderName: name, text: t, itemId }); await sleep(900); }
};
await talk('d1', '爱听歌的小林', '3300000101', ['在吗', '成色怎么样？有划痕吗', '能便宜点吗']);
await talk('d1', '爱听歌的小林', '3300000101', ['70 出吗']);
await talk('d2', '周末骑行', '3300000102', ['可以面交吗']);
await talk('d3', '影视迷阿杰', '3300000103', ['会员卡还有吗'], '700000000002');
xy.pushPaid({ chatId: 'd3', buyerId: '3300000103', orderId: '4100000000101', itemId: '700000000002' });
await sleep(1200);
xy.pushChat({ chatId: 'd2', senderId: xy.userId, senderName: '我', text: '我下班后联系你哈' });
await sleep(600);
console.log(`演示后台已启动：http://127.0.0.1:${port}`);
