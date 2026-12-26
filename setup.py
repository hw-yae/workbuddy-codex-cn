"""Windows installer for the WorkBuddy CN provider. Uses only the Python standard library."""
import sys
if sys.version_info < (3, 11) or sys.platform != 'win32':
    raise SystemExit('Please use Python 3.11+ on Windows.')
import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
import tomllib

SOURCE = Path(__file__).resolve().parent
HOME = Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex').resolve()
LOCAL = Path(os.environ['LOCALAPPDATA']).resolve()
APP = LOCAL/'CodexWorkBuddyCN'
CONFIG = HOME/'config.toml'
VERSION = '1.0.0'
PLUGIN = 'wb-cn@workbuddy-cn'
CACHE = HOME/'plugins/cache/workbuddy-cn/wb-cn'/VERSION
BEGIN = '# --- WorkBuddy CN managed section (start) ---'
END = '# --- WorkBuddy CN managed section (end) ---'
TABLES = (('plugins', PLUGIN), ('marketplaces','workbuddy-cn'), ('model_providers','workbuddy_cn'))
PORT = 10100
FILES = (
    'LICENSE','NOTICE.md','package.json','.agents/plugins/marketplace.json','bin/login.js','bin/wb-bridge.js','bin/new_chat.pyw',
    'src/codex-config.js','src/constants.js','src/credentials.js','src/local.js','src/responses.js','src/upstream.js',
    'src/panel/budget.mjs','src/panel/link.mjs','src/panel/panel.mjs','src/panel/ui.html',
    'plugin/.codex-plugin/plugin.json','plugin/mcp-server.js','plugin/skills/workbuddy-bridge/SKILL.md',
    'plugin/skills/workbuddy-subagent/SKILL.md','plugin/skills/workbuddy-subagent/scripts/worker.py',
    'setup.py','new-chat.cmd','login.cmd','check.cmd','uninstall.cmd','README.md',
)
class Problem(Exception):
    pass

def require(cond,message):
    if not cond:
        raise Problem(message)

def load_config(raw):
    try:
        return tomllib.loads(raw.decode('utf-8-sig'))
    except (UnicodeError,tomllib.TOMLDecodeError):
        raise Problem('Codex 的 TOML 配置无法解析，原文件未改动。') from None

def exists(p):
    return os.path.lexists(p)

def check_path(p):
    require(p.resolve()==p.absolute() and not p.is_symlink(), '目录包含重定向，请检查路径。')

def find_exe(name):
    if name=='codex':
        root=LOCAL/'OpenAI/Codex/bin'
        found=[p for p in root.glob('*/codex.exe') if p.is_file() and p.resolve().is_relative_to(root.resolve())]
        if found:
            return max(found,key=lambda f:f.stat().st_mtime_ns)
    for d in os.get_exec_path():
        folder=Path(d.strip('"'))
        if folder.is_absolute() and (folder/(name+'.exe')).is_file():
            return (folder/(name+'.exe')).resolve()
    if name=='node':
        p=Path(os.environ['ProgramFiles'])/'nodejs/node.exe'
        if p.is_file():
            return p
    raise Problem(f'找不到 {name}.exe，请参照 README.md 安装依赖并重开命令窗口。')

def prerequisites():
    require(sys.platform=='win32' and sys.version_info>=(3,11),'需要 Windows 和 Python 3.11 或以上版本。')
    try:
        import tkinter
    except ImportError:
        raise Problem('请安装带 Tcl/Tk 的 Python 3.11 或更新版本。') from None
    node,cli=find_exe('node'),find_exe('codex')
    check="require('node:sqlite');if(!require('node:zlib').zstdDecompressSync)process.exit(1)"
    r=subprocess.run([node,'-e',check],capture_output=True,timeout=12)
    require(not r.returncode,'需要支持 node:sqlite 和 Zstd 的 Node.js，建议安装 Node.js 24。')
    for f in FILES:
        require((SOURCE/f).is_file() and (SOURCE/f).resolve().is_relative_to(SOURCE),f'缺失文件 {f}，请完整解压。')
    return dict(node=str(node),python=sys.executable,codex=str(cli),codex_home=str(HOME))

