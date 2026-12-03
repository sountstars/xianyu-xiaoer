# 发布清单（给作者自己看的）

1. 替换占位符：`grep -rln "sountstars" . | xargs sed -i '' 's/sountstars/your-github-name/g'`，再把收款码放进 `docs/donate/`。
2. **用你自己的小号实测一遍**：
   - 启动后添加小号 Cookie，确认账号显示“在线”。
   - 用另一个号去问几句、讲讲价，确认能收到回复。
   - 如果有虚拟商品，测一次自动发货。
   以上通过后再发布。（这一步我没法替你做：没有真实账号。）
3. 推到 GitHub：
   ```bash
   git init && git add . && git commit -m "feat: xianyu-xiaoer 0.1.0"
   gh repo create xianyu-xiaoer --public --source=. --push --description "闲鱼 AI 客服：自动回复、守底价议价、卡密自动发货、多账号、网页后台。零依赖"
   gh repo edit --add-topic xianyu,goofish,chatbot,auto-reply,ai-agent,llm
   ```
4. 发布 npm（本机默认走公司私服，一定要指定官方源）：
   ```bash
   npm login --registry https://registry.npmjs.org/
   npm view xianyu-xiaoer --registry https://registry.npmjs.org/   # 返回 404 才表示名字可用
   npm publish
   ```
5. 推广时，README 顶部的风险提示不要删。
