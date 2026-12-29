import { constants } from 'node:fs';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, open, opendir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fail } from './graph.mjs';
import { listProjectFiles, readProjectSnapshot } from './project-roots.mjs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const rollout = /^rollout-(.+)-([a-f0-9-]{36})\.jsonl$/i;
const KiB = 1024;
const previewBytes = 256 * KiB;
const recordBytes = 2 * 1024 * KiB;
const transcriptBytes = 32 * 1024 * KiB;
const transcriptHeadBytes = 64 * KiB;
const sessionPageBytes = 4 * 1024 * 1024;
const sessionPageRecords = 100;
const safeName = name => !/^\.|[\x00-\x1f:<>"|?*\\]|[. ]$/.test(name) &&
  !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) &&
  !/(?:credentials|secrets?|token|password|id_rsa|id_ed25519|saokey|\.(?:pem|key|p12|pfx|jks|sqlite3?|db)(?:\b|$))/i.test(name);
const missing = error => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code);
const shorten = (value, size) => typeof value === 'string' ? value.slice(0, size) : '';
async function fileDigest(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

// The administrator chooses the root; browser requests can only name its children.
async function safePath(root, parts, directory = false) {
  root = resolve(root);
  let current = root;
  try {
    const base = await lstat(root);
    if (base.isSymbolicLink() || !base.isDirectory()) return null;
    const physicalRoot = await realpath(root);
    for (const name of parts) {
      current = join(current, name);
      const info = await lstat(current);
      if (info.isSymbolicLink()) return null;
    }
    const physical = await realpath(current);
    const rel = relative(physicalRoot, physical);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    const info = await lstat(physical);
    if (directory ? !info.isDirectory() : !info.isFile() || info.nlink > 1) return null;
    return { path: physical, info };
  } catch (error) { if (missing(error)) return null; throw error; }
}

async function readBounded(file, limit, prefix = false) {
  const handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink > 1 || info.ino !== file.info.ino || info.dev !== file.info.dev) fail('文件已变更，请刷新后重试', 409);
    if (!prefix && info.size > limit) fail('文件内容超过读取上限', 413);
    const buffer = Buffer.alloc(Math.min(info.size, limit));
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    return buffer.subarray(0, size);
  } finally { await handle.close(); }
}

// A long rollout must expose its newest turn as well as its session metadata.
// Reading only the prefix makes an active conversation look stale after it
// grows beyond the preview limit. Keep complete line boundaries at both ends;
// the caller receives an explicit truncated flag when the middle is omitted.
async function readSessionWindow(file, limit) {
  const handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink > 1 || info.ino !== file.info.ino || info.dev !== file.info.dev) {
      fail('Codex 会话文件已变更，请刷新后重试', 409);
    }
    if (info.size <= limit) {
      const buffer = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return { buffer: buffer.subarray(0, offset), totalBytes: info.size, truncated: false };
    }
    const head = Buffer.alloc(Math.min(transcriptHeadBytes, info.size));
    const headRead = await handle.read(head, 0, head.length, 0);
    const headBytes = head.subarray(0, headRead.bytesRead);
    const headEnd = headBytes.lastIndexOf(10);
    const first = headEnd < 0 ? headBytes : headBytes.subarray(0, headEnd + 1);
    const requestedTail = Math.max(0, limit - first.length);
    const tailStart = Math.max(first.length, info.size - requestedTail);
    const tail = Buffer.alloc(info.size - tailStart);
    const tailRead = await handle.read(tail, 0, tail.length, tailStart);
    const tailBytes = tail.subarray(0, tailRead.bytesRead);
    const tailStartLine = tailBytes.indexOf(10);
    const last = tailStartLine < 0 ? Buffer.alloc(0) : tailBytes.subarray(tailStartLine + 1);
    const buffer = Buffer.concat([first, last]);
    return { buffer, totalBytes: info.size, truncated: true };
  } finally { await handle.close(); }
}

async function enumerate(root, depth, budget, accept) {
  async function visit(parts) {
    const directory = await safePath(root, parts, true);
    if (!directory || budget.left <= 0) return;
    try {
      for await (const entry of await opendir(directory.path)) {
        if (budget.left-- <= 0) break;
        if (!safeName(entry.name) || entry.isSymbolicLink()) continue;
        const next = [...parts, entry.name];
        if (entry.isDirectory() && parts.length < depth) await visit(next);
        else if (entry.isFile()) accept(next);
      }
    } catch (error) { if (!missing(error)) throw error; }
  }
  await visit([]);
  return budget.left <= 0;
}

