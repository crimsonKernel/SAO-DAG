import { graphDiagnostics, planGraph, validateInputs, withEdge } from '/lib/graph.mjs';
(() => {
  'use strict';
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
  const statusName = {queued:'排队中',running:'运行中',succeeded:'执行成功',failed:'执行失败',canceled:'已取消',interrupted:'已中断',skipped:'已跳过'};
  const types = {
    workspace:['⌂','对话工作空间','#3566e8'],input:['≋','输入','#4984a4'],
    transform:['▤','数据处理','#8564bd'],ai:['✳','AI 执行器','#d17a45'],output:['↗','输出','#368d75'],
  };
  const state = {workflows:[],presets:[],templates:[],runs:[],workspaces:[],projectRoots:[],codexSources:[],codexSourceId:'managed',codexSessions:[],codexCursor:null,codexHasMore:false,codexScanTruncated:false,sessionContent:null,workspaceFileCursor:null,workspaceFileHasMore:false,workspaceFileItems:[],metrics:null,metricsRange:{from:'',to:''},executor:{},workflow:null,selected:'',selectedEdge:null,view:'editor',zoom:1,pan:{x:85,y:115},saveTimer:0,pollTimer:0,toastTimer:0,edgeStart:'',edgeTargets:[],edgeTargetIndex:0,busy:false,savePromise:null};
  let dialogAction = null;
  let editVersion=0, savedVersion=0;
  const undo=[], redo=[];

  async function api(path,{method='GET',body,headers={}}={}) {
    const response=await fetch(`/api${path}`,{method,credentials:'same-origin',cache:'no-store',
      headers:{...(body===undefined?{}:{'Content-Type':'application/json'}),...headers},
      body:body===undefined?undefined:JSON.stringify(body)});
    if(response.status===401&&path!=='/session'){const dialog=byId('session-dialog');if(!dialog.open)dialog.showModal();throw Error('登录已过期，请重新连接');}
    if(response.status===204)return null;
    const data=await response.json().catch(()=>({}));
    if(!response.ok)throw Error(data.error||`请求失败 (${response.status})`);
    return data;
  }
  function byId(id){return document.getElementById(id);}
  function message(value,error=false){const item=byId('toast');item.textContent=value;item.hidden=false;item.classList.toggle('error',error);clearTimeout(state.toastTimer);state.toastTimer=setTimeout(()=>item.hidden=true,3500);}
  function mark(text,kind=''){const item=byId('save-status');item.textContent=text;item.className=`saved-pill ${kind}`.trim();}
  function displayStatus(value){return statusName[value]||value||'等待上游';}

  function emptyGraph(){
    return {nodes:[
      {id:'workspace',type:'workspace',label:'对话工作空间',x:45,y:125,config:{mode:'new'}},
      {id:'input',type:'input',label:'任务输入',x:330,y:125,config:{value:'{{ inputs.task }}'}},
      {id:'codex',type:'ai',label:'Codex 执行',x:615,y:125,config:{provider:'codex',output:'text',prompt:'请处理以下任务，并提供清楚、可复核的结果：\n{{ nodes.input }}'}},
      {id:'output',type:'output',label:'工作流结果',x:900,y:125,config:{value:'{{ nodes.codex.text }}'}},
    ],edges:[{source:'workspace',target:'input'},{source:'input',target:'codex'},{source:'codex',target:'output'}],
    inputs:[{key:'task',label:'任务说明',type:'string',required:true}]};
  }
  async function refresh(){
    const [workflows,presets,templates,runs,workspaces,status,projectRoots,codexSources]=await Promise.all([
      api('/workflows'),api('/presets'),api('/templates'),api('/runs'),api('/workspaces'),api('/status'),api('/project-roots'),api('/codex-sources'),
    ]);
    Object.assign(state,{workflows,presets,templates,runs,workspaces,executor:status.executor,projectRoots,codexSources});
    byId('workflow-count').textContent=String(workflows.length);
    byId('executor-dot').classList.toggle('online',Object.values(status.executor).some(Boolean));
    byId('executor-status').textContent=Object.entries(status.executor).filter(([,ready])=>ready).map(([provider])=>provider==='codex'?'Codex CLI':'OpenAI Responses').join(' · ')||'AI 执行器未就绪，请配置服务器凭据';
    byId('queue-status').textContent=`活动 ${status.active} · 排队 ${status.queued}`;
    const recent=byId('recent-list');recent.replaceChildren();
    for(const workflow of workflows.slice(0,15)){const item=document.createElement('button');item.type='button';item.className=`recent-item${workflow.id===state.workflow?.id?' selected':''}`;item.dataset.openWorkflow=workflow.id;item.textContent=workflow.name;recent.append(item);}
  }
  async function createWorkflow(){
    const item=await api('/workflows',{method:'POST',body:{name:'新工作流',graph:emptyGraph()}});
    await refresh();await loadWorkflow(item.id);setView('editor');message('已创建可运行的工作流，请配置输入与 AI 节点。');
  }
  async function loadWorkflow(id){
    if(state.workflow && id!==state.workflow.id && !(await save())) throw Error('请先解决当前工作流的保存错误');
    clearTimeout(state.saveTimer);
    const item=await api(`/workflows/${encodeURIComponent(id)}`);
    undo.length=redo.length=0;editVersion=savedVersion=0;state.runStatuses=null;
    Object.assign(state,{workflow:item,selected:item.graph.nodes[0]?.id||'',edgeStart:'',edgeTargets:[],edgeTargetIndex:0});
    byId('workflow-title').disabled=false;byId('workflow-title').value=item.name;
    byId('revision').textContent=`v${item.revision}`;
    byId('updated-at').textContent=`最后保存于 ${new Date(item.updatedAt).toLocaleString('zh-CN')}`;
    byId('crumb-title').textContent=item.name;byId('canvas-empty').hidden=Boolean(item.graph.nodes.length);
    byId('inspector').hidden=false;renderGraph();fitGraph();restoreCanvasView(item.id);renderInspector();mark('已保存');renderRecent();
  }
  function renderRecent(){
    byId('workflow-count').textContent=String(state.workflows.length);
    for(const item of $$('.recent-item'))item.classList.toggle('selected',item.dataset.openWorkflow===state.workflow?.id);
  }
  function setView(view){
    state.view=view;
    for(const button of $$('.nav-item'))button.classList.toggle('active',button.dataset.view===view);
    byId('editor-view').hidden=view!=='editor';byId('collection-view').hidden=view==='editor';
    for(const button of $$('.editor-action'))button.hidden=view!=='editor';
    const labels={editor:['工作流',''],templates:['模板库','可重复运行并保留提示词快照的工作流'],runs:['运行记录','查看真实执行状态和节点输出'],presets:['提示词与技能','管理供 AI 执行器使用的文本预设'],codex:['Codex 对话','导入托管 Codex 会话，查看消息和工具活动'],workspaces:['工作空间','浏览对话内容和 Codex 生成的项目文件']};
    byId('view-label').textContent=labels[view][0];
    if(view==='editor'){byId('crumb-title').textContent=state.workflow?.name||'选择工作流';return;}
    if(state.saveTimer)void save();
    renderCollection(view);
    if(view==='codex')void refreshCodex();
    if(view==='runs')void refreshMetrics();
  }
  async function refreshMetrics(){
    try{const query=new URLSearchParams();if(state.metricsRange.from)query.set('from',`${state.metricsRange.from}T00:00:00.000Z`);if(state.metricsRange.to){const end=new Date(`${state.metricsRange.to}T00:00:00.000Z`);end.setUTCDate(end.getUTCDate()+1);query.set('to',end.toISOString());}state.metrics=await api(`/metrics${query.size?`?${query}`:''}`);if(state.view==='runs')renderCollection('runs');}
    catch(error){if(state.view==='runs')byId('collection-description').textContent=`运行指标暂不可用：${error.message}`;}
  }
  function exportMetrics(){
    if(!state.metrics)return message('运营指标尚未加载',true);
    const rows=[
      ['类别','名称','状态','数量','工作流编号','模板编号','执行器','错误','统计开始','统计结束'],
      ['汇总','总运行数','',state.metrics.summary.total,'','','','','', ''],
      ['汇总','成功率','已完成分母',state.metrics.summary.successRate===null?'':state.metrics.summary.successRate,'','','','','',''],
      ['汇总','已完成分母','',state.metrics.summary.successDenominator,'','','','','',''],
      ['汇总','取消率','',state.metrics.summary.cancelRate??'','','','','','',''],
      ['汇总','平均排队毫秒','',state.metrics.summary.averageQueueMs??'','','','','','',''],
      ['汇总','平均运行毫秒','',state.metrics.summary.averageRunMs??'','','','','','',''],
      ...state.metrics.byWorkflow.map(item=>['工作流/模板',item.name,item.status,item.count,item.workflowId||'',item.templateId||'','','',state.metrics.window.from||'',state.metrics.window.to||'']),
      ...state.metrics.byExecutor.map(item=>['执行器',item.provider,'成功/总量',`${item.succeeded}/${item.total}`,'','','','','','']),
      ...state.metrics.nodeFailures.map(item=>['节点失败',item.runName,'failed',1,item.workflowId||'',item.templateId||'',item.nodeName,item.error,state.metrics.window.from||'',state.metrics.window.to||'']),
    ];
    const csv='\uFEFF'+rows.map(row=>row.map(value=>`"${String(value??'').replaceAll('"','""')}"`).join(',')).join('\r\n');
    const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));
    const link=document.createElement('a');link.href=url;link.download=`sao-dag-metrics-${new Date().toISOString().slice(0,10)}.csv`;link.click();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  async function refreshCodex(){
    const button=byId('collection-create');if(button.disabled)return;
    button.disabled=true;byId('collection-content').textContent='正在读取托管对话…';
    try{const page=await api(`/codex-library?source=${encodeURIComponent(state.codexSourceId)}&limit=50`);state.codexSessions=page.items;state.codexCursor=page.nextCursor;state.codexHasMore=page.hasMore;state.codexScanTruncated=Boolean(page.scanTruncated);if(state.view==='codex')renderCollection('codex');}
    catch(error){if(state.view==='codex')byId('collection-content').textContent=error.message;}
    finally{button.disabled=false;}
  }
  async function loadMoreCodex(){
    if(!state.codexHasMore||!state.codexCursor)return;
    const button=$('[data-codex-more]',byId('collection-content'));if(button)button.disabled=true;
    try{const page=await api(`/codex-library?source=${encodeURIComponent(state.codexSourceId)}&limit=50&cursor=${encodeURIComponent(state.codexCursor)}`);state.codexSessions.push(...page.items);state.codexCursor=page.nextCursor;state.codexHasMore=page.hasMore;state.codexScanTruncated=Boolean(page.scanTruncated);renderCollection('codex');}
    catch(error){message(error.message,true);}
  }
  function runnableDiagnostics(graph){
    const start=graph?.nodes?.find(node=>node.type==='workspace');
    if(start?.config?.mode==='reuse'&&start.config.projectRootId===undefined){
      const workspace=state.workspaces.find(item=>item.id===start.config.workspaceId);
      if(workspace?.projectRootId&&!state.projectRoots.some(item=>item.id===workspace.projectRootId))
        return {valid:false,issues:[{message:'复用工作空间绑定的项目目录未配置，请重新选择项目目录'}],order:[]};
    }
    return graphDiagnostics(graph,{runnable:true,presets:Object.fromEntries(state.presets.map(item=>[item.id,item])),
      workspaceExists:id=>state.workspaces.some(item=>item.id===id),
      projectRootExists:id=>state.projectRoots.some(item=>item.id===id)});
  }
  function updateGraphState(){
    const result=runnableDiagnostics(state.workflow.graph),status=byId('canvas-status');
    status.textContent=result.valid?'DAG 可运行':result.issues[0].message;
    status.parentElement.classList.toggle('invalid',!result.valid);
  }
  function nodeSummary(node){
    if(node.type==='workspace')return node.config.mode==='reuse'?(state.workspaces.find(item=>item.id===node.config.workspaceId)?.name||'选择对话工作空间'):'每次运行创建新对话';
    if(node.type==='ai')return `${node.config.provider==='openai'?'OpenAI Responses':'Codex CLI'} · ${node.config.output==='json'?'JSON':'文本'}`;
    const value=node.config.value;return typeof value==='string'?value||types[node.type][1]:JSON.stringify(value)??types[node.type][1];
  }
  function nodeScope(node){
    const ancestors=new Set();
    const parents=new Map(state.workflow.graph.nodes.map(item=>[item.id,[]]));
    for(const edge of state.workflow.graph.edges)parents.get(edge.target)?.push(edge.source);
    const visit=id=>{for(const parent of parents.get(id)||[]){if(ancestors.has(parent))continue;ancestors.add(parent);visit(parent);}};
    visit(node.id);
    const upstream=state.workflow.graph.nodes.filter(item=>ancestors.has(item.id));
    const names=upstream.map(item=>`${item.label} (${item.id})`).join('、')||'无上游节点';
    return `<section class="config-section scope-panel"><h3>统一数据上下文</h3><p class="field-hint">此节点只读取工作流输入、当前工作空间和已完成的上游节点结果。</p><p class="readonly-note"><b>可读上游：</b>${escape(names)}<br><b>表达式：</b><code>{{ inputs.key }}</code> · <code>{{ nodes.node_id }}</code> · <code>{{ workspace.content.files }}</code></p></section>`;
  }
  function renderGraph(){
    if(!state.workflow)return;
    byId('undo-graph').disabled=!undo.length;byId('redo-graph').disabled=!redo.length;
    const graph=byId('graph');graph.replaceChildren();
    byId('graph-world').style.transform=`translate(${state.pan.x}px,${state.pan.y}px) scale(${state.zoom})`;
    byId('reset-zoom').textContent=`${Math.round(state.zoom*100)}%`;
    updateGraphState();
    for(const [index,node] of state.workflow.graph.nodes.entries()){
      const [glyph,label,color]=types[node.type];
      const card=document.createElement('article');card.className=`node ${node.id===state.selected?'selected':''} ${state.runStatuses?.[node.id]||''}`;card.dataset.node=node.id;card.tabIndex=0;
      card.style.left=`${node.x}px`;card.style.top=`${node.y}px`;card.setAttribute('aria-label',`${label}: ${node.label}`);
      const target=state.edgeTargets[state.edgeTargetIndex];
      const inputPort=node.type==='workspace'?'':`<button class="port input${target===node.id?' pending':''}" data-port="in" data-node="${escape(node.id)}" aria-label="${escape(node.label)}输入端口${target===node.id?'，当前连线目标':''}" aria-pressed="${target===node.id}"></button>`;
      const outputPort=node.type==='output'?'':`<button class="port output${state.edgeStart===node.id?' pending':''}" data-port="out" data-node="${escape(node.id)}" aria-label="${escape(node.label)}输出端口" aria-pressed="${state.edgeStart===node.id}"></button>`;
      card.innerHTML=`${inputPort}<div class="node-head" data-drag="${escape(node.id)}"><i class="node-icon" style="color:${color}">${glyph}</i><span class="node-heading"><strong>${escape(node.label)}</strong><small>${escape(label)}</small></span><span class="node-index">${String(index+1).padStart(2,'0')}</span></div><p class="node-description">${escape(nodeSummary(node))}</p><div class="node-foot"><span>${state.workflow.graph.edges.filter(edge=>edge.source===node.id).length} 个下游</span><span>${escape(displayStatus(state.runStatuses?.[node.id]||'就绪'))}</span></div>${outputPort}`;
      graph.append(card);
    }
    drawEdges();
  }
  function drawEdges(){
    const svg=byId('edges');svg.replaceChildren();
    const nodes=new Map(state.workflow?.graph.nodes.map(node=>[node.id,node])||[]);
    for(const edge of state.workflow?.graph.edges||[]){
      const a=nodes.get(edge.source),b=nodes.get(edge.target);if(!a||!b)continue;
      const group=document.createElementNS('http://www.w3.org/2000/svg','g');
      group.setAttribute('class',`edge-group${state.selectedEdge===edge?' selected':''}`);group.setAttribute('role','button');group.tabIndex=0;
      group.setAttribute('aria-label',`双击删除 ${a.label} 至 ${b.label} 的连接`);
      const path=`M ${a.x+244} ${a.y+60} C ${a.x+294} ${a.y+60} ${b.x-50} ${b.y+60} ${b.x} ${b.y+60}`;
      for(const cls of ['edge-path','edge-hit']){const line=document.createElementNS('http://www.w3.org/2000/svg','path');line.setAttribute('class',cls);line.setAttribute('d',path);group.append(line);}
      group.addEventListener('click',event=>{event.stopPropagation();state.selectedEdge=edge;state.selected='';renderGraph();renderInspector();});
      group.addEventListener('dblclick',event=>{event.stopPropagation();removeEdge(edge);});
      group.addEventListener('keydown',event=>{if(event.key==='Delete'||event.key==='Backspace'){event.preventDefault();removeEdge(edge);}});
      svg.append(group);
    }
  }
  function checkpoint(graph=state.workflow.graph){undo.push(structuredClone(graph));if(undo.length>30)undo.shift();redo.length=0;}
  function restoreGraph(reverse){
    const from=reverse?redo:undo,to=reverse?undo:redo;
    if(!state.workflow||!from.length)return;
    to.push(state.workflow.graph);state.workflow.graph=from.pop();state.edgeStart='';state.edgeTargets=[];state.edgeTargetIndex=0;state.selectedEdge=null;
    state.selected=state.workflow.graph.nodes.some(node=>node.id===state.selected)?state.selected:'';
    renderGraph();renderInspector();scheduleSave();
  }
  function removeEdge(edge){checkpoint();state.workflow.graph.edges=state.workflow.graph.edges.filter(item=>item!==edge);renderGraph();scheduleSave();}
  function zoomAt(next,cx,cy){
    const previous=state.zoom,zoom=Math.max(.35,Math.min(1.7,next));
    const x=(cx-state.pan.x)/previous,y=(cy-state.pan.y)/previous;
    state.zoom=zoom;state.pan={x:cx-x*zoom,y:cy-y*zoom};renderGraph();saveCanvasView();
  }
  function saveCanvasView(){
    if(!state.workflow)return;
    try{localStorage.setItem(`sao-dag-canvas:${state.workflow.id}`,JSON.stringify({zoom:state.zoom,pan:state.pan}));}catch{}
  }
  function restoreCanvasView(id){
    try{
      const view=JSON.parse(localStorage.getItem(`sao-dag-canvas:${id}`));
      if(!view||!Number.isFinite(view.zoom)||view.zoom<.35||view.zoom>1.7||
          !Number.isFinite(view.pan?.x)||!Number.isFinite(view.pan?.y))return;
      state.zoom=view.zoom;state.pan={x:view.pan.x,y:view.pan.y};renderGraph();
    }catch{}
  }
  function fitGraph(){
    const nodes=state.workflow?.graph.nodes;if(!nodes?.length)return;
    const canvas=byId('canvas');
    const left=Math.min(...nodes.map(node=>node.x)),right=Math.max(...nodes.map(node=>node.x+244));
    const top=Math.min(...nodes.map(node=>node.y)),bottom=Math.max(...nodes.map(node=>node.y+120));
    state.zoom=Math.max(.35,Math.min(1.3,(canvas.clientWidth-60)/(right-left),(canvas.clientHeight-115)/(bottom-top)));
    state.pan={x:(canvas.clientWidth-(right-left)*state.zoom)/2-left*state.zoom,
      y:(canvas.clientHeight-(bottom-top)*state.zoom)/2-top*state.zoom};
    renderGraph();saveCanvasView();
  }
  function connect(source,target){
    try{const graph=withEdge(state.workflow.graph,source,target);checkpoint();state.workflow.graph=graph;state.edgeStart='';state.edgeTargets=[];state.edgeTargetIndex=0;message('节点已连接');renderGraph();scheduleSave();}
    catch(error){message(error.message,true);}
  }
  function validEdgeTargets(source){
    if(!state.workflow)return [];
    return state.workflow.graph.nodes.map(node=>node.id).filter(target=>{
      try{withEdge(state.workflow.graph,source,target);return true;}catch{return false;}
    });
  }
  function inputPanel(){
    const inputs=state.workflow.graph.inputs||[];
    return `<section class="field"><strong>运行参数</strong><p class="field-hint">提示词可以读取 <code>{{ inputs.key }}</code>、上游文本 <code>{{ nodes.node_id.text }}</code> 或 JSON 字段 <code>{{ nodes.node_id.json.field }}</code>。</p>${inputs.map((item,index)=>`<div class="edge-item"><span><b>${escape(item.label||item.key)}</b><br><small>${escape(item.key)} · ${escape(item.type)}${item.required?' · 必填':''}${item.default!==undefined?' · 有默认值':''}</small></span><span><button class="text-btn" type="button" data-edit-input="${index}">编辑</button><button class="icon-btn danger" type="button" data-remove-input="${index}" aria-label="删除输入">×</button></span></div>`).join('')}<button class="light-btn" type="button" data-action="add-input">＋ 添加输入字段</button></section>`;
  }
  function configField(label,key,value,{kind='input',hint='',placeholder=''}={}){
    const control=kind==='textarea'?`<textarea data-config="${key}" placeholder="${escape(placeholder)}">${escape(value)}</textarea>`:`<input data-config="${key}" value="${escape(value)}" placeholder="${escape(placeholder)}">`;
    return `<label>${label}</label>${control}${hint?`<p class="field-hint">${hint}</p>`:''}`;
  }
  function edgePanel(){
    const edges=state.workflow?.graph.edges||[],nodes=new Map(state.workflow.graph.nodes.map(node=>[node.id,node]));
    return `<section class="field"><strong>连接</strong><p class="field-hint">选择连接后可按 Delete 删除。</p>${edges.map((edge,index)=>{const source=nodes.get(edge.source),target=nodes.get(edge.target);return `<div class="edge-item"><span>${escape(source?.label||edge.source)} → ${escape(target?.label||edge.target)}</span><button class="icon-btn danger" type="button" data-remove-edge="${index}" aria-label="删除 ${escape(source?.label||edge.source)} 至 ${escape(target?.label||edge.target)} 的连接">×</button></div>`;}).join('')}</section>`;
  }
  function renderInspector(){
    const body=byId('inspector-body');if(!state.workflow){body.replaceChildren();return;}
    const node=state.workflow.graph.nodes.find(item=>item.id===state.selected);
    byId('inspector-title').textContent=node?node.label:'运行参数';
    if(!node){body.innerHTML=`${inputPanel()}${edgePanel()}<p class="field-hint">变量替换直接传递节点结果；表达式不会运行 JavaScript。</p>`;return;}
    let settings='';
    if(node.type==='workspace'){
      const reused=state.workspaces.find(workspace=>workspace.id===node.config.workspaceId);
      const hasProjectRootOverride=Object.prototype.hasOwnProperty.call(node.config,'projectRootId');
      const inheritedProjectRoot=node.config.mode==='reuse'&&!hasProjectRootOverride?reused?.projectRootId:null;
      const selectedRoot=hasProjectRootOverride?node.config.projectRootId:(node.config.mode==='reuse'?'__inherit':'__none');
      const missingRoot=typeof selectedRoot==='string'&&!['__inherit','__none'].includes(selectedRoot)&&!state.projectRoots.some(project=>project.id===selectedRoot);
      const rootOptions=`${node.config.mode==='reuse'?`<option value="__inherit" ${selectedRoot==='__inherit'?'selected':''}>继承工作空间绑定${inheritedProjectRoot?` · ${escape(inheritedProjectRoot)}`:''}</option>`:''}<option value="__none" ${selectedRoot===null||selectedRoot==='__none'?'selected':''}>仅使用平台工作空间</option>${missingRoot?`<option value="${escape(selectedRoot)}" selected>项目目录不可用 · ${escape(selectedRoot)}</option>`:''}${state.projectRoots.map(project=>`<option value="${escape(project.id)}" ${selectedRoot===project.id?'selected':''}>${escape(project.id)} · ${escape(project.path)}</option>`).join('')}`;
      settings=`<label>工作空间模式</label><select data-config="mode"><option value="new" ${node.config.mode!=='reuse'?'selected':''}>创建新对话</option><option value="reuse" ${node.config.mode==='reuse'?'selected':''}>复用既有工作空间</option></select>${node.config.mode==='reuse'?`<label>工作空间</label><select data-config="workspaceId"><option value="">选择工作空间</option>${state.workspaces.map(workspace=>`<option value="${escape(workspace.id)}" ${node.config.workspaceId===workspace.id?'selected':''}>${escape(workspace.name)}${workspace.projectRootId?' · 已绑定项目':''} · ${escape(workspace.providers.join('、')||'暂无对话')} · Codex ${escape(workspace.codexSourceId||'managed')}</option>`).join('')}</select><p class="field-hint">复用工作空间固定使用其已绑定的托管 Codex 会话。</p>`:configField('工作空间名称','name',node.config.name||'')}<p class="field-hint">新对话始终在 SAO 托管 Codex 中创建。外部历史库只读；请先在“Codex 对话”中导入，平台会复制会话后再允许复用。</p><label>项目目录</label><select data-config="projectRootId">${rootOptions}</select><p class="field-hint">项目路径由服务管理员通过 SAO_PROJECT_ROOTS 明确允许。更改会保存到对话工作空间，其他复用该空间的工作流也会使用新绑定。只读为默认，Codex 可写仍需节点明确选择 workspace-write。</p>`;
    }else if(node.type==='ai'){
      const prompts=state.presets.filter(item=>item.kind==='prompt'),skills=state.presets.filter(item=>item.kind==='skill');
      settings=`<label>执行器</label><select data-config="provider"><option value="codex" ${node.config.provider!=='openai'?'selected':''}>Codex CLI ${state.executor.codex?'· 可用':'· 未配置'}</option><option value="openai" ${node.config.provider==='openai'?'selected':''}>OpenAI Responses ${state.executor.openai?'· 可用':'· 未配置'}</option></select>${configField('模型（可选）','model',node.config.model||'',{placeholder:'采用服务器端配置'})}<label>Codex 沙箱</label><select data-config="sandbox"><option value="read-only" ${node.config.sandbox!=='workspace-write'?'selected':''}>只读（默认）</option><option value="workspace-write" ${node.config.sandbox==='workspace-write'?'selected':''}>工作空间可写</option></select><p class="field-hint">Codex 只在此工作空间内获得可写权限。</p><label>提示词预设</label><select data-config="promptPresetId"><option value="">无</option>${prompts.map(item=>`<option value="${escape(item.id)}" ${node.config.promptPresetId===item.id?'selected':''}>${escape(item.name)}</option>`).join('')}</select>${configField('提示词','prompt',node.config.prompt||'',{kind:'textarea',hint:'可插入 {{ inputs.task }}、{{ nodes.previous.text }}、{{ nodes.ai.json.field }} 或 {{ workspace.id }}'})}<label>技能预设</label><select data-config="skillIds" multiple size="${Math.max(2,Math.min(skills.length,5))}">${skills.map(item=>`<option value="${escape(item.id)}" ${(node.config.skillIds||[]).includes(item.id)?'selected':''}>${escape(item.name)}</option>`).join('')}</select><label>输出格式</label><select data-config="output"><option value="text" ${node.config.output!=='json'?'selected':''}>文本</option><option value="json" ${node.config.output==='json'?'selected':''}>JSON（结果提供 json 字段）</option></select>${configField('执行超时（秒）','timeoutSeconds',node.config.timeoutSeconds||300)}<p class="field-hint">节点将调用服务器已连接的真实 AI 执行器。</p>`;
    }else{
      const isJson=node.config.valueMode==='json';
      settings=`<label>字段类型</label><select data-config="valueMode"><option value="text" ${!isJson?'selected':''}>文本与变量拼接</option><option value="json" ${isJson?'selected':''}>JSON 结构</option></select>${configField(node.type==='input'?'读取字段':'字段值','value',isJson?JSON.stringify(node.config.value??null,null,2):node.config.value??'',{kind:isJson||node.type==='output'?'textarea':'input',hint:'可引用工作流输入和上游节点字段。'})}${node.type==='input'?`<label>字段绑定</label><textarea data-bindings placeholder="JSON 对象">${escape(JSON.stringify(node.config.bindings||{},null,2))}</textarea><p class="field-hint">绑定值同时计算，并且只对该节点及下游可见。</p>`:''}`;
    }
    body.innerHTML=`${configField('节点名称','label',node.label)}${settings}${nodeScope(node)}<hr>${inputPanel()}${edgePanel()}<div class="field-actions"><button type="button" class="light-btn danger" data-action="delete-node">删除节点</button></div>`;
  }
  function updateInspector(event){
    const control=event.target.closest('[data-config]');
    if(!control)return;
    const node=state.workflow?.graph.nodes.find(item=>item.id===state.selected);if(!node)return;
    const key=control.dataset.config;
    const previous=structuredClone(state.workflow.graph);
    if(key==='valueMode'){
      const value=node.config.value;
      node.config.valueMode=control.value;
      if(control.value==='text'&&typeof value!=='string')node.config.value=JSON.stringify(value??null,null,2);
      checkpoint(previous);renderInspector();renderGraph();scheduleSave();return;
    }
    if(key==='value'&&node.config.valueMode==='json'){
      try{node.config.value=JSON.parse(control.value);control.setCustomValidity('');}catch{message('节点值需要有效 JSON',true);control.setCustomValidity('请填写有效 JSON');control.reportValidity();return;}
    }
    if(key==='skillIds')node.config[key]=[...control.selectedOptions].map(item=>item.value);
    else if(key==='timeoutSeconds'){
      const timeout=Number(control.value);if(!Number.isInteger(timeout)||timeout<1||timeout>3600){message('执行超时需为 1–3600 秒',true);control.value=node.config.timeoutSeconds||300;return;}node.config[key]=timeout;
    }else if(key==='label'){
      node.label=control.value.trim()||types[node.type][1];
      byId('inspector-title').textContent=node.label;
    }else if(key!=='value'||node.config.valueMode!=='json')node.config[key]=control.value;
    if(key==='mode'&&control.value==='new')delete node.config.workspaceId;
    if(key==='workspaceId'&&!control.value)delete node.config.workspaceId;
    if(key==='projectRootId'){
      if(control.value==='__inherit')delete node.config.projectRootId;
      else if(control.value==='__none')node.config.projectRootId=null;
      else node.config.projectRootId=control.value;
    }
    checkpoint(previous);renderGraph();
    if(['mode','workspaceId','codexSourceId','projectRootId','provider','promptPresetId','label'].includes(key))renderInspector();
    scheduleSave();
  }
  function scheduleSave(){
    if(!state.workflow)return;editVersion++;mark('未保存','unsaved');clearTimeout(state.saveTimer);state.saveTimer=setTimeout(()=>void save(),600);
  }
  async function save(){
    if(!state.workflow)return false;
    clearTimeout(state.saveTimer);state.saveTimer=0;
    if(state.savePromise){if(!(await state.savePromise))return false;return save();}
    if(savedVersion===editVersion)return true;
    const item=state.workflow,version=editVersion;
    mark('保存中');
    state.savePromise=(async()=>{
      try{
        const saved=await api(`/workflows/${encodeURIComponent(item.id)}`,{method:'PUT',body:{name:item.name,graph:item.graph,revision:item.revision}});
        if(state.workflow===item){item.revision=saved.revision;item.updatedAt=saved.updatedAt;savedVersion=version;byId('revision').textContent=`v${saved.revision}`;byId('updated-at').textContent=`最后保存于 ${new Date(saved.updatedAt).toLocaleString('zh-CN')}`;mark(editVersion===version?'已保存':'未保存',editVersion===version?'':'unsaved');byId('global-error').hidden=true;const recent=$(`[data-open-workflow="${saved.id}"]`);if(recent)recent.textContent=saved.name;}
        return true;
      }catch(error){
        mark('保存失败','error');
        const alert=byId('global-error');alert.textContent=`保存工作流失败：${error.message}`;
        if(error.message.includes('修订')){const button=document.createElement('button');button.type='button';button.textContent='重新载入服务器版本';button.onclick=()=>void loadWorkflow(item.id);alert.append(button);}
        alert.hidden=false;
        return false;
      }finally{state.savePromise=null;}
    })();
    return state.savePromise;
  }
  function addNode(type){
    if(!state.workflow)return;
    if(type==='workspace'&&state.workflow.graph.nodes.some(node=>node.type==='workspace'))return message('工作流只能有一个对话工作空间起点',true);
    const configs={workspace:{mode:'new'},input:{value:'{{ inputs.task }}'},transform:{value:''},ai:{provider:'codex',output:'text',prompt:''},output:{value:''}};
    const canvas=byId('canvas');
    const node={id:`node_${crypto.randomUUID().replaceAll('-','')}`,type,label:types[type][1],
      x:Math.max(0,Math.round((canvas.clientWidth/2-state.pan.x)/state.zoom)),y:Math.max(0,Math.round((canvas.clientHeight/2-state.pan.y)/state.zoom)),
      config:structuredClone(configs[type])};
    if(state.workflow.graph.nodes.length>=100)return message('工作流最多包含 100 个节点',true);
    checkpoint();state.workflow.graph.nodes.push(node);state.selected=node.id;byId('canvas-empty').hidden=true;byId('inspector').hidden=false;
    renderGraph();renderInspector();scheduleSave();byId('add-menu').hidden=true;
  }
  function deleteNode(){
    const node=state.workflow?.graph.nodes.find(item=>item.id===state.selected);if(!node)return;
    if(node.type==='workspace')return message('工作空间起点必须保留',true);
    checkpoint();state.workflow.graph.nodes=state.workflow.graph.nodes.filter(item=>item!==node);
    state.workflow.graph.edges=state.workflow.graph.edges.filter(edge=>edge.source!==node.id&&edge.target!==node.id);
    state.selected=state.workflow.graph.nodes[0]?.id||'';renderGraph();renderInspector();scheduleSave();
  }
  function showDialog(title,html,callback,submit='保存'){
    byId('dialog-title').textContent=title;byId('dialog-body').innerHTML=html;
    byId('dialog-submit').textContent=submit;byId('dialog-error').hidden=true;
    dialogAction=callback;byId('action-dialog').showModal();
    $('input:not([type=checkbox]),textarea,select',byId('dialog-body'))?.focus();
  }
  function values(form){const result={};for(const [key,value]of new FormData(form))result[key]=value;return result;}
  async function submitDialog(event){
    event.preventDefault();if(!dialogAction)return;
    const button=byId('dialog-submit');button.disabled=true;
    try{const callback=dialogAction;await callback(values(byId('dialog-form')));dialogAction=null;byId('action-dialog').close();}
    catch(error){byId('dialog-error').textContent=error.message;byId('dialog-error').hidden=false;}
    finally{button.disabled=false;}
  }
  function inputDialog(graph){
    const inputs=graph.inputs||[];
    return inputs.length?inputs.map((item,index)=>`<label>${escape(item.label||item.key)}${item.required?' · 必填':''} <small>${escape(item.type)}</small></label>${item.type==='json'?`<textarea data-run-input="${index}">${escape(item.default===undefined?'':JSON.stringify(item.default,null,2))}</textarea>`:item.type==='boolean'?`<select data-run-input="${index}"><option value="" ${item.default===undefined?'selected':''}>${item.required?'请选择':'留空使用默认值'}</option><option value="true" ${item.default===true?'selected':''}>是</option><option value="false" ${item.default===false?'selected':''}>否</option></select>`:`<input data-run-input="${index}" type="${item.type==='number'?'number':'text'}" value="${escape(item.default??'')}" ${item.required?'required':''}>`}`).join(''):'<p class="dialog-note">工作流没有声明需要填写的运行参数。</p>';
  }
  function collectRunInputs(graph){
    const result={};
    for(const control of $$('[data-run-input]',byId('dialog-body'))){
      const definition=graph.inputs[Number(control.dataset.runInput)];let value=control.value;
      if(value===''&&!definition.required)continue;
      if(value===''&&definition.required)throw Error(`请填写「${definition.label||definition.key}」`);
      if(definition.type==='number'){value=Number(value);if(!Number.isFinite(value))throw Error(`「${definition.label||definition.key}」需要有效数字`);}
      else if(definition.type==='boolean')value=value==='true';
      else if(definition.type==='json'){try{value=JSON.parse(value);}catch{throw Error(`「${definition.label||definition.key}」需要有效 JSON`);}}
      result[definition.key]=value;
    }
    return result;
  }
  function askRun(graph,name,handler){
    showDialog('运行参数',`<p class="dialog-note">${escape(name)}</p>${inputDialog(graph)}`,()=>{
      const inputs=collectRunInputs(graph);validateInputs(graph.inputs??[],inputs);return handler(inputs);
    },'开始运行');
  }
  async function runWorkflow(id,inputs){
    const run=await api(`/workflows/${encodeURIComponent(id)}/run`,{method:'POST',body:{inputs}});
    openRun(run.id);return run;
  }
  function openRun(id){
    byId('run-drawer').hidden=false;byId('drawer-scrim').hidden=false;
    history.replaceState(null,'',`#run=${encodeURIComponent(id)}`);
    void refreshRun(id);clearInterval(state.pollTimer);state.pollTimer=setInterval(()=>void refreshRun(id),800);
    byId('run-drawer').focus();
  }
  function editRunReview(run){
    const review=run.review||{status:'unassigned',category:'',owner:'',nextStep:'',dueAt:null,evidence:[]};
    const evidenceText=(review.evidence||[]).map(item=>`${item.label}${item.url?` | ${item.url}`:''}`).join('\n');
    showDialog('失败运行复盘',`<p class="dialog-note">运行 ${escape(run.id)} · 记录会保留在原失败运行中。</p><label>状态</label><select name="status"><option value="unassigned" ${review.status==='unassigned'?'selected':''}>待认领</option><option value="in_progress" ${review.status==='in_progress'?'selected':''}>处理中</option><option value="closed" ${review.status==='closed'?'selected':''}>已关闭</option></select><label>原因分类</label><select name="category"><option ${!review.category?'selected':''} value="">选择分类</option>${['输入或数据','提示词或模板','Codex 或执行器','项目权限或沙箱','平台故障','外部依赖','其他'].map(item=>`<option ${review.category===item?'selected':''}>${item}</option>`).join('')}</select><label>责任人</label><input name="owner" value="${escape(review.owner||'')}" placeholder="负责人姓名或团队" maxlength="120"><label>下一步</label><textarea name="nextStep" maxlength="1000">${escape(review.nextStep||'')}</textarea><label>截止时间（UTC，可选）</label><input name="dueAt" type="datetime-local" value="${review.dueAt?escape(review.dueAt.slice(0,16)):''}"><label>验收证据（每行：名称 | 可选链接）</label><textarea name="evidence" placeholder="修复提交 | https://...">${escape(evidenceText)}</textarea><p class="dialog-note">标为已关闭需要至少一条证据。链接仅作为记录保存，不会自动访问。</p>`,async value=>{
      const evidence=value.evidence.split(/\r?\n/).map(line=>line.trim()).filter(Boolean).map(line=>{const separator=line.indexOf('|');return separator<0?{label:line,url:''}:{label:line.slice(0,separator).trim(),url:line.slice(separator+1).trim()};});
      const dueAt=value.dueAt?`${value.dueAt}:00.000Z`:null;
      await api(`/runs/${encodeURIComponent(run.id)}/review`,{method:'POST',body:{status:value.status,category:value.category,owner:value.owner,nextStep:value.nextStep,dueAt,evidence}});
      await refreshRun(run.id);message('失败复盘已保存');
    },'保存复盘');
  }
  async function refreshRun(id){
    try{
      const run=await api(`/runs/${encodeURIComponent(id)}`);
      byId('run-title').textContent=run.name;
      const badge=byId('run-state');badge.textContent=statusName[run.status]||run.status;badge.className=`state-badge ${run.status}`;
      byId('run-time').textContent=`${run.startedAt?new Date(run.startedAt).toLocaleString('zh-CN'):'等待执行'}${run.finishedAt?' · '+new Date(run.finishedAt).toLocaleString('zh-CN'):''}`;
      const source=run.templateId?'模板运行':run.workflowId?'工作流运行':'来源未记录';
      const executor=run.executors?.length?` · 执行器：${run.executors.join('、')}`:'';
      const version=run.templateId?` · 模板版本 v${run.templateVersion||1}`:'';
      const parent=run.rerunOf?` · 重跑来源：${run.rerunOf}`:'';
      byId('run-context').textContent=`${source}${version}${parent}${executor} · ${run.workspaceId?`对话工作空间：${run.workspaceId}`:'新建对话工作空间'}`;
      const workspaceButton=byId('open-run-workspace');
      workspaceButton.hidden=!run.workspaceId;
      workspaceButton.onclick=run.workspaceId?async()=>{try{showWorkspace(await api(`/workspaces/${encodeURIComponent(run.workspaceId)}/content`));}catch(error){message(error.message,true);}}:null;
      const error=byId('run-error');error.textContent=run.error||'';error.hidden=!run.error;
      byId('run-output').textContent=run.output===null?'运行结束后显示输出。':JSON.stringify(run.output,null,2);
      byId('run-inputs').textContent=JSON.stringify(run.inputs,null,2);
      const eventPanel=byId('run-events');
      if(eventPanel){eventPanel.replaceChildren();for(const item of run.events||[]){const line=document.createElement('p');line.textContent=`${item.event?.type||'事件'}${item.nodeId?` · 节点 ${item.nodeId}`:''}${item.event?.command?` · ${item.event.command}`:''}${item.event?.status?` · ${item.event.status}`:''}`;eventPanel.append(line);}}
      byId('run-steps').replaceChildren(...run.graph.nodes.map(node=>{
        const step=run.steps.find(item=>item.nodeId===node.id),detail=document.createElement('details');
        detail.className='step';detail.open=step?.status==='failed';
        const summary=document.createElement('summary'),heading=document.createElement('strong'),status=document.createElement('span');
        heading.textContent=node.label;status.className=`state-badge ${step?.status||'queued'}`;status.textContent=statusName[step?.status]||'等待上游';summary.append(heading,status);detail.append(summary);
        if(step?.output!==undefined&&step.output!==null){const pre=document.createElement('pre');pre.textContent=JSON.stringify(step.output,null,2);detail.append(pre);}
        if(step?.error){const pre=document.createElement('pre');pre.textContent=step.error;detail.append(pre);}
        return detail;
      }));
      const active=['running','queued'].includes(run.status);
      byId('cancel-run').hidden=!active;byId('rerun-workflow').hidden=active;
      byId('review-run').hidden=active||run.status!=='failed';
      byId('review-run').textContent=run.review?.status==='closed'?'查看已关闭复盘':run.review?'更新失败复盘':'记录失败复盘';
      const reviewPanel=byId('run-review');reviewPanel.replaceChildren();
      if(run.review){const heading=document.createElement('strong');heading.textContent=`失败复盘：${run.review.status==='closed'?'已关闭':run.review.status==='in_progress'?'处理中':'待认领'}`;reviewPanel.append(heading);for(const [label,value] of [['责任人',run.review.owner||'未指定'],['原因分类',run.review.category],['下一步',run.review.nextStep],['截止时间',run.review.dueAt?new Date(run.review.dueAt).toLocaleString('zh-CN',{timeZone:'UTC'})+' UTC':'']])if(value){const line=document.createElement('p');line.textContent=`${label}：${value}`;reviewPanel.append(line);}for(const item of run.review.evidence||[]){const line=document.createElement('p');line.textContent=`验收证据：${item.label}${item.url?` · ${item.url}`:''}`;reviewPanel.append(line);}}
      state.runStatuses=Object.fromEntries(run.steps.map(item=>[item.nodeId,item.status]));
      if(state.workflow)renderGraph();
      if(!active){clearInterval(state.pollTimer);state.pollTimer=0;await refresh();if(state.view!=='editor')renderCollection(state.view);}
    }catch(error){byId('run-error').textContent=error.message;byId('run-error').hidden=false;}
  }
  function closeRun(){clearInterval(state.pollTimer);state.pollTimer=0;byId('run-drawer').hidden=true;byId('drawer-scrim').hidden=true;history.replaceState(null,'',location.pathname+location.search);}
  function contentDialog(title,html){
    const dialog=byId('content-dialog');byId('content-title').textContent=title;
    byId('content-body').innerHTML=html;if(!dialog.open)dialog.showModal();
  }
  function transcript(item){
    const time=value=>value?` · ${escape(new Date(value).toLocaleString('zh-CN'))}`:'';
    const activity=row=>{
      const phase=row.phase==='begin'?'开始':row.phase==='end'?'结束':'';
      const title=row.type==='tool_call'?`调用工具：${row.name||'未知工具'}`:row.type==='tool_result'?'工具结果':row.activityType?`${row.activityType}${phase?` · ${phase}`:''}`:row.summary||row.type;
      const body=row.type==='tool_call'?row.input:row.type==='tool_result'?row.output:null;
      return `<article class="content-activity"><p><strong>${escape(title)}</strong>${time(row.timestamp)}</p>${row.callId?`<small>调用编号 ${escape(row.callId)}</small>`:''}${body?`<pre>${escape(body)}</pre>`:''}</article>`;
    };
    return `<section class="content-section"><h3>对话消息</h3>${item.truncated?'<p class="dialog-note">记录超过预览上限，当前只显示部分内容。</p>':''}${item.messages.length?item.messages.map(row=>`<article class="content-message"><small>${row.role==='user'?'用户':'Codex'}${time(row.timestamp)}</small><pre>${escape(row.text)}</pre></article>`).join(''):'<p class="dialog-note">没有可显示的对话消息。</p>'}</section><details class="content-section"><summary>会话工具活动（${item.events.length}）</summary>${item.events.length?item.events.map(activity).join(''):'<p class="dialog-note">没有可显示的工具活动。</p>'}</details>`;
  }
  function showSession(item){state.sessionContent=item;byId('content-title').dataset.sessionId=item.id;byId('content-title').dataset.sessionSource=item.sourceId||state.codexSourceId;const coverage=item.coverage==='paged'?` · 已读取 ${item.readBytes} / ${item.totalBytes} 字节${item.truncated?'，可以继续加载':''}`:' · 已读取当前会话文件';const counts=` · 当前 ${item.messages.length} 条消息 · ${item.events.length} 条工具活动`;contentDialog(item.title,`<p class="dialog-note">对话 ${escape(item.id)} · 来源 ${escape(item.sourceId||state.codexSourceId)} · CLI ${escape(item.cliVersion||'未知')}${counts}${coverage}</p>${transcript(item)}${item.nextCursor?`<button class="light-btn" type="button" data-session-more="${escape(item.nextCursor)}">继续加载对话内容</button>`:''}`);}
  async function loadMoreSession(cursor){const item=state.sessionContent;if(!item)return;const page=await api(`/codex-library/${encodeURIComponent(item.id)}?${new URLSearchParams({source:item.sourceId,cursor})}`);item.messages.push(...page.messages);item.events.push(...page.events);item.nextCursor=page.nextCursor;item.truncated=page.truncated;item.readBytes+=page.readBytes;item.totalBytes=page.totalBytes;showSession(item);}
  function showWorkspace(item){
    const projectFiles=item.projectFiles||[];
    const coverage=item.truncated?` · 内容已截断${item.sessionCoverage?`，Codex 会话读取范围：${escape(item.sessionCoverage)}`:''}${item.sessionBytes!==null?`（${item.sessionReadBytes} / ${item.sessionBytes} 字节）`:''}`:'';
    state.workspaceFileItems=item.files;
    state.workspaceFileCursor=item.filePage?.nextCursor??null;
    state.workspaceFileHasMore=Boolean(item.filePage?.hasMore);
    byId('content-title').dataset.workspaceId=item.workspace.id;
    const sourceText=item.codexSource?`来源 ${escape(item.codexSource.label)}${item.codexSource.managed?'':' · 外部配置历史库'}`:'历史来源不可用';const scanNote=item.filePage?.scanTruncated?'文件扫描达到目录项上限，列表可能还存在未发现文件。':'';
    contentDialog(item.workspace.name,`<p class="dialog-note">${item.threadId?`Codex ${escape(item.threadId)}${item.historyAvailable?'':` · ${sourceText}中未找到历史`}`:'尚未关联 Codex 对话'} · ${sourceText}${coverage}${item.projectRoot?` · 项目 ${escape(item.projectRoot.path)}`:item.projectRootUnavailable?' · 项目目录未配置或已移除':''}</p><section class="content-section"><h3>平台工作空间文件${item.filePage?` · ${item.filePage.total} 个`:''}</h3><p class="dialog-note">${item.filesTruncated?'所有可预览文本会按 1 MiB 上限传入工作流上下文；文件清单可继续加载。':''}${scanNote}</p><div id="workspace-file-list">${state.workspaceFileItems.length?state.workspaceFileItems.map(file=>`<button type="button" class="reference-button" data-file="${escape(file.path)}" data-file-workspace="${escape(item.workspace.id)}" ${file.previewable?'':'disabled'}>${escape(file.path)} · ${file.size} B</button>`).join(''):'<p class="dialog-note">此工作空间没有可浏览的文件。</p>'}</div>${state.workspaceFileHasMore?'<button type="button" class="light-btn" data-workspace-files-more>加载更多文件</button>':''}<h3>项目文件</h3>${projectFiles.length?projectFiles.map(file=>`<button type="button" class="reference-button" data-project-file="${escape(file.path)}" data-project-root="${escape(item.workspace.projectRootId)}" ${file.previewable?'':'disabled'}>${escape(file.path)} · ${file.size} B</button>`).join(''):'<p class="dialog-note">没有可浏览的已配置项目文件。</p>'}<pre id="workspace-file-preview" hidden></pre></section>${transcript(item)}<details class="content-section"><summary>平台执行事件（${item.executionEvents.length}）</summary>${item.executionEvents.map(row=>`<p>${escape(row.event.type)}${row.event.itemType?` · ${escape(row.event.itemType)}`:''}${row.event.command?` · ${escape(row.event.command)}`:''}${row.event.status?` · ${escape(row.event.status)}`:''}</p>`).join('')}</details>`);
  }
  async function loadMoreWorkspaceFiles(){
    const item=$('#content-title').dataset.workspaceId;
    if(!item||!state.workspaceFileCursor||!state.workspaceFileHasMore)return;
    const button=$('[data-workspace-files-more]');if(button)button.disabled=true;
    try{const page=await api(`/workspaces/${encodeURIComponent(item)}/files?limit=100&cursor=${encodeURIComponent(state.workspaceFileCursor)}`);state.workspaceFileItems.push(...page.items);state.workspaceFileCursor=page.nextCursor;state.workspaceFileHasMore=page.hasMore;const list=byId('workspace-file-list');for(const file of page.items){const entry=document.createElement('button');entry.type='button';entry.className='reference-button';entry.dataset.file=file.path;entry.dataset.fileWorkspace=item;entry.disabled=!file.previewable;entry.textContent=`${file.path} · ${file.size} B`;list.append(entry);}if(button){if(page.hasMore)button.disabled=false;else button.remove();}}
    catch(error){message(error.message,true);if(button)button.disabled=false;}
  }
  async function openWorkspace(id){showWorkspace(await api(`/workspaces/${encodeURIComponent(id)}/content`));}
  function renderCollection(view){
    const title=byId('collection-title'),desc=byId('collection-description'),kicker=byId('collection-kicker');
    const add=byId('collection-create'),content=byId('collection-content');content.replaceChildren();
    add.hidden=!['templates','presets','codex'].includes(view);add.textContent=view==='templates'?'＋ 保存当前工作流':view==='codex'?'↻ 刷新 Codex 对话':'＋ 创建预设';
    if(view==='templates'){
      kicker.textContent='WORKFLOW LIBRARY';title.textContent='工作流模板';desc.textContent='可重复运行已保存的工作流和提示词快照。';
      content.innerHTML=state.templates.length?`<div class="card-grid">${state.templates.map(item=>`<article class="library-card"><span class="card-icon">▧</span><h3>${escape(item.name)}</h3><p>${escape(item.description||'工作流模板')}</p><small>${item.graph.nodes.length} 个节点 · ${new Date(item.createdAt).toLocaleString('zh-CN')}</small><div class="card-actions"><button type="button" class="light-btn" data-template-copy="${escape(item.id)}">创建副本</button><button type="button" class="run-btn" data-template-run="${escape(item.id)}">运行模板</button><button type="button" class="icon-btn danger" aria-label="删除模板" data-template-delete="${escape(item.id)}">×</button></div></article>`).join('')}</div>`:'<div class="empty-state"><h3>还没有工作流模板</h3><p>从已保存的工作流创建模板。</p></div>';
    }else if(view==='runs'){
      kicker.textContent='EXECUTION HISTORY';title.textContent='运行记录';desc.textContent='真实工作流运行状态和可检查的节点输出。运营指标按当前保存的运行记录实时统计。';
      const metric=state.metrics?.summary;
      const duration=value=>value===null||value===undefined?'暂无数据':`${Math.round(value/1000)} 秒`;
      const executors=state.metrics?.byExecutor?.length?state.metrics.byExecutor.map(item=>`${item.provider}: ${item.succeeded}/${item.total} 成功`).join(' · '):'暂无 AI 执行器运行记录';
      const failureRows=state.metrics?.nodeFailures||[];
      const failureTable=failureRows.length?`<section class="content-section"><h3>最近节点失败（最多 100 条）</h3><table class="list-table"><thead><tr><th>工作流 / 模板运行</th><th>失败节点</th><th>原因</th><th>复盘状态</th><th>时间</th><th></th></tr></thead><tbody>${failureRows.map(item=>`<tr><td>${escape(item.runName)}<small>${item.templateId?'模板运行':item.workflowId?'工作流运行':'来源未知'}</small></td><td>${escape(item.nodeName)}</td><td>${escape(item.error||'执行失败')}</td><td><span class="state-badge ${item.reviewStatus==='closed'?'succeeded':item.reviewStatus==='in_progress'?'running':'queued'}">${item.reviewStatus==='closed'?'已关闭':item.reviewStatus==='in_progress'?'处理中':'待认领'}</span>${item.reviewOwner?`<small>${escape(item.reviewOwner)}</small>`:''}</td><td>${item.finishedAt?new Date(item.finishedAt).toLocaleString('zh-CN'):'—'}</td><td><button class="light-btn" type="button" data-open-run="${escape(item.runId)}">复盘</button></td></tr>`).join('')}</tbody></table></section>`:'';
      const dashboard=metric?`<div class="metric-filter"><label>开始日期（UTC）<input type="date" data-metric-from value="${escape(state.metricsRange.from)}"></label><label>结束日期（UTC，包含当天）<input type="date" data-metric-to value="${escape(state.metricsRange.to)}"></label><button class="light-btn" type="button" data-metric-apply>应用范围</button><button class="text-btn" type="button" data-metric-clear>清除范围</button></div><div class="card-grid metric-grid"><article class="library-card"><small>统计范围</small><h3>${metric.total} 次运行</h3><p>UTC 入队时间区间 [${escape(state.metrics.window.from||'起始')}, ${escape(state.metrics.window.to||'当前')})；${escape(state.metrics.windowSemantics)}</p></article><article class="library-card"><small>已完成成功率</small><h3>${metric.successRate===null?'暂无数据':`${(metric.successRate*100).toFixed(1)}%`}</h3><p>成功 ${metric.succeeded} / 已完成 ${metric.successDenominator} · 失败 ${metric.failed} · 取消 ${metric.canceled} · 中断 ${metric.interrupted} · 活动 ${metric.active}</p></article><article class="library-card"><small>平均耗时</small><h3>${duration(metric.averageRunMs)}</h3><p>平均排队 ${duration(metric.averageQueueMs)} · 取消率 ${metric.cancelRate===null?'暂无数据':`${(metric.cancelRate*100).toFixed(1)}%`}</p></article><article class="library-card"><small>模板复用</small><h3>${metric.total?`${(state.metrics.templateRuns*100/metric.total).toFixed(1)}%`:'暂无数据'}</h3><p>${state.metrics.templateRuns} / ${metric.total} 次运行来自已保存模板</p></article><article class="library-card"><small>执行器分组</small><h3>真实运行归属</h3><p>${escape(executors)}</p></article></div>${state.metrics.byWorkflowTruncated?`<p class="dialog-note">工作流分组显示 ${state.metrics.byWorkflow.length} / ${state.metrics.byWorkflowTotal} 项；CSV 和总览计数使用完整统计窗口。</p>`:''}`:'';
      content.innerHTML=`${dashboard}<div class="card-actions"><button class="light-btn" type="button" data-export-metrics ${state.metrics?'':'disabled'}>导出运营 CSV</button></div>${failureTable}${state.runs.length?`<table class="list-table"><thead><tr><th>工作流</th><th>状态</th><th>时间</th><th>操作</th></tr></thead><tbody>${state.runs.map(item=>`<tr><td>${escape(item.name)}</td><td><span class="state-badge ${escape(item.status)}">${escape(statusName[item.status]||item.status)}</span></td><td>${new Date(item.createdAt).toLocaleString('zh-CN')}</td><td><button class="light-btn" type="button" data-open-run="${escape(item.id)}">查看</button> <button class="text-btn" type="button" data-run-again="${escape(item.id)}">重新运行</button></td></tr>`).join('')}</tbody></table>`:'<div class="empty-state"><h3>还没有运行记录</h3><p>运行工作流后可检查真实执行结果。</p></div>'}`;
    }else if(view==='codex'){
      kicker.textContent='CODEX HISTORY';title.textContent='Codex 对话';desc.textContent='按管理员配置的来源读取会话消息、工具摘要与文件范围；导入后可在工作流中复用同一对话。';
      const sourceSelect=`<label class="inline-filter">历史来源<select data-codex-source>${state.codexSources.map(source=>`<option value="${escape(source.id)}" ${source.id===state.codexSourceId?'selected':''}>${escape(source.label)}</option>`).join('')}</select></label>`;
      const scanNote=state.codexScanTruncated?'<p class="dialog-note">会话扫描达到目录项上限，仍可能存在未发现的历史；请缩小来源目录或联系管理员。</p>':'';
      content.innerHTML=`${sourceSelect}${scanNote}${state.codexSessions.length?`<div class="card-grid">${state.codexSessions.map(item=>`<article class="library-card"><span class="card-icon">◉</span><h3>${escape(item.title)}${item.archived?' · 归档':''}</h3><p>${escape(item.id)}</p><small>${escape(item.cwdName||'Codex 会话')} · ${item.messageCount??0} 条消息 · ${item.eventCount??0} 条活动 · ${item.updatedAt?new Date(item.updatedAt).toLocaleString('zh-CN'):'无时间戳'}${item.truncated?` · 列表读取范围 ${escape(item.coverage)}（${item.readBytes}/${item.totalBytes} B）`:''}</small><div class="card-actions"><button class="light-btn" type="button" data-codex-inspect="${escape(item.id)}">查看消息</button><button class="run-btn" type="button" data-codex-import="${escape(item.id)}">导入工作空间</button></div></article>`).join('')}</div>${state.codexHasMore?'<button class="light-btn" type="button" data-codex-more>加载更多 Codex 对话</button>':''}`:'<div class="empty-state"><h3>此历史来源中没有可导入的对话</h3><p>平台只读取管理员显式配置的 Codex 历史目录。</p></div>'}`;
    }else if(view==='workspaces'){
      kicker.textContent='CONVERSATION WORKSPACES';title.textContent='工作空间';desc.textContent='检查关联的 Codex 对话消息和工作区内生成的文件。';
      content.innerHTML=state.workspaces.length?`<div class="card-grid">${state.workspaces.map(item=>`<article class="library-card"><span class="card-icon">⌂</span><h3>${escape(item.name)}</h3><p>${escape(item.id)}</p><small>${escape(item.providers.join('、')||'尚无 Codex 会话')}</small><div class="card-actions"><button class="light-btn" type="button" data-workspace-open="${escape(item.id)}">查看内容</button></div></article>`).join('')}</div>`:'<div class="empty-state"><h3>还没有工作空间</h3><p>从工作流运行或导入 Codex 对话后即可查看。</p></div>';
    }else{
      kicker.textContent='PROMPT LIBRARY';title.textContent='提示词与技能';desc.textContent='管理可在多个 AI 节点间复用的提示词和技能文本。';
      content.innerHTML=state.presets.length?`<div class="card-grid">${state.presets.map(item=>`<article class="library-card"><span class="card-icon">${item.kind==='skill'?'≡':'✳'}</span><h3>${escape(item.name)}</h3><p>${escape(item.content)}</p><small>${item.kind==='skill'?'文本技能':'提示词'} · ${new Date(item.updatedAt).toLocaleString('zh-CN')}</small><div class="card-actions"><button class="light-btn" type="button" data-preset-edit="${escape(item.id)}">编辑</button><button class="icon-btn danger" type="button" data-preset-delete="${escape(item.id)}" aria-label="删除预设">×</button></div></article>`).join('')}</div>`:'<div class="empty-state"><h3>还没有可复用预设</h3><button class="run-btn" type="button" data-preset-new>＋ 创建预设</button></div>';
    }
  }
  function saveTemplate(){
    if(!state.workflow)return message('请先创建工作流',true);
    showDialog('保存为工作流模板','<label>模板名称</label><input name="name" required><label>模板说明</label><textarea name="description"></textarea><p class="dialog-note">模板保存完整 DAG、依赖和所引用提示词预设的文本快照。</p>',async value=>{
      if(!await save())throw Error('保存工作流失败；请解决保存错误后再创建模板');
      const result=await api('/templates',{method:'POST',body:{workflowId:state.workflow.id,name:value.name,description:value.description}});
      await refresh();message(`已保存「${result.name}」`);
    },'保存模板');
    $('[name="name"]',byId('dialog-body')).value=state.workflow.name;
  }
  function editPreset(item){
    showDialog(item?'编辑预设':'创建预设',`<label>类型</label><select name="kind" ${item?'disabled':''}><option value="prompt" ${item?.kind==='prompt'?'selected':''}>提示词</option><option value="skill" ${item?.kind==='skill'?'selected':''}>技能</option></select><label>名称</label><input name="name" value="${escape(item?.name||'')}" required><label>内容</label><textarea name="content" required>${escape(item?.content||'')}</textarea><p class="dialog-note">可使用 {{ inputs.key }} 与 {{ nodes.upstream.text }} 变量。</p>`,async value=>{
      const body={kind:item?.kind||value.kind,name:value.name,content:value.content};
      if(item)await api(`/presets/${encodeURIComponent(item.id)}`,{method:'PUT',body});else await api('/presets',{method:'POST',body});
      await refresh();if(state.workflow)renderInspector();renderCollection('presets');message(item?'预设已保存':'预设已创建');
    });
  }
  function deleteDialog(subject,callback){showDialog('删除确认',`<p>确定删除「${escape(subject)}」？</p>`,callback,'确认删除');}
  async function collectionClick(event){
    const button=event.target.closest('button');if(!button)return;
    try{
      if(button.dataset.templateCopy){const item=await api(`/templates/${encodeURIComponent(button.dataset.templateCopy)}/instantiate`,{method:'POST',body:{}});await refresh();await loadWorkflow(item.id);setView('editor');}
      else if(button.dataset.templateRun){const item=state.templates.find(row=>row.id===button.dataset.templateRun);askRun(item.graph,item.name,inputs=>api(`/templates/${encodeURIComponent(item.id)}/run`,{method:'POST',body:{inputs}}).then(run=>openRun(run.id)));}
      else if(button.dataset.templateDelete){const id=button.dataset.templateDelete;deleteDialog('此模板',async()=>{await api(`/templates/${encodeURIComponent(id)}`,{method:'DELETE'});await refresh();renderCollection('templates');});}
      else if(button.dataset.codexInspect){const session=await api(`/codex-library/${encodeURIComponent(button.dataset.codexInspect)}?source=${encodeURIComponent(state.codexSourceId)}`);showSession(session);}
      else if(button.dataset.codexImport){const item=state.codexSessions.find(row=>row.id===button.dataset.codexImport);const workspace=await api('/workspaces/import',{method:'POST',body:{threadId:item.id,sourceId:state.codexSourceId,name:item.title.slice(0,120)}});await refresh();message(`已导入工作空间「${workspace.name}」`);setView('workspaces');}
      else if(button.dataset.workspaceOpen){showWorkspace(await api(`/workspaces/${encodeURIComponent(button.dataset.workspaceOpen)}/content`));}
      else if(button.hasAttribute('data-codex-more'))await loadMoreCodex();
      else if(button.hasAttribute('data-workspace-files-more'))await loadMoreWorkspaceFiles();
      else if(button.dataset.presetEdit)editPreset(state.presets.find(item=>item.id===button.dataset.presetEdit));
      else if(button.dataset.presetDelete){const id=button.dataset.presetDelete;deleteDialog('此预设',async()=>{await api(`/presets/${encodeURIComponent(id)}`,{method:'DELETE'});await refresh();renderCollection('presets');if(state.workflow)renderInspector();});}
      else if(button.dataset.presetNew)editPreset(null);
      else if(button.dataset.openRun)openRun(button.dataset.openRun);
      else if(button.hasAttribute('data-metric-apply')){state.metricsRange={from:$('[data-metric-from]')?.value||'',to:$('[data-metric-to]')?.value||''};if(state.metricsRange.from&&state.metricsRange.to&&state.metricsRange.from>state.metricsRange.to)return message('开始日期必须早于或等于结束日期',true);void refreshMetrics();}
      else if(button.hasAttribute('data-metric-clear')){state.metricsRange={from:'',to:''};void refreshMetrics();}
      else if(button.dataset.runAgain){const run=await api(`/runs/${encodeURIComponent(button.dataset.runAgain)}/rerun`,{method:'POST',body:{}});openRun(run.id);}
      else if(button.hasAttribute('data-export-metrics'))exportMetrics();
    }catch(error){message(error.message,true);}
  }
  function configureCanvas(){
    const canvas=byId('canvas');let pan=null;
    canvas.addEventListener('pointerdown',event=>{
      const port=event.target.closest('[data-port]');
      if(port)return;
      const head=event.target.closest('[data-drag]');
      if(head){const node=state.workflow.graph.nodes.find(item=>item.id===head.dataset.drag);state.selected=node.id;state.selectedEdge=null;const start={x:event.clientX,y:event.clientY,nx:node.x,ny:node.y},pointerId=event.pointerId;let moved=false;const move=e=>{if(e.pointerId!==pointerId)return;const dx=(e.clientX-start.x)/state.zoom,dy=(e.clientY-start.y)/state.zoom;if(!moved&&Math.hypot(dx,dy)<2)return;if(!moved){checkpoint();moved=true;}node.x=Math.round(start.nx+dx);node.y=Math.round(start.ny+dy);const card=$(`.node[data-node="${CSS.escape(node.id)}"]`);card.style.left=`${node.x}px`;card.style.top=`${node.y}px`;drawEdges();};const cleanup=()=>{document.removeEventListener('pointermove',move);document.removeEventListener('pointerup',end);document.removeEventListener('pointercancel',cancel);};const end=e=>{if(e.pointerId!==pointerId)return;cleanup();if(moved)scheduleSave();};const cancel=e=>{if(e.pointerId!==pointerId)return;cleanup();if(moved){state.workflow.graph.nodes.find(item=>item.id===node.id).x=start.nx;state.workflow.graph.nodes.find(item=>item.id===node.id).y=start.ny;undo.pop();redo.length=0;renderGraph();}};document.addEventListener('pointermove',move);document.addEventListener('pointerup',end);document.addEventListener('pointercancel',cancel);event.preventDefault();return;}
      if(event.target.closest('.node,.canvas-tools,.canvas-help,.canvas-live,.canvas-empty,.add-menu'))return;
      pan={pointerId:event.pointerId,x:event.clientX,y:event.clientY,px:state.pan.x,py:state.pan.y};canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener('pointermove',event=>{if(pan){state.pan={x:pan.px+event.clientX-pan.x,y:pan.py+event.clientY-pan.y};byId('graph-world').style.transform=`translate(${state.pan.x}px,${state.pan.y}px) scale(${state.zoom})`;}});
    const finishPan=(event,canceled=false)=>{if(pan&&event.pointerId===pan.pointerId){const start=pan;pan=null;if(canceled){state.pan={x:start.px,y:start.py};byId('graph-world').style.transform=`translate(${state.pan.x}px,${state.pan.y}px) scale(${state.zoom})`;}else saveCanvasView();if(!canceled&&canvas.hasPointerCapture(event.pointerId))canvas.releasePointerCapture(event.pointerId);}};
    canvas.addEventListener('pointerup',event=>finishPan(event));
    canvas.addEventListener('pointercancel',event=>finishPan(event,true));
    canvas.addEventListener('lostpointercapture',event=>finishPan(event,true));
    canvas.addEventListener('wheel',event=>{event.preventDefault();const rect=canvas.getBoundingClientRect();zoomAt(state.zoom*(event.deltaY<0?1.1:.9),event.clientX-rect.left,event.clientY-rect.top);},{passive:false});
    canvas.addEventListener('click',event=>{
      const port=event.target.closest('[data-port]');
      if(port){state.selectedEdge=null;if(port.dataset.port==='out'){state.edgeStart=port.dataset.node;state.edgeTargets=validEdgeTargets(state.edgeStart);state.edgeTargetIndex=0;state.selected='';renderGraph();message(state.edgeTargets.length?'点击目标输入端口，或使用方向键选择目标':'没有可连接的目标节点',!state.edgeTargets.length);}
        else if(state.edgeStart){connect(state.edgeStart,port.dataset.node);}else{state.selected=port.dataset.node;byId('inspector').hidden=false;renderInspector();}return;}
      if(event.target.closest('.edge-group'))return;
      const node=event.target.closest('.node');if(node){state.selected=node.dataset.node;byId('inspector').hidden=false;renderGraph();renderInspector();}
    });
    canvas.addEventListener('keydown',event=>{
      if(event.key==='Escape'&&state.edgeStart){state.edgeStart='';state.edgeTargets=[];message('已取消连线');event.preventDefault();renderGraph();return;}
      const port=event.target.closest('[data-port]');
      if(port&&(event.key==='Enter'||event.key===' ')){
        event.preventDefault();
        if(port.dataset.port==='out'){
          state.edgeStart=port.dataset.node;state.edgeTargets=validEdgeTargets(state.edgeStart);state.edgeTargetIndex=0;
          const target=state.edgeTargets[0];
          if(target){renderGraph();message(`已选择起点；方向键切换目标（1/${state.edgeTargets.length}），按 Enter 连接，按 Escape 取消`);$(`[data-port="in"][data-node="${CSS.escape(target)}"]`)?.focus();}
          else{state.edgeStart='';message('没有可连接的目标节点',true);}
        }else if(state.edgeStart){
          connect(state.edgeStart,port.dataset.node);
          canvas.focus();
        }else{
          state.selected=port.dataset.node;state.selectedEdge=null;renderGraph();renderInspector();
        }
      }else if(port?.dataset.port==='in'&&state.edgeStart&&['ArrowDown','ArrowRight','ArrowUp','ArrowLeft'].includes(event.key)&&state.edgeTargets.length){
        event.preventDefault();const direction=event.key==='ArrowDown'||event.key==='ArrowRight'?1:-1;state.edgeTargetIndex=(state.edgeTargetIndex+direction+state.edgeTargets.length)%state.edgeTargets.length;renderGraph();$(`[data-port="in"][data-node="${CSS.escape(state.edgeTargets[state.edgeTargetIndex])}"]`)?.focus();message(`当前目标 ${state.edgeTargetIndex+1}/${state.edgeTargets.length}，按 Enter 连接`);
      }
    });
    document.addEventListener('keydown',event=>{
      const target=event.target,editing=target instanceof HTMLElement&&(target.isContentEditable||/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
      if(editing||byId('action-dialog').open||!state.workflow||state.view!=='editor')return;
      if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='z'){restoreGraph(event.shiftKey);event.preventDefault();return;}
      const canvas=byId('canvas');
      if(!state.workflow||state.view!=='editor'||(target!==document.body&&!canvas.contains(target)))return;
      if((event.key==='Delete'||event.key==='Backspace')&&state.selectedEdge){removeEdge(state.selectedEdge);event.preventDefault();}
      else if(!editing&&!byId('action-dialog').open&&state.workflow&&state.view==='editor'&&(event.key==='Delete'||event.key==='Backspace')&&state.selected){deleteNode();event.preventDefault();}
      else if(!editing&&!byId('action-dialog').open&&state.workflow&&state.view==='editor'&&event.key.startsWith('Arrow')&&state.selected){const node=state.workflow.graph.nodes.find(item=>item.id===state.selected),step=event.shiftKey?40:10;if(!node)return;checkpoint();node.x+=event.key==='ArrowLeft'?-step:event.key==='ArrowRight'?step:0;node.y+=event.key==='ArrowUp'?-step:event.key==='ArrowDown'?step:0;renderGraph();scheduleSave();event.preventDefault();}
    });
  }
  function openInputEditor(index=null){
    const existing=index===null?null:state.workflow.graph.inputs[index];
    const previous=structuredClone(state.workflow.graph);
    const serializedDefault=existing?.default===undefined?'':existing.type==='json'?JSON.stringify(existing.default,null,2):String(existing.default);
    showDialog(existing?'编辑工作流运行参数':'添加工作流运行参数',`<label>参数名称</label><input name="key" pattern="[A-Za-z_][A-Za-z0-9_-]{0,79}" placeholder="task" value="${escape(existing?.key||'')}" required><label>显示名称</label><input name="label" value="${escape(existing?.label||'')}" required><label>类型</label><select name="type"><option value="string" ${existing?.type==='string'?'selected':''}>文本</option><option value="number" ${existing?.type==='number'?'selected':''}>数字</option><option value="boolean" ${existing?.type==='boolean'?'selected':''}>真假值</option><option value="json" ${existing?.type==='json'?'selected':''}>JSON</option></select><label>默认值（可选）</label><textarea name="default" placeholder="JSON 类型请填写有效 JSON">${escape(serializedDefault)}</textarea><label><input name="required" type="checkbox" style="width:auto" ${existing?.required!==false?'checked':''}> 必填</label>`,value=>{
      const duplicate=state.workflow.graph.inputs.find((item,itemIndex)=>item.key===value.key&&itemIndex!==index);
      if(duplicate)throw Error('参数名称已存在');
      const definition={key:value.key,label:value.label,type:value.type,required:value.required==='on'};
      const rawDefault=value.default.trim();
      if(rawDefault){
        if(definition.type==='number'){definition.default=Number(rawDefault);if(!Number.isFinite(definition.default))throw Error('默认值需要有效数字');}
        else if(definition.type==='boolean'){if(!['true','false'].includes(rawDefault))throw Error('真假值默认值只能是 true 或 false');definition.default=rawDefault==='true';}
        else if(definition.type==='json'){try{definition.default=JSON.parse(rawDefault);}catch{throw Error('默认值需要有效 JSON');}}
        else definition.default=value.default;
      }
      if(index===null)state.workflow.graph.inputs.push(definition);else state.workflow.graph.inputs[index]=definition;
      if(JSON.stringify(previous)!==JSON.stringify(state.workflow.graph))checkpoint(previous);
      state.selected='';renderInspector();scheduleSave();
    },existing?'保存参数':'添加参数');
  }
  function bind(){
    configureCanvas();
    document.addEventListener('click',event=>{
      const node=event.target.closest('.node');if(node&&!event.target.closest('[data-port]')&&!event.target.closest('[data-drag]')){state.selected=node.dataset.node;renderInspector();}
      const add=event.target.closest('[data-add]');if(add)addNode(add.dataset.add);
      const workflow=event.target.closest('[data-open-workflow]');if(workflow){void loadWorkflow(workflow.dataset.openWorkflow);setView('editor');}
      if(event.target.closest('#new-workflow,#empty-create'))void createWorkflow().catch(error=>message(error.message,true));
      if(event.target.closest('#add-node')){const menu=byId('add-menu');menu.hidden=!menu.hidden;byId('add-node').setAttribute('aria-expanded',String(!menu.hidden));}
      if(event.target.closest('#save-template'))saveTemplate();
      if(event.target.closest('#collection-create')){if(state.view==='templates')saveTemplate();else if(state.view==='codex')void refreshCodex();else editPreset(null);}
      if(event.target.closest('#run-workflow')&&state.workflow){
        const result=runnableDiagnostics(state.workflow.graph);
        if(!result.valid)message(result.issues[0].message,true);
        else askRun(state.workflow.graph,state.workflow.name,async inputs=>{if(!await save())throw Error('工作流保存失败，请先解决保存问题');return runWorkflow(state.workflow.id,inputs);});
      }
      if(event.target.closest('[data-action=\"add-input\"]'))openInputEditor();
      if(event.target.closest('[data-action=\"delete-node\"]'))deleteNode();
      const removeEdgeButton=event.target.closest('[data-remove-edge]');
      if(removeEdgeButton){const edge=state.workflow?.graph.edges[Number(removeEdgeButton.dataset.removeEdge)];if(edge)removeEdge(edge);}
      const editInput=event.target.closest('[data-edit-input]');if(editInput)openInputEditor(Number(editInput.dataset.editInput));
      const remove=event.target.closest('[data-remove-input]');if(remove){const previous=structuredClone(state.workflow.graph);state.workflow.graph.inputs.splice(Number(remove.dataset.removeInput),1);checkpoint(previous);renderInspector();renderGraph();scheduleSave();}
      if(event.target.closest('#workflow-inputs')){state.selected='';byId('inspector').hidden=false;renderInspector();}
      if(event.target.closest('#save-workflow'))void save();
      if(event.target.closest('#refresh-data,#refresh-status'))void refresh().then(()=>message('数据已刷新')).catch(error=>message(error.message,true));
      if(event.target.closest('#close-run,#drawer-scrim'))closeRun();
      if(event.target.closest('#cancel-run')){const id=new URLSearchParams(location.hash.slice(1)).get('run');if(id)void api(`/runs/${encodeURIComponent(id)}/cancel`,{method:'POST',body:{}}).then(()=>refreshRun(id)).catch(error=>message(error.message,true));}
      if(event.target.closest('#rerun-workflow')){const id=new URLSearchParams(location.hash.slice(1)).get('run');if(id)void api(`/runs/${encodeURIComponent(id)}/rerun`,{method:'POST',body:{}}).then(run=>openRun(run.id)).catch(error=>message(error.message,true));}
      if(event.target.closest('#review-run')){const id=new URLSearchParams(location.hash.slice(1)).get('run');if(id)void api(`/runs/${encodeURIComponent(id)}`).then(editRunReview).catch(error=>message(error.message,true));}
      if(event.target.closest('#copy-output'))void navigator.clipboard.writeText(byId('run-output').textContent).then(()=>message('已复制输出')).catch(()=>message('剪贴板不可用',true));
      if(event.target.closest('#zoom-in')){zoomAt(state.zoom*1.1,byId('canvas').clientWidth/2,byId('canvas').clientHeight/2);}
      if(event.target.closest('#zoom-out')){zoomAt(state.zoom/1.1,byId('canvas').clientWidth/2,byId('canvas').clientHeight/2);}
      if(event.target.closest('#undo-graph'))restoreGraph(false);
      if(event.target.closest('#redo-graph'))restoreGraph(true);
      if(event.target.closest('#reset-zoom')){state.zoom=1;state.pan={x:85,y:115};renderGraph();}
      if(event.target.closest('#fit-canvas')&&state.workflow)fitGraph();
      if(event.target.closest('#delete-workflow')&&state.workflow){const item=state.workflow;showDialog('删除工作流',`<p>确定删除「${escape(item.name)}」？运行记录和模板会保留。</p>`,async()=>{await api(`/workflows/${encodeURIComponent(item.id)}`,{method:'DELETE'});state.workflow=null;await refresh();byId('workflow-title').value='';byId('workflow-title').disabled=true;byId('canvas-empty').hidden=false;byId('graph').replaceChildren();mark('创建新工作流');},'删除');}
      if(event.target.closest('#close-inspector'))byId('inspector').hidden=true;
      if(event.target.closest('#done-config'))byId('inspector').hidden=window.matchMedia('(max-width: 640px)').matches;
      if(event.target.closest('#logout'))void api('/session',{method:'DELETE'}).then(()=>{const dialog=byId('session-dialog');if(!dialog.open)dialog.showModal();}).catch(error=>message(error.message,true));
    });
    $$('.nav-item').forEach(button=>button.addEventListener('click',()=>setView(button.dataset.view)));
    byId('workflow-title').addEventListener('change',()=>{if(!state.workflow)return;state.workflow.name=byId('workflow-title').value.trim()||'未命名工作流';byId('crumb-title').textContent=state.workflow.name;scheduleSave();refresh();});
    byId('dialog-form').addEventListener('submit',submitDialog);
    byId('inspector-body').addEventListener('change',updateInspector);
    byId('inspector-body').addEventListener('change',event=>{
      const control=event.target.closest('[data-bindings]');if(!control)return;
      const node=state.workflow?.graph.nodes.find(item=>item.id===state.selected);if(!node)return;
      try{const parsed=JSON.parse(control.value);if(!parsed||Array.isArray(parsed)||typeof parsed!=='object')throw new Error('字段绑定必须填写 JSON 对象');if(JSON.stringify(parsed)===JSON.stringify(node.config.bindings||{}))return;const previous=structuredClone(state.workflow.graph);node.config.bindings=parsed;checkpoint(previous);control.setCustomValidity('');scheduleSave();renderGraph();}
      catch(error){control.setCustomValidity(error.message);control.reportValidity();}
    });
    byId('dialog-close').addEventListener('click',()=>byId('action-dialog').close());
    byId('dialog-cancel').addEventListener('click',()=>byId('action-dialog').close());
    byId('collection-content').addEventListener('click',event=>void collectionClick(event));
    byId('collection-content').addEventListener('change',event=>{
      if(!event.target.matches('[data-codex-source]'))return;
      state.codexSourceId=event.target.value;void refreshCodex();
    });
    byId('content-body').addEventListener('click',async event=>{
      const moreSession=event.target.closest('[data-session-more]');if(moreSession){moreSession.disabled=true;try{await loadMoreSession(moreSession.dataset.sessionMore);}catch(error){message(error.message,true);}return;}
      const button=event.target.closest('[data-file-workspace],[data-project-file]');if(!button)return;
      const projectFile=button.hasAttribute('data-project-file');
      const preview=byId('workspace-file-preview'),path=projectFile?button.dataset.projectFile:button.dataset.file;preview.hidden=false;preview.textContent=`正在读取 ${path}…`;
      const requestKey=`${projectFile?'project':'workspace'}:${projectFile?button.dataset.projectRoot:button.dataset.fileWorkspace}:${path}`;preview.dataset.active=requestKey;
      try{const route=projectFile?`/project-roots/${encodeURIComponent(button.dataset.projectRoot)}/file`:`/workspaces/${encodeURIComponent(button.dataset.fileWorkspace)}/file`;const file=await api(`${route}?${new URLSearchParams({path})}`);if(preview.dataset.active===requestKey)preview.textContent=`${file.path}\n\n${file.content}`;}
      catch(error){if(preview.dataset.active===requestKey)preview.textContent=error.message;}
    });
    byId('session-form').addEventListener('submit',async event=>{
      event.preventDefault();const submit=$('#session-form .run-btn');submit.disabled=true;
      try{await api('/session',{method:'POST',body:{token:byId('session-token').value}});byId('session-dialog').close();byId('session-token').value='';await bootstrap();}
      catch(error){byId('session-error').textContent=error.message;byId('session-error').hidden=false;}
      finally{submit.disabled=false;}
    });
    window.addEventListener('keydown',event=>{
      const target=event.target;
      const editing=target instanceof HTMLElement&&(target.isContentEditable||/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
      if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s'){event.preventDefault();void save();}
      if(event.key==='Escape'){byId('add-menu').hidden=true;state.edgeStart='';state.edgeTargets=[];state.edgeTargetIndex=0;}
    });
  }
  async function bootstrap(){
    const session=await api('/session');if(!session.authenticated){byId('session-dialog').showModal();return;}
    await refresh();
    if(state.workflows.length)await loadWorkflow(state.workflows[0].id);
    else {state.workflow=null;byId('workflow-title').disabled=true;byId('canvas-empty').hidden=false;mark('创建新工作流');}
    const run=new URLSearchParams(location.hash.slice(1)).get('run');if(run)openRun(run);
  }
  bind();void bootstrap().catch(error=>{const banner=byId('global-error');banner.textContent=`无法连接平台：${error.message}`;banner.hidden=false;});
})();
