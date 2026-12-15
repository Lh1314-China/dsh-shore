/**
 * 配对链接二维码：用 MIT 的 qrcode-generator（vendor/qrcode-generator.cjs，Kazuhiko Arase）
 * 生成本地 SVG，不依赖外网接口、不把链接发给第三方。
 */
import fs from 'node:fs';
import path from 'node:path';
import qrcode from '../vendor/qrcode-generator.cjs';

export function makeQrSvg(text, { cellSize = 6, margin = 2 } = {}) {
  const qr = qrcode(0, 'M');
  qr.addData(String(text));
  qr.make();
  return qr.createSvgTag({ cellSize, margin, scalable: true });
}

/** 把最新配对链接的二维码写到 dataDir/pair-qr.svg，返回路径 */
export function writePairQr(dir, text) {
  const file = path.join(dir, 'pair-qr.svg');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, makeQrSvg(text), 'utf8');
  return file;
}
