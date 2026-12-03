// 通知：需要你处理的事推到手机。支持钉钉、飞书、企业微信群机器人，Bark（iPhone），以及通用 Webhook
export const NOTIFY_TYPES = ['dingtalk', 'feishu', 'wecom', 'bark', 'webhook'];

export function buildRequest(type, url, title, body) {
  const text = `【鱼小二】${title}\n${body}`;
  switch (type) {
    case 'dingtalk': return { url, init: json({ msgtype: 'text', text: { content: text } }) };
    case 'feishu': return { url, init: json({ msg_type: 'text', content: { text } }) };
    case 'wecom': return { url, init: json({ msgtype: 'text', text: { content: text } }) };
    case 'bark': return { url: `${url.replace(/\/+$/, '')}/${encodeURIComponent(`鱼小二 · ${title}`)}/${encodeURIComponent(body)}`, init: { method: 'GET' } };
    case 'webhook': return { url, init: json({ title, body, time: new Date().toISOString() }) };
    default: throw new Error(`不支持的通知方式 ${type}`);
  }
}

const json = obj => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });

/** event: human | paid | delivered | stock | account，用户可以在设置里关掉某类 */
export async function notify(cfg, event, title, body, fetchImpl = fetch) {
  if (!cfg?.type || !cfg.url || cfg.events?.[event] === false) return false;
  const { url, init } = buildRequest(cfg.type, cfg.url, title, body);
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`通知发送失败 HTTP ${res.status}`);
  return true;
}
