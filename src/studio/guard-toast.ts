import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { win32 } from 'node:path';
import type { GuardWindow } from './guard-model.js';

export function guardToastText(closed: GuardWindow[]) {
  const labels = closed.filter(w => !w.internal).map(w => {
    const label = w.file ? win32.basename(w.file) : w.placeId ? 'Place ' + w.placeId : 'Studio';
    const chars = Array.from(label.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, ' '));
    return chars.length > 34 ? chars.slice(0, 33).join('') + '…' : chars.join('');
  });
  if (!labels.length) return;
  const title = labels.length === 1 ? labels[0]! : labels.length + ' 个 Studio 项目';
  return { title, body: '官方版已关闭，正在切换至 Internal' };
}

export async function showGuardToast(message: { title: string; body: string }) {
  const exe = fileURLToPath(new URL('./GuardToast.exe', import.meta.url));
  return new Promise<void>((resolve, reject) => {
    const child = execFile(exe, [], { timeout: 10000 }, error => error ? reject(error) : resolve());
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(message));
  });
}
