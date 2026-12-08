import {executionLaneCard} from './automation-ui.js';

const groups=[['serial','顺序执行','暂无任务'],['parallel','并行处理','拖入卡片并行执行']];
const laneIcons={
  serial:'<span class="execution-lane-icon" aria-hidden="true">☷</span>',
  parallel:'<svg class="execution-lane-icon" width="13" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M13 2 4 14h7l-1 8 10-12h-7l1-8Z"/></svg>'
};
const reviewLabels={checking:'AI 预审中',unavailable:'AI 预审暂不可用',partial:'部分任务未完成预审'};
const numberFields={compactionLimit:{min:0,max:10,unit:'次'},parallelLimit:{min:1,max:12,unit:'个'}};

export function renderExecutionLanes(state,tasks,render,projectId,editable){
  const rows=tasks.map(task=>({task,...executionLaneCard(task,state)})).sort((a,b)=>Number(a.movable)-Number(b.movable)||a.order-b.order);
  const strategy=state.workspace?.executionStrategies?.[projectId];
  const summary=strategy?`<div class="execution-strategy-bar"><div>
    <strong>${strategy.compactionLimit===0?'顺序卡单独开聊':'压缩上限 '+strategy.compactionLimit+' 次'} · 并行上限 ${strategy.parallelLimit}</strong>
    <small>并行 · ${strategy.parallelWorktree?'独立 Git Worktree':'当前工作区'}</small></div>
    <button type="button" class="execution-strategy-refresh" data-strategy-refresh aria-label="刷新执行状态" title="刷新执行状态" ${editable?'':'disabled'}>↻</button>
    <button type="button" data-strategy-open aria-label="执行策略设置" aria-haspopup="dialog" ${editable?'':'disabled'}>设置</button>
  </div>`:'';
  return summary+groups.map(([lane,title,empty])=>{
    const cards=rows.filter(row=>row.lane===lane);
    const review=lane==='serial'&&cards.length&&reviewLabels[state.query?.pages?.running?.parallelReview?.status];
    const count=lane==='parallel'?`<span title="已占用的并行数 / 上限">${state.executionActivity?.parallelActive??cards.filter(card=>!card.movable).length}/${strategy?.parallelLimit??3}</span>`:`<span>${cards.length} 项</span>`;
    return `<section class="execution-lane" data-execution-drop="${lane}" aria-labelledby="execution-lane-${lane}">
      <header><div class="execution-lane-title">${laneIcons[lane]}<h3 id="execution-lane-${lane}">${title}</h3>${count}</div>${review?`<span class="execution-review-status">${review}</span>`:''}</header>
      ${cards.length?cards.map(({task})=>render(task)).join(''):`<p class="execution-lane-empty">${empty}</p>`}</section>`;
  }).join('');
}

