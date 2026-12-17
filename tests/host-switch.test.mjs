// 0.13.3 Phase H：多主机切换（轻量版）纯函数 + 源码接线
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  normalizeHostUrl, normalizeHosts, addHost, removeHost,
  encodeHostsForTransfer, decodeHostsForTransfer,
} from '../public/ui-logic.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

test('normalizeHostUrl：http/https、去尾斜杠、丢 query/hash、保留路径、拒绝非法/账号密码/空', () => {
  assert.deepEqual(normalizeHostUrl('https://host.example/'), { ok: true, url: 'https://host.example' });
  assert.deepEqual(normalizeHostUrl('  https://host.example///  '), { ok: true, url: 'https://host.example' });
  assert.deepEqual(normalizeHostUrl('http://100.64.0.1:8795'), { ok: true, url: 'http://100.64.0.1:8795' });
  assert.deepEqual(normalizeHostUrl('https://host.example/shore/'), { ok: true, url: 'https://host.example/shore' });
  assert.deepEqual(normalizeHostUrl('https://host.example/shore/?x=1#frag'), { ok: true, url: 'https://host.example/shore' });
  assert.deepEqual(normalizeHostUrl('https://host.example/?a=b#c'), { ok: true, url: 'https://host.example' });
  assert.deepEqual(normalizeHostUrl('https://host.example/app/sub?q=1'), { ok: true, url: 'https://host.example/app/sub' });
  assert.deepEqual(normalizeHostUrl('HTTP://Host.Example:80/'), { ok: true, url: 'http://host.example' });
  for (const bad of ['', '   ', null, undefined, 123, 'host.example', 'javascript:alert(1)', 'ftp://host.example', 'file:///etc/passwd', 'https://user:pass@host.example', 'https://user@host.example', 'http://', 'https://host.example/' + 'a'.repeat(2100)]) {
    const r = normalizeHostUrl(bad);
    assert.equal(r.ok, false, `应拒绝 ${JSON.stringify(bad)}`);
    assert.equal(typeof r.reason, 'string');
    assert.ok(r.reason.length > 0);
  }
});

test('normalizeHosts：丢弃非法项、按 url 去重、默认名/截断 40 字、最多 20 台、不改入参', () => {
  const input = [
    { name: '  电脑  ', url: 'https://a.example/' },
    { name: '重复', url: 'https://a.example/?x=1' },
    { name: '', url: 'http://100.64.0.2:8795' },
    { name: 'javascript', url: 'javascript:alert(1)' },
    { name: '坏账号', url: 'https://u:p@b.example' },
    null,
    'string-item',
    { name: 'x'.repeat(60), url: 'https://c.example/path/' },
  ];
  const snapshot = JSON.stringify(input);
  const out = normalizeHosts(input);
  assert.deepEqual(out, [
    { name: '电脑', url: 'https://a.example' },
    { name: '主机', url: 'http://100.64.0.2:8795' },
    { name: 'x'.repeat(40), url: 'https://c.example/path' },
  ]);
  assert.equal(JSON.stringify(input), snapshot, '不得修改入参');
  assert.deepEqual(normalizeHosts(null), []);
  assert.deepEqual(normalizeHosts('nope'), []);
  // 最多 20 台
  const many = [];
  for (let i = 0; i < 30; i += 1) many.push({ name: 'h' + i, url: `https://h${i}.example` });
  const capped = normalizeHosts(many);
  assert.equal(capped.length, 20);
  assert.equal(capped[0].url, 'https://h0.example');
  assert.equal(capped[19].url, 'https://h19.example');
});

