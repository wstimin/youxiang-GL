# CodeMail 外部接口

三项功能在“API 管理”中单独配置，默认均关闭。管理员登录会话、前台 cv_ 查询密钥和外部密钥各自独立。只通过 HTTPS 发送密钥。只有查询 API 的专用接口在单独授权后可返回子邮箱前台查询密钥。外部接口不返回邮箱授权密码、2FA 密钥或密钥摘要。

## 应用授权

1. 管理员选择“查询 API”或“管理 API”，创建密钥时指定名称、目标邮箱、权限和有效期。可以选择天、月、年或永久。月和年按日历计算，目标月份没有对应日期时取月末。手动指定时每个密钥最多选择 500 个对象。创建和重置时仅显示一次完整密钥，后续只能查看末位提示。
2. 在对应模块点“启用模块”。请求使用 `Authorization: Bearer <密钥>`，写入使用 JSON。每个密钥每分钟最多 60 次调用。列表按 `offset=0`、`offset=50` 翻页，每页最多 50 条，返回 `items` 数组。
3. 在列表中点「编辑」调整名称、邮箱、权限和期限，核对新增、移除和重复授权后保存。原密钥继续使用，后续调用按新权限校验。默认保留原期限。并发修改发生冲突时请刷新后重试。
4. 点「管理」可查看已授权邮箱、续期、暂停、恢复、重置或撤销。未过期的定期密钥可以从原到期日续期，也可以从现在重新计算。暂停期间续期不会自动恢复。关闭模块后所有调用暂停，重新开启不会解除单独暂停或恢复过期密钥。
5. 重置立即使原密钥失效，撤销不可恢复。若需平滑轮换，请先创建新密钥，确认调用正常后撤销旧密钥。调用日志使用密钥编号，拒绝访问的记录不包含明文凭据或邮件。
6. 常见响应包括 400 参数无效，401 密钥不匹配、暂停、过期、撤销或模块关闭，403 权限不足，404 未找到对象，409 数据冲突，429 超过限额。遇到 429 应等到下一分钟再请求。

## 查询 API

在后台进入「API 管理 → 查询 API」，选择授权范围，按需勾选权限并生成 `qry_` 密钥。升级到 v1.3.1 后，已有 API 密钥保留原授权，默认不具备获取子邮箱查询密钥的权限。前台 `cv_` 密钥、管理 API 的 `mgt_` 密钥和第三方凭据不能用于这些接口。

### 选择授权范围

搜索邮箱或备注后，可全选当前筛选结果（跨页）、反选、选择未授权项、查看已选，或粘贴完整地址批量匹配。勾选代表本次选择，右侧标记表示对应模块中已有的授权，点击可查看密钥名称、权限和期限。多把密钥可以覆盖同一邮箱。授权不代表当前可以调用，模块、密钥和子邮箱的状态仍分别生效。

| 后台选项 | 可访问的子邮箱 | 新增及改绑后的行为 |
|---|---|---|
| 指定子邮箱（默认） | 选中的 1 至 500 个子邮箱 | 新增地址不自动加入。地址或所属母邮箱变更后原授权失效 |
| 指定母邮箱 | 所选 1 至 500 个母邮箱下的子邮箱 | 自动包含新增和转入的子邮箱，转出后失去访问权 |
| 全部邮箱 | 系统内所有子邮箱 | 包括未来新增的母邮箱和子邮箱，无需逐个选择 |

授权范围决定能查哪些子邮箱，权限决定能读取哪些数据。只需列出邮箱并查询邮件验证码时，在同一把查询密钥上勾选「读取邮箱地址」和「读取验证码」即可，无需管理密钥。只查询已知地址的验证码时，仅勾选「读取验证码」。

### 查询接口

以下路径均以 `/api/v1/query` 开头。子邮箱可以用子邮箱编号或完整邮箱地址。地址放在路径中要进行 URL 编码，例如 `orders%2Btest%40example.test`。批量 JSON 中使用原始地址。

| 接口 | 所需权限 | 返回内容 |
|---|---|---|
| GET `/aliases` | 读取邮箱地址 `address` | 授权范围内已启用且未过期的子邮箱列表，仅含 `id`、`address` |
| GET `/aliases/{子邮箱}/key` | 获取子邮箱查询密钥 `aliasKey` | 该子邮箱当前有效的前台查询密钥 |
| POST `/batch/keys` | 获取子邮箱查询密钥 `aliasKey` | 按请求顺序匹配每个子邮箱的查询密钥 |
| GET `/aliases/{子邮箱}/code` | 读取验证码 `code` | 最新有效的邮件验证码、收信时间和失效时间 |
| GET `/aliases/{子邮箱}/messages` | 读取列表 `list` | 按收信时间倒序的 `items` 和 `nextCursor`，每项包含 `id`、`sender`、`subject`、`received_at` |
| GET `/aliases/{子邮箱}/messages/{邮件编号}` | 读取正文 `body` | 编号 `id`、纯文本 `body` 和截断标志 `truncated` |
| POST `/batch/codes` | 读取验证码 | 每个邮箱最新有效验证码 |
| POST `/batch/messages` | 读取列表 | 每个邮箱的邮件列表和独立游标 |

