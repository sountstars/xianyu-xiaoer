// 数据存储：两个 JSON 文件，零依赖。
//   config.json  你的设置（账号 Cookie、AI Key、商品、规则），权限 600
//   state.json   运行数据（会话、订单、发货记录、日志）
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_CONFIG = {
  password: '',
  ai: { provider: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKey: '', model: 'qwen-plus', persona: '' },
  reply: {
    enabled: true,
    delayMin: 2, delayMax: 6,            // 模拟真人：回复前随机等几秒（秒）
    mergeWindow: 3,                      // 买家连发多条时，等这么多秒合并成一次回复
    maxPerMinute: 10,                    // 每个账号每分钟最多发几条，防风控
    toggleKeyword: '。',                 // 你在某个会话里发这个，切换该会话的人工 / 自动
    autoPauseOnHuman: true,              // 你自己在手机上回了买家，这个会话的 AI 自动暂停
    manualMinutes: 60,                   // 人工接管多久后自动恢复
    ignoreOlderThan: 300,                // 只回复最近 N 秒的消息（断线重连后不回复积压的旧消息）
    welcome: '',                         // 买家第一次来聊时先发的欢迎语（可选）
    fallback: '',                        // AI 出错时的兜底回复（留空则不回，并通知你）
  },
  notify: { type: '', url: '', events: { human: true, paid: true, delivered: true, stock: true, account: true } },
  accounts: [],                          // [{ id, name, cookie, enabled }]
  items: {},                             // { [itemId]: { title, price, floorPrice, bargainRounds, notes, delivery: { enabled, cards: [], template, confirm } } }
  rules: [
    { id: 'r-hi', keywords: ['在吗', '在不在', '还在吗'], match: 'contains', reply: '在的，有什么想了解的直接问哈～', enabled: true },
    { id: 'r-ship', keywords: ['什么时候发货', '多久发货', '几天发货'], match: 'contains', reply: '拍下后 24 小时内发货哈', enabled: true },
  ],
};

const DEFAULT_STATE = { conversations: {}, orders: {}, logs: [], stats: {} };

function merge(base, extra) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return extra === undefined ? base : extra;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) out[k] = k in base ? merge(base[k], v) : v;
  return out;
}

function readJson(file, fallback) {
  if (!existsSync(file)) return structuredClone(fallback);
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) {
    // 文件损坏时不要直接覆盖掉用户数据：备份一份再用默认值
    renameSync(file, `${file}.broken-${Date.now()}`);
    return structuredClone(fallback);
  }
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.configFile = join(dir, 'config.json');
    this.stateFile = join(dir, 'state.json');
    this.config = merge(DEFAULT_CONFIG, readJson(this.configFile, {}));
    this.state = merge(DEFAULT_STATE, readJson(this.stateFile, {}));
    this.timers = {};
    this.saveConfig(true);
  }

  write(file, obj, secret) {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj, null, 2));
    if (secret) { try { chmodSync(tmp, 0o600); } catch { /* Windows 上忽略 */ } }
    renameSync(tmp, file); // 先写临时文件再改名，写到一半断电也不会损坏原文件
  }

  saveConfig(now = false) { this.debounce('config', () => this.write(this.configFile, this.config, true), now); }
  saveState(now = false) { this.debounce('state', () => this.write(this.stateFile, this.state, false), now); }

  debounce(key, fn, now) {
    clearTimeout(this.timers[key]);
    if (now) return fn();
    // 定时保存出错（磁盘满、目录被删）不能让整个程序崩掉，记下来下次再试
    this.timers[key] = setTimeout(() => { try { fn(); } catch (e) { process.stderr.write(`[xianyu-xiaoer] 保存 ${key} 失败：${e.message}\n`); } }, 500);
  }

  flush() { for (const k of Object.keys(this.timers)) clearTimeout(this.timers[k]); this.write(this.configFile, this.config, true); this.write(this.stateFile, this.state, false); }

  log(level, accountId, text, extra = {}) {
    const entry = { time: Date.now(), level, account: accountId || '', text, ...extra };
    this.state.logs.push(entry);
    if (this.state.logs.length > 1000) this.state.logs.splice(0, this.state.logs.length - 1000);
    this.saveState();
    return entry;
  }

  bump(key, n = 1) {
    const day = new Date().toISOString().slice(0, 10);
    const s = (this.state.stats[day] ||= {});
    s[key] = (s[key] || 0) + n;
    // 只保留最近 30 天
    const days = Object.keys(this.state.stats).sort();
    for (const d of days.slice(0, Math.max(0, days.length - 30))) delete this.state.stats[d];
    this.saveState();
  }

  conversation(accountId, chatId, init = {}) {
    const key = `${accountId}:${chatId}`;
    const c = (this.state.conversations[key] ||= { key, accountId, chatId, messages: [], bargain: 0, manualUntil: 0, ...init });
    for (const [k, v] of Object.entries(init)) if (v && !c[k]) c[k] = v;
    return c;
  }

  addMessage(conv, role, text, by) {
    conv.messages.push({ role, text, by, time: Date.now() });
    if (conv.messages.length > 200) conv.messages.splice(0, conv.messages.length - 200);
    conv.updated = Date.now();
    this.saveState();
  }
}

/** 给网页看的配置：隐藏 Cookie 和 Key，只露出末尾几位 */
export function publicConfig(cfg) {
  const mask = s => (s ? `••••${String(s).slice(-4)}` : '');
  return {
    ...cfg,
    password: cfg.password ? '••••' : '',
    ai: { ...cfg.ai, apiKey: mask(cfg.ai.apiKey) },
    accounts: cfg.accounts.map(a => ({ ...a, cookie: mask(a.cookie) })),
  };
}
