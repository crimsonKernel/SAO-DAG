import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { buildPrompt, fail, nodeContext, planGraph, projectContext, resolveValue, validateInputs } from './graph.mjs';
import { configuredCodexHomes, managedCodexHome } from './executors.mjs';
import { readWorkspaceSnapshot } from './workspace-content.mjs';
import { resolveProjectRoot } from './project-roots.mjs';

const providerFailure = provider => `${provider === 'codex' ? 'Codex CLI' : 'OpenAI Responses'} 未就绪，请检查服务端执行器配置`;
const errorText = error => (error instanceof Error ? error.message : String(error)).slice(0, 3000);
const encodedSize = value => Buffer.byteLength(JSON.stringify(value));

export class Runner {
  #active = new Map();
  #scheduled = false;
  #stopping = false;

  constructor({ store, executors, dataDir, maxRuns, maxNodes, projectRoots = [], codexHomes = null }) {
    Object.assign(this, { store, executors, dataDir, maxRuns, maxNodes, projectRoots });
    this.codexHomes = codexHomes ?? configuredCodexHomes(dataDir);
    this.codexHome = managedCodexHome(dataDir);
  }

  prepare(graph, presets) {
    const plan = planGraph(graph, { runnable: true, presets,
      workspaceExists: id => this.store.workspaceExists(id),
      projectRootExists: id => this.projectRoots.some(root => root.id === id),
      codexSourceExists: id => this.codexHomes.some(root => root.id === id) });
    if (plan.start.config.mode === 'new' && plan.start.config.codexSourceId && plan.start.config.codexSourceId !== 'managed') {
      fail('新对话只能使用 SAO 托管 Codex；外部历史库请先导入为托管工作空间', 409);
    }
    if (plan.start.config.mode === 'reuse') {
      const workspace = this.store.getWorkspace(plan.start.config.workspaceId);
      if (workspace.codexSourceId !== 'managed') {
        fail('此工作空间绑定了只读外部历史库，请从 Codex 对话页重新导入该会话后复用托管副本', 409);
      }
      if (!this.codexHomes.some(root => root.id === workspace.codexSourceId)) {
        fail('复用工作空间绑定的 Codex 历史来源不可用，请重新导入或配置来源', 409);
      }
      const projectRootId = plan.start.config.projectRootId === undefined
        ? workspace.projectRootId
        : plan.start.config.projectRootId;
      if (projectRootId && !this.projectRoots.some(root => root.id === projectRootId)) {
        fail('复用工作空间绑定的项目目录未配置，请重新选择项目目录', 409);
      }
    }
    const snapshot = Object.fromEntries([...plan.usedPresets].map(id => [id, presets[id]]));
    return { plan, snapshot };
  }

