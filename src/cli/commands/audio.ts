import type { Command } from 'commander';
import type { LocalStore } from '../../storage/store.js';
import type { CommandContext } from '../context.js';
import { audioRequest } from '../../audio/client.js';

export function registerAudio(program: Command, context: CommandContext, store: () => LocalStore) {
  const audio = program.command('audio').description('Windows audio preview library and playback controls');
  function commands(parent: Command, prefix: string, specs: Record<string, string>) {
    for (const [spec, description] of Object.entries(specs)) {
      const cmd = parent.command(spec).description(description);
      const op = prefix + cmd.name();
      if (['preview', 'list', 'favorite list', 'retry'].includes(op))
        cmd.option('--group <name>', 'Limit to group (created on preview)');
      if (op === 'retry') cmd.option('--failed', 'Retry failed downloads only');
      cmd.action(async () => {
        context.output(await audioRequest(store().home, { ...cmd.opts(), op, args: cmd.args }));
      });
    }
  }
  commands(audio, '', {
    open: 'Open or focus the player',
    close: 'Close and exit',
    status: 'Read window, selection, playback and downloads',
    'preview <ids...>': 'Import audio IDs and start background downloads',
    list: 'List audio tracks',
    'get <id>': 'Inspect track',
    'rename <id> [alias]': 'Set alias or omit to reset',
    'remove <ids...>': 'Remove tracks and cached files',
    'retry [ids...]': 'Download missing audio',
    'select <id>': 'Reveal without playing',
    'show <all-or-favorites>': 'Show all or favorites',
    'play <id>': 'Play from beginning',
    pause: 'Pause playback',
    resume: 'Resume playback',
    stop: 'Stop playback',
    next: 'Next available track',
    prev: 'Previous available track',
    'seek <seconds>': 'Seek in seconds',
    'volume <percent>': 'Set volume 0–100',
    'loop <mode>': 'Repeat one (on/off)',
  });
  commands(audio.command('group').description('Manage groups'), 'group ', {
    list: 'List groups',
    'create <name>': 'Create group',
    'rename <name> <newName>': 'Rename group',
    'delete <name>': 'Delete group but keep audio',
    'add <name> <ids...>': 'Add existing tracks',
    'remove <name> <ids...>': 'Remove membership only',
    'show <name>': 'Switch to group',
  });
  commands(audio.command('favorite').description('Global favorites'), 'favorite ', {
    list: 'List favorites',
    'add <ids...>': 'Star tracks',
    'remove <ids...>': 'Unstar tracks',
  });
  commands(audio.command('cache').description('Local audio files'), 'cache ', {
    status: 'Report size and count',
    'clear [ids...]': 'Clear selected or all cached files, retaining library',
  });
}
