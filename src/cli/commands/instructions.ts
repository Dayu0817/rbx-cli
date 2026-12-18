import { accessSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { emit } from '../output.js';

const agentInstruction = `# Roblox 开发指引

- 优先使用 \`rbx\` CLI，通过 \`--help\` 按需了解命令及用法。
- 需要云端认证时由用户在本机运行 \`rbx auth cookie set\`，不要索取 Cookie 或密钥。已有会话可用 \`rbx auth refresh\` 修复权限。由 CLI 自动维护个人 RBX_CLI，不手动配置游戏授权或轮换密钥。
- 使用 \`robloxstudio-mcp\` 操作 Studio，以 Place ID 确认目标实例，未打开时使用 \`rbx studio open --place <id>\`。

项目上下文：
- 每次任务先读取并遵循 game.ServerStorage["项目文档"]["项目指南"]（ModuleScript）的 Source。缺少时自动创建所需文件夹和指南，按项目实际情况初始化。其他文档按需读取。
- 完成项目改动后，使用 \`rbx changelog add\` 登记改动。
- 不将项目上下文写入本地 AGENTS.md。
- 第三方模块：
  - 模块放在 game.ReplicatedStorage.Vendor，同名文档（ModuleScript）放在 game.ServerStorage["项目文档"]["第三方模块"]，缺少的文件夹自动创建。
  - 读完指南后列出本项目模块，只读各模块文档目录。已有模块能满足需求时必须使用，用到时再读相关章节，文档不足才查源码。

其他：
- 涉及游戏 UI 设计、生成或修改时，执行 \`rbx game-ui\` 并遵循其指令。
- 涉及 Roblox 工具箱（Toolbox）或素材搜索、预览、上传、下载、授权、导入时，使用 \`rbx asset --help\` 按需了解相关命令。
- 涉及游戏内本地化或玩家可见文案时，执行 \`rbx game-localization\`，遵循其输出的指令。
- 安装或更新 \`robloxstudio-mcp\` 时，遵循 https://github.com/Chrrxs/robloxstudio-mcp 的说明。`;

export function registerInstructions(program: Command): void {
  program.command('game-ui').description('Print offline Roblox UI guidance and the bundled reference image path')
    .allowExcessArguments(false)
    .action(() => {
      const referenceImage = fileURLToPath(new URL('../game-ui/reference.png', import.meta.url));
      accessSync(referenceImage);
      const template = readFileSync(new URL('../game-ui/prompt.md', import.meta.url), 'utf8');
      const guidance = template.trim().replace('{{referenceImage}}', () => referenceImage);
      emit({ agentInstruction: guidance, referenceImage }, Boolean(program.opts().json), guidance);
    });

  program.command('instructions').description('Print offline Roblox development instructions for agents')
    .allowExcessArguments(false)
    .action(() => emit({ agentInstruction }, Boolean(program.opts().json), agentInstruction));
}
