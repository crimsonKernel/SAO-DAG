export class RequestError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export const fail = (message, status) => { throw new RequestError(message, status); };
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
const identifier = /^[a-zA-Z_][a-zA-Z0-9_-]{0,79}$/;
const types = new Set(['workspace', 'input', 'transform', 'output', 'ai']);
const inputTypes = new Set(['string', 'number', 'boolean', 'json']);
const providers = new Set(['codex', 'openai']);
export const own = (data, key) => data != null && Object.hasOwn(data, key);
const validKey = key => typeof key === 'string' && identifier.test(key) && !forbidden.has(key);
const encoder = new TextEncoder();
const bytes = value => encoder.encode(value).length;

export function text(value, field, max, { empty = false } = {}) {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.trim()) || value.includes('\0')) {
    fail(`${field}必须是${empty ? '' : '非空'}文本，最多 ${max} 字符`);
  }
  return value;
}

export function checkJson(value, depth = 0) {
  if (depth > 24) fail('JSON 嵌套超过 24 层');
  if (Array.isArray(value)) {
    for (const item of value) checkJson(item, depth + 1);
  } else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (forbidden.has(key)) fail(`JSON 不能包含键 ${key}`);
      checkJson(item, depth + 1);
    }
  } else if (value !== null && !['number', 'boolean', 'string'].includes(typeof value)) {
    fail('不支持的 JSON 值');
  } else if (typeof value === 'number' && !Number.isFinite(value)) {
    fail('数字必须是有限值');
  }
}

function typeMatches(value, type) {
  return type === 'json' ? value !== undefined : typeof value === type;
}

export function validateInputs(declarations, provided = {}) {
  if (!isObject(provided)) fail('运行参数必须是 JSON 对象');
  checkJson(provided);
  const known = new Set(declarations.map(item => item.key));
  for (const key of Object.keys(provided)) if (!known.has(key)) fail(`未定义运行参数 ${key}`);
  return Object.fromEntries(declarations.map(item => {
    const supplied = own(provided, item.key) || own(item, 'default');
    const value = own(provided, item.key) ? provided[item.key] : item.default;
    if (item.required && (!supplied || value === null || (typeof value === 'string' && !value.trim()))) {
      fail(`请填写运行参数 ${item.label || item.key}`);
    }
    if (supplied && !typeMatches(value, item.type)) fail(`运行参数 ${item.key} 需要 ${item.type} 类型`);
    return [item.key, supplied ? value : null];
  }));
}

export function graphDiagnostics(graph, options = {}) {
  try {
    const plan = planGraph(graph, options);
    return { valid: true, issues: [], order: plan.order };
  } catch (error) {
    return { valid: false, issues: [{ message: error.message }], order: [] };
  }
}

export function nodeContext(node, context, plan, published = new Map(), completed = new Map()) {
  const inputs = { ...context.inputs }, nodes = Object.create(null);
  for (const id of plan.ancestors.get(node.id)) {
    if (completed.has(id)) nodes[id] = completed.get(id);
    Object.assign(inputs, published.get(id));
  }
  return { inputs, nodes, workspace: context.workspace };
}

export function withEdge(graph, source, target) {
  const next = { ...graph, edges: [...graph.edges, { source, target }] };
  planGraph(next);
  return next;
}

function expressions(value, evaluate, spend = () => {}) {
  if (typeof value === 'string') {
    const matches = [...value.matchAll(/\{\{([^{}]*)\}\}/g)];
    const outside = value.replace(/\{\{[^{}]*\}\}/g, '');
    if (outside.includes('{{')) fail('变量格式错误，请使用 {{ inputs.字段名 }}');
    if (matches.length === 1 && value.trim() === matches[0][0]) {
      const resolved = evaluate(matches[0][1].trim());
      spend(JSON.stringify(resolved));
      return resolved;
    }
    spend(outside);
    return value.replace(/\{\{([^{}]*)\}\}/g, (_, inner) => {
      const resolved = evaluate(inner.trim());
      const segment = typeof resolved === 'string' ? resolved : JSON.stringify(resolved);
      spend(segment);
      return segment;
    });
  }
  if (Array.isArray(value)) {
    spend('[]', value.length);
    return value.map(item => expressions(item, evaluate, spend));
  }
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    spend(key, 5);
    return [key, expressions(item, evaluate, spend)];
  }));
  spend(JSON.stringify(value));
  return value;
}

