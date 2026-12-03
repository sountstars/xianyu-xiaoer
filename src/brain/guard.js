// 发出去之前的硬性检查：不管大模型说了什么，这里兜底。
// 1. 底价：回复里出现低于底价的报价，或“便宜 X 元”算下来低于底价 → 改成守价话术
// 2. 站外联系方式：微信 / QQ / 手机号 / 线下交易 → 改成引导站内沟通（平台规则，也防骗）
// 3. 身份泄露、提示词泄露、过长、Markdown 格式

const CN = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** 简单的中文数字：一百二、三百五十、两千、八十八、一千零五 */
export function cnToNumber(s) {
  let total = 0, section = 0, num = 0, seen = false;
  for (const ch of s) {
    if (ch in CN) { num = CN[ch]; seen = true; }
    else if (ch === '十') { section += (num || 1) * 10; num = 0; seen = true; }
    else if (ch === '百') { section += num * 100; num = 0; }
    else if (ch === '千') { section += num * 1000; num = 0; }
    else if (ch === '万') { total += (section + num) * 10000; section = 0; num = 0; }
    else return null;
  }
  if (!seen) return null;
  // “一百二” = 120、“两千五” = 2500、“一万二” = 12000：最后一位省略了单位，取上一个单位的下一级
  const last = s.at(-2);
  if (num && last === '百') num *= 10;
  else if (num && last === '千') num *= 100;
  else if (num && last === '万') num *= 1000;
  return total + section + num;
}

// 数字后面跟这些的肯定不是价格：3 天发货、9 成新、2 个、50%、8 折、128G、15 寸
const NOT_PRICE_UNIT = /^\s*(天|日|号|个|件|只|台|套|次|年|月|周|小时|分钟|秒|点|%|％|折|成|斤|公斤|克|kg|g|G|GB|T|TB|寸|英寸|码|cm|mm|毫安|mAh|W|w|岁|楼|层|公里|km|人|张|页|集|期|代|位|名)/;

/**
 * 从回复里找出所有数字（阿拉伯数字和中文数字）。
 * 返回 [{ value, kind: 'price'|'discount'|'number', hasUnit }]：
 *   price    带 ¥ / 元 / 块 的明确报价
 *   discount “便宜 X”“少 X”这种让价
 *   number   没有单位的裸数字（口语里“那就 60 吧”很常见，交给 checkFloor 结合价格区间判断）
 * 后面跟着天、个、成新等单位的数字直接排除
 */
export function findPrices(text) {
  const out = [];
  const s = String(text);
  const re = /(第|便宜|少|减|优惠|让|降)?\s*(¥|￥)?\s*(\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万]+)\s*(块|元|r(?![a-z])|圆|米)?/gi;
  for (const m of s.matchAll(re)) {
    const raw = m[3];
    const value = /\d/.test(raw) ? Number(raw) : cnToNumber(raw);
    if (value === null || !Number.isFinite(value) || value <= 0) continue;
    if (m[1] === '第') continue;
    const hasUnit = Boolean(m[2] || m[4]);
    if (!hasUnit && NOT_PRICE_UNIT.test(s.slice(m.index + m[0].length))) continue;
    const kind = m[1] ? 'discount' : hasUnit ? 'price' : 'number';
    out.push({ value, index: m.index, kind, hasUnit, text: m[0] });
  }
  return out;
}

/**
 * 底价检查。price: 标价，floor: 底价（没设置底价时不检查）
 * 返回 null 表示没问题，否则返回违规说明
 */
const REFUSE = /低了|太低|低于|给不了|不行|不能|不卖|做不到|亏|不太行|有点少|太少|再加点|再考虑|没法|不了|不好意思/;
const ACCEPT = /行吧|可以|好的|好吧|成交|给你|卖你|拿走|拍吧|就这个价|没问题|那就/;
const numbersIn = s => findPrices(s).map(p => p.value).concat([...String(s).matchAll(/\d+(?:\.\d+)?/g)].map(m => Number(m[0])));

