// 总调度：管理多个账号连接，把收到的消息交给大脑，按设置发送，处理订单自动发货
import { EventEmitter } from 'node:events';
import { think } from './brain/agent.js';
import { render } from './brain/rules.js';
import { notify } from './notify.js';
import { publicConfig } from './store.js';
import { XianyuClient } from './xianyu/client.js';
import { summarizeItem } from './xianyu/protocol.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * Math.max(0, b - a);

export class Bot extends EventEmitter {
  /** clientFactory 方便测试时替换成连模拟服务器的客户端 */
  constructor(store, { clientFactory = opts => new XianyuClient(opts), thinkImpl = think, notifyImpl = notify } = {}) {
    super();
    this.store = store;
    this.clients = new Map();       // accountId → { client, status, detail }
    this.queues = new Map();        // 会话串行处理：同一会话的消息按顺序回复
    this.pending = new Map();       // 合并窗口：买家连发多条，合并成一次
    this.sentRecently = new Map();  // 自己发出的消息会被服务端回推一次，用来区分“机器人发的”和“你本人发的”
    this.sendTimes = new Map();     // 发送频率限制
    this.itemCache = new Map();
    this.rateWindowMs = 60000;      // 频率限制的统计窗口（测试时可以调小）
    this.clientFactory = clientFactory;
    this.think = thinkImpl;
    this.notifyImpl = notifyImpl;
  }

  get cfg() { return this.store.config; }

  log(level, accountId, text, extra) {
    const e = this.store.log(level, accountId, text, extra);
    this.emit('update', { kind: 'log', entry: e });
  }

  async alert(event, title, body) {
    try { await this.notifyImpl(this.cfg.notify, event, title, body); } catch (e) { this.log('warn', '', `通知发送失败：${e.message}`); }
  }

  // ---------------- 账号 ----------------

  startAll() { for (const a of this.cfg.accounts) if (a.enabled !== false) this.startAccount(a.id); }

  startAccount(id) {
    const acc = this.cfg.accounts.find(a => a.id === id);
    if (!acc) throw new Error(`没有账号 ${id}`);
    this.stopAccount(id);
    let client;
    try {
      client = this.clientFactory({ cookie: acc.cookie });
    } catch (e) {
      this.clients.set(id, { client: null, status: 'expired', detail: e.message });
      this.log('error', id, e.message);
      return;
    }
    const entry = { client, status: 'connecting', detail: '' };
    this.clients.set(id, entry);
    client.on('status', (status, detail) => {
      entry.status = status;
      entry.detail = detail || '';
      this.emit('update', { kind: 'account', id, status, detail });
      if (status === 'online') this.log('info', id, `${acc.name || id} 已上线`);
      if (status === 'risk' || status === 'expired') {
        this.log('error', id, detail);
        this.alert('account', `${acc.name || id} 已停止`, `${status === 'risk' ? '触发风控' : '登录失效'}：${detail}\n请在后台“账号”页粘贴新的 Cookie`);
      }
    });
    client.on('cookies', c => { acc.cookie = c; this.store.saveConfig(); });
    client.on('chat', ev => this.onChat(id, ev).catch(e => this.log('error', id, `处理消息出错：${e.message}`)));
    client.on('order', ev => this.onOrder(id, ev).catch(e => this.log('error', id, `处理订单出错：${e.message}`)));
    client.start();
  }

  stopAccount(id) {
    const e = this.clients.get(id);
    e?.client?.stop();
    this.clients.delete(id);
  }

  stopAll() { for (const id of [...this.clients.keys()]) this.stopAccount(id); }

  accountsView() {
    return this.cfg.accounts.map(a => {
      const c = this.clients.get(a.id);
      return { id: a.id, name: a.name, enabled: a.enabled !== false, status: c?.status || (a.enabled === false ? 'stopped' : 'offline'), detail: c?.detail || '', userId: c?.client?.myId || '' };
    });
  }

  // ---------------- 消息 ----------------

