import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fail } from './graph.mjs';

const schema = `
  CREATE TABLE workflows (id TEXT PRIMARY KEY, name TEXT NOT NULL, graph TEXT NOT NULL,
    revision INTEGER NOT NULL, updated_at TEXT NOT NULL) STRICT;
  CREATE TABLE presets (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL,
    content TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
  CREATE TABLE templates (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
    graph TEXT NOT NULL, presets TEXT NOT NULL, created_at TEXT NOT NULL) STRICT;
  CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, conversations TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
  CREATE TABLE runs (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL,
    graph TEXT NOT NULL, presets TEXT NOT NULL, submitted_inputs TEXT NOT NULL, inputs TEXT NOT NULL,
    workspace_id TEXT REFERENCES workspaces(id), output TEXT, error TEXT,
    created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT) STRICT;
  CREATE INDEX runs_recent ON runs(created_at DESC);
  CREATE INDEX runs_queue ON runs(status, created_at);
  CREATE TABLE steps (run_id TEXT NOT NULL REFERENCES runs(id), node_id TEXT NOT NULL,
    status TEXT NOT NULL, output TEXT, error TEXT, started_at TEXT, finished_at TEXT,
    PRIMARY KEY(run_id, node_id)) STRICT;
  CREATE TABLE execution_events (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL,
    provider TEXT NOT NULL, event TEXT NOT NULL, created_at TEXT NOT NULL) STRICT;
  CREATE INDEX execution_events_workspace ON execution_events(workspace_id, id);
`;
const asJson = value => JSON.stringify(value ?? null);
const fromJson = value => value == null ? null : JSON.parse(value);
const now = () => new Date().toISOString();
const workflow = row => ({ id: row.id, name: row.name, graph: fromJson(row.graph), revision: row.revision, updatedAt: row.updated_at });
const preset = row => ({ id: row.id, kind: row.kind, name: row.name, content: row.content, updatedAt: row.updated_at });
const template = row => ({ id: row.id, name: row.name, description: row.description, graph: fromJson(row.graph), createdAt: row.created_at, version: row.version ?? 1 });
const workspace = row => ({ id: row.id, name: row.name, providers: Object.keys(fromJson(row.conversations)), codexSourceId: row.codex_home_id ?? 'managed', projectRootId: row.project_root_id ?? null, createdAt: row.created_at, updatedAt: row.updated_at });
const runSummary = row => ({ id: row.id, name: row.name, status: row.status, createdAt: row.created_at,
  startedAt: row.started_at, finishedAt: row.finished_at, error: row.error,
  workflowId: row.workflow_id ?? null, templateId: row.template_id ?? null, templateVersion: row.template_version ?? 1,
  rerunOf: row.rerun_of ?? null, executors: fromJson(row.executors) ?? [] });
const step = row => ({ nodeId: row.node_id, status: row.status, output: fromJson(row.output), error: row.error, startedAt: row.started_at, finishedAt: row.finished_at });

