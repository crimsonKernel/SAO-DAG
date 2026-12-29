import { constants } from 'node:fs';
import { lstat, opendir, open, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { fail } from './graph.mjs';

const maxFileBytes = 256 * 1024;
const maxTotalBytes = 768 * 1024;
const excluded = name => /^\.|(?:^|\.)(?:env|pem|key|p12|pfx|jks|sqlite3?|db|secret|credentials|token|password)(?:\.|$)/i.test(name) ||
  /(?:credentials|secrets?|token|password|id_rsa|id_ed25519|saokey)/i.test(name);
const validPart = value => typeof value === 'string' && value.length > 0 && value.length <= 240 && value !== '.' && value !== '..' &&
  !/[\x00-\x1f<>:"|?*\\]/.test(value) && !/[. ]$/.test(value) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);

export function configuredProjectRoots(value = process.env.SAO_PROJECT_ROOTS || '') {
  const entries = [];
  const seen = new Set();
  for (const pair of value.split(';').map(item => item.trim()).filter(Boolean)) {
    const splitAt = pair.indexOf('=');
    if (splitAt < 1) throw new Error('SAO_PROJECT_ROOTS 格式为 id=path，多个目录用分号隔开');
    const id = pair.slice(0, splitAt).trim();
    const path = resolve(pair.slice(splitAt + 1).trim());
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]{0,79}$/.test(id) || id === '__proto__' || id === 'constructor' || id === 'prototype' || seen.has(id)) {
      throw new Error(`SAO_PROJECT_ROOTS 项目编号无效或重复：${id}`);
    }
    seen.add(id);
    entries.push({ id, path });
  }
  return entries;
}

export async function resolveProjectRoot(roots, id) {
  if (!id) return null;
  const configured = roots.find(root => root.id === id);
  if (!configured) fail('工作流绑定的项目目录未配置，请重新选择项目目录', 409);
  try {
    const info = await lstat(configured.path);
    if (info.isSymbolicLink() || !info.isDirectory()) fail('项目目录不是受支持的真实目录', 409);
    return { id, path: await realpath(configured.path) };
  } catch (error) {
    if (error.status) throw error;
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) fail('项目目录不存在或无法访问', 409);
    throw error;
  }
}

async function safeProjectFile(root, parts) {
  let current = root;
  for (const part of parts) {
    if (!validPart(part) || excluded(part)) return null;
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) return null; }
    catch (error) { if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null; throw error; }
  }
  try {
    const real = await realpath(current);
    const rel = relative(root, real);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    const info = await lstat(real);
    return info.isFile() && info.nlink <= 1 ? { path: real, info } : null;
  } catch (error) { if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null; throw error; }
}

export async function listProjectFiles(projectRoot, { depth = 8, maxEntries = 3000 } = {}) {
  const root = await resolveProjectRoot([projectRoot], projectRoot.id);
  const entries = [];
  let visited = 0;
  async function visit(directory, parts) {
    if (parts.length > depth || visited >= maxEntries) return;
    let handle;
    try { handle = await opendir(directory); }
    catch (error) { if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return; throw error; }
    for await (const entry of handle) {
      if (++visited > maxEntries) break;
      if (!validPart(entry.name) || excluded(entry.name) || entry.isSymbolicLink()) continue;
      const next = [...parts, entry.name];
      if (entry.isDirectory()) await visit(join(directory, entry.name), next);
      else if (entry.isFile()) {
        const file = await safeProjectFile(root.path, next);
        if (file) entries.push({ path: next.join('/'), size: file.info.size, updatedAt: file.info.mtime.toISOString(), previewable: file.info.size <= maxFileBytes });
      }
    }
  }
  await visit(root.path, []);
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

export async function readProjectFile(projectRoot, input) {
  const root = await resolveProjectRoot([projectRoot], projectRoot.id);
  const parts = typeof input === 'string' && input.length <= 1200 ? input.split('/') : [];
  if (!parts.length || parts.length > 10 || parts.some(part => !validPart(part) || excluded(part))) fail('项目文件路径无效或不允许预览');
  const file = await safeProjectFile(root.path, parts);
  if (!file) fail('项目文件不存在或不允许预览', 404);
  if (file.info.size > maxFileBytes) fail('项目文件超过 256 KB 预览上限', 413);
  const handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await handle.stat();
    if (actual.ino !== file.info.ino || actual.dev !== file.info.dev || actual.nlink > 1) fail('项目文件已变更，请刷新后重试', 409);
    const content = await handle.readFile();
    if (content.includes(0)) fail('二进制项目文件不支持预览', 415);
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(content); }
    catch { fail('仅支持 UTF-8 项目文件预览', 415); }
    return { path: parts.join('/'), size: content.length, updatedAt: file.info.mtime.toISOString(), content: text };
  } finally { await handle.close(); }
}

export async function readProjectSnapshot(projectRoot, files) {
  if (!projectRoot) return [];
  const allowed = await listProjectFiles(projectRoot);
  const selected = new Set(files.map(row => row.path));
  const result = [];
  let remaining = maxTotalBytes;
  for (const file of allowed) {
    if (!selected.has(file.path) || !file.previewable || file.size > remaining) continue;
    try {
      const contents = await readProjectFile(projectRoot, file.path);
      const bytes = Buffer.byteLength(contents.content);
      if (bytes > remaining) continue;
      result.push(contents);
      remaining -= bytes;
    } catch (error) {
      if (![404, 409, 413, 415].includes(error.status)) throw error;
    }
  }
  return result;
}

export function projectRootId(path) {
  return createHash('sha256').update(resolve(path).toLowerCase()).digest('hex').slice(0, 20);
}
