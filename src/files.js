/**
 * 工作区文件只读服务（0.7.0 Phase B）：
 *   - 只认传入的 roots（绝对目录），不暴露任何写入能力；
 *   - 所有路径都做词法 + realpath 双重越界检查（防 ../、绝对路径、盘符、symlink/junction 逃逸）；
 *   - 错误统一返回 { ok:false, status, error }，不抛给 HTTP 上层；日志不打印文件内容。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MIME_TABLE = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
};

export function mimeForName(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return MIME_TABLE[ext] || 'application/octet-stream';
}

function cmpName(a, b) {
  const x = String(a);
  const y = String(b);
  const xl = x.toLowerCase();
  const yl = y.toLowerCase();
  if (xl !== yl) return xl < yl ? -1 : 1;
  if (x === y) return 0;
  return x < y ? -1 : 1;
}

function err(status, error) {
  return { ok: false, status, error };
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return null; }
}

export function createFileService({ roots = [], log = { info() {}, debug() {}, error() {} }, maxFileBytes = 4 * 1024 * 1024, maxUploadBytes = 64 * 1024 * 1024, maxEntries = 500 } = {}) {
  const rawList = Array.isArray(roots) ? roots : [];
  const rootDefs = [];
  for (const r of rawList) {
    if (typeof r !== 'string') continue;
    const s = r.trim();
    if (!s) continue;
    if (!path.isAbsolute(s)) {
      try { log.info(`忽略非绝对 workspaceRoot：${s}`); } catch { /* ignore */ }
      continue;
    }
    const abs = path.resolve(s);
    rootDefs.push({ id: `r${rootDefs.length}`, name: path.basename(abs) || abs, abs });
  }

  const limitBytes = Number(maxFileBytes) > 0 ? Number(maxFileBytes) : 4 * 1024 * 1024;
  const limitUploadBytes = Number(maxUploadBytes) > 0 ? Math.floor(Number(maxUploadBytes)) : 64 * 1024 * 1024;
  const limitEntries = Number(maxEntries) > 0 ? Math.floor(Number(maxEntries)) : 500;
  const UPLOAD_CHUNK_SIZE = 2 * 1024 * 1024;
  const UPLOAD_SESSION_TTL_MS = 60 * 60 * 1000;
  // 0.13.4 Phase H3：孤儿 .part（不在活跃会话里）超过 10 分钟即清理，避免弱网中断留下垃圾
  const UPLOAD_STALE_PART_MS = 10 * 60 * 1000;
  const UPLOAD_MAX_SESSIONS = 16;
  const UPLOAD_MAX_SESSIONS_PER_DEVICE = 4;
  const uploadSessions = new Map();
  const caseInsensitive = process.platform === 'win32';

  function samePath(a, b) {
    const x = caseInsensitive ? a.toLowerCase() : a;
    const y = caseInsensitive ? b.toLowerCase() : b;
    return x === y;
  }

  function isInside(root, candidate) {
    const r = path.resolve(root);
    const c = path.resolve(candidate);
    if (samePath(r, c)) return true;
    const prefix = r.endsWith(path.sep) ? r : r + path.sep;
    const x = caseInsensitive ? c.toLowerCase() : c;
    const p = caseInsensitive ? prefix.toLowerCase() : prefix;
    return x.startsWith(p);
  }

  function rootById(rootId) {
    const id = String(rootId ?? '');
    return rootDefs.find((r) => r.id === id) || null;
  }

  function normalizeRel(relPath) {
    if (relPath === undefined || relPath === null) return { ok: true, segments: [] };
    if (typeof relPath !== 'string') return err(400, '路径参数不合法');
    const raw = relPath;
    if (raw.includes('\0')) return err(400, '非法路径：包含空字节');
    // 同时检查原串和解码后的串（HTTP 层已经解码一次，这里再防一次 %2e%2e / %5c）
    const candidates = [raw];
    const decoded = safeDecode(raw);
    if (decoded === null) return err(400, '非法路径：编码不合法');
    if (decoded !== raw) candidates.push(decoded);
    for (const cand of candidates) {
      if (cand.includes('\0')) return err(400, '非法路径：包含空字节');
      if (/^[A-Za-z]:/.test(cand)) return err(400, '非法路径：不允许盘符');
      if (cand.startsWith('/') || cand.startsWith('\\')) return err(400, '非法路径：不允许绝对路径');
      const norm = cand.replace(/\\/g, '/');
      const segs = norm.split('/');
      for (const seg of segs) {
        if (seg === '..') return err(400, '非法路径：不允许 ..');
        // 0.13.5 发布前审计 P2-5：读路径与写路径对齐——拒绝冒号（NTFS ADS）与 Windows 保留名
        if (seg.includes(':')) return err(400, '路径包含非法字符');
        if (/[\u0000-\u001f\u007f]/.test(seg)) return err(400, '路径包含控制字符');
        if (seg && seg !== '.') {
          const base = seg.split('.')[0].trim();
          if (RESERVED_NAME_RE.test(base)) return err(400, '文件名使用了系统保留名');
        }
      }
    }
    const norm = decoded.replace(/\\/g, '/');
    const segments = [];
    for (const seg of norm.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') return err(400, '非法路径：不允许 ..');
      if (seg.includes(':')) return err(400, '路径包含非法字符');
      if (/[\u0000-\u001f\u007f]/.test(seg)) return err(400, '路径包含控制字符');
      const base = seg.split('.')[0].trim();
      if (RESERVED_NAME_RE.test(base)) return err(400, '文件名使用了系统保留名');
      segments.push(seg);
    }
    return { ok: true, segments };
  }

  // 解析并校验 root + relPath → { root, rootReal, target, segments } 或错误对象
  function resolveInside(rootId, relPath) {
    const root = rootById(rootId);
    if (!root) return err(400, '未知的根目录');
    const rel = normalizeRel(relPath);
    if (!rel.ok) return rel;
    let rootReal;
    try {
      const st = fs.statSync(root.abs);
      if (!st.isDirectory()) return err(404, '根目录不存在或不是目录');
      rootReal = fs.realpathSync(root.abs);
    } catch {
      return err(404, '根目录不存在');
    }
    const lexical = path.resolve(root.abs, ...rel.segments);
    if (!isInside(root.abs, lexical)) return err(400, '非法路径：越出根目录');
    const target = path.resolve(rootReal, ...rel.segments);
    if (!isInside(rootReal, target)) return err(400, '非法路径：越出根目录');
    // 对存在的目标（包括中间符号链接）做 realpath 再查一次；
    // 目标不存在时退到最近的已存在祖先检查，真正的 404 交给后续 stat。
    let resolvedReal = null;
    try {
      let probe = target;
      while (true) {
        try {
          resolvedReal = fs.realpathSync(probe);
          break;
        } catch (e) {
          if (!e || e.code !== 'ENOENT') throw e;
          const parent = path.dirname(probe);
          if (parent === probe) throw e;
          probe = parent;
        }
      }
    } catch (e) {
      const code = e?.code;
      if (code === 'EACCES' || code === 'EPERM') return err(403, '没有权限访问该路径');
      return err(404, '路径不存在');
    }
    if (!resolvedReal || !isInside(rootReal, resolvedReal)) return err(400, '非法路径：越出根目录');
    const relPosix = rel.segments.join('/');
    return { ok: true, root, rootReal, target, realTarget: target, segments: rel.segments, relPath: relPosix };
  }

  function listRoots() {
    return rootDefs.map((r) => ({ id: r.id, name: r.name }));
  }

  function parentOf(segments) {
    if (!segments.length) return null;
    return segments.slice(0, -1).join('/');
  }

  function list(rootId, relPath = '') {
    try {
      const r = resolveInside(rootId, relPath);
      if (!r.ok) return r;
      let st;
      try {
        st = fs.statSync(r.realTarget);
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限访问该目录');
        return err(404, '目录不存在');
      }
      if (!st.isDirectory()) return err(404, '不是目录');
      let rawEntries;
      try {
        rawEntries = fs.readdirSync(r.realTarget, { withFileTypes: true });
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限读取该目录');
        return err(404, '目录不存在');
      }
      const entries = [];
      for (const de of rawEntries) {
        const name = String(de.name);
        const full = path.join(r.realTarget, name);
        let lst;
        try { lst = fs.lstatSync(full); } catch { continue; }
        let targetReal = full;
        if (lst.isSymbolicLink()) {
          try { targetReal = fs.realpathSync(full); } catch { continue; }
          if (!isInside(r.rootReal, targetReal)) continue; // 指向根外的符号链接不显示
        } else {
          try {
            if (!isInside(r.rootReal, fs.realpathSync(full))) continue;
          } catch { continue; }
        }
        let est;
        try { est = fs.statSync(targetReal); } catch { continue; }
        let type;
        if (est.isDirectory()) type = 'dir';
        else if (est.isFile()) type = 'file';
        else continue;
        entries.push({
          name,
          type,
          size: type === 'file' ? Number(est.size) || 0 : 0,
          mtimeMs: Number(est.mtimeMs) || 0,
        });
      }
      entries.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
        return cmpName(a.name, b.name);
      });
      const truncated = entries.length > limitEntries;
      const kept = truncated ? entries.slice(0, limitEntries) : entries;
      return {
        ok: true,
        rootId: r.root.id,
        rootName: r.root.name,
        path: r.relPath,
        parent: parentOf(r.segments),
        entries: kept,
        truncated,
      };
    } catch (e) {
      try { log.error(`files.list 异常：${String(e?.message ?? e)}`); } catch { /* ignore */ }
      return err(500, '列出目录失败');
    }
  }

  function read(rootId, relPath = '') {
    try {
      const r = resolveInside(rootId, relPath);
      if (!r.ok) return r;
      if (!r.segments.length) return err(400, '目标是目录，不能读取文件');
      let st;
      try {
        st = fs.statSync(r.realTarget);
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限访问该文件');
        return err(404, '文件不存在');
      }
      if (st.isDirectory()) return err(400, '目标是目录，不能读取文件');
      if (!st.isFile()) return err(400, '不是普通文件');
      if (Number(st.size) > limitBytes) {
        const mb = Math.round(limitBytes / (1024 * 1024));
        return err(413, `文件太大（上限 ${mb} MB）`);
      }
      let data;
      try {
        data = fs.readFileSync(r.realTarget);
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限读取该文件');
        return err(404, '文件不存在');
      }
      const name = r.segments[r.segments.length - 1];
      return {
        ok: true,
        name,
        size: data.length,
        mime: mimeForName(name),
        base64: data.toString('base64'),
      };
    } catch (e) {
      try { log.error(`files.read 异常：${String(e?.message ?? e)}`); } catch { /* ignore */ }
      return err(500, '读取文件失败');
    }
  }

  // ── 0.13.3 Phase H2：大文件分片下载（精确切片读取，不整文件读入内存）──
  const MAX_READ_SLICE_BYTES = 2 * 1024 * 1024;

  function readSlice(rootId, relPath = '', { offset = 0, limit = MAX_READ_SLICE_BYTES } = {}) {
    try {
      if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) return err(400, 'offset 必须为非负整数');
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0) return err(400, 'limit 必须为正整数');
      if (limit > MAX_READ_SLICE_BYTES) return err(400, 'limit 不能超过 2MB');
      const r = resolveInside(rootId, relPath);
      if (!r.ok) return r;
      if (!r.segments.length) return err(400, '目标是目录，不能读取文件');
      let st;
      try {
        st = fs.statSync(r.realTarget);
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限访问该文件');
        return err(404, '文件不存在');
      }
      if (st.isDirectory()) return err(400, '目标是目录，不能读取文件');
      if (!st.isFile()) return err(400, '不是普通文件');
      const size = Number(st.size) || 0;
      if (size > limitUploadBytes) {
        const mb = Math.round(limitUploadBytes / (1024 * 1024));
        return err(413, `文件太大（上限 ${mb} MB）`);
      }
      const name = r.segments[r.segments.length - 1];
      const relPosix = r.segments.join('/');
      const mime = mimeForName(name);
      if (offset >= size) {
        return { ok: true, rootId: r.root.id, path: relPosix, name, mime, size, offset, length: 0, base64: '', done: true };
      }
      const want = Math.min(limit, size - offset);
      const buf = Buffer.alloc(want);
      let bytesRead = 0;
      let fd = null;
      try {
        fd = fs.openSync(r.realTarget, 'r');
        let pos = offset;
        while (bytesRead < want) {
          const n = fs.readSync(fd, buf, bytesRead, want - bytesRead, pos);
          if (n <= 0) break;
          bytesRead += n;
          pos += n;
        }
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限读取该文件');
        if (e?.code === 'ENOENT') return err(404, '文件不存在');
        return err(500, '读取文件失败');
      } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      }
      const data = bytesRead === want ? buf : buf.subarray(0, bytesRead);
      const done = offset + bytesRead >= size;
      try {
        log.info(`files.readSlice root=${r.root.id} path=${relPosix} offset=${offset} length=${bytesRead}`);
      } catch { /* ignore */ }
      return {
        ok: true,
        rootId: r.root.id,
        path: relPosix,
        name,
        mime,
        size,
        offset,
        length: bytesRead,
        base64: data.toString('base64'),
        done,
      };
    } catch (e) {
      try { log.error(`files.readSlice 异常：${String(e?.message ?? e)}`); } catch { /* ignore */ }
      return err(500, '读取文件失败');
    }
  }

  // ── 0.13.0 Phase F：工作区文件上传（写入）──
  // 只允许写到 workspaceRoots 内部：不自动建目录、不跟随 symlink（目标为 symlink 直接拒绝）、
  // 父目录 realpath 必须在根 realpath 内；文件名做跨平台（含 Windows）严格校验；原子写（同目录临时文件 + rename）。
  const RESERVED_NAME_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

  // 单个文件名段校验（与 validateUploadRelPath 的每段规则一致）：重命名用
  function validateFileName(name) {
    if (typeof name !== 'string') return err(400, '文件名不合法');
    if (!name || !name.trim()) return err(400, '文件名不能为空');
    if (name.length > 255) return err(400, '文件名太长（上限 255）');
    if (name.includes('/') || name.includes('\\')) return err(400, '文件名不能包含路径分隔符');
    if (name.includes('\0')) return err(400, '非法路径：包含空字节');
    if (/[<>:"|?*]/.test(name)) return err(400, '文件名包含非法字符');
    if (/[\u0000-\u001f\u007f]/.test(name)) return err(400, '文件名包含控制字符');
    if (/[. ]$/.test(name)) return err(400, '文件名不能以点或空格结尾');
    if (name === '.' || name === '..') return err(400, '文件名不合法');
    const base = name.split('.')[0].trim();
    if (RESERVED_NAME_RE.test(base)) return err(400, '文件名使用了系统保留名');
    return { ok: true };
  }

  function validateUploadRelPath(relPath) {
    if (typeof relPath !== 'string') return err(400, '路径参数不合法');
    if (!relPath || !relPath.trim()) return err(400, '路径不能为空');
    if (relPath.length > 4096) return err(400, '路径太长');
    if (relPath.includes('\0')) return err(400, '非法路径：包含空字节');
    const decoded = safeDecode(relPath);
    if (decoded === null) return err(400, '非法路径：编码不合法');
    const candidates = decoded !== relPath ? [relPath, decoded] : [relPath];
    for (const cand of candidates) {
      if (cand.includes('\0')) return err(400, '非法路径：包含空字节');
      if (/^[A-Za-z]:/.test(cand)) return err(400, '非法路径：不允许盘符');
      if (cand.startsWith('/') || cand.startsWith('\\')) return err(400, '非法路径：不允许绝对路径');
      const norm = cand.replace(/\\/g, '/');
      const segs = norm.split('/');
      for (const seg of segs) {
        if (!seg) return err(400, '非法路径：存在空路径段');
        if (seg === '..') return err(400, '非法路径：不允许 ..');
        if (seg.length > 255) return err(400, '路径段太长（上限 255）');
        // Windows 非法字符（含冒号防 ADS）+ 控制字符
        if (/[<>:"|?*]/.test(seg)) return err(400, '文件名包含非法字符');
        if (/[\u0000-\u001f\u007f]/.test(seg)) return err(400, '文件名包含控制字符');
        // Windows 不允许结尾点/空格
        if (/[. ]$/.test(seg)) return err(400, '文件名不能以点或空格结尾');
        if (seg === '.') return err(400, '非法路径：路径段不合法');
        const base = seg.split('.')[0].trim();
        if (RESERVED_NAME_RE.test(base)) return err(400, '文件名使用了系统保留名');
      }
    }
    return { ok: true };
  }

  function write(rootId, relPath, data, { overwrite = false } = {}) {
    try {
      const pre = validateUploadRelPath(relPath);
      if (!pre.ok) return pre;
      const r = resolveInside(rootId, relPath);
      if (!r.ok) return r;
      if (!r.segments.length) return err(400, '缺少文件名');
      if (!Buffer.isBuffer(data)) {
        if (data instanceof Uint8Array) data = Buffer.from(data);
        else return err(400, '文件内容不合法');
      }
      if (data.length > limitBytes) {
        const mb = Math.round(limitBytes / (1024 * 1024));
        return err(413, `文件太大（上限 ${mb} MB）`);
      }
      const name = r.segments[r.segments.length - 1];
      const relPosix = r.segments.join('/');
      const parentAbs = path.resolve(r.rootReal, ...r.segments.slice(0, -1));
      // 父目录必须存在且是根内目录（不自动创建；父目录 realpath 必须在根 realpath 内）
      let pst;
      try {
        pst = fs.statSync(parentAbs);
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限访问父目录');
        return err(404, '父目录不存在');
      }
      if (!pst.isDirectory()) return err(404, '父目录不存在');
      let parentReal;
      try {
        parentReal = fs.realpathSync(parentAbs);
      } catch {
        return err(404, '父目录不存在');
      }
      if (!isInside(r.rootReal, parentReal)) return err(400, '非法路径：越出根目录');
      const target = path.resolve(parentReal, name);
      if (!isInside(r.rootReal, target)) return err(400, '非法路径：越出根目录');

      // 目标存在性检查：symlink 一律拒绝；目录 400；已存在文件且未要求覆盖 → 409
      let existed = false;
      let lst = null;
      try {
        lst = fs.lstatSync(target);
      } catch (e) {
        if (!e || e.code !== 'ENOENT') {
          if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限访问该文件');
          return err(404, '路径不存在');
        }
        lst = null;
      }
      if (lst) {
        if (lst.isSymbolicLink()) return err(400, '非法路径：目标是符号链接');
        if (lst.isDirectory()) return err(400, '目标是目录，不能写入');
        if (!lst.isFile()) return err(400, '不是普通文件');
        existed = true;
        if (overwrite !== true) return { ok: false, status: 409, error: 'file_exists' };
      }

      // 原子写：同目录临时文件（随机名、mode 0600）→ rename 覆盖目标；失败清理临时文件
      const tmp = path.join(parentReal, `.shore-upload-${crypto.randomBytes(8).toString('hex')}.tmp`);
      try {
        fs.writeFileSync(tmp, data, { mode: 0o600 });
        if (!existed && overwrite !== true) {
          // 降低并发竞态：临时文件写好后再确认目标仍未出现
          try {
            fs.lstatSync(target);
            try { fs.unlinkSync(tmp); } catch { /* ignore */ }
            return { ok: false, status: 409, error: 'file_exists' };
          } catch (e) {
            if (!e || e.code !== 'ENOENT') throw e;
          }
        }
        fs.renameSync(tmp, target);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        if (e && (e.code === 'EACCES' || e.code === 'EPERM')) return err(403, '没有权限写入该文件');
        if (e && e.code === 'ENOSPC') return err(507, '磁盘空间不足');
        return err(500, '写入文件失败');
      }
      try {
        log.info(`files.write root=${r.root.id} path=${relPosix} bytes=${data.length} overwrite=${existed && overwrite === true ? 1 : 0}`);
      } catch { /* ignore */ }
      return {
        ok: true,
        rootId: r.root.id,
        path: relPosix,
        name,
        size: data.length,
        overwritten: existed && overwrite === true,
      };
    } catch (e) {
      try { log.error(`files.write 异常：${String(e?.message ?? e)}`); } catch { /* ignore */ }
      return err(500, '写入文件失败');
    }
  }

  // ── 0.13.3 Phase H：文件重命名 / 删除（full 权限；不跟随 symlink）──
  function resolveParentDir(r, name) {
    const parentAbs = path.resolve(r.rootReal, ...r.segments.slice(0, -1));
    let pst;
    try {
      pst = fs.statSync(parentAbs);
    } catch (e) {
      if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限访问父目录');
      return err(404, '父目录不存在');
    }
    if (!pst.isDirectory()) return err(404, '父目录不存在');
    let parentReal;
    try {
      parentReal = fs.realpathSync(parentAbs);
    } catch {
      return err(404, '父目录不存在');
    }
    if (!isInside(r.rootReal, parentReal)) return err(400, '非法路径：越出根目录');
    const target = path.resolve(parentReal, name);
    if (!isInside(r.rootReal, target)) return err(400, '非法路径：越出根目录');
    return { ok: true, parentReal, target };
  }

  function rename(rootId, relPath, newName) {
    try {
      const pre = validateUploadRelPath(relPath);
      if (!pre.ok) return pre;
      const nameCheck = validateFileName(newName);
      if (!nameCheck.ok) return nameCheck;
      const r = resolveInside(rootId, relPath);
      if (!r.ok) return r;
      if (!r.segments.length) return err(400, '缺少文件名');
      // 0.13.5 发布前审计 P1-8：拒绝重命名 .git 目录本身或 .git 内任何文件
      if (r.segments.some((seg) => seg.toLowerCase() === '.git') || String(newName).toLowerCase() === '.git') {
        return err(400, '拒绝重命名 .git 目录');
      }
      const oldName = r.segments[r.segments.length - 1];
      const relPosix = r.segments.join('/');
      const parent = resolveParentDir(r, oldName);
      if (!parent.ok) return parent;
      const source = parent.target;
      let lst;
      try {
        lst = fs.lstatSync(source);
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限访问该文件');
        return err(404, '源文件不存在');
      }
      if (lst.isSymbolicLink()) return err(400, '非法路径：目标是符号链接');
      if (!lst.isFile() && !lst.isDirectory()) return err(400, '不是普通文件或目录');
      if (newName === oldName) {
        return { ok: true, rootId: r.root.id, path: relPosix, oldPath: relPosix, name: newName };
      }
      const target = path.resolve(parent.parentReal, newName);
      if (!isInside(r.rootReal, target)) return err(400, '非法路径：越出根目录');
      try {
        fs.lstatSync(target);
        return { ok: false, status: 409, error: 'file_exists' };
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限访问目标路径');
        if (!e || e.code !== 'ENOENT') return err(500, '重命名失败');
      }
      try {
        fs.renameSync(source, target);
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限重命名该文件');
        if (e?.code === 'ENOSPC') return err(507, '磁盘空间不足');
        return err(500, '重命名失败');
      }
      const newRel = [...r.segments.slice(0, -1), newName].join('/');
      try { log.info(`files.rename root=${r.root.id} from=${relPosix} to=${newRel}`); } catch { /* ignore */ }
      return { ok: true, rootId: r.root.id, path: newRel, oldPath: relPosix, name: newName };
    } catch (e) {
      try { log.error(`files.rename 异常：${String(e?.message ?? e)}`); } catch { /* ignore */ }
      return err(500, '重命名失败');
    }
  }

  function remove(rootId, relPath) {
    try {
      const pre = validateUploadRelPath(relPath);
      if (!pre.ok) return pre;
      const r = resolveInside(rootId, relPath);
      if (!r.ok) return r;
      if (!r.segments.length) return err(400, '不能删除根目录');
      // 0.13.5 发布前审计 P1-8：路径任何一段为 .git（大小写不敏感）或目标为 .git 目录 → 拒绝
      if (r.segments.some((seg) => seg.toLowerCase() === '.git')) {
        return err(400, '拒绝删除 .git 目录');
      }
      const name = r.segments[r.segments.length - 1];
      const relPosix = r.segments.join('/');
      const parent = resolveParentDir(r, name);
      if (!parent.ok) return parent;
      const target = parent.target;
      let lst;
      try {
        lst = fs.lstatSync(target);
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限访问该文件');
        return err(404, '文件不存在');
      }
      if (lst.isSymbolicLink()) return err(400, '非法路径：目标是符号链接');
      let type;
      if (lst.isFile()) type = 'file';
      else if (lst.isDirectory()) type = 'dir';
      else return err(400, '不是普通文件或目录');
      try {
        if (type === 'file') fs.unlinkSync(target);
        else fs.rmdirSync(target);
      } catch (e) {
        if (e?.code === 'ENOTEMPTY' || e?.code === 'EEXIST') {
          return { ok: false, status: 409, error: 'dir_not_empty', message: '目录非空，不能删除' };
        }
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限删除该文件');
        if (e?.code === 'ENOENT') return err(404, '文件不存在');
        return err(500, '删除失败');
      }
      try { log.info(`files.remove root=${r.root.id} path=${relPosix} type=${type}`); } catch { /* ignore */ }
      return { ok: true, rootId: r.root.id, path: relPosix, type };
    } catch (e) {
      try { log.error(`files.remove 异常：${String(e?.message ?? e)}`); } catch { /* ignore */ }
      return err(500, '删除失败');
    }
  }

  // ── 0.13.3 Phase H：大文件分片上传（内存会话，2MB 原始字节/片；临时文件 .shore-upload-<id>.part）──
  function unlinkQuiet(file) {
    try { fs.unlinkSync(file); } catch { /* ignore */ }
  }

  function dropUploadSession(sess) {
    try { uploadSessions.delete(sess.id); } catch { /* ignore */ }
    unlinkQuiet(sess.tmp);
  }

  function cleanupExpiredUploads(now = Date.now()) {
    for (const sess of [...uploadSessions.values()]) {
      if (now - sess.createdAt > UPLOAD_SESSION_TTL_MS) dropUploadSession(sess);
    }
  }

  // 0.13.4 Phase H3：清理同目录孤儿 `.shore-upload-<32hex>.part`：
  // - 只匹配该命名模式；活跃会话对应的临时文件绝不删（即使 mtime 很旧）；
  // - 不在活跃会话里且 mtime 超过 10 分钟 → 视为中断残留并清理。
  function sweepStalePartFiles(dir, now = Date.now(), force = false) {
    const activeTmp = new Set([...uploadSessions.values()].map((s) => s.tmp));
    let names;
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const name of names) {
      if (!/^\.shore-upload-[0-9a-f]{32}\.part$/.test(name)) continue;
      const full = path.join(dir, name);
      if (activeTmp.has(full)) continue;
      try {
        const st = fs.lstatSync(full);
        if (st.isFile() && (force || now - Number(st.mtimeMs) > UPLOAD_STALE_PART_MS)) unlinkQuiet(full);
      } catch { /* ignore */ }
    }
  }

  // 0.13.5 发布前审计 P2-2：shutdown/cleanupUploads 时在 workspaceRoots 下浅层递归扫一轮孤儿 .part
  // （有深度/条目预算，跳过 symlink；活跃会话已先清空，故 force 清理）。
  function sweepOrphanPartFilesInRoots(now = Date.now()) {
    let visited = 0;
    const walk = (dir, depth) => {
      if (depth > 6 || visited > 5000) return;
      sweepStalePartFiles(dir, now, true);
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        visited += 1;
        if (visited > 5000) return;
        if (!ent || !ent.isDirectory() || ent.isSymbolicLink?.()) continue;
        walk(path.join(dir, ent.name), depth + 1);
      }
    };
    for (const r of rootDefs) walk(r.abs, 0);
  }

  function getUploadSession(uploadId, deviceId) {
    const id = typeof uploadId === 'string' ? uploadId : '';
    const sess = id ? uploadSessions.get(id) : null;
    if (!sess) return null;
    if (sess.deviceId !== String(deviceId ?? '')) return null;
    if (Date.now() - sess.createdAt > UPLOAD_SESSION_TTL_MS) {
      dropUploadSession(sess);
      return null;
    }
    return sess;
  }

  function startUpload(rootId, relPath, size, { overwrite = false, deviceId = '' } = {}) {
    try {
      if (!Number.isInteger(size) || size < 0) return err(400, '文件大小不合法');
      if (size > limitUploadBytes) {
        const mb = Math.round(limitUploadBytes / (1024 * 1024));
        return err(413, `文件太大（上限 ${mb} MB）`);
      }
      const pre = validateUploadRelPath(relPath);
      if (!pre.ok) return pre;
      const r = resolveInside(rootId, relPath);
      if (!r.ok) return r;
      if (!r.segments.length) return err(400, '缺少文件名');
      const name = r.segments[r.segments.length - 1];
      const relPosix = r.segments.join('/');
      const parent = resolveParentDir(r, name);
      if (!parent.ok) return parent;
      const target = parent.target;
      let existed = false;
      try {
        const lst = fs.lstatSync(target);
        if (lst.isSymbolicLink()) return err(400, '非法路径：目标是符号链接');
        if (lst.isDirectory()) return err(400, '目标是目录，不能写入');
        if (!lst.isFile()) return err(400, '不是普通文件');
        existed = true;
        if (overwrite !== true) return { ok: false, status: 409, error: 'file_exists' };
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限访问该文件');
        if (!e || e.code !== 'ENOENT') return err(500, '上传失败');
      }
      cleanupExpiredUploads();
      sweepStalePartFiles(parent.parentReal);
      // 0.13.5 发布前审计 P2-1：同一设备最多 4 个活跃上传会话（先清该设备最老的），再保留全局 16 上限
      const devKey = String(deviceId ?? '');
      let devCount = 0;
      let oldestDev = null;
      for (const s of uploadSessions.values()) {
        if (s.deviceId !== devKey) continue;
        devCount += 1;
        if (!oldestDev || s.createdAt < oldestDev.createdAt) oldestDev = s;
      }
      if (devCount >= UPLOAD_MAX_SESSIONS_PER_DEVICE && oldestDev) dropUploadSession(oldestDev);
      while (uploadSessions.size >= UPLOAD_MAX_SESSIONS) {
        let oldest = null;
        for (const s of uploadSessions.values()) {
          if (!oldest || s.createdAt < oldest.createdAt) oldest = s;
        }
        if (!oldest) break;
        dropUploadSession(oldest);
      }
      const uploadId = crypto.randomBytes(16).toString('hex');
      const tmp = path.join(parent.parentReal, `.shore-upload-${uploadId}.part`);
      try {
        const fd = fs.openSync(tmp, 'wx', 0o600);
        fs.closeSync(fd);
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限写入该文件');
        if (e?.code === 'ENOSPC') return err(507, '磁盘空间不足');
        return err(500, '上传失败');
      }
      uploadSessions.set(uploadId, {
        id: uploadId,
        deviceId: String(deviceId ?? ''),
        rootId: r.root.id,
        relPath: relPosix,
        size,
        overwrite: overwrite === true,
        target,
        tmp,
        rootReal: r.rootReal,
        parentReal: parent.parentReal,
        bytes: 0,
        nextIndex: 0,
        createdAt: Date.now(),
        existed,
      });
      try { log.info(`files.upload.start root=${r.root.id} path=${relPosix} size=${size}`); } catch { /* ignore */ }
      return { ok: true, uploadId, chunkSize: UPLOAD_CHUNK_SIZE };
    } catch (e) {
      try { log.error(`files.upload.start 异常：${String(e?.message ?? e)}`); } catch { /* ignore */ }
      return err(500, '上传失败');
    }
  }

  // 0.13.4 Phase H3：查询上传会话状态（供弱网中断后客户端核对已收字节；
  // 解决「服务端已写入、响应丢失后客户端重发同一 index」的歧义：先 status 看 nextIndex，
  // 若 nextIndex > index 说明该片已被接收，客户端无需也不应重复 append（重发会 409 upload_index））。
  function uploadStatus({ uploadId, deviceId = '' } = {}) {
    try {
      const sess = getUploadSession(uploadId, deviceId);
      if (!sess) return { ok: false, status: 404, error: 'upload_not_found' };
      return {
        ok: true,
        uploadId: sess.id,
        rootId: sess.rootId,
        path: sess.relPath,
        size: sess.size,
        received: sess.bytes,
        nextIndex: sess.nextIndex,
        chunkSize: UPLOAD_CHUNK_SIZE,
      };
    } catch (e) {
      try { log.error(`files.upload.status 异常：${String(e?.message ?? e)}`); } catch { /* ignore */ }
      return err(500, '查询上传状态失败');
    }
  }

  // 0.13.4 Phase H3：appendUploadChunk 仍保持严格顺序（index === nextIndex，否则 409 upload_index）。
  // 「服务端已写入、响应丢失」的重复发送由 uploadStatus 解决：客户端失败后先查 status，
  // 若 nextIndex > index 直接视为该片成功，不重复 append；只有 nextIndex 仍等于 index 时才重发同一 index。
  function appendUploadChunk({ uploadId, index, data, deviceId = '' } = {}) {
    try {
      const sess = getUploadSession(uploadId, deviceId);
      if (!sess) return { ok: false, status: 404, error: 'upload_not_found' };
      if (index !== sess.nextIndex) return { ok: false, status: 409, error: 'upload_index' };
      let buf;
      if (Buffer.isBuffer(data)) buf = data;
      else if (data instanceof Uint8Array) buf = Buffer.from(data);
      else return err(400, '分片数据不合法');
      if (buf.length > UPLOAD_CHUNK_SIZE) return err(413, '分片太大（上限 2 MB）');
      if (sess.bytes + buf.length > sess.size) return err(413, '分片超出文件大小');
      try {
        // 0.13.5 发布前审计 P2-3：显式 0600 + append，避免临时文件被删后以默认 umask 模式重建
        fs.appendFileSync(sess.tmp, buf, { mode: 0o600, flag: 'a' });
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限写入该文件');
        if (e?.code === 'ENOSPC') return err(507, '磁盘空间不足');
        return err(500, '写入分片失败');
      }
      sess.bytes += buf.length;
      sess.nextIndex += 1;
      return { ok: true, received: sess.bytes, nextIndex: sess.nextIndex };
    } catch (e) {
      try { log.error(`files.upload.chunk 异常：${String(e?.message ?? e)}`); } catch { /* ignore */ }
      return err(500, '写入分片失败');
    }
  }

  function finishUpload({ uploadId, deviceId = '' } = {}) {
    try {
      const sess = getUploadSession(uploadId, deviceId);
      if (!sess) return { ok: false, status: 404, error: 'upload_not_found' };
      if (sess.bytes !== sess.size) return { ok: false, status: 400, error: 'upload_incomplete', message: '上传未完成' };
      // 0.13.5 发布前审计 P2-4：finish 时重新 realpath 校验父目录仍在根内（防 start→finish 之间被换成 symlink）
      try {
        const parentNowReal = fs.realpathSync(path.dirname(sess.target));
        if (!isInside(sess.rootReal, parentNowReal)) {
          dropUploadSession(sess);
          return err(400, '非法路径：越出根目录');
        }
        const targetNow = path.resolve(parentNowReal, path.basename(sess.target));
        if (!isInside(sess.rootReal, targetNow)) {
          dropUploadSession(sess);
          return err(400, '非法路径：越出根目录');
        }
      } catch {
        dropUploadSession(sess);
        return err(404, '父目录不存在');
      }
      let existed = false;
      try {
        const lst = fs.lstatSync(sess.target);
        if (lst.isSymbolicLink()) { dropUploadSession(sess); return err(400, '非法路径：目标是符号链接'); }
        if (lst.isDirectory()) { dropUploadSession(sess); return err(400, '目标是目录，不能写入'); }
        if (!lst.isFile()) { dropUploadSession(sess); return err(400, '不是普通文件'); }
        existed = true;
        if (sess.overwrite !== true) {
          dropUploadSession(sess);
          return { ok: false, status: 409, error: 'file_exists' };
        }
      } catch (e) {
        if (e?.code === 'EACCES' || e?.code === 'EPERM') {
          dropUploadSession(sess);
          return err(403, '没有权限访问该文件');
        }
        if (e && e.code !== 'ENOENT') {
          dropUploadSession(sess);
          return err(500, '上传失败');
        }
      }
      try {
        fs.renameSync(sess.tmp, sess.target);
      } catch (e) {
        dropUploadSession(sess);
        if (e?.code === 'EACCES' || e?.code === 'EPERM') return err(403, '没有权限写入该文件');
        if (e?.code === 'ENOSPC') return err(507, '磁盘空间不足');
        return err(500, '保存文件失败');
      }
      uploadSessions.delete(sess.id);
      const name = sess.relPath.split('/').pop();
      try { log.info(`files.upload.finish root=${sess.rootId} path=${sess.relPath} bytes=${sess.bytes}`); } catch { /* ignore */ }
      return {
        ok: true,
        rootId: sess.rootId,
        path: sess.relPath,
        name,
        size: sess.bytes,
        overwritten: existed && sess.overwrite === true,
      };
    } catch (e) {
      try { log.error(`files.upload.finish 异常：${String(e?.message ?? e)}`); } catch { /* ignore */ }
      return err(500, '保存文件失败');
    }
  }

  function abortUpload({ uploadId, deviceId = '' } = {}) {
    try {
      const sess = getUploadSession(uploadId, deviceId);
      if (sess) dropUploadSession(sess);
      return { ok: true };
    } catch {
      return { ok: true };
    }
  }

  function cleanupUploads() {
    for (const sess of [...uploadSessions.values()]) dropUploadSession(sess);
    uploadSessions.clear();
    try { sweepOrphanPartFilesInRoots(Date.now()); } catch { /* ignore */ }
  }

  return {
    listRoots, list, read, readSlice, write, upload: write, resolveInside,
    rename, remove,
    startUpload, appendUploadChunk, uploadStatus, finishUpload, abortUpload, cleanupUploads,
    chunkSize: UPLOAD_CHUNK_SIZE,
    maxUploadBytes: limitUploadBytes,
  };
}
