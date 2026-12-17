import type { Command } from 'commander';
import { emit } from '../output.js';

const agentInstruction = `# Roblox 开发指引

- 优先使用 \`rbx\` CLI，通过 \`--help\` 按需了解命令及用法。
- 使用 \`robloxstudio-mcp\` 操作 Studio，以 Place ID 确认目标实例，未打开时使用 \`rbx studio open --place <id>\`。

项目上下文：
- 统一在 game.ServerStorage["项目文档"]（Folder）中维护，缺少时自动创建。
- 开发前读取并遵循「项目指南」（ModuleScript）的 Source，缺少时自动创建并根据项目实际情况初始化。
- 不将项目上下文写入本地 AGENTS.md。

其他：
- 涉及 Roblox 工具箱（Toolbox）或素材搜索、预览、上传、下载、授权、导入时，使用 \`rbx asset --help\` 按需了解相关命令。
- 涉及游戏内本地化或玩家可见文案时，执行 \`rbx game-localization\`，遵循其输出的指令。
- 安装或更新 \`robloxstudio-mcp\` 时，遵循 https://github.com/Chrrxs/robloxstudio-mcp 的说明。`;

export function registerInstructions(program: Command): void {
  program.command('instructions').description('Print offline Roblox development instructions for agents')
    .allowExcessArguments(false)
    .action(() => emit({ agentInstruction }, Boolean(program.opts().json), agentInstruction));
}
