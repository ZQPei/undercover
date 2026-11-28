# 谁是卧底 · Undercover

零构建依赖的《谁是卧底》网页多人联机与聚会发词助手，支持 **3–12 人**，适配桌面端与手机微信内置浏览器。

## 功能特性

- **120+ 组精选中文词库**：覆盖美食饮品、日常好物、影视动漫、生活职场、自然动物 5 大主题，同房间再来一局自动避开已用词对并随机互换词序，也支持房主自定义内部梗词对。
- **完整线上局 & 白板绝境反猜**：严格隐藏平民/卧底身份（只发词语），支持可选文字线索墙、同步秘密投票与平票 PK、白板出局反猜平民词独赢。
- **面杀发词助手 & 离线单机传阅**：支持微信扫码领词防偷窥与房主手动标记淘汰，也支持零网络单机传阅发词。
- **内置统计看板**：按北京时间统计每日与累积独立使用人数、开局盘数（线上/面杀/传阅）、建房数与阵营胜率。

## 本地运行与测试

```sh
cd /Users/bytedance/workspace/game/undercover
node --test
node server.mjs
```

浏览器打开 [http://127.0.0.1:8769](http://127.0.0.1:8769) 即可试玩。

## 公网部署

房间服务使用 Cloudflare Workers Free + SQLite Durable Objects，绑定 `https://undercover-api.zqlab.top`：

```sh
cd /Users/bytedance/workspace/game/undercover
npx wrangler@4 deploy
```