五项接口权限独立。仅授权地址列表无法取码或查看邮件。仅授权验证码无法列出地址、邮件或读取正文。原始邮件主题、摘要及正文可能含验证码，授权读取邮件时应考虑这一点。验证码接口只读取收件中提取的有效验证码，不提供 2FA 动态口令。

### 获取子邮箱查询密钥

仅向可信平台授予「获取子邮箱查询密钥」权限。已知地址或编号时只需 `aliasKey`。需要拉取地址清单时另勾选「读取邮箱地址」。勾选新权限后，原地址、验证码和邮件接口的返回字段保持不变。管理 API 不提供此权限。

**持有 `cv_` 即可在前台查阅该邮箱的邮件与验证码。** API 授权到期、暂停或撤销后，已取得的子邮箱密钥仍按自身有效期生效。需收回时先停止相关授权，再重置对应子邮箱密钥。仍有权限的调用方可再次取得新密钥。

```sh
curl -H "Authorization: Bearer $QUERY_API_KEY" \
  "$BASE_URL/api/v1/query/aliases/orders%2Btest%40example.test/key"

curl -H "Authorization: Bearer $QUERY_API_KEY" -H "Content-Type: application/json" \
  -d '{"aliases":["orders+test@example.test","second@example.test"]}' \
  "$BASE_URL/api/v1/query/batch/keys"
```

单条成功返回下方第一项的对象。批量每次提交 1 至 50 项，下方示例中的密钥已缩写。

```json
{
  "items": [
    {"alias":"orders+test@example.test","status":"ready","queryKey":"cv_…"},
    {"alias":"second@example.test","status":"unavailable","queryKey":null}
  ]
}
```

- `alias` 是传入的邮箱地址（去掉首尾空白并转小写）或编号字符串。批量保留原顺序和重复项。平台导出时按 `alias` 匹配原记录，仅将 `ready` 的 `queryKey` 写入单独一列。不要放进链接、访问日志或公开页面。
- 无权限、邮箱不存在或超出范围时整次请求返回 403，不返回任何密钥。子邮箱停用、过期或固定绑定失效时单条返回 404，批量对应项为 `invalid`。旧密钥缺少可恢复副本或校验失败时单条返回 409，批量对应项为 `unavailable`。这两类批量失败项的 `queryKey` 均为 `null`。
- 读取不修改导出或分发记录。后台接口测试只显示末六位，外部客户端收到的是完整值。调用日志按 API 密钥编号记录单条或批量操作和 HTTP 结果，不保存密钥正文。

### 筛选和翻页

- 地址列表按子邮箱编号升序排列，`limit` 取 1 至 50，默认 50。首次可传 `offset=0`，返回格式为 `{"items":[{"id":"1","address":"demo@example.test"}],"nextOffset":null}`。用 `nextOffset` 作为下次请求的 `offset`，为 null 时结束。该接口只列出系统中已登记的有效地址，不分配、占用或开通邮箱。
- 单个和批量取码、查询邮件列表均可传 `sender` 和 `keyword`，各最多 120 个字符。前者按发件人做不区分大小写的包含匹配，后者匹配发件人和主题。具备正文权限时关键词也匹配摘要，邮件列表会附带 `bodyPreview`。
- 邮件列表附加 `status=code` 可像前台一样筛选含有效验证码的邮件，需同时授权列表和验证码。每项增加 `code`、`expiresAt` 和 `confidence`。
- 单邮箱邮件列表支持 `fullText=true&keyword=通知&searchDays=7`，需要列表和正文权限。搜索范围为 1 至 30 天，默认 30 天且受实际留存期限制。全文搜索不能和验证码筛选或非零偏移量合用。
- `limit` 为每个邮箱返回的邮件数，取值 1 至 50，单邮箱默认 50，批量默认 20。批量也可用前台的 `limitPerMailbox`。将返回的 `nextCursor` 作为下一次请求的 `cursor`，保留筛选条件。全文搜索每次最多扫描 100 封，即使当前页为空也应以游标是否为 null 判断结束。普通列表兼容 `offset`，请勿同时使用两种翻页方式。
- 批量请求提交 `aliases` 数组，允许 1 至 50 项，可混用编号和地址。结果的 `items` 按输入顺序排列，每项含 `alias` 和 `status`。邮件状态为 `ready` 或 `empty`，验证码为 `received` 或 `waiting`。继续查某个邮箱时，用该项的游标请求单邮箱列表。
- 任一邮箱不在授权范围内，整次请求返回 403。已停用、过期或固定授权失效的子邮箱不会出现在地址列表中。其批量结果标记为 `invalid`，单查邮件列表为空，取码或正文返回 404。改绑前的邮件不会跟随子邮箱转移。

