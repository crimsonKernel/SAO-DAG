import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { writeFileSync, mkdirSync } from 'node:fs';
import { buildPrompt, graphDiagnostics, planGraph, resolveValue, validateInputs, withEdge } from '../lib/graph.mjs';
import { parseEvents, parseJsonOutput } from '../lib/executors.mjs';
import { Store } from '../lib/store.mjs';
import { Runner } from '../lib/runner.mjs';

const graph = {
  nodes: [
    {id:'start', type:'workspace', label:'工作空间', x:0, y:0, config:{mode:'new'}},
    {id:'left', type:'input', label:'入参', x:100, y:0, config:{value:'{{ inputs.count }}'}},
    {id:'right', type:'transform', label:'格式', x:100, y:100, config:{value:'报告：{{ inputs.title }}'}},
    {id:'out', type:'output', label:'结果', x:200, y:0, config:{value:{title:'{{ nodes.right }}', count:'{{ nodes.left }}'}}},
  ],
  edges: [{source:'start',target:'left'}, {source:'start',target:'right'}, {source:'left',target:'out'}, {source:'right',target:'out'}],
  inputs: [{key:'count',type:'number',required:true}, {key:'title',type:'string',default:'本周'}],
};

test('拓扑排序与汇合节点支持正常分支，拒绝循环与跨分支引用', () => {
  const plan = planGraph(graph, { runnable:true });
  assert.deepEqual(plan.order, ['start','left','right','out']);
  const cyclic = structuredClone(graph);
  cyclic.edges.push({source:'right',target:'left'},{source:'left',target:'right'});
  assert.throws(() => planGraph(cyclic), /环/);
  const racy = structuredClone(graph);
  racy.nodes[2].config.value = '{{ nodes.left }}';
  assert.throws(() => planGraph(racy, { runnable:true }), /只能引用上游节点/);
});

test('DAG 允许分支编辑，运行时串行执行 AI 节点', () => {
  const sequential = {
    nodes:[
      {id:'workspace',type:'workspace',label:'空间',x:0,y:0,config:{mode:'new'}},
      {id:'first',type:'ai',label:'第一步',x:100,y:0,config:{provider:'codex',prompt:'第一步'}},
      {id:'second',type:'ai',label:'第二步',x:200,y:0,config:{provider:'codex',prompt:'第二步'}},
      {id:'output',type:'output',label:'输出',x:300,y:0,config:{value:'{{ nodes.second.text }}'}},
    ],
    edges:[{source:'workspace',target:'first'},{source:'first',target:'second'},{source:'second',target:'output'}],inputs:[],
  };
  assert.equal(graphDiagnostics(sequential,{runnable:true}).valid,true);
  const parallel=structuredClone(sequential);
  parallel.edges=[{source:'workspace',target:'first'},{source:'workspace',target:'second'},{source:'first',target:'output'},{source:'second',target:'output'}];
  assert.equal(graphDiagnostics(parallel,{runnable:true}).valid,true);
});

test('字段绑定遵循显式上游作用域，分支绑定在汇合后可见且不产生抢先可见', () => {
  const branched = structuredClone(graph);
  branched.nodes[1].config.bindings = { leftAlias: '{{ inputs.count }}' };
  branched.nodes[2].config.value = '{{ inputs.leftAlias }}';
  assert.throws(() => planGraph(branched, { runnable:true }), /未定义的参数 leftAlias/);
  branched.nodes[2].config.value = '{{ inputs.title }}';
  branched.nodes[3].type = 'input';
  branched.nodes[3].config = {value:{left:'{{ inputs.leftAlias }}',right:'{{ nodes.right }}'},bindings:{sharedAlias:'{{ inputs.count }}'}};
  branched.nodes.push({id:'final',type:'output',label:'终点',x:300,y:0,config:{value:'{{ inputs.sharedAlias }}'}});
  branched.edges.push({source:'out',target:'final'});
  assert.doesNotThrow(() => planGraph(branched, { runnable:true }));
  branched.nodes[3].config.value = {
    left: '{{ inputs.leftAlias }}',
    right: '{{ nodes.right }}',
  };
  branched.nodes[1].config.bindings = { sharedAlias: '{{ inputs.count }}' };
  assert.throws(() => planGraph(branched, { runnable:true }), /重复/);
});

test('运行参数保留数值类型，单变量可保留对象，超量插值提前拒绝', () => {
  const inputs = validateInputs(graph.inputs, {count:0});
  assert.deepEqual(inputs, {count:0,title:'本周'});
  assert.throws(() => validateInputs(graph.inputs, {count:'0'}), /number/);
  assert.deepEqual(resolveValue({v:'{{ inputs }}', text:'共 {{ inputs.count }} 项'}, {inputs}),
    {v:{count:0,title:'本周'},text:'共 0 项'});
  assert.throws(() => resolveValue('{{ inputs.constructor }}', {inputs}), /无效/);
  assert.throws(() => resolveValue('{{ inputs.payload }} {{ inputs.payload }}', {inputs:{payload:'0123456789'}}, 15), /超过/);
});