def port_available():
    with socket.socket() as s:
        try:
            s.setsockopt(socket.SOL_SOCKET,socket.SO_EXCLUSIVEADDRUSE,1)
            s.bind(('127.0.0.1',PORT))
        except OSError:
            raise Problem('127.0.0.1:10100 已被占用。请先关闭冲突的网关。') from None

def json_file(p,data):
    p.write_text(json.dumps(data,ensure_ascii=False,indent=2)+'\n',encoding='utf8')

def cli(runtime,stage,*args):
    env={k:v for k,v in os.environ.items() if k.upper() in
        'TMP TEMP PATH SYSTEMROOT USERPROFILE LOCALAPPDATA APPDATA PATHEXT COMSPEC PROGRAMFILES PROGRAMDATA WINDIR HOMEDRIVE HOMEPATH'.split()}
    env['CODEX_HOME']=str(stage)
    r=subprocess.run([runtime['codex'],*args],cwd=stage,env=env,capture_output=True,timeout=60)
    require(r.returncode==0,'Codex 暂不支持或未能完成 '+args[0]+' 操作，请更新桌面版后重试。')
    return r.stdout

def swap_config(expected,data):
    check_path(CONFIG)
    temp=HOME/('wb-cn-'+secrets.token_hex(10)+'.tmp')
    try:
        with temp.open('xb') as f:
            f.write(data)
        require((CONFIG.read_bytes() if CONFIG.exists() else b'')==expected,'配置同时被其他程序修改，已中止。')
        os.replace(temp,CONFIG)
    finally:
        temp.unlink(missing_ok=True)

def check_block(block):
    tables=load_config(block)
    require({(k,i) for k,v in tables.items() if isinstance(v,dict) for i in v}==set(TABLES)
            and len(tables)==3,'Codex 生成的配置结构与预期不同。')
    require(tables['plugins'][PLUGIN].get('enabled') is True,'插件未启用。')
    return tables

def merged(raw,block):
    original=load_config(raw)
    expected=load_config(raw)
    for (section,name) in TABLES:
        require(name not in original.get(section,{}),'发现现有同名设置，已停止安装以保护原配置。')
        expected.setdefault(section,{})[name]=check_block(block)[section][name]
    result=raw+b'\r\n'+BEGIN.encode()+b'\r\n'+block+b'\r\n'+END.encode()+b'\r\n'
    require(load_config(result)==expected,'配置合并失败，未写入。')
    return result

