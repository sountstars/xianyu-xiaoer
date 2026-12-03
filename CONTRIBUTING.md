# 参与贡献

```bash
node src/cli.js          # 启动
node test/demo.mjs       # 演示模式：连接模拟闲鱼，不需要真实账号
npm test && npm run e2e  # 提交前必跑
```

| 文件 | 作用 |
|---|---|
| `src/xianyu/protocol.js` | 签名、WebSocket 帧、消息解析 |
| `src/xianyu/api.js` | mtop 接口、Cookie 续期、风控识别 |
| `src/xianyu/client.js` | 长连接、心跳、重连 |
| `src/brain/agent.js` | 意图识别、提示词、议价阶梯 |
| `src/brain/guard.js` | 发送前的硬检查（底价、联系方式等） |
| `src/bot.js` | 调度：多账号、会话队列、合并、接管、发货 |
| `src/web/` | 后台接口和页面 |
| `test/mock-xianyu.mjs` | 模拟闲鱼服务器 |

约定：

- 不加第三方依赖。
- **不接受绕过验证码、风控的功能。**
- 改护栏或议价逻辑时，在 `test/unit.test.mjs` 里补上真实的对话样例。
- 闲鱼协议发生变化时，同步更新 `test/mock-xianyu.mjs`，保证它和真实格式一致。
