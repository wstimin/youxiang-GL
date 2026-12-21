# CodeMail 外部接口

三项功能在“API 管理”中单独配置，默认均关闭。管理员登录会话、前台 cv_ 查询密钥和外部密钥各自独立。只通过 HTTPS 发送密钥。外部接口不返回邮箱授权密码、前台查询密钥、2FA 密钥或密钥摘要。

## 应用授权

1. 管理员选择“查询 API”或“管理 API”，创建密钥时指定名称、目标邮箱、权限和 1 至 365 天有效期。每个密钥最多选 500 个对象。创建结果仅显示一次，后续只能查看末位提示。
2. 在对应模块点“启用模块”。请求使用 `Authorization: Bearer <密钥>`，写入使用 JSON。每个密钥每分钟最多 60 次调用。列表按 `offset=0`、`offset=50` 翻页，每页最多 50 条，返回 `items` 数组。
3. 轮换时创建新密钥，确认调用正常后撤销旧密钥。关闭整个模块会暂停该模块全部调用，重新启用后未到期且未撤销的密钥可继续使用。撤销操作不可恢复。调用日志使用密钥编号，拒绝访问的记录不包含明文凭据或邮件。
4. 常见响应包括 400 参数无效，401 密钥不匹配、过期、撤销或模块关闭，403 权限不足，404 未找到对象，409 数据冲突，429 超过限额。遇到 429 应等到下一分钟再请求。

## 查询 API

密钥前缀为 `qry_`。在密钥详情查看授权子邮箱编号。只读授权范围内仍有效的邮件，已停用、过期或改绑的子邮箱不可用。改绑后需要重新授权。

| 权限 | 请求 | 返回内容 |
|---|---|---|
| 读取列表 | GET `/api/v1/query/aliases/{子邮箱编号}/messages?keyword=通知&offset=0` | 编号、发件人、主题和收信时间。关键词可省略，在发件人和主题中查找 |
| 读取正文 | GET `/api/v1/query/aliases/{子邮箱编号}/messages/{邮件编号}` | id、纯文本 body 和是否截断 truncated |

列表和正文分别授权。标题可能含敏感信息，仅授权给允许查看主题的应用。

## 管理 API

密钥前缀为 `mgt_`。按母邮箱授权，包含其下现有及未来创建的子邮箱。下表用 A 表示 `/api/v1/manage/accounts/{母邮箱编号}`，用 B 表示 `A/aliases`。

| 权限 | 请求 | 输入 |
|---|---|---|
| 读取列表 | GET `/api/v1/manage/accounts` 或 GET B | 可选 offset |
| 新增母邮箱 accountCreate | POST `/api/v1/manage/accounts` | `{"email":"main@example.test","provider":"outlook","label":"测试"}` |
| 批量导入母邮箱 accountImport | POST `/api/v1/manage/accounts/import` | `{"items":[{"email":"main@example.test","provider":"gmail"}]}`，每批最多 50 个 |
| 编辑母邮箱 accountEdit | PATCH A | 只接受 `{"label":"新备注"}` |
| 删除空母邮箱 accountDelete | DELETE A | `{"confirmEmail":"main@example.test"}` |
| 启停母邮箱 | PATCH A/status | `{"enabled":false}` |
| 创建子邮箱 | POST B | `{"address":"notice@example.test","label":"通知"}` |
| 批量导入 | POST B/import | `{"items":[{"address":"notice@example.test"}]}`，每批最多 50 个 |
| 修改备注 | PATCH B/{编号} | `{"label":"订单"}` |
| 启停子邮箱 | PATCH B/{编号}/status | `{"enabled":true}` |
| 删除子邮箱 | DELETE B/{编号} | 无请求体，删除前须确认目标编号 |

创建和导入返回 `created` 编号数组与 `skipped` 数量。重复地址自动跳过。新建子邮箱只接收绑定后到达的邮件。新增或导入权限要求签发时预先列出允许的完整母邮箱地址，最多 50 个。可只填允许地址，暂不选已有母邮箱。服务商取 `icloud`、`gmail` 或 `outlook`。新增时禁止提交密码，已存在的账号不会追加到本密钥范围。新账号加入创建方的授权范围，默认停用并等待管理员在网页完成认证。删除仅允许已停用、地址相符、没有子邮箱、邮件、外部来源和进行中导入或同步的账户。子邮箱改绑、授权更新与凭据查看保留在管理页面。

## 第三方 API 接入

这是主动拉取协议。Web 和 Worker 必须配置同一个固定的 `MAIL_SOURCE_URL`，只接受无查询参数、无片段、无内嵌凭据的 HTTPS 地址，禁止跳转。上游凭据须仅能访问所选的单个母邮箱。当前仅支持这一种协议和一个固定端点，可为不同邮箱分别配置凭据。请先在隔离环境测试来源是否符合该协议。

在“第三方 API 接入”选择已授权的母邮箱，填写独立上游凭据和间隔（1 至 1440 分钟）。连接测试请求一条并校验分页格式，成功后加密保存凭据。启用模块后，Worker 通过 Bearer 认证发送 GET 请求，参数 `after` 为已保存的最大编号（初始为 0），`limit` 为 10。上游需按编号严格递增返回，编号不可重用。

```json
{"items":[{"uid":42,"receivedAt":"2026-12-20T09:30:00Z","raw":"原始 RFC 822 邮件的 Base64 字符串"}]}
```

无新邮件时返回 `{"items":[]}`。单页最多 16 MiB，超时 15 秒。每页处理成功后推进进度，失败后约 5 分钟重试。邮件与 IMAP 共用归属、去重和保留策略。更换上游地址需断开来源后重新授权。断开不会删除已保存邮件。其他服务商的专用 SDK 或 JSON 结构需要另外适配。

## Microsoft 授权

在 Web 和 Worker 的环境中配置相同的 `DOMAIN`、`MS_CLIENT_ID` 和 `MS_CLIENT_SECRET`。DOMAIN 只填主机名和可选端口。给微软应用注册 Web 重定向 URI `https://<DOMAIN>/microsoft-callback`。配置变更后重新创建相应容器。不要把客户端密钥或真实授权码写入仓库。当前使用 [微软授权码流程](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow) 和 PKCE，单次请求绑定发起授权的管理会话，10 分钟过期。

- 在“母邮箱”选择 Outlook 并点击“使用 Microsoft 授权”。使用 offline_access 和 [IMAP.AccessAsUser.All](https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth)。验证成功后替换本地密码登录方式。已有的停用账户须手动启用。
- 在“第三方 API 接入”选择 Microsoft Graph，绑定已存在且地址一致的母邮箱。使用 offline_access、User.Read、Mail.Read，并单独保存刷新令牌。启用模块后每 5 分钟处理[收件箱增量](https://learn.microsoft.com/en-us/graph/delta-query-messages)，取回[原始 MIME 邮件](https://learn.microsoft.com/en-us/graph/api/message-get?view=graph-rest-1.0)，成功后保存分页或增量游标。该入口不依赖 MAIL_SOURCE_URL。
- 断开 IMAP 会停用母邮箱，关联来源也会暂停收信。断开 Graph 仅移除该来源。两处的断开都只删除对应的本地授权，需要完全撤销应用访问时另行在微软账户或组织管理页面撤销同意。重新授权 Graph 会重新扫描保留期内的收件箱，按现有邮件规则去重。

本地使用模拟令牌和模拟邮件验收。真实应用同意、租户策略、服务商限额和续期情况仍需授权环境验证。