def install():
    runtime=prerequisites()
    check_path(APP)
    check_path(CACHE)
    check_path(CONFIG)
    require(not exists(APP) and not exists(CACHE),'安装位置已存在。请使用原安装的启动器或先卸载原版本。')
    original=CONFIG.read_bytes() if CONFIG.is_file() else b''
    settings=load_config(original)
    require(BEGIN.encode() not in original and END.encode() not in original,'发现已有安装标记。')
    require(all(k not in settings.get(s,{}) for s,k in TABLES),'已有同名插件或提供商，已停止安装。')
    require(not settings.get('plugins',{}).get('wb-bridge@workbuddy-bridge',{}).get('enabled'),'请先停用占用相同端口的旧版 WorkBuddy 插件。')
    port_available()
    committed=False
    made_cache=False
    APP.mkdir()
    try:
        for f in FILES:
            dst=APP/f
            dst.parent.mkdir(parents=True,exist_ok=True)
            shutil.copyfile(SOURCE/f,dst)
        shutil.copytree(APP/'plugin/skills/workbuddy-subagent',APP/'skills/workbuddy-subagent')
        json_file(APP/'runtime.json',runtime)
        json_file(APP/'plugin/.mcp.json',dict(mcpServers={'wb-cn':dict(command=runtime['node'],args=[str(APP/'plugin/mcp-server.js')],env={'CODEX_HOME':str(HOME)})}))
        (APP/'state').mkdir()
        key=secrets.token_hex(32)
        (APP/'state/gateway.key').write_text(key,encoding='ascii')
        if CONFIG.exists():
            (APP/'state/config.before.toml').write_bytes(original)
        with tempfile.TemporaryDirectory(prefix='wb-cn-') as td:
            stage=Path(td)
            cli(runtime,stage,'plugin','marketplace','add',str(APP),'--json')
            cli(runtime,stage,'plugin','add',PLUGIN,'--json')
            src_cache=stage/CACHE.relative_to(HOME)
            require((src_cache/'.codex-plugin/plugin.json').is_file(),'插件缓存位置与预期不符。')
            block=(stage/'config.toml').read_text(encoding='utf-8-sig').strip()+'''

[model_providers.workbuddy_cn]
name = "WorkBuddy 国内版"
base_url = "http://127.0.0.1:10100/v1"
model_catalog_url = "http://127.0.0.1:10100/v1/catalog"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
experimental_bearer_token = "'''+key+'"'
            block=block.replace('\n','\r\n').encode()
            data=merged(original,block)
            (stage/'config.toml').write_bytes(data)
            cli(runtime,stage,'app-server','--print-startup-config')
            cli(runtime,stage,'-c','model_provider="workbuddy_cn"','app-server','--print-startup-config')
            idx=json.loads(cli(runtime,stage,'plugin','list','-m','workbuddy-cn','--json'))
            require(any(x['pluginId']==PLUGIN and x['enabled'] for x in idx['installed']),'Codex 未识别插件。')
            CACHE.mkdir(parents=True)
            made_cache=True
            shutil.copytree(src_cache,CACHE,dirs_exist_ok=True)
        cache_files={str(p.relative_to(CACHE)):hashlib.sha256(p.read_bytes()).hexdigest() for p in CACHE.rglob('*') if p.is_file()}
        json_file(APP/'install.json',dict(version=VERSION,config=str(CONFIG),block_hash=hashlib.sha256(block).hexdigest(),cache=cache_files))
        swap_config(original,data)
        committed=True
    finally:
        if not committed:
            if made_cache:
                shutil.rmtree(CACHE)
            shutil.rmtree(APP)
    print('安装成功。已保留原默认模型和其他配置。')
    print('安装目录',APP)

def installed():
    for p in (APP,CONFIG,CACHE):
        check_path(p)
    require((APP/'install.json').is_file(),'未找到本安装器创建的版本，未改动已有文件。')
    meta=json.loads((APP/'install.json').read_text(encoding='utf8'))
    require(meta['version']==VERSION and Path(meta['config'])==CONFIG,'版本或 CODEX_HOME 不一致，请使用对应的卸载程序。')
    return meta,json.loads((APP/'runtime.json').read_text(encoding='utf8'))

def remove_block(raw,meta):
    marks=rb'\r?\n'+re.escape(BEGIN.encode())+rb'\r?\n(.*?)\r?\n'+re.escape(END.encode())+rb'\r?\n?'
    matches=list(re.finditer(marks,raw,flags=re.S))
    require(len(matches)==1,'安装标记发生变化。请对照 README 手动处理，未改动当前配置。')
    m=matches[0]
    block=m[1].replace(b'\r\n',b'\n').replace(b'\n',b'\r\n')
    require(hashlib.sha256(block).hexdigest()==meta['block_hash'],'托管区被编辑。请按 README 核对后手动移除。')
    expected=load_config(raw)
    for s,k in TABLES:
        del expected[s][k]
        if not expected[s]:
            del expected[s]
    before,after=raw[:m.start()],raw[m.end():]
    clean=before+(b'\r\n' if before and after and not before.endswith(b'\n') else b'')+after
    parsed=load_config(clean)
    # Some callers started with an explicitly empty parent table.
    for s,k in TABLES:
        if parsed.get(s)=={}:
            parsed.pop(s)
    require(expected==parsed,'无法安全移除托管设置。')
    require(parsed.get('model_provider')!='workbuddy_cn','请先把默认提供商切回原来的模型。')
    return clean

