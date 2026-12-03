// 模拟闲鱼服务器：mtop HTTP 接口 + WebSocket 消息推送（MessagePack 编码，和真实格式一致）。
// 零依赖：WebSocket 服务端的握手和帧编解码在这里手写。
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { encode } from '../src/xianyu/msgpack.js';
import { APP_KEY, parseCookies, sign } from '../src/xianyu/protocol.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function wsFrame(text) {
  const payload = Buffer.from(text);
  const len = payload.length;
  const head = len < 126 ? Buffer.from([0x81, len]) : len < 65536 ? Buffer.from([0x81, 126, len >> 8, len & 255]) : (() => { const h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(len), 2); return h; })();
  return Buffer.concat([head, payload]);
}

/** 解析客户端发来的帧（客户端帧一定带掩码），返回 [{ opcode, text }]，以及剩余未完整的字节 */
function parseFrames(buf) {
  const out = [];
  let p = 0;
  while (p + 2 <= buf.length) {
    const op = buf[p] & 0x0f;
    let len = buf[p + 1] & 0x7f;
    let q = p + 2;
    if (len === 126) { if (q + 2 > buf.length) break; len = buf.readUInt16BE(q); q += 2; }
    else if (len === 127) { if (q + 8 > buf.length) break; len = Number(buf.readBigUInt64BE(q)); q += 8; }
    if (q + 4 + len > buf.length) break;
    const mask = buf.subarray(q, q + 4);
    const data = Buffer.from(buf.subarray(q + 4, q + 4 + len));
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    out.push({ op, text: data.toString('utf8') });
    p = q + 4 + len;
  }
  return { frames: out, rest: buf.subarray(p) };
}

