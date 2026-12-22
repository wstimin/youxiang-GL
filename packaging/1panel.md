# CodeMail 的 1Panel 安装教程

适用于 1Panel v2 的「本地应用」。从上传安装包到创建管理员，首次安装可以在面板和浏览器中完成。已安装的用户请直接看[后台更新与备份](#后台更新与备份)。

## 1. 准备域名和安装包

- 将域名解析到服务器公网 IP。下文用 `mail.example.com` 举例，请换成自己的域名。确认网站的 TCP 80 和 443 端口可访问。
- 在 1Panel 中确认 Docker 和 OpenResty 可用。Linux 主机需要支持应用初始化脚本，具备 root 权限、systemd、Docker Compose v2、OpenSSL 和 flock。安装目录应归 root 所有，禁止用户组和其他用户写入。
- 打开 [GitHub 最新正式版](https://github.com/wstimin/youxiang-GL/releases/latest)，展开 **Assets**，下载 `codemail-1panel-vX.Y.Z.tar.gz`。可以用同一版本的 `SHA256SUMS` 核对文件。不要选宝塔包或 GitHub 自动生成的 Source code。

安装时服务器需要能拉取应用和 PostgreSQL 镜像。如果主机缺少 Node.js 20 或更高版本，安装脚本还会从 Node 官方镜像中提取运行时。

## 2. 上传到本地应用目录

1. 打开 1Panel 的「文件」，按照顶部路径进入 `/opt/1panel/resource/apps/local/`。如果安装面板时改过根目录，请从实际的 1Panel 目录进入 `resource/apps/local/`。
2. 点击「上传」，选择刚下载的 1Panel 压缩包。上传完成后点「解压」，目标选**当前目录**。压缩包自带 `codemail` 文件夹，无需提前创建。
3. 打开解压后的 `codemail`，确认能直接看到 `data.yml`。以 v1.2.2 为例，目录应如下所示。

```text
/opt/1panel/resource/apps/local/
└── codemail/
    ├── data.yml
    ├── README.md
    ├── logo.png
    └── 1.2.2/
        ├── data.yml
        ├── docker-compose.yml
        └── scripts/
```

如果解压工具多建了一层 `codemail-1panel-v1.2.2/`，把里面的 `codemail` 文件夹移到 `local/` 下。**最终路径应为 `local/codemail/data.yml`。**

## 3. 同步应用并安装

进入「应用商店 → 本地应用」，点击「同步本地应用」。部分版本显示为「本地」或「更新应用列表」。搜索 **CodeMail**，点击「安装」。

| 表单项 | 建议填写 |
| --- | --- |
| 名称 | 保持默认即可，例如 `localcodemail` |
| 版本 | 选择与上传包一致的版本 |
| 本机访问端口 | 默认 `17890`。如已占用，换一个空闲端口并记下 |
| 应用镜像 | 保留默认值，版本号应与安装包一致 |
| 高级设置 → 容器名称 | 可留空自动生成，也可填 `codemail`。下文以此名称为例 |
| 端口外部访问 | 不勾选，无需在防火墙开放 `17890` |
| CPU 限制、内存限制 | 默认均为 `0`，表示不额外限制 |
| 编辑 compose 文件 | 不勾选 |

点击「确认」，等待拉取镜像并启动。安装脚本会生成配置和密钥，数据库随应用启动，无需单独建库。

## 4. 检查四个容器

打开「容器 → 容器列表」，勾选「显示应用商店容器」，搜索实际容器名。若使用自动生成的名称，下表中的 `codemail` 前缀会随之变化。

| 容器 | 用途 | 启动后应看到 |
| --- | --- | --- |
| `codemail` | Web 主程序 | 已启动，运行时长旁显示 `healthy`，端口为 `127.0.0.1:17890 → 3000/tcp` |
| `codemail-db` | PostgreSQL 数据库 | 已启动，显示 `healthy` |
| `codemail-worker` | 收信进程 | 已启动，稍后在向导中确认连接 |
| `codemail-backup` | 定时备份 | 已启动 |

**如果应用显示「失败」且日志为空**，先查看「已安装」中失败标记旁的错误提示，再检查容器列表、镜像拉取情况、端口和容器名是否冲突。首次安装时，若配置已生成且确认只是拉取或启动中断，排除问题后可在应用卡片点击「重建」，再核对四个容器。已有数据时先备份，切勿直接卸载或删除目录。

## 5. 绑定域名并开启 HTTPS

1. 进入「网站 → 创建网站 → 反向代理」。主域名填写 `mail.example.com`，代理路径使用根路径 `/`。
2. 按 OpenResty 的网络模式选择下表中的一个代理地址。协议选 HTTP，保留原始访问路径。
3. 在网站的 HTTPS 设置中申请或选择覆盖该域名的证书，启用 HTTPS 并将 HTTP 跳转到 HTTPS。

| OpenResty 的网络模式 | 代理地址 |
| --- | --- |
| 在宿主机运行或使用 host 网络 | `http://127.0.0.1:17890`，端口与第 3 步一致 |
| 独立容器，与 Web 容器同在 `1panel-network` | `http://codemail:3000`，将 `codemail` 换成实际 Web 容器名，内部端口保持 `3000` |

遇到 **502** 时，先核对网络模式。独立容器里的 `127.0.0.1` 指向该容器自身。请勿写死容器 IP，重建时 IP 可能改变。

反向代理需传递原始 `Host`、`X-Forwarded-Proto` 和真实客户端 IP。登录页、后台和 API 不要开启代理或 CDN 缓存。若向导提示需要 HTTPS 或域名不一致，检查证书、访问域名及上游收到的这两个请求头。

## 6. 获取安装码并完成网页向导

1. 回到「应用商店 → 已安装」，点击 CodeMail 应用卡片上的**文件夹图标**，进入实际安装目录。第 2 步的 `resource/apps/local/` 只用于应用商店展示和安装。
2. 打开 `config/app.env`，找到 `SETUP_KEY=`，只复制等号后面的 48 位安装码。**请勿分享此文件、安装码或含密钥的截图。**
3. 访问 `https://mail.example.com/setup`，按以下顺序完成向导。

| 步骤 | 操作 |
| --- | --- |
| 检查服务 | 等待 PostgreSQL 和邮件收取进程显示「已连接」。主机更新服务暂未连接时可以继续安装，连接后才能在后台升级 |
| 站点配置 | 核对域名，选择邮件保留天数，范围为 1 至 30 天，默认 7 天 |
| 创建管理员 | 粘贴安装码，填写管理员邮箱和至少 8 位的独立密码，确认密码后点击「完成安装」 |

点击「进入后台登录」，用刚创建的账号登录。默认登录地址为 `https://mail.example.com/admin/login`，前台查询地址为 `https://mail.example.com/`。首次建号后 `/setup` 自动关闭，再次访问返回 404 属于正常情况。

## 修改和找回登录入口

进入「安全设置 → 后台登录入口」，手动输入单段后缀或点击「随机生成」。核对预览，点击「保存入口」并确认。浏览器会自动打开新地址，请将它加入书签。登录、刷新和退出都保留同一后缀。比如后缀填 `my-entry`，新地址就是 `https://mail.example.com/my-entry`。

忘记入口时，进入「容器 → 容器列表」，打开 Web 主程序的「终端」，只执行需要的一条命令。

```sh
# 查看当前登录路径
node src/login-entry.js show
# 指定新后缀
node src/login-entry.js set 'your-entry'
# 恢复默认入口 /admin/login
node src/login-entry.js reset
```

## 后台更新与备份

在 CodeMail 后台打开「系统设置 → 系统更新 → 检查更新」。稳定版通道会自动检查镜像兼容性，检查通过后点击「立即更新」。弹窗按备份、恢复演练、镜像准备、服务切换和验证等阶段显示进度。更新成功后页面自动刷新。更新期间请勿同时在 1Panel 重建应用、替换镜像或修改配置。

定期将数据库备份和配置分别保存到服务器以外的安全位置。卸载前检查实际安装目录中的 `backups/`、`config/`、`.env` 和已有的 `recovery-config/`，确认备份可恢复。删除应用目录可能一并删除本机备份。

## 参考资料

[1Panel 本地应用目录与结构](https://awesome.1panel.cn/archives/1panel-appstore-skills-guide) · [1Panel 的 OpenResty 与反向代理](https://awesome.1panel.cn/archives/openresty-nginx-1panel-intro) · [CodeMail 维护服务](https://github.com/wstimin/youxiang-GL/blob/main/docs/维护服务.md)

预发布测试时，如果对应镜像尚未上线，可在解压后的版本号目录执行 `sh build-image.sh` 从包内源码构建本地镜像。正式版按上文使用默认镜像即可。
