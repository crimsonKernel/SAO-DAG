import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { configuredProjectRoots, listProjectFiles, readProjectFile, resolveProjectRoot } from '../lib/project-roots.mjs';

test('项目目录白名单只暴露安全的 UTF-8 文件并拒绝链接逃逸', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sao-project-root-'));
  try {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'main.js'), 'export const ok = true;');
    await writeFile(join(root, '.env'), 'SECRET=hidden');
    await writeFile(join(root, 'private.pem'), 'PRIVATE');
    const outside = await mkdtemp(join(tmpdir(), 'sao-project-outside-'));
    await writeFile(join(outside, 'escape.txt'), 'outside');
    await symlink(outside, join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    const project = await resolveProjectRoot([{ id: 'main', path: root }], 'main');
    assert.deepEqual((await listProjectFiles(project)).map(item => item.path), ['src/main.js']);
    assert.equal((await readProjectFile(project, 'src/main.js')).content, 'export const ok = true;');
    await assert.rejects(() => readProjectFile(project, 'link/escape.txt'), /不存在|不允许/);
    await assert.rejects(() => readProjectFile(project, '.env'), /无效|不允许/);
    await rm(outside, { recursive: true, force: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('SAO_PROJECT_ROOTS 解析稳定编号并拒绝重复和危险编号', () => {
  assert.deepEqual(configuredProjectRoots('repo=C:\\work;docs=C:\\docs').map(item => item.id), ['repo', 'docs']);
  assert.throws(() => configuredProjectRoots('repo=C:\\a;repo=C:\\b'), /无效或重复/);
  assert.throws(() => configuredProjectRoots('constructor=C:\\a'), /无效或重复/);
});
