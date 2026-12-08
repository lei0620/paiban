import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import {AutoExecutor,startPlan,acceptManualTask,previewProjectBatch,moveExecutionTask} from './automation.mjs';
import {syncTaskStates} from './board.mjs';
import {jobTurnPatch,dependencySatisfied,matchingTurn,queuedJobLocalReason} from './core.mjs';
import {InitialDispatcher} from './initial-dispatch.mjs';
import {instructionHash} from './execution.mjs';
import {CURRENT_THREAD_TASK_ID_VERSION,withDispatchMarker} from './dispatch-state.mjs';
import {configureExecutionPool,enrolledSession,ProjectExecution,poolCandidates,readCompactionProgress} from './project-execution.mjs';
import {PanelQueries} from './panel-queries.mjs';
import {ParallelReview} from './parallel-advice.mjs';
import {saveAttachment} from './attachments.mjs';
import {executionStrategy,saveExecutionStrategy} from './execution-lanes.mjs';
import {initializePanelState} from './panel-state.mjs';
import {submitEditorTask} from './public/task-organization.js';

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'paiban-execution-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const project=id=>{const directory=path.join(root,id);fs.mkdirSync(directory);return {projectId:id,desktopProjectId:'desktop-'+id,path:directory,label:id,hostId:'local'};};
  const main=project('main'),secondary=project('secondary'),sessions=new Map();
  const catalog={projects:[main,secondary],threads:[],catalogSource:'panel-managed'};
  const state={schemaVersion:3,caller:'fixture',bindings:{},workspace:{version:1,mappings:{}},automation:{plans:[],routes:{}},tasks:[],jobs:[]};
  function addChat(project,id,modelRaw='test-model'){
    const chat={id,title:id,cwd:project.path,kind:'codex',hostId:'local',status:'idle',modelRaw,modelProvider:'test'};
    const file=path.join(root,id+'.jsonl');fs.writeFileSync(file,'{"type":"session_meta"}\n');
    sessions.set(id,{id,cwd:project.path,archived:false,file});catalog.threads.push(chat);return chat;
  }
  const reader={identity:id=>sessions.get(id)},mutate=async callback=>callback(state);
  const read=async id=>catalog.threads.find(t=>t.id===id),refresh=async()=>true,blocked=()=>false;
  let creations=0;
  const execution=new ProjectExecution({state:()=>state,catalog:()=>catalog,mutate,read,reader,refresh,blocked,create:async args=>{creations++;const created=addChat(main,'rotated-'+creations,args.model);return {threadId:created.id};}});
  const executor=new AutoExecutor({getState:()=>state,getCatalog:()=>catalog,mutate,refresh,read:async id=>({thread:await read(id)}),reserve:async()=>true,validateAttachments:()=>{},projectExecution:execution});
  function configure(chatList,opts={}){
    const rows=chatList.map(([project,chat])=>({threadId:chat.id,workspaceId:project.projectId}));
    const identities=new Map(chatList.map(([project,chat])=>[chat.id,enrolledSession(reader,chat.id,project.path)]));
    return configureExecutionPool(state,{projectId:main.projectId,capacity:2,compactionLimit:2,autoContinue:false,confirmed:true,lanes:rows,...opts},catalog,identities);
  }
  const card=(id,dependsOn=[],execution={})=>{const task={id,projectId:'main',project:'main',path:main.path,title:id,description:'Card '+id,attachments:[],jobIds:[],history:[],status:'todo',createdAt:'2026-12-08T00:00:00Z',dependsOn,execution:{mode:'match',parallel:true,...execution}};state.tasks.push(task);return task;};
  const finish=(task,status='completed')=>{const job=state.jobs.find(j=>j.id===task.currentJobId);assert.ok(job);Object.assign(job,{status,turnId:'turn-'+job.id,result:'finished'});syncTaskStates(state);return job;};
  return {root,state,catalog,execution,executor,main,secondary,addChat,reader,configure,card,finish,creations:()=>creations};
}

