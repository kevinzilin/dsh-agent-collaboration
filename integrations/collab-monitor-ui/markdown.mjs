/** Render public text in an empty container. No HTML parsing, URLs or external resources. */
export function renderMarkdown(container, text, language = 'zh', breaks = []) {
  const doc = container.ownerDocument;
  const plain = () => {
    const node = doc.createElement('div');
    node.className = 'md-plain';
    const parts = [];
    let start = 0;
    for (const {offset} of breaks) {
      if (offset >= text.length) break;
      parts.push(text.slice(start, offset));
      start = offset;
    }
    parts.push(text.slice(start));
    node.textContent = parts.join('\n\n');
    container.append(node);
  };
  if (text.length > 131072) return plain();

  // Bound both markup density and source length. Discard partial formatting on overflow.
  const fragment = doc.createDocumentFragment();
  const overflow = Symbol();
  let remaining = 4096;
  function add(parent, tag, content) {
    if (--remaining < 0) throw overflow;
    const node = tag ? doc.createElement(tag) : doc.createTextNode(content);
    if (tag && content !== undefined) node.textContent = content;
    parent.append(node);
    return node;
  }

  function inline(parent, source) {
    const tokens = /`[^`]+`|\\[|*_`]|\*\*[^*]+\*\*|\*[^*]+\*|(?<!\w)(?:__[^_]+__|_[^_]+_)(?!\w)/g;
    let offset = 0;
    for (const match of source.matchAll(tokens)) {
      if (offset < match.index) add(parent, null, source.slice(offset, match.index));
      const token = match[0];
      if (token[0] === '`') add(parent, 'code', token.slice(1, -1));
      else if (token[0] === '\\') add(parent, null, token[1]);
      else {
        const width = token[0] === token[1] ? 2 : 1;
        inline(add(parent, width === 2 ? 'strong' : 'em'), token.slice(width, -width));
      }
      offset = match.index + token.length;
    }
    if (offset < source.length) add(parent, null, source.slice(offset));
  }

  function codeBlock(value) {
    const pre = add(fragment, 'pre');
    add(pre, 'code', value);
    const en = language === 'en';
    const button = add(pre, 'button', en ? 'Copy' : '复制');
    button.type = 'button';
    button.className = 'copy-code';
    button.addEventListener('click', async () => {
      try {
        await doc.defaultView.navigator.clipboard.writeText(value);
        button.textContent = en ? 'Copied' : '已复制';
      } catch {
        button.textContent = en ? 'Copy failed' : '复制失败';
      }
    });
  }

  function cells(line) {
    const row = [];
    let start = 0;
    for (const match of line.matchAll(/`[^`]+`|\\\||\|/g)) {
      if (match[0] !== '|') continue;
      if (match.index) row.push(line.slice(start, match.index).trim());
      start = match.index + 1;
    }
    if (start < line.length) row.push(line.slice(start).trim());
    return row;
  }

  let lines, i;
  function table(header, separator) {
    const rules = cells(separator);
    if (!rules.length || !rules.every(cell => /^:?-+:?$/.test(cell))) return false;
    const titles = cells(header);
    if (rules.length !== titles.length) return false;
    const box = add(fragment, 'div');
    box.className = 'gridbox';
    const grid = add(box, 'table');
    function row(section, tag, values) {
      const tr = add(section, 'tr');
      for (const [index, rule] of rules.entries()) {
        const cell = add(tr, tag);
        if (rule.endsWith(':')) cell.className = rule.startsWith(':') ? 'align-center' : 'align-right';
        else if (rule.startsWith(':')) cell.className = 'align-left';
        inline(cell, values[index] ?? '');
      }
    }
    row(add(grid, 'thead'), 'th', titles);
    const body = add(grid, 'tbody');
    i++;
    while (i < lines.length && lines[i].includes('|')) {
      const values = cells(lines[i].trim());
      if (values.length > rules.length) break;
      row(body, 'td', values);
      i++;
    }
    return true;
  }

  let block;
  function group(tag) {
    if (block?.localName !== tag) block = add(fragment, tag);
    else if (tag === 'p' || tag === 'blockquote') add(block, 'br');
    return block;
  }
  function segment(source) {
    lines = source.split(/\r\n?|\n/);
    i = 0;
    block = null;
    while (i < lines.length) {
      const line = lines[i++].trim();
      const fence = /^(`{3,}|~{3,})/.exec(line);
      const heading = /^(#{1,6})\s+(.+)$/.exec(line);
      const list = /^(?:[-+*]|(\d{1,9})[.)])\s+(.+)$/.exec(line);
      if (!line) block = null;
      else if (fence) {
        block = null;
        const start = i;
        while (i < lines.length) {
          const candidate = lines[i].trim();
          if (candidate.startsWith(fence[1]) && /^(`+|~+)$/.test(candidate)) break;
          i++;
        }
        codeBlock(lines.slice(start, i).join('\n'));
        i++;
      } else if (heading) {
        block = null;
        inline(add(fragment, 'h' + heading[1].length), heading[2]);
      } else if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) {
        block = null;
        add(fragment, 'hr');
      } else if (list) {
        const items = group(list[1] ? 'ol' : 'ul');
        if (list[1] && !items.firstChild) items.start = Number(list[1]);
        inline(add(items, 'li'), list[2]);
      } else if (line.startsWith('>')) inline(group('blockquote'), line.slice(1).trimStart());
      else if (line.includes('|') && lines[i]?.includes('|') && table(line, lines[i].trim())) block = null;
      else inline(group('p'), line);
    }
  }
  try {
    // Each passage starts fresh Markdown, sharing one message-wide node budget.
    let start = 0;
    for (const {offset, count, commands} of breaks) {
      if (offset >= text.length) break;
      segment(text.slice(start, offset));
      start = offset;
      if (!count) continue;
      const label = language === 'en'
        ? count + (commands ? ' command' : ' tool call') + (count === 1 ? '' : 's')
        : commands ? '执行命令 · ' + count + ' 条' : '工具调用 · ' + count + ' 次';
      add(fragment, 'div', label).className = 'tool-break muted';
    }
    segment(text.slice(start));
    container.append(fragment);
  } catch (error) {
    if (error !== overflow) throw error;
    plain();
  }
}