  async onChat(accountId, ev) {
    const entry = this.clients.get(accountId);
    const myId = entry?.client?.myId;
    const r = this.cfg.reply;
    if (ev.system) return;
    if (Date.now() - ev.time > r.ignoreOlderThan * 1000) return; // 重连后积压的旧消息不回
    const conv = this.store.conversation(accountId, ev.chatId, { itemId: ev.itemId, buyerId: ev.senderId === myId ? '' : ev.senderId, buyerName: ev.senderId === myId ? '' : ev.senderName });

    // 卖家自己发的：可能是机器人回推、切换口令、或者你本人在手机上回了
    if (ev.senderId === myId) {
      const mine = this.sentRecently.get(conv.key);
      if (mine && mine.has(ev.text)) { mine.delete(ev.text); return; }
      if (r.toggleKeyword && ev.text.trim() === r.toggleKeyword) {
        const manual = conv.manualUntil > Date.now();
        conv.manualUntil = manual ? 0 : Date.now() + r.manualMinutes * 60000;
        this.log('info', accountId, `${manual ? '🟢 恢复自动回复' : '🔴 人工接管'}：${conv.buyerName || conv.chatId}`);
      } else {
        this.store.addMessage(conv, 'seller', ev.text, 'human');
        if (r.autoPauseOnHuman) conv.manualUntil = Date.now() + r.manualMinutes * 60000;
      }
      this.store.saveState();
      this.emit('update', { kind: 'chat', key: conv.key });
      return;
    }

    if (ev.isCard) return; // [去支付] [信息卡片] 这类系统卡片不回复
    this.store.addMessage(conv, 'buyer', ev.text, 'buyer');
    this.store.bump('received');
    this.emit('update', { kind: 'chat', key: conv.key });

    const msg = conv.messages.at(-1);
    // 关闭自动回复或人工接管时，这条消息由你本人处理，标记掉，免得恢复自动后又被翻出来回复
    if (!r.enabled) { msg.handled = true; return; }
    if (conv.manualUntil > Date.now()) {
      msg.handled = true;
      this.alert('human', `${conv.buyerName || '买家'} 发来消息（人工接管中）`, ev.text);
      return;
    }
    // 合并窗口：买家几秒内连发多条，只在最后一条后统一回复一次
    clearTimeout(this.pending.get(conv.key));
    this.pending.set(conv.key, setTimeout(() => {
      this.pending.delete(conv.key);
      this.enqueue(conv.key, () => this.reply(accountId, conv));
    }, r.mergeWindow * 1000));
  }

  enqueue(key, fn) {
    const prev = this.queues.get(key) || Promise.resolve();
    const next = prev.then(fn, fn).catch(e => this.log('error', '', `回复失败：${e.message}`));
    this.queues.set(key, next);
    return next;
  }

  async itemInfo(accountId, itemId) {
    if (!itemId) return null;
    const cached = this.itemCache.get(itemId);
    if (cached && Date.now() - cached.at < 3600_000) return cached.item;
    try {
      const raw = await this.clients.get(accountId)?.client?.api.item(itemId);
      const item = summarizeItem(raw);
      if (item) {
        this.itemCache.set(itemId, { item, at: Date.now() });
        const cfgItem = (this.cfg.items[itemId] ||= {});
        if (!cfgItem.title) { cfgItem.title = item.title; cfgItem.price = item.price; this.store.saveConfig(); }
      }
      return item;
    } catch (e) {
      this.log('warn', accountId, `获取商品 ${itemId} 信息失败：${e.message}`);
      return null;
    }
  }

