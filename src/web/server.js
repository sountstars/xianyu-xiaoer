// 网页后台：零依赖 HTTP 服务 + SSE 实时推送。默认只监听本机 127.0.0.1
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { NOTIFY_TYPES, notify } from '../notify.js';
import { publicConfig } from '../store.js';

const UI = new URL('./ui.html', import.meta.url);
const MASKED = /^••••/;

class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((ok, fail) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { fail(new HttpError(413, '内容太大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return ok({});
      try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { fail(new HttpError(400, 'JSON 格式不对')); }
    });
    req.on('error', fail);
  });
}

const safeEq = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
const num = (v, lo, hi, def) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def; };

export function createApp(bot, { notifyImpl = notify } = {}) {
  const store = bot.store;
  const sessions = new Set();
  const clients = new Set();
  bot.on('update', u => { for (const res of clients) res.write(`data: ${JSON.stringify(u)}\n\n`); });

  const authed = req => {
    if (!store.config.password) return true;
    const token = (req.headers.cookie || '').match(/xp_session=([a-f0-9]+)/)?.[1];
    return Boolean(token && sessions.has(token));
  };

  const convView = c => ({ key: c.key, accountId: c.accountId, chatId: c.chatId, buyerName: c.buyerName, buyerId: c.buyerId, itemId: c.itemId, itemTitle: store.config.items[c.itemId]?.title || '', bargain: c.bargain, manual: c.manualUntil > Date.now(), manualUntil: c.manualUntil, updated: c.updated, last: c.messages.at(-1) || null, unread: c.messages.length });

  const routes = {
    'POST /api/login': async (req) => {
      const { password } = await readBody(req);
      if (!store.config.password || !safeEq(password || '', store.config.password)) throw new HttpError(401, '密码不对');
      const token = randomBytes(24).toString('hex');
      sessions.add(token);
      return { ok: true, _cookie: `xp_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` };
    },
    'GET /api/overview': () => bot.overview(),
    'GET /api/conversations': () => Object.values(store.state.conversations).sort((a, b) => (b.updated || 0) - (a.updated || 0)).slice(0, 300).map(convView),
    'GET /api/conversation': (req, url) => {
      const c = store.state.conversations[url.searchParams.get('key')];
      if (!c) throw new HttpError(404, '没有这个会话');
      return { ...convView(c), messages: c.messages };
    },
    'POST /api/conversation/send': async (req) => {
      const { key, text } = await readBody(req);
      const c = store.state.conversations[key];
      if (!c) throw new HttpError(404, '没有这个会话');
      if (!String(text || '').trim()) throw new HttpError(400, '消息不能为空');
      await bot.send(c.accountId, c, String(text).trim().slice(0, 1000), 'manual');
      return { ok: true };
    },
    'POST /api/conversation/manual': async (req) => {
      const { key, on } = await readBody(req);
      const c = store.state.conversations[key];
      if (!c) throw new HttpError(404, '没有这个会话');
      c.manualUntil = on ? Date.now() + store.config.reply.manualMinutes * 60000 : 0;
      store.saveState();
      return convView(c);
    },
    'GET /api/orders': () => Object.values(store.state.orders).sort((a, b) => (b.updated || 0) - (a.updated || 0)).slice(0, 300).map(o => ({ ...o, itemTitle: store.config.items[o.itemId]?.title || '' })),
    'GET /api/logs': () => store.state.logs.slice(-300).reverse(),

    'POST /api/accounts': async (req) => {
      const { name, cookie } = await readBody(req);
      if (!/unb=\d+/.test(cookie || '')) throw new HttpError(400, 'Cookie 里没有 unb=…，请在已登录的闲鱼网页版复制完整 Cookie');
      const id = `a${Date.now().toString(36)}`;
      store.config.accounts.push({ id, name: String(name || '').slice(0, 30) || `账号${store.config.accounts.length + 1}`, cookie: String(cookie).trim(), enabled: true });
      store.saveConfig();
      bot.startAccount(id);
      return { id };
    },
    'POST /api/account/update': async (req) => {
      const { id, name, cookie, enabled } = await readBody(req);
      const a = store.config.accounts.find(x => x.id === id);
      if (!a) throw new HttpError(404, '没有这个账号');
      if (name !== undefined) a.name = String(name).slice(0, 30);
      if (cookie && !MASKED.test(cookie)) {
        if (!/unb=\d+/.test(cookie)) throw new HttpError(400, 'Cookie 里没有 unb=…');
        a.cookie = String(cookie).trim();
      }
      if (enabled !== undefined) a.enabled = Boolean(enabled);
      store.saveConfig();
      a.enabled === false ? bot.stopAccount(id) : bot.startAccount(id);
      return { ok: true };
    },
    'POST /api/account/delete': async (req) => {
      const { id } = await readBody(req);
      bot.stopAccount(id);
      store.config.accounts = store.config.accounts.filter(a => a.id !== id);
      store.saveConfig();
      return { ok: true };
    },

    'POST /api/settings': async (req) => {
      const b = await readBody(req);
      const c = store.config;
      if (b.ai) {
        for (const k of ['provider', 'baseUrl', 'model', 'persona']) if (b.ai[k] !== undefined) c.ai[k] = String(b.ai[k]);
        if (b.ai.apiKey !== undefined && !MASKED.test(b.ai.apiKey)) c.ai.apiKey = String(b.ai.apiKey).trim();
        if (!['openai', 'claude'].includes(c.ai.provider)) throw new HttpError(400, 'AI 提供方只能是 openai 或 claude');
      }
      if (b.reply) {
        const r = c.reply, n = b.reply;
        if (n.enabled !== undefined) r.enabled = Boolean(n.enabled);
        if (n.autoPauseOnHuman !== undefined) r.autoPauseOnHuman = Boolean(n.autoPauseOnHuman);
        r.delayMin = num(n.delayMin, 0, 120, r.delayMin);
        r.delayMax = Math.max(r.delayMin, num(n.delayMax, 0, 300, r.delayMax));
        r.mergeWindow = num(n.mergeWindow, 0, 60, r.mergeWindow);
        r.maxPerMinute = num(n.maxPerMinute, 1, 60, r.maxPerMinute);
        r.manualMinutes = num(n.manualMinutes, 1, 24 * 60, r.manualMinutes);
        r.ignoreOlderThan = num(n.ignoreOlderThan, 30, 86400, r.ignoreOlderThan);
        for (const k of ['toggleKeyword', 'welcome', 'fallback']) if (n[k] !== undefined) r[k] = String(n[k]).slice(0, 300);
      }
      if (b.notify) {
        if (b.notify.type && !NOTIFY_TYPES.includes(b.notify.type)) throw new HttpError(400, '不支持的通知方式');
        Object.assign(c.notify, { type: b.notify.type ?? c.notify.type, url: b.notify.url ?? c.notify.url, events: { ...c.notify.events, ...(b.notify.events || {}) } });
      }
      if (b.password !== undefined && !MASKED.test(b.password)) { c.password = String(b.password); sessions.clear(); }
      store.saveConfig();
      return publicConfig(c);
    },
    'POST /api/notify/test': async () => {
      const ok = await notifyImpl({ ...store.config.notify, events: {} }, 'test', '测试通知', '收到这条说明通知配置正确');
      if (!ok) throw new HttpError(400, '还没有填写通知方式和地址');
      return { ok };
    },

    'POST /api/item': async (req) => {
      const b = await readBody(req);
      const id = String(b.id || '').trim();
      if (!/^\d{6,}$/.test(id)) throw new HttpError(400, '商品 ID 应该是一串数字（商品链接里 itemId= 后面的部分）');
      const it = (store.config.items[id] ||= {});
      for (const k of ['title', 'notes']) if (b[k] !== undefined) it[k] = String(b[k]).slice(0, 2000);
      for (const k of ['price', 'floorPrice', 'bargainRounds']) if (b[k] !== undefined) it[k] = b[k] === '' ? undefined : num(b[k], 0, 1e7, undefined);
      if (it.floorPrice && it.price && it.floorPrice > it.price) throw new HttpError(400, '底价不能高于标价');
      if (b.delivery) {
        const d = (it.delivery ||= { enabled: false, cards: [], template: '', confirm: true });
        if (b.delivery.enabled !== undefined) d.enabled = Boolean(b.delivery.enabled);
        if (b.delivery.confirm !== undefined) d.confirm = Boolean(b.delivery.confirm);
        if (b.delivery.template !== undefined) d.template = String(b.delivery.template).slice(0, 1000);
        if (b.delivery.addCards) d.cards.push(...String(b.delivery.addCards).split('\n').map(s => s.trim()).filter(Boolean));
        if (b.delivery.cards) d.cards = b.delivery.cards.map(String);
      }
      store.saveConfig();
      return it;
    },
    'POST /api/item/delete': async (req) => {
      const { id } = await readBody(req);
      delete store.config.items[id];
      store.saveConfig();
      return { ok: true };
    },
    'POST /api/rules': async (req) => {
      const { rules } = await readBody(req);
      if (!Array.isArray(rules)) throw new HttpError(400, 'rules 应该是数组');
      store.config.rules = rules.slice(0, 500).map((r, i) => {
        const keywords = (Array.isArray(r.keywords) ? r.keywords : String(r.keywords || '').split(/[,，\n]/)).map(k => String(k).trim()).filter(Boolean);
        if (!keywords.length || !String(r.reply || '').trim()) throw new HttpError(400, `第 ${i + 1} 条规则缺少关键词或回复`);
        if (r.match === 'regex') for (const k of keywords) { try { new RegExp(k); } catch { throw new HttpError(400, `第 ${i + 1} 条规则的正则写错了：${k}`); } }
        return { id: r.id || `r${Date.now().toString(36)}${i}`, keywords, match: ['contains', 'exact', 'regex'].includes(r.match) ? r.match : 'contains', reply: String(r.reply).slice(0, 1000), itemId: r.itemId ? String(r.itemId) : undefined, enabled: r.enabled !== false };
      });
      store.saveConfig();
      return store.config.rules;
    },
    'POST /api/sandbox': async (req) => {
      const b = await readBody(req);
      if (!String(b.text || '').trim()) throw new HttpError(400, '请输入买家的话');
      return bot.sandbox({ text: String(b.text), itemId: b.itemId ? String(b.itemId) : '', history: Array.isArray(b.history) ? b.history.slice(-20) : [], bargain: num(b.bargain, 0, 50, 0) });
    },
  };

  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, body, headers = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
        return res.end(readFileSync(UI));
      }
      if (url.pathname === '/api/auth') return send(200, { needPassword: Boolean(store.config.password), authed: authed(req) });
      if (url.pathname === '/api/events') {
        if (!authed(req)) return send(401, { error: '请先登录' });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(': ok\n\n');
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }
      const route = routes[`${req.method} ${url.pathname}`];
      if (!route) return send(404, { error: '没有这个接口' });
      if (url.pathname !== '/api/login' && !authed(req)) return send(401, { error: '请先登录' });
      // 防 CSRF：写操作必须来自本站页面
      if (req.method === 'POST' && req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return send(403, { error: '来源不对' });
      const out = await route(req, url);
      const cookie = out?._cookie;
      if (cookie) delete out._cookie;
      return send(200, out ?? {}, cookie ? { 'Set-Cookie': cookie } : {});
    } catch (e) {
      return send(e.code && Number.isInteger(e.code) ? e.code : 500, { error: e.message });
    }
  });
}
