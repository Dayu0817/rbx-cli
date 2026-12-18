import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

test('instructions provides the same offline guidance in Markdown and JSON', () => {
  const run = (...args: string[]) => execFileSync(process.execPath, ['dist/cli/main.js', ...args], { encoding: 'utf8' });
  const plain = run('instructions').trim();
  assert.match(plain, /^# Roblox 开发指引/);
  assert.doesNotMatch(plain, /rbx auth cookie set|rbx auth refresh/);
  for (const rule of [
    '--help', '以 Place ID 确认目标实例', 'rbx studio open --place <id>',
    '每次任务先读取并遵循 game.ServerStorage["项目文档"]["项目指南"]',
    '自动创建所需文件夹和指南', '其他文档按需读取',
    '不将项目上下文写入本地 AGENTS.md',
    'game.ReplicatedStorage.Vendor', 'game.ServerStorage["项目文档"]["第三方模块"]',
    '缺少的文件夹自动创建', '只读各模块文档目录', '已有模块能满足需求时必须使用',
    '用到时再读相关章节', '文档不足才查源码',
    '涉及游戏 UI 设计、生成或修改时，可按需参考 `rbx game-ui` 输出的规范。',
    'rbx game-localization', 'https://github.com/Chrrxs/robloxstudio-mcp',
  ]) {
    assert.ok(plain.includes(rule));
  }
  assert.equal(JSON.parse(run('--json', 'instructions')).data.agentInstruction, plain);
  assert.throws(() => run('instructions', 'extra'));
});

test('game-ui resolves the bundled reference independently of the working directory', () => {
  const run = (...args: string[]) => execFileSync(process.execPath,
    [resolve('dist/cli/main.js'), ...args, 'game-ui'], { cwd: 'tests', encoding: 'utf8' }).trim();
  const { agentInstruction, referenceImage } = JSON.parse(run('--json')).data;
  assert.equal(agentInstruction, run());
  assert.equal(referenceImage, resolve('dist/cli/game-ui/reference.png'));
  assert.deepEqual(readFileSync(referenceImage), readFileSync('src/cli/game-ui/reference.png'));
  assert.ok(agentInstruction.includes(referenceImage));
  assert.match(agentInstruction, /PC 和移动端/);
});