export async function startMockXianyu({ userId = '2200000001', token = '9f8e7d6c5b4a39281706f5e4d3c2b1a0' } = {}) {
  const m = {
    userId, imToken: 'im-token-001', h5token: token,
    mode: 'ok',                 // ok | risk | expired
    tokenCalls: 0, signErrors: 0, issuedFreshToken: false,
    registered: [], heartbeats: 0, acks: 0, sent: [], consigned: [], itemCalls: 0,
    sockets: new Set(),
    items: { '700000000001': { itemId: '700000000001', title: '索尼 WH-1000XM4 降噪耳机 9 成新', desc: '自用一年，无磕碰，配件齐全，电池健康。', soldPrice: '120', quantity: 1, skuList: [] } },
  };

  const mtop = (res, ret, data, headers = {}) => { res.writeHead(200, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify({ ret: [ret], data })); };

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const cookies = parseCookies(req.headers.cookie);
      const data = new URLSearchParams(body).get('data') || '';
      if (url.pathname.startsWith('/newlogin/hasLogin.do')) {
        m.hasLoginCalls = (m.hasLoginCalls || 0) + 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // 和真实接口一致：登录失效时 success 依然是 true，靠 resultCode / titleMsg 区分（2026-12 实测）
        return res.end(JSON.stringify(m.mode === 'ok'
          ? { content: { success: true, data: { resultCode: 0 } }, hasError: false }
          : { content: { data: { titleMsg: '您的登录态已失效，请重新登录', resultCode: 100, changeView: 'default' }, status: 0, success: true }, hasError: false }));
      }
      const api = url.pathname.split('/')[2];
      if (!api) { res.writeHead(404); return res.end(); }
      if (m.mode === 'risk') return mtop(res, 'RGV587_ERROR::SM::哎哟喂,被挤爆啦,请稍后重试');
      if (m.mode === 'expired') return mtop(res, 'FAIL_SYS_SESSION_EXPIRED::Session过期');
      // 第一次请求故意不认旧令牌，下发新的 _m_h5_tk，验证客户端会吸收 Set-Cookie 并重试
      const h5 = (cookies._m_h5_tk || '').split('_')[0];
      if (h5 !== m.h5token) {
        m.issuedFreshToken = true;
        return mtop(res, 'FAIL_SYS_TOKEN_EXOIRED::令牌过期', {}, { 'Set-Cookie': `_m_h5_tk=${m.h5token}_${Date.now()}; Path=/; Domain=.goofish.com` });
      }
      const qs = url.searchParams;
      if (qs.get('appKey') !== APP_KEY || qs.get('sign') !== sign(qs.get('t'), h5, data)) { m.signErrors++; return mtop(res, 'FAIL_SYS_ILLEGAL_SIGN::签名错误'); }
      if (api === 'mtop.taobao.idlemessage.pc.login.token') { m.tokenCalls++; return mtop(res, 'SUCCESS::调用成功', { accessToken: m.imToken }); }
      if (api === 'mtop.taobao.idle.pc.detail') { m.itemCalls++; const it = m.items[JSON.parse(data).itemId]; return mtop(res, 'SUCCESS::调用成功', { itemDO: it || null }); }
      if (api === 'mtop.taobao.idle.logistic.consign.dummy') { m.consigned.push(JSON.parse(data).orderId); return mtop(res, 'SUCCESS::调用成功', {}); }
      mtop(res, 'FAIL_BIZ_UNKNOWN_API::不支持');
    });
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    m.sockets.add(socket);
    m.lastWsCookie = req.headers.cookie;
    socket.userId = parseCookies(req.headers.cookie).unb; // 多账号：按 Cookie 里的用户把消息推给对应的连接
    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
      const { frames, rest } = parseFrames(Buffer.concat([buf, chunk]));
      buf = rest;
      for (const f of frames) {
        if (f.op === 8) { socket.end(); continue; }
        if (f.op !== 1) continue;
        const msg = JSON.parse(f.text);
        if (msg.lwp === '/reg') { m.registered.push(msg.headers.token); socket.write(wsFrame(JSON.stringify({ code: 200, headers: { mid: msg.headers.mid } }))); }
        else if (msg.lwp === '/!') { m.heartbeats++; socket.write(wsFrame(JSON.stringify({ code: 200, headers: { mid: msg.headers.mid } }))); }
        else if (msg.lwp === '/r/MessageSend/sendByReceiverScope') {
          const b = msg.body[0];
          const text = JSON.parse(Buffer.from(b.content.custom.data, 'base64').toString()).text.text;
          const sent = { chatId: b.cid.split('@')[0], to: msg.body[1].actualReceivers[0].split('@')[0], from: socket.userId, text, time: Date.now() };
          m.sent.push(sent);
          // 真实服务端会把卖家发出的消息同步回来
          if (m.echo !== false) setTimeout(() => m.pushChat({ chatId: sent.chatId, senderId: socket.userId, senderName: '我', text, itemId: m.lastItem, toUser: socket.userId }), 50);
        } else if (msg.code === 200) m.acks++;
      }
    });
    socket.on('close', () => m.sockets.delete(socket));
    socket.on('error', () => m.sockets.delete(socket));
  });

  /** toUser：推给哪个卖家账号的连接，默认第一个账号 */
  const push = (message, toUser = m.userId) => {
    const data = encode(message).toString('base64');
    const frame = JSON.stringify({ lwp: '/s/para', headers: { mid: `${Date.now()}${Math.random()}`, sid: 's1' }, body: { syncPushPackage: { data: [{ data }] } } });
    for (const s of m.sockets) if (s.userId === toUser) s.write(wsFrame(frame));
  };

  m.pushChat = ({ chatId, senderId, senderName = '买家小王', text, itemId = '700000000001', time = Date.now(), toUser }) => {
    m.lastItem = itemId;
    push({ 1: { 2: `${chatId}@goofish`, 5: time, 10: { reminderTitle: senderName, senderUserId: senderId, reminderContent: text, reminderUrl: `fleamarket://message_chat?itemId=${itemId}&peerUserId=${senderId}` } }, 3: { needPush: 'true' } }, toUser);
  };
  /** 付款：真实情况是一条 [我已付款，等待你发货] 的系统卡片消息，订单号在卡片的跳转链接里 */
  m.pushPaid = ({ chatId, buyerId, orderId, itemId = '700000000001' }) => {
    m.lastItem = itemId;
    push({ 1: { 2: `${chatId}@goofish`, 5: Date.now(), 6: { 3: { 5: JSON.stringify({ dxCard: { item: { main: { exContent: { button: { targetUrl: `fleamarket://order_detail?id=${orderId}&orderId=${orderId}` } } } } } }) } }, 10: { reminderTitle: '买家小王', senderUserId: buyerId, reminderContent: '[我已付款，等待你发货]', reminderUrl: `fleamarket://message_chat?itemId=${itemId}` } }, 3: { needPush: 'true' } });
  };
  m.pushTyping = chatId => push({ 1: [{ 1: `${chatId}@goofish` }] });
  m.dropAll = () => { for (const s of m.sockets) s.destroy(); };

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  m.httpBase = `http://127.0.0.1:${port}`;
  m.wsUrl = `ws://127.0.0.1:${port}/`;
  m.cookie = `cna=abc; unb=${userId}; cookie2=c2; _m_h5_tk=stale_1; XSRF-TOKEN=x`;
  m.close = () => new Promise(r => { for (const s of m.sockets) s.destroy(); server.close(r); });
  return m;
}