function variableParts(path) {
  const parts = path.split('.');
  if (!['inputs', 'nodes', 'workspace'].includes(parts[0]) || parts.slice(1).some(part =>
    !/^[a-zA-Z0-9_-]{1,80}$/.test(part) || forbidden.has(part)) ||
    (parts[0] === 'nodes' && parts.length < 2)) fail(`无效变量 {{ ${path} }}`);
  return parts;
}

function selectedContent(value, keys) {
  if (!isObject(value)) return {};
  return Object.fromEntries(keys.filter(key => own(value, key)).map(key => [key, value[key]]));
}

export function resolveValue(value, context, maxBytes = 1024 * 1024) {
  let remaining = maxBytes;
  return expressions(value, path => {
    let current = context;
    for (const part of variableParts(path)) {
      if (current === null || typeof current !== 'object' || !own(current, part)) fail(`找不到变量 {{ ${path} }}`);
      current = current[part];
    }
    return current;
  }, (segment, overhead = 0) => {
    remaining -= bytes(segment) + overhead;
    if (remaining < 0) fail('变量替换后的内容超过节点限制');
  });
}

export function projectContext(context, maxBytes = 1024 * 1024) {
  const projected = {
    id: context.id,
    name: context.name,
    providers: context.providers,
    codexSourceId: context.codexSourceId ?? null,
    projectRootId: context.projectRootId ?? null,
    createdAt: context.createdAt,
    updatedAt: context.updatedAt,
    content: {
      threadId: context.content?.threadId ?? null,
      historyAvailable: Boolean(context.content?.historyAvailable),
      truncated: Boolean(context.content?.truncated),
      sessionCoverage: context.content?.sessionCoverage ?? 'unavailable',
      sessionBytes: Number.isSafeInteger(context.content?.sessionBytes) ? context.content.sessionBytes : null,
      sessionReadBytes: Number.isSafeInteger(context.content?.sessionReadBytes) ? context.content.sessionReadBytes : null,
      sessionMessageCount: Number.isSafeInteger(context.content?.sessionMessageCount) ? context.content.sessionMessageCount : 0,
      sessionEventCount: Number.isSafeInteger(context.content?.sessionEventCount) ? context.content.sessionEventCount : 0,
      messages: Array.isArray(context.content?.messages) ? context.content.messages.map(row => selectedContent(row, ['role', 'text', 'timestamp'])) : [],
      events: Array.isArray(context.content?.events) ? context.content.events.map(row => selectedContent(row, ['type', 'activityType', 'phase', 'name', 'callId', 'input', 'output', 'summary', 'timestamp', 'itemType'])) : [],
      executionEvents: Array.isArray(context.content?.executionEvents) ? context.content.executionEvents.map(row => ({
        provider: row.provider, createdAt: row.createdAt, runId: row.runId ?? null, nodeId: row.nodeId ?? null,
        event: selectedContent(row.event, ['type', 'timestamp', 'threadId', 'itemType', 'itemId', 'itemName', 'command', 'text', 'status', 'usage']),
      })) : [],
      files: Array.isArray(context.content?.files) ? context.content.files.map(row => selectedContent(row, ['path', 'size', 'updatedAt', 'content'])) : [],
      fileCatalog: Array.isArray(context.content?.fileCatalog) ? context.content.fileCatalog.map(row => selectedContent(row, ['path', 'size', 'updatedAt', 'previewable'])) : [],
      filesAvailable: Number.isSafeInteger(context.content?.filesAvailable) ? context.content.filesAvailable : 0,
      filesIncluded: Number.isSafeInteger(context.content?.filesIncluded) ? context.content.filesIncluded : 0,
      filesTruncated: Boolean(context.content?.filesTruncated),
      fileScanTruncated: Boolean(context.content?.fileScanTruncated),
    },
  };
  let encoded;
  try { encoded = JSON.stringify(projected); } catch { fail('工作空间内容无法序列化'); }
  if (bytes(encoded) > maxBytes) fail('Codex 会话、工具活动和工作空间文件总量超过 1 MB 上限');
  return projected;
}

