'use strict';
const paths = {
  folder: 'M2 6q0-2 2-2h6l2 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2Z',
  all: 'M2 7l10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5',
  star: 'M12 2l3 6.6 7 .9-5.2 5 1.4 7L12 18l-6.2 3.5 1.4-7L2 9.5l7-.9Z',
  copy: 'M9 3h11v14H9ZM5 7H4v14h11v-1',
  loop: 'M4 12V9a3 3 0 013-3h13l-3-3m3 3-3 3m3 3v3a3 3 0 01-3 3H4l3 3m-3-3 3-3m4-4 1-1v4',
  speaker: 'M3 9h4l5-5v16l-5-5H3Zm13-1a6 6 0 010 8m3-11a10 10 0 010 14',
  play: 'M6 3l14 9-14 9Z',
  pause: 'M5 4h4v16H5ZM15 4h4v16h-4Z',
  prev: 'M19 4L7 12l12 8ZM4 4h2v16H4Z',
  next: 'M5 4l12 8-12 8ZM18 4h2v16h-2Z',
};
function icon(key, size = 19) {
  const fill = ['play', 'pause', 'prev', 'next'].includes(key);
  return (
    '<svg width="' +
    size +
    '" height="' +
    size +
    '" viewBox="0 0 24 24" fill="' +
    (fill ? 'currentColor' : 'none') +
    '" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"><path d="' +
    paths[key] +
    '"/></svg>'
  );
}
const node = (tag, text = '', cls = '') => {
  const n = document.createElement(tag);
  n.textContent = text;
  n.className = cls;
  return n;
};
function button(title, click, cls = '', svg) {
  const b = node('button', svg ? '' : title, cls);
  b.title = title;
  if (svg) b.innerHTML = icon(svg, 16);
  b.onclick = (e) => {
    e.stopPropagation();
    $('menu').hidden = true;
    click(e);
  };
  return b;
}
let timer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(timer);
  timer = setTimeout(() => ($('toast').hidden = true), 3000);
}
function menu(e, items) {
  const m = $('menu');
  m.replaceChildren();
  for (const [title, fn] of items) m.append(button(title, fn));
  m.hidden = false;
  m.style.left = Math.max(0, Math.min(e.clientX, innerWidth - m.offsetWidth - 10)) + 'px';
  m.style.top = Math.max(0, Math.min(e.clientY, innerHeight - m.offsetHeight - 10)) + 'px';
}
document.addEventListener('pointerdown', (e) => {
  if (!$('menu').contains(e.target)) $('menu').hidden = true;
});
function groupMenu(e, name) {
  menu(e, [
    [
      '重命名分组',
      () => {
        const v = prompt('分组名称', name);
        if (v && v !== name) act('group rename', name, v);
      },
    ],
    [
      '删除分组',
      () => {
        if (confirm('删除此分组并保留其中的音效？')) act('group delete', name);
      },
    ],
  ]);
}
function trackMenu(e, t) {
  const items = [
    [
      '设置别名',
      () => {
        const v = prompt('设置别名，留空恢复原名', t.alias);
        if (v !== null) act('rename', t.id, v);
      },
    ],
    ['选中此音效', () => act('select', t.id)],
  ];
  for (const g of library.groups) {
    const inside = t.groups.includes(g);
    items.push([(inside ? '移出 · ' : '加入 · ') + g, () => act(inside ? 'group remove' : 'group add', g, t.id)]);
  }
  items.push(
    ['清理缓存', () => act('cache clear', t.id)],
    [
      '从音效库删除',
      () => {
        if (confirm('从所有分组和音效库删除此音效？')) act('remove', t.id);
      },
    ],
  );
  menu(e, items);
}
function reveal(id) {
  $('t' + id)?.scrollIntoView({ block: 'nearest' });
}
function render() {
  const { tracks, group, favorites, selected, groups, volume, loop } = library;
  const visible = tracks.filter((t) => (!favorites || t.favorite) && (!group || t.groups.includes(group)));
  $('heading').textContent = group || (favorites ? '收藏' : '全部音效');
  $('count').textContent = visible.length + ' 个音效';
  $('views').replaceChildren();
  $('groups').replaceChildren();
  function tab(svg, text, count, active, fn) {
    const b = button(text, fn, active ? 'active' : '', svg);
    b.append(node('span', text), node('small', count));
    return b;
  }
  $('views').append(
    tab('all', '全部音效', tracks.length, !group && !favorites, () => act('show', 'all')),
    tab('star', '收藏', tracks.filter((t) => t.favorite).length, favorites, () => act('show', 'favorites')),
  );
  for (const name of groups) {
    const b = tab('folder', name, tracks.filter((t) => t.groups.includes(name)).length, group === name, () =>
      act('group show', name),
    );
    b.oncontextmenu = (e) => {
      e.preventDefault();
      groupMenu(e, name);
    };
    $('groups').append(b);
  }
  const rows = document.createDocumentFragment();
  for (const t of visible) {
    const row = node('div', '', 'row' + (selected === t.id ? ' chosen' : ''));
    row.id = 't' + t.id;
    const active = playing && current.id === t.id,
      ready = t.state === 'ready';
    const play = () => (ready ? act('play', t.id) : act('retry', t.id));
    row.onclick = play;
    row.oncontextmenu = (e) => {
      e.preventDefault();
      trackMenu(e, t);
    };
    const name = node('div', t.alias || t.name || t.id, 'name');
    if (t.alias && t.name) name.append(node('em', t.name));
    name.title = t.name;
    const copy = button(
      '复制 ID',
      async () => {
        await navigator.clipboard.writeText(t.id);
        toast('已复制 ' + t.id);
      },
      'copy',
      'copy',
    );
    copy.prepend(t.id);
    const state =
      t.state === 'failed'
        ? t.error === 'FORBIDDEN'
          ? '无访问权限'
          : '重试'
        : t.state === 'uncached'
          ? '下载'
          : '加载中';
    const duration = ready
      ? node('span', t.duration ? t.duration.toFixed(2) + ' s' : '…')
      : button(state, play, 'warn');
    duration.title = t.error || '';
    row.append(
      button(
        active ? '暂停' : '播放',
        () => (active ? act('pause') : play()),
        'round' + (active ? ' primary' : ''),
        active ? 'pause' : 'play',
      ),
      name,
      copy,
      duration,
      button(
        t.favorite ? '★' : '☆',
        () => act(t.favorite ? 'favorite remove' : 'favorite add', t.id),
        'star' + (t.favorite ? ' gold' : ''),
      ),
      button('•••', (e) => trackMenu(e, t)),
    );
    rows.append(row);
  }
  if (!visible.length)
    rows.append(node('div', favorites ? '点击星标收藏喜欢的音效' : '粘贴素材 ID 或通过 Agent 导入音效', 'empty'));
  $('tracks').replaceChildren(rows);
  const track = tracks.find((t) => t.id === (current?.id || selected));
  $('title').textContent = track?.alias || track?.name || track?.id || '选择音效试听';
  $('toggle').innerHTML = icon(playing ? 'pause' : 'play', 21);
  $('toggle').title = playing ? '暂停' : '播放';
  $('loop').className = loop ? 'mint' : '';
  if (!$('volume').matches(':active')) $('volume').value = volume;
}
$('create').onclick = () => {
  const v = prompt('新建分组');
  if (v) act('group create', v);
};
$('more').onclick = (e) =>
  library.group
    ? groupMenu(e, library.group)
    : menu(e, [
        ['新建分组', $('create').onclick],
        ['重试失败项', () => post({ op: 'retry', args: [], failed: true })],
      ]);
