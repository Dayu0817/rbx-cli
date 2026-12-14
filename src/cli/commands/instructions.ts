import type { Command } from 'commander';
import { emit } from '../output.js';

const agentInstruction = `# Roblox 开发指引

- 优先使用 \`rbx\` CLI，通过 \`--help\` 按需了解命令及用法。
- 操作 Studio 时使用 \`robloxstudio-mcp\`，明确指定目标 Studio 实例。
- 涉及游戏内本地化或玩家可见文案时，执行 \`rbx game-localization\`，遵循其输出的指令。
- 安装或更新 \`robloxstudio-mcp\` 时，遵循 https://github.com/Chrrxs/robloxstudio-mcp 的说明。`;

export function registerInstructions(program: Command): void {
  program.command('instructions').description('Print offline Roblox development instructions for agents')
    .allowExcessArguments(false)
    .action(() => emit({ agentInstruction }, Boolean(program.opts().json), agentInstruction));
}
