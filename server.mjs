import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configuredCodexHomes, createExecutors, managedCodexHome } from './lib/executors.mjs';
import { getCodexSession, getCodexSessionPage, importCodexSession, listCodexSessions, listWorkspaceFiles, readWorkspaceFile } from './lib/workspace-content.mjs';
import { fail, isObject, planGraph, RequestError, starterGraph, text } from './lib/graph.mjs';
import { Runner } from './lib/runner.mjs';
import { Store } from './lib/store.mjs';
import { configuredProjectRoots, listProjectFiles, readProjectFile, resolveProjectRoot } from './lib/project-roots.mjs';

const env = process.env;
const root = fileURLToPath(new URL('.', import.meta.url));
const localHosts = new Set(['127.0.0.1', 'localhost', '::1']);
const loopbackNames = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
function integer(key, fallback, low, high) {
  const value = env[key] === undefined ? fallback : Number(env[key]);
  if (!Number.isInteger(value) || value < low || value > high) throw new Error(`${key} 需要 ${low} 至 ${high} 的整数`);
  return value;
}
const host = env.SAO_HOST ?? '127.0.0.1';
const port = integer('SAO_PORT', 8787, 1, 65535);
const secureCookie = env.SAO_SECURE_COOKIE ?? (env.SAO_ORIGIN ? '1' : '0');
if (!['0', '1'].includes(secureCookie)) throw new Error('SAO_SECURE_COOKIE 只支持 0 或 1');
let publicOrigin;
if (env.SAO_ORIGIN) {
  const url = new URL(env.SAO_ORIGIN);
  if (url.protocol !== 'https:' || url.origin !== env.SAO_ORIGIN || secureCookie !== '1') throw new Error('SAO_ORIGIN 必须是无尾斜杠的 HTTPS 源地址，并启用安全 Cookie');
  publicOrigin = url.origin;
}
if (secureCookie === '1' && !publicOrigin) throw new Error('启用安全 Cookie 时必须配置 SAO_ORIGIN');
if (!localHosts.has(host) && !publicOrigin) throw new Error('非回环监听需要配置 SAO_ORIGIN 和 HTTPS 反向代理');
const token = env.SAO_ACCESS_TOKEN;
if (!token || token.length < 32 || token.length > 256 || /\s/.test(token)) throw new Error('SAO_ACCESS_TOKEN 需要 32 至 256 位且不能包含空白字符');
const maxRuns = integer('SAO_MAX_RUNS', 2, 1, 16);
const maxNodes = integer('SAO_MAX_NODES', 4, 1, 16);
const dataDir = env.SAO_DATA_DIR ? resolve(env.SAO_DATA_DIR) : resolve(root, 'data');
const codexHome = managedCodexHome(dataDir);
const codexHomes = configuredCodexHomes(dataDir);
const projectRoots = await Promise.all(configuredProjectRoots().map(async item => ({
  ...item, path: (await resolveProjectRoot([item], item.id)).path,
})));
const store = new Store(dataDir);
const executors = createExecutors({ dataDir });
const runner = new Runner({ store, executors, dataDir, maxRuns, maxNodes, projectRoots, codexHomes });
store.recover();

const sessionTtl = 8 * 3600;
const digest = input => createHash('sha256').update(input).digest();
const tokenDigest = digest(token);
const sessions = new Map();
const failures = new Map();
const cookieName = secureCookie === '1' ? '__Host-sao_session' : 'sao_session';
const cookie = (id, seconds) => `${cookieName}=${id}; Max-Age=${seconds}; Path=/; HttpOnly; SameSite=Strict${secureCookie === '1' ? '; Secure' : ''}`;
const isToken = value => typeof value === 'string' && value.length <= 256 && timingSafeEqual(tokenDigest, digest(value));
const sessionId = req => req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
const authenticated = req => isToken(req.headers.authorization?.replace(/^Bearer /, '')) && req.headers.authorization.startsWith('Bearer ')
  || (sessions.get(sessionId(req)) ?? 0) > Date.now();
const authCleanup = setInterval(() => {
  const now = Date.now();
  for (const [id, expiry] of sessions) if (expiry <= now) sessions.delete(id);
  for (const [id, failure] of failures) if (failure.until <= now) failures.delete(id);
}, 60000).unref();