  /** 生成并发送一条回复。返回大脑的结果（测试和沙盒用） */
  async reply(accountId, conv) {
    const r = this.cfg.reply;
    // 这次要回的是所有还没处理的买家消息。开始处理就标记，回复过程中（模拟打字的那几秒）新来的消息留给下一轮，
    // 不能用“最后一段连续的买家消息”：回复发出后会排在新消息后面，新消息就永远轮不到了
    const pending = conv.messages.filter(m => m.role === 'buyer' && !m.handled);
    if (!pending.length) return null;
    for (const m of pending) m.handled = true;
    const text = pending.map(m => m.text).join('\n');
    const history = conv.messages.filter(m => !pending.includes(m)).map(m => ({ role: m.role === 'buyer' ? 'buyer' : 'seller', text: m.text }));
    const item = await this.itemInfo(accountId, conv.itemId);
    const out = [];
    if (r.welcome && !conv.welcomed) { out.push(render(r.welcome, { title: item?.title || '', buyer: conv.buyerName || '' })); conv.welcomed = true; }
    const res = await this.think({ text, itemId: conv.itemId, item, itemCfg: this.cfg.items[conv.itemId] || {}, history, bargain: conv.bargain, buyerName: conv.buyerName, rules: this.cfg.rules, ai: this.cfg.ai, persona: this.cfg.ai.persona });
    if (res.intent === 'price') conv.bargain = res.bargain;
    if (res.error) {
      this.log('error', accountId, `AI 回复失败：${res.error}`);
      this.alert('human', `AI 没能回复 ${conv.buyerName || '买家'}`, `${text}\n（${res.error}）`);
      if (r.fallback) out.push(r.fallback);
    } else if (res.reply) out.push(res.reply);
    if (res.guard?.length) this.log('warn', accountId, `护栏拦截（${res.guard.join('、')}）：${res.raw || ''}`.slice(0, 300));
    for (const msg of out) await this.send(accountId, conv, msg, res.source === 'rule' ? 'rule' : 'ai');
    return res;
  }

  async send(accountId, conv, text, by = 'manual') {
    const client = this.clients.get(accountId)?.client;
    if (!client) throw new Error('账号未连接');
    const r = this.cfg.reply;
    if (by === 'ai' || by === 'rule') {
      await sleep(rand(r.delayMin, r.delayMax) * 1000 + Math.min(text.length * 80, 4000));
      if (conv.manualUntil > Date.now()) return false; // 等待期间你接管了，就不发了（发货消息不受影响）
    }
    // 频率限制：滑动一分钟窗口
    const times = (this.sendTimes.get(accountId) || []).filter(t => Date.now() - t < this.rateWindowMs);
    if (times.length >= r.maxPerMinute) {
      const wait = this.rateWindowMs - (Date.now() - times[0]) + 200;
      this.log('warn', accountId, `发送太频繁，等待 ${Math.ceil(wait / 1000)} 秒`);
      await sleep(wait);
    }
    times.push(Date.now());
    this.sendTimes.set(accountId, times);
    const mine = this.sentRecently.get(conv.key) || new Set();
    mine.add(text);
    this.sentRecently.set(conv.key, mine);
    await client.sendText(conv.chatId, conv.buyerId, text);
    this.store.addMessage(conv, 'seller', text, by);
    if (by !== 'delivery') this.store.bump(by === 'manual' ? 'manual' : 'replied'); // 发货消息单独计入 delivered
    this.emit('update', { kind: 'chat', key: conv.key });
    return true;
  }

  // ---------------- 订单 / 自动发货 ----------------

  async onOrder(accountId, ev) {
    const orders = this.store.state.orders;
    const id = ev.orderId || `${ev.chatId || ev.buyerId}-${ev.itemId || ''}`;
    const o = (orders[id] ||= { id, orderId: ev.orderId, accountId, buyerId: ev.buyerId, chatId: ev.chatId, itemId: ev.itemId, created: Date.now() });
    for (const k of ['buyerId', 'chatId', 'itemId']) if (!o[k] && ev[k]) o[k] = ev[k];
    o.status = ev.status;
    o.updated = Date.now();
    this.store.saveState();
    this.emit('update', { kind: 'order', id });
    if (ev.status !== 'paid') return;
    this.store.bump('paid');
    const title = this.cfg.items[o.itemId]?.title || o.itemId || '';
    this.log('info', accountId, `💰 买家已付款：${title}（订单 ${o.orderId || '未知'}）`);
    const d = this.cfg.items[o.itemId]?.delivery;
    if (!d?.enabled) { this.alert('paid', '买家已付款，请发货', `${title}\n订单 ${o.orderId || '未知'}`); return; }
    // 排进会话队列，保证发货消息在正在进行的回复之后，聊天顺序不乱
    const key = `${accountId}:${o.chatId || ''}`;
    await this.enqueue(key, () => this.deliver(accountId, o));
  }

