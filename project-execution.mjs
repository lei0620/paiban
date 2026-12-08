import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {busy,executionPath,normalize,parallelConflict} from './core.mjs';
import {maintenanceWaiting} from './maintenance.mjs';
import {liveThreadStatus} from './local-session.mjs';
import {executionStrategy} from './execution-lanes.mjs';

const idPattern=/^[a-zA-Z0-9_-]{1,100}$/;
const active=new Set(['queued','sending','submitted','running','uncertain']);
const maxRead=8*1024*1024;
const recordTypePrefix=/^\s*\{\s*(?:(?:"timestamp"\s*:\s*"[^"]*"|"ordinal"\s*:\s*\d+)\s*,\s*){0,2}"type"\s*:\s*"([\w-]+)"\s*[,}]/;
const recordTypeOf=(bytes,start)=>recordTypePrefix.exec(bytes.toString('utf8',start,Math.min(start+512,bytes.length)))?.[1];
const fail=(message,recoveryAction='settings')=>Object.assign(Error(message),{needsInput:true,recoveryAction});
export const projectPool=(state,id)=>state.workspace?.executionPools?.[id];
export function serialConfiguredPool(state,id){
  const pool=projectPool(state,id);
  if(!pool||!state.workspace?.executionStrategies?.[id])return pool;
  return {...pool,compactionLimit:executionStrategy(state,id).compactionLimit,autoContinue:true};
}
export function serialPool(state,id){
  const lanes=state.workspace?.serialExecution?.[id]?.lanes;
  const settings=serialConfiguredPool(state,id);
  return lanes&&{lanes,compactionLimit:executionStrategy(state,id).compactionLimit,autoContinue:settings?.autoContinue??true};
}
export function executionPools(state){
  return [...Object.values(state.workspace?.executionPools??{}),...Object.values(state.workspace?.serialExecution??{})];
}
const desktopId=project=>Object.hasOwn(project,'desktopProjectId')?project.desktopProjectId:project.projectId;

export function configureExecutionPool(state,input,catalog,identities){
  const project=catalog.projects.find(p=>p.projectId===input.projectId&&p.hostId==='local');
  const old=projectPool(state,input.projectId);
  if(!project||input.confirmed!==true)throw fail('请确认项目执行聊天和工作目录');
  if(state.jobs.some(j=>j.projectId===project.projectId&&j.poolLane&&active.has(j.status))||old?.lanes.some(l=>l.rotation&&!['uncertain','not-applied'].includes(l.rotation.phase)))throw fail('请等待执行和接续回执确认后再调整项目设置');
  const {lanes,capacity,compactionLimit,autoContinue}=input;
  if(!Array.isArray(lanes)||lanes.length>12||!Number.isInteger(capacity)||capacity<1||capacity>12||!Number.isInteger(compactionLimit)||compactionLimit<1||compactionLimit>10||typeof autoContinue!=='boolean')throw fail('请设置有效的并行聊天数和压缩上限');
  const threadIds=lanes.map(l=>l.threadId).filter(Boolean);
  if(new Set(threadIds).size!==threadIds.length)throw fail('请选择不同的执行聊天');
  const booked=new Set();
  const next=lanes.map(({threadId,workspaceId})=>{
    const workspace=catalog.projects.find(p=>p.projectId===workspaceId&&p.hostId==='local'&&p.path);
    const thread=catalog.threads.find(t=>t.id===threadId&&t.kind==='codex'&&t.hostId==='local');
    if(!workspace||threadId&&(!thread||!idPattern.test(threadId)||normalize(thread.cwd)!==normalize(workspace.path)))throw fail('聊天和已在 Codex 注册的工作目录不一致');
    if(!threadId&&(!autoContinue||!desktopId(workspace)||!catalog.defaultModel?.available))throw fail('请授权创建，并确认工作目录与 Codex 默认模型');
    const physical=normalize(fs.realpathSync.native(workspace.path));
    if(booked.has(physical))throw fail('每个工作目录只需绑定一个执行聊天');
    booked.add(physical);
    const previous=old?.lanes.find(l=>l.workspaceId===workspaceId&&l.physical===physical);
    if(previous?.threadId===threadId&&previous.rotation?.phase==='uncertain')throw fail('接续创建结果待核对，请绑定已创建的接续聊天');
    if(previous?.threadId===threadId&&previous.health)return previous;
    const model=thread?.modelRaw||catalog.defaultModel?.modelRaw||'';
    const identity=identities.get(threadId);
    return {id:previous?.id??randomUUID(),workspaceId,path:workspace.path,physical,threadId,model,modelProvider:thread?.modelProvider??catalog.defaultModel?.modelProvider??'',generation:(previous?.generation??0)+1,retired:previous?.retired??[],
      health:identity?{...identity,count:0,sinceEnrollment:true}:null};
  });
  state.workspace.executionPools??={};
  state.workspace.executionPools[project.projectId]={capacity,compactionLimit,autoContinue,lanes:next};
  return state.workspace.executionPools[project.projectId];
}

export function workspaceProof(lane,catalog){
  const project=catalog.projects.find(p=>p.projectId===lane.workspaceId&&p.hostId==='local');
  if(!project||normalize(project.path)!==normalize(lane.path)||normalize(fs.realpathSync.native(lane.path))!==lane.physical)throw fail('工作目录已变化，需核对项目设置');
  return project;
}

export function enrolledSession(reader,threadId,cwd,{fresh=false}={}){
  try{
    const id=reader.identity(threadId);
    if(!id||id.archived||normalize(id.cwd)!==normalize(cwd))return null;
    const stat=fs.statSync(id.file);
    if(!fresh&&stat.size){
      const fd=fs.openSync(id.file,'r'),byte=Buffer.alloc(1);
      try{if(fs.readSync(fd,byte,0,1,stat.size-1)!==1||byte[0]!==10)return null;}finally{fs.closeSync(fd);}
    }
    return {file:id.file,fileId:`${stat.dev}:${stat.ino}`,offset:fresh?0:stat.size};
  }catch{return null;}
}

// A persisted compacted checkpoint is counted once, even when the same
// compaction also emits a legacy event. Never ingest transcripts into state.
export async function readCompactionProgress(reader,lane){
  const cursor=lane.health;
  const current=enrolledSession(reader,lane.threadId,lane.path);
  if(!current||!cursor||current.file!==cursor.file||current.fileId!==cursor.fileId||current.offset<cursor.offset)return {ready:false,reason:'压缩状态待核对'};
  if(current.offset===cursor.offset)return {ready:true,health:cursor};
  let file;
  try{
    file=await fs.promises.open(current.file,'r');
    const stat=await file.stat();
    if(`${stat.dev}:${stat.ino}`!==current.fileId||stat.size<current.offset)return {ready:false,reason:'压缩状态待核对'};
    const buffer=Buffer.alloc(Math.min(maxRead,current.offset-cursor.offset));
    let offset=cursor.offset,count=cursor.count,recordType=cursor.recordType;
    // Drain the snapshot in this scheduling pass while yielding between disk reads.
    while(offset<current.offset){
      const {bytesRead}=await file.read(buffer,0,Math.min(buffer.length,current.offset-offset),offset);
      const bytes=buffer.subarray(0,bytesRead);
      let start=0;
      for(let end=bytes.indexOf(10);end>=0;end=bytes.indexOf(10,start)){
        if(end>start||recordType){
          const type=recordType??recordTypeOf(bytes.subarray(0,end),start)??JSON.parse(bytes.toString('utf8',start,end)).type;
          if(type==='compacted')count++;
        }
        start=end+1;recordType=undefined;
      }
      // Continue large image or tool records without buffering their payloads.
      if(start<bytes.length){
        recordType??=recordTypeOf(bytes,start);
        if(recordType)start=bytes.length;
      }
      if(!start)return {ready:false,reason:'压缩状态待核对'};
      offset+=start;
    }
    const latest=fs.statSync(current.file);
    if(`${latest.dev}:${latest.ino}`!==current.fileId||latest.size<offset||recordType)return {ready:false,reason:'压缩状态待核对'};
    const health={...cursor,offset,count};
    delete health.recordType;
    return {ready:latest.size===offset,health,reason:'聊天日志正在更新，等待核对压缩状态'};
  }catch{return {ready:false,reason:'压缩状态待核对'};}
  finally{await file?.close();}
}

export function checkpointFor(state,task,lane){
  const wanted=new Set(task.dependsOn??[]);
  const selected=[...state.jobs].reverse().filter(j=>j.status==='completed'&&j.turnId&&(wanted.has(j.taskId)||j.poolLane===lane.id&&j.threadId!==lane.threadId)).slice(0,6);
  return selected.map(j=>({taskId:j.taskId,title:j.taskTitle,threadId:j.threadId,turnId:j.turnId,workspace:executionPath(j),commit:j.resultCommit,result:String(j.finalResult??j.result??'').slice(-2400)}));
}

function git(cwd,args){
  return execFileSync('git',['-C',cwd,...args],{windowsHide:true,timeout:2200,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
}
export function workspaceCommit(cwd){try{return git(cwd,['rev-parse','--verify','HEAD']);}catch{return undefined;}}
export function isProjectWorktree(projectPath,workspacePath){
  try{
    const real=location=>normalize(fs.realpathSync.native(location));
    const gitDir=cwd=>real(git(cwd,['rev-parse','--absolute-git-dir']));
    const commonDir=cwd=>real(git(cwd,['rev-parse','--path-format=absolute','--git-common-dir']));
    const common=commonDir(projectPath),directory=gitDir(workspacePath);
    return directory!==common&&directory!==gitDir(projectPath)&&commonDir(workspacePath)===common;
  }catch{return false;}
}
export function verifyPoolInputs(task,lane,dependencies){
  const refs=task.execution?.inputRefs??[];
  const outside=dependencies.filter(j=>normalize(executionPath(j))!==normalize(lane.path));
  if(outside.length){
    if(task.execution?.integrateInputs){
      if(outside.some(j=>!j.resultCommit||workspaceCommit(executionPath(j))!==j.resultCommit))return '集成前需要核对前置工作区中的提交';
    }else if(outside.some(j=>!j.resultCommit||!refs.includes(j.resultCommit)))return '前置产物在另一个工作区，请使用原工作区或安排集成卡';
  }
  for(const ref of refs){
    if(ref.startsWith('file:')){
      try{
        const full=normalize(fs.realpathSync.native(path.resolve(lane.path,ref.slice(5))));
        if(!full.startsWith(lane.physical+'\\'))return '前置文件不在目标工作区内';
      }catch{return '等待前置文件 '+ref.slice(5);}
    }else try{git(lane.path,['merge-base','--is-ancestor',ref,'HEAD']);}
    catch{return '等待目标工作区集成提交 '+ref.slice(0,12);}
  }
  return '';
}
export function poolCandidates(state,task,plan,pool,catalog){
  const jobs=state.jobs.filter(j=>active.has(j.status));
  if(jobs.filter(j=>j.projectId===task.projectId&&j.poolLane).length>=pool.capacity)return {reason:'等待项目执行聊天空闲'};
  const fixed=task.pendingContinuation?.threadId||(task.execution?.mode==='fixed'?task.execution.threadId:'');
  const dependencies=(task.dependsOn??[]).map(id=>state.tasks.find(t=>t.id===id)).map(t=>state.jobs.find(j=>j.id===t?.currentJobId&&j.status==='completed'&&j.workspacePath)).filter(Boolean);
  const candidates=[],reasons=[];
  for(const lane of pool.lanes){
    if(fixed&&fixed!==lane.threadId)continue;
    const inputReason=verifyPoolInputs(task,lane,dependencies);
    if(inputReason){reasons.push(inputReason);continue;}
    const virtual={...task,taskId:task.id,workspacePath:lane.path,poolLane:lane.id,threadId:lane.threadId,allowParallel:plan.maxConcurrent!==1&&task.execution?.parallel!==false,resourceKey:task.execution?.resourceKey};
    const source=state.workspace?.mappings?.[task.projectId]?.sourcePath;
    if(source)virtual.sourcePath=source;
    const conflict=jobs.map(j=>parallelConflict(virtual,{...j,...(state.workspace?.mappings?.[j.projectId]?.sourcePath?{sourcePath:state.workspace.mappings[j.projectId].sourcePath}:{})},state.tasks)).find(Boolean);
    if(conflict){reasons.push(conflict);continue;}
    const thread=catalog.threads.find(t=>t.id===lane.threadId);
    if(thread&&busy(thread.status)&&!thread.activityUnknown){reasons.push('等待目标聊天结束');continue;}
    const affinity=state.jobs.findLast(j=>j.poolLane===lane.id&&j.projectId===task.projectId&&j.status==='completed');
    const owner=affinity&&state.tasks.find(t=>t.id===affinity.taskId);
    candidates.push({lane,score:!lane.threadId?-1:owner?.sectionId&&owner.sectionId===task.sectionId?2:owner?.boardGroupId&&owner.boardGroupId===task.boardGroupId?1:0});
  }
  if(!pool.lanes.length)return {reason:'请在项目设置关联执行聊天'};
  if(fixed&&!pool.lanes.some(l=>l.threadId===fixed))return {reason:pool.lanes.some(l=>l.retired?.includes(fixed))?'所指定的聊天已达到压缩上限，请选择接续聊天':'请在项目设置关联指定聊天和工作目录'};
  return {candidates:candidates.sort((a,b)=>b.score-a.score).map(c=>c.lane),reason:reasons[0]??'等待项目执行聊天空闲'};
}

export class ProjectExecution {
  constructor({state,catalog,mutate,read,create,reader,refresh,blocked,verifyBootstrap,describeThread}){
    Object.assign(this,{state,catalog,mutate,read,create,reader,refresh,blocked,verifyBootstrap,describeThread});
  }
  async configure(input,defaultModel){
    const catalog={...this.catalog(),defaultModel},identities=new Map();
    for(const lane of Array.isArray(input.lanes)?input.lanes.slice(0,12):[]){
      const workspace=catalog.projects.find(p=>p.projectId===lane.workspaceId);
      if(workspace)identities.set(lane.threadId,enrolledSession(this.reader,lane.threadId,workspace.path));
    }
    return this.mutate(state=>configureExecutionPool(state,input,catalog,identities));
  }
  async resolve(task,plan){
    const state=this.state(),pool=projectPool(state,task.projectId);
    const {candidates=[],reason}=poolCandidates(state,task,plan,pool,this.catalog());
    if(!candidates.length)return {reason};
    let waiting;
    for(const lane of candidates){
      const result=await this.resolveLane(task,lane,projectPool,{
        allowRotation:!task.pendingContinuation&&task.execution?.mode!=='fixed'
      });
      if(result.thread)return result;
      waiting=result.reason;
    }
    return {reason:waiting??reason};
  }
  async trackSerial(project,thread){
    const projectId=project.projectId,pool=projectPool(this.state(),projectId);
    const configured=pool?.lanes.find(l=>l.threadId===thread.id&&normalize(l.path)===normalize(project.path));
    if(configured)return {lane:configured,getPool:serialConfiguredPool};
    const tracked=serialPool(this.state(),projectId)?.lanes[0];
    if(tracked?.threadId===thread.id&&(tracked.health||tracked.rotation))return {lane:tracked,getPool:serialPool};
    const identity=enrolledSession(this.reader,thread.id,project.path,{fresh:true});
    if(tracked?.threadId===thread.id&&!identity)return {lane:tracked,getPool:serialPool};
    const physical=normalize(fs.realpathSync.native(project.path));
    const lane=await this.mutate(state=>{
      const prior=serialPool(state,projectId)?.lanes[0];
      if(prior?.rotation||prior?.threadId===thread.id&&prior.health)return prior;
      const lane={id:prior?.id??randomUUID(),workspaceId:projectId,path:project.path,physical,threadId:thread.id,model:thread.modelRaw??'',modelProvider:thread.modelProvider??'',
        generation:(prior?.generation??0)+(prior?.threadId===thread.id?0:1),retired:prior?.retired??[],health:identity?{...identity,count:0,sinceEnrollment:false}:null};
      state.workspace.serialExecution??={};state.workspace.serialExecution[projectId]={lanes:[lane]};
      return lane;
    });
    return {lane,getPool:serialPool};
  }
  async resolveLane(task,lane,getPool,{allowRotation=true,target,beforeRotation,liveThreads}={}){
    workspaceProof(lane,this.catalog());
    if(lane.rotation){
      const restored=await this.finishRotation(task.projectId,lane,getPool,liveThreads);
      return {reason:restored?'聊天已接续，正在重新安排':'接续聊天回执待核对'};
    }
    if(!lane.threadId){await this.rotate(task.projectId,lane,getPool);return {reason:'正在建立项目执行聊天'};}
    target??=await this.read(lane.threadId,lane.path);
    if(target?.id!==lane.threadId||target.kind!=='codex'||target.hostId!=='local'||normalize(target.cwd)!==normalize(lane.path))return {reason:'执行聊天归属待核对'};
    const status=liveThreadStatus(target);
    if(busy(status))return {reason:'等待目标聊天当前轮次结束'};
    if(!['idle','notLoaded'].includes(status)||target.activityUnknown===true)return {reason:'等待 Codex 确认目标聊天空闲'};
    const progress=await readCompactionProgress(this.reader,lane);
    if(progress.health&&progress.health!==lane.health)await this.mutate(draft=>{
      const live=getPool(draft,task.projectId)?.lanes.find(l=>l.id===lane.id);
      if(live?.threadId===lane.threadId&&live.health?.offset===lane.health?.offset)live.health=progress.health;
    });
    if(!progress.ready)return {reason:progress.reason};
    const pool=getPool(this.state(),task.projectId);
    if(!pool)return {reason:'执行聊天配置已变化，正在重新安排'};
    if(!(pool.compactionLimit===0&&!allowRotation)&&progress.health.count>=pool.compactionLimit){
      if(!allowRotation||!pool.autoContinue)return {reason:'聊天已达压缩上限，请确认接续聊天'};
      // Confirm the original chat is still idle at the rotation boundary.
      const current=await this.read(lane.threadId,lane.path);
      if(current?.id!==lane.threadId||current.kind!=='codex'||current.hostId!=='local'||normalize(current.cwd)!==normalize(lane.path)||current.activityUnknown===true||!['idle','notLoaded'].includes(liveThreadStatus(current)))return {reason:'等待目标聊天当前轮次结束'};
      if(beforeRotation&&!await beforeRotation())return {reason:'等待项目当前轮次结束'};
      await this.rotate(task.projectId,lane,getPool);return {reason:'正在接续执行聊天'};
    }
    return {thread:{...target,status},lane,checkpoint:checkpointFor(this.state(),task,lane),getPool};
  }
  async rotate(projectId,lane,getPool=projectPool){
    const workspace=workspaceProof(lane,this.catalog());
    const model=lane.model;
    if(!desktopId(workspace)||!model)throw fail('当前工作目录或模型未核对，请在项目设置绑定接续聊天');
    const token=randomUUID(),title=`${workspace.label} · 执行接续 ${token.slice(0,8)}`;
    const reserved=await this.mutate(draft=>{
      const current=getPool(draft,projectId),live=current?.lanes.find(l=>l.id===lane.id);
      if(!current?.autoContinue||!live||live.threadId!==lane.threadId||live.rotation||live.threadId&&!(live.health?.count>=current.compactionLimit)||maintenanceWaiting(draft)||this.blocked()||draft.jobs.some(j=>j.threadId===lane.threadId&&active.has(j.status)))return false;
      live.rotation={token,title,phase:'creating',startedAt:Date.now()};
      return true;
    });
    if(!reserved)return;
    let receipt;
    try{receipt=await this.create({title,target:{type:'project',projectId:desktopId(workspace),environment:{type:'local'}},model,prompt:'这是已授权的项目执行接续聊天。确认就绪即可，等待派板发送第一张业务任务卡。\n接续标识 '+token});}
    catch(error){await this.setRotation(projectId,lane,token,{phase:error.notApplied===true?'not-applied':'uncertain'},getPool);return;}
    await this.setRotation(projectId,lane,token,{phase:'pending',threadId:receipt.threadId,clientThreadId:receipt.clientThreadId},getPool);
    await this.refresh({force:true,threadId:receipt.threadId});
  }
  async setRotation(projectId,lane,token,patch,getPool=projectPool){
    await this.mutate(draft=>{
      const live=getPool(draft,projectId)?.lanes.find(l=>l.id===lane.id);
      if(live?.rotation?.token===token)Object.assign(live.rotation,patch);
    });
  }
  async finishRotation(projectId,lane,getPool=projectPool,threads=this.catalog().threads){
    const intent=lane.rotation;
    if(intent.phase==='not-applied')return false;
    const known=threads.filter(t=>(t.id===intent.threadId||(!intent.threadId&&t.title===intent.title))&&t.kind==='codex'&&t.hostId==='local'&&normalize(t.cwd)===normalize(lane.path));
    if(known.length!==1)return false;
    const thread=this.describeThread?.(known[0])??known[0];
    if(thread.modelRaw!==lane.model||lane.modelProvider&&thread.modelProvider!==lane.modelProvider)return false;
    if(!intent.threadId&&!await this.verifyBootstrap(thread.id,intent.token))return false;
    const session=enrolledSession(this.reader,thread.id,lane.path,{fresh:true});
    if(!session)return false;
    return this.mutate(draft=>{
      const live=getPool(draft,projectId)?.lanes.find(l=>l.id===lane.id);
      if(live?.rotation?.token!==intent.token)return false;
      if(live.threadId)live.retired=[...(live.retired??[]),live.threadId].slice(-40);
      Object.assign(live,{threadId:thread.id,generation:live.generation+(live.threadId?1:0),health:{...session,count:0,sinceEnrollment:false}});
      delete live.rotation;return true;
    });
  }
}

export function projectPoolView(state){
  return Object.fromEntries(Object.entries(state.workspace?.executionPools??{}).map(([id,pool])=>[id,{capacity:pool.capacity,compactionLimit:pool.compactionLimit,autoContinue:pool.autoContinue,lanes:pool.lanes.map(l=>({id:l.id,workspaceId:l.workspaceId,path:l.path,threadId:l.threadId,generation:l.generation,count:l.health?.count,sinceEnrollment:l.health?.sinceEnrollment,rotation:l.rotation?.phase}))}]));
}