  async enqueue({ name, graph, presets, submittedInputs = {}, workflowId = null, templateId = null,
    templateVersion = 1, rerunOf = null }) {
    if (this.#stopping) fail('服务正在停止', 503);
    const { plan, snapshot } = this.prepare(graph, presets);
    const workspaceProjectRootId = plan.start.config.mode === 'reuse'
      ? this.store.getWorkspace(plan.start.config.workspaceId).projectRootId
      : null;
    const selectedProjectRootId = plan.start.config.projectRootId === undefined
      ? workspaceProjectRootId
      : plan.start.config.projectRootId;
    if (selectedProjectRootId) await resolveProjectRoot(this.projectRoots, selectedProjectRootId);
    const inputs = validateInputs(graph.inputs ?? [], submittedInputs);
    const providers = new Set(graph.nodes.filter(node => node.type === 'ai').map(node => node.config.provider));
    if (graph.nodes.some(node => node.type === 'ai' && node.config.provider === 'openai' &&
      !node.config.model && !process.env.SAO_OPENAI_MODEL)) {
      fail('OpenAI Responses 节点没有模型配置，请填写节点模型或设置 SAO_OPENAI_MODEL', 422);
    }
    if (providers.size) {
      const sourceId = plan.start.config.mode === 'reuse'
        ? this.store.workspaceCodexSource(plan.start.config.workspaceId)
        : 'managed';
      const source = this.codexHomes.find(item => item.id === sourceId) ?? this.codexHomes[0];
      const availability = await this.executors.status({ codexHome: source.path, codexSourceId: source.id });
      for (const provider of providers) if (!availability[provider]) fail(providerFailure(provider), 422);
    }
    if (this.#stopping) fail('服务正在停止', 503);
    if (this.store.counts().queued >= 200) fail('运行队列已满，请稍后重试', 429);
    const run = this.store.enqueue({ name, graph, presets: snapshot, submittedInputs, inputs,
      workspaceId: plan.start.config.mode === 'reuse' ? plan.start.config.workspaceId : undefined,
      workflowId, templateId, templateVersion, rerunOf, executors: [...providers] });
    this.pump();
    return run;
  }

  cancel(id) {
    const run = this.store.getRun(id);
    if (run.status === 'queued') {
      this.store.finish(id, 'canceled', null, '运行已取消');
    } else if (run.status === 'running') {
      this.#active.get(id)?.controller.abort(new Error('运行已取消'));
    }
    return this.store.getRun(id);
  }

  pump() {
    if (this.#scheduled || this.#stopping) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      if (this.#stopping) return;
      const inUse = new Set([...this.#active.values()].map(active => active.workspaceId).filter(Boolean));
      for (const queued of this.store.nextRuns()) {
        if (this.#active.size >= this.maxRuns) break;
        if (queued.workspace_id && inUse.has(queued.workspace_id)) continue;
        if (!this.store.begin(queued.id)) continue;
        const state = { workspaceId: queued.workspace_id, controller: new AbortController(), promise: null };
        this.#active.set(queued.id, state);
        if (queued.workspace_id) inUse.add(queued.workspace_id);
        state.promise = this.#execute(queued.id, state).catch(error => {
          console.error('运行调度失败', queued.id, error);
          this.store.finish(queued.id, 'failed', null, '运行调度失败，请检查服务日志');
        }).finally(() => {
          this.#active.delete(queued.id);
          this.pump();
        });
      }
    });
  }

  async stop() {
    this.#stopping = true;
    for (const state of this.#active.values()) state.controller.abort(new Error('服务正在停止'));
    await Promise.allSettled([...this.#active.values()].map(state => state.promise));
  }

  async #execute(id, state) {
    const { graph, presets, name } = this.store.runSnapshot(id);
    const { inputs } = this.store.getRun(id);
    const plan = this.prepare(graph, presets).plan;
    const signal = state.controller.signal;
    const context = { inputs, nodes: Object.create(null), workspace: null };
    const statuses = new Map();
    const pending = new Set(plan.order);
    const running = new Map();
    let aiRunning = false;
    const published = new Map();
    const completed = new Map();
    const workspaceSnapshots = new Map();
    let snapshotSequence = 0;
    let size = 0;
    let firstError;

    const contextFor = node => {
      let latest = workspaceSnapshots.get(plan.start.id);
      for (const id of plan.ancestors.get(node.id)) {
        const snapshot = workspaceSnapshots.get(id);
        if (snapshot && (!latest || snapshot.sequence > latest.sequence)) latest = snapshot;
      }
      const workspace = latest?.workspace ?? context.workspace;
      return nodeContext(node, { ...context, workspace }, plan, published, completed);
    };

    const refreshWorkspace = async () => {
      if (!context.workspace?.id) return;
      const projectRoot = context.workspace.projectRootId
        ? await resolveProjectRoot(this.projectRoots, context.workspace.projectRootId)
        : null;
      context.workspace = projectContext({
        ...context.workspace,
        codexSourceId: context.workspace.codexSourceId ?? 'managed',
        content: await readWorkspaceSnapshot(this.dataDir, this.codexHomes.find(item => item.id === context.workspace.codexSourceId) ?? this.codexHomes[0], context.workspace.id,
          this.store.conversation(context.workspace.id, 'codex'), this.store.workspaceEvents(context.workspace.id),
          projectRoot),
      });
      // Keep the start node's value immutable for this run. Later AI turns
      // replace context.workspace with newer snapshots; an unrelated branch
      // must not observe those replacements through nodes.workspace.
      if (!completed.has(plan.start.id)) completed.set(plan.start.id, context.workspace);
    };

    const execute = async node => {
      this.store.beginStep(id, node.id);
      try {
        signal.throwIfAborted();
        let result;
        if (node.type === 'workspace') {
          this.store.tx(() => {
            context.workspace = node.config.mode === 'new'
              ? this.store.createWorkspace(node.config.name?.trim() || name, node.config.projectRootId ?? null, 'managed')
              : this.store.getWorkspace(node.config.workspaceId);
            if (!this.codexHomes.some(item => item.id === context.workspace.codexSourceId)) {
              fail('工作空间绑定的 Codex 历史来源不可用', 409);
            }
            const selectedRoot = node.config.projectRootId === undefined
              ? context.workspace.projectRootId ?? null
              : node.config.projectRootId;
            if (selectedRoot !== context.workspace.projectRootId) {
              context.workspace = this.store.setProjectRoot(context.workspace.id, selectedRoot);
            }
            state.workspaceId = context.workspace.id;
            this.store.linkWorkspace(id, state.workspaceId);
          });
          mkdirSync(join(this.dataDir, 'workspaces', state.workspaceId), { recursive: true, mode: 0o700 });
          await refreshWorkspace();
          workspaceSnapshots.set(plan.start.id, { sequence: snapshotSequence++, workspace: context.workspace });
          result = context.workspace;
        } else {
          const scoped = contextFor(node);
          if (node.type === 'ai') {
          const { provider, model, output, timeoutSeconds = 300 } = node.config;
          const prompt = buildPrompt(node.config, presets, scoped);
          if (Buffer.byteLength(prompt) > 256 * 1024) fail('解析后的提示词超过 256 KB');
          const timeout = AbortSignal.timeout(timeoutSeconds * 1000);
          const combined = AbortSignal.any([signal, timeout]);
          try {
            const project = context.workspace.projectRootId
              ? await resolveProjectRoot(this.projectRoots, context.workspace.projectRootId)
              : null;
            const workspaceDir = project ? project.path : join(this.dataDir, 'workspaces', state.workspaceId);
            const codexHome = this.codexHomes.find(item => item.id === context.workspace.codexSourceId) ?? this.codexHomes[0];
            result = await this.executors.run({ provider, prompt, model: model || undefined, output,
              codexHome: provider === 'codex' ? codexHome.path : undefined,
              workspaceDir,
              conversationId: this.store.conversation(state.workspaceId, provider), signal: combined,
              sandbox: node.config.sandbox ?? 'read-only',
              onEvent: event => this.store.saveExecutionEvent(state.workspaceId, provider, event, id, node.id),
              onConversation: conversationId => this.store.saveConversation(state.workspaceId, provider, conversationId) });
            combined.throwIfAborted();
            await refreshWorkspace();
            workspaceSnapshots.set(node.id, { sequence: snapshotSequence++, workspace: context.workspace });
          } catch (error) {
            if (timeout.aborted && !signal.aborted) throw new Error(`节点执行超过 ${timeoutSeconds} 秒`);
            throw error;
          }
          } else {
            if (node.type === 'input' && node.config.bindings) {
              const values = resolveValue(node.config.bindings, scoped);
              size += encodedSize(values);
              if (size > 8 * 1024 * 1024) fail('绑定数据和节点输出超过单次运行 8 MB 的上限');
              published.set(node.id, values);
              Object.assign(scoped.inputs, values);
            }
            result = resolveValue(node.config.value, scoped);
          }
        }
        signal.throwIfAborted();
        const additional = encodedSize(result);
        if (additional > 1024 * 1024 || size + additional > 8 * 1024 * 1024) fail('输出超过单节点 1 MB 或单次运行 8 MB 的上限');
        size += additional;
        context.nodes[node.id] = result;
        completed.set(node.id, result);
        statuses.set(node.id, 'succeeded');
        this.store.finishStep(id, node.id, 'succeeded', result);
      } catch (error) {
        const status = signal.aborted ? (this.#stopping ? 'interrupted' : 'canceled') : 'failed';
        const message = errorText(signal.aborted ? signal.reason : error);
        if (status === 'failed' && !firstError) firstError = `${node.label}：${message}`;
        statuses.set(node.id, status);
        this.store.finishStep(id, node.id, status, null, message);
      }
    };

    while (pending.size || running.size) {
      if (!signal.aborted) {
        for (const nodeId of pending) {
          if (running.size >= this.maxNodes) break;
          const parents = [...plan.parents.get(nodeId)];
          if (parents.some(parent => !statuses.has(parent))) continue;
          const node = plan.nodeMap.get(nodeId);
          const isAi = node.type === 'ai';
          if (isAi && aiRunning) continue;
          pending.delete(nodeId);
          if (parents.some(parent => statuses.get(parent) !== 'succeeded')) {
            statuses.set(nodeId, 'skipped');
            this.store.finishStep(id, nodeId, 'skipped', null, '上游节点未成功');
            continue;
          }
          if (isAi) aiRunning = true;
          const job = execute(node).finally(() => {
            running.delete(nodeId);
            if (isAi) aiRunning = false;
          });
          running.set(nodeId, job);
        }
      }
      if (running.size) await Promise.race(running.values());
      else break;
    }

    const outputs = graph.nodes.filter(node => node.type === 'output' && statuses.get(node.id) === 'succeeded');
    const output = outputs.length === 1 ? context.nodes[outputs[0].id]
      : outputs.length ? Object.fromEntries(outputs.map(node => [node.id, context.nodes[node.id]])) : null;
    if (signal.aborted) this.store.finish(id, this.#stopping ? 'interrupted' : 'canceled', output, errorText(signal.reason));
    else this.store.finish(id, firstError ? 'failed' : 'succeeded', output, firstError);
  }
}
