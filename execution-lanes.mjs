import {dispatchQueueJobs} from './dispatch-state.mjs';

export const executionLanes=['serial','parallel'];
export const inFlightExecution=new Set(['queued','sending','submitted','running','uncertain']);

export function executionStrategy(state,projectId){
  return state.workspace?.executionStrategies?.[projectId]??{
    compactionLimit:state.workspace?.executionPools?.[projectId]?.compactionLimit??2,
    parallelLimit:3,parallelWorktree:false
  };
}

export function parallelSlots(state,projectId,ignoreJobId){
  return dispatchQueueJobs(state).filter(job=>job.id!==ignoreJobId&&job.projectId===projectId&&job.executionLane==='parallel'&&inFlightExecution.has(job.status)).length;
}

export function saveExecutionStrategy(state,project,input){
  const {compactionLimit,parallelLimit,parallelWorktree}=input;
  if(!Number.isInteger(compactionLimit)||compactionLimit<0||compactionLimit>10||
    !Number.isInteger(parallelLimit)||parallelLimit<1||parallelLimit>12||typeof parallelWorktree!=='boolean')
    throw Error('顺序聊天压缩上限须为 0–10，并行上限须为 1–12');
  if(parallelWorktree&&project.isGitRepository!==true)throw Error('只有 Git 项目可自动创建独立工作树');
  const strategy={compactionLimit,parallelLimit,parallelWorktree};
  state.workspace.executionStrategies??={};
  state.workspace.executionStrategies[project.projectId]=strategy;
  return strategy;
}

export function executionEntries(state,projectId){
  return (state.automation?.plans??[]).filter(plan=>plan.queueLanes&&plan.projectId===projectId&&['active','paused'].includes(plan.status))
    .flatMap(plan=>plan.nodes.filter(node=>!node.skipped).map(node=>({plan,node})));
}

export function serialHead(state,projectId){
  const tasks=new Map(state.tasks.map(task=>[task.id,task])),jobs=new Map(state.jobs.map(job=>[job.id,job]));
  const entries=executionEntries(state,projectId).filter(({node})=>node.executionLane==='serial'&&(!node.jobId||inFlightExecution.has(jobs.get(node.jobId)?.status)));
  const started=entries.find(({node})=>tasks.get(node.taskId)?.initialDispatch||node.jobId&&jobs.get(node.jobId)?.status!=='queued');
  return started?.node??entries.sort((a,b)=>a.node.queueOrder-b.node.queueOrder)[0]?.node;
}

export function sharesParallelLane(a,b){
  return !!a.executionLane&&!!b.executionLane&&a.projectId===b.projectId&&a.status!=='uncertain'&&b.status!=='uncertain'&&(a.executionLane==='parallel'||b.executionLane==='parallel');
}
