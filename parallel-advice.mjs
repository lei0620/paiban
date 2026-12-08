import {createHash} from 'node:crypto';
import path from 'node:path';
import {readAttachmentAsync} from './attachments.mjs';
import {executionEntries,inFlightExecution,serialHead} from './execution-lanes.mjs';
import {scopeConflict} from './execution-scope.mjs';
import {reviewWithCodex} from './codex-review.mjs';

const maxCandidates=16,maxCards=32,maxBody=7000,maxText=6000,maxPayload=65000;
const imageTypes=new Map([['image/png','.png'],['image/jpeg','.jpg'],['image/webp','.webp'],['image/gif','.gif']]);
const textExtension=/^\.(?:txt|md|markdown|csv|tsv|json|jsonl|xml|html?|svg|ya?ml|toml|ini|log|css|mjs|cjs|js|jsx|ts|tsx|py|sql)$/i;
const statuses=new Set(['parallel','unclear','conflict']);

function snapshot(state,projectId){
  const entries=executionEntries(state,projectId);
  if(!entries.length)return null;
  const head=serialHead(state,projectId);
  const tasks=new Map(state.tasks.filter(t=>t.projectId===projectId).map(t=>[t.id,t]));
  const live=state.jobs.filter(job=>job.projectId===projectId&&inFlightExecution.has(job.status));
  const jobs=new Map(live.map(job=>[job.id,job])),taskJobs=new Map();
  for(const job of live)taskJobs.set(job.taskId,[...(taskJobs.get(job.taskId)??[]),job]);
  const cards=new Map();
  function describe(taskId,job){
    const key=job?.id??taskId;
    if(cards.has(key))return key;
    const task=tasks.get(taskId),execution=task?.execution;
    const title=job?.title??task?.title??'';
    const body=[job?.basePrompt??job?.prompt??task?.description??'',job?.feedbackText].filter(Boolean).join('\n\n');
    const attachments=(job?.attachments??task?.attachments??[]).map(file=>{
      const owned=state.attachments?.[file.id];
      return {id:file.id,name:file.name,sha256:file.sha256,type:file.type,size:file.size,owned:owned?.projectId===projectId&&owned.sha256===file.sha256&&owned.name===file.name};
    });
    cards.set(key,{taskId,title:title.slice(0,250),body:body.slice(0,maxBody),bodyTruncated:body.length>maxBody,
      writePaths:job?.writePaths??execution?.writePaths??[],resource:job?.resourceKey??execution?.resourceKey??'',
      uncertain:(!task&&!title&&!body)||job?.status==='uncertain',attachments});
    return key;
  }
  const active=entries.filter(({node})=>!node.jobId||jobs.has(node.jobId));
  const neverWait=new Set(live.map(job=>describe(job.taskId,job)));
  for(const {node} of active){
    if(node===head||node.executionLane==='parallel')neverWait.add(describe(node.taskId,jobs.get(node.jobId)??taskJobs.get(node.taskId)?.at(-1)));
  }
  for(const task of tasks.values())if(task.initialDispatch&&!taskJobs.has(task.id))neverWait.add(describe(task.id));
  const serial=active.filter(({node})=>node.executionLane==='serial').sort((a,b)=>a.node.queueOrder-b.node.queueOrder);
  const prior=new Set(neverWait),comparisons=[],needed=new Set();
  let limited=false;
  for(const {node,plan} of serial){
    const task=tasks.get(node.taskId),job=jobs.get(node.jobId)??taskJobs.get(node.taskId)?.at(-1);
    const own=describe(node.taskId,job);
    const peers=[...prior].filter(key=>cards.get(key).taskId!==node.taskId);
    const movable=plan.status==='active'&&node!==head&&task&&!task.archivedAt&&!task.initialDispatch&&!node.recovery?.requiresInput
      &&(taskJobs.get(node.taskId)??[]).every(row=>row.status==='queued'&&!row.sentAt&&!row.turnId&&!row.receipt);
    if(movable&&peers.length){
      const next=new Set([...needed,own,...peers]);
      if(comparisons.length>=maxCandidates||next.size>maxCards){limited=true;break;}
      comparisons.push({taskId:task.id,own,peers});
      for(const key of next)needed.add(key);
    }
    prior.add(own);
  }
  return comparisons.length?{cards:Object.fromEntries([...needed].map(key=>[key,cards.get(key)])),comparisons,limited}:limited?{limited}:null;
}

function decodeText(bytes){
  if(bytes[0]===0xff&&bytes[1]===0xfe)return new TextDecoder('utf-16le',{fatal:true}).decode(bytes);
  if(bytes[0]===0xfe&&bytes[1]===0xff)return new TextDecoder('utf-16be',{fatal:true}).decode(bytes);
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if(text.includes('\0'))throw Error('Invalid text attachment');
  return text;
}