test('six cards reuse two chats and a failed ancestor only blocks its own branch',async t=>{
  const f=fixture(t),one=f.addChat(f.main,'one'),two=f.addChat(f.secondary,'two');
  f.configure([[f.main,one],[f.secondary,two]]);
  const a=f.card('a',[],{mode:'fixed',threadId:one.id});
  const b=f.card('b',[],{mode:'fixed',threadId:two.id,requireReview:true});
  const c=f.card('c',['a']),d=f.card('d',['b']),e=f.card('e',['c']),g=f.card('g',[],{mode:'fixed',threadId:one.id});
  const plan=startPlan(f.state,{requestId:'six',projectId:'main',ids:[c.id,d.id,e.id,g.id],expectedDependencyIds:[a.id,b.id],includeDependencies:true,projectExecution:true}).plan;
  assert.equal(plan.nodes.length,6);
  await f.executor.advance();
  assert.deepEqual(f.state.jobs.map(j=>j.threadId),['one','two']);
  f.finish(a,'failed');f.finish(b);
  await f.executor.advance();
  assert.equal(c.currentJobId,undefined);assert.equal(d.currentJobId,undefined);
  assert.equal(f.state.jobs.find(j=>j.id===g.currentJobId).threadId,one.id);
  f.finish(g);b.status='done';
  await f.executor.advance();
  assert.equal(f.state.jobs.find(j=>j.id===d.currentJobId).threadId,two.id);
  assert.equal(e.currentJobId,undefined);
  assert.equal(f.creations(),0);
});

test('compaction count survives persisted state and rotates one time at an idle boundary',async t=>{
  const f=fixture(t),one=f.addChat(f.main,'one');
  f.configure([[f.main,one]],{autoContinue:true});const task=f.card('new-card'),plan={maxConcurrent:0};
  const log=f.reader.identity('one').file;
  fs.appendFileSync(log,'{"type":"compacted","payload":{}}\n{"type":"event_msg","payload":{"type":"context_compacted"}}\n');
  assert.equal((await f.execution.resolve(task,plan)).thread.id,'one');
  assert.equal(f.state.workspace.executionPools.main.lanes[0].health.count,1);
  fs.appendFileSync(log,'{"type":"compacted","payload":{}}\n');
  await f.execution.resolve(task,plan);
  await f.execution.resolve(task,plan);
  const result=await f.execution.resolve(task,plan);
  assert.equal(result.thread.id,'rotated-1');
  assert.equal(f.creations(),1);
  assert.equal(f.state.workspace.executionPools.main.lanes[0].health.count,0);
  assert.match(poolCandidates(f.state,{...task,execution:{mode:'fixed',threadId:'one'}},plan,f.state.workspace.executionPools.main,f.catalog).reason,/压缩上限/);
});

test('a large chat resolves in one scheduling pass and later scans only its appended records',async t=>{
  const f=fixture(t),chat=f.addChat(f.main,'large-log'),pool=f.configure([[f.main,chat]]);
  const log=f.reader.identity(chat.id).file,task=f.card('next-card'),plan={maxConcurrent:0};
  const payload='x'.repeat(18*1024*1024);
  fs.appendFileSync(log,JSON.stringify({timestamp:'2026-12-08T00:00:00.000Z',ordinal:24,type:'compacted',payload})+'\n');
  fs.appendFileSync(log,'{"type":"event_msg","payload":{"type":"context_compacted"}}\n');
  const lane=pool.lanes[0],partial={...lane.health,offset:lane.health.offset+8*1024*1024,recordType:'compacted'};
  const resumed=await readCompactionProgress(f.reader,{...lane,health:partial});
  assert.equal(resumed.ready,true);
  assert.equal(resumed.health.count,1);
  assert.equal(resumed.health.recordType,undefined);
  const result=await f.execution.resolve(task,plan);
  assert.equal(result.thread?.id,chat.id,result.reason);
  const cursor=pool.lanes[0].health;
  assert.equal(cursor.count,1);
  assert.equal(cursor.offset,fs.statSync(log).size);
  assert.equal((await readCompactionProgress(f.reader,pool.lanes[0])).health,cursor);

  fs.appendFileSync(log,'{"type":"compacted","payload":{}}');
  assert.equal((await readCompactionProgress(f.reader,pool.lanes[0])).ready,false);
  fs.appendFileSync(log,'\n');
  assert.match((await f.execution.resolve(task,plan)).reason,/压缩上限/);
  assert.equal(pool.lanes[0].health.count,2);
});

