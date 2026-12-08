import {filterTasks} from './properties.js';
const $=id=>document.getElementById(id),esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let api,state={tasks:[],threads:[]},projectId='',batch=null,lastKey='';
const selected=new Set();
const planPending=new Set();let inspectedPlanId='';
const activePlans=()=>state.automation?.plans.filter(p=>p.projectId===projectId&&['active','paused'].includes(p.status))??[];
const owned=id=>activePlans().some(p=>p.nodes.some(n=>n.taskId===id&&!n.jobId&&!n.skipped));
const selectable=t=>t.projectId===projectId&&t.status==='todo'&&!t.archivedAt&&!t.boardSyncReplica&&!t.initialDispatch&&(!t.syncReserved||t.syncReservationConfirmed)&&(state.service?.executionLanesSupported||!t.pendingParentId&&!t.pendingDependencies?.length)&&!['discussion','confirmation'].includes(t.workflowStage)&&!owned(t.id)&&!(state.jobs??[]).some(j=>j.taskId===t.id&&['queued','sending','submitted','running','uncertain'].includes(j.status));
const includedDependency=id=>batch?.preview?.added.some(t=>t.id===id)??false;
export const selectingTasks=()=>!!batch;
export const isSelected=id=>selected.has(id)||includedDependency(id);
export const selectedTaskIds=()=>[...selected];
export const selectionKey=()=>JSON.stringify([!!batch,[...selected],batch?.preview?.added.map(t=>t.id),batch?.submitting,state.automation,[...planPending],state.service?.maintenance,state.connectionError]);
export function selectionControl(task){
  if(!batch||task.status!=='todo')return '';
  const required=includedDependency(task.id);
  return `<input class="task-choice" type="checkbox" data-select-task="${esc(task.id)}" aria-label="${required?'随批前置任务':'选择任务'}：${esc(task.title)}" ${isSelected(task.id)?'checked':''} ${batch.submitting||required||!selectable(task)?'disabled':''}>`;
}
export function toggleBoardTask(id){
  const task=batch&&state.tasks.find(t=>t.id===id);
  if(task?.status!=='todo'||taskLane(task)!=='todo')return false;
  if(!batch.submitting&&!includedDependency(id)&&selectable(task)){
    if(selected.has(id))selected.delete(id);else selected.add(id);
    refreshBatchPreview();api.render();
  }
  return true;
}
const queuedPlan=(task,data)=>(data.automation?.plans??[]).find(p=>p.projectId===task.projectId&&['active','paused'].includes(p.status)&&p.nodes.some(n=>n.taskId===task.id&&!n.jobId&&!n.skipped));
export function executionLaneCard(task,data=state){
  const plan=(data.automation?.plans??[]).find(p=>p.queueLanes&&p.projectId===task.projectId&&['active','paused'].includes(p.status)&&p.nodes.some(n=>n.taskId===task.id&&!n.skipped));
  const node=plan?.nodes.find(n=>n.taskId===task.id),job=data.jobs?.find(j=>j.id===task.currentJobId);
  const movable=plan?.status==='active'&&!task.initialDispatch&&(node.jobId?job?.status==='queued':task.status==='todo');
  return {lane:node?.executionLane??job?.executionLane??'serial',order:node?.queueOrder??0,movable};
}
// An accepted plan already owns these tasks, even before it creates their jobs.
// Keep this a display projection: the scheduler still needs persisted todo state.
export function taskLane(task,data=state){
  if(task.status==='todo'&&queuedPlan(task,data)?.queueLanes)return 'running';
  const job=(data.jobs??[]).find(j=>j.id===task.currentJobId);
  return task.status==='running'&&!job?.executionLane&&['queued','sending'].includes(job?.status)?'todo':task.status;
}
export function editableTask(task,data=state){
  if(!task||task.archivedAt||task.initialDispatch)return false;
  if((data.jobs??[]).some(j=>j.taskId===task.id&&['sending','submitted','running','uncertain'].includes(j.status)))return false;
  const job=(data.jobs??[]).find(j=>j.taskId===task.id&&j.id===task.currentJobId),queued=job?.status==='queued'&&!job.sentAt&&!job.receipt&&!job.turnId&&!job.correlationToken;
  return (task.status==='todo'||queued)&&(!task.syncReserved||task.syncReservationConfirmed===true);
}
function visiblePlanReason(reason=''){
  if(/ENOENT|附件/.test(reason)&&/attachments|附件/.test(reason))return '附件无法读取，请修改附件，保存后将自动继续';
  return reason.includes('ENOENT')&&/对话日志|rollout-/.test(reason)?'旧执行对话的记录已缺失，继续后自动新建对话':reason;
}
export function scheduledTaskState(task,data=state){
  const plan=queuedPlan(task,data);
  if(!plan)return null;
  const node=plan.nodes.find(n=>n.taskId===task.id),view=planPresentation(plan,data.tasks??[],data.jobs??[]);
  const diagnosticReason=plan.reason||(node.status==='blocked'?node.message:'')||'',reason=visiblePlanReason(diagnosticReason),message=node.message||'已加入执行队列';
  let label='排队中',waitReason=plan.queueLanes&&node.executionLane==='serial'?'按看板顺序等待执行':'正在选择执行聊天';
  if(node.recovery?.requiresInput){label='需处理';waitReason=visiblePlanReason(node.message);}
  else if(plan.status==='paused'&&plan.automaticRecovery?.kind==='result-verification'){label='自动核对中';waitReason=reason||'正在核对原执行结果，核实后自动继续';}
  else if(plan.status==='paused'){label='已暂停';waitReason=reason||'安排已暂停，尚未发送';}
  else if(data.service?.maintenance?.status==='waiting'){label='等待更新';waitReason='面板等待安全更新，完成后继续安排';}
  else if(/前置/.test(message)){label='排队中';waitReason=message;}
  else if(/顺序执行|活动对话|空闲/.test(message)){label='排队中';waitReason=message;}
  else if(node.status==='recovering'){label='自动恢复中';waitReason=message;}
  else if(/新建对话|创建|就绪/.test(message)){label='准备对话';waitReason=message;}
  else if(/核验|核对|读取/.test(message)||['checking','blocked'].includes(data.service?.catalogHealth?.activities)){label='排队中';waitReason=data.activityScope==='panel'?visiblePlanReason(message):'正在核对桌面对话状态，核对后继续安排';}
  else if(node.message&&node.message!=='等待调度')waitReason=visiblePlanReason(node.message);
  const canManual=plan.status==='paused'&&!plan.automaticRecovery&&data.service?.manualPausedExecutionSupported===true&&task.status==='todo'&&!task.archivedAt&&(!task.syncReserved||task.syncReservationConfirmed)&&!task.initialDispatch&&(!['discussion','confirmation'].includes(task.workflowStage)||data.service?.manualTaskAcceptanceSupported)&&!(data.jobs??[]).some(j=>j.taskId===task.id&&['queued','sending','submitted','running','uncertain'].includes(j.status));
  return {id:plan.id,status:plan.status,label,waitReason,diagnosticReason,remaining:view.remaining,canResume:view.canResume,canManual,message:plan.automaticRecovery?.kind==='result-verification'?waitReason:plan.status==='paused'?'执行已暂停'+(view.canResume?'':' · 需核对')+(reason?'：'+reason:''):message};
}
export function scheduledMessage(task){return scheduledTaskState(task)?.message??'';}
export function executionManagement(task){
  const plan=(task.status==='todo'||task.initialDispatch?queuedPlan(task,state):null)??(state.automation?.plans??[]).find(p=>p.projectId===task.projectId&&['active','paused'].includes(p.status)&&p.nodes.some(n=>n.taskId===task.id&&n.jobId===task.currentJobId));
  return plan?`<button type="button" data-inspect-plan="${esc(plan.id)}" aria-label="管理本任务的执行安排">管理</button>`:'';
}
export function scheduledAction(task,{blocked='',pending=false}={},data=state){
  const plan=scheduledTaskState(task,data);if(!plan)return '';
  if(plan.status!=='paused')return `<button disabled title="${esc(plan.waitReason)}">${esc(plan.label)}</button>`;
  if(plan.canManual){const reason=data.service?.manualTaskAcceptanceSupported?'':blocked||(['waiting','ready'].includes(data.service?.maintenance?.status)?'面板等待安全更新':'');return `<button type="button" class="primary" data-action="execute" data-id="${esc(task.id)}" data-paused-plan-id="${esc(plan.id)}" title="${esc(reason||'仅执行当前任务，其余任务保持暂停')}" ${reason||pending?'disabled':''}>${pending?'提交中…':'手动执行'}</button>`;}
  if(!plan.canResume)return `<button type="button" data-inspect-plan="${esc(plan.id)}">查看原因</button>`;
  const busy=planPending.has(plan.id),resumeBlocked=state.service?.maintenance?.status==='waiting'?'面板等待安全重启':state.connectionError||(!state.caller?'尚未连接Codex':'');
  return `<button type="button" class="primary" data-plan-action="resume" data-id="${esc(plan.id)}" aria-label="继续本组剩余 ${plan.remaining} 项任务" title="${esc(resumeBlocked||'继续原队列中的 '+plan.remaining+' 项任务，不新增执行安排')}" ${busy||resumeBlocked?'disabled':''}>${busy?'提交中…':'继续 '+plan.remaining+' 项'}</button>`;
}
export const dependencyEditorVisible=()=>true;
function bindExecutionDependencies(dependencies,candidates){
  const picker=$('executionDependencies'),add=$('addExecutionDependency'),list=$('executionDependencyList');
  const selected=new Set(dependencies);
  const labels=new Map(candidates.map(t=>[t.id,`${t.shortId??t.id.slice(0,8)} · ${t.title}`]));
  picker.insertAdjacentHTML('beforeend',[...labels].map(([id,label])=>`<option value="${esc(id)}">${esc(label)}</option>`).join(''));
  const updateAdd=()=>{add.disabled=!labels.has(picker.value)||selected.has(picker.value)||selected.size>=20;};
  const render=()=>{
    list.innerHTML=[...selected].map(id=>{
      const label=labels.get(id)??'已关联的任务（当前列表不可用）';
      return `<li data-execution-dependency="${esc(id)}"><span>${esc(label)}</span><button type="button" data-remove-dependency="${esc(id)}" aria-label="移除前置任务：${esc(label)}">移除</button></li>`;
    }).join('');
    list.hidden=!selected.size;
    $('executionDependencyCount').textContent=selected.size?`已选 ${selected.size} 项`:'未设置';
    for(const option of picker.options)option.disabled=selected.has(option.value);
    updateAdd();
  };
  const changed=()=>{render();list.dispatchEvent(new Event('change',{bubbles:true}));};
  picker.onchange=updateAdd;
  add.onclick=()=>{
    if(add.disabled)return;
    selected.add(picker.value);picker.value='';changed();picker.focus();
  };
  list.onclick=event=>{
    const button=event.target.closest('[data-remove-dependency]');
    if(button&&selected.delete(button.dataset.removeDependency)){changed();picker.focus();}
  };
  render();
}
const norm=p=>(p??'').replaceAll('/','\\').replace(/\\+$/,'').toLowerCase();
const projectRow=id=>state.projects?.find(p=>p.projectId===id);
const projectPool=()=>state.workspace?.executionPools?.[projectId];
const workspaceFor=thread=>state.projects?.find(p=>p.hostId==='local'&&norm(p.path)===norm(thread.cwd));
function executionTargetLabel(thread){return thread?`${thread.title} · ${thread.cwd}`:'';}
export function executionEditor(task,id,{currentThreadId}={}){
  if(state.service?.executionLanesSupported){$('taskExecution').replaceChildren();return;}
  const e=task.execution??{mode:'match',unit:'',parallel:true};
  const workspace=projectRow(projectId),pool=projectPool();
  const threads=state.threads.filter(t=>t.kind==='codex'&&t.hostId==='local'&&(norm(t.cwd)===norm(workspace?.path)||pool?.lanes.some(l=>l.threadId===t.id)));
  const current=threads.find(t=>t.id===currentThreadId),fixed=e.mode==='fixed';
  const initialMode=fixed?'fixed':!id&&!task.execution&&!pool?.lanes.length&&current?'current':'match';
  $('taskExecution').innerHTML=`<section class="execution-settings" aria-label="执行安排"><div class="execution-head"><label for="executionMode">执行聊天</label></div><div class="execution-body"><select id="executionMode"><option value="match">自动安排到项目聊天</option>${current?'<option value="current">当前聊天</option>':''}<option value="fixed">指定已有聊天</option></select><label id="fixedThreadLabel">目标聊天<select id="executionThread"><option value="">请选择聊天</option>${threads.map(t=>`<option value="${esc(t.id)}">${esc(t.title)}</option>`).join('')}${fixed&&!threads.some(t=>t.id===e.threadId)?`<option value="${esc(e.threadId)}">原指定聊天 · 待核对</option>`:''}</select></label><p id="executionSummary" class="hint"></p></div></section>
  <details class="execution-settings dependency-settings" id="executionDependenciesBlock"><summary><span>依赖与执行设置</span><small id="executionDependencyCount"></small></summary><div class="execution-dependency-body"><div class="execution-dependency-picker"><select id="executionDependencies" aria-label="选择前置任务"><option value="">选择前置任务…</option></select><button type="button" id="addExecutionDependency" disabled>添加</button></div><ul id="executionDependencyList" class="execution-dependency-list" hidden></ul><label class="check"><input id="executionReview" type="checkbox" ${e.requireReview?'checked':''}>审阅通过后才放行后续卡</label><label class="check"><input id="executionIntegrates" type="checkbox" ${e.integrateInputs?'checked':''}>本卡负责集成其他工作区的提交</label><label>需要的前置产物<textarea id="executionInputs" rows="2" placeholder="完整 Git 提交号或 file:相对路径，每行一项">${esc((e.inputRefs??[]).join('\n'))}</textarea></label><label>多个任务共用的资源<input id="executionResource" maxlength="180" value="${esc(e.resourceKey??'')}" placeholder="选填，如同一个 Figma 文件"></label></div></details>`;
  $('executionMode').value=initialMode;$('executionThread').value=fixed?e.threadId:'';
  $('taskExecution')._execution={currentThreadId:current?.id,unit:e.unit??'',parallel:e.parallel!==false,writePaths:e.writePaths??[]};
  const update=()=>{
    const mode=$('executionMode').value;
    $('fixedThreadLabel').hidden=mode!=='fixed';$('executionThread').required=mode==='fixed';
    const bound=state.bindings?.[projectId];
    const possible=mode==='current'?current:mode==='fixed'?threads.find(t=>t.id===$('executionThread').value):pool?.lanes.length===1?threads.find(t=>t.id===pool.lanes[0].threadId):!pool?.lanes.length?threads.find(t=>t.id===bound):null;
    $('executionSummary').textContent=executionTargetLabel(possible)||(mode==='match'?(pool?.lanes.length?'派板会在已授权的项目聊天中安排':'可在项目设置绑定长期执行聊天'):'');
  };
  $('executionMode').onchange=update;$('executionThread').onchange=update;update();
  bindExecutionDependencies(task.dependsOn??[],state.tasks.filter(t=>t.projectId===projectId&&t.id!==id&&!t.archivedAt));
}
export function executionValues(){
  if(state.service?.executionLanesSupported)return {};
  const mode=$('executionMode').value,{currentThreadId,...stored}=$('taskExecution')._execution;
  return {execution:{...stored,mode:mode==='current'?'fixed':mode,threadId:mode==='current'?currentThreadId:$('executionThread').value,requireReview:$('executionReview').checked,resourceKey:$('executionResource').value.trim(),integrateInputs:$('executionIntegrates').checked,inputRefs:$('executionInputs').value.split(/\r?\n/).map(value=>value.trim()).filter(Boolean)},dependsOn:[...$('executionDependencyList').children].map(row=>row.dataset.executionDependency)};
}

