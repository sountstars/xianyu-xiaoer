// 大模型调用：OpenAI 兼容接口（通义、DeepSeek、Kimi、OpenAI、Ollama 等），或本机的 claude 命令（不用 Key，适合试用）
import { execFile } from 'node:child_process';

export async function chat(messages, ai = {}, { timeoutMs = 45000 } = {}) {
  const provider = ai.provider || 'openai';
  if (provider === 'claude') return claudeCli(messages, ai, timeoutMs);
  if (!ai.apiKey && !/localhost|127\.0\.0\.1/.test(ai.baseUrl || '')) throw new Error('还没有配置大模型 API Key（设置 → AI）');
  const base = (ai.baseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/+$/, '');
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(ai.apiKey ? { Authorization: `Bearer ${ai.apiKey}` } : {}) },
    body: JSON.stringify({ model: ai.model || 'qwen-plus', messages, temperature: ai.temperature ?? 0.5, max_tokens: 300 }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`大模型接口返回 HTTP ${res.status}：${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  const text = json.choices?.[0]?.message?.content;
  if (typeof text !== 'string') throw new Error('大模型没有返回内容');
  return text.trim();
}

function claudeCli(messages, ai, timeoutMs) {
  const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const convo = messages.filter(m => m.role !== 'system').map(m => `${m.role === 'user' ? '买家' : '你'}：${m.content}`).join('\n');
  const prompt = `${system}\n\n## 对话\n${convo}\n\n直接输出你要发给买家的下一句话，不要任何解释。`;
  const args = ['-p', prompt, '--output-format', 'text'];
  if (ai.model) args.push('--model', ai.model);
  return new Promise((ok, fail) => {
    execFile('claude', args, { timeout: Math.max(timeoutMs, 90000), maxBuffer: 1024 * 1024 }, (err, out) => {
      if (err) return fail(new Error(err.code === 'ENOENT' ? '找不到 claude 命令' : `claude 调用失败：${err.message.slice(0, 200)}`));
      ok(String(out).trim());
    });
  });
}