test('same resource serializes otherwise isolated directories and normal completion needs no review',async t=>{
  const f=fixture(t),one=f.addChat(f.main,'one'),two=f.addChat(f.secondary,'two');
  const pool=f.configure([[f.main,one],[f.secondary,two]]);
  const task=f.card('other',[],{mode:'fixed',threadId:'two',resourceKey:'figma'});
  f.state.jobs.push({projectId:'main',path:f.main.path,workspacePath:f.main.path,poolLane:pool.lanes[0].id,threadId:'one',status:'running',allowParallel:true,resourceKey:'figma'});
  assert.match(poolCandidates(f.state,task,{maxConcurrent:0},pool,f.catalog).reason,/共用资源/);
  const turn={id:'turn',status:'completed',items:[{type:'agentMessage',phase:'final',text:'完成。 https://www.figma.com/design/abc?node-id=3'}]};
  const patch=jobTurnPatch({},turn);
  assert.equal(patch.awaitingUser,false);
  assert.ok(dependencySatisfied({...task,execution:{},status:'review',currentJobId:'job'},[{...patch,id:'job',taskId:task.id}]));
  const migrated=initializePanelState({...f.state,jobs:[{...patch,taskId:task.id,awaitingUser:true}]});
  assert.equal(migrated.jobs[0].awaitingUser,false);
});

test('manual accept is idempotent and does not cancel maintenance or show queued work as running',t=>{
  const f=fixture(t),task=f.card('manual');
  f.state.maintenance={status:'waiting',kind:'product-update'};
  const input={id:task.id,requestId:'same',expectedRevision:instructionHash(task),projectExecution:true};
  const first=acceptManualTask(f.state,input),second=acceptManualTask(f.state,input);
  assert.equal(first.plan.id,second.plan.id);assert.equal(f.state.maintenance.status,'waiting');
  const queries=new PanelQueries();queries.update(f.state,f.catalog.projects);
  assert.equal(queries.query('tasks',new URLSearchParams('projectId=main&lane=running')).total,0);
  assert.equal(queries.query('tasks',new URLSearchParams('projectId=main&lane=todo')).total,1);
});

test('plain save with an old execution receipt edits the original card',async()=>{
  const api=[];
  const result=await submitEditorTask({projectId:'p',id:'old',values:{description:'updated'},execute:false,
    receipt:{id:'old',signature:'previous',attempted:true},onReceipt:()=>{},readTask:async()=>({id:'old',projectId:'p',status:'todo',executionPending:true}),
    request:()=> 'request',post:async(route,data)=>{api.push([route,data.id]);return {task:{id:'old'}};}});
  assert.deepEqual(api,[['tasks/update','old']]);assert.equal(result.saved.id,'old');
});

test('the first retained turn matches its unique sent text without an older turn',()=>{
  const job={retainThread:true,baseline:null,dispatchVersion:2,correlationToken:'panel-run-fixture-token'};
  job.dispatchPrompt=withDispatchMarker('First card\n\n附件（参考）：\nfixture.png',job);
  assert.equal(job.dispatchPrompt,'First card\n\n附件（参考）：\nfixture.png\n\n[面板轮次标识：panel-run-fixture-token，仅用于结果关联]');
  const turn={id:'first',items:[{type:'userMessage',content:[{type:'text',text:job.dispatchPrompt}]}]};
  assert.equal(matchingTurn([turn],job)?.id,'first');
  assert.equal(matchingTurn([turn],{...job,correlationToken:'other'}),undefined);
  assert.equal(matchingTurn([turn,{...turn,id:'second'}],job),undefined);
});

test('current-thread task receipts match both legacy headers and trailing IDs',()=>{
  const job={deliveryKind:'current-thread',currentThreadMode:'queue',dispatchVersion:CURRENT_THREAD_TASK_ID_VERSION,baseline:'older',taskId:'fixture-id'};
  for(const dispatchPrompt of ['[任务 ID：fixture-id]\n任务正文',withDispatchMarker('任务正文',job)]){
    const turn={id:'fresh',items:[{type:'userMessage',text:dispatchPrompt}]};
    const turns=[turn,{...turn,id:'older'}];
    assert.equal(matchingTurn(turns,{...job,dispatchPrompt})?.id,'fresh');
    assert.equal(matchingTurn(turns,{...job,dispatchPrompt,taskId:'unrelated'}),undefined);
  }
});

