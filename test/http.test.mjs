import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { planGraph, starterGraph } from '../lib/graph.mjs';

async function findPort() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  return port;
}

const graph = {
  nodes: [
    {id:'start', type:'workspace', label:'对话工作空间', x:0, y:0, config:{mode:'new'}},
    {id:'left', type:'input', label:'入参', x:100, y:0, config:{value:'{{ inputs.count }}'}},
    {id:'right', type:'transform', label:'格式', x:100, y:100, config:{value:'报告：{{ inputs.title }}'}},
    {id:'out', type:'output', label:'结果', x:200, y:0, config:{value:{title:'{{ nodes.right }}', count:'{{ nodes.left }}'}}},
  ],
  edges: [{source:'start',target:'left'}, {source:'start',target:'right'}, {source:'left',target:'out'}, {source:'right',target:'out'}],
  inputs: [{key:'count',type:'number',required:true}, {key:'title',type:'string',default:'本周'}],
};

test('HTTP 真实运行、模板快照、对话空间复用和重启后的历史', {timeout:45000}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sao-http-'));
  const port = await findPort();
  const base = `http://127.0.0.1:${port}`;
  const token = randomBytes(32).toString('hex');
  const env = { PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, TEMP:process.env.TEMP,
    SAO_HOST:'127.0.0.1', SAO_PORT:String(port), SAO_ACCESS_TOKEN:token, SAO_DATA_DIR:dir,
    SAO_CODEX_HOME:join(dir,'codex-home'),
    SAO_CODEX_BIN:join(dir, 'definitely-missing-codex.exe'), OPENAI_API_KEY:'preflight-only-test-value' };
  let proc;
  let closed;
  let authCookie;
  let processOutput = '';
  async function start() {
    proc = spawn(process.execPath, ['server.mjs'], {env, stdio:['ignore','pipe','pipe']});
    closed = once(proc, 'close');
    proc.stdout.on('data', chunk => {processOutput += chunk;});
    proc.stderr.on('data', chunk => {processOutput += chunk;});
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`${base}/healthz`)).ok) return; } catch { /* Allow listener startup. */ }
      if (proc.exitCode !== null) break;
      await delay(50);
    }
    assert.fail(`进程未启动\n${processOutput}`);
  }
  async function stop() {
    if (!proc) return;
    proc.kill();
    await closed;
    proc = undefined;
  }
  async function api(path, method = 'GET', body, expected = 200, extraHeaders = {}) {
    const response = await fetch(base + '/api' + path, {method, headers:{
      ...(authCookie ? {cookie:authCookie} : {}),
      ...(body !== undefined ? {'content-type':'application/json'} : {}), ...extraHeaders,
    }, body:body === undefined ? undefined : JSON.stringify(body)});
    const data = response.status === 204 ? null : await response.json();
    assert.equal(response.status, expected, JSON.stringify(data));
    return {data, response};
  }
  async function login() {
    const {response} = await api('/session','POST',{token});
    assert.match(response.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
    authCookie = response.headers.get('set-cookie').split(';')[0];
  }
  async function completed(id, expectedStatus = 'succeeded') {
    for (let i = 0; i < 100; i++) {
      const {data} = await api(`/runs/${id}`);
      if (!['running','queued'].includes(data.status)) {
        assert.equal(data.status, expectedStatus, data.error);
        return data;
      }
      await delay(20);
    }
    assert.fail('运行未完成');
  }
  try {
    const threadId='123e4567-e89b-12d3-a456-426614174000';
    const sessionDir=join(dir,'codex-home','sessions','2026','12','27');
    mkdirSync(sessionDir,{recursive:true});
    writeFileSync(join(sessionDir,`rollout-2026-12-27T01-02-03-${threadId}.jsonl`),[
      {type:'session_meta',payload:{id:threadId,timestamp:'2026-12-27T01:02:03Z'}},
      {type:'event_msg',timestamp:'2026-12-27T01:02:04Z',payload:{type:'user_message',message:'请分析这个项目'}},
      {type:'response_item',timestamp:'2026-12-27T01:02:05Z',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'项目包含工作流服务'}]}},
    ].map(item=>JSON.stringify(item)).join('\n')+'\n');
    await start();
    assert.equal((await fetch(base)).status, 200);
    await api('/workflows','GET',undefined,401);
    await api('/session','POST',{token},403,{origin:'https://other.invalid'});
    await login();
    assert.equal((await fetch(`${base}/lib/graph.mjs`)).status,200);
    const library=await api('/codex-library');
    assert.equal(library.data.length,1);
    assert.equal(library.data[0].id,threadId);
    assert.deepEqual((await api(`/codex-library/${threadId}`)).data.messages.map(item=>item.text),['请分析这个项目','项目包含工作流服务']);
    const imported=await api('/workspaces/import','POST',{threadId,name:'既有 Codex 分析'},201);
    assert.equal(imported.data.providers[0],'codex');
    const duplicateImport=await api('/workspaces/import','POST',{threadId,name:'重复导入'},200);
    assert.equal(duplicateImport.data.id,imported.data.id);
    assert.equal((await api(`/workspaces/${imported.data.id}/content`)).data.messages[0].text,'请分析这个项目');
    const importedGraph=structuredClone(graph);
    importedGraph.nodes[0].config={mode:'reuse',workspaceId:imported.data.id};
    planGraph(importedGraph,{runnable:true,workspaceExists:id=>id===imported.data.id});
    await api('/workspaces/import','POST',{threadId:'../outside'},400);
    const importedFiles=join(dir,'workspaces',imported.data.id);
    mkdirSync(importedFiles,{recursive:true});writeFileSync(join(importedFiles,'report.md'),'Codex 生成的报告');
    assert.equal((await api(`/workspaces/${imported.data.id}/content`)).data.files[0].path,'report.md');
    assert.equal((await api(`/workspaces/${imported.data.id}/file?path=report.md`)).data.content,'Codex 生成的报告');
    await api(`/workspaces/${imported.data.id}/file?path=../outside`, 'GET', undefined,400);
    const {data: unavailable} = await api('/workflows','POST',{name:'无执行器工作流',graph:starterGraph()},201);
    await api(`/workflows/${unavailable.id}/run`,'POST',{inputs:{task:'不得静默模拟'}},422);
    const openaiGraph = structuredClone(starterGraph());
    openaiGraph.nodes.find(node => node.type === 'ai').config.provider = 'openai';
    const {data: missingModel} = await api('/workflows','POST',{name:'缺少模型工作流',graph:openaiGraph},201);
    const missingModelRun = await api(`/workflows/${missingModel.id}/run`,'POST',{inputs:{task:'不得发起网络请求'}},422);
    assert.match(missingModelRun.data.error, /没有模型配置/);
    const {data: workflow} = await api('/workflows','POST',{name:'周报统计',graph},201);
    await api(`/workflows/${workflow.id}/run`,'POST',{inputs:{count:'2'}},400);
    const {data: template} = await api('/templates','POST',{workflowId:workflow.id,name:'周报模板',description:'统计文档'},201);
    const {data: run} = await api(`/templates/${template.id}/run`,'POST',{inputs:{count:2}},202);
    const first = await completed(run.id);
    assert.deepEqual(first.output,{title:'报告：本周',count:2});
    assert.ok(first.steps.every(step => step.status === 'succeeded'));
    const edited = structuredClone(graph);
    edited.nodes[0].config = {mode:'reuse',workspaceId:first.workspaceId};
    edited.nodes[2].config.value = '更新：{{ inputs.title }}';
    await api(`/workflows/${workflow.id}`,'PUT',{name:workflow.name,graph:edited,revision:1});
    await api(`/workflows/${workflow.id}`,'PUT',{name:workflow.name,graph,revision:1},409);
    const {data: reuse} = await api(`/workflows/${workflow.id}/run`,'POST',{inputs:{count:3}},202);
    const reused = await completed(reuse.id);
    assert.equal(reused.workspaceId,first.workspaceId);
    assert.deepEqual(reused.output,{title:'更新：本周',count:3});
    const {data: copy} = await api(`/templates/${template.id}/instantiate`,'POST',{},201);
    assert.deepEqual(copy.graph,graph);
    const {data: rerun} = await api(`/runs/${first.id}/rerun`,'POST',{},202);
    const rerunDetail = await completed(rerun.id);
    assert.deepEqual(rerunDetail.output,first.output);
    assert.equal(rerunDetail.rerunOf,first.id);
    assert.equal(rerunDetail.templateVersion,1);
    const failing = structuredClone(graph);
    failing.nodes[1].config.value = '{{ inputs.title.missing }}';
    const {data: broken} = await api('/workflows','POST',{name:'失败分支',graph:failing},201);
    const {data: errorRun} = await api(`/workflows/${broken.id}/run`,'POST',{inputs:{count:1}},202);
    const failure = await completed(errorRun.id,'failed');
    assert.deepEqual(failure.steps.map(step => step.status),['succeeded','failed','succeeded','skipped']);
    await api(`/runs/${errorRun.id}/review`,'POST',{status:'in_progress',category:'输入或数据',owner:'运营值班组',nextStep:'补充字段校验',dueAt:'2026-12-30T00:00:00.000Z',evidence:[]},200);
    const reviewed = (await api(`/runs/${errorRun.id}`)).data;
    assert.equal(reviewed.review.status,'in_progress');
    assert.equal(reviewed.review.owner,'运营值班组');
    await api(`/runs/${errorRun.id}/review`,'POST',{status:'closed',category:'输入或数据',owner:'运营值班组',nextStep:'补充字段校验',dueAt:null,evidence:[{label:'字段校验修复记录',url:'https://internal.invalid/change/1'}]},200);
    assert.equal((await api(`/runs/${errorRun.id}`)).data.review.status,'closed');
    await api(`/runs/${errorRun.id}/review`,'POST',{status:'closed',category:'输入或数据',owner:'运营值班组',nextStep:'',dueAt:null,evidence:[]},400);
    const metrics = await api('/metrics');
    assert.equal(metrics.data.summary.total, 4);
    assert.equal(metrics.data.summary.succeeded, 3);
    assert.equal(metrics.data.summary.failed, 1);
    assert.equal(metrics.data.summary.successRate, 0.75);
    assert.equal(metrics.data.summary.successDenominator,4);
    assert.equal(metrics.data.summary.cancelRate,0);
    assert.match(metrics.data.windowSemantics,/半开区间/);
    assert.ok(metrics.data.summary.averageQueueMs >= 0);
    assert.ok(metrics.data.summary.averageRunMs >= 0);
    assert.ok(metrics.data.byWorkflow.some(item => item.workflowId === workflow.id && item.name === '周报统计' && item.status === 'succeeded' && item.count === 1));
    assert.ok(metrics.data.byWorkflow.some(item => item.templateId === template.id && item.name === '周报模板' && item.status === 'succeeded' && item.count === 2));
    assert.deepEqual(metrics.data.byExecutor, []);
    assert.equal(metrics.data.templateRuns, 2);
    assert.equal(metrics.data.nodeFailures.length, 1);
    assert.equal(metrics.data.nodeFailures[0].runId, errorRun.id);
    assert.equal(metrics.data.nodeFailures[0].nodeName, '入参');
    assert.equal(metrics.data.nodeFailures[0].reviewStatus,'closed');
    assert.equal((await api(`/runs/${first.id}`)).data.templateId, template.id);
    assert.equal((await api(`/runs/${first.id}`)).data.executors.length, 0);
    const windowedMetrics = await api('/metrics?from=not-a-date','GET',undefined,400);
    assert.match(windowedMetrics.data.error, /UTC 时间戳/);
    await stop();
    await start();
    await api('/runs','GET',undefined,401);
    await login();
    assert.deepEqual((await api(`/runs/${first.id}`)).data.output,first.output);
    assert.equal((await api(`/runs/${errorRun.id}`)).data.review.status,'closed');
    assert.equal((await api('/workspaces')).data.length,4);
  } finally {
    await stop();
    rmSync(dir,{recursive:true,force:true});
  }
});

