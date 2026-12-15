// 0.7.0 Phase B：Markdown 纯数据解析器 + 文件页纯函数
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMarkdown, parseInline } from '../public/markdown.js';
import { formatSize, joinRelPath, parentRelPath } from '../public/ui-logic.js';

test('空输入返回空块数组', () => {
  assert.deepEqual(parseMarkdown(''), []);
  assert.deepEqual(parseMarkdown('   \n\n'), []);
  assert.deepEqual(parseMarkdown(null), []);
});

test('围栏代码块（含语言；原样保留；未闭合吃到结尾）', () => {
  const md = '前\n```js\nconst a = "<script>";\n  x++;\n```\n后';
  const blocks = parseMarkdown(md);
  const code = blocks.find((b) => b.type === 'code');
  assert.deepEqual(code, { type: 'code', lang: 'js', text: 'const a = "<script>";\n  x++;' });
  assert.equal(blocks[0].type, 'paragraph');
  assert.equal(blocks.at(-1).text, '后');

  const unclosed = parseMarkdown('```\nline1\nline2');
  assert.deepEqual(unclosed, [{ type: 'code', lang: '', text: 'line1\nline2' }]);
});

test('标题 # ~ ###', () => {
  const blocks = parseMarkdown('# 一级\n## 二级\n### 三级\n正文');
  assert.deepEqual(blocks.slice(0, 3), [
    { type: 'heading', level: 1, text: '一级' },
    { type: 'heading', level: 2, text: '二级' },
    { type: 'heading', level: 3, text: '三级' },
  ]);
  assert.equal(blocks[3].type, 'paragraph');
  assert.equal(blocks[3].text, '正文');
});

test('无序/有序列表', () => {
  const blocks = parseMarkdown('- a\n* b\n\n1. one\n2. two');
  assert.deepEqual(blocks[0], { type: 'list', ordered: false, items: ['a', 'b'] });
  assert.deepEqual(blocks[1], { type: 'list', ordered: true, items: ['one', 'two'] });
});

test('引用与段落保留换行', () => {
  const blocks = parseMarkdown('> 引用一\n> 引用二\n\n段落一\n段落二');
  assert.deepEqual(blocks[0], { type: 'quote', text: '引用一\n引用二' });
  assert.deepEqual(blocks[1], { type: 'paragraph', text: '段落一\n段落二' });
});

test('行内：code / bold / http(s) 链接', () => {
  const spans = parseInline('看 `code` 和 **粗体** 以及 [链接](https://example.com/a?b=1)');
  const code = spans.find((s) => s.type === 'code');
  assert.equal(code.text, 'code');
  const strong = spans.find((s) => s.type === 'strong');
  assert.equal(strong.text, '粗体');
  const link = spans.find((s) => s.type === 'link');
  assert.equal(link.text, '链接');
  assert.equal(link.href, 'https://example.com/a?b=1');
});

test('危险链接降级为普通文本（javascript:/data: 不产生 link span）', () => {
  for (const md of ['[x](javascript:alert(1))', '[x](data:text/html,<script>alert(1)</script>)', '[x](javascript:alert(1)) tail']) {
    const spans = parseInline(md);
    assert.equal(spans.some((s) => s.type === 'link'), false, `不应生成链接：${md}`);
    const joined = spans.map((s) => s.text).join('');
    assert.ok(joined.includes('javascript:') || joined.includes('data:'));
    assert.ok(joined.includes('[x]'));
  }
});

test('原始 HTML 注入样本只作为字面文本保留；不生成 HTML', () => {
  const sample = '<script>alert(1)</script>\n<img src=x onerror=alert(1)>\n**a<b**';
  const blocks = parseMarkdown(sample);
  assert.equal(blocks.some((b) => b.type === 'code'), false);
  assert.equal(blocks[0].type, 'paragraph');
  assert.ok(blocks[0].text.includes('<script>alert(1)</script>'));
  assert.ok(blocks[0].text.includes('<img src=x onerror=alert(1)>'));
  // 全部输出是纯数据对象（无 html 字段/类型）
  const json = JSON.stringify(blocks);
  assert.equal(JSON.parse(json)[0].text, blocks[0].text);
  const inline = parseInline(blocks[0].text);
  assert.equal(inline.some((s) => s.type === 'link'), false);
  const strong = parseInline('**a<b**').find((s) => s.type === 'strong');
  assert.equal(strong.text, 'a<b');
  // 若被渲染为字符串，它不应包含任何由 parser 生成的标签
  assert.equal(blocks.some((b) => typeof b.html !== 'undefined'), false);
});

test('文件页纯函数：formatSize / joinRelPath / parentRelPath', () => {
  assert.equal(formatSize(0), '0 B');
  assert.equal(formatSize(512), '512 B');
  assert.equal(formatSize(1024), '1 KB');
  assert.equal(formatSize(1536), '1.5 KB');
  assert.equal(formatSize(1024 * 1024), '1 MB');
  assert.equal(formatSize(5 * 1024 * 1024 + 512 * 1024), '5.5 MB');
  assert.equal(formatSize('bad'), '');
  assert.equal(joinRelPath('', 'a'), 'a');
  assert.equal(joinRelPath('a', 'b'), 'a/b');
  assert.equal(joinRelPath('a/b', 'c.txt'), 'a/b/c.txt');
  assert.equal(parentRelPath(''), null);
  assert.equal(parentRelPath('a'), '');
  assert.equal(parentRelPath('a/b/c'), 'a/b');
});
