## 产品介绍

CodeMail 将多邮箱收件、验证码查询、API 与 2FA 管理集中到一个后台。

## 安装

预发布验收时如镜像还未上线，先进入解压后的版本号目录执行 `sh build-image.sh`，从包内源码在本机构建。正式版可直接使用对应版本的镜像。

1. 在支持应用初始化脚本的 1Panel v2 主机上，将压缩包解压到 1Panel 的本地应用目录，确保目录层级为 apps/local/codemail/data.yml。同步本地应用，选择 CodeMail。保留官方镜像，选择未占用的本机端口（默认 17890）。
2. 安装会生成独立的数据库、密钥和维护服务。使用 root 管理的安装目录，主机需要 systemd、Docker Compose v2、OpenSSL 和 flock。主机没有 Node.js 20+ 时会从 Node 官方镜像提取独立运行时。
3. 网站绑定域名和 HTTPS 证书。宿主机代理到 http://127.0.0.1:17890，容器内的 OpenResty 可通过 1panel-network 代理到 http://实际应用容器名:3000。传递原 Host、X-Forwarded-Proto 和真实客户端 IP，勿缓存 API。
4. 在文件管理中查看实际安装目录的 config/app.env，复制 SETUP_KEY，使用正式 HTTPS 域名完成网页安装。请勿公开安装码和配置文件。
5. 更新请在 CodeMail 后台「系统设置」操作。不要同时用面板重建应用、替换镜像或修改配置。备份请保留 config、.env、backups 和 recovery-config。卸载前先保存数据，面板删除目录可能同时删除备份。

## 找回登录入口

管理员可在「安全设置」里手动修改登录后缀或随机生成。进入 Web 容器终端，运行 `node src/login-entry.js show` 查看当前路径，`node src/login-entry.js set 'your-entry'` 手动修改，或 `node src/login-entry.js reset` 恢复默认的 `/admin/login`。