let poolProject='',poolKey='',poolDirty=false;
function addPoolRow(lane={}){
  const row=document.createElement('div');row.className='execution-pool-row';
  const choices=state.threads.filter(t=>t.kind==='codex'&&t.hostId==='local'&&workspaceFor(t));
  row.innerHTML=`<label>聊天和工作目录<select required><option value="">选择已有聊天…</option>${choices.map(t=>`<option value="${esc(t.id)}" data-workspace="${esc(workspaceFor(t).projectId)}">${esc(executionTargetLabel(t))}</option>`).join('')}${state.projects.filter(p=>p.hostId==='local'&&(!Object.hasOwn(p,'desktopProjectId')||p.desktopProjectId)&&p.path).map(p=>`<option value="new:${esc(p.projectId)}" data-workspace="${esc(p.projectId)}" data-create>建立聊天 · ${esc(p.path)}</option>`).join('')}${lane.threadId&&!choices.some(t=>t.id===lane.threadId)?`<option value="${esc(lane.threadId)}" data-workspace="${esc(lane.workspaceId)}">${esc(lane.path)} · 原聊天</option>`:''}</select></label><button type="button" aria-label="移除执行聊天">移除</button>`;
  if(lane.workspaceId){row.querySelector('select').value=lane.threadId||'new:'+lane.workspaceId;
    const status=document.createElement('small');status.className='hint';status.textContent=lane.rotation?'接续回执待核对':lane.count===undefined?'压缩状态待核对':`${lane.sinceEnrollment?'绑定后压缩':'已压缩'} ${lane.count} 次`;row.append(status);
  }
  row.querySelector('button').onclick=()=>{row.remove();poolDirty=true;};$('executionPoolRows').append(row);
}
function renderPool(){
  const container=$('projectExecutionPool');container.hidden=!projectId||!state.service?.projectExecutionSupported;
  if(container.hidden)return;
  if(poolProject!==projectId){poolProject=projectId;poolKey='';poolDirty=false;$('executionPoolError').textContent='';}
  const pool=projectPool(),key=JSON.stringify(pool??null);
  if(poolDirty||poolKey===key)return;
  poolKey=key;const {elements}= $('executionPoolForm');elements.capacity.value=pool?.capacity??2;elements.compactionLimit.value=pool?.compactionLimit??2;elements.autoContinue.checked=pool?.autoContinue??false;
  $('executionPoolRows').replaceChildren();
  for(const lane of pool?.lanes??[])addPoolRow(lane);
  if(!pool?.lanes?.length){const current=new URLSearchParams(location.search).get('threadId'),match=state.threads.find(t=>t.id===current&&workspaceFor(t)?.projectId===projectId);addPoolRow(match?{threadId:match.id,workspaceId:projectId,path:match.cwd}:{});}
}
// Presentation follows actual execution records, not the scheduler's terminal
// counter: released/failed/cancelled must never look like successful completion.
export function planPresentation(plan,tasks=[],jobs=[]){
  const counts={waiting:0,running:0,review:0,approved:0,returned:0,attention:0,notRun:0};
  const rows=plan.nodes.map(node=>{
    const task=tasks.find(t=>t.id===node.taskId),job=jobs.find(j=>j.id===node.jobId&&j.taskId===node.taskId);
    const status=node.skipped?'skipped':node.jobId?(job?.status??'unknown'):(node.status??'pending');
    let kind,label;
    if(status==='completed'&&job){
      const decision=task?.history?.filter(e=>['approved','returned'].includes(e.type)&&e.jobId===job.id).at(-1);
      const approved=decision?.type==='approved'||(!decision&&task?.status==='done'&&task.currentJobId===job.id);
      kind=approved?'approved':decision?.type==='returned'?'returned':'review';label=approved?'已审阅通过':kind==='returned'?'已退回修改，需再次手动执行':'本轮已结束，待你审阅';
    }else if(['sending','submitted','running'].includes(status)){kind='running';label=({sending:'正在提交',submitted:'等待本轮回复',running:'执行中'})[status];}
    else if(['queued','pending','creating','recovering'].includes(status)){kind='waiting';label=plan.status==='paused'?'已暂停，尚未发送':status==='recovering'?'自动恢复同步中':status==='queued'?'排队等待空闲':status==='creating'?'准备执行对话':'等待安排';}
    else if(['cancelled','skipped'].includes(status)){kind='notRun';label=status==='skipped'?'未执行':'已取消排队';}
    else{kind='attention';label=({completed:'执行记录不可用',failed:'执行失败',interrupted:'执行中断',uncertain:'发送未确认，请核对',released:'已解除未决，未确认成功',blocked:'需要处理',unknown:'执行记录不可用'})[status]??'状态待核对';}
    counts[kind]++;
    return {taskId:node.taskId,status,title:job?.taskTitle??task?.title??'任务不可用',kind,label,message:plan.status==='paused'&&kind==='waiting'?'':node.message??'',priority:task?.priority??2};
  });
  const remaining=plan.nodes.filter(n=>!n.skipped&&(!n.jobId||jobs.some(j=>j.id===n.jobId&&j.taskId===n.taskId&&j.status==='queued'))).length;
  const live=['active','paused'].includes(plan.status)||counts.running>0||counts.waiting>0;
  const label=plan.status==='paused'?'已暂停':plan.status==='cancelled'?(counts.running?'已停止安排，等待已提交任务结束':'已停止'):counts.attention?'需核对':counts.running?'执行中':counts.waiting?'等待执行':counts.review?'待你审阅':counts.returned?'有任务已退回修改':counts.approved===rows.length&&rows.length?'已审阅通过':counts.approved?'部分已审阅':'已结束（未执行）';
  return {id:plan.id,title:rows.length===1?'单次执行 · '+rows[0].title:'执行批次 · '+rows.length+' 项任务',createdAt:plan.createdAt,status:plan.status,label,live,remaining,counts,rows,reason:plan.reason??'',gate:plan.gate,maxConcurrent:plan.maxConcurrent,canResume:plan.status==='paused'&&remaining>0&&!rows.some(r=>r.status==='uncertain'||r.status==='unknown'||r.label==='执行记录不可用')};
}
export function livePlanControls(plan,open=false){
  return `<details class="execution-controls" data-plan="${esc(plan.id)}" ${open?'open':''}><summary><span>执行控制 <small>${plan.rows.length} 项</small></span><span class="control-status">${esc(plan.label)}</span><span class="control-toggle">管理</span></summary><div class="execution-control-body">${plan.reason?'<p class="hint">'+esc(plan.reason)+'</p>':''}<div class="compact-actions">${plan.status==='active'&&plan.remaining>0?`<button data-plan-action="pause" data-id="${esc(plan.id)}">暂停后续任务</button>`:''}${plan.canResume?`<button data-plan-action="resume" data-id="${esc(plan.id)}">继续剩余任务</button>`:''}${['active','paused'].includes(plan.status)?`<button data-plan-action="stop" data-id="${esc(plan.id)}">${plan.remaining?'退回待处理':'结束本次安排'}</button>`:''}</div><p class="hint">只影响后续安排，已提交的对话继续执行。任务进度与结果见下方卡片。</p></div></details>`;
}
function planCard(plan,open){
  const labels={waiting:'等待',running:'执行中',review:'待审阅',approved:'已审阅',returned:'已退回',attention:'需核对',notRun:'未执行'};
  const stats=Object.entries(plan.counts).filter(([,count])=>count).map(([key,count])=>`<span class="plan-count plan-${key}">${labels[key]} ${count}</span>`).join('');
  const date=plan.createdAt?new Date(plan.createdAt).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):'';
  return `<details class="auto-plan" data-plan="${esc(plan.id)}" ${open?'open':''}><summary><span class="plan-title">${esc(plan.title)}</span><span class="plan-label">${esc(plan.label)}</span></summary><div class="plan-counts">${stats}</div><p class="hint">${date?esc(date)+' · ':''}${plan.maxConcurrent===1?'依次安排':'按项目并行'} · ${plan.gate==='completed'?'依赖正常结束后放行':'依赖审阅通过后放行'}</p>${plan.live&&plan.reason?`<p class="hint">${esc(plan.reason)}</p>`:''}${[...plan.rows].sort((a,b)=>a.priority-b.priority).map(n=>`<div class="plan-node"><button data-auto-open="${esc(n.taskId)}">${esc(n.title)}</button><small class="plan-${n.kind}">${esc(n.label)}</small>${plan.live&&n.message&&n.message!==n.label?`<small>${esc(n.message)}</small>`:''}</div>`).join('')}<div class="compact-actions">${plan.status==='active'?`<button data-plan-action="pause" data-id="${esc(plan.id)}">暂停后续任务</button>`:''}${plan.canResume?`<button data-plan-action="resume" data-id="${esc(plan.id)}">继续剩余任务</button>`:''}${['active','paused'].includes(plan.status)?`<button data-plan-action="stop" data-id="${esc(plan.id)}">${plan.remaining?'退回待处理':'结束本次安排'}</button>`:''}</div>${plan.live?'<p class="hint">暂停或停止只影响后续发送，已提交的对话继续执行；异常不会自动重试。</p>':''}</details>`;
}
export function updateAutomation(next,id){
  if(id!==projectId){inspectedPlanId='';$('planReasonDialog')?.close();}
  state=next;if(projectId!==id){projectId=id;clearBatch();lastKey='';$('autoPlans').innerHTML='';$('executionHistory')?.remove();}
  renderPlanReason();renderPool();
  if(batch&&!batch.submitting){
    const previousSize=selected.size;
    for(const value of selected){const t=state.tasks.find(t=>t.id===value);if(!t||!selectable(t))selected.delete(value);}
    if(previousSize!==selected.size)refreshBatchPreview();
  }
  renderBatch();
  const plans=(state.automation?.plans??[]).filter(p=>p.projectId===projectId).map(p=>planPresentation(p,state.tasks,state.jobs??[]));
  const key=JSON.stringify(plans);if(key===lastKey)return;lastKey=key;
  const previousHistory=$('executionHistory');
  const open=new Set([...$('autoPlans').querySelectorAll('details[open]'),...(previousHistory?[previousHistory,...previousHistory.querySelectorAll('details[open]')].filter(d=>d.open):[])].map(d=>d.dataset.plan??d.id));
  const active=document.activeElement,focus=(active?.closest('#autoPlans')||active?.closest('#executionHistory'))?{plan:active.closest('[data-plan]')?.dataset.plan,task:active.dataset.autoOpen,action:active.dataset.planAction,summary:active.matches('summary')}:null;
  const live=plans.filter(p=>p.live),history=plans.filter(p=>!p.live).reverse();previousHistory?.remove();$('autoPlans').hidden=!live.length;
  $('autoPlans').innerHTML=live.map(p=>livePlanControls(p,open.has(p.id))).join('')+(history.length?`<details id="executionHistory" class="execution-history" ${open.has('executionHistory')?'open':''}><summary>执行记录 · ${history.length} 次</summary><p class="hint">任务是否完成以人工审阅为准；未确认、失败和取消单独标示。</p>${history.map(p=>planCard(p,open.has(p.id))).join('')}</details>`:'');
  if($('executionHistory'))$('executionArchive').prepend($('executionHistory'));
  if(focus){
    const container=focus.plan?[...document.querySelectorAll('[data-plan]')].find(el=>el.dataset.plan===focus.plan):$('executionHistory');
    let target=focus.summary?container?.querySelector('summary'):[...(container?.querySelectorAll('button')??[])].find(el=>focus.task?el.dataset.autoOpen===focus.task:el.dataset.planAction===focus.action);
    target??=container?.querySelector('summary');
    for(let parent=target?.parentElement;parent;parent=parent.parentElement)if(parent.tagName==='DETAILS'&&!parent.open&&!parent.querySelector(':scope > summary')?.contains(target))target=parent.querySelector(':scope > summary');
    target?.focus({preventScroll:true});
  }

}
function renderPlanReason(){
  if(!inspectedPlanId)return;const plan=(state.automation?.plans??[]).find(p=>p.id===inspectedPlanId&&p.projectId===projectId);
  if(!plan){$('planReasonDialog').close();inspectedPlanId='';return;}
  const view=planPresentation(plan,state.tasks,state.jobs??[]);
  $('planReasonTitle').textContent=plan.status==='paused'?'暂停原因':'执行安排';
  $('planReasonDialog').querySelector('.dialog-heading button').setAttribute('aria-label',plan.status==='paused'?'关闭暂停原因':'关闭执行安排');
  const pending=(state.automation?.routes??[]).filter(r=>r.initialDispatch?.phase==='uncertain'&&plan.nodes.some(n=>n.taskId===r.initialDispatch.taskId)).map(r=>state.tasks.find(t=>t.id===r.initialDispatch.taskId)??{id:r.initialDispatch.taskId});
  const reasonKey=JSON.stringify([plan,view,pending.map(t=>t.id),planPending.has(plan.id)]),content=$('planReasonContent');if(content.dataset.reasonKey===reasonKey)return;content.dataset.reasonKey=reasonKey;
  content.innerHTML=plan.status!=='paused'?livePlanControls(view,true):`<p>${esc(plan.reason||'有执行记录需要核对，尚未恢复队列。')}</p>${view.rows.filter(row=>row.kind==='attention').map(row=>`<p><strong>${esc(row.title)}</strong><br><span class="hint">${esc(row.label)}</span></p><button type="button" data-auto-open="${esc(row.taskId)}">查看任务</button>`).join('')}<p class="hint">核对相关任务后可继续原队列，不会重复发送已提交任务。</p>${view.canResume?`<button type="button" class="primary" data-plan-action="resume" data-id="${esc(plan.id)}" ${planPending.has(plan.id)?'disabled':''}>继续 ${view.remaining} 项</button>`:''}`;
  for(const task of pending){const form=document.createElement('form');form.dataset.confirmInitial=task.id;form.dataset.planId=plan.id;form.innerHTML='<label>核对已创建的原对话<input name="threadId" required placeholder="填入原对话 ID"></label><p class="hint">只关联唯一对应的任务正文，不创建或重发任务。</p><button type="submit">核对并关联</button>';$('planReasonContent').append(form);}
}
const selectableRows=()=>filterTasks(state.tasks.filter(t=>!t._reference&&selectable(t)));
function batchInput(){
  const queueLanes=state.service?.executionLanesSupported===true;
  const visible=[...$('board').querySelectorAll('[data-select-task]')].map(input=>input.dataset.selectTask).filter(id=>selected.has(id));
  const ids=queueLanes?[...new Set([...visible,...selected])]:[...selected];
  return {projectId,ids,requestId:batch.requestId,maxConcurrent:Number($('planConcurrency').value),gate:$('planGate').value,projectExecution:state.service?.projectExecutionSupported===true,queueLanes};
}