function getRequestOrigin(req) {
  if (publicOrigin) {
    let url;
    try { url = new URL(`https://${req.headers.host}`); } catch { fail('无效的 Host', 403); }
    if (!req.headers.host || url.origin !== publicOrigin || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) fail('无效的 Host', 403);
    return publicOrigin;
  }
  let url;
  try { url = new URL(`http://${req.headers.host}`); } catch { fail('无效的 Host', 403); }
  if (!req.headers.host || !loopbackNames.has(url.hostname) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash || Number(url.port || 80) !== port) fail('无效的 Host', 403);
  return url.origin;
}

function write(res, status, data) {
  const payload = data === undefined ? undefined : JSON.stringify(data);
  if (payload !== undefined) res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.writeHead(status);
  res.end(payload);
}
const maxBody = 1024 * 1024;
async function readBody(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) fail('请发送 application/json', 415);
  if (Number(req.headers['content-length']) > maxBody) fail('请求体超过 1 MB', 413);
  const chunks = [];
  let size = 0;
  // Leave the socket writable if a chunked request exceeds the limit.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) fail('请求体超过 1 MB', 413);
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('请求体不是有效的 JSON'); }
  if (!isObject(data)) fail('请求体必须是 JSON 对象');
  return data;
}

const types = new Map([['.html', 'text/html; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'], ['.mjs', 'text/javascript; charset=utf-8'], ['.svg', 'image/svg+xml']]);
const allowed = new Set(['/index.html', '/styles.css', '/app.js', '/favicon.svg', '/lib/graph.mjs']);
const routes = {
  workflows: { table: 'workflows', title: '工作流' },
  presets: { table: 'presets', title: '预设' },
  templates: { table: 'templates', title: '模板' },
};
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const projectRootIdPattern = /^[a-zA-Z_][a-zA-Z0-9_-]{0,79}$/;
const getName = name => text(name, '名称', 120).trim();