test('project-wide batch previews and accepts more than twenty cards without claiming existing work',t=>{
  const f=fixture(t);
  const broken=f.card('Needs review');
  broken.status='review';broken.currentJobId='failed';
  f.state.jobs.push({id:'failed',taskId:broken.id,projectId:'main',status:'failed'});
  for(let i=0;i<24;i++)f.card('card-'+i,i===0?[broken.id]:[]);
  const claimed=f.card('Already arranged');
  startPlan(f.state,{requestId:'earlier',projectId:'main',ids:[claimed.id],projectExecution:true});
  const input={requestId:'project-batch',projectId:'main',gate:'completed',maxConcurrent:0,all:true};
  const preview=previewProjectBatch(f.state,input);
  assert.equal(preview.selected.length,24);
  assert.equal(preview.added.length,0);
  assert.deepEqual(preview.selected.find(t=>t.id==='card-0').dependsOn,[broken.title]);
  assert.equal(f.state.automation.plans.length,1);
  const result=startPlan(f.state,{...input,ids:preview.selected.map(t=>t.id),expectedDependencyIds:[],includeDependencies:true,projectExecution:true});
  assert.equal(result.plan.nodes.length,24);
  assert.equal(result.plan.nodes.some(n=>n.taskId===claimed.id||n.taskId===broken.id),false);
});

test('board queues preserve card order across batches and create one fresh chat per parallel card',async t=>{
  const f=fixture(t),serial=f.addChat(f.main,'serial-chat'),created=[];
  const dispatcher=new InitialDispatcher({getState:()=>f.state,getCatalog:()=>f.catalog,mutate:async fn=>fn(f.state),
    assertCatalog:()=>{},reserve:async()=>true,refresh:async()=>true,blocked:()=>false,
    buildPrompt:task=>task.description,create:async args=>{
      const chat=f.addChat(f.main,'parallel-'+(created.length+1));
      created.push({chat:chat.id,prompt:args.prompt});
      return {threadId:chat.id,turnId:'turn-'+chat.id};
    }});
  f.executor.initialDispatch=args=>dispatcher.start(args);
  const prerequisite=f.card('old-precondition'),first=f.card('first',[prerequisite.id],{requireReview:true});
  const second=f.card('second'),third=f.card('third'),fourth=f.card('fourth');
  second.priority=0;first.priority=3;
  const enqueue=(requestId,ids)=>startPlan(f.state,{requestId,projectId:'main',ids,projectExecution:true,queueLanes:true,includeDependencies:true,gate:'reviewed'}).plan;
  enqueue('lane-batch-a',[first.id,second.id,third.id]);enqueue('lane-batch-b',[fourth.id]);
  const queries=new PanelQueries();queries.update(f.state,f.catalog.projects);
  assert.deepEqual(queries.query('tasks',new URLSearchParams({projectId:'main',lane:'running'})).items.map(task=>task.id),[first.id,second.id,third.id,fourth.id]);
  await f.executor.advance();
  assert.deepEqual(f.state.jobs.map(j=>[j.taskId,j.threadId]),[[first.id,serial.id]]);
  const job=f.state.jobs[0];
  assert.equal(queuedJobLocalReason(job,{jobs:[],tasks:f.state.tasks,plans:f.state.automation.plans}),'');
  job.status='running';
  assert.throws(()=>moveExecutionTask(f.state,{projectId:'main',taskId:first.id,lane:'parallel'}),/仅尚未提交/);
  for(const card of [third,fourth])moveExecutionTask(f.state,{projectId:'main',taskId:card.id,lane:'parallel'});
  await f.executor.advance();
  assert.deepEqual(created,[{chat:'parallel-1',prompt:third.description},{chat:'parallel-2',prompt:fourth.description}]);
  assert.ok(f.state.jobs.filter(j=>j.executionLane==='parallel').every(j=>j.status==='submitted'&&!j.dependencyIds.length));
  assert.equal(second.currentJobId,undefined);
  f.finish(first);assert.equal(first.status,'done');
  await f.executor.advance();
  assert.equal(f.state.jobs.find(j=>j.taskId===second.id)?.threadId,serial.id);
  assert.equal(prerequisite.status,'todo');
});


