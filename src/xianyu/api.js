// 闲鱼 mtop 网页接口：拿 IM token、查商品、确认发货。自动处理 _m_h5_tk 过期续签。
import { APP_KEY, IM_APP_KEY, UA, cookieString, parseCookies, sign } from './protocol.js';

/** 触发风控（需要人到网页版过滑块）——程序不会尝试绕过，只暂停并通知 */
export class RiskError extends Error { constructor(m) { super(m); this.name = 'RiskError'; } }
/** 登录失效，需要重新复制 Cookie */
export class CookieExpiredError extends Error { constructor(m) { super(m); this.name = 'CookieExpiredError'; } }

const BASES = () => ({
  api: process.env.XY_API_BASE || 'https://h5api.m.goofish.com',
  passport: process.env.XY_PASSPORT_BASE || 'https://passport.goofish.com',
});

export class XianyuApi {
  /** onCookies：Cookie 被服务端更新时回调，用来持久化 */
  constructor(cookieStr, { onCookies, fetchImpl = fetch } = {}) {
    this.jar = parseCookies(cookieStr);
    if (!this.jar.unb) throw new CookieExpiredError('Cookie 里没有 unb（用户 ID），请从已登录的闲鱼网页版复制完整 Cookie');
    this.onCookies = onCookies;
    this.fetch = fetchImpl;
  }

  get userId() { return this.jar.unb; }
  get cookie() { return cookieString(this.jar); }

  absorb(res) {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    let changed = false;
    for (const c of list) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      if (i <= 0) continue;
      const k = pair.slice(0, i).trim();
      const v = pair.slice(i + 1).trim();
      if (v && this.jar[k] !== v) { this.jar[k] = v; changed = true; }
    }
    if (changed) this.onCookies?.(this.cookie);
  }

  headers(extra = {}) {
    return { accept: 'application/json', 'accept-language': 'zh-CN,zh;q=0.9', origin: 'https://www.goofish.com', referer: 'https://www.goofish.com/', 'user-agent': UA, cookie: this.cookie, ...extra };
  }

  /** 调一个 mtop 接口；token 过期自动续签重试，风控 / 登录失效抛对应错误 */
  async call(api, data, { version = '1.0', retries = 2 } = {}) {
    const dataStr = typeof data === 'string' ? data : JSON.stringify(data);
    for (let attempt = 0; ; attempt++) {
      const t = String(Date.now());
      const token = (this.jar._m_h5_tk || '').split('_')[0];
      const qs = new URLSearchParams({ jsv: '2.7.2', appKey: APP_KEY, t, sign: sign(t, token, dataStr), v: version, type: 'originaljson', accountSite: 'xianyu', dataType: 'json', timeout: '20000', api, sessionOption: 'AutoLoginOnly' });
      const res = await this.fetch(`${BASES().api}/h5/${api}/${version}/?${qs}`, {
        method: 'POST', headers: this.headers({ 'content-type': 'application/x-www-form-urlencoded' }),
        body: new URLSearchParams({ data: dataStr }), signal: AbortSignal.timeout(20000),
      });
      this.absorb(res);
      let json;
      try { json = await res.json(); } catch { throw new Error(`${api} 返回的不是 JSON（HTTP ${res.status}）`); }
      const ret = (json.ret || []).join(' ');
      if (ret.includes('SUCCESS')) return json.data || {};
      if (/RGV587_ERROR|被挤爆啦|FAIL_SYS_USER_VALIDATE/.test(ret)) throw new RiskError(`触发闲鱼风控：${ret}。请打开闲鱼网页版，点“消息”，按提示完成验证，再复制新的 Cookie`);
      if (/FAIL_SYS_SESSION_EXPIRED|SESSION_EXPIRED|FAIL_SYS_ILLEGAL_ACCESS/.test(ret)) {
        if (attempt < retries && await this.hasLogin()) continue;
        throw new CookieExpiredError(`登录已失效：${ret}`);
      }
      // 令牌过期时服务端会在 Set-Cookie 里下发新的 _m_h5_tk，已经吸收，重试即可
      if (/TOKEN_EXOIRED|TOKEN_EXPIRED|TOKEN_EMPTY/.test(ret) && attempt < retries) continue;
      if (attempt < retries && !ret) continue;
      throw new Error(`${api} 调用失败：${ret || `HTTP ${res.status}`}`);
    }
  }

  /** 让服务端续一下登录态（刷新部分 Cookie），成功返回 true */
  async hasLogin() {
    try {
      const body = new URLSearchParams({ hid: this.jar.unb || '', ltl: 'true', appName: 'xianyu', appEntrance: 'web', _csrf_token: this.jar['XSRF-TOKEN'] || '', umidToken: '', hsiz: this.jar.cookie2 || '', bizParams: 'taobaoBizLoginFrom=web', mainPage: 'false', isMobile: 'false', lang: 'zh_CN', returnUrl: '', fromSite: '77', isIframe: 'true', documentReferer: 'https://www.goofish.com/', defaultView: 'hasLogin', umidTag: 'SERVER', deviceId: this.jar.cna || '' });
      const res = await this.fetch(`${BASES().passport}/newlogin/hasLogin.do?appName=xianyu&fromSite=77`, { method: 'POST', headers: this.headers({ 'content-type': 'application/x-www-form-urlencoded' }), body, signal: AbortSignal.timeout(15000) });
      this.absorb(res);
      const json = await res.json().catch(() => ({}));
      // 实测：登录失效时真实接口也返回 success: true，要看 resultCode / 提示文字
      // { content: { success: true, data: { resultCode: 100, titleMsg: '您的登录态已失效，请重新登录' } } }
      const d = json?.content?.data || {};
      return Boolean(json?.content?.success) && d.resultCode !== 100 && !/失效|重新登录/.test(d.titleMsg || '');
    } catch {
      return false;
    }
  }

  async imToken(did) {
    const d = await this.call('mtop.taobao.idlemessage.pc.login.token', { appKey: IM_APP_KEY, deviceId: did });
    if (!d.accessToken) throw new Error('没有拿到 IM token');
    return d.accessToken;
  }

  async item(itemId) {
    const d = await this.call('mtop.taobao.idle.pc.detail', { itemId: String(itemId) });
    return d.itemDO || null;
  }

  /** 虚拟商品“无需物流”确认发货 */
  async confirmShipment(orderId) {
    return this.call('mtop.taobao.idle.logistic.consign.dummy', { orderId: String(orderId), tradeText: '', picList: [], newUnconsign: true });
  }
}