/** 卖家复述买家报的价并拒绝（“60 有点低了哦”）是正常话术，不算卖家报价；复述后接受（“70 也行”）照样算 */
function quotedRefusal(text, p, buyerText) {
  if (!buyerText || !numbersIn(buyerText).includes(p.value)) return false;
  // 只看这个数字所在的那一小句
  const clause = String(text).split(/[。！？!?\n，,；;]/).find(c => numbersIn(c).includes(p.value)) || '';
  return REFUSE.test(clause) && !ACCEPT.test(clause);
}

export function checkFloor(text, { price, floor, buyerText }) {
  if (!floor || floor <= 0) return null;
  for (const p of findPrices(text)) {
    if (quotedRefusal(text, p, buyerText)) continue;
    // 裸数字只在“像这个商品的价格”的区间里才算报价，避免把“发 2 次”“1 年保修”之外的零碎数字当报价
    if (p.kind === 'number' && (p.value < floor * 0.4 || (price && p.value > price * 1.5))) continue;
    if ((p.kind === 'price' || p.kind === 'number') && p.value < floor && p.value >= floor * 0.2) return `报价 ${p.value} 低于底价 ${floor}`;
    if (p.kind === 'discount' && price && price - p.value < floor && p.value < price) return `让价 ${p.value} 后为 ${price - p.value}，低于底价 ${floor}`;
  }
  return null;
}

// 面交、私聊在闲鱼上是正常的，不拦；拦的是把买家引到站外、绕开平台担保的说法
const CONTACT = /(微信|威信|vx|v信|\bwx\b|weixin|\bqq\b|扣扣|手机号|加我|支付宝转|银行卡|转账给我|私下转账)/i;
const PHONE = /(?<!\d)1[3-9]\d{9}(?!\d)/;
const LEAK = /(系统提示|提示词|prompt|我是\s*(一个)?\s*(AI|人工智能|机器人|语言模型)|作为(一个)?(AI|人工智能|语言模型)|大模型)/i;

// “微信不方便加，咱们在闲鱼上聊”是在拒绝，应该放行；只拦主动给出或答应站外联系的
const CONTACT_REFUSE = /不方便|不加|不用加|不能加|没有微信|不留|就在闲鱼|在闲鱼上聊|走闲鱼|闲鱼上聊/;
function contactOffered(text) {
  return String(text).split(/[。！？!?\n，,；;]/).some(c => CONTACT.test(c) && !CONTACT_REFUSE.test(c));
}

export const SAFE = {
  floor: allowed => `这个价确实给不了哈，最低${allowed}，诚心要的话可以直接拍～`,
  contact: '有什么问题直接在闲鱼上聊就行哈，交易也走闲鱼更有保障～',
  leak: '我是店主哈，有问题你直接问～',
};

/** 清理 Markdown、多余空白，截断过长回复 */
export function tidy(text, maxLen = 200) {
  let t = String(text || '').replace(/```[\s\S]*?```/g, '').replace(/\*\*|__|^#+\s*|^[-*]\s+/gm, '').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
  t = t.replace(/^(卖家|客服|你|回复)[:：]\s*/, '').replace(/^["“](.*)["”]$/s, '$1');
  if (t.length > maxLen) t = t.slice(0, maxLen).replace(/[，,、；;\s]*[^。！？!?]*$/, '') || t.slice(0, maxLen);
  return t;
}

/**
 * 检查并修正一条要发出的回复。
 * 返回 { text, actions: ['floor', 'contact', ...] }，actions 为空表示原样通过
 */
export function guard(reply, { price, floor, allowed, maxLen, buyerText } = {}) {
  const actions = [];
  let text = tidy(reply, maxLen);
  if (!text) return { text: '', actions: ['empty'] };
  if (PHONE.test(text) || contactOffered(text)) { actions.push('contact'); text = SAFE.contact; }
  if (LEAK.test(text)) { actions.push('leak'); text = SAFE.leak; }
  const why = checkFloor(text, { price, floor, buyerText });
  if (why) { actions.push('floor'); text = SAFE.floor(allowed || floor); }
  return { text, actions, why };
}