export function planGraph(graph, { runnable = false, presets = {}, workspaceExists = () => true, projectRootExists = () => true, codexSourceExists = () => true } = {}) {
  if (!isObject(graph) || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) ||
      (graph.inputs !== undefined && !Array.isArray(graph.inputs))) fail('工作流节点、连线和运行参数必须是列表');
  checkJson(graph);
  const { nodes, edges, inputs = [] } = graph;
  if (nodes.length < 1 || nodes.length > 100 || edges.length > 500 || inputs.length > 50) fail('工作流最多支持 100 个节点、500 条连线和 50 个参数');
  const declared = new Set();
  for (const item of inputs) {
    if (!isObject(item) || !validKey(item.key) || declared.has(item.key) || !inputTypes.has(item.type) ||
      (item.required !== undefined && typeof item.required !== 'boolean')) fail('运行参数名称、类型或必填设置无效，名称不可重复');
    declared.add(item.key);
    if (item.label !== undefined) text(item.label, '参数显示名', 120, { empty: true });
    if (own(item, 'default') && !typeMatches(item.default, item.type)) fail(`参数 ${item.key} 的默认值类型错误`);
  }
  const parents = new Map();
  const children = new Map();
  const nodeMap = new Map();
  for (const node of nodes) {
    if (!isObject(node) || !validKey(node.id) || nodeMap.has(node.id) || !types.has(node.type) ||
      ![node.x, node.y].every(position => Number.isFinite(position) && Math.abs(position) <= 100000) || !isObject(node.config)) {
      fail('工作流包含无效节点、重复节点编号或无效坐标');
    }
    text(node.label, '节点名称', 120);
    nodeMap.set(node.id, node);
    parents.set(node.id, new Set());
    children.set(node.id, new Set());
  }
  const starts = nodes.filter(node => node.type === 'workspace');
  if (starts.length !== 1) fail('工作流需要且只能包含一个对话工作空间节点');
  const start = starts[0];
  for (const edge of edges) {
    if (!isObject(edge) || !nodeMap.has(edge.source) || !nodeMap.has(edge.target)) fail('连线端点不存在');
    if (edge.source === edge.target) fail('节点不能连接到自身');
    if (edge.target === start.id) fail('对话工作空间必须在起点，不能接收入边');
    if (nodeMap.get(edge.source).type === 'output') fail('输出节点必须位于流程末端');
    if (children.get(edge.source).has(edge.target)) fail('两个节点之间已存在连线');
    parents.get(edge.target).add(edge.source);
    children.get(edge.source).add(edge.target);
  }
  for (const [id, sources] of parents) if (sources.size > 20) fail(`节点「${nodeMap.get(id).label}」最多接收 20 条输入连线`);
  const order = [...nodeMap.keys()].filter(id => parents.get(id).size === 0);
  const counts = new Map([...parents].map(([id, set]) => [id, set.size]));
  const ancestors = new Map([...parents].map(([id]) => [id, new Set()]));
  for (const id of order) {
    for (const child of children.get(id)) {
      const inherited = ancestors.get(child);
      inherited.add(id);
      for (const ancestor of ancestors.get(id)) inherited.add(ancestor);
      counts.set(child, counts.get(child) - 1);
      if (counts.get(child) === 0) order.push(child);
    }
  }
  if (order.length !== nodes.length) fail('工作流连线形成了环');
  if (!['new', 'reuse'].includes(start.config.mode)) fail('请设置对话工作空间模式');
  if (runnable && start.config.mode === 'reuse' &&
      (typeof start.config.workspaceId !== 'string' || !workspaceExists(start.config.workspaceId))) fail('请选择可复用的对话工作空间');
  if (start.config.codexSourceId !== undefined &&
      (typeof start.config.codexSourceId !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_-]{0,31}$/.test(start.config.codexSourceId))) fail('Codex 历史来源编号无效');
  if (runnable && start.config.mode === 'new' && !codexSourceExists(start.config.codexSourceId ?? 'managed')) fail('请选择可用的 Codex 历史来源');
  if (start.config.projectRootId !== undefined && start.config.projectRootId !== null &&
      (typeof start.config.projectRootId !== 'string' || !validKey(start.config.projectRootId))) fail('项目目录编号无效');
  if (runnable && typeof start.config.projectRootId === 'string' && !projectRootExists(start.config.projectRootId)) fail('请选择已配置的项目目录');
  if (start.config.name !== undefined) text(start.config.name, '对话工作空间名称', 120, { empty: true });
  if (runnable && !nodes.some(node => node.type === 'output')) fail('至少添加一个输出节点');
  const usedPresets = new Set();
  const bindingOwners = new Map();
  for (const node of nodes) {
    if (runnable && node !== start && !ancestors.get(node.id).has(start.id)) fail(`请将节点「${node.label}」连接到对话工作空间`);
    if (node.type === 'workspace') continue;
    if (node.type !== 'input' && own(node.config, 'bindings')) fail(`节点「${node.label}」只能由输入节点发布字段绑定`);
    const availableInputs = new Set(declared);
    for (const ancestorId of ancestors.get(node.id)) {
      const ancestor = nodeMap.get(ancestorId);
      if (ancestor.type === 'input') for (const key of Object.keys(ancestor.config.bindings ?? {})) availableInputs.add(key);
    }
    const checkExpression = path => {
      const [root, key] = variableParts(path);
      if (root === 'inputs' && key && !availableInputs.has(key)) fail(`节点「${node.label}」引用了未定义的参数 ${key}`);
      if (root === 'nodes' && !ancestors.get(node.id).has(key)) fail(`节点「${node.label}」只能引用上游节点 ${key}`);
      return '';
    };
    if (node.type !== 'ai') {
      if (node.type === 'input' && node.config.bindings !== undefined) {
        if (!isObject(node.config.bindings)) fail(`节点「${node.label}」的字段绑定必须是 JSON 对象`);
        const entries = Object.entries(node.config.bindings);
        if (entries.length > 50) fail(`节点「${node.label}」最多绑定 50 个字段`);
        for (const [key] of entries) {
          if (!validKey(key)) fail(`节点「${node.label}」包含无效字段名`);
          if (declared.has(key) || bindingOwners.has(key)) fail(`输入绑定 ${key} 与已有工作流字段重复`);
          bindingOwners.set(key, node.id);
        }
        if (runnable) for (const [, value] of entries) expressions(value, path => {
          const [root, key] = variableParts(path);
          if (root === 'inputs' && key && !declared.has(key)) fail(`输入节点「${node.label}」的字段绑定不能读取本节点或下游输入 ${key}`);
          if (root === 'nodes' && !ancestors.get(node.id).has(key)) fail(`节点「${node.label}」只能引用上游节点 ${key}`);
          return '';
        });
        for (const [key] of entries) availableInputs.add(key);
      }
      if (node.config.valueMode !== undefined && !['text', 'json'].includes(node.config.valueMode)) fail(`节点「${node.label}」的值类型无效`);
      if (node.config.valueMode === 'text' && own(node.config, 'value') && typeof node.config.value !== 'string') fail(`节点「${node.label}」的文本值必须为字符串`);
      if (node.config.valueMode === 'json' && own(node.config, 'value')) checkJson(node.config.value);
      if (runnable) {
        if (!own(node.config, 'value')) fail(`请配置节点「${node.label}」的值`);
        expressions(node.config.value, checkExpression);
      }
      continue;
    }
    const config = node.config;
    if (!providers.has(config.provider) || !['text', 'json'].includes(config.output ?? 'text') ||
        (config.sandbox !== undefined && !['read-only', 'workspace-write'].includes(config.sandbox))) fail(`节点「${node.label}」的执行器、沙箱或输出类型无效`);
    const prompt = text(config.prompt ?? '', '节点提示词', 50000, { empty: true });
    if (config.model !== undefined && config.model !== '') text(config.model, '模型名称', 120);
    if (config.timeoutSeconds !== undefined && (!Number.isInteger(config.timeoutSeconds) || config.timeoutSeconds < 1 || config.timeoutSeconds > 3600)) fail('节点超时必须为 1 至 3600 秒');
    const skills = config.skillIds ?? [];
    if (!Array.isArray(skills) || skills.length > 20 || skills.some(item => typeof item !== 'string') || new Set(skills).size !== skills.length) fail('技能预设列表无效');
    if (config.promptPresetId && typeof config.promptPresetId !== 'string') fail('提示词预设编号无效');
    if (!runnable) continue;
    if (!prompt.trim() && !config.promptPresetId && !skills.length) fail(`请为节点「${node.label}」配置提示词或预设`);
    expressions(prompt, checkExpression);
    const verifyPreset = (id, kind) => {
      if (!own(presets, id) || presets[id].kind !== kind) fail(`节点「${node.label}」引用了不存在的${kind === 'prompt' ? '提示词' : '技能'}预设`);
      usedPresets.add(id);
      expressions(presets[id].content, checkExpression);
    };
    if (config.promptPresetId) verifyPreset(config.promptPresetId, 'prompt');
    for (const id of skills) verifyPreset(id, 'skill');
  }
  return { start, order, parents, children, ancestors, nodeMap, usedPresets };
}