function clearBatch(){
  clearTimeout(batch?.timer);batch=null;selected.clear();
}

function renderBatch(){
  const button=$('multiSelect'),visible=!$('board').hidden;
  const label=batch?'退出多选':state.service?.projectExecutionSupported?'批量派发':'多选任务';
  button.setAttribute('aria-label',label);button.title=label;button.setAttribute('aria-pressed',String(!!batch));
  button.hidden=!visible;button.disabled=!!batch?.submitting;$('laneNav').closest('.lane-tools').hidden=!visible;
  $('selectionBar').hidden=!batch||!visible;
  if(!batch||!visible)return;

  const {preview,submitting,checking,error}=batch,rows=selectableRows(),added=preview?.added??[];
  const count=`已选 ${selected.size} 张${added.length?'，另含 '+added.length+' 张前置卡':''}`;
  if($('selectedCount').textContent!==count)$('selectedCount').textContent=count;
  const selection=$('selectVisible');
  selection.disabled=submitting||!rows.length;
  selection.textContent=rows.length&&rows.every(t=>selected.has(t.id))?'取消本页全选':'全选本页';
  const confirm=$('startAutoPlan'),retry=!!error&&!preview&&!checking;
  confirm.textContent=submitting?'正在派发…':retry?'重试核对':selected.size?`派发 ${selected.size+added.length} 张`:'派发所选';
  confirm.disabled=!state.automation||!selected.size||submitting||(!preview&&!retry);
  const waitingForChat=[...(preview?.selected??[]),...added].filter(t=>t.needsChat).length;
  const notes=checking?['正在核对前置任务']:[];
  if(added.length)notes.push(`随批前置：${added.slice(0,2).map(t=>t.title).join('、')}${added.length>2?'等 '+added.length+' 张':''}`);
  if(waitingForChat)notes.push(`${waitingForChat} 张待设置执行聊天`);
  const note=$('batchNote');note.hidden=!notes.length;note.title=added.map(t=>t.title).join('、');
  const message=notes.join(' · ');if(note.textContent!==message)note.textContent=message;
  const errorText=$('autoPlanError');errorText.hidden=!error;if(errorText.textContent!==(error??''))errorText.textContent=error??'';
  $('batchChat').hidden=!waitingForChat;
  $('planAdvanced').hidden=state.service?.executionLanesSupported===true;
  $('planConcurrency').querySelector('[value="0"]').disabled=!state.service?.intelligentDispatchSupported;
  for(const id of ['planConcurrency','planGate'])$(id).disabled=!!submitting;
}