test('manual work from the live desktop keeps the serial card queued beside an idle chat',async t=>{
  const f=fixture(t);
  const idle=f.addChat(f.main,'old-idle'),manual=f.addChat(f.main,'manual-current'),other=f.addChat(f.secondary,'other-live');
  f.state.bindings.main=idle.id;
  other.status='active';
  let reported={type:'idle',activeFlags:['waitingForApproval']};
  f.executor.listProjectThreads=async cwd=>f.catalog.threads.filter(thread=>thread.cwd===cwd).map(thread=>thread.id===manual.id?{...thread,status:reported}:thread);
  f.executor.initialDispatch=()=>assert.fail('A live or idle existing chat cannot trigger an initial creation');
  const card=f.card('serial-card');
  const {plan}=acceptManualTask(f.state,{id:card.id,requestId:'manual-desktop-queue',expectedRevision:instructionHash(card),projectExecution:true,queueLanes:true});
  await f.executor.advance();
  assert.match(plan.nodes[0].message,/手动发起.*当前轮次结束/);
  assert.equal(plan.nodes[0].threadId,manual.id);
  assert.equal(f.state.jobs.length,0);
  reported='idle';
  await f.executor.advance();
  assert.equal(f.state.jobs.length,1);
  assert.equal(f.state.jobs[0].threadId,manual.id);
  assert.equal(f.creations(),0);
});

test('serial rotation waits for an external turn even if its original chat is already at the compaction limit',async t=>{
  const f=fixture(t),idle=f.addChat(f.main,'another-idle'),manual=f.addChat(f.main,'manual-original');
  f.state.bindings.main=idle.id;
  f.executor.listProjectThreads=async cwd=>f.catalog.threads.filter(thread=>thread.cwd===cwd).map(({modelRaw,...thread})=>thread);
  f.execution.describeThread=f.executor.serialModel=thread=>({...thread,modelRaw:f.catalog.threads.find(row=>row.id===thread.id)?.modelRaw});
  manual.status='active';
  const log=f.reader.identity(manual.id).file;
  fs.appendFileSync(log,'{"timestamp":"2026-12-08T00:00:00Z","type":"response_item","payload":"'+('x'.repeat(9*1024*1024))+'"}\n{"type":"compacted"}\n{"type":"compacted"}\n');
  const card=f.card('rotate-after-manual'),plan=startPlan(f.state,{projectId:'main',requestId:'rotate-after-manual',ids:[card.id],queueLanes:true,projectExecution:true}).plan;
  await f.executor.advance();
  assert.match(plan.nodes[0].message,/手动发起/);
  assert.equal(f.creations(),0);
  assert.equal(f.state.jobs.length,0);
  manual.status='idle';
  for(let count=0;count<5&&!f.state.jobs.length;count++)await f.executor.advance();
  assert.equal(f.creations(),1);
  assert.deepEqual(f.state.jobs.map(j=>j.threadId),['rotated-1']);
});

test('zero compaction limit creates a new chat for each serial card after the manual turn ends',async t=>{
  const f=fixture(t),manual=f.addChat(f.main,'manual');
  assert.deepEqual(executionStrategy(f.state,'main'),{compactionLimit:2,parallelLimit:3,parallelWorktree:false});
  assert.throws(()=>saveExecutionStrategy(f.state,f.main,{compactionLimit:0,parallelLimit:1,parallelWorktree:true}),/只有 Git 项目/);
  saveExecutionStrategy(f.state,f.main,{compactionLimit:0,parallelLimit:1,parallelWorktree:false});
  let sent=0;
  const dispatcher=new InitialDispatcher({getState:()=>f.state,getCatalog:()=>f.catalog,mutate:async fn=>fn(f.state),assertCatalog:()=>{},blocked:()=>false,
    read:async()=>({}),reserve:async()=>true,refresh:async()=>true,hasModelEvidence:()=>false,buildPrompt:task=>task.description,
    create:async()=>({threadId:f.addChat(f.main,'fresh-serial-'+(++sent)).id})});
  f.executor.initialDispatch=args=>dispatcher.start(args);
  const first=f.card('first-zero'),second=f.card('second-zero');
  startPlan(f.state,{projectId:'main',requestId:'fresh-serial',ids:[first.id,second.id],queueLanes:true,projectExecution:true});
  manual.status='active';
  await f.executor.advance();
  assert.equal(sent,0);
  manual.status='idle';
  await f.executor.advance();
  assert.deepEqual(f.state.jobs.map(j=>j.threadId),['fresh-serial-1']);
  f.finish(first);
  await f.executor.advance();
  assert.deepEqual(f.state.jobs.map(j=>j.threadId),['fresh-serial-1','fresh-serial-2']);
});