test('云端公开源要求匹配的 Host', {timeout:15000}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sao-host-'));
  const port = await findPort();
  const env = { PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, TEMP:process.env.TEMP,
    SAO_HOST:'127.0.0.1', SAO_PORT:String(port), SAO_ACCESS_TOKEN:randomBytes(32).toString('hex'),
    SAO_DATA_DIR:dir, SAO_ORIGIN:'https://sao.example.test', SAO_SECURE_COOKIE:'1' };
  const proc = spawn(process.execPath, ['server.mjs'], {env, stdio:['ignore','pipe','pipe']});
  const closed = once(proc, 'close');
  async function request(host) {
    return new Promise((resolve, reject) => {
      const request = http.request({host:'127.0.0.1', port, path:'/api/session', headers:{host}}, response => {
        response.resume();
        response.on('end', () => resolve(response));
      });
      request.on('error', reject);
      request.end();
    });
  }
  try {
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break; } catch {}
      await delay(20);
    }
    assert.equal((await request('sao.example.test')).statusCode, 200);
    assert.equal((await request('wrong.example.test')).statusCode, 403);
  } finally {
    proc.kill();
    await closed;
    rmSync(dir, {recursive:true,force:true});
  }
});

test('HTTP 暴露管理员项目目录并接受可复用工作空间的项目绑定', {timeout:15000}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sao-project-http-'));
  const project = join(dir, 'project');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'README.md'), '# project');
  const port = await findPort();
  const base = `http://127.0.0.1:${port}`;
  const token = randomBytes(32).toString('hex');
  const env = { PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, TEMP:process.env.TEMP,
    SAO_HOST:'127.0.0.1', SAO_PORT:String(port), SAO_ACCESS_TOKEN:token, SAO_DATA_DIR:dir,
    SAO_PROJECT_ROOTS:`repo=${project}`, SAO_CODEX_BIN:join(dir, 'missing-codex.exe') };
  const proc = spawn(process.execPath, ['server.mjs'], {env, stdio:['ignore','pipe','pipe']});
  const closed = once(proc, 'close');
  let cookie;
  async function api(path, method='GET', body, expected=200) {
    const response = await fetch(base + '/api' + path, {method, headers:{...(cookie?{cookie}:{}), ...(body===undefined?{}:{'content-type':'application/json'})}, body:body===undefined?undefined:JSON.stringify(body)});
    const data = response.status === 204 ? null : await response.json();
    assert.equal(response.status, expected, JSON.stringify(data));
    return data;
  }
  try {
    for (let i=0;i<100;i++){try{if((await fetch(`${base}/healthz`)).ok)break;}catch{} await delay(20);}
    const session = await api('/session','POST',{token});
    assert.equal(session.authenticated,true);
    cookie = (await fetch(base + '/api/session',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token})})).headers.get('set-cookie').split(';')[0];
    const roots = await api('/project-roots');
    assert.equal(roots[0].id,'repo');
    assert.equal((await api('/project-roots/repo/file?path=README.md')).content,'# project');
    const graph = structuredClone(starterGraph());
    graph.nodes[0].config.projectRootId='repo';
    const workflow = await api('/workflows','POST',{name:'项目目录验证',graph},201);
    const stored = await api(`/workflows/${workflow.id}`);
    assert.equal(stored.graph.nodes[0].config.projectRootId,'repo');
    const template = await api('/templates','POST',{workflowId:workflow.id,name:'项目模板',description:'保留项目目录绑定'},201);
    assert.equal(template.graph.nodes[0].config.projectRootId,'repo');
    const copy = await api(`/templates/${template.id}/instantiate`,'POST',{},201);
    assert.equal(copy.graph.nodes[0].config.projectRootId,'repo');
    const workspaceId = '123e4567-e89b-12d3-a456-426614174010';
    const importedSessionDir=join(dir,'codex-home','sessions','2026','12','27');
    mkdirSync(importedSessionDir,{recursive:true});
    writeFileSync(join(importedSessionDir,`rollout-2026-12-27T01-02-03-${workspaceId}.jsonl`),[
      {type:'session_meta',payload:{id:workspaceId,timestamp:'2026-12-27T01:02:03Z'}},
      {type:'event_msg',timestamp:'2026-12-27T01:02:04Z',payload:{type:'user_message',message:'项目根验证'}},
    ].map(item=>JSON.stringify(item)).join('\n')+'\n');
    const workspace = await api('/workspaces/import','POST',{threadId:workspaceId,name:'已绑定项目的工作空间'},201);
    const reusedGraph = structuredClone(starterGraph());
    reusedGraph.nodes[0].config={mode:'reuse',workspaceId:workspace.id,projectRootId:'repo'};
    const reusedWorkflow = await api('/workflows','POST',{name:'待失效项目',graph:reusedGraph},201);
    await api('/project-roots/repo/file?path=../outside','GET',undefined,400);
    rmSync(project,{recursive:true,force:true});
    await api(`/workflows/${reusedWorkflow.id}/run`,'POST',{inputs:{task:'不得入队'}},409);
    assert.equal((await api('/runs')).some(run=>run.name==='待失效项目'),false);
  } finally { proc.kill(); await closed; rmSync(dir,{recursive:true,force:true}); }
});

