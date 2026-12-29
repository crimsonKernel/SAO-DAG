import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { getCodexSession, getCodexSessionPage, listCodexSessions, listWorkspaceFiles, readWorkspaceFile, readWorkspaceSnapshot } from '../lib/workspace-content.mjs';

const thread = '123e4567-e89b-12d3-a456-426614174000';

test('托管 Codex 会话解析消息、工具活动并隐藏启动上下文', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sao-content-'));
  try {
    const sessionDir = join(root, 'sessions', '2026', '12', '27');
    await mkdir(sessionDir, { recursive: true });
    const file = join(sessionDir, `rollout-2026-12-27T01-02-03-${thread}.jsonl`);
    const rows = [
      { type: 'session_meta', payload: { id: thread, timestamp: '2026-12-27T01:02:03Z', cwd: 'C:\\work', cli_version: '0.141.0' } },
      { type: 'event_msg', timestamp: '2026-12-27T01:02:04Z', payload: { type: 'user_message', message: '请整理报告' } },
      { type: 'response_item', timestamp: '2026-12-27T01:02:05Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已经整理完成' }] } },
      { type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call-1', arguments: { command: 'git status --short', api_key: 'do-not-display' } } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-1', output: 'clean working tree' } },
      { type: 'event_msg', payload: { type: 'exec_command_end', exit_code: 0, command: 'git status --short' } },
      { type: 'event_msg', payload: { type: 'agent_reasoning', text: '不应展示推理原文' } },
    ];
    await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const listed = await listCodexSessions(root);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, thread);
    assert.equal(listed[0].title, '请整理报告');
    const detail = await getCodexSession(root, thread);
    assert.deepEqual(detail.messages.map(item => item.text), ['请整理报告', '已经整理完成']);
    assert.equal(detail.events[0].type, 'tool_call');
    assert.equal(detail.events[0].name, 'shell');
    assert.match(detail.events[0].input, /git status/);
    assert.match(detail.events[0].input, /\[已隐藏\]/);
    assert.equal(detail.events[1].output, 'clean working tree');
    assert.equal(detail.events[2].activityType, 'exec_command');
    assert.equal(detail.events[2].phase, 'end');
    assert.equal(detail.events[2].summary, '退出码 0');
    assert.doesNotMatch(JSON.stringify(detail), /不应展示推理原文/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('超长 Codex 会话保留头部元数据与最新消息和工具，并报告读取范围', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sao-content-tail-'));
  try {
    const sessionDir = join(root, 'sessions', '2026', '12', '27');
    await mkdir(sessionDir, { recursive: true });
    const file = join(sessionDir, `rollout-2026-12-27T01-02-03-${thread}.jsonl`);
    const prefix = `${JSON.stringify({ type:'session_meta', payload:{ id:thread, cli_version:'0.141.0' } })}\n`;
    const filler = `${JSON.stringify({ type:'unknown_large_record', payload:{ data:'x'.repeat(900*1024) } })}\n`;
    const latest = [
      { type:'event_msg', timestamp:'2026-12-27T03:00:00Z', payload:{ type:'user_message', message:'最新一轮请求' } },
      { type:'response_item', timestamp:'2026-12-27T03:00:01Z', payload:{ type:'function_call', name:'shell', call_id:'latest-call', arguments:{ command:'最后一次命令' } } },
      { type:'response_item', timestamp:'2026-12-27T03:00:02Z', payload:{ type:'message', role:'assistant', content:[{ type:'output_text', text:'最新一轮结果' }] } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n';
    await writeFile(file, prefix + filler.repeat(38) + latest);
    const detail = await getCodexSession(root, thread);
    assert.equal(detail.messages.at(-2).text, '最新一轮请求');
    assert.equal(detail.messages.at(-1).text, '最新一轮结果');
    assert.equal(detail.events.at(-1).callId, 'latest-call');
    assert.equal(detail.coverage, 'head-tail');
    assert.equal(detail.truncated, true);
    assert.ok(detail.totalBytes > detail.readBytes);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('会话文件末尾没有换行时仍读取最后一条完整消息', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sao-content-eof-'));
  try {
    const sessionDir = join(root, 'sessions', '2026', '12', '27');
    await mkdir(sessionDir, { recursive: true });
    const file = join(sessionDir, `rollout-2026-12-27T01-02-03-${thread}.jsonl`);
    await writeFile(file, [
      { type:'session_meta', payload:{ id:thread } },
      { type:'event_msg', payload:{ type:'user_message', message:'末尾无换行请求' } },
      { type:'response_item', payload:{ type:'message', role:'assistant', content:[{ type:'output_text', text:'仍应完整显示' }] } },
    ].map(row => JSON.stringify(row)).join('\n'));
    const detail = await getCodexSession(root, thread);
    assert.deepEqual(detail.messages.map(row => row.text), ['末尾无换行请求','仍应完整显示']);
    assert.equal(detail.truncated, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('从归档会话目录发现历史并在工具活动摘要中隐藏常见凭据', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sao-archive-'));
  try {
    const sessionDir = join(root, 'archived_sessions', '2026', '12', '27');
    await mkdir(sessionDir, { recursive: true });
    const file = join(sessionDir, `rollout-2026-12-27T01-02-03-${thread}.jsonl`);
    await writeFile(file, [
      { type:'session_meta', payload:{ id:thread } },
      { type:'event_msg', payload:{ type:'user_message', message:'归档对话还可以打开，临时 token=message-secret-value-123456' } },
      { type:'response_item', payload:{ type:'function_call', name:'shell', arguments:{ command:'connect', token:'Bearer abcdefghijklmnopqrstuvwxyz', aws:'AKIA1234567890ABCDEF', jwt:'eyJabcdefghijk.abcdefghijk.abcdefghijk', url:'https://alice:secret@internal.example' } } },
      { type:'response_item', payload:{ type:'function_call_output', output:'-----BEGIN RSA PRIVATE KEY-----\nprivate-material\n-----END RSA PRIVATE KEY-----' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const listed = await listCodexSessions(root);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].archived, true);
    const detail = await getCodexSession(root, thread);
    assert.equal(detail.archived, true);
    const rendered = JSON.stringify(detail);
    for (const secret of ['message-secret-value-123456', 'abcdefghijklmnopqrstuvwxyz', 'AKIA1234567890ABCDEF', 'eyJabcdefghijk.abcdefghijk.abcdefghijk', 'alice:secret', 'private-material']) {
      assert.equal(rendered.includes(secret), false, `未隐藏凭据：${secret}`);
    }
    assert.match(rendered, /已隐藏凭据/);
    assert.match(rendered, /已隐藏私钥/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Codex 会话分页可稳定遍历超过 100 条记录且不重复', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sao-session-pages-'));
  try {
    const sessionDir = join(root, 'sessions', '2026', '12', '27');
    await mkdir(sessionDir, { recursive: true });
    const ids = Array.from({ length: 105 }, (_, index) => `123e4567-e89b-12d3-a456-${String(index).padStart(12, '0')}`);
    for (const [index, id] of ids.entries()) {
      await writeFile(join(sessionDir, `rollout-2026-12-${String(index + 1).padStart(2, '0')}T01-02-03-${id}.jsonl`),
        `${JSON.stringify({ type:'session_meta', payload:{ id, timestamp:`2026-12-${String(index + 1).padStart(2, '0')}T01:02:03Z` } })}\n`);
    }
    const seen = [];
    let cursor = null;
    do {
      const page = await listCodexSessions(root, { limit: 17, cursor });
      seen.push(...page.items.map(item => item.id));
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    } while (cursor);
    assert.equal(seen.length, 105);
    assert.equal(new Set(seen).size, 105);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('长 Codex 会话详情支持按文件偏移继续读取中段记录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sao-session-content-pages-'));
  try {
    const sessionDir = join(root, 'sessions', '2026', '12', '28');
    await mkdir(sessionDir, { recursive: true });
    const rows = [{ type:'session_meta', payload:{ id:thread, timestamp:'2026-12-28T01:02:03Z' } }];
    for (let index = 0; index < 230; index += 1) {
      rows.push({ type:'event_msg', timestamp:`2026-12-28T01:02:${String(index % 60).padStart(2,'0')}Z`, payload:{ type:'user_message', message:`第 ${index} 条消息` } });
    }
    const file = join(sessionDir, `rollout-2026-12-28T01-02-03-${thread}.jsonl`);
    await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const first = await getCodexSessionPage(root, thread);
    assert.equal(first.messages[0].text, '第 0 条消息');
    assert.equal(first.truncated, true);
    assert.ok(first.nextCursor);
    const second = await getCodexSessionPage(root, thread, 'managed', first.nextCursor);
    assert.equal(second.messages[0].text, '第 100 条消息');
    assert.equal(second.messages.at(-1).text, '第 199 条消息');
    assert.ok(second.nextCursor);
    const third = await getCodexSessionPage(root, thread, 'managed', second.nextCursor);
    assert.equal(third.messages[0].text, '第 200 条消息');
    assert.equal(third.messages.at(-1).text, '第 229 条消息');
    assert.equal(third.nextCursor, null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('工作空间文件分页能发现第 101 个以后的文件', async () => {
  const data = await mkdtemp(join(tmpdir(), 'sao-file-pages-'));
  const id = thread;
  try {
    const root = join(data, 'workspaces', id);
    await mkdir(root, { recursive: true });
    for (let index = 0; index < 205; index++) await writeFile(join(root, `report-${String(index).padStart(3, '0')}.md`), `报告 ${index}`);
    const seen = [];
    let cursor = null;
    do {
      const page = await listWorkspaceFiles(data, id, { limit: 37, cursor });
      seen.push(...page.items.map(item => item.path));
      cursor = page.nextCursor;
      if (!page.hasMore) break;
    } while (cursor);
    assert.equal(seen.length, 205);
    assert.equal(new Set(seen).size, 205);
    assert.ok(seen.includes('report-204.md'));
  } finally { await rm(data, { recursive: true, force: true }); }
});

test('工作流工作空间快照汇集会话消息、工具活动和可预览项目文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sao-snapshot-'));
  try {
    const sessionDir = join(root, 'codex', 'sessions', '2026', '12', '28');
    const workspaceId = '123e4567-e89b-12d3-a456-426614174001';
    await mkdir(sessionDir, { recursive: true });
    await mkdir(join(root, 'workspaces', workspaceId), { recursive: true });
    await writeFile(join(sessionDir, `rollout-2026-12-28T01-02-03-${thread}.jsonl`), [
      { type: 'session_meta', payload: { id: thread, timestamp: '2026-12-28T01:02:03Z' } },
      { type: 'event_msg', payload: { type: 'user_message', message: '读取项目结构' } },
      { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: { command: 'ls' } } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '发现 readme' }] } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    await writeFile(join(root, 'workspaces', workspaceId, 'report.md'), '项目报告正文');
    const snapshot = await readWorkspaceSnapshot(root, join(root, 'codex'), workspaceId, thread,
      [{ provider: 'codex', event: { type: 'turn.completed' } }]);
    assert.equal(snapshot.messages.at(-1).text, '发现 readme');
    assert.equal(snapshot.events[0].name, 'shell');
    assert.equal(snapshot.files[0].content, '项目报告正文');
    assert.equal(snapshot.executionEvents[0].event.type, 'turn.completed');
    assert.equal(snapshot.sessionCoverage, 'full');
    assert.ok(snapshot.sessionBytes > 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('工作区文件 API 限定根目录、拒绝符号链接和敏感文件', async () => {
  const data = await mkdtemp(join(tmpdir(), 'sao-files-'));
  const id = thread;
  try {
    const root = join(data, 'workspaces', id);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'result.md'), '# 结果');
    await writeFile(join(root, '.env'), 'SECRET=never');
    const outside = join(data, 'outside');
    await mkdir(outside);
    await writeFile(join(outside, 'out.txt'), 'outside');
    await symlink(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.deepEqual((await listWorkspaceFiles(data, id)).map(item => item.path), ['result.md']);
    assert.equal((await readWorkspaceFile(data, id, 'result.md')).content, '# 结果');
    await assert.rejects(() => readWorkspaceFile(data, id, '../outside.txt'), /无效|不允许/);
    await assert.rejects(() => readWorkspaceFile(data, id, 'escape/out.txt'), /不存在|不允许/);
    await assert.rejects(() => readWorkspaceFile(data, id, '.env'), /无效|不允许/);
  } finally { await rm(data, { recursive: true, force: true }); }
});

test('会话来源标识和扫描上限会返回给调用方', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sao-session-source-'));
  try {
    const sessionDir = join(root, 'sessions', '2026', '12', '27');
    await mkdir(sessionDir, { recursive: true });
    for (let index = 0; index < 12001; index += 1) {
      const id = `123e4567-e89b-12d3-a456-${String(index).padStart(12, '0')}`;
      await writeFile(join(sessionDir, `rollout-${String(index).padStart(6, '0')}-${id}.jsonl`),
        `${JSON.stringify({ type:'session_meta', payload:{ id } })}\n`);
    }
    const page = await listCodexSessions(root, { limit: 1 }, 'external-team');
    assert.equal(page.items[0].sourceId, 'external-team');
    assert.equal(page.scanTruncated, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