### 调用示例

在本地设置服务地址 `BASE_URL` 和查询密钥 `QUERY_API_KEY`，然后按授权范围替换示例邮箱和编号。

```sh
curl -H "Authorization: Bearer $QUERY_API_KEY" \
  "$BASE_URL/api/v1/query/aliases?limit=20&offset=0"

curl -H "Authorization: Bearer $QUERY_API_KEY" \
  "$BASE_URL/api/v1/query/aliases/demo%40example.test/code?sender=example.test"

curl -H "Authorization: Bearer $QUERY_API_KEY" \
  "$BASE_URL/api/v1/query/aliases/1/messages?limit=10&keyword=order"

curl -H "Authorization: Bearer $QUERY_API_KEY" \
  "$BASE_URL/api/v1/query/aliases/1/messages/12"

curl -H "Authorization: Bearer $QUERY_API_KEY" -H "Content-Type: application/json" \
  -d '{"aliases":[1,"demo@example.test"]}' "$BASE_URL/api/v1/query/batch/codes"

curl -H "Authorization: Bearer $QUERY_API_KEY" -H "Content-Type: application/json" \
  -d '{"aliases":[1,2],"keyword":"通知","limit":5}' "$BASE_URL/api/v1/query/batch/messages"
```

单查验证码成功时返回以下结构。请把验证码保留为字符串，以免丢失开头的零。没有匹配的有效验证码时返回 HTTP 200 和 `{"status":"waiting","code":null}`。

```json
{"status":"received","code":"012345","receivedAt":"2026-12-21T03:00:00Z","expiresAt":"2026-12-21T03:10:00Z"}
```

后台「接口测试」使用手动填写的查询密钥发起同源请求，不携带管理员会话。测试计入调用限额。关闭弹窗会清空输入和结果。「调用日志」显示最近 50 条可识别密钥的调用记录，包含时间、密钥编号、操作及结果，省略请求正文和响应内容。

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

### 自定义 JSON 接口

在「API 管理 → 第三方 API 接入 → 自定义 API」里配置，每个来源可使用独立地址、认证方式和同步间隔，无需设置 `MAIL_SOURCE_URL`。仅连接本人拥有或已获授权的只读邮件接口。

1. 选择已有母邮箱，或新建不需要 IMAP 密码的 API 专用母邮箱。来源只向绑定母邮箱交付，后续不能改绑。不同母邮箱可使用同一接口。
2. 填写公网 HTTPS 地址，地址中不要包含参数、密钥或片段。系统不跟随重定向。GET 使用查询参数，POST 发送 JSON 请求体。
3. 选择 Bearer、自定义请求头、HTTP Basic、URL 查询参数、POST JSON 密钥或无需认证。Basic 凭据填 `用户名:密码`。指定字段名时请按服务商文档填写。请优先使用请求头，URL 中的密钥可能被上游记录。凭据、请求参数和映射配置加密保存。编辑时管理员能看到普通参数，凭据不会回填，请勿将密钥放在普通参数中。更换地址、认证类型或密钥字段名后需重新输入凭据。
4. 参数使用单层 JSON 对象，值支持字符串、数字和布尔值。可填写 `{}`。内置变量有母邮箱地址 `{email}`、建议条数 `{limit}` 和增量起点 `{after}`。测试时建议取 1 条，定时同步建议取 10 条。只有在参数中使用变量时才会发送相应值。
5. 配置字段映射后点「测试连接」。测试和保存都会实际请求上游，测试不会创建母邮箱或写入邮件。空列表只能确认接口返回了数组，请在有邮件时再验证字段。
6. 保存并启用第三方 API 模块和母邮箱。后台 Worker 按设置的间隔（1 至 1440 分钟）拉取。详情里的「立即同步」将来源加入下一轮队列。同步失败约 5 分钟后重试。断开来源不会删除历史邮件。
7. 在「子邮箱」下添加需要查询的收件地址，建议在启用同步前完成。收件人只匹配该母邮箱下的子邮箱，未匹配的邮件留给管理员处理。前台查询密钥和查询 API 授权仍需分别配置。

#### 映射示例

若上游按递增编号返回邮件，可使用下列参数。

```json
{"mailbox":"{email}","since":"{after}","size":"{limit}"}
```

上游示例响应如下。

