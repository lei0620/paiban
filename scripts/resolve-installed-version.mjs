import {resolveInstalledVersion} from '../installed-version.mjs';
import {resolveLocalBuild} from '../installed-local-build.mjs';
const [installRoot,dataRoot,...extra]=process.argv.slice(2);
if(!installRoot||!dataRoot||extra.length)throw Error('需要安装目录和数据目录');
const official=await resolveInstalledVersion({installRoot,dataRoot});
console.log(JSON.stringify(resolveLocalBuild(installRoot)??official));