async function reviewInput(root,current){
  const images=[],cache=new Map();
  let imageBytes=0,characters=0;
  const attachment=async file=>{
    if(cache.has(file.id))return cache.get(file.id);
    const result={name:file.name,status:'unavailable'};
    cache.set(file.id,result);
    const ext=imageTypes.get(file.type),isText=textExtension.test(path.extname(file.name??''));
    if(!ext&&!isText){result.status='unsupported';return result;}
    if(!file.owned)return result;
    if(ext?(images.length>=8||imageBytes+file.size>16*1024*1024):(file.size>96*1024||characters>=maxPayload)){
      result.status='limit';return result;
    }
    try{
      const bytes=await readAttachmentAsync(root,file);
      if(ext){
        const name='image-'+(images.length+1)+ext;
        images.push({name,bytes});imageBytes+=bytes.length;
        Object.assign(result,{status:'image',image:name});
      }else{
        const text=decodeText(bytes),length=Math.max(0,Math.min(maxText,maxPayload-characters));
        result.content=text.slice(0,length);characters+=result.content.length;
        result.status=text.length>length?'partial':'text';
      }
    }catch{}
    return result;
  };
  const rows=Object.entries(current.cards);
  const cards=Object.fromEntries(rows.map(([key,{attachments,body,...info}])=>{
    const length=Math.max(0,Math.min(body.length,maxPayload-characters));characters+=length;
    return [key,{...info,body:body.slice(0,length),bodyTruncated:info.bodyTruncated||length<body.length,attachments:[]}];
  }));
  for(const [key,card] of rows){
    for(const file of card.attachments)cards[key].attachments.push(await attachment(file));
  }
  return {data:{cards,comparisons:current.comparisons},images};
}

function evidenceIssue({own,peers},cards){
  const card=cards[own],others=peers.map(key=>cards[key]);
  if(others.some(peer=>peer.uncertain))return {decision:'unclear',reason:'有其他任务的执行状态待确认，暂时无法判断是否适合并行。'};
  if(others.some(peer=>card.resource&&card.resource.trim().toLowerCase()===peer.resource.trim().toLowerCase()||card.writePaths.length&&peer.writePaths.length&&scopeConflict(card.writePaths,peer.writePaths)))
    return {decision:'conflict',reason:'与队列中其他任务的已声明写入范围或共享资源重叠。'};
  if([card,...others].some(row=>row.bodyTruncated||row.attachments.some(file=>!['text','image'].includes(file.status))))
    return {decision:'unclear',reason:'部分正文或附件未能完整读取，暂时无法排除冲突。'};
  return null;
}

function resultFor(data,output){
  if(!Array.isArray(output?.assessments))throw Error('Invalid review output');
  const results=new Map(),duplicates=new Set(),expected=new Map(data.comparisons.map(row=>[row.taskId,row]));
  for(const row of output.assessments){
    if(!expected.has(row?.taskId)||!statuses.has(row.decision)||typeof row.reason!=='string'||!row.reason.trim())continue;
    if(results.has(row.taskId))duplicates.add(row.taskId);
    const issue=evidenceIssue(expected.get(row.taskId),data.cards);
    results.set(row.taskId,issue&&row.decision==='parallel'?issue:{decision:row.decision,reason:row.reason.trim().slice(0,140)});
  }
  for(const id of duplicates)results.delete(id);
  if(!results.size)throw Error('Missing review output');
  return {results:Object.fromEntries(results),status:results.size===expected.size?'ready':'partial'};
}

export class ParallelReview{
  #projects=new Map(); #running; #closed=false;
  constructor(root,review=reviewWithCodex){this.root=root;this.review=review;}
  apply(state,projectId,page){
    if(this.#closed)return page;
    const current=snapshot(state,projectId);
    if(!current){this.#projects.delete(projectId);return page;}
    if(!current.comparisons)return {...page,parallelReview:{status:'partial'}};
    const signature=createHash('sha256').update(JSON.stringify(current)).digest('base64url');
    const cached=this.#projects.get(projectId);
    if(cached?.signature===signature&&(cached.status!=='unavailable'||Date.now()<cached.retryAt)){
      return {...page,parallelReview:{status:cached.status==='ready'&&current.limited?'partial':cached.status,results:cached.results}};
    }
    if(!this.#running)this.#start(projectId,signature,current);
    return {...page,parallelReview:{status:'checking'}};
  }
  #start(projectId,signature,current){
    const controller=new AbortController(),entry={signature,status:'checking'};
    this.#running=controller;
    this.#projects.delete(projectId);
    if(this.#projects.size>=24)this.#projects.delete(this.#projects.keys().next().value);
    this.#projects.set(projectId,entry);
    const timer=setTimeout(()=>controller.abort(),60000);timer.unref();
    void new Promise(resolve=>setImmediate(resolve)).then(async()=>{
      if(controller.signal.aborted)throw Error('Review canceled');
      const {data,images}=await reviewInput(this.root,current);
      const output=await this.review({data,images,signal:controller.signal});
      if(controller.signal.aborted)throw Error('Review canceled');
      Object.assign(entry,resultFor(data,output));
    }).catch(()=>{entry.status='unavailable';entry.retryAt=Date.now()+90000;})
      .finally(()=>{clearTimeout(timer);this.#running=undefined;});
  }
  close(){this.#closed=true;this.#running?.abort();this.#projects.clear();}
}
