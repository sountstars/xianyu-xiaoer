// 闲鱼网页版 IM 协议：签名、各种 id、WebSocket 帧、消息解析。
// 协议细节参考了开源项目 XianyuAutoAgent（GPL-3.0）与 xianyu-auto-reply（AGPL-3.0）的公开实现，代码为独立编写。
import { createHash, randomInt } from 'node:crypto';
import { decode } from './msgpack.js';

export const APP_KEY = '34839810';
export const IM_APP_KEY = '444e9908a51d1cb236a27862abc769c9';
export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';

export function parseCookies(str) {
  const out = {};
  for (const part of String(str || '').split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export const cookieString = jar => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');

/** mtop 接口签名：md5(token&t&appKey&data)，token 是 _m_h5_tk 下划线前的部分 */
export function sign(t, token, data, appKey = APP_KEY) {
  return createHash('md5').update(`${token}&${t}&${appKey}&${data}`).digest('hex');
}

export const mid = () => `${randomInt(1000)}${Date.now()} 0`;
export const uuid = () => `-${Date.now()}1`;

export function deviceId(userId) {
  const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
  let s = '';
  for (let i = 0; i < 36; i++) {
    if ([8, 13, 18, 23].includes(i)) s += '-';
    else if (i === 14) s += '4';
    else if (i === 19) s += chars[(randomInt(16) & 0x3) | 0x8];
    else s += chars[randomInt(16)];
  }
  return `${s}-${userId}`;
}

// ---------------- WebSocket 帧 ----------------

export function registerFrame(token, did) {
  return {
    lwp: '/reg',
    headers: {
      'cache-header': 'app-key token ua wv', 'app-key': IM_APP_KEY, token,
      ua: `${UA} DingTalk(2.1.5) OS(Windows/10) Browser(Chrome/133.0.0.0) DingWeb/2.1.5 IMPaaS DingWeb/2.1.5`,
      dt: 'j', wv: 'im:3,au:3,sy:6', sync: '0,0;0;0;', did, mid: mid(),
    },
  };
}

export function syncAckFrame(now = Date.now()) {
  return { lwp: '/r/SyncStatus/ackDiff', headers: { mid: mid() }, body: [{ pipeline: 'sync', tooLong2Tag: 'PNM,1', channel: 'sync', topic: 'sync', highPts: 0, pts: now * 1000, seq: 0, timestamp: now }] };
}

export const heartbeatFrame = () => ({ lwp: '/!', headers: { mid: mid() } });

/** 服务端每条带 mid 的消息都要回一个 ack，否则会重复推送 */
export function ackFrame(msg) {
  const h = msg?.headers || {};
  const ack = { code: 200, headers: { mid: h.mid || mid(), sid: h.sid || '' } };
  for (const k of ['app-key', 'ua', 'dt']) if (h[k]) ack.headers[k] = h[k];
  return ack;
}

export function sendTextFrame({ chatId, toId, myId, text }) {
  const data = Buffer.from(JSON.stringify({ contentType: 1, text: { text } })).toString('base64');
  return {
    lwp: '/r/MessageSend/sendByReceiverScope',
    headers: { mid: mid() },
    body: [
      {
        uuid: uuid(), cid: `${chatId}@goofish`, conversationType: 1,
        content: { contentType: 101, custom: { type: 1, data } },
        redPointPolicy: 0, extension: { extJson: '{}' }, ctx: { appVersion: '1.0', platform: 'web' }, mtags: {}, msgReadStatusSetting: 1,
      },
      { actualReceivers: [`${toId}@goofish`, `${myId}@goofish`] },
    ],
  };
}

// ---------------- 消息解析 ----------------

/** syncPushPackage 里的 data：有的是 base64 JSON（不需要处理的通知），聊天消息是 base64 MessagePack */
export function decodeSyncData(data) {
  const raw = Buffer.from(String(data).replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  try {
    JSON.parse(raw.toString('utf8'));
    return null; // 纯 JSON 的是已读回执等通知，没有业务内容
  } catch { /* 不是 JSON，按 MessagePack 解 */ }
  return decode(raw);
}

export const PAID_TEXTS = ['[我已付款，等待你发货]', '[买家已付款]', '[付款完成]', '[已付款，待发货]', '[我已付款，请添加自提信息]'];
const ORDER_STATUS = { 等待买家付款: 'unpaid', 等待卖家发货: 'paid', 交易关闭: 'closed', 交易成功: 'done' };

export function extractOrderId(obj) {
  const s = JSON.stringify(obj);
  for (const re of [/orderId[=:\\"]+(\d{10,})/, /order_detail\?id=(\d{10,})/, /bizOrderId[=:\\"]+(\d{10,})/]) {
    const m = s.match(re);
    if (m) return m[1];
  }
  return null;
}

const strip = v => String(v || '').split('@')[0];

/**
 * 解码后的消息 → 统一事件：
 *   { type: 'chat', chatId, senderId, senderName, text, itemId, time, isCard }
 *   { type: 'order', status: 'unpaid'|'paid'|'closed'|'done', orderId, buyerId, chatId, itemId, time }
 *   { type: 'typing' } / { type: 'other' }
 */
export function parseMessage(m) {
  if (!m || typeof m !== 'object') return { type: 'other' };
  const m1 = m['1'];
  if (Array.isArray(m1) && typeof m1[0]?.['1'] === 'string' && m1[0]['1'].includes('@goofish')) return { type: 'typing' };

  const red = m['3']?.redReminder;
  if (red && ORDER_STATUS[red]) {
    return { type: 'order', status: ORDER_STATUS[red], orderId: extractOrderId(m), buyerId: strip(typeof m1 === 'string' ? m1 : m1?.['10']?.senderUserId), chatId: strip(m1?.['2'] || m['2']), itemId: itemIdFrom(m1?.['10']?.reminderUrl), time: Date.now() };
  }
  const r = m1?.['10'];
  if (!r || typeof r !== 'object' || !('reminderContent' in r)) return { type: 'other' };
  const text = String(r.reminderContent ?? '');
  const ev = {
    type: 'chat', chatId: strip(m1['2']), senderId: String(r.senderUserId || ''), senderName: String(r.reminderTitle || ''),
    text, itemId: itemIdFrom(r.reminderUrl), time: Number(m1['5']) || Date.now(),
    isCard: /^\[.*\]$/.test(text.trim()), // [去支付] [信息卡片] 之类的系统卡片
    system: m['3']?.needPush === 'false',
  };
  if (PAID_TEXTS.includes(text.trim())) return { ...ev, type: 'order', status: 'paid', orderId: extractOrderId(m), buyerId: ev.senderId };
  return ev;
}

export function itemIdFrom(url) {
  return String(url || '').match(/itemId=(\d+)/)?.[1] || null;
}

/** 一条 WebSocket 消息里可能有多条同步数据，全部解出来 */
export function parseFrame(frame) {
  const list = frame?.body?.syncPushPackage?.data;
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const d of list) {
    if (!d?.data) continue;
    try {
      const m = decodeSyncData(d.data);
      if (m) out.push(parseMessage(m));
    } catch { /* 个别解不开的忽略，不影响其他消息 */ }
  }
  return out;
}

/** 商品详情接口返回的 itemDO → 给 AI 看的简洁描述 */
export function summarizeItem(item) {
  if (!item) return null;
  const yuan = v => Math.round(Number(v || 0)) / 100;
  const skus = (item.skuList || []).map(s => ({ spec: (s.propertyList || []).map(p => p.valueText).filter(Boolean).join(' ') || '默认规格', price: yuan(s.price), stock: s.quantity ?? 0 }));
  const prices = skus.map(s => s.price).filter(p => p > 0);
  const price = prices.length ? Math.min(...prices) : Number(item.soldPrice || 0);
  return { id: String(item.itemId || item.id || ''), title: item.title || '', desc: String(item.desc || '').slice(0, 800), price, priceText: prices.length && Math.max(...prices) !== price ? `¥${price} - ¥${Math.max(...prices)}` : `¥${price}`, stock: item.quantity ?? null, skus };
}
