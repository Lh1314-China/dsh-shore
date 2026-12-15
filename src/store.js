/**
 * 设备状态落盘：原子写（tmp + fsync + rename）+ 损坏隔离。
 * 只存设备公开字段与令牌摘要；原始令牌只在配对那一刻返回给手机。
 */
import fs from 'node:fs';
import path from 'node:path';

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function atomicWriteJson(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const data = JSON.stringify(value, null, 2);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/** @returns {{ value: any, corrupt?: boolean, missing?: boolean, badFile?: string }} */
export function readJsonSafe(file, fallback) {
  try {
    return { value: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { value: fallback, missing: true };
    let badFile = '';
    try {
      badFile = `${file}.corrupt-${Date.now()}`;
      fs.renameSync(file, badFile);
    } catch { /* ignore */ }
    return { value: fallback, corrupt: true, badFile };
  }
}

export function createStore({ dataDir, log = { info() {} } }) {
  ensureDir(dataDir);
  const devicesFile = path.join(dataDir, 'devices.json');
  const loaded = readJsonSafe(devicesFile, null);
  let state;
  if (loaded.corrupt) {
    log.info(`devices.json 损坏，已隔离${loaded.badFile ? `：${loaded.badFile}` : ''}（从空设备表开始）`);
    state = { version: 1, devices: [] };
  } else if (loaded.missing || !loaded.value || typeof loaded.value !== 'object') {
    state = { version: 1, devices: [] };
  } else {
    state = loaded.value;
    if (!Array.isArray(state.devices)) state.devices = [];
    if (typeof state.version !== 'number') state.version = 1;
  }

  function save() {
    atomicWriteJson(devicesFile, state);
  }

  return {
    dataDir,
    devicesFile,
    get devices() { return state.devices; },
    save,
    loadedCorrupt: Boolean(loaded.corrupt),
  };
}