```json
{"data":{"rows":[{"id":42,"delivery":[{"email":"demo@example.test"}],"sender":{"email":"team@example.test"},"ts":"2026-12-20T09:30:00Z","title":"项目通知","html":"<p>示例邮件</p>"}]}}
```

| 映射项 | 示例路径 | 规则 |
| --- | --- | --- |
| 邮件列表 | `data.rows` | 根节点为数组时留空 |
| 邮件编号 | `id` | 必填，来源内稳定唯一 |
| 收件人地址 | `delivery.0.email` | 必填，单个完整地址，数组从 0 开始 |
| 收件时间 | `ts` | 必填，使用带时区的 ISO 日期或秒、毫秒时间戳 |
| 发件人 | `sender.email` | 可选，指向文本字段 |
| 主题、正文 | `title`、`html` | 正文支持纯文本或 HTML |
| 验证码 | 留空或填 `pin` | 留空则自动提取。映射值支持 4 至 10 位字母或数字，含前导零时请用字符串 |

每封邮件至少需要主题、正文或验证码中的一项。使用 `{after}` 时，上游须从起点之后按升序返回连续批次，编号须为安全正整数，初始起点为 0。整批成功后保存最大编号。未使用该变量时，轮询上游返回的最近一批，支持字符串编号，按来源和编号去重。若两轮间邮件量超过上游单批条数，轮询可能漏信，请使用增量模式或缩短间隔。

单次响应最多 100 封、8 MiB，超时 15 秒。此入口适用于一次返回邮件列表及所需字段的 JSON 接口。专用签名、动态换取令牌、游标翻页、逐封另取详情等协议仍需单独适配。

### 固定原始邮件接口

Web 和 Worker 必须配置同一个固定的 `MAIL_SOURCE_URL`，只接受无查询参数、无片段、无内嵌凭据的 HTTPS 地址，禁止跳转。上游凭据须仅能访问所选的单个母邮箱。此入口使用一个固定端点，可为不同邮箱分别配置凭据。请先在隔离环境测试来源是否符合该协议。

在“第三方 API 接入”选择已授权的母邮箱，填写独立上游凭据和间隔（1 至 1440 分钟）。连接测试请求一条并校验分页格式，成功后加密保存凭据。启用模块后，Worker 通过 Bearer 认证发送 GET 请求，参数 `after` 为已保存的最大编号（初始为 0），`limit` 为 10。上游需按编号严格递增返回，编号不可重用。

```json
{"items":[{"uid":42,"receivedAt":"2026-12-20T09:30:00Z","raw":"原始 RFC 822 邮件的 Base64 字符串"}]}
```

无新邮件时返回 `{"items":[]}`。单页最多 16 MiB，超时 15 秒。每页处理成功后推进进度，失败后约 5 分钟重试。邮件与 IMAP 共用归属、去重和保留策略。更换上游地址需断开来源后重新授权。断开不会删除已保存邮件。返回 JSON 字段的服务商可使用上面的自定义入口。

## Microsoft 授权

在 Web 和 Worker 的环境中配置相同的 `DOMAIN`、`MS_CLIENT_ID` 和 `MS_CLIENT_SECRET`。DOMAIN 只填主机名和可选端口。给微软应用注册 Web 重定向 URI `https://<DOMAIN>/microsoft-callback`。配置变更后重新创建相应容器。不要把客户端密钥或真实授权码写入仓库。当前使用 [微软授权码流程](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow) 和 PKCE，单次请求绑定发起授权的管理会话，10 分钟过期。

- 在“母邮箱”选择 Outlook 并点击“使用 Microsoft 授权”。使用 offline_access 和 [IMAP.AccessAsUser.All](https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth)。验证成功后替换本地密码登录方式。已有的停用账户须手动启用。
- 在“第三方 API 接入”选择 Microsoft Graph，绑定已存在且地址一致的母邮箱。使用 offline_access、User.Read、Mail.Read，并单独保存刷新令牌。启用模块后每 5 分钟处理[收件箱增量](https://learn.microsoft.com/en-us/graph/delta-query-messages)，取回[原始 MIME 邮件](https://learn.microsoft.com/en-us/graph/api/message-get?view=graph-rest-1.0)，成功后保存分页或增量游标。该入口不依赖 MAIL_SOURCE_URL。
- 断开 IMAP 会停用母邮箱，关联来源也会暂停收信。断开 Graph 仅移除该来源。两处的断开都只删除对应的本地授权，需要完全撤销应用访问时另行在微软账户或组织管理页面撤销同意。重新授权 Graph 会重新扫描保留期内的收件箱，按现有邮件规则去重。

本地使用模拟令牌和模拟邮件验收。真实应用同意、租户策略、服务商限额和续期情况仍需授权环境验证。
