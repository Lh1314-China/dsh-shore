/**
 * 追加式日志：重载不清空；单文件超过 2MiB 轮转到 shore.log.1。
 * 旧插件在重载时清空 debug.log，丢过 19:59–20:14 的排障证据，这里固定改掉。
 */
import fs from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 2 * 1024 * 1024;

export function createLog({ dir, debug = false, logger = null }) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'shore.log');
  let size = 0;
  try { size = fs.statSync(file).size; } catch { size = 0; }

  function write(level, msg) {
    const line = `[${new Date().toISOString()}] ${level} ${msg}\n`;
    try {
      fs.appendFileSync(file, line, 'utf8');
      size += Buffer.byteLength(line);
      if (size > MAX_BYTES) {
        try {
          fs.renameSync(file, `${file}.1`);
          size = 0;
        } catch { /* ignore */ }
      }
    } catch { /* 日志失败不能拖垮服务 */ }
  }

  return {
    file,
    info(msg) {
      write('INFO', msg);
      try { logger?.info?.(`[shore] ${msg}`); } catch { /* ignore */ }
    },
    debug(msg) {
      if (debug) write('DEBUG', msg);
    },
    error(msg) {
      write('ERROR', msg);
      try { logger?.warn?.(`[shore] ${msg}`); } catch { /* ignore */ }
    },
  };
}