async function handle(req, res) {
  if (!req.url?.startsWith('/') || req.url.startsWith('//')) fail('无效请求');
  const { pathname } = new URL(req.url, 'http://127.0.0.1');
  const method = req.method;
  const read = method === 'GET' || method === 'HEAD';
  if (pathname === '/healthz' && read) return write(res, 200, { status: 'ok' });
  const expectedOrigin = getRequestOrigin(req);
  if (!read && ((req.headers.origin && req.headers.origin !== expectedOrigin) || req.headers['sec-fetch-site'] === 'cross-site')) fail('禁止跨站请求', 403);

  if (!pathname.startsWith('/api/')) {
    const path = pathname === '/' ? '/index.html' : pathname;
    if (!read || (!allowed.has(path) && !/^\/ui\/[a-z0-9/_-]+\.(js|css)$/i.test(path))) fail('页面不存在', 404);
    let file;
    try { file = readFileSync(resolve(root, `.${path}`)); } catch (error) {
      if (error.code === 'ENOENT') fail('文件不存在', 404);
      throw error;
    }
    res.writeHead(200, { 'Content-Type': types.get(path.slice(path.lastIndexOf('.'))), 'Content-Length': file.length });
    return res.end(read && method === 'HEAD' ? undefined : file);
  }
  if (pathname === '/api/session') {
    if (method === 'GET') return write(res, 200, { authenticated: authenticated(req) });
    if (method === 'DELETE') {
      sessions.delete(sessionId(req));
      res.setHeader('Set-Cookie', cookie('', 0));
      return write(res, 204);
    }
    if (method === 'POST') {
      const body = await readBody(req);
      const ip = req.socket.remoteAddress;
      const now = Date.now();
      let failure = failures.get(ip);
      if (!failure || failure.until < now) failure = { count: 0, until: now + 60000 };
      if (failure.count >= 12) fail('登录尝试过多，请一分钟后重试', 429);
      if (!isToken(body.token)) {
        failure.count++;
        if (failures.size < 5000 || failures.has(ip)) failures.set(ip, failure);
        fail('访问令牌错误', 401);
      }
      failures.delete(ip);
      sessions.delete(sessionId(req));
      if (sessions.size >= 2000) sessions.delete(sessions.keys().next().value);
      const id = randomBytes(32).toString('base64url');
      sessions.set(id, now + sessionTtl * 1000);
      res.setHeader('Set-Cookie', cookie(id, sessionTtl));
      return write(res, 200, { authenticated: true });
    }
    fail('不支持的操作', 405);
  }
  if (!authenticated(req)) fail('请先登录', 401);

  const [, , collection, id, action, extra] = pathname.split('/');
  const importing = collection === 'workspaces' && method === 'POST' && id === 'import' && !action;
  if (extra !== undefined || (!importing && id !== undefined &&
      !((collection === 'project-roots' && projectRootIdPattern.test(id)) || idPattern.test(id)))) fail('接口不存在', 404);
  if (!id && method === 'GET') {
    if (collection === 'status') return write(res, 200, { executor: await executors.status(), codexSources: codexHomes.map(({ id, label, managed }) => ({ id, label, managed })), ...store.counts() });
    if (collection === 'metrics') {
      const query = new URL(req.url, 'http://127.0.0.1').searchParams;
      const from = query.get('from');
      const to = query.get('to');
      const validDate = value => value === null || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value) && Number.isFinite(Date.parse(value));
      if (!validDate(from) || !validDate(to) || (from && to && from >= to)) fail('运营指标时间范围需要有效的 UTC 时间戳，且开始时间必须早于结束时间');
      return write(res, 200, store.metrics({ from, to }));
    }
    if (collection === 'project-roots') return write(res, 200, await Promise.all(projectRoots.map(async item => {
      const root = await resolveProjectRoot(projectRoots, item.id);
      return { id: root.id, path: root.path, files: await listProjectFiles(root) };
    })));
    if (collection === 'codex-sources') return write(res, 200, codexHomes.map(({ id, label, managed }) => ({ id, label, managed, readOnly: !managed })));
    if (['workflows', 'presets', 'workspaces', 'templates', 'runs'].includes(collection)) return write(res, 200, store[collection]());
    if (collection === 'codex-library') {
      const query = new URL(req.url, 'http://127.0.0.1').searchParams;
      const sourceId = query.get('source') || 'managed';
      const source = codexHomes.find(item => item.id === sourceId);
      if (!source) fail('Codex 历史来源不可用', 404);
      const limitText = query.get('limit');
      const limit = limitText === null ? undefined : Number(limitText);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) fail('Codex 会话分页大小需要为 1 至 100 的整数');
      const page = await listCodexSessions(source.path, { limit: limit ?? 50, cursor: query.get('cursor') }, source.id);
      return write(res, 200, limitText === null && !query.has('cursor') ? page.items : { ...page, source: { id: source.id, label: source.label } });
    }
  }
  if (collection === 'codex-library' && method === 'GET' && id && !action) {
    const sourceId = new URL(req.url, 'http://127.0.0.1').searchParams.get('source') || 'managed';
    const source = codexHomes.find(item => item.id === sourceId);
    if (!source) fail('Codex 历史来源不可用', 404);
    const cursor = new URL(req.url, 'http://127.0.0.1').searchParams.get('cursor');
    return write(res, 200, cursor ? await getCodexSessionPage(source.path, id, source.id, cursor) : await getCodexSessionPage(source.path, id, source.id));
  }
  if (collection === 'workspaces' && method === 'GET' && id && action === 'content') {
    const workspace = store.getWorkspace(id);
    const threadId = store.conversation(id, 'codex');
    const source = codexHomes.find(item => item.id === workspace.codexSourceId);
    const [filePage, session] = await Promise.all([listWorkspaceFiles(dataDir, id, { limit: 100 }), threadId && source ?
      getCodexSession(source.path, threadId, source.id).catch(error => { if (error.status !== 404) throw error; return null; }) : null]);
    const projectRoot = workspace.projectRootId ? await resolveProjectRoot(projectRoots, workspace.projectRootId).catch(error => error.status === 409 ? null : Promise.reject(error)) : null;
    const projectFiles = projectRoot ? await listProjectFiles(projectRoot) : [];
    return write(res, 200, { workspace, files: filePage.items, filePage, filesTruncated: filePage.total > filePage.items.length, projectFiles, projectRoot: projectRoot ? { id: projectRoot.id, path: projectRoot.path } : null,
      codexSource: source ? { id: source.id, label: source.label, managed: source.managed } : null,
      projectRootUnavailable: Boolean(workspace.projectRootId && !projectRoot), threadId: threadId ?? null, messages: session?.messages ?? [], truncated: session?.truncated ?? false,
      sessionCoverage: session?.coverage ?? 'unavailable', sessionBytes: session?.totalBytes ?? null, sessionReadBytes: session?.readBytes ?? null,
      sessionMessageCount: session?.messageCount ?? 0, sessionEventCount: session?.eventCount ?? 0,
      fileScanTruncated: Boolean(filePage.scanTruncated),
      events: session?.events ?? [], executionEvents: store.workspaceEvents(id), historyAvailable: Boolean(session) });
  }
  if (collection === 'workspaces' && method === 'GET' && id && action === 'files') {
    const query = new URL(req.url, 'http://127.0.0.1').searchParams;
    const limitText = query.get('limit');
    const limit = limitText === null ? undefined : Number(limitText);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) fail('工作区文件分页大小需要为 1 至 100 的整数');
    return write(res, 200, await listWorkspaceFiles(dataDir, id, { limit, cursor: query.get('cursor') }));
  }
  if (collection === 'workspaces' && method === 'GET' && id && action === 'file') {
    const workspace = store.getWorkspace(id);
    const query = new URL(req.url, 'http://127.0.0.1').searchParams;
    return write(res, 200, { workspace, ...await readWorkspaceFile(dataDir, id, query.get('path') ?? '') });
  }
  if (collection === 'project-roots' && method === 'GET' && id && action === 'file') {
    const project = await resolveProjectRoot(projectRoots, id);
    const query = new URL(req.url, 'http://127.0.0.1').searchParams;
    return write(res, 200, await readProjectFile(project, query.get('path') ?? ''));
  }
  if (!action && !importing) {
    if (method === 'GET' && id && collection === 'runs') return write(res, 200, store.getRun(id));
    if (method === 'GET' && id && collection === 'workflows') return write(res, 200, store.getWorkflow(id));
    if (method === 'DELETE' && id && Object.hasOwn(routes, collection)) {
      const { table, title } = routes[collection];
      store.remove(table, id, title);
      return write(res, 204);
    }
    if (collection === 'workflows' && ((method === 'POST' && !id) || (method === 'PUT' && id))) {
      const body = await readBody(req);
      const name = getName(body.name);
      const graph = method === 'POST' ? body.graph ?? starterGraph() : body.graph;
      planGraph(graph, { projectRootExists: id => projectRoots.some(root => root.id === id),
        codexSourceExists: id => codexHomes.some(root => root.id === id) });
      if (!id) return write(res, 201, store.createWorkflow(name, graph));
      if (!Number.isSafeInteger(body.revision) || body.revision < 1) fail('请提供有效的工作流修订号');
      return write(res, 200, store.updateWorkflow(id, name, graph, body.revision));
    }
    if (collection === 'presets' && ((method === 'POST' && !id) || (method === 'PUT' && id))) {
      const { kind, name, content } = await readBody(req);
      if (!['prompt', 'skill'].includes(kind)) fail('请指定预设类型');
      return write(res, id ? 200 : 201, store.savePreset(id, kind, getName(name), text(content, '预设内容', 50000)));
    }
    if (collection === 'templates' && method === 'POST' && !id) {
      const { workflowId, name, description = '' } = await readBody(req);
      if (typeof workflowId !== 'string' || !idPattern.test(workflowId)) fail('请指定工作流');
      const { graph } = store.getWorkflow(workflowId);
      const { snapshot } = runner.prepare(graph, store.presetMap());
      return write(res, 201, store.createTemplate(getName(name), text(description, '模板说明', 1000, { empty: true }), graph, snapshot));
    }
  }
  if (method === 'POST' && id && action) {
    if (action === 'run' && (collection === 'workflows' || collection === 'templates')) {
      const body = await readBody(req);
      const source = collection === 'workflows' ? store.getWorkflow(id) : store.getTemplate(id);
      const run = await runner.enqueue({ name: source.name, graph: source.graph, presets: source.presets ?? store.presetMap(),
        submittedInputs: body.inputs, workflowId: collection === 'workflows' ? id : null,
        templateId: collection === 'templates' ? id : null, templateVersion: collection === 'templates' ? source.version : 1 });
      return write(res, 202, run);
    }
    if (collection === 'templates' && action === 'instantiate') {
      const { name } = await readBody(req);
      return write(res, 201, store.instantiateTemplate(id, name === undefined ? undefined : getName(name)));
    }
    if (collection === 'runs' && action === 'rerun') {
      await readBody(req);
      return write(res, 202, await runner.enqueue(store.runSnapshot(id)));
    }
    if (collection === 'runs' && action === 'cancel') {
      await readBody(req);
      return write(res, 200, runner.cancel(id));
    }
    if (collection === 'runs' && action === 'review') {
      const body = await readBody(req);
      const validText = (value, field, max, { empty = false } = {}) => {
        if (typeof value !== 'string' || value.length > max || (!empty && !value.trim()) || value.includes('\0')) fail(`${field}填写无效`);
        return value.trim();
      };
      const status = body.status;
      if (!['unassigned', 'in_progress', 'closed'].includes(status)) fail('复盘状态无效');
      const category = validText(body.category, '原因分类', 80);
      const owner = validText(body.owner, '责任人', 120, { empty: true });
      const nextStep = validText(body.nextStep, '下一步', 1000, { empty: true });
      const dueAt = body.dueAt === '' || body.dueAt === null ? null : body.dueAt;
      if (dueAt !== null && (typeof dueAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(dueAt) || !Number.isFinite(Date.parse(dueAt)))) fail('截止时间需要有效的 UTC 时间戳');
      if (!Array.isArray(body.evidence) || body.evidence.length > 30) fail('复盘证据列表无效');
      const evidence = body.evidence.map(item => ({ label: validText(item?.label, '证据名称', 120), url: validText(item?.url, '证据链接', 2000, { empty: true }) }));
      if (status === 'closed' && !evidence.length) fail('关闭复盘前至少需要一条验收证据');
      return write(res, 200, store.saveFailureReview(id, { status, category, owner, nextStep, dueAt, evidence }));
    }
  }
  if (importing) {
    const body = await readBody(req);
    if (typeof body.threadId !== 'string' || !body.threadId || body.threadId.length > 200) fail('请指定有效的 Codex 对话编号');
    const sourceId = typeof body.sourceId === 'string' ? body.sourceId : 'managed';
    const source = codexHomes.find(item => item.id === sourceId);
    if (!source) fail('Codex 历史来源不可用', 404);
    const session = await getCodexSession(source.path, body.threadId, source.id);
    const name = body.name === undefined ? session.title.slice(0, 120) : getName(body.name);
    await importCodexSession(source.path, managedCodexHome(dataDir), session.id);
    const imported = store.importCodexWorkspace(session.id, name, 'managed');
    return write(res, imported.created ? 201 : 200, imported.workspace);
  }
  fail('接口不存在', 404);
}

const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
};
const server = createServer({ requestTimeout: 30000, headersTimeout: 10000, keepAliveTimeout: 5000, maxHeaderSize: 16384 }, (req, res) => {
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  handle(req, res).catch(error => {
    if (res.headersSent || res.destroyed) return;
    if (!(error instanceof RequestError)) console.error('HTTP 请求失败', req.method, error);
    if (!req.complete) {
      res.setHeader('Connection', 'close');
      req.resume();
    }
    write(res, error instanceof RequestError ? error.status : 500, { error: error instanceof RequestError ? error.message : '服务暂时不可用，请检查服务日志' });
  });
});
server.on('error', error => { console.error('启动 SAO Flow 失败', error.message); process.exitCode = 1; store.close(); });
server.listen(port, host, () => { console.log(`SAO Flow → ${publicOrigin ?? `http://${host.includes(':') ? `[${host}]` : host}:${port}`}`); runner.pump(); });
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(authCleanup);
  const closed = new Promise(resolveClose => server.close(resolveClose));
  const deadline = setTimeout(() => process.exit(1), 15000).unref();
  try { await Promise.all([closed, runner.stop()]); store.close(); }
  finally { clearTimeout(deadline); }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void shutdown(); });
