// 单个闲鱼账号的长连接：注册、心跳、ack、断线重连、定时换 token。对外只发事件。
import { EventEmitter } from 'node:events';
import { CookieExpiredError, RiskError, XianyuApi } from './api.js';
import { UA, ackFrame, deviceId, heartbeatFrame, parseFrame, registerFrame, sendTextFrame, syncAckFrame } from './protocol.js';

const WS_URL = () => process.env.XY_WS_URL || 'wss://wss-goofish.dingtalk.com/';

/**
 * 事件：
 *   status (state, detail)   state: connecting | online | offline | risk | expired | stopped
 *   chat (ev) / order (ev)   见 protocol.parseMessage
 *   cookies (str)            Cookie 被服务端更新，调用方负责保存
 */
export class XianyuClient extends EventEmitter {
  constructor({ cookie, heartbeatMs = 15000, tokenRefreshMs = 3600_000, fetchImpl } = {}) {
    super();
    this.api = new XianyuApi(cookie, { onCookies: c => this.emit('cookies', c), fetchImpl });
    this.myId = this.api.userId;
    this.did = deviceId(this.myId);
    this.heartbeatMs = heartbeatMs;
    this.tokenRefreshMs = tokenRefreshMs;
    this.state = 'offline';
    this.stopped = false;
    this.seen = new Map(); // 去重：服务端偶尔会重复推送同一条消息
    this.backoff = 1000;
  }

  setState(state, detail = '') {
    if (this.state === state && !detail) return;
    this.state = state;
    this.emit('status', state, detail);
  }

  async start() {
    this.stopped = false;
    while (!this.stopped) {
      try {
        this.setState('connecting');
        await this.connectOnce();
        this.backoff = 1000;
      } catch (e) {
        if (e instanceof RiskError) { this.setState('risk', e.message); return; }
        if (e instanceof CookieExpiredError) { this.setState('expired', e.message); return; }
        if (this.stopped) break;
        this.setState('offline', e.message);
      }
      if (this.stopped) break;
      // 指数退避，最长 60 秒，避免网络抖动时疯狂重连触发风控
      await new Promise(r => { this.wakeup = r; setTimeout(r, this.backoff); });
      this.backoff = Math.min(this.backoff * 2, 60000);
    }
    this.setState('stopped');
  }

  stop() {
    this.stopped = true;
    this.wakeup?.();
    try { this.ws?.close(); } catch { /* 已关闭 */ }
  }

  connectOnce() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearInterval(this.hbTimer);
        clearTimeout(this.tokenTimer);
        err ? reject(err) : resolve();
      };
      this.api.imToken(this.did).then(token => {
        const ws = new WebSocket(WS_URL(), { headers: { Cookie: this.api.cookie, Origin: 'https://www.goofish.com', 'User-Agent': UA, Pragma: 'no-cache', 'Cache-Control': 'no-cache' } });
        this.ws = ws;
        let lastPong = Date.now();
        ws.onopen = () => {
          ws.send(JSON.stringify(registerFrame(token, this.did)));
          setTimeout(() => { if (ws.readyState === 1) ws.send(JSON.stringify(syncAckFrame())); }, 500);
          this.hbTimer = setInterval(() => {
            if (Date.now() - lastPong > this.heartbeatMs * 2 + 5000) { ws.close(); return done(new Error('心跳超时')); }
            if (ws.readyState === 1) ws.send(JSON.stringify(heartbeatFrame()));
          }, this.heartbeatMs);
          // token 一小时左右过期：主动断开重连，start() 会重新拿 token
          this.tokenTimer = setTimeout(() => { this.backoff = 0; ws.close(); }, this.tokenRefreshMs);
          this.setState('online');
        };
        ws.onmessage = ({ data }) => {
          let frame;
          try { frame = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8')); } catch { return; }
          lastPong = Date.now();
          if (frame.headers?.mid && frame.code === undefined) ws.send(JSON.stringify(ackFrame(frame)));
          for (const ev of parseFrame(frame)) this.dispatch(ev);
        };
        ws.onerror = e => done(new Error(`连接出错：${e.message || e.type}`));
        ws.onclose = () => done(this.stopped ? null : new Error('连接断开'));
      }, done);
    });
  }

  dispatch(ev) {
    if (ev.type !== 'chat' && ev.type !== 'order') return;
    const key = `${ev.type}:${ev.chatId}:${ev.time}:${ev.text || ev.status}:${ev.orderId || ''}`;
    if (this.seen.has(key)) return;
    this.seen.set(key, Date.now());
    if (this.seen.size > 2000) for (const [k] of [...this.seen].slice(0, 1000)) this.seen.delete(k);
    this.emit(ev.type, ev);
  }

  async sendText(chatId, toId, text) {
    if (this.ws?.readyState !== 1) throw new Error('连接未就绪，消息没有发出');
    this.ws.send(JSON.stringify(sendTextFrame({ chatId, toId, myId: this.myId, text })));
  }
}