export function initExecutionLanes({board,dialog,state,project,post,projectId,load,notice,render}){
  let drag=null,dropTarget=null;
  let draft,owner,saving=false;
  const moving=new Set();
  const checkbox=dialog.querySelector('[name="parallelWorktree"]'),error=dialog.querySelector('[role="alert"]');
  function renderSettings(){
    for(const [field,{min,max,unit}] of Object.entries(numberFields)){
      dialog.querySelector(`[data-strategy-value="${field}"]`).textContent=draft[field]+' '+unit;
      for(const button of dialog.querySelectorAll(`[data-strategy-field="${field}"]`)){
        button.disabled=saving||(button.dataset.step==='-1'?draft[field]<=min:draft[field]>=max);
      }
    }
    checkbox.checked=draft.parallelWorktree;
    checkbox.disabled=saving||!project()?.isGitRepository&&!draft.parallelWorktree;
    dialog.querySelector('#strategyWorktreeHint').textContent=project()?.isGitRepository?
      '关闭时使用当前工作区。开启后，每个并行任务从项目默认分支建立独立工作树。':
      '当前项目未登记为 Git 仓库，可在当前工作区运行并行任务。';
    dialog.querySelector('button[type="submit"]').disabled=saving;
  }
  function openSettings(){
    const saved=state().workspace?.executionStrategies?.[projectId()];
    if(!saved||dialog.open||saving)return;
    owner=projectId();draft={...saved};error.textContent='';
    renderSettings();dialog.showModal();
  }
  const form=dialog.querySelector('form');
  dialog.addEventListener('click',event=>{
    const button=event.target.closest('[data-strategy-field]');
    if(!button||!draft||saving)return;
    draft[button.dataset.strategyField]+=Number(button.dataset.step);renderSettings();
  });
  checkbox.addEventListener('change',()=>{if(draft)draft.parallelWorktree=checkbox.checked;});
  form.addEventListener('submit',async event=>{
    event.preventDefault();if(!draft||saving||owner!==projectId())return;
    const requestedOwner=owner;
    saving=true;error.textContent='';renderSettings();
    try{
      await post('automation/execution-strategy',{projectId:owner,...draft});
      await load();
      if(dialog.open&&owner===requestedOwner)dialog.close();
      if(projectId()===requestedOwner)notice('执行策略已保存');
    }catch(e){if(dialog.open&&owner===requestedOwner)error.textContent=e.message;else notice(e.message,true);}
    finally{saving=false;if(dialog.open)renderSettings();}
  });
  dialog.addEventListener('close',()=>{
    if(projectId()===owner)board.querySelector('[data-strategy-open]')?.focus({preventScroll:true});
    owner=undefined;draft=undefined;
  });
  function clear(){
    if(dropTarget)delete dropTarget.dataset.executionDragOver;
    dropTarget=null;drag=null;
  }
  async function move(owner,taskId,lane,beforeId){
    if(owner!==projectId()||moving.has(taskId))return;
    moving.add(taskId);
    try{await post('automation/move-task',{projectId:owner,taskId,lane,beforeId});await load();}
    catch(error){notice(error.message,true);await load();}
    finally{moving.delete(taskId);render();}
  }
  board.addEventListener('click',event=>{
    if(event.target.closest('[data-strategy-open]')){openSettings();return;}
    const refresh=event.target.closest('[data-strategy-refresh]');
    if(refresh){
      refresh.disabled=true;
      void post('refresh').then(load).catch(e=>notice(e.message,true)).finally(()=>{refresh.disabled=false;});
      return;
    }
    const button=event.target.closest('[data-execution-move]');
    if(button){button.disabled=true;void move(projectId(),button.closest('[data-task]').dataset.task,button.dataset.executionMove).finally(()=>{button.disabled=false;});}
  });
  board.addEventListener('dragstart',event=>{
    const card=event.target.closest('[data-execution-draggable]');
    if(!card||!event.dataTransfer||moving.has(card.dataset.task))return;
    drag={owner:projectId(),taskId:card.dataset.task};
    event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('application/x-paiban-execution-card',drag.taskId);
    event.dataTransfer.setDragImage(card,Math.min(card.clientWidth/2,100),18);
  });
  board.addEventListener('dragover',event=>{
    const group=event.target.closest('[data-execution-drop]');
    if(!drag||!group)return;
    event.preventDefault();event.dataTransfer.dropEffect='move';
    const card=event.target.closest('[data-task]'),target=card?.querySelector('[data-execution-move]')?card:group;
    if(dropTarget!==target){if(dropTarget)delete dropTarget.dataset.executionDragOver;dropTarget=target;target.dataset.executionDragOver='true';}
  });
  board.addEventListener('drop',event=>{
    const group=event.target.closest('[data-execution-drop]');
    if(!drag||!group)return;
    event.preventDefault();
    const {owner,taskId}=drag,card=event.target.closest('[data-execution-draggable]');
    const beforeId=card?.dataset.task;
    clear();void move(owner,taskId,group.dataset.executionDrop,beforeId);
  });
  document.addEventListener('dragend',()=>{if(drag){clear();render();}});
  return {isDragging:()=>!!drag,reset:()=>{clear();if(dialog.open)dialog.close();}};
}