test('提示词与技能预设支持变量拼接', () => {
  const prompt = buildPrompt({
    promptPresetId: 'prompt',
    skillIds: ['skill'],
    prompt: '任务：{{ inputs.task }} / 上游：{{ nodes.previous.text }}',
  }, {
    prompt: {kind:'prompt',name:'基础提示',content:'请保持结构化输出：{{ inputs.format }}'},
    skill: {kind:'skill',name:'审核技能',content:'检查来源：{{ nodes.previous.text }}'},
  }, {
    inputs: {task:'整理周报',format:'JSON'},
    nodes: {previous: {text:'已收集数据'}},
    workspace: {id:'workspace-1'},
  });
  assert.equal(prompt, '请保持结构化输出：JSON\n\n【技能：审核技能】\n检查来源：已收集数据\n\n任务：整理周报 / 上游：已收集数据');
});

test('数据库重启保留排队任务和完成步骤，执行中的步骤标记为中断', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sao-recovery-'));
  let store = new Store(dir);
  try {
    const args = {name:'任务',graph,presets:{},submittedInputs:{count:1},inputs:{count:1,title:'本周'}};
    const active = store.enqueue(args);
    const queued = store.enqueue(args);
    store.begin(active.id);
    store.beginStep(active.id,'start');
    store.finishStep(active.id,'start','succeeded',{id:'saved'});
    store.beginStep(active.id,'left');
    store.close();
    store = new Store(dir);
    store.recover();
    const history = store.getRun(active.id);
    assert.equal(history.status,'interrupted');
    assert.deepEqual(history.steps[0].output,{id:'saved'});
    assert.equal(history.steps[1].status,'interrupted');
    assert.equal(history.steps[2].status,'skipped');
    assert.deepEqual(store.nextRuns().map(item => item.id),[queued.id]);
  } finally {
    store.close();
    rmSync(dir, {recursive:true,force:true});
  }
});

test('Codex JSONL 续接会话必须返回同一个 thread ID', () => {
  const state = { eventCount: 0, text: '', conversationId: 'thread-1', callback: Promise.resolve() };
  parseEvents('{"type":"thread.started","thread_id":"thread-1"}\n', state);
  assert.equal(state.conversationId, 'thread-1');
  assert.throws(() => parseEvents('{"type":"thread.started","thread_id":"thread-2"}\n', state), /不同的对话/);
  assert.throws(() => parseEvents('{"type":"error","message":"provider failed"}\n', state), /provider failed/);
});

test('JSON AI 输出保留结构化字段并拒绝无效 JSON', () => {
  assert.deepEqual(parseJsonOutput('{"title":"SAO","count":2}'), {title:'SAO',count:2});
  assert.throws(() => parseJsonOutput('不是 JSON'), /有效 JSON/);
});

test('输入绑定在同一快照求值并向下游传递真实结构化结果', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sao-binding-'));
  const store = new Store(dir);
  const bindingGraph = {
    nodes: [
      {id:'workspace',type:'workspace',label:'空间',x:0,y:0,config:{mode:'new'}},
      {id:'input',type:'input',label:'绑定',x:100,y:0,config:{value:{raw:'{{ inputs.title }}',alias:'{{ inputs.alias }}'},bindings:{alias:'{{ inputs.title }}'},valueMode:'json'}},
      {id:'transform',type:'transform',label:'处理',x:200,y:0,config:{value:{title:'{{ inputs.alias }}',source:'{{ nodes.input.alias }}'},valueMode:'json'}},
      {id:'output',type:'output',label:'输出',x:300,y:0,config:{value:'{{ nodes.transform }}',valueMode:'json'}},
    ],
    edges:[{source:'workspace',target:'input'},{source:'input',target:'transform'},{source:'transform',target:'output'}],
    inputs:[{key:'title',type:'string',required:true}],
  };
  try {
    assert.equal(graphDiagnostics(bindingGraph,{runnable:true}).valid,true);
    const extended=withEdge(bindingGraph,'workspace','transform');
    assert.throws(()=>withEdge(bindingGraph,'output','input'),/输出节点/);
    assert.equal(extended.edges.length,4);
    const runner=new Runner({store,executors:{status:async()=>({}),run:async()=>{throw new Error('AI 不应被调用');}},dataDir:dir,maxRuns:1,maxNodes:2});
    const run=await runner.enqueue({name:'绑定验证',graph:bindingGraph,presets:{},submittedInputs:{title:'SAO'}});
    runner.pump();
    for(let i=0;i<100;i++){
      const current=store.getRun(run.id);
      if(!['queued','running'].includes(current.status)){
        assert.equal(current.status,'succeeded',current.error);
        assert.deepEqual(current.output,{title:'SAO',source:'SAO'});
        break;
      }
      await new Promise(resolve=>setTimeout(resolve,5));
      if(i===99)assert.fail('绑定工作流未完成');
    }
  } finally { store.close();rmSync(dir,{recursive:true,force:true}); }
});