test('parallel strategy applies across batches and counts pending worktrees before receipt verification',async t=>{
  const f=fixture(t),responses=new Map(),created=[];
  f.main.isGitRepository=true;
  assert.throws(()=>saveExecutionStrategy(f.state,f.main,{compactionLimit:1,parallelLimit:0,parallelWorktree:true}),/并行上限/);
  saveExecutionStrategy(f.state,f.main,{compactionLimit:2,parallelLimit:1,parallelWorktree:true});
  const dispatcher=new InitialDispatcher({getState:()=>f.state,getCatalog:()=>f.catalog,mutate:async fn=>fn(f.state),assertCatalog:()=>{},blocked:()=>false,
    read:async id=>responses.get(id),inspectWorktree:(root,cwd)=>root===f.main.path&&cwd!==root&&cwd?.startsWith(f.root),
    findWorktreeThread:async route=>route.initialDispatch.receipt.clientThreadId,
    reserve:async()=>true,refresh:async()=>true,hasModelEvidence:()=>false,buildPrompt:task=>task.description,
    create:async args=>{
      assert.equal(args.target.environment.type,'worktree');
      const id='worktree-'+(created.length+1),cwd=path.join(f.root,id);
      created.push(id);
      responses.set(id,{thread:{id,cwd,kind:'codex',hostId:'local'},turns:[{id:'turn-'+id,status:'inProgress',items:[{type:'userMessage',content:[{type:'text',text:args.prompt}]}]}]});
      return {clientThreadId:id};
    }});
  f.executor.initialDispatch=args=>dispatcher.start(args);
  const first=f.card('one-tree'),second=f.card('two-tree');
  for(const card of [first,second]){
    startPlan(f.state,{projectId:'main',requestId:card.id,ids:[card.id],queueLanes:true,projectExecution:true});
    moveExecutionTask(f.state,{projectId:'main',taskId:card.id,lane:'parallel'});
  }
  await f.executor.advance();
  assert.equal(f.state.jobs.length,0);
  assert.deepEqual(created,['worktree-1']);
  assert.match(f.state.automation.plans[1].nodes[0].message,/并行组已满/);
  await dispatcher.reconcileWorktrees();
  assert.equal(f.state.jobs[0].path,f.main.path);
  assert.equal(f.state.jobs[0].workspacePath,path.join(f.root,'worktree-1'));
  assert.ok(f.state.jobs[0].isolatedWorktree);
  f.finish(first);
  await f.executor.advance();
  await dispatcher.reconcileWorktrees();
  assert.deepEqual(created,['worktree-1','worktree-2']);
  assert.deepEqual(f.state.jobs.map(j=>j.threadId),created);
});

