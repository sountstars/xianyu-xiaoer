#!/usr/bin/env node
// 启动：xianyu-xiaoer [start] [--port 8090] [--host 127.0.0.1] [--data ./data]
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Bot } from './bot.js';
import { Store } from './store.js';
import { createApp } from './web/server.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export function parseArgs(argv) {
  const o = { cmd: 'start', port: Number(process.env.PORT) || 8090, host: process.env.HOST || '127.0.0.1', data: process.env.XP_DATA || 'data' };
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith('-')) o.cmd = rest.shift();
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    const v = rest[i + 1];
    if (k === '--port') { o.port = Number(v); i++; if (!Number.isInteger(o.port) || o.port <= 0 || o.port > 65535) throw new Error(`端口不对: ${v}`); }
    else if (k === '--host') { o.host = v; i++; }
    else if (k === '--data') { o.data = v; i++; }
    else if (k === '-h' || k === '--help') o.cmd = 'help';
    else if (k === '-v' || k === '--version') o.cmd = 'version';
    else throw new Error(`看不懂的参数: ${k}`);
  }
  return o;
}

const HELP = `xianyu-xiaoer v${pkg.version} —— 闲鱼 AI 客服：自动回复、守底价议价、卡密自动发货、多账号、网页后台

用法:
  xianyu-xiaoer                      启动（默认 http://127.0.0.1:8090）
  xianyu-xiaoer --port 9000          换端口
  xianyu-xiaoer --host 0.0.0.0       允许局域网访问（务必在后台设置密码）
  xianyu-xiaoer --data ~/xianyu      数据目录（存 Cookie、设置、聊天记录），默认 ./data

需要 Node.js 22 或更高版本。`;

export async function start(o) {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error(`需要 Node.js 22 或更高版本，当前 ${process.version}`);
  const store = new Store(resolve(o.data));
  const bot = new Bot(store);
  const server = createApp(bot);
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(o.port, o.host, ok); });
  const url = `http://${o.host === '0.0.0.0' ? 'localhost' : o.host}:${server.address().port}`;
  console.log(`🐟 鱼小二 v${pkg.version} 已启动：${url}`);
  console.log(`   数据目录：${store.dir}`);
  if (o.host !== '127.0.0.1' && o.host !== 'localhost' && !store.config.password) console.log('⚠️  允许了非本机访问，但还没有设置后台密码，请尽快在“设置”里设置');
  bot.startAll();
  const quit = () => { console.log('\n正在退出…'); bot.stopAll(); store.flush(); server.close(); process.exit(0); };
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
  return { store, bot, server, url };
}

async function main() {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  if (o.cmd === 'help') return console.log(HELP);
  if (o.cmd === 'version') return console.log(pkg.version);
  if (o.cmd !== 'start') { console.error(`未知命令 ${o.cmd}\n\n${HELP}`); process.exit(2); }
  try { await start(o); } catch (e) {
    console.error(`❌ ${e.code === 'EADDRINUSE' ? `端口 ${o.port} 被占用了，换一个：--port 9000` : e.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