$('cache').onclick = () => {
  const mb = library.tracks.reduce((n, t) => n + (t.bytes || 0), 0) / 1048576;
  if (confirm('缓存占用 ' + mb.toFixed(2) + ' MB。清理所有缓存并保留音效库？')) act('cache clear');
};
document.querySelector('form').onsubmit = (e) => {
  e.preventDefault();
  post({ op: 'preview', args: [$('ids').value], group: library.group || undefined });
  $('ids').value = '';
};
for (const op of ['prev', 'next', 'stop']) $(op).onclick = () => act(op);
for (const key of ['prev', 'next', 'speaker', 'loop']) $(key).innerHTML = icon(key, 21);
$('loop').append('单曲循环');
$('loop').onclick = () => act('loop', library.loop ? 'off' : 'on');
$('volume').onchange = (e) => act('volume', e.target.value);
$('volume').oninput = (e) => (gain.gain.value = e.target.value / 100);
$('toggle').onclick = () =>
  current ? act(playing ? 'pause' : 'resume') : library.selected ? act('play', library.selected) : act('next');
document.onkeydown = (e) => {
  if (e.key === 'Escape') $('menu').hidden = true;
  if (e.code === 'Space' && e.target.tagName !== 'INPUT') {
    e.preventDefault();
    if (!e.repeat) $('toggle').click();
  }
};
post({ ready: true });