test('项目目录与 Codex 工作区内容在工作流执行中持续可用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sao-project-run-'));
  const project = join(dir, 'project');
  mkdirSync(project, {recursive:true});
  writeFileSync(join(project, 'brief.md'), '内部项目执行规范');
  const store = new Store(join(dir, 'data'));
  const graph = {
    nodes:[
      {id:'workspace',type:'workspace',label:'项目工作空间',x:0,y:0,config:{mode:'new',projectRootId:'repo'}},
      {id:'ai',type:'ai',label:'Codex',x:100,y:0,config:{provider:'codex',prompt:'按项目内容执行：{{ workspace.content.files.0.content }}'}},
      {id:'output',type:'output',label:'输出',x:200,y:0,config:{value:'{{ nodes.ai.text }}'}},
    ], edges:[{source:'workspace',target:'ai'},{source:'ai',target:'output'}], inputs:[],
  };
  let observed;
  try {
    const runner = new Runner({store,dataDir:join(dir,'data'),maxRuns:1,maxNodes:1,projectRoots:[{id:'repo',path:project}],executors:{
      status:async()=>({codex:true}),
      run:async options=>{observed=options;return {text:'已处理项目'};},
    }});
    const run=await runner.enqueue({name:'项目测试',graph,presets:{},submittedInputs:{}});
    runner.pump();
    for(let i=0;i<100;i++){
      const current=store.getRun(run.id);
      if(!['queued','running'].includes(current.status)){
        assert.equal(current.status,'succeeded',current.error);
        assert.equal(current.workspaceId,store.getRun(run.id).workspaceId);
        break;
      }
      await new Promise(resolve=>setTimeout(resolve,5));
      if(i===99)assert.fail('项目工作流未完成');
    }
    assert.equal(observed.workspaceDir,project);
    assert.match(observed.prompt,/内部项目执行规范/);
    assert.equal(store.getWorkspace(store.getRun(run.id).workspaceId).projectRootId,'repo');
  } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('复用工作空间继承、覆盖和清除项目目录，缺失目录在入队前明确失败', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sao-project-reuse-'));
  const project = join(dir, 'project');
  mkdirSync(project, {recursive:true});
  const store = new Store(join(dir, 'data'));
  try {
    const workspace = store.createWorkspace('已有项目工作空间', 'repo');
    const graph = {
      nodes:[
        {id:'workspace',type:'workspace',label:'复用工作空间',x:0,y:0,config:{mode:'reuse',workspaceId:workspace.id}},
        {id:'output',type:'output',label:'输出',x:100,y:0,config:{value:'{{ workspace.projectRootId }}'}},
      ], edges:[{source:'workspace',target:'output'}], inputs:[],
    };
    const dataDir = join(dir, 'data');
    let observed;
    const runner = new Runner({store,dataDir,maxRuns:1,maxNodes:1,projectRoots:[{id:'repo',path:project}],executors:{
      status:async()=>({codex:true}),
      run:async options=>{observed=options;return {text:'已完成'};},
    }});
    assert.equal(runner.prepare(graph, {}).plan.start.config.mode, 'reuse');
    assert.equal(store.getWorkspace(workspace.id).projectRootId, 'repo');
    const cleared = structuredClone(graph);
    cleared.nodes[0].config.projectRootId = null;
    assert.equal(runner.prepare(cleared, {}).plan.start.config.projectRootId, null);
    cleared.nodes.splice(1, 0, {id:'ai',type:'ai',label:'Codex',x:50,y:0,config:{provider:'codex',prompt:'执行检查',sandbox:'read-only'}});
    cleared.edges = [{source:'workspace',target:'ai'},{source:'ai',target:'output'}];
    cleared.nodes[2].config.value = '{{ nodes.ai.text }}';
    const run = await runner.enqueue({name:'清除项目绑定',graph:cleared,presets:{},submittedInputs:{}});
    for (let i=0;i<100;i++) {
      const current = store.getRun(run.id);
      if (!['queued','running'].includes(current.status)) {
        assert.equal(current.status,'succeeded',current.error);
        break;
      }
      await new Promise(resolve=>setTimeout(resolve,5));
      if (i===99) assert.fail('清除项目绑定工作流未完成');
    }
    assert.equal(store.getWorkspace(workspace.id).projectRootId, null);
    assert.equal(observed.workspaceDir, join(dataDir, 'workspaces', workspace.id));
    assert.equal(observed.sandbox, 'read-only');
    store.setProjectRoot(workspace.id, 'repo');
    const missing = new Runner({store,dataDir:join(dir,'data'),maxRuns:1,maxNodes:1,projectRoots:[],executors:{}});
    assert.throws(() => missing.prepare(graph, {}), error => error.status === 409 && /项目目录未配置/.test(error.message));
    assert.equal(missing.prepare(cleared, {}).plan.start.config.projectRootId, null);
  } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('外部只读历史工作空间不能被运行节点续接写入', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sao-readonly-codex-'));
  const store = new Store(join(dir, 'data'));
  try {
    const workspace = store.createWorkspace('外部历史', null, 'external');
    const graph = { nodes:[
      {id:'workspace',type:'workspace',label:'复用外部历史',x:0,y:0,config:{mode:'reuse',workspaceId:workspace.id}},
      {id:'ai',type:'ai',label:'Codex',x:100,y:0,config:{provider:'codex',prompt:'继续执行'}},
      {id:'output',type:'output',label:'输出',x:200,y:0,config:{value:'{{ nodes.ai.text }}'}},
    ],edges:[{source:'workspace',target:'ai'},{source:'ai',target:'output'}],inputs:[] };
    const runner = new Runner({store,dataDir:join(dir,'data'),maxRuns:1,maxNodes:1,codexHomes:[
      {id:'managed',path:join(dir,'managed'),managed:true},{id:'external',path:join(dir,'external'),managed:false},
    ],executors:{}});
    assert.throws(() => runner.prepare(graph, {}), error => error.status === 409 && /只读外部历史库/.test(error.message));
  } finally { store.close(); rmSync(dir,{recursive:true,force:true}); }
});

