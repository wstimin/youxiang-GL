# CodeMail 宝塔 Docker 编排包

安装宝塔 Docker 模块及 Compose v2。Linux 主机需要 systemd、OpenSSL 和 flock。主机没有 Node.js 20+ 时会从 Node 官方镜像提取独立运行时。

预发布验收时如镜像还未上线，先在解压后的目录执行 `sh build-image.sh`，从包内源码在本机构建。正式版可直接使用对应版本的镜像。

1. 使用 root 解压到非网站目录，例如 /opt/codemail-baota。进入目录，执行 sh install.sh 17891。可选择其他未占用端口，重复运行会保留原有配置。脚本生成 Compose 环境并启动编排，无需另建数据库或复制 YAML。
2. 在宝塔网站中创建反向代理，目标为 http://127.0.0.1:17891。启用 HTTPS，保留原 Host，传递 X-Forwarded-Proto 和真实客户端 IP，勿缓存 API。
3. 在文件管理中查看 config/app.env 中的 SETUP_KEY，通过正式域名完成网页安装。请勿公开安装码和配置文件。
4. 使用 CodeMail 后台「系统设置」更新，不要再通过面板创建同名编排。升级只替换 Web 和 Worker，域名及证书仍由宝塔管理。保留整个安装目录，定期将备份复制到其他主机。
5. 卸载时先备份，再在原目录执行 sh scripts/uninstall.sh 和 docker compose down。数据库位于 data，切勿误删。

## 找回登录入口

管理员可在「安全设置」里手动修改登录后缀或随机生成。进入 Web 容器终端，运行 `node src/login-entry.js show` 查看当前路径，`node src/login-entry.js set 'your-entry'` 手动修改，或 `node src/login-entry.js reset` 恢复默认的 `/admin/login`。
