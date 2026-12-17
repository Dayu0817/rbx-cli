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
        if (confirm('删除此分组并保留其中的素材？')) act('group delete', name);
      },
    ],
  ]);
}
function trackMenu(e, t) {
  const items = [];
  for (const g of library.groups) {
    const inside = t.groups.includes(g);
    items.push([(inside ? '移出 · ' : '加入 · ') + g, () => act(inside ? 'group remove' : 'group add', g, t.id)]);
  }
  items.push(
    ['清理缓存', () => act('cache clear', t.id)],
    [
      '移除素材',
      () => {
        if (confirm('从所有分组移除此素材？')) act('remove', t.id);
      },
    ],
  );
  menu(e, items);
}
function reveal(id) {
  $('t' + id)?.scrollIntoView({ block: 'nearest' });
}
const pages = new Map();
bridge.addEventListener('message', ({ data }) => {
  if (data.page) {
    pages.set(data.page.group, data.page);
    render();
  }
  if (data.page || data.error) document.querySelector('form button').disabled = false;
});
const zoom = $('zoom');
zoom.onclick = () => zoom.close();
function render() {
  const { tracks, group, selected, groups, volume, loop } = library;
  const visible = tracks.filter((t) => !group || t.groups.includes(group));
  $('heading').textContent = group || '全部素材';
  $('count').textContent = visible.length + ' 项';
  $('views').replaceChildren();
  $('groups').replaceChildren();
  function tab(svg, text, count, active, fn) {
    const b = button(text, fn, active ? 'active' : '', svg);
    b.append(node('span', text), node('small', count));
    return b;
  }
  $('views').append(tab('all', '全部素材', tracks.length, !group, () => act('show', 'all')));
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
  const grid = node('div', '', 'grid');
  const imageOnly = visible.length > 0 && visible.every((t) => t.kind === 'image');
  document.querySelector('.labels').hidden = imageOnly;
  $('nextPage').hidden = !pages.get(group)?.token;
  $('nextPage').onclick = () => {
    const page = pages.get(group);
    $('nextPage').hidden = true;
    act('search', page.query, page.type, page.token);
  };
  rows.append(grid);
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
    const name = node('div', t.name || t.id, 'name');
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
    if (t.kind === 'image') {
      const card = node('div', '', 'card');
      card.oncontextmenu = row.oncontextmenu;
      if (ready) {
        const img = node('img');
        img.loading = 'lazy';
        img.alt = t.name || t.id;
        img.src = 'https://cache.example/' + t.id;
        img.onclick = () => {
          zoom.querySelector('img').src = img.src;
          zoom.showModal();
        };
        card.append(img);
      } else card.append(button(state, play, 'warn'));
      card.append(name, copy);
      grid.append(card);
      continue;
    }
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
      button('•••', (e) => trackMenu(e, t)),
    );
    rows.append(row);
  }
  if (!visible.length) rows.append(node('div', '搜索音频、图片或导入素材 ID', 'empty'));
  const list = $('tracks');
  const top = list.dataset.group === group ? list.scrollTop : 0;
  list.dataset.group = group;
  list.replaceChildren(rows);
  list.scrollTop = top;
  const track = tracks.find((t) => t.id === (current?.id || selected));
  $('title').textContent = track?.name || track?.id || '选择音效试听';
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
  if (confirm('缓存占用 ' + mb.toFixed(2) + ' MB。清理所有缓存并保留素材？')) act('cache clear');
};
$('kind').onchange = () => {
  const ids = $('kind').value === 'ids';
  $('ids').placeholder = ids ? '粘贴素材 ID' : '搜索工具箱';
  document.querySelector('form button').textContent = ids ? '添加' : '搜索';
  $('ids').maxLength = ids ? 10000 : 100;
};
document.querySelector('form').onsubmit = (e) => {
  e.preventDefault();
  if ($('kind').value !== 'ids') {
    const query = $('ids').value.trim();
    if (!query) return;
    document.querySelector('form button').disabled = true;
    act('search', query, $('kind').value);
    return;
  }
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