test('AI 节点串行运行，分支只读祖先快照且汇合读取实际最新快照', async () => {
  const dir=mkdtempSync(join(tmpdir(),'sao-workspace-snapshot-'));
  const store=new Store(dir);
  const graph={
    nodes:[
      {id:'workspace',type:'workspace',label:'空间',x:0,y:0,config:{mode:'new'}},
      {id:'first',type:'ai',label:'第一 AI',x:100,y:0,config:{provider:'codex',prompt:'第一步',sandbox:'read-only'}},
      {id:'second',type:'ai',label:'第二 AI',x:100,y:100,config:{provider:'openai',prompt:'第二步',sandbox:'read-only',model:'test-model'}},
      {id:'firstView',type:'transform',label:'第一分支快照',x:250,y:0,config:{value:{root:'{{ workspace.content.files.length }}',node:'{{ nodes.workspace.content.files.length }}'}}},
      {id:'secondView',type:'transform',label:'第二分支快照',x:250,y:100,config:{value:{root:'{{ workspace.content.files.length }}',node:'{{ nodes.workspace.content.files.length }}'}}},
      {id:'output',type:'output',label:'输出',x:400,y:0,config:{value:{first:'{{ nodes.firstView }}',second:'{{ nodes.secondView }}',merged:'{{ workspace.content.files.length }}'}}},
    ],edges:[{source:'workspace',target:'first'},{source:'workspace',target:'second'},{source:'first',target:'firstView'},{source:'second',target:'secondView'},{source:'firstView',target:'output'},{source:'secondView',target:'output'}],inputs:[],
  };
  const order=[];
  const runner=new Runner({store,dataDir:dir,maxRuns:1,maxNodes:4,executors:{status:async()=>({codex:true,openai:true}),run:async options=>{
    order.push(`start:${options.provider}`);
    mkdirSync(options.workspaceDir,{recursive:true});
    writeFileSync(join(options.workspaceDir,`${options.provider}.md`),options.provider);
    order.push(`end:${options.provider}`);
    return {text:'完成'};
  }}});
  try{
    const run=await runner.enqueue({name:'快照顺序',graph,presets:{},submittedInputs:{}});
    for(let i=0;i<100;i++){
      const current=store.getRun(run.id);
      if(!['queued','running'].includes(current.status)){
        assert.equal(current.status,'succeeded',current.error);
        assert.deepEqual(current.output,{first:{root:1,node:0},second:{root:2,node:0},merged:2});
        assert.deepEqual(order,['start:codex','end:codex','start:openai','end:openai']);
        return;
      }
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    assert.fail('工作区快照流程未完成');
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
});
