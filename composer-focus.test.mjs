import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {access,mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {projectSyncRunner} from './public/workflow-init.js';
import {createPanel} from './server.mjs';
import {directSyncPrompt,isDirectSyncText,projectSyncDraftText} from './project-sync-direct.mjs';

test('Pending Windows editor focus is awaited without accepting a different editor or draft', {skip:process.platform!=='win32'},()=>{
  const testScript=fileURLToPath(new URL('./test-support/composer-focus-regression.ps1',import.meta.url));
  const output=execFileSync('pwsh.exe',['-NoProfile','-NonInteractive','-File',testScript],{encoding:'utf8',windowsHide:true,timeout:15000});
  assert.match(output,/composer-focus cases=8 passed/);
});

test('Desktop composer verifies focus before navigation, clipboard changes and paste',async()=>{
  const script=await readFile(new URL('./scripts/fill-composer.ps1',import.meta.url),'utf8');
  const flow=script.slice(script.indexOf('$composer=Focus-Composer $target $beforeText'));
  assert.match(flow,/\$beforeText\.Length -gt 0[\s\S]*?Test-ComposerFocus \$composer[\s\S]*?Chord\(0x11,0x23\)[\s\S]*?Clipboard\]::SetText/);
  assert.match(flow,/Test-ComposerFocus \$composer[^\r\n]*\r?\n\s*if\(\[ComposerNative\]::GetClipboardSequenceNumber\(\) -ne \$clipboardSequence\)[^\r\n]*\r?\n\s*# Paste only[^\r\n]*\r?\n[^\r\n]*\$result\.retrySafe=\$false[^\r\n]*\r?\n\s*\[ComposerNative\]::Chord\(0x11,0x56\)/);
});

test('Project sync shortcut fills the current draft while the chat is active, without dispatch or a sync receipt',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'paiban-sync-draft-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const project={projectId:'project',path:root,label:'Fixture',hostId:'local'};
  const thread={id:'fixture-chat',title:'Fixture Chat',cwd:root,kind:'codex',hostId:'local',status:'active'};
  const fills=[],unexpected=[],requests=[];
  const panel=await createPanel({root,port:0,autostart:false,inspectRepository:async()=>null,
    sessionReader:{models:()=>({entries:{},error:''})},
    makeBridge:()=>({connect:async()=>{},close:async()=>{},call:async name=>{
      if(name==='list_projects')return {projects:[project]};
      if(name==='list_threads')return {threads:[thread]};
      unexpected.push(name);throw Error('Unexpected bridge call '+name);
    }}),fillComposer:async input=>{fills.push(input);return {status:'filled',text:'filled',attachmentsAdded:[]};}});
  try{
    await panel.refresh();
    const before=await (await fetch(panel.origin+'/api/state')).json();
    assert.equal(before.service.projectSyncDraftSupported,true);
    const headers={'Content-Type':'application/json','X-Panel-Token':before.token};
    const send=(route,body,session)=>fetch(panel.origin+'/api/'+route,{method:'POST',headers:{...headers,...(session?{'X-Leix-Native-Session':session}:{})},body:JSON.stringify(body)});
    const session=await (await send('native/session',{mode:'thread',threadId:thread.id})).json();
    assert.ok(session.capability);
    const workflow=projectSyncRunner({post:async(route,body)=>{
      requests.push({route,body});
      const response=await send(route,body,session.capability);assert.equal(response.status,200);return response.json();
    }});
    before.service.projectSyncSending={queued:[{projectId:project.projectId,threadId:thread.id}]};
    const address=panel.origin+'/?projectId='+project.projectId+'&threadId='+thread.id;
    assert.equal((await workflow(before,project.projectId,address)).status,'filled');
    assert.equal(requests.length,1);assert.equal(requests[0].route,'projects/sync-composer');
    assert.equal(fills.length,1);assert.equal(fills[0].threadId,thread.id);assert.equal(fills[0].submit,undefined);
    assert.equal(fills[0].description,projectSyncDraftText(project));
    assert.ok(fills[0].description.length<100);
    assert.doesNotMatch(fills[0].description,/LEIX 同步回执标识|project-sync-native-/);
    assert.deepEqual(fills[0].files,[]);
    const wrongTarget=await send(requests[0].route,{...requests[0].body,threadId:'different-chat'},session.capability);
    assert.equal(wrongTarget.status,409);assert.equal(fills.length,1);
    const after=await (await fetch(panel.origin+'/api/state')).json();
    assert.deepEqual(after.tasks,before.tasks);assert.deepEqual(after.jobs,before.jobs);
    await assert.rejects(access(path.join(root,'data','project-sync-receipts.jsonl')),{code:'ENOENT'});
    assert.deepEqual(unexpected,[]);
  }finally{await panel.close();}
});

test('Short sync drafts preserve explicit source bindings and stay out of task capture',()=>{
  const project={path:path.resolve('entry'),sourcePath:path.resolve('separate-source')};
  const normal=projectSyncDraftText({path:project.path}),linked=projectSyncDraftText(project);
  assert.equal(linked,normal+'\n源码目录为 '+project.sourcePath);
  assert.equal(projectSyncDraftText({...project,sourcePath:project.path}),normal);
  assert.ok(isDirectSyncText(normal)&&isDirectSyncText(linked)&&isDirectSyncText(directSyncPrompt));
  assert.equal(isDirectSyncText(linked+'\n另加一条开发任务'),false);
});