function refreshBatchPreview({preserveRequest=false,error=''}={}){
  const current=batch;
  clearTimeout(current.timer);
  if(!preserveRequest)current.requestId=crypto.randomUUID();
  const revision=++current.revision,input=batchInput();
  current.preview=null;current.checking=!!input.ids.length;current.error=error;
  if(input.queueLanes){current.preview={selected:[],added:[]};current.checking=false;return;}
  if(!current.checking)return;
  current.timer=setTimeout(async()=>{
    try{
      const preview=input.projectExecution?await api.post('automation/preview',input):{selected:[],added:[]};
      if(batch===current&&current.revision===revision)current.preview=preview;
    }catch(failure){if(batch===current&&current.revision===revision)current.error=failure.message;}
    finally{if(batch===current&&current.revision===revision){current.checking=false;api.render();}}
  },120);
}

async function submitBatch(){
  const current=batch;
  if(!current||current.submitting||!selected.size)return;
  if(!current.preview){refreshBatchPreview({preserveRequest:true});api.render();return;}
  const input=batchInput(),expectedDependencyIds=current.preview.added.map(t=>t.id);
  current.submitting=true;current.error='';api.render();
  try{await api.post('automation/start',{...input,includeDependencies:input.projectExecution&&!input.queueLanes,expectedDependencyIds});}
  catch(error){
    if(batch===current){current.submitting=false;refreshBatchPreview({preserveRequest:true,error:error.message});api.render();}
    return;
  }
  if(batch===current){clearBatch();if(input.queueLanes)api.selectRunning();api.render();$('multiSelect').focus({preventScroll:true});}
  await api.load();api.notice(input.queueLanes?'任务已排入顺序执行':'任务已加入执行队列');
}