def stop_owned_gateway():
    key=(APP/'state/gateway.key').read_text(encoding='ascii').strip()
    c=http.client.HTTPConnection('127.0.0.1',PORT,timeout=4)
    try:
        challenge=secrets.token_hex(32)
        try:
            c.request('GET','/healthz?challenge='+challenge)
        except ConnectionRefusedError:
            return
        reply=c.getresponse()
        info=json.loads(reply.read(8192))
        proof=hmac.digest(key.encode(),('wb-bridge:'+challenge).encode(),'sha256').hex()
        require(hmac.compare_digest(str(info.get('proof','')),proof) and c.sock is not None and not reply.will_close,'端口服务与安装不匹配。')
        c.auto_open=0
        c.request('POST','/local/stop',body=b'',headers={'Authorization':'Bearer '+key})
        require(c.getresponse().status==200,'网关繁忙，请等当前任务结束。')
        time.sleep(0.7)
    finally:
        c.close()

def uninstall():
    meta,_=installed()
    original=CONFIG.read_bytes()
    clean=remove_block(original,meta)
    stop_owned_gateway()
    swap_config(original,clean)
    for name,digest in meta['cache'].items():
        f=CACHE/name
        if f.resolve().is_relative_to(CACHE) and f.is_file() and hashlib.sha256(f.read_bytes()).hexdigest()==digest:
            f.unlink()
    for folder in sorted((p for p in CACHE.rglob('*') if p.is_dir()),key=lambda p:len(p.parts),reverse=True):
        if not folder.is_symlink() and folder.resolve().is_relative_to(CACHE) and not any(folder.iterdir()):
            folder.rmdir()
    if CACHE.exists() and not any(CACHE.iterdir()):
        CACHE.rmdir()
    # Only remove a verified installation created by this installer.
    require(APP==LOCAL/'CodexWorkBuddyCN' and Path(meta['config'])==CONFIG,'安装目录核对失败。')
    shutil.rmtree(APP)
    print('已卸载 WorkBuddy CN，其他配置及 Codex 对话记录保留。')

def main(mode):
    if mode=='install':
        install()
        print('现在将在腾讯网页授权。若尚未完成，稍后运行 login.cmd。')
        mode='login'
    if mode=='uninstall':
        print('请先退出 Codex。卸载会删除本插件安装目录、授权、安装备份和面板偏好，保留聊天记录。')
        if input('输入 YES 确认卸载 > ').strip()=='YES':
            uninstall()
        return 0
    if mode=='check':
        rt=prerequisites()
        print('依赖检查通过。Codex',rt['codex'])
        if not (APP/'install.json').exists():
            print('尚未安装本分享版。')
            return 0
        installed()
        print('插件已安装。登录文件存在', (APP/'state/cn-session.dpapi').exists())
        return 0
    _,rt=installed()
    if mode=='login':
        rc=subprocess.call([rt['node'],APP/'bin/login.js','login'],cwd=APP)
        if rc==0:
            print('请完全退出并重新打开 Codex 一次，然后运行 new-chat.cmd。')
        return rc
    if mode=='new-chat':
        return subprocess.call([rt['python'],'-I','-X','utf8',APP/'bin/new_chat.pyw'],cwd=APP)
    raise Problem('未知操作。')

if __name__=='__main__':
    try:
        raise SystemExit(main(sys.argv[1] if len(sys.argv)==2 else 'check'))
    except Problem as e:
        print(e,file=sys.stderr)
    except (OSError,subprocess.SubprocessError,ValueError,KeyError,ImportError) as e:
        print('操作未完成。请检查依赖、文件权限、端口和 Codex 版本。错误类型',type(e).__name__,file=sys.stderr)
    sys.exit(1)
