import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

test('instructions provides the same offline guidance in Markdown and JSON', () => {
  const run = (...args: string[]) => execFileSync(process.execPath, ['dist/cli/main.js', ...args], { encoding: 'utf8' });
  const plain = run('instructions').trim();
  assert.match(plain, /^# Roblox 开发指引/);
  for (const rule of [
    '--help', '以 Place ID 确认目标实例', 'rbx studio open --place <id>',
    'game.ServerStorage["项目文档"]（Folder）中维护，缺少时自动创建',
    '开发前读取并遵循「项目指南」（ModuleScript）的 Source，缺少时自动创建并根据项目实际情况初始化',
    '不将项目上下文写入本地 AGENTS.md',
    'rbx game-localization', 'https://github.com/Chrrxs/robloxstudio-mcp',
  ]) {
    assert.ok(plain.includes(rule));
  }
  assert.equal(JSON.parse(run('--json', 'instructions')).data.agentInstruction, plain);
  assert.throws(() => run('instructions', 'extra'));
});
