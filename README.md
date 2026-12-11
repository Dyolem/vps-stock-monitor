# VPS 库存监控

使用 [StockPing](https://stockping.meowvps.com/) 查看 VPS 套餐库存、价格和补货动态。支持按商家、库存状态和关键词筛选。关注列表保存在当前浏览器中，商家与关注筛选也会应用到动态列表。

页面打开时会读取最近 180 条事件和库存快照，随后接入 SSE。断线后用事件游标进行长轮询续传，恢复后重新尝试 SSE。库存快照每分钟同步一次，补货和售罄事件会直接更新列表。页面显示的采集和事件时间统一为 UTC+8。

## 微信补货通知

从看板打开「微信通知」，输入私人配对码。选择微信官方接口测试号或已认证且有模板消息权限的服务号，填写 AppID、AppSecret、接收者 OpenID 和模板 ID。选择要订阅的商家并保存，然后发送测试通知。

使用测试号时，先在 [微信公众平台接口测试号](https://mp.weixin.qq.com/debug/cgi-bin/sandbox?t=sandbox/login) 扫码登录。关注测试号后，从用户列表复制自己的 OpenID。在看板设置中复制模板正文，粘贴到测试号后台的「新增测试模板」，并把新模板的 ID 填回看板。正式服务号需要选择符合业务场景的模板，在看板里填写该模板的实际字段名。

云端每分钟查询一次 StockPing，按订阅商家合并新补货。同一轮已售罄的套餐和已处理的事件会被过滤。新订阅从保存时的事件游标开始。取消全部勾选并保存即可暂停，解除绑定会清除微信账号凭据和商家订阅。

## 本地运行

在仓库根目录启动静态文件服务，再打开 `http://localhost:8080/`。

```sh
python3 -m http.server 8080
```

## 托管

GitHub Pages 使用 `main` 分支的根目录。库存页面直接访问 StockPing 的公开 API。

微信通知由独立的 Cloudflare Worker 运行，入口为 `notifications/worker.mjs`。绑定 D1 数据库为 `DB`，设置 `NOTIFY_PAIRING_HASH` 为私人配对码的 SHA-256 十六进制摘要，添加 Cron `* * * * *`。配对码为 24 个随机字节的无填充 Base64URL 编码。用 Worker Secret `WECHAT_CREDENTIAL_KEY` 提供 32 个随机字节的无填充 Base64URL 编码。AppSecret 和微信 access_token 用此密钥在 D1 中加密保存。

Worker 直接调用 `api.weixin.qq.com`，测试号使用官方普通凭据接口，正式服务号使用稳定版凭据接口。若获取凭据时收到 `40164`，正式服务号需要在微信公众平台配置发送服务器的固定出口 IP。
