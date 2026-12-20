# ☁️ RBX CLI

用 `rbx` 在终端管理 Roblox 游戏。把发版、存档维护和本地化等重复操作写成命令，方便在多个游戏之间复用。

## 🛠️ 能做什么

- 🎮 **管理游戏和服务器** · 扫描并缓存游戏目录，查看服务器状态、按宇宙或指定 Place 重启旧服、调整 Place 人数上限。
- **搜索、收藏和启动游戏** · 用 `rbx game search` 搜公开游戏，为收藏设置中文昵称，再用 `rbx play` 启动 Roblox Player（Windows）。
- 💾 **管理玩家数据** · 查存档历史和排行榜，跨游戏复制 ProfileService 存档，批量清档。
- 🚀 **日常运营** · 封禁和解封玩家，调整群组角色，管理游戏内配置、A/B 实验、开发者产品和体验订阅商品。
- 📅 **管理活动和徽章** · 创建、查询、修改和删除游戏活动。查询体验的免费徽章额度，并上传图标创建徽章。
- 🔑 **管理个人 API Key** · 查询、创建、复制、编辑和删除 Key，修改权限或重新生成密钥。CLI 用 Windows DPAPI 保存新生成的密钥。
- 🌐 **同步本地化** · 管理 18 种语言的游戏标题和简介，用 DeepSeek 补齐 Studio 原生本地化表，译文随 Place 发布。
- 🎨 **处理图标与素材** · 上传个人或群组图片素材，查询异步上传结果，下载素材原图和音频。支持开发者产品图标上传和游戏图标倒计时。
- 🪟 **操作 Windows Studio** · 默认打开 Internal 权限版，也可关闭项目或发布到指定 Place。
- **后台检测 Studio** · Windows 安装版会直接强关确认可重开的官方 Studio 编辑窗口并用 Internal 重开，已打开多久都适用，未保存的修改可能丢失。异常 Internal 会话仍软关闭并保留保存提示。用 `rbx studio list --health` 只读查看状态，详见[检测与恢复](docs/cli-reference.md#studio-后台检测与恢复)。

## ✨ 亮点

- **先审阅，再执行** · 清档可预览，正式执行前会备份。发布配置前需确认草稿哈希。
- **方便接入自动化** · CLI 支持 `--json`，核心能力也可通过 TypeScript SDK 调用。

## ⚡ 快速开始

需要 Node.js 22.13+（推荐 24）。

Windows 用户可以从 [GitHub Releases](https://github.com/Hollower233/rbx-cli/releases/latest)
下载 `install-rbx.mjs`，在下载目录运行一次 `node install-rbx.mjs`。安装后打开新终端运行
`rbx --version`，版本号会带 `+build.<编号>`。Windows 计划任务在登录时和每小时检查更新，
Windows 正式安装版自动启动当前用户的后台进程，登录时恢复 Studio 监听和素材工具箱。普通命令可自动修复缺失的后台进程。用 `rbx update --status` 查看运行状态、版本、PID 和异常。之前使用 `npm link` 的用户可在 [安装说明](docs/cli-reference.md#安装与启动) 查看迁移命令。

通过 Codex 等 Windows 打包应用安装时，安装器会检查目录是否被重定向到应用私有的 `LocalCache`。如果需要，会临时注册当前用户的计划任务，在标准 `%LOCALAPPDATA%` 下创建安装目录和数据目录，随后删除临时任务。若检测到已有的重定向目录，安装或升级会停止。请先备份并核对两处数据，尤其是登录凭证，再从普通 Windows 终端运行安装器。安装器不会自动合并或删除旧副本。

从源码开发，或使用 macOS/Linux 时，在仓库目录运行：

```sh
npm ci
npm run build
npm link
rbx --help
```

### AI Agent 开发指引

安装 [roblox-dev Skill](skills/roblox-dev/SKILL.md)：

```sh
npx skills add Hollower233/rbx-cli --skill roblox-dev
```

安装 CLI 后执行 `rbx instructions` 获取完整开发指引。该命令离线运行，无需凭证。

### 按需配置凭证

Windows 上运行 `rbx auth cookie set`，输入 Roblox 会话 Cookie。CLI 会创建或接管名为 `RBX_CLI` 的个人 Key，一次性授予 CLI 清单中所有操作的全局权限（包括写入、删除及涉及 Robux 的权限）。新建托管 Key 允许任意 IPv4（`0.0.0.0/0`），请妥善保管。已有用户运行 `rbx auth refresh` 升级，保留非空 IP 白名单。旧版空 IP 列表可能导致 401，可在 Dashboard 设置可信 IP，或用 `rbx auth refresh --repair-empty-ip-list` 允许任意 IPv4。新密钥通过身份核验后才激活。已有同名云端 Key 而本机缺少可用密钥时，初始化会重新生成密钥。配置后运行 `rbx universe scan` 建立游戏目录，再用 `rbx universe list` 查看。

CLI 更新后会在业务命令需要时自动补齐权限。也可用 `rbx auth refresh` 主动修复并核验配置。`rbx auth cookie clear` 清除本机 Cookie 和当前托管凭证，保留云端 Key 和游戏目录。CI 或 macOS/Linux 可以使用 `ROBLOX_API_KEY`。Windows 已绑定托管 Key 时忽略该变量。

[📚 命令参考](docs/cli-reference.md)

Studio Internal 补丁更新后的定位与扩匹配见 [Internal 补丁维护](docs/studio-internal.md)。