test('addHost / removeHost：校验、去重更新名字、上限、不改入参', () => {
  const base = [{ name: 'A', url: 'https://a.example' }];
  const snapshot = JSON.stringify(base);
  const r1 = addHost(base, 'B', 'https://b.example/');
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.hosts, [
    { name: 'A', url: 'https://a.example' },
    { name: 'B', url: 'https://b.example' },
  ]);
  assert.equal(JSON.stringify(base), snapshot, 'addHost 不改入参');
  // 同 url 更新名字（去重）
  const r2 = addHost(r1.hosts, '新名字', 'https://b.example?x=1');
  assert.equal(r2.ok, true);
  assert.equal(r2.hosts.length, 2);
  assert.equal(r2.hosts[1].name, '新名字');
  // 空名字默认「主机」
  const r3 = addHost([], '', 'http://100.64.0.3:8795');
  assert.equal(r3.ok, true);
  assert.deepEqual(r3.hosts, [{ name: '主机', url: 'http://100.64.0.3:8795' }]);
  // 非法 url
  const bad = addHost(base, 'X', 'ftp://x.example');
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /http/);
  assert.equal(addHost(base, 'X', '').ok, false);
  assert.equal(addHost(base, 'X', 'https://u:p@x.example').ok, false);
  // 上限 20：第 21 台拒绝；更新已有不受限
  const twenty = [];
  for (let i = 0; i < 20; i += 1) twenty.push({ name: 'h' + i, url: `https://h${i}.example` });
  assert.equal(addHost(twenty, 'extra', 'https://extra.example').ok, false);
  assert.equal(addHost(twenty, 'renamed', 'https://h5.example').ok, true);
  // removeHost
  const removed = removeHost(r1.hosts, 'https://a.example/');
  assert.deepEqual(removed, [{ name: 'B', url: 'https://b.example' }]);
  assert.equal(r1.hosts.length, 2, 'removeHost 不改入参');
  assert.deepEqual(removeHost(r1.hosts, 'https://nope.example'), r1.hosts);
  assert.deepEqual(removeHost(null, 'https://a.example'), []);
});

test('encodeHostsForTransfer / decodeHostsForTransfer：往返（中文名/路径/特殊字符）、URL-safe、非法输入不抛', () => {
  const hosts = [
    { name: '家里的电脑 🖥', url: 'https://node.tail.example' },
    { name: 'a+b/c=d?e', url: 'http://100.64.0.9:8795/shore' },
  ];
  const enc = encodeHostsForTransfer(hosts);
  assert.match(enc, /^[A-Za-z0-9_-]+$/);
  assert.equal(enc.includes('+'), false);
  assert.equal(enc.includes('/'), false);
  assert.equal(enc.includes('='), false);
  const dec = decodeHostsForTransfer(enc);
  assert.equal(dec.ok, true);
  assert.deepEqual(dec.hosts, normalizeHosts(hosts));
  assert.equal(dec.hosts[0].name, '家里的电脑 🖥');
  // 额外字段不会带出（只保留 name/url）
  const out = decodeHostsForTransfer(encodeHostsForTransfer([{ name: 'n', url: 'https://x.example', extra: 'secret' }]));
  assert.deepEqual(out.hosts, [{ name: 'n', url: 'https://x.example' }]);
  // 空数组往返
  assert.deepEqual(decodeHostsForTransfer(encodeHostsForTransfer([])), { ok: true, hosts: [] });
  // 非法输入：不抛、ok:false
  for (const bad of ['', null, undefined, 123, '!!!', 'a', 'abcde', 'A'.repeat(5000), encodeHostsForTransfer(hosts).slice(0, 3), 'eyJub3QiOiJhcnJheSJ9']) {
    const r = decodeHostsForTransfer(bad);
    assert.equal(r.ok, false, `非法传输串应失败: ${JSON.stringify(String(bad).slice(0, 20))}`);
  }
});

test('源码接线：多主机切换（shore_hosts / #/hosts / 传输编解码 / 入口按钮 / replaceState / location.href）', () => {
  const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(app, /shore_hosts/);
  assert.match(app, /#\/hosts/);
  assert.match(app, /function mountHosts\(/);
  assert.match(app, /mountHosts\(\)/);
  assert.match(app, /encodeHostsForTransfer/);
  assert.match(app, /decodeHostsForTransfer/);
  assert.match(app, /🖥 主机/);
  assert.match(app, /history\.replaceState\(null, '', '#\/hosts'\)/);
  assert.match(app, /location\.href = target\.url \+ '\/#\/hosts\?h=' \+ enc/);
  assert.match(app, /window\.prompt/);
  assert.match(app, /window\.confirm/);
  assert.match(app, /readHosts\(/);
  assert.match(app, /saveHosts\(/);
  const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
  assert.match(css, /\.hosts-body/);
  assert.match(css, /\.hosts-row/);
  assert.match(css, /\.hosts-add/);
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(html, /\?v=20261217-1600/);
});