test('HTTP 外部 Codex 历史来源可筛选、导入并保留来源绑定', {timeout:15000}, async () => {
  const root = mkdtempSync(join(tmpdir(), 'sao-codex-source-http-'));
  const dir = join(root, 'data');
  const external = join(root, 'external-codex');
  const threadId = '123e4567-e89b-12d3-a456-426614174011';
  mkdirSync(join(external, 'sessions', '2026', '12', '29'), {recursive:true});
  writeFileSync(join(external, 'sessions', '2026', '12', '29', `rollout-2026-12-29T01-02-03-${threadId}.jsonl`), [
    {type:'session_meta',payload:{id:threadId,timestamp:'2026-12-29T01:02:03Z',cli_version:'0.141.0'}},
    {type:'event_msg',timestamp:'2026-12-29T01:02:04Z',payload:{type:'user_message',message:'外部来源任务'}},
    {type:'response_item',timestamp:'2026-12-29T01:02:05Z',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'外部来源结果'}]}},
  ].map(item=>JSON.stringify(item)).join('\n')+'\n');
  const port = await findPort();
  const base = `http://127.0.0.1:${port}`;
  const token = randomBytes(32).toString('hex');
  const env = { PATH:process.env.PATH, SystemRoot:process.env.SystemRoot, TEMP:process.env.TEMP,
    SAO_HOST:'127.0.0.1', SAO_PORT:String(port), SAO_ACCESS_TOKEN:token, SAO_DATA_DIR:dir,
    SAO_CODEX_HOME:join(dir,'codex-home'), SAO_CODEX_HISTORY_ROOTS:`external=${external}`,
    SAO_CODEX_BIN:join(dir,'missing-codex.exe') };
  const proc = spawn(process.execPath, ['server.mjs'], {env, stdio:['ignore','pipe','pipe']});
  const closed = once(proc, 'close');
  let cookie;
  async function api(path, method='GET', body, expected=200) {
    const response = await fetch(base + '/api' + path, {method, headers:{...(cookie?{cookie}:{}), ...(body===undefined?{}:{'content-type':'application/json'})}, body:body===undefined?undefined:JSON.stringify(body)});
    const data = response.status === 204 ? null : await response.json();
    assert.equal(response.status, expected, JSON.stringify(data));
    return data;
  }
  try {
    for (let i=0;i<100;i++){try{if((await fetch(`${base}/healthz`)).ok)break;}catch{} await delay(20);}
    const login = await fetch(base + '/api/session',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token})});
    cookie = login.headers.get('set-cookie').split(';')[0];
    const sources = await api('/codex-sources');
    assert.deepEqual(sources.map(item=>item.id), ['managed','external']);
    assert.equal(sources[1].readOnly, true);
    const page = await api(`/codex-library?source=external&limit=10`);
    assert.equal(page.source.id, 'external');
    assert.equal(page.items[0].id, threadId);
    const detail = await api(`/codex-library/${threadId}?source=external`);
    assert.equal(detail.sourceId, 'external');
    assert.equal(detail.messages.at(-1).text, '外部来源结果');
    assert.equal(detail.coverage, 'paged');
    assert.equal(detail.nextCursor, null);
    const workspace = await api('/workspaces/import','POST',{threadId,sourceId:'external',name:'外部 Codex 工作空间'},201);
    assert.equal(workspace.codexSourceId, 'managed');
    const sourceFile = join(external, 'sessions', '2026', '12', '29', `rollout-2026-12-29T01-02-03-${threadId}.jsonl`);
    assert.equal(readFileSync(sourceFile, 'utf8').includes('外部来源结果'), true);
    const importedFile = join(dir, 'codex-home', 'sessions', '2026', '12', '29', `rollout-2026-12-29T01-02-03-${threadId}.jsonl`);
    assert.equal(readFileSync(importedFile, 'utf8'), readFileSync(sourceFile, 'utf8'));
    const content = await api(`/workspaces/${workspace.id}/content`);
    assert.equal(content.codexSource.id, 'managed');
    assert.equal(content.messages[0].text, '外部来源任务');
  } finally {
    proc.kill();
    await closed;
    rmSync(root,{recursive:true,force:true});
  }
});
