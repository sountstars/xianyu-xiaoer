// 关键词规则：命中就直接回复，不调用大模型（快、稳定、零成本）。
// rule: { id, keywords: ['在吗', '还在'], match: 'contains'|'exact'|'regex', reply, itemId?, enabled }

export function matchRule(rules, text, itemId) {
  const t = String(text || '').trim();
  if (!t) return null;
  // 指定商品的规则优先于通用规则
  const ordered = [...(rules || [])].filter(r => r && r.enabled !== false && r.reply).sort((a, b) => (b.itemId ? 1 : 0) - (a.itemId ? 1 : 0));
  for (const r of ordered) {
    if (r.itemId && String(r.itemId) !== String(itemId)) continue;
    const kws = (Array.isArray(r.keywords) ? r.keywords : String(r.keywords || '').split(/[,，\n]/)).map(k => k.trim()).filter(Boolean);
    const hit = kws.some(k => {
      if (r.match === 'exact') return t === k;
      if (r.match === 'regex') { try { return new RegExp(k, 'i').test(t); } catch { return false; } }
      return t.toLowerCase().includes(k.toLowerCase());
    });
    if (hit) return r;
  }
  return null;
}

/** 回复模板变量：{title} {price} {buyer} */
export function render(tpl, vars) {
  return String(tpl).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
}
