import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractQuickUrl } from '../server/tunnel.js';
import { extractServeoUrl } from '../server/serveo-tunnel.js';

test('extractQuickUrl ignores api.trycloudflare.com in error text and finds the real URL', () => {
  const err = 'Post "https://api.trycloudflare.com/tunnel": read tcp [2409:...]:1080->[2606:...]:443: wsarecv';
  assert.equal(extractQuickUrl(err), '');
  // 报错在前、真地址在后：也要挑出真的那个
  const mixed = `${err}\nINF |  https://hwy-southampton-governing-plans.trycloudflare.com  |`;
  assert.equal(extractQuickUrl(mixed), 'https://hwy-southampton-governing-plans.trycloudflare.com');
  assert.equal(extractQuickUrl('nothing'), '');
});

test('extractServeoUrl handles ANSI colour codes and ignores console links', () => {
  const out = '\u001b[32mForwarding HTTP traffic from https://f52482e5bf1bb520-223-104-54-112.serveousercontent.com\r\n\u001b[0m\u001b[33mTip: https://console.serveo.net/settings?n=1\u001b[0m';
  assert.equal(extractServeoUrl(out), 'https://f52482e5bf1bb520-223-104-54-112.serveousercontent.com');
  assert.equal(extractServeoUrl('nothing here'), '');
});
