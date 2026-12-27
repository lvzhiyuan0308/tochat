import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { protectSecret } from '../desktop/src/model-settings.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const home = path.resolve(root, 'data/dsh');
const protectedKey = path.join(home, 'tochat-api.key');
mkdirSync(home, { recursive: true });
if (!existsSync(protectedKey)) {
  writeFileSync(protectedKey, protectSecret(randomBytes(32).toString('hex')), { flag: 'wx' });
}
const localCredentials = path.join(home, '.credentials.yaml');
const existingCredentials = path.join(process.env.USERPROFILE, '.dsh', '.credentials.yaml');
const credentials = existsSync(localCredentials) || !existsSync(existingCredentials) ? localCredentials : existingCredentials;
const serviceDir = path.join(home, 'dsh-web-service');
mkdirSync(serviceDir, { recursive: true });
writeFileSync(path.join(serviceDir, 'service-settings.json'), JSON.stringify({
  port: 31811, bindIp: '127.0.0.1', autoStart: true,
}), { mode: 0o600 });
const dshPackage = path.join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh');
const dsh = path.join(dshPackage, 'lib', 'bin.js');
const mainProfile = path.join(process.env.USERPROFILE, '.dsh', 'profiles', 'web', 'cordis.patch.yml');
const dedicatedProfile = path.join(home, 'profiles', 'web', 'cordis.patch.yml');
const { parseDocument, isMap, isSeq, visit } = createRequire(path.join(dshPackage, 'package.json'))('yaml');

function modelConfig(filename) {
  if (!existsSync(filename)) return;
  const document = parseDocument(readFileSync(filename, 'utf8'));
  if (document.errors.length || !isSeq(document.contents)) throw new Error('无法读取 DSH Web profile 的模型配置');
  const row = document.contents.items.find(item => isMap(item) && item.get('id') === 'llm-pi-ai');
  return row?.get('config', true);
}

function importedModelConfig() {
  // A locally configured provider catalog in the dedicated instance takes precedence.
  if (modelConfig(dedicatedProfile)) return '';
  const providers = modelConfig(mainProfile)?.get?.('providers', true);
  if (!providers) return '';
  if (!isMap(providers)) throw new Error('DSH 供应商配置格式无效');
  // Import plain provider definitions and credential references, without running YAML expressions or importing other plugins.
  visit(providers, {
    Node(_key, node) { if (node.tag) throw new Error('DSH 供应商配置只能导入普通 YAML 数据'); },
    Alias() { throw new Error('DSH 供应商配置不支持 YAML 别名'); },
  });
  const catalog = providers.toJSON();
  console.log('ToChat DSH 已加载 '+Object.keys(catalog).length+' 个自定义供应商');
  return [{id:'llm-pi-ai',config:{providers:catalog}}];
}

const imported = importedModelConfig();
const patches = ['--patch',path.join(root, 'tools/tochat-dsh.patch.yml')];
if (imported) {
  const modelPatch = path.join(home,'imported-models.patch.yml');
  writeFileSync(modelPatch,JSON.stringify(imported,null,2),{mode:0o600});
  patches.push('--patch',modelPatch);
}
const child = spawn(process.execPath, [dsh, 'web', ...patches,
  '--no-open', '--host', '127.0.0.1', '--port', '3081'], {
  cwd: home, stdio: ['inherit','pipe','inherit'], env: { ...process.env, DSH_HOME: home, DSH_PERMISSION_MODE: 'read-only',
    TOCHAT_DSH_KEY: protectSecret(readFileSync(protectedKey, 'utf8'), true), TOCHAT_DSH_CREDENTIALS: credentials },
});
createInterface({input:child.stdout}).on('line',line=>{
  const entry=/^dsh web: (http:\/\/127\.0\.0\.1:3081\/\?token=[A-Za-z0-9_-]+)$/.exec(line.trim());
  if(entry){
    const launcher=path.join(home,'dsh-web.url');
    writeFileSync(launcher,'[InternetShortcut]\r\nURL='+entry[1]+'\r\n',{mode:0o600});
    console.log('ToChat DSH 登录入口已写入 '+launcher);
  }else{
    console.log(line.replace(/([?&]token=)[^\s&#]+/g,'$1[redacted]'));
  }
});
child.once('exit', code => { process.exitCode = code ?? 1; });
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill());
