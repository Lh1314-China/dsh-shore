import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeQrSvg, writePairQr } from '../src/qr.js';

test('makeQrSvg returns a self-contained SVG', () => {
  const svg = makeQrSvg('https://example.com/?code=abc');
  assert.match(svg, /^<svg /);
  assert.match(svg, /viewBox=/);
  assert.match(svg, /<\/svg>/);
  assert.ok(svg.length > 200);
  // 同一个输入两次结果一致
  assert.equal(makeQrSvg('https://example.com/?code=abc'), svg);
  // 不同输入结果不同
  assert.notEqual(makeQrSvg('https://example.com/?code=xyz'), svg);
});

test('writePairQr writes pair-qr.svg into the data dir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shore-qr-'));
  const file = writePairQr(dir, 'https://example.com/?code=abc');
  assert.equal(file, path.join(dir, 'pair-qr.svg'));
  assert.match(fs.readFileSync(file, 'utf8'), /^<svg /);
  fs.rmSync(dir, { recursive: true, force: true });
});
