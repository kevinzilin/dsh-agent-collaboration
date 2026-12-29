import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown } from './markdown.mjs';

function render(source, language, clipboard) {
  class Node {
    children = [];
    constructor(localName, value = '') { Object.assign(this, { localName, value }); }
    append(child) { this.children.push(...(child.localName === 'fragment' ? child.children : [child])); }
    get firstChild() { return this.children[0]; }
    set textContent(value) { this.value = value; this.children = []; }
    get textContent() { return this.value + this.children.map(node => node.textContent).join(''); }
    addEventListener(event, listener) { this[event] = listener; }
    find(tag) { return [this, ...this.children.flatMap(node => node.find(tag))].filter(node => node.localName === tag); }
  }
  const root = new Node('div');
  root.ownerDocument = {
    createDocumentFragment: () => new Node('fragment'),
    createElement: tag => new Node(tag),
    createTextNode: value => new Node('#text', value),
    defaultView: { navigator: { clipboard } },
  };
  renderMarkdown(root, source, language);
  return root;
}

test('renders reply structure and preserves identifiers, line breaks and code literals', () => {
  const root = render('## 结论\n**通过** *检查* foo_bar_baz\n`**原文**`\n\n> 引用\n> 第二行\n---\n- A\n- B\n3. C');
  assert.deepEqual(root.children.map(n => n.localName), ['h2', 'p', 'blockquote', 'hr', 'ul', 'ol']);
  assert.equal(root.find('br').length, 2);
  assert.equal(root.find('strong')[0].textContent, '通过');
  assert.equal(root.find('em')[0].textContent, '检查');
  assert.equal(root.find('p')[0].textContent, '通过 检查 foo_bar_baz**原文**');
  assert.equal(root.find('ol')[0].start, 3);
  assert.equal(root.find('li').length, 3);
});

test('pipes in code and escaped pipes stay within aligned cells', () => {
  const root = render('| 项 | 示例 | 次数 |\n| :--- | :---: | ---: |\nA\\|B | `echo a | sort` | **2**\n\n结束');
  assert.equal(root.firstChild.className, 'gridbox');
  for (const tag of ['th', 'td']) assert.deepEqual(root.find(tag).map(n => n.className), ['align-left', 'align-center', 'align-right']);
  assert.deepEqual(root.find('td').map(n => n.textContent), ['A|B', 'echo a | sort', '2']);
  assert.equal(root.find('code').length, 1);
  assert.equal(root.find('p')[0].textContent, '结束');
});

test('HTML, images and links remain inert text', () => {
  const source = '<img src=x onerror=alert(1)> ![x](https://example.com/a) [click](javascript:alert(1)) </script>';
  const root = render(source);
  assert.equal(root.textContent, source);
  assert.deepEqual(root.firstChild.children.map(node => node.localName), ['#text']);
});

test('copy is user triggered, copies only literal code and reports unavailable clipboard', async () => {
  const copied = [];
  const source = '````sh\r\n  echo **x**\r\n```\r\n````';
  const root = render(source, 'en', { writeText: value => copied.push(value) });
  assert.deepEqual(copied, []);
  assert.deepEqual(root.firstChild.children.map(n => n.localName), ['code', 'button']);
  const button = root.find('button')[0];
  await button.click();
  assert.deepEqual(copied, ['  echo **x**\n```']);
  assert.equal(button.textContent, 'Copied');
  const denied = render('~~~\nopen fence').find('button')[0];
  await denied.click();
  assert.equal(denied.textContent, '复制失败');
});

test('source and DOM budgets preserve the full original reply', () => {
  for (const source of ['**x** '.repeat(5000), '# title\r\n' + 'x'.repeat(140000)]) {
    const root = render(source);
    assert.equal(root.firstChild.className, 'md-plain');
    assert.equal(root.textContent, source);
  }
});
