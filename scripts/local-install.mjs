import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {buildReleasePayload} from './build-release-payload.mjs';
import {safeLocalPath} from '../maintenance-policy.mjs';
import {configuredBackupRoot,localBackupStamp,validateBackupRoot} from '../backup-roots.mjs';
import {installedProgramInventory,verifyInstalledProgram} from '../installed-integrity.mjs';
import {installedReleaseConfig} from '../release-config.mjs';
import {readInstalledDataRoot} from '../installed-paths.mjs';
import {backupInstalledData} from '../installed-migration.mjs';
import {resolveInstalledVersion} from '../installed-version.mjs';
import {acquireDataLock} from '../data-lock.mjs';
import {localBuildDirectory,localBuildMarker,localPackageMarker,resolveLocalBuild} from '../installed-local-build.mjs';
import {writeFresh} from '../migration-files.mjs';

const source=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const startupResolver='scripts/resolve-installed-version.mjs';
const localResolver='installed-local-build.mjs';
const hash=file=>createHash('sha256').update(fs.readFileSync(safeLocalPath(file))).digest('hex');
const same=(left,right)=>fs.existsSync(left)&&hash(left)===hash(right);
const json=(file,value)=>writeFresh(file,JSON.stringify(value,null,2)+'\n');

function runtimeHashes(root){
  const hashes={};
  function walk(directory){
    for(const entry of fs.readdirSync(directory,{withFileTypes:true})){
      const file=path.join(directory,entry.name);
      safeLocalPath(file);
      if(entry.isDirectory())walk(file);
      else if(entry.isFile())hashes[path.relative(root,file).split(path.sep).join('/')]=hash(file);
      else throw Error('安装版运行组件包含非常规文件');
    }
  }
  walk(root);
  return hashes;
}

function command(executable,arguments_){
  execFileSync(executable,arguments_,{cwd:source,stdio:'inherit',windowsHide:true,timeout:240000});
}