export function initAutomation(context){
  document.addEventListener('submit',async event=>{const form=event.target.closest('form[data-confirm-initial]');if(!form)return;event.preventDefault();const button=form.querySelector('button');button.disabled=true;try{await api.post('automation/control',{id:form.dataset.planId,taskId:form.dataset.confirmInitial,threadId:new FormData(form).get('threadId'),action:'confirm-initial',confirmed:true});await api.load();renderPlanReason();}catch(error){api.notice(error.message,true);}finally{button.disabled=false;}});
  api=context;
  $('addExecutionPoolChat').onclick=()=>{if($('executionPoolRows').children.length<12){addPoolRow();poolDirty=true;}};
  $('executionPoolForm').oninput=()=>{poolDirty=true;};
  $('executionPoolForm').onsubmit=async event=>{
    event.preventDefault();const form=event.currentTarget,button=event.submitter,owner=projectId;
    const lanes=[...$('executionPoolRows').querySelectorAll('select')].map(select=>({threadId:select.selectedOptions[0]?.hasAttribute('data-create')?'':select.value,workspaceId:select.selectedOptions[0]?.dataset.workspace}));
    const {elements}=form;button.disabled=true;$('executionPoolError').textContent='';
    try{await api.post('automation/execution-pool',{projectId:owner,capacity:Number(elements.capacity.value),compactionLimit:Number(elements.compactionLimit.value),autoContinue:elements.autoContinue.checked,lanes,confirmed:true});poolDirty=false;poolKey='';await api.load();api.notice('项目执行聊天已保存');}
    catch(error){if(projectId===owner)$('executionPoolError').textContent=error.message;}
    finally{button.disabled=false;}
  };
  const tools=document.createElement('div');tools.className='lane-tools';$('laneNav').before(tools);tools.append($('laneNav'));const selectButton=document.createElement('button');selectButton.type='button';selectButton.id='multiSelect';selectButton.className='heading-icon';selectButton.setAttribute('aria-label','多选任务');selectButton.setAttribute('title','多选任务');selectButton.setAttribute('aria-pressed','false');selectButton.setAttribute('aria-controls','board');selectButton.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M17 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h2"/><rect x="7" y="7" width="14" height="14" rx="3.5"/><path d="m11 14 2.2 2.2 3.8-4.4"/></svg>';$('filterToggle').before(selectButton);tools.after($('pendingSources'));
  const reasonDialog=document.createElement('dialog');reasonDialog.id='planReasonDialog';reasonDialog.setAttribute('aria-labelledby','planReasonTitle');reasonDialog.innerHTML='<div class="dialog-heading"><h2 id="planReasonTitle">暂停原因</h2><button type="button" aria-label="关闭暂停原因">×</button></div><div id="planReasonContent"></div>';reasonDialog.querySelector('button').onclick=()=>reasonDialog.close();reasonDialog.onclose=()=>{inspectedPlanId='';};document.body.append(reasonDialog);
  const bar=document.createElement('section');
  bar.id='selectionBar';bar.className='selection-bar';bar.hidden=true;bar.setAttribute('aria-label','批量派发');
  bar.innerHTML=`<div class="batch-actions">
    <strong id="selectedCount" role="status">已选 0 张</strong>
    <button type="button" id="selectVisible" title="选择当前看板中已加载且符合筛选的待办">全选本页</button>
    <button type="button" id="startAutoPlan" class="primary" disabled>派发所选</button>
  </div>
  <p id="batchNote" class="batch-note" role="status" hidden></p>
  <p id="autoPlanError" class="batch-note error" role="alert" hidden></p>
  <button type="button" id="batchChat" hidden>设置项目执行聊天</button>
  <details id="planAdvanced"><summary>依赖与并行设置</summary>
    <div class="execution-grid">
      <label>执行节奏<select id="planConcurrency"><option value="1">依次执行</option><option value="0">按项目并行</option></select></label>
      <label>前置任务何时算完成<select id="planGate"><option value="completed">本轮正常结束后</option><option value="reviewed">我审阅通过后</option></select></label>
    </div>
  </details>`;
  $('board').before(bar);
  const plans=document.createElement('section');plans.id='autoPlans';plans.hidden=true;plans.setAttribute('aria-label','执行队列与记录');
  $('executionArchive').prepend(plans);
  $('multiSelect').onclick=()=>{
    if(batch){clearBatch();api.render();return;}
    batch={projectId,requestId:crypto.randomUUID(),revision:0,preview:null};
    $('planConcurrency').value=state.service?.intelligentDispatchSupported?'0':'1';
    $('planGate').value='completed';$('planAdvanced').open=false;
    api.selectTodo();api.render();
  };
  $('selectVisible').onclick=()=>{
    const rows=selectableRows(),all=rows.every(t=>selected.has(t.id));
    for(const t of rows){if(all)selected.delete(t.id);else selected.add(t.id);}
    refreshBatchPreview();api.render();
  };
  $('board').addEventListener('change',event=>{
    const input=event.target.closest('[data-select-task]');
    if(!input||input.disabled||!batch)return;
    if(input.checked)selected.add(input.dataset.selectTask);else selected.delete(input.dataset.selectTask);
    refreshBatchPreview();api.render();
  });
  $('planConcurrency').onchange=$('planGate').onchange=()=>{refreshBatchPreview();api.render();};
  $('batchChat').onclick=()=>{
    if(!$('workspaceConfig').open)$('workspaceToggle').click();
    document.querySelector('[data-settings-target="project"]').click();
    const settings=$('projectExecutionPool');settings.open=true;
    settings.scrollIntoView({block:'start'});settings.querySelector('summary').focus({preventScroll:true});
  };
  $('startAutoPlan').onclick=submitBatch;
  document.addEventListener('click',async e=>{const inspect=e.target.closest('[data-inspect-plan]');if(inspect){inspectedPlanId=inspect.dataset.inspectPlan;renderPlanReason();reasonDialog.showModal();}const open=e.target.closest('[data-auto-open]');if(open)api.showDetail(open.dataset.autoOpen);const button=e.target.closest('[data-plan-action]');if(button&&!button.disabled){const id=button.dataset.id;if(planPending.has(id))return;planPending.add(id);button.disabled=true;api.render();try{await api.post('automation/control',{id,action:button.dataset.planAction});await api.load();}catch(error){api.notice(error.message,true);}finally{planPending.delete(id);button.disabled=false;api.render();}}});
}