  async deliver(accountId, o) {
    if (o.delivered) return; // 幂等：同一订单的付款消息可能推送多次
    const item = this.cfg.items[o.itemId];
    const d = item.delivery;
    const cards = d.cards || [];
    if (!cards.length) {
      this.log('error', accountId, `「${item.title}」卡密库存为 0，订单 ${o.orderId} 未能自动发货`);
      this.alert('stock', '卡密没库存了', `「${item.title}」订单 ${o.orderId} 需要手动发货`);
      return;
    }
    // 付款通知里不一定带会话 ID，按买家 + 商品找之前的会话
    const chatId = o.chatId || Object.values(this.store.state.conversations).find(c => c.accountId === accountId && c.buyerId === o.buyerId && (!o.itemId || c.itemId === o.itemId))?.chatId;
    if (!chatId || !o.buyerId) {
      this.log('error', accountId, `订单 ${o.orderId} 找不到对应的会话，无法自动发货`);
      this.alert('paid', '买家已付款，但无法自动发货', `「${item.title}」订单 ${o.orderId}，请手动发货`);
      return;
    }
    const conv = this.store.conversation(accountId, chatId, { itemId: o.itemId, buyerId: o.buyerId });
    const card = cards.shift(); // 先占用，发送失败再放回
    o.delivered = true;
    this.store.saveConfig();
    this.store.saveState();
    try {
      const sent = await this.send(accountId, conv, render(d.template || '感谢购买！你的卡密：{card}\n有问题随时找我～', { card, title: item.title }), 'delivery');
      if (!sent) throw new Error('消息没有发出');
    } catch (e) {
      cards.unshift(card);
      o.delivered = false;
      this.store.saveConfig();
      this.log('error', accountId, `订单 ${o.orderId} 发货消息发送失败：${e.message}`);
      return;
    }
    o.card = card;
    (d.used ||= []).push({ card, orderId: o.orderId, time: Date.now() });
    this.store.bump('delivered');
    if (d.confirm !== false && o.orderId) {
      try {
        await this.clients.get(accountId).client.api.confirmShipment(o.orderId);
        o.confirmed = true;
      } catch (e) {
        this.log('warn', accountId, `订单 ${o.orderId} 卡密已发送，但闲鱼“确认发货”失败：${e.message}，请手动确认`);
      }
    }
    this.store.saveConfig();
    this.store.saveState();
    this.log('info', accountId, `📦 已自动发货：${item.title} → 订单 ${o.orderId}`);
    this.alert('delivered', '已自动发货', `${item.title}\n订单 ${o.orderId}，剩余库存 ${cards.length}`);
    if (cards.length <= 3) this.alert('stock', '卡密库存不足', `「${item.title}」只剩 ${cards.length} 个`);
  }

  // ---------------- 给网页用 ----------------

  overview() {
    const day = new Date().toISOString().slice(0, 10);
    return { accounts: this.accountsView(), today: this.store.state.stats[day] || {}, stats: this.store.state.stats, config: publicConfig(this.cfg) };
  }

  /** 沙盒试聊：走完整的大脑逻辑，但不连闲鱼、不发送 */
  async sandbox({ text, itemId, history = [], bargain = 0 }) {
    const itemCfg = this.cfg.items[itemId] || {};
    const item = itemId ? { id: itemId, title: itemCfg.title || '测试商品', price: Number(itemCfg.price) || 0, priceText: `¥${itemCfg.price || 0}`, desc: itemCfg.notes || '', stock: null } : null;
    return this.think({ text, itemId, item, itemCfg, history, bargain, rules: this.cfg.rules, ai: this.cfg.ai, persona: this.cfg.ai.persona });
  }
}