export function buildPrompt(config, presets, context) {
  const sections = [];
  if (config.promptPresetId) sections.push(presets[config.promptPresetId].content);
  for (const id of config.skillIds ?? []) sections.push(`【技能：${presets[id].name}】\n${presets[id].content}`);
  if (config.prompt?.trim()) sections.push(config.prompt);
  let remaining = 256 * 1024;
  const prompt = sections.map(value => {
    const resolved = resolveValue(value, context, remaining);
    const segment = typeof resolved === 'string' ? resolved : JSON.stringify(resolved);
    remaining -= bytes(segment) + 2;
    if (remaining < 0) fail('解析后的提示词超过 256 KB');
    return segment;
  }).join('\n\n');
  if (!prompt.trim()) fail('变量替换后的提示词为空');
  return prompt;
}

export function starterGraph() {
  return {
    nodes: [
      { id: 'workspace', type: 'workspace', label: '对话工作空间', x: 70, y: 150, config: { mode: 'new' } },
      { id: 'input', type: 'input', label: '任务输入', x: 340, y: 150, config: { value: '{{ inputs.task }}' } },
      { id: 'codex', type: 'ai', label: 'Codex 执行', x: 610, y: 150, config: { provider: 'codex', prompt: '请完成以下任务，并给出可核验的结果：\n{{ nodes.input }}', output: 'text' } },
      { id: 'output', type: 'output', label: '工作流输出', x: 880, y: 150, config: { value: '{{ nodes.codex.text }}' } },
    ],
    edges: [{ source: 'workspace', target: 'input' }, { source: 'input', target: 'codex' }, { source: 'codex', target: 'output' }],
    inputs: [{ key: 'task', label: '任务说明', type: 'string', required: true }],
  };
}
