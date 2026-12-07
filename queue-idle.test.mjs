import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {queuedThreadReason} from './core.mjs';
import {LocalSessionReader,readThreadForQueue,maxRecentReadBytes} from './local-session.mjs';

const thread={id:'06666666-6666-4666-8666-666666666666',cwd:os.tmpdir(),kind:'codex',hostId:'local',status:'active',activityUnknown:true};
const job={threadId:thread.id,path:thread.cwd};
const row=(type,payload)=>JSON.stringify({timestamp:'2026-12-07T08:28:09Z',type,payload})+'\n';
const event=(type,turn_id)=>row('event_msg',{type,turn_id});
const complete=event('task_complete','long-turn');

function longTurn(t){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'paiban-queue-idle-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const file=path.join(directory,'session.jsonl');
  fs.writeFileSync(file,row('session_meta',{id:thread.id,cwd:thread.cwd})+event('task_started','long-turn'));
  fs.truncateSync(file,maxRecentReadBytes+1024);
  fs.appendFileSync(file,'\n'+complete);
  const reader=new LocalSessionReader({directory});
  reader.identity=()=>({file,cwd:thread.cwd});
  reader.activeFile=()=>file;
  return {read:()=>reader.readRecent(thread,{limit:3}),append:line=>fs.appendFileSync(file,line)};
}

test('a long chat uses live idle status before reading its bounded dispatch baseline',async t=>{
  const {read}=longTurn(t);
  const page=read();
  let checked=false;
  const bridge={call:async(name,args)=>{
    assert.equal(name,'list_threads');
    assert.deepEqual(args,{mode:'history',source:'codex',limit:50});
    checked=true;
    return {threads:[{...thread,status:'idle'}]};
  }};
  assert.equal(page.terminalWindowVerified,false);
  assert.equal(page.partialTerminalWindow,true);
  assert.match(queuedThreadReason(job,page),/等待原对话空闲/);
  const confirmed=await readThreadForQueue(bridge,job,()=>{
    assert.equal(checked,true);
    return read();
  });
  assert.equal(queuedThreadReason(job,confirmed),'');
  assert.equal(confirmed.turns[0].id,'long-turn');
});

test('active chats stay queued without reading old turns',async ()=>{
  const idle={...thread,status:'idle'};
  for(const threads of [[thread],[{...idle,status:{type:'idle',activeFlags:['waitingForApproval']}}]]){
    const confirmed=await readThreadForQueue({call:async()=>({threads})},job,()=>assert.fail('unexpected transcript read'));
    assert.match(queuedThreadReason(job,confirmed),/等待原对话空闲/);
  }
});

test('a long chat with missing or mismatched live metadata cannot dispatch from local history alone',async t=>{
  const {read}=longTurn(t);
  const idle={...thread,status:'idle'};
  for(const threads of [[],[{...idle,hostId:'remote'}],[{...idle,cwd:path.join(os.tmpdir(),'another-project')}]]){
    await assert.rejects(readThreadForQueue({call:async()=>({threads})},job,read),/暂未从 Codex 确认/);
  }
  const desktopRead={thread:idle,turns:[{id:'desktop-turn',status:'completed'}]};
  assert.equal(await readThreadForQueue({call:async()=>({threads:[]})},job,()=>desktopRead),desktopRead);
});

test('a newer active turn blocks dispatch even when the desktop metadata just reported idle',async t=>{
  const {read,append}=longTurn(t);
  const bridge={call:async()=>{
    append(event('task_started','new-turn'));
    return {threads:[{...thread,status:'idle'}]};
  }};
  await assert.rejects(readThreadForQueue(bridge,job,read),/最新轮次边界暂未确认/);
});

test('an idle snapshot still requires an unambiguous dispatch baseline',async t=>{
  const {read,append}=longTurn(t);
  const bridge={call:async()=>({threads:[{...thread,status:'idle'}]})};
  append(event('turn_aborted','long-turn'));
  const ambiguous=read();
  assert.equal(ambiguous.partialTerminalWindow,false);
  await assert.rejects(readThreadForQueue(bridge,job,read),/最新轮次边界暂未确认/);
});
