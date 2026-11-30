import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {safeLocalPath} from './maintenance-policy.mjs';
import {isLocalBuild} from './installed-local-build.mjs';

const execute=promisify(execFile);

export function installedWindowsStartup(installRoot,programRoot){
  if(process.platform!=='win32'||!path.isAbsolute(installRoot??''))return null;
  const relative=path.relative(installRoot,programRoot);
  if(!/^(?:versions[\\/]v\d+\.\d+\.\d+[\\/])?program$/i.test(relative)&&!isLocalBuild(installRoot,programRoot))return null;
  const file=path.join(programRoot,'assets','Paiban.exe');
  if(!fs.existsSync(file))return null;
  let view={enabled:null,error:''},previous=Promise.resolve();
  function run(choice){
    const action=choice===true?'--enable':choice===false?'--disable':'--status';
    const operation=previous.then(async()=>{
      try{
        await execute(safeLocalPath(file),[action],{windowsHide:true,timeout:10000});
        view={enabled:true,error:''};
      }catch(error){
        if(error.code===3)view={enabled:false,error:''};
        else view={enabled:null,error:typeof choice==='boolean'?'未能更改 Windows 启动项。可以稍后在这里重试。':'无法读取 Windows 启动项。'};
      }
      return view;
    });
    previous=operation;
    return operation;
  }
  return {view:()=>view,run};
}