function decode(buffer) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { fail('仅支持 UTF-8 文本', 415); }
}
function parseRecord(line) {
  if (!line || line.length > recordBytes) return null;
  try { const parsed = JSON.parse(line); return parsed && typeof parsed === 'object' ? parsed : null; }
  catch { return null; }
}

function summaryValue(value, maxBytes = 4096) {
  let rendered;
  try { rendered = typeof value === 'string' ? value : JSON.stringify(value); }
  catch { return '[内容无法展示]'; }
  if (rendered === undefined) return '';
  rendered = rendered
    .replace(/("(?:[a-z0-9_-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret|authorization))"\s*:\s*")[^"]*(")/gi, '$1[已隐藏]$2')
    .replace(/\b[a-z0-9_-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret|authorization)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, match => `${match.slice(0, match.search(/[:=]/))}=[已隐藏]`)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [已隐藏]')
    .replace(/\b(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{12,}\b/g, '[已隐藏凭据]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[已隐藏凭据]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[已隐藏凭据]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[已隐藏]@')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[已隐藏私钥]');
  const data = Buffer.from(rendered, 'utf8');
  return data.length <= maxBytes ? rendered : `${data.subarray(0, maxBytes).toString('utf8')}… [已截断]`;
}

function parseSession(buffer, candidate, detail) {
  const firstBreak = buffer.indexOf(10);
  if (firstBreak < 0) return null;
  const first = parseRecord(buffer.subarray(0, firstBreak).toString('utf8'));
  const firstId = first?.payload?.id ?? first?.payload?.thread_id;
  if (first?.type !== 'session_meta' || typeof firstId !== 'string' || firstId.toLowerCase() !== candidate.id) return null;
  const meta = first.payload;
  let title = '';
  let hasUserEvents = false;
  const messages = [], events = [];
  let truncated = false;
  let messageCount = 0;
  let eventCount = 0;
  const maxItems = 250;
  function add(list, item) {
    if (list.length >= maxItems) { list.shift(); truncated = true; }
    list.push(item);
  }
  const message = (role, value, timestamp, origin) => {
    const raw = shorten(value, 8000);
    if (raw.length < (value?.length ?? 0)) truncated = true;
    const text = summaryValue(raw, 32 * KiB);
    if (!text.trim()) return;
    messageCount += 1;
    if (role === 'user' && origin === 'event' && !title) title = text.trim().split(/\r?\n/)[0].slice(0,120);
    if (!detail) return;
    const prev = messages.at(-1);
    if (prev?.role === role && prev.text === text && prev.origin !== origin) return;
    add(messages, { role, text, timestamp, origin });
  };
  const contentText = value => Array.isArray(value) ? value.map(part => {
    if (['input_text','output_text','text'].includes(part?.type) && typeof part.text === 'string') return part.text;
    if (part?.type === 'image' || part?.type === 'input_image') return '[图片附件：二进制内容未内嵌]';
    if (typeof part?.type === 'string' && /audio|video|file|attachment/i.test(part.type)) return `[${part.type} 附件：内容未内嵌]`;
    return '';
  }).filter(Boolean).join('\n') : '';
  const processRecord = line => {
    const payload = line.payload;
    const timestamp = typeof line.timestamp === 'string' ? line.timestamp : null;
    if (line.type === 'event_msg' && payload?.type === 'user_message') {
      hasUserEvents = true;
      message('user', payload.message, timestamp, 'event');
      if (!detail && title) return;
    }
    if (!detail) {
      if (line.type === 'event_msg' && payload?.type === 'agent_message') message('assistant', payload.message, timestamp, 'event');
      if (line.type === 'response_item' && payload?.type === 'message' && ['user', 'assistant'].includes(payload.role)) {
        message(payload.role, contentText(payload.content), timestamp, 'response');
      }
      if (line.type === 'response_item' && ['function_call', 'custom_tool_call', 'function_call_output'].includes(payload?.type)) eventCount += 1;
      if (line.type === 'event_msg' && typeof payload?.type === 'string' && payload.type !== 'agent_reasoning') eventCount += 1;
      return;
    }
    if (line.type === 'event_msg' && payload?.type === 'agent_message') message('assistant', payload.message, timestamp, 'event');
    if (line.type === 'response_item' && payload?.type === 'message' && ['user','assistant'].includes(payload.role)) {
      const text = contentText(payload.content);
      if (!/^\s*(?:<environment_context>|# AGENTS\.md instructions)/.test(text)) message(payload.role, text, timestamp, 'response');
    }
    if (line.type === 'response_item' && ['function_call','custom_tool_call'].includes(payload?.type)) {
      eventCount += 1;
      add(events, { type: 'tool_call', name: shorten(payload.name,120) || '未知工具',
        callId: shorten(payload.call_id,120) || null, input: summaryValue(payload.arguments ?? payload.input), timestamp });
    }
    if (line.type === 'response_item' && payload?.type === 'function_call_output') {
      eventCount += 1;
      add(events, { type: 'tool_result', callId: shorten(payload.call_id,120) || null,
        output: summaryValue(payload.output), timestamp });
    }
    if (line.type === 'event_msg' && ['exec_command_begin','exec_command_end','patch_apply_begin','patch_apply_end',
      'web_search_begin','web_search_end','mcp_tool_call_begin','mcp_tool_call_end','task_complete','turn_aborted'].includes(payload?.type)) {
      eventCount += 1;
      const phase = payload.type.endsWith('_begin') ? 'begin' : payload.type.endsWith('_end') ? 'end' : 'instant';
      const activityType = payload.type.replace(/_(?:begin|end)$/, '');
      const detail = payload.command ?? payload.query ?? payload.tool_name ?? payload.name ?? payload.summary;
      add(events, { type: 'activity', activityType, phase,
        summary: Number.isInteger(payload.exit_code) ? `退出码 ${payload.exit_code}` : summaryValue(detail || '已记录', 4096), timestamp });
    }
    if (line.type === 'event_msg' && typeof payload?.type === 'string' &&
        !['user_message', 'agent_message', 'agent_reasoning', 'exec_command_begin', 'exec_command_end',
          'patch_apply_begin', 'patch_apply_end', 'web_search_begin', 'web_search_end',
          'mcp_tool_call_begin', 'mcp_tool_call_end', 'task_complete', 'turn_aborted'].includes(payload.type)) {
      eventCount += 1;
      const detail = payload.command ?? payload.query ?? payload.tool_name ?? payload.name ?? payload.summary ??
        (Number.isInteger(payload.exit_code) ? `退出码 ${payload.exit_code}` : payload.status);
      add(events, { type: 'activity', activityType: shorten(payload.type, 120), phase: 'instant',
        summary: summaryValue(detail || '已记录', 4096), timestamp });
    }
  };
  for (let start = firstBreak + 1; start < buffer.length;) {
    const end = buffer.indexOf(10, start);
    if (end < 0) {
      // A read that ends at EOF can include a complete final JSONL record
      // without a trailing newline. A bounded head or tail may end mid-write.
      if (detail && buffer.length < transcriptBytes && start < buffer.length) {
        const line = parseRecord(buffer.subarray(start).toString('utf8'));
        if (line) processRecord(line);
        else truncated = true;
      }
      break;
    }
    const line = end - start <= recordBytes ? parseRecord(buffer.subarray(start, end).toString('utf8')) : null;
    start = end + 1;
    if (!line) { truncated = true; continue; }
    processRecord(line);
  }
  const visible = messages.filter(item => !hasUserEvents || item.role !== 'user' || item.origin === 'event');
  const summary = { id: candidate.id, title: title || visible.find(item => item.role === 'user')?.text.trim().split(/\r?\n/)[0].slice(0,120) || 'Codex 对话',
    createdAt: shorten(meta.timestamp ?? first.timestamp, 40) || null, updatedAt: candidate.info.mtime.toISOString(),
    modelProvider: shorten(meta.model_provider, 80) || null, cliVersion: shorten(meta.cli_version, 40) || null,
    cwdName: shorten(meta.cwd, 1000).split(/[\\/]/).filter(Boolean).at(-1) ?? null };
  return detail ? { ...summary, title: summaryValue(summary.title, 4096), truncated,
    messages: visible.map(({ role, text, timestamp }) => ({ role,text,timestamp })), events, messageCount, eventCount } :
    { ...summary, title: summaryValue(summary.title, 4096), messageCount, eventCount };
}

async function sessionCandidates(home, threadId) {
  const budget = { left: 12000 };
  const result = [];
  for (const directory of ['sessions', 'archived_sessions']) {
    const sessions = await safePath(home, [directory], true);
    if (!sessions) continue;
    await enumerate(sessions.path, 4, budget, parts => {
      const match = rollout.exec(parts.at(-1));
      if (!match || !uuid.test(match[2])) return;
      const id = match[2].toLowerCase();
      if (!threadId || id === threadId) result.push({ id, parts, directory, archived: directory === 'archived_sessions', sort: match[1] });
    });
  }
  return { items: result.sort((a,b) => b.sort.localeCompare(a.sort)), truncated: budget.left <= 0 };
}

async function loadSession(home, candidate, detail) {
  const file = await safePath(home, [candidate.directory ?? 'sessions', ...candidate.parts]);
  if (!file) return null;
  try {
    const window = detail
      ? await readSessionWindow(file, transcriptBytes)
      : { buffer: await readBounded(file, 128 * KiB, true), totalBytes: file.info.size, truncated: file.info.size > 128 * KiB };
    const session = parseSession(window.buffer, { ...candidate, info: file.info }, detail);
    if (session) {
      session.truncated = Boolean(session.truncated || window.truncated);
      session.totalBytes = window.totalBytes;
      session.readBytes = window.buffer.length;
      session.coverage = window.truncated ? 'head-tail' : 'full';
      session.archived = Boolean(candidate.archived);
    }
    return session;
  } catch (error) { if (missing(error)) return null; throw error; }
}

function decodeCursor(value, field) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 512) fail(`${field}游标无效`, 400);
  try {
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded) || typeof decoded.key !== 'string' || decoded.key.length > 500) fail(`${field}游标无效`, 400);
    return decoded.key;
  } catch { fail(`${field}游标无效`, 400); }
}

function encodeCursor(key) {
  return Buffer.from(JSON.stringify({ key }), 'utf8').toString('base64url');
}

export async function listCodexSessions(home, options, sourceId = 'managed') {
  const sessions = new Map();
  const candidates = await sessionCandidates(home);
  for (const candidate of candidates.items) {
    if (sessions.has(candidate.id)) continue;
    const session = await loadSession(home, candidate, false);
    if (session) sessions.set(session.id, { ...session, sourceId });
  }
  const items = [...sessions.values()].sort((a,b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
  if (options === undefined) return items;
  const limit = Number.isInteger(options.limit) ? Math.min(100, Math.max(1, options.limit)) : 50;
  const cursor = decodeCursor(options.cursor, 'Codex 会话');
  const start = cursor ? items.findIndex(item => `${item.updatedAt}\0${item.id}` < cursor) : 0;
  const offset = start < 0 ? items.length : start;
  const page = items.slice(offset, offset + limit);
  const hasMore = offset + page.length < items.length;
  return { items: page, hasMore, nextCursor: hasMore ? encodeCursor(`${page.at(-1).updatedAt}\0${page.at(-1).id}`) : null, total: items.length,
    scanTruncated: candidates.truncated };
}

export async function getCodexSession(home, threadId, sourceId = 'managed') {
  if (typeof threadId !== 'string' || !uuid.test(threadId)) fail('Codex 对话编号无效');
  for (const candidate of (await sessionCandidates(home, threadId.toLowerCase())).items) {
    const session = await loadSession(home, candidate, true);
    if (session) return { ...session, sourceId };
  }
  fail('找不到托管 Codex 对话', 404);
}

export async function getCodexSessionPage(home, threadId, sourceId = 'managed', cursor = null) {
  if (typeof threadId !== 'string' || !uuid.test(threadId)) fail('Codex 对话编号无效');
  const token = cursor === null || cursor === undefined || cursor === '' ? null : decodeCursor(cursor, 'Codex 会话内容');
  let offset = 0;
  for (const candidate of (await sessionCandidates(home, threadId.toLowerCase())).items) {
    const file = await safePath(home, [candidate.directory, ...candidate.parts]);
    if (!file) continue;
    if (token) {
      const parts = token.split(':');
      offset = Number(parts[2]);
      if (parts.length !== 3 || Number(parts[0]) !== file.info.size || Number(parts[1]) !== file.info.mtimeMs || !Number.isSafeInteger(offset) || offset < 0) {
        fail('Codex 会话内容已变更，请重新打开对话', 409);
      }
    }
    if (offset > file.info.size) fail('Codex 会话内容已变更，请重新打开对话', 409);
    const handle = await open(file.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.ino !== file.info.ino || info.dev !== file.info.dev || info.nlink > 1) fail('Codex 会话文件已变更，请刷新后重试', 409);
      const start = offset === 0 ? 0 : Math.min(info.size, offset + 1);
      const buffer = Buffer.alloc(Math.min(sessionPageBytes, Math.max(0, info.size - start)));
      const read = buffer.length ? await handle.read(buffer, 0, buffer.length, start) : { bytesRead: 0 };
      const available = buffer.subarray(0, read.bytesRead);
      let end = available.length;
      let lines = 0;
      const targetRecords = sessionPageRecords + (offset === 0 ? 1 : 0);
      for (let index = 0; index < available.length; index += 1) {
        if (available[index] === 10 && ++lines >= targetRecords) { end = index + 1; break; }
      }
      if (end === available.length && read.bytesRead === buffer.length && start + read.bytesRead < info.size && available.at(-1) !== 10) {
        const boundary = available.lastIndexOf(10);
        if (boundary < 0) fail('Codex 会话记录超过 4 MiB 分页上限', 413);
        end = boundary + 1;
      }
      const pageBytes = available.subarray(0, end);
      const nextOffset = start + pageBytes.length;
      const hasMore = nextOffset < info.size;
      const metaBytes = offset ? await readBounded(file, transcriptHeadBytes, true) : Buffer.alloc(0);
      let metadata = '';
      if (offset) {
        const newline = metaBytes.indexOf(10);
        if (newline < 0) fail('Codex 会话元数据无效', 409);
        metadata = metaBytes.subarray(0, newline + 1).toString('utf8');
      }
      const parsed = parseSession(Buffer.concat([Buffer.from(metadata), pageBytes]), { ...candidate, info }, true);
      if (!parsed) fail('Codex 会话内容无法解析', 409);
      const cursorKey = `${info.size}:${info.mtimeMs}:${nextOffset - 1}`;
      return { ...parsed, sourceId, totalBytes: info.size, readBytes: pageBytes.length,
        truncated: hasMore || parsed.truncated, coverage: 'paged', nextCursor: hasMore ? encodeCursor(cursorKey) : null };
    } finally { await handle.close(); }
  }
  fail('找不到 Codex 对话', 404);
}

// External history roots are read-only. Import copies the original rollout
// into the app-managed Codex home before the CLI is allowed to resume it.
export async function importCodexSession(sourceHome, managedHome, threadId) {
  if (typeof threadId !== 'string' || !uuid.test(threadId)) fail('Codex 对话编号无效');
  const candidates = (await sessionCandidates(sourceHome, threadId.toLowerCase())).items;
  const candidate = candidates[0];
  if (!candidate) fail('找不到 Codex 对话', 404);
  const source = await safePath(sourceHome, [candidate.directory, ...candidate.parts]);
  if (!source) fail('Codex 会话文件不可用', 404);
  const destinationRoot = resolve(managedHome);
  await mkdir(join(destinationRoot, candidate.directory, ...candidate.parts.slice(0, -1)), { recursive: true, mode: 0o700 });
  const destination = join(destinationRoot, candidate.directory, ...candidate.parts);
  try {
    await copyFile(source.path, destination, constants.COPYFILE_EXCL);
    return { copied: true };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = await safePath(destinationRoot, [candidate.directory, ...candidate.parts]);
    if (!existing || existing.info.size !== source.info.size || await fileDigest(existing.path) !== await fileDigest(source.path)) {
      fail('托管 Codex 中存在不同内容的同编号会话，拒绝覆盖', 409);
    }
    return { copied: false };
  }
}

export async function listWorkspaceFiles(dataDir, id, options) {
  if (typeof id !== 'string' || !uuid.test(id)) fail('工作区编号无效');
  const root = await safePath(dataDir, ['workspaces', id], true);
  if (!root) return options === undefined ? [] : { items: [], hasMore: false, nextCursor: null, total: 0, scanTruncated: false };
  const paths = [];
  let pathLimitReached = false;
  const scanTruncated = await enumerate(root.path, 10, { left: 12000 }, parts => {
    if (paths.length >= 5000) pathLimitReached = true;
    else paths.push(parts);
  });
  const result = [];
  for (const parts of paths) {
    const file = await safePath(root.path, parts);
    if (file) result.push({ path: parts.join('/'), size: file.info.size, updatedAt: file.info.mtime.toISOString(), previewable: file.info.size <= previewBytes });
  }
  const items = result.sort((a,b) => a.path.localeCompare(b.path));
  if (options === undefined) {
    Object.defineProperty(items, 'scanTruncated', { value: scanTruncated || pathLimitReached, enumerable: false });
    return items;
  }
  const limit = Number.isInteger(options.limit) ? Math.min(100, Math.max(1, options.limit)) : 100;
  const cursor = decodeCursor(options.cursor, '工作区文件');
  const matchedOffset = cursor ? items.findIndex(item => item.path > cursor) : 0;
  const offset = cursor && matchedOffset < 0 ? items.length : matchedOffset;
  const page = items.slice(offset, offset + limit);
  const hasMore = offset + page.length < items.length;
  return { items: page, hasMore, nextCursor: hasMore ? encodeCursor(page.at(-1).path) : null, total: items.length, scanTruncated: scanTruncated || pathLimitReached };
}

export async function readWorkspaceFile(dataDir, id, input) {
  if (typeof id !== 'string' || !uuid.test(id)) fail('工作区编号无效');
  const parts = typeof input === 'string' && input.length <= 1000 ? input.split('/') : [];
  if (!parts.length || parts.length > 11 || parts.some(part => !part || !safeName(part) || basename(part) !== part)) fail('文件路径无效或不允许预览', 400);
  const file = await safePath(dataDir, ['workspaces', id, ...parts]);
  if (!file) fail('文件不存在或不允许预览', 404);
  const buffer = await readBounded(file, previewBytes).catch(error => { if (missing(error)) fail('文件不存在',404); throw error; });
  if (buffer.includes(0)) fail('二进制文件不支持在线预览', 415);
  return { path: parts.join('/'), size: buffer.length, content: decode(buffer), updatedAt: file.info.mtime.toISOString() };
}

// Build the bounded, read-only view that workflow expressions can consume.
// The browser API and the runner share the same file and transcript readers so
// a graph sees exactly the content that the workspace panel is allowed to show.
export async function readWorkspaceSnapshot(dataDir, codexHome, id, threadId, executionEvents = [], projectRoot = null) {
  const home = typeof codexHome === 'string' ? codexHome : codexHome?.path;
  const sourceId = typeof codexHome === 'string' ? 'managed' : (codexHome?.sourceId ?? codexHome?.id ?? 'managed');
  const [listed, session] = await Promise.all([
    listWorkspaceFiles(dataDir, id),
    threadId && home ? getCodexSession(home, threadId, sourceId).catch(error => error.status === 404 ? null : Promise.reject(error)) : null,
  ]);
  const files = [];
  let remaining = 1024 * 1024;
  for (const file of listed) {
    if (!file.previewable || file.size > remaining) continue;
    try {
      const content = await readWorkspaceFile(dataDir, id, file.path);
      const size = Buffer.byteLength(content.content);
      if (size > remaining) continue;
      files.push(content);
      remaining -= size;
    } catch (error) {
      if (error.status !== 404 && error.status !== 409 && error.status !== 413) throw error;
    }
  }
  const projectFiles = projectRoot ? await readProjectSnapshot(projectRoot, await listProjectFiles(projectRoot)) : [];
  return {
    threadId: threadId ?? null,
    codexSourceId: sourceId,
    historyAvailable: Boolean(session),
    messages: session?.messages ?? [],
    events: session?.events ?? [],
    executionEvents,
    files: [...files.map(file => ({ ...file, source: 'workspace' })), ...projectFiles.map(file => ({ ...file, source: 'project' }))],
    fileCatalog: listed.map(({ path, size, updatedAt, previewable }) => ({ path, size, updatedAt, previewable })),
    filesIncluded: files.length,
    filesAvailable: listed.length,
    filesTruncated: files.length < listed.filter(file => file.previewable && file.size <= previewBytes).length,
    truncated: Boolean(session?.truncated) || listed.length > files.length,
    sessionCoverage: session?.coverage ?? 'unavailable',
    sessionBytes: session?.totalBytes ?? null,
    sessionReadBytes: session?.readBytes ?? null,
    sessionMessageCount: session?.messageCount ?? 0,
    sessionEventCount: session?.eventCount ?? 0,
    fileScanTruncated: Boolean(listed.scanTruncated),
  };
}
