import type { Command } from 'commander';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import password from '@inquirer/password';
import { CredentialStore, deepseekCredential, validateKey } from '../../auth/credentials.js';
import { AppError } from '../../core/errors.js';
import { SUPPORTED_LANGUAGE_CODES } from '../../localization/languages.js';
import { DeepSeekClient, readDeepSeekConfig, writeDeepSeekConfig } from '../../translation/deepseek.js';
import { LocalStore, defaultHome } from '../../storage/store.js';
import { emit } from '../output.js';

const agentInstruction = `# Roblox 游戏内本地化

缺少以下实例时自动创建：

- game.LocalizationService.GameTranslations（LocalizationTable）：唯一文案数据源，SourceLocaleId 为 en-us。
- game.ReplicatedStorage.Localization（ModuleScript）：统一取文接口 T(key, args?)。WaitForChild 获取内置表，缓存 GetTranslator 返回的 Translator，通过 FormatByKey 取文。客户端使用 RobloxLocaleId，服务端默认英文，缺译回退英文，缺 Key 警告。

开发规范：
- 所有玩家可见文案通过 Key 获取，禁止硬编码，排除玩家名、用户输入等无需翻译的内容。
- Key 唯一、稳定、有语义，Source 为英文，主 Agent 维护简中。
- 动态文案使用完整模板，参数依次为 {a}、{b}，整数用 {a:int}。
- 调用示例：T("ShopBuy")、T("RewardCoins", {a = 100})。

翻译规范：
- 目标语言：${SUPPORTED_LANGUAGE_CODES.filter(code => code !== 'en').join('、')}。
- 新增或修改文案时同步更新受影响的译文，保留无关内容。
- 批量翻译优先派遣低成本、快速 Sub-agent 并行处理，主 Agent 校验并统一写入。
- 译文简短自然，结合中英文理解语义，沿用项目术语，保留参数、富文本和换行。
- 完成后检查硬编码、缺失 Key 和缺译，回读验证并报告改动。`;

export function registerLocalizationTable(program: Command, localization: Command, signal: AbortSignal): void {
  const json = () => Boolean(program.opts().json);
  const home = () => resolve(program.opts().home ?? defaultHome());
  localization.command('table').description('Print offline agent instructions for Studio LocalizationService.GameTranslations')
    .allowExcessArguments(false)
    .action(() => emit({ agentInstruction }, json(), agentInstruction));

  const deepseek = program.command('deepseek').description('DeepSeek translation settings');
  const auth = deepseek.command('auth').description('DeepSeek API key (DEEPSEEK_API_KEY overrides the saved key)');
  auth.command('set').option('--key-file <path>', 'Read the key from a file instead of prompting').action(async options => {
    let key: string;
    if (options.keyFile) {
      try { key = validateKey(await readFile(resolve(options.keyFile), 'utf8')); }
      catch (e) { if (e instanceof AppError) throw e; throw new AppError('ARGUMENT_ERROR', 'Cannot read the key file.'); }
    } else {
      if (!process.stdin.isTTY || !process.stdout.isTTY) throw new AppError('ARGUMENT_ERROR', 'Use --key-file when no interactive terminal is available.');
      key = validateKey(await password({ message: 'DeepSeek API Key', mask: '*' }));
    }
    const models = await new DeepSeekClient(key, { signal: signal }).models();
    const local = new LocalStore(home());
    await local.locked(() => new CredentialStore(local.home, deepseekCredential).set(key));
    emit({ storage: 'Windows DPAPI', models }, json(), `已保存 DeepSeek Key。可用模型：${models.join(', ')}`);
  });
  auth.command('clear').action(async () => {
    const local = new LocalStore(home());
    await local.locked(() => new CredentialStore(local.home, deepseekCredential).clear());
    emit({ cleared: true }, json(), '已删除保存的 DeepSeek Key。');
  });
  deepseek.command('models').description('List available DeepSeek models and the selected model').action(async () => {
    const client = new DeepSeekClient(await new CredentialStore(home(), deepseekCredential).get(), { signal: signal });
    const configured = (await readDeepSeekConfig(home())).model;
    const models = await client.models();
    let selected: string | null = null;
    try { selected = await client.resolveModel(configured); } catch { /* reported below */ }
    emit({ models, configured: configured ?? null, selected }, json(), `可用模型：${models.join(', ')}\n配置：${configured ?? '（未设置）'}\n已选择：${selected ?? '无可用模型'}`);
  });
  deepseek.command('config').description('Set the preferred model').option('--model <id>', 'Model ID from rbx deepseek models').action(async options => {
    const config = await readDeepSeekConfig(home());
    if (options.model !== undefined) config.model = String(options.model);
    await writeDeepSeekConfig(home(), config);
    emit(config, json(), `模型：${config.model ?? '（未设置，默认 deepseek-flash）'}`);
  });
}
