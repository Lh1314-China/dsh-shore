/**
 * 工作区文件只读服务（0.7.0 Phase B）：
 *   - 只认传入的 roots（绝对目录），不暴露任何写入能力；
 *   - 所有路径都做词法 + realpath 双重越界检查（防 ../、绝对路径、盘符、symlink/junction 逃逸）；
 *   - 错误统一返回 { ok:false, status, error }，不抛给 HTTP 上层；日志不打印文件内容。
 */
import fs from 'node:fs';
import path from 'node:path';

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

export function createFileService({ roots = [], log = { info() {}, debug() {}, error() {} }, maxFileBytes = 4 * 1024 * 1024, maxEntries = 500 } = {}) {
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
  const limitEntries = Number(maxEntries) > 0 ? Math.floor(Number(maxEntries)) : 500;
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
      }
    }
    const norm = decoded.replace(/\\/g, '/');
    const segments = [];
    for (const seg of norm.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') return err(400, '非法路径：不允许 ..');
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

  return { listRoots, list, read, resolveInside };
}
