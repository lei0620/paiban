import fs from 'node:fs';
import path from 'node:path';
import {safeLocalPath} from './maintenance-policy.mjs';
import {verifyInstalledProgram} from './installed-integrity.mjs';

export const localBuildDirectory='local-builds';
export const localBuildMarker='local-build.json';
export const localPackageMarker='.paiban-local-build';
const buildId=/^dev-[a-f0-9-]{36}$/;

export function isLocalBuild(installRoot,programRoot){
  if(!path.isAbsolute(installRoot??''))return false;
  if(programRoot===path.join(installRoot,'program')&&fs.existsSync(path.join(programRoot,localPackageMarker)))return true;
  const [folder,build,program,...extra]=path.relative(installRoot,programRoot).split(path.sep);
  return folder===localBuildDirectory&&buildId.test(build??'')&&program==='program'&&!extra.length;
}

export function resolveLocalBuild(installRoot){
  const marker=path.join(installRoot,localBuildMarker);
  let stat;
  try{stat=fs.lstatSync(marker);}catch(error){if(error.code==='ENOENT')return null;throw error;}
  safeLocalPath(marker);
  if(!stat.isFile()||stat.size>2048)throw Error('本机开发版选择记录无效');
  const choice=JSON.parse(fs.readFileSync(marker,'utf8'));
  if(choice?.schemaVersion!==1||!buildId.test(choice.build??'')||
    Object.keys(choice).sort().join(',')!=='build,schemaVersion,version')throw Error('本机开发版选择记录无效');
  const root=safeLocalPath(path.join(installRoot,localBuildDirectory,choice.build),{directory:true});
  if(!fs.lstatSync(safeLocalPath(path.join(root,'.payload-ready'))).isFile()||
    fs.existsSync(path.join(root,'.payload-incomplete')))throw Error('本机开发版打包未完成');
  const program=safeLocalPath(path.join(root,'program'),{directory:true});
  const {version}=verifyInstalledProgram(program);
  if(version!==choice.version)throw Error('本机开发版版本记录不一致');
  const node=safeLocalPath(path.join(root,'runtime','node','node.exe'));
  const pwsh=safeLocalPath(path.join(root,'runtime','powershell','pwsh.exe'));
  if(!fs.lstatSync(node).isFile()||!fs.lstatSync(pwsh).isFile())throw Error('本机开发版运行组件缺失');
  return {version,slot:choice.build,program,node,pwsh};
}