function build(installRoot,builds,version,id){
  const destination=path.join(builds,id);
  const compiler=safeLocalPath(path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe'));
  const launcherBinary=path.join(builds,id+'-launcher.exe');
  command(compiler,['/nologo','/target:winexe','/platform:x64','/optimize+','/codepage:65001','/r:System.Web.Extensions.dll',
    '/r:Microsoft.CSharp.dll','/win32icon:'+path.join(source,'assets','paiban.ico'),'/out:'+launcherBinary,
    path.join(source,'scripts','PaibanLauncher.cs')]);
  const nodeBinary=path.join(installRoot,'runtime','node','node.exe');
  const nodeLicense=path.join(installRoot,'runtime','node','LICENSE');
  const powershellRoot=safeLocalPath(path.join(installRoot,'runtime','powershell'),{directory:true});
  const publicKey=installedReleaseConfig(path.join(installRoot,'program')).publicKey;
  buildReleasePayload({source,destination,version,publicKey,nodeBinary,nodeLicense,powershellRoot,launcherBinary,
    runtimeHashes:{node:hash(nodeBinary),nodeLicense:hash(nodeLicense),powershell:runtimeHashes(powershellRoot),launcher:hash(launcherBinary)}});
  command(nodeBinary,['--check',path.join(destination,'program','server.mjs')]);
  command(nodeBinary,['--check',path.join(destination,'program','panel-runner.mjs')]);
  return destination;
}

function installBootstrap(installRoot,builds,backup,id){
  const program=path.join(installRoot,'program');
  if(same(path.join(program,startupResolver),path.join(source,startupResolver))&&
    same(path.join(program,localResolver),path.join(source,localResolver)))return;
  const {version}=verifyInstalledProgram(program);
  const staged=path.join(builds,id+'-bootstrap');
  const original=path.join(installRoot,'program.before-local-switch');
  const saved=path.join(backup,'bootstrap');
  if(fs.existsSync(original))throw Error('上次本机启动器切换未清理，请先核对保留的旧程序');
  fs.cpSync(program,saved,{recursive:true,errorOnExist:true,force:false});
  verifyInstalledProgram(saved);
  fs.cpSync(program,staged,{recursive:true,errorOnExist:true,force:false});
  for(const file of [startupResolver,localResolver])fs.copyFileSync(path.join(source,file),path.join(staged,file));
  fs.writeFileSync(path.join(staged,'program-inventory.json'),JSON.stringify({version:1,productVersion:version,files:installedProgramInventory(staged)})+'\n');
  verifyInstalledProgram(staged);
  fs.renameSync(program,original);
  try{fs.renameSync(staged,program);}
  catch(error){fs.renameSync(original,program);throw error;}
  fs.renameSync(original,path.join(builds,id+'-previous-bootstrap'));
}

async function offline(dataRoot,callback){
  const lease=await acquireDataLock(path.join(dataRoot,'data'));
  try{return await callback(lease);}
  finally{await lease.release();}
}

async function main(){
  const [mode,target,inno,...extra]=process.argv.slice(2);
  if(process.platform!=='win32'||process.arch!=='x64'||!['replace','pack','restore'].includes(mode)||
    extra.length||inno&&mode!=='pack')throw Error('用法：npm run dev:replace | dev:pack | dev:restore -- "派板安装目录"');
  const installRoot=safeLocalPath(target??path.join(process.env.LOCALAPPDATA,'Paiban'),{directory:true});
  const dataRoot=readInstalledDataRoot(installRoot);
  const builds=safeLocalPath(path.join(installRoot,localBuildDirectory),{missing:true,directory:true});
  const program=path.join(installRoot,'program');
  const waitingBootstrap=path.join(installRoot,'program.before-local-switch');
  if(!fs.existsSync(program)&&fs.existsSync(waitingBootstrap)){
    await offline(dataRoot,()=>{
      if(fs.existsSync(program))return;
      verifyInstalledProgram(safeLocalPath(waitingBootstrap,{directory:true}));
      fs.renameSync(waitingBootstrap,program);
    });
  }
  verifyInstalledProgram(program);
  const marker=path.join(installRoot,localBuildMarker);
  if(mode==='restore'&&!fs.existsSync(marker)){console.log('当前安装没有启用本机替换。');return;}
  const id='dev-'+randomUUID();
  const version=JSON.parse(fs.readFileSync(path.join(source,'product-release.json'),'utf8')).version;
  const official=mode!=='pack'?await resolveInstalledVersion({installRoot,dataRoot}):null;
  if(mode!=='restore'){
    fs.mkdirSync(builds,{recursive:true});
    const destination=build(installRoot,builds,version,id);
    if(mode==='pack'){
      const packagedProgram=path.join(destination,'program');
      writeFresh(path.join(packagedProgram,localPackageMarker),'paiban-local-build-v1\n');
      const inventory=path.join(packagedProgram,'program-inventory.json');
      fs.writeFileSync(inventory,JSON.stringify({version:1,productVersion:version,files:installedProgramInventory(packagedProgram)})+'\n');
      verifyInstalledProgram(packagedProgram);
      if(inno)command(safeLocalPath(inno),['/DLocalDevelopment=1','/DPayloadDir='+destination,'/DOutputDir='+destination,
        '/DProductVersion='+version,path.join(source,'scripts','codexkz-installer.iss')]);
      console.log(JSON.stringify({version,package:destination}));
      return;
    }
  }

  await offline(dataRoot,async lease=>{
    const backupRoot=validateBackupRoot(dataRoot,configuredBackupRoot(dataRoot));
    fs.mkdirSync(backupRoot,{recursive:true});
    const backup=path.join(backupRoot,localBackupStamp()+'_本机开发_'+id);
    await backupInstalledData({source:dataRoot,backup,lease,allowUninitialized:true});
    if(fs.existsSync(marker)){
      safeLocalPath(marker);
      fs.copyFileSync(marker,path.join(backup,localBuildMarker),fs.constants.COPYFILE_EXCL);
    }
    if(mode==='restore'){
      const statePath=path.join(dataRoot,'data','state.json');
      if(fs.existsSync(statePath)){
        const schema=JSON.parse(fs.readFileSync(safeLocalPath(statePath),'utf8')).schemaVersion??1;
        const {SCHEMA_VERSION}=await import(pathToFileURL(path.join(official.program,'board.mjs')));
        if(schema>SCHEMA_VERSION)throw Error('当前数据版本高于正式程序；继续使用开发版，已保留备份');
      }
      fs.unlinkSync(marker);
      console.log(JSON.stringify({mode:'official',backup}));
      return;
    }
    installBootstrap(installRoot,builds,backup,id);
    const temporary=path.join(installRoot,id+'.choice');
    json(temporary,{schemaVersion:1,build:id,version});
    fs.renameSync(temporary,marker);
    const active=resolveLocalBuild(installRoot);
    console.log(JSON.stringify({mode:'development',version:active.version,program:active.program,backup}));
  });
}

await main().catch(error=>{console.error(error.message);process.exitCode=1;});
