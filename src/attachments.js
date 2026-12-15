/**
 * 附件读取（只读）：DSH 附件库是内容寻址 objects/<前2位>/<sha256>。
 * H5 的缩略图接口只放行图片魔数 + 大小上限，避免把其它会话的非图片附件也顺出来。
 */
import fs from 'node:fs';
import path from 'node:path';

export const ATTACHMENT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export function sniffImageType(buf) {
  if (!buf || buf.length < 4) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 6 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf.length >= 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
  return '';
}

export function createAttachmentReader({ root, maxBytes = ATTACHMENT_IMAGE_MAX_BYTES }) {
  return function readAttachment(attachmentId) {
    const m = /^sha256:([0-9a-f]{64})$/.exec(String(attachmentId || ''));
    if (!m) return null;
    const hex = m[1];
    const file = path.join(root, hex.slice(0, 2), hex);
    let fd;
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) return null;
      if (st.size > maxBytes) return { tooLarge: true };
      fd = fs.openSync(file, 'r');
      const head = Buffer.alloc(Math.min(16, st.size));
      fs.readSync(fd, head, 0, head.length, 0);
      const mediaType = sniffImageType(head);
      if (!mediaType) return null; // 非图片一律当不存在
      const data = fs.readFileSync(file);
      return { data, bytes: data.length, mediaType };
    } catch { return null; }
    finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } } }
  };
}