export class Store {
  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dataDir, 'sao.sqlite'));
    this.db.exec('PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON; PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    this.tx(() => {
      const version = this.get('PRAGMA user_version').user_version;
      if (version === 0) this.db.exec(`${schema} PRAGMA user_version=1;`);
      else if (version > 8) throw new Error(`不支持的数据库版本 ${version}`);
      if (version < 2) {
        this.db.exec(`CREATE TABLE IF NOT EXISTS execution_events (id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL,
          provider TEXT NOT NULL, event TEXT NOT NULL, created_at TEXT NOT NULL) STRICT;
          CREATE INDEX IF NOT EXISTS execution_events_workspace ON execution_events(workspace_id,id);
          PRAGMA user_version=2;`);
      }
      if (version < 3) this.db.exec(`ALTER TABLE workspaces ADD COLUMN project_root_id TEXT; PRAGMA user_version=3;`);
      if (version < 4) this.db.exec(`ALTER TABLE runs ADD COLUMN workflow_id TEXT;
        ALTER TABLE runs ADD COLUMN template_id TEXT;
        ALTER TABLE runs ADD COLUMN executors TEXT NOT NULL DEFAULT '[]';
        PRAGMA user_version=4;`);
      if (version < 5) this.db.exec(`ALTER TABLE runs ADD COLUMN template_version INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE runs ADD COLUMN rerun_of TEXT REFERENCES runs(id);
        CREATE TABLE IF NOT EXISTS failure_reviews (run_id TEXT PRIMARY KEY REFERENCES runs(id), status TEXT NOT NULL,
          category TEXT NOT NULL, owner TEXT NOT NULL, next_step TEXT NOT NULL, due_at TEXT,
          evidence TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
        PRAGMA user_version=5;`);
      if (version < 6) this.db.exec(`ALTER TABLE templates ADD COLUMN version INTEGER NOT NULL DEFAULT 1; PRAGMA user_version=6;`);
      if (version < 7) this.db.exec(`ALTER TABLE workspaces ADD COLUMN codex_home_id TEXT NOT NULL DEFAULT 'managed'; PRAGMA user_version=7;`);
      if (version < 8) this.db.exec(`ALTER TABLE execution_events ADD COLUMN run_id TEXT;
        ALTER TABLE execution_events ADD COLUMN node_id TEXT;
        CREATE INDEX IF NOT EXISTS execution_events_run ON execution_events(run_id,id);
        PRAGMA user_version=8;`);
    }, 'EXCLUSIVE');
  }

  get(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  write(sql, ...args) { return this.db.prepare(sql).run(...args); }
  tx(fn, mode = 'IMMEDIATE') {
    this.db.exec(`BEGIN ${mode}`);
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  require(table, id, title) {
    // Call sites supply compile-time table names only.
    const row = this.get(`SELECT * FROM ${table} WHERE id=?`, id);
    if (!row) fail(`${title}不存在`, 404);
    return row;
  }

  remove(table, id, title) {
    if (!this.write(`DELETE FROM ${table} WHERE id=?`, id).changes) fail(`${title}不存在`, 404);
  }

  workflows() { return this.all('SELECT * FROM workflows ORDER BY updated_at DESC').map(workflow); }
  getWorkflow(id) { return workflow(this.require('workflows', id, '工作流')); }
  createWorkflow(name, graph) {
    const id = randomUUID();
    this.write('INSERT INTO workflows VALUES(?,?,?,1,?)', id, name, asJson(graph), now());
    return this.getWorkflow(id);
  }
  updateWorkflow(id, name, graph, revision) {
    this.require('workflows', id, '工作流');
    if (!this.write('UPDATE workflows SET name=?,graph=?,revision=revision+1,updated_at=? WHERE id=? AND revision=?',
      name, asJson(graph), now(), id, revision).changes) fail('工作流已被更新，请刷新后重试', 409);
    return this.getWorkflow(id);
  }
  presets() { return this.all('SELECT * FROM presets ORDER BY updated_at DESC').map(preset); }
  presetMap() { return Object.fromEntries(this.presets().map(item => [item.id, item])); }
  savePreset(id, kind, name, content) {
    const updatedAt = now();
    if (id) {
      const current = this.require('presets', id, '预设');
      if (current.kind !== kind) fail('不能更改已保存预设的类型');
      this.write('UPDATE presets SET name=?,content=?,updated_at=? WHERE id=?', name, content, updatedAt, id);
    } else {
      id = randomUUID();
      this.write('INSERT INTO presets VALUES(?,?,?,?,?)', id, kind, name, content, updatedAt);
    }
    return { id, kind, name, content, updatedAt };
  }
  templates() { return this.all('SELECT * FROM templates ORDER BY created_at DESC').map(template); }
  getTemplate(id) {
    const row = this.require('templates', id, '模板');
    return { ...template(row), presets: fromJson(row.presets) };
  }
  createTemplate(name, description, graph, presets) {
    const id = randomUUID();
    const createdAt = now();
    const templateVersion = 1;
    this.write('INSERT INTO templates(name,description,graph,presets,created_at,id,version) VALUES(?,?,?,?,?,?,?)', name, description, asJson(graph), asJson(presets), createdAt, id, templateVersion);
    return { id, name, description, graph, presets, templateVersion, createdAt };
  }
  instantiateTemplate(id, name) {
    return this.tx(() => {
      const { name: templateName, graph, presets } = this.getTemplate(id);
      const current = this.presetMap();
      const replacements = {};
      for (const [presetId, saved] of Object.entries(presets)) {
        const latest = current[presetId];
        replacements[presetId] = latest && latest.kind === saved.kind && latest.name === saved.name && latest.content === saved.content
          ? presetId : this.savePreset(null, saved.kind, saved.name, saved.content).id;
      }
      for (const node of graph.nodes.filter(item => item.type === 'ai')) {
        if (node.config.promptPresetId) node.config.promptPresetId = replacements[node.config.promptPresetId];
        if (node.config.skillIds) node.config.skillIds = node.config.skillIds.map(presetId => replacements[presetId]);
      }
      return this.createWorkflow(name ?? `${templateName.slice(0, 116)} 副本`, graph);
    });
  }
  workspaces() { return this.all('SELECT * FROM workspaces ORDER BY updated_at DESC').map(workspace); }
  workspaceExists(id) { return Boolean(this.get('SELECT id FROM workspaces WHERE id=?', id)); }
  createWorkspace(name, projectRootId = null, codexSourceId = 'managed') {
    const id = randomUUID();
    const timestamp = now();
    this.write('INSERT INTO workspaces(id,name,conversations,created_at,updated_at,project_root_id,codex_home_id) VALUES(?,?,?,?,?,?,?)',
      id, name, '{}', timestamp, timestamp, projectRootId, codexSourceId);
    return this.getWorkspace(id);
  }
  importCodexWorkspace(threadId, name, codexSourceId = 'managed') {
    const matches = this.all('SELECT id,name,conversations,created_at,updated_at,project_root_id,codex_home_id FROM workspaces ORDER BY created_at')
      .find(row => fromJson(row.conversations).codex === threadId && (row.codex_home_id ?? 'managed') === codexSourceId);
    if (matches) return { created: false, workspace: workspace(matches) };
    const current = this.createWorkspace(name, null, codexSourceId);
    this.saveConversation(current.id, 'codex', threadId);
    return { created: true, workspace: this.getWorkspace(current.id) };
  }
  getWorkspace(id) { return workspace(this.require('workspaces', id, '对话工作空间')); }
  workspaceCodexSource(id) { return this.require('workspaces', id, '对话工作空间').codex_home_id ?? 'managed'; }
  setProjectRoot(id, projectRootId) {
    this.require('workspaces', id, '对话工作空间');
    this.write('UPDATE workspaces SET project_root_id=?,updated_at=? WHERE id=?', projectRootId ?? null, now(), id);
    return this.getWorkspace(id);
  }
  workspaceConversations(id) {
    return fromJson(this.require('workspaces', id, '对话工作空间').conversations);
  }
  conversation(id, provider) {
    return fromJson(this.require('workspaces', id, '对话工作空间').conversations)[provider];
  }
  saveConversation(id, provider, conversationId) {
    const conversations = fromJson(this.require('workspaces', id, '对话工作空间').conversations);
    conversations[provider] = conversationId;
    this.write('UPDATE workspaces SET conversations=?,updated_at=? WHERE id=?', asJson(conversations), now(), id);
  }
  saveExecutionEvent(workspaceId, provider, event, runId = null, nodeId = null) {
    const summarize = value => {
      let text;
      try { text = typeof value === 'string' ? value : JSON.stringify(value); } catch { return '[内容无法展示]'; }
      if (text === undefined) return undefined;
      return text
        .replace(/(token|secret|password|api[_-]?key|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[已隐藏]')
        .replace(/\bBearer\s+\S+/gi, 'Bearer [已隐藏]')
        .slice(0, 4096);
    };
    const encoded = asJson({
      type: typeof event?.type === 'string' ? event.type.slice(0, 80) : 'unknown',
      timestamp: typeof event?.timestamp === 'string' ? event.timestamp.slice(0, 80) : null,
      threadId: typeof event?.thread_id === 'string' ? event.thread_id.slice(0, 120) : undefined,
      itemType: typeof event?.item?.type === 'string' ? event.item.type.slice(0, 80) : undefined,
      itemId: typeof event?.item?.id === 'string' ? event.item.id.slice(0, 120) : undefined,
      itemName: typeof event?.item?.name === 'string' ? event.item.name.slice(0, 160) : undefined,
      command: summarize(event?.item?.command ?? event?.command),
      text: summarize(event?.item?.text ?? event?.message),
      status: typeof event?.item?.status === 'string' ? event.item.status.slice(0, 80) : undefined,
      usage: event?.usage && typeof event.usage === 'object' ? event.usage : undefined,
    });
    if (encoded.length > 128 * 1024) return;
    this.write('INSERT INTO execution_events(workspace_id,provider,event,created_at,run_id,node_id) VALUES(?,?,?,?,?,?)',
      workspaceId, provider, encoded, now(), runId, nodeId);
    this.write(`DELETE FROM execution_events WHERE workspace_id=? AND id NOT IN
      (SELECT id FROM execution_events WHERE workspace_id=? ORDER BY id DESC LIMIT 10000)`, workspaceId, workspaceId);
  }
  workspaceEvents(id, limit = 500) {
    const rows = this.all('SELECT provider,event,created_at,run_id,node_id FROM execution_events WHERE workspace_id=? ORDER BY id DESC LIMIT ?', id, limit);
    return rows.reverse().map(row => ({ provider: row.provider, event: fromJson(row.event), createdAt: row.created_at, runId: row.run_id ?? null, nodeId: row.node_id ?? null }));
  }
  runEvents(id, limit = 1000) {
    const rows = this.all('SELECT provider,event,created_at,run_id,node_id FROM execution_events WHERE run_id=? ORDER BY id LIMIT ?', id, limit);
    return rows.map(row => ({ provider: row.provider, event: fromJson(row.event), createdAt: row.created_at, runId: row.run_id ?? null, nodeId: row.node_id ?? null }));
  }
  runs() {
    return this.all('SELECT id,name,status,created_at,started_at,finished_at,error,workflow_id,template_id,executors FROM runs ORDER BY created_at DESC, rowid DESC LIMIT 200').map(runSummary);
  }
  metrics({ from = null, to = null } = {}) {
    const clauses = [];
    const args = [];
    if (from) { clauses.push('created_at >= ?'); args.push(from); }
    if (to) { clauses.push('created_at < ?'); args.push(to); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const summary = this.get(`SELECT count(*) AS total,
      count(*) FILTER (WHERE status='succeeded') AS succeeded,
      count(*) FILTER (WHERE status='failed') AS failed,
      count(*) FILTER (WHERE status='canceled') AS canceled,
      count(*) FILTER (WHERE status='interrupted') AS interrupted,
      count(*) FILTER (WHERE status IN ('queued','running')) AS active,
      avg(CASE WHEN started_at IS NOT NULL THEN (julianday(started_at)-julianday(created_at))*86400000 END) AS queue_ms,
      avg(CASE WHEN finished_at IS NOT NULL AND started_at IS NOT NULL THEN (julianday(finished_at)-julianday(started_at))*86400000 END) AS run_ms
      FROM runs ${where}`, ...args);
    const byWorkflow = this.all(`SELECT workflow_id, template_id, name, status, count(*) AS count
      FROM runs ${where} GROUP BY workflow_id, template_id, name, status ORDER BY count DESC, name LIMIT 100`, ...args);
    const byWorkflowTotal = this.get(`SELECT count(*) AS total FROM (SELECT workflow_id, template_id, name, status FROM runs ${where} GROUP BY workflow_id, template_id, name, status)`, ...args);
    const byExecutor = this.all(`SELECT provider.value AS provider, count(*) AS total,
      count(*) FILTER (WHERE r.status='succeeded') AS succeeded,
      count(*) FILTER (WHERE r.status='failed') AS failed
      FROM runs r, json_each(r.executors) provider ${where ? where.replaceAll('created_at', 'r.created_at') + ' AND' : 'WHERE'}
      provider.value IS NOT NULL GROUP BY provider.value ORDER BY total DESC, provider.value LIMIT 20`, ...args);
    const nodeFailures = this.all(`SELECT r.id AS run_id, r.name AS run_name, r.workflow_id, r.template_id,
      r.finished_at, s.node_id, s.error, f.status AS review_status, f.owner AS review_owner, f.due_at AS review_due_at, count(*) AS failures
      FROM steps s JOIN runs r ON r.id=s.run_id LEFT JOIN failure_reviews f ON f.run_id=r.id ${where ? where.replaceAll('created_at', 'r.created_at') + ' AND' : 'WHERE'}
      s.status='failed' GROUP BY r.id, s.node_id ORDER BY r.finished_at DESC LIMIT 100`, ...args)
      .map(row => {
        const node = fromJson(this.get('SELECT graph FROM runs WHERE id=?', row.run_id).graph).nodes.find(item => item.id === row.node_id);
        return { runId: row.run_id, runName: row.run_name, workflowId: row.workflow_id, templateId: row.template_id,
          nodeId: row.node_id, nodeName: node?.label ?? row.node_id, error: row.error, finishedAt: row.finished_at,
          reviewStatus: row.review_status ?? 'unassigned', reviewOwner: row.review_owner ?? '', reviewDueAt: row.review_due_at ?? null };
      });
    const templateRuns = this.get(`SELECT count(*) AS total FROM runs ${where}${where ? ' AND' : ' WHERE'} template_id IS NOT NULL`, ...args);
    const succeeded = Number(summary.succeeded);
    const failed = Number(summary.failed);
    const canceled = Number(summary.canceled);
    const denominator = succeeded + failed;
    return {
      window: { from, to },
      summary: {
        total: Number(summary.total), succeeded, failed,
        canceled, interrupted: Number(summary.interrupted), active: Number(summary.active),
        successDenominator: denominator,
        completionRate: denominator ? succeeded / denominator : null,
        successRate: denominator ? succeeded / denominator : null,
        cancelRate: Number(summary.total) ? canceled / Number(summary.total) : null,
        averageQueueMs: summary.queue_ms == null ? null : Math.round(Number(summary.queue_ms)),
        averageRunMs: summary.run_ms == null ? null : Math.round(Number(summary.run_ms)),
      },
      byWorkflow: byWorkflow.map(row => ({ workflowId: row.workflow_id, templateId: row.template_id,
        name: row.name, status: row.status, count: Number(row.count) })),
      byWorkflowTotal: Number(byWorkflowTotal.total),
      byWorkflowTruncated: Number(byWorkflowTotal.total) > byWorkflow.length,
      byExecutor: byExecutor.map(row => ({ provider: row.provider, total: Number(row.total),
        succeeded: Number(row.succeeded), failed: Number(row.failed) })),
      templateRuns: Number(templateRuns.total),
      nodeFailures,
      windowSemantics: '按创建/入队时间统计 UTC 半开区间 [from, to)。成功率仅以成功和失败的已完成运行作分母；取消、中断和活动运行单独计数。',
      generatedAt: now(),
    };
  }
  getRun(id) {
    const row = this.require('runs', id, '运行');
    const graph = fromJson(row.graph);
    const steps = new Map(this.all('SELECT * FROM steps WHERE run_id=?', id).map(item => [item.node_id, step(item)]));
    const review = this.get('SELECT * FROM failure_reviews WHERE run_id=?', id);
    return { ...runSummary(row), graph, inputs: fromJson(row.inputs), workspaceId: row.workspace_id, events: this.runEvents(id),
      review: review ? { status: review.status, category: review.category, owner: review.owner, nextStep: review.next_step,
        dueAt: review.due_at, evidence: fromJson(review.evidence), createdAt: review.created_at, updatedAt: review.updated_at } : null,
      output: fromJson(row.output), steps: graph.nodes.map(node => steps.get(node.id)) };
  }
  runSnapshot(id) {
    const row = this.require('runs', id, '运行');
    return { name: row.name, graph: fromJson(row.graph), presets: fromJson(row.presets),
      submittedInputs: fromJson(row.submitted_inputs), workflowId: row.workflow_id, templateId: row.template_id,
      templateVersion: row.template_version ?? 1, rerunOf: id };
  }
  saveFailureReview(runId, value) {
    const run = this.require('runs', runId, '运行');
    if (run.status !== 'failed') fail('只有失败运行可以登记复盘', 409);
    if (!['unassigned', 'in_progress', 'closed'].includes(value.status)) fail('复盘状态无效');
    const current = this.get('SELECT created_at FROM failure_reviews WHERE run_id=?', runId);
    const createdAt = current?.created_at ?? now();
    const updatedAt = now();
    this.write(`INSERT INTO failure_reviews(run_id,status,category,owner,next_step,due_at,evidence,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET status=excluded.status,category=excluded.category,
      owner=excluded.owner,next_step=excluded.next_step,due_at=excluded.due_at,evidence=excluded.evidence,updated_at=excluded.updated_at`,
      runId, value.status, value.category, value.owner, value.nextStep, value.dueAt, asJson(value.evidence), createdAt, updatedAt);
    return this.getRun(runId).review;
  }
  enqueue({ name, graph, presets, submittedInputs, inputs, workspaceId, workflowId = null, templateId = null,
    templateVersion = 1, rerunOf = null, executors = [] }) {
    const id = randomUUID();
    this.tx(() => {
      this.write(`INSERT INTO runs(id,name,status,graph,presets,submitted_inputs,inputs,workspace_id,created_at,workflow_id,template_id,executors,template_version,rerun_of)
        VALUES(?,?,'queued',?,?,?,?,?,?,?,?,?,?,?)`, id, name, asJson(graph), asJson(presets), asJson(submittedInputs), asJson(inputs), workspaceId ?? null, now(), workflowId, templateId, asJson(executors), templateVersion, rerunOf);
      const insert = this.db.prepare("INSERT INTO steps(run_id,node_id,status) VALUES(?,?,'queued')");
      for (const node of graph.nodes) insert.run(id, node.id);
    });
    return this.getRun(id);
  }
  counts() {
    const { queued, active } = this.get(`SELECT count(*) FILTER(WHERE status='queued') AS queued,
      count(*) FILTER(WHERE status='running') AS active FROM runs WHERE status IN ('queued','running')`);
    return { queued, active };
  }
  nextRuns() {
    return this.all("SELECT id,workspace_id FROM runs WHERE status='queued' ORDER BY created_at, rowid");
  }
  begin(id) {
    return Boolean(this.write("UPDATE runs SET status='running',started_at=? WHERE id=? AND status='queued'", now(), id).changes);
  }
  linkWorkspace(runId, workspaceId) { this.write('UPDATE runs SET workspace_id=? WHERE id=?', workspaceId, runId); }
  beginStep(runId, nodeId) {
    this.write("UPDATE steps SET status='running',started_at=? WHERE run_id=? AND node_id=?", now(), runId, nodeId);
  }
  finishStep(runId, nodeId, status, output, error) {
    this.write('UPDATE steps SET status=?,output=?,error=?,finished_at=? WHERE run_id=? AND node_id=?', status, asJson(output), error ?? null, now(), runId, nodeId);
  }
  finish(id, status, output, error) {
    this.tx(() => {
      const finishedAt = now();
      this.write("UPDATE steps SET status=?,finished_at=? WHERE run_id=? AND status='queued'",
        status === 'canceled' ? 'canceled' : 'skipped', finishedAt, id);
      this.write("UPDATE steps SET status=?,error=?,finished_at=? WHERE run_id=? AND status='running'",
        status, error ?? null, finishedAt, id);
      this.write("UPDATE runs SET status=?,output=?,error=?,finished_at=? WHERE id=? AND status IN ('queued','running')",
        status, asJson(output), error ?? null, finishedAt, id);
    });
  }
  recover() {
    this.tx(() => {
      const timestamp = now();
      const message = '服务中断，运行已终止。可检查已有输出并手动复跑。';
      this.write(`UPDATE steps SET status=CASE WHEN status='running' THEN 'interrupted' ELSE 'skipped' END,
        error=CASE WHEN status='running' THEN ? ELSE NULL END,finished_at=?
        WHERE status IN ('running','queued') AND run_id IN (SELECT id FROM runs WHERE status='running')`, message, timestamp);
      this.write("UPDATE runs SET status='interrupted',error=?,finished_at=? WHERE status='running'", message, timestamp);
    });
  }
  close() { this.db.close(); }
}