test('queue review persists each card decision and sends only new or edited cards for review',async t=>{
  const f=fixture(t);
  f.addChat(f.main,'existing-chat');
  const head=f.card('调整首页导航',[],{writePaths:['src/home']});
  head.description='移动端导航显示地区选择器';
  const imageCard=f.card('调整截图中的内容');
  imageCard.description='改成统一格式，位置见截图';
  const vague=f.card('优化一下');
  vague.description='改得更顺手';
  const overlap=f.card('调整手机菜单',[],{writePaths:['src/home/menu.js']});
  const unsupported=f.card('按附件改');
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/wWcAAAAASUVORK5CYII=','base64');
  const save=(name,bytes)=>saveAttachment(f.root,{projectId:'main',name,base64:bytes.toString('base64')},f.catalog.projects);
  const screenshot=save('截图.png',image),note=save('补充.md',Buffer.from('导出 CSV 的编码选项')),pdf=save('稿件.pdf',Buffer.from('%PDF-fixture'));
  imageCard.attachments=[screenshot,note];unsupported.attachments=[pdf];
  f.state.attachments=Object.fromEntries([screenshot,note,pdf].map(file=>[file.id,file]));
  const items=[head,imageCard,vague,overlap,unsupported];
  const plan=startPlan(f.state,{projectId:'main',requestId:'suggestions',ids:items.map(task=>task.id),queueLanes:true,projectExecution:true}).plan;
  await f.executor.advance();f.state.jobs[0].status='running';

  const calls=[],pending=[];
  const createReview=()=>new ParallelReview(f.root,input=>new Promise(resolve=>{calls.push(input);pending.push(resolve);}),async reduce=>reduce(f.state));
  let review=createReview();
  t.after(()=>review.close());
  const read=()=>review.apply(f.state,'main',{items:[imageCard]}).parallelReview;
  const wait=async predicate=>{for(let i=0;i<100;i++){if(predicate())return;await new Promise(resolve=>setTimeout(resolve,5));}assert.fail('Expected review state');};
  const resolve=(index)=>pending[index]({assessments:[
    {taskId:imageCard.id,decision:'parallel',reason:'导出编码控件和首页导航相互独立。'},
    {taskId:vague.id,decision:'unclear',reason:'无法确定要修改的页面或组件。'},
    {taskId:overlap.id,decision:'parallel',reason:'与其他任务没有冲突。'},
    {taskId:unsupported.id,decision:'parallel',reason:'可以独立修改。'},
    {taskId:'not-a-candidate',decision:'parallel',reason:'忽略。'}
  ]});
  assert.equal(read().status,'checking');
  assert.equal(read().status,'checking');
  await wait(()=>calls.length===1);
  assert.equal(calls[0].data.comparisons.length,4);
  assert.deepEqual(calls[0].images,[{name:'image-1.png',bytes:image}]);
  const evidence=Object.values(calls[0].data.cards).find(row=>row.taskId===imageCard.id);
  assert.equal(evidence.body,imageCard.description);
  assert.equal(evidence.attachments[1].content,'导出 CSV 的编码选项');
  assert.ok(Object.values(calls[0].data.cards).some(card=>card.taskId===head.id&&card.body.includes(head.description)));
  f.state.jobs[0].status='submitted';
  assert.equal(read().status,'checking');
  resolve(0);
  await wait(()=>read().status==='ready');
  assert.equal(calls.length,1);
  assert.deepEqual(read().results[imageCard.id],{decision:'parallel'});
  assert.equal(read().results[vague.id].decision,'unclear');
  assert.equal(read().results[overlap.id].decision,'conflict');
  assert.equal(read().results[unsupported.id].decision,'unclear');
  assert.equal(read().results['not-a-candidate'],undefined);
  assert.equal(f.state.jobs.length,1);
  assert.ok(plan.nodes.every(node=>node.executionLane==='serial'));

  review.close();
  f.state.workspace=JSON.parse(JSON.stringify(f.state.workspace));
  review=createReview();
  assert.equal(read().results[imageCard.id].decision,'parallel');
  f.state.jobs[0].status='uncertain';
  assert.equal(read().results[imageCard.id].decision,'unclear');
  f.state.jobs[0].status='running';
  const later=f.card('新增尾部卡片');
  startPlan(f.state,{projectId:'main',requestId:'suggestions-later',ids:[later.id],queueLanes:true,projectExecution:true});
  assert.equal(read().results[imageCard.id].decision,'parallel');
  await wait(()=>calls.length===2);
  assert.deepEqual(calls[1].data.comparisons.map(row=>row.taskId),[later.id]);
  pending[1]({assessments:[{taskId:later.id,decision:'unclear',reason:'待补充要求。'}]});
  await wait(()=>read().status==='ready');

  imageCard.description='改另一个功能';
  assert.equal(read().results[imageCard.id],undefined);
  assert.equal(read().results[overlap.id].decision,'conflict');
  await wait(()=>calls.length===3);
  assert.deepEqual(calls[2].data.comparisons.map(row=>row.taskId),[imageCard.id]);
  f.state.jobs[0].status='uncertain';
  resolve(2);
  await wait(()=>read().status==='ready');
  assert.equal(read().results[imageCard.id].decision,'unclear');
  assert.equal(calls.length,3);
});
