#!/usr/bin/env python3
"""创建独立的 WorkBuddy 国内版对话。无参数显示窗口，有参数时仅输出新会话 ID。"""
import argparse
import datetime
import importlib.util
import itertools
import json
import os
from pathlib import Path
import queue
import re
import subprocess
import sys
import threading
import time
import tomllib
import uuid

app = Path(__file__).resolve().parents[1]
WORKER = app / 'skills/workbuddy-subagent/scripts/worker.py'
PROVIDER = 'workbuddy_cn'
MODEL_ID = re.compile(r'wb/[A-Za-z0-9._/-]+')
HIDDEN = getattr(subprocess, 'CREATE_NO_WINDOW', 0)


class Notice(Exception):
    """只将此类错误中的固定提示展示给用户。"""


def runtime():
    try:
        data = json.loads((app / 'runtime.json').read_text(encoding='utf-8-sig'))
        paths = {k: Path(data[k]) for k in ('python', 'node', 'codex', 'codex_home')}
        if not all(p.is_absolute() for p in paths.values()):
            raise ValueError
        if not paths['python'].is_file() or not paths['node'].is_file() or not WORKER.is_file():
            raise ValueError
        if not (paths['codex_home'] / 'config.toml').is_file():
            raise ValueError
        return paths
    except (OSError, KeyError, TypeError, ValueError):
        raise Notice('未找到完整的运行环境或 Codex 配置，请重新运行安装程序。') from None


def get_cli(paths):
    # 桌面版自动更新后可能保留旧版 bin，按时间选择最近安装的版本。
    configured = paths['codex']
    local = os.environ.get('LOCALAPPDATA')
    if local and Path(local).is_absolute():
        root = (Path(local) / 'OpenAI/Codex/bin').resolve()
        if not configured.is_file() or configured.resolve().is_relative_to(root):
            try:
                candidates = [p for p in root.glob('*/codex.exe')
                              if p.is_file() and p.resolve().is_relative_to(root)]
                if candidates:
                    return max(candidates, key=lambda p: p.stat().st_mtime_ns)
            except OSError:
                pass
    if configured.is_file():
        return configured
    # 不搜索当前目录，避免打开用户项目中的同名程序。
    for directory in os.get_exec_path():
        folder = Path(directory.strip('"'))
        if folder.is_absolute() and (folder / 'codex.exe').is_file():
            return folder / 'codex.exe'
    raise Notice('找不到 Codex。请先更新并打开 Codex 桌面版，再运行安装程序。')


def child_env(paths):
    keep = ('TMP TEMP PATH SYSTEMROOT USERPROFILE LOCALAPPDATA APPDATA PATHEXT COMSPEC '
            'PROGRAMFILES PROGRAMFILES(X86) PROGRAMW6432 PROGRAMDATA WINDIR HOMEDRIVE HOMEPATH').split()
    env = {k: v for k, v in os.environ.items() if k.upper() in keep}
    env.update(CODEX_HOME=str(paths['codex_home']), NO_PROXY='127.0.0.1,localhost')
    return env


def ensure_gateway(paths):
    spec = importlib.util.spec_from_file_location('wb_new_chat_worker', WORKER)
    if spec is None or spec.loader is None:
        raise Notice('找不到 WorkBuddy 连接组件，请重新运行安装程序。')
    worker = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = worker
    spec.loader.exec_module(worker)
    deadline = time.monotonic() + 20
    started = False
    while True:
        try:
            health = worker.verified_health(app, timeout=2)
        except ConnectionRefusedError:
            if not started:
                try:
                    subprocess.Popen(
                        [paths['node'], app / 'bin/wb-bridge.js', 'start'],
                        cwd=app, env=child_env(paths), stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                        creationflags=HIDDEN | getattr(subprocess, 'CREATE_NEW_PROCESS_GROUP', 0))
                except OSError:
                    raise Notice('无法启动本地网关，请检查 Node.js 或重新运行安装程序。') from None
                started = True
            if time.monotonic() >= deadline:
                raise Notice('本地网关启动超时。请确认 WorkBuddy 国内版已登录，再刷新模型。')
            time.sleep(0.3)
            continue
        except (OSError, ValueError):
            raise Notice('无法验证本地网关，请检查端口占用或重新运行安装程序。') from None
        if health.get('service') != 'workbuddy-codex-bridge' or health.get('panel') != 1:
            raise Notice('本地网关版本不匹配，请检查端口占用或重新运行安装程序。')
        return


def catalog(paths=None):
    paths = paths or runtime()
    ensure_gateway(paths)
    try:
        result = subprocess.run(
            [paths['python'], '-I', '-X', 'utf8', WORKER, '--list'],
            cwd=WORKER.parent, env=child_env(paths), timeout=45, creationflags=HIDDEN,
            stdin=subprocess.DEVNULL, capture_output=True)
    except (OSError, subprocess.TimeoutExpired):
        raise Notice('读取模型目录失败。请确认已登录 WorkBuddy 国内版，再刷新。') from None
    pairs = []
    for row in result.stdout.decode('utf8', 'replace').splitlines():
        parts = row.split('  ', 1)
        if len(parts) == 2 and MODEL_ID.fullmatch(parts[0]):
            pairs.append((parts[0], parts[1].strip()))
    if result.returncode or not pairs:
        raise Notice('没有读到国内版模型。请打开 WorkBuddy 国内版，检查登录状态后刷新。')
    return sorted(pairs, key=lambda x: 'x0.00' not in x[1])


def choose_effort(row):
    options = [opt['reasoningEffort'] for opt in row.get('supportedReasoningEfforts', [])
               if isinstance(opt.get('reasoningEffort'), str) and opt['reasoningEffort']]
    default = row.get('defaultReasoningEffort')
    if default and (not options or default in options):
        return default
    if options:
        return 'medium' if 'medium' in options else options[0]
    raise Notice('没有读到该模型可用的思考强度，请刷新目录后再选。')


def server_args(paths):
    args = [get_cli(paths), 'app-server', '--stdio']
    for key in ('memories', 'plugins', 'apps', 'image_generation', 'shell_tool', 'unified_exec', 'multi_agent'):
        args.extend(['--disable', key])
    try:
        config = tomllib.loads((paths['codex_home'] / 'config.toml').read_text(encoding='utf-8-sig'))
    except (OSError, ValueError):
        raise Notice('无法读取 Codex 配置，请检查 config.toml。') from None
    for key in config.get('mcp_servers', {}):
        if not re.fullmatch(r'[A-Za-z0-9_-]+', key):
            raise Notice('Codex 配置中存在无法独立禁用的 MCP 服务，请检查服务名称。')
        args.extend(['-c', 'mcp_servers.' + key + '.enabled=false'])
    return args


def create(model, title, message):
    if not MODEL_ID.fullmatch(model):
        raise Notice('请指定 WorkBuddy 模型，例如 wb/glm-5.4。')
    if not message.strip():
        raise Notice('请填写第一条消息。')
    paths = runtime()
    args = server_args(paths)
    # 命令行没有预加载列表。两种入口都在发送前复核插件状态、服务地址及当前目录。
    if model not in dict(catalog(paths)):
        raise Notice('该型号不在当前国内版目录中，请刷新后再选。')
    now = datetime.datetime.now()
    name = title.strip()[:90] or 'WB · ' + model[3:] + ' · ' + now.strftime('%m-%d %H:%M')
    cwd = (Path.home() / 'Documents/Codex' / now.strftime('%Y-%m-%d') /
           ('workbuddy-cn-' + now.strftime('%H%M%S') + '-' + uuid.uuid4().hex[:6]))
    cwd.mkdir(parents=True, exist_ok=False)
    p = subprocess.Popen(args, cwd=cwd, env=child_env(paths), stdin=subprocess.PIPE,
                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                         text=True, encoding='utf8', creationflags=HIDDEN)
    events = queue.Queue()
    request_ids = itertools.count(1)

    def reader():
        try:
            for line in p.stdout:
                try:
                    item = json.loads(line)
                    if isinstance(item, dict):
                        events.put(item)
                except ValueError:
                    pass
        finally:
            events.put(None)

    threading.Thread(target=reader, daemon=True).start()

    def write(obj):
        p.stdin.write(json.dumps(obj) + '\n')
        p.stdin.flush()

    def next_event(deadline):
        try:
            item = events.get(timeout=max(0, deadline - time.monotonic()))
        except queue.Empty:
            raise Notice('Codex 响应超时，请先检查最近对话，避免重复发送。') from None
        if item is None:
            raise Notice('Codex 连接已关闭，请检查侧栏中的新对话。')
        if 'id' in item and 'method' in item:
            write(dict(id=item['id'], error=dict(code=-32601, message='Open the desktop conversation to use interactive tools.')))
        return item

    def rpc(method, **params):
        rid = next(request_ids)
        write(dict(method=method, params=params, id=rid))
        deadline = time.monotonic() + 60
        while True:
            item = next_event(deadline)
            if item.get('id') == rid and 'method' not in item:
                if 'error' in item:
                    raise Notice('Codex 未完成 ' + method + '，请检查客户端和网关。')
                return item['result']

    tid = None
    completed = False
    try:
        rpc('initialize', clientInfo=dict(name='workbuddy_new_chat', title='WorkBuddy CN', version='1.0'),
            capabilities=dict(experimentalApi=True))
        write(dict(method='initialized', params={}))
        params = dict(modelProvider=PROVIDER, limit=100, includeHidden=True)
        while True:
            page = rpc('model/list', **params)
            row = next((m for m in page['data'] if m['model'] == model), None)
            if row:
                break
            cursor = page.get('nextCursor')
            if not cursor or cursor == params.get('cursor'):
                raise Notice('该型号当前不可用，请刷新目录后再选。')
            params['cursor'] = cursor
        effort = choose_effort(row)
        t = rpc('thread/start', modelProvider=PROVIDER, model=model, cwd=str(cwd),
                ephemeral=False, config={'model_reasoning_effort': effort})
        if t['modelProvider'] != PROVIDER or t['model'] != model:
            raise Notice('提供商或型号不符，消息未发送。')
        tid = str(uuid.UUID(t['thread']['id']))
        rpc('turn/start', threadId=tid, model=model, effort=effort,
            input=[dict(type='text', text=message.strip())])
        deadline = time.monotonic() + 175
        while time.monotonic() < deadline:
            event = next_event(deadline)
            if event.get('method') == 'turn/completed' and event['params'].get('threadId') == tid:
                completed = event['params']['turn']['status'] == 'completed'
                break
        rpc('thread/name/set', threadId=tid, name=name)
        return tid, completed
    except Exception:
        if tid:
            return tid, completed
        raise
    finally:
        try:
            p.stdin.close()
            p.wait(timeout=4)
        except (OSError, subprocess.TimeoutExpired):
            p.terminate()


def gui():
    import tkinter as tk
    from tkinter import ttk, messagebox
    root=tk.Tk()
    root.title('新建 WorkBuddy 对话')
    root.configure(bg='#f5f7fa')
    root.geometry('625x555');root.minsize(585,515)
    root.option_add('*Font',('Microsoft YaHei UI',10))
    style=ttk.Style(root)
    style.configure('TLabel',background='#f5f7fa',foreground='#172630',font=('Microsoft YaHei UI',10))
    style.configure('TButton',font=('Microsoft YaHei UI',10),padding=6)
    root.columnconfigure(0,weight=1)
    root.rowconfigure(6,weight=1)
    def label(text,row,**kw):
        ttk.Label(root,text=text,**kw).grid(row=row,column=0,columnspan=2,sticky='w',padx=22,pady=(12,4))
    label('WorkBuddy 国内版',0,font=('Microsoft YaHei UI',15,'bold'))
    label('选择模型和积分倍率',1)
    picker=ttk.Combobox(root,state='readonly',width=40)
    picker.grid(row=2,column=0,padx=(22,8),sticky='ew')
    refresh=ttk.Button(root,text='刷新模型')
    refresh.grid(row=2,column=1,padx=(0,22))
    label('对话标题（选填）',3)
    title=ttk.Entry(root);title.grid(row=4,column=0,columnspan=2,sticky='ew',padx=22,ipady=4)
    label('第一条消息',5)
    box=tk.Text(root,wrap='word',height=5,padx=10,pady=8,relief='flat',highlightthickness=1,highlightbackground='#c6d3df')
    box.grid(row=6,column=0,columnspan=2,sticky='nsew',padx=22)
    label('消息将发送给腾讯，按所选模型计费。新会话独立保存，GPT 默认设置不变。\n打开对话后，发送「WB设置」，即可在右侧调整模型、思考强度和上下文。',7,foreground='#425668',wraplength=545)
    status=tk.StringVar()
    ttk.Label(root,textvariable=status,wraplength=350).grid(row=8,column=0,sticky='w',padx=22,pady=(8,20))
    submit=ttk.Button(root,text='发送并打开对话')
    submit.grid(row=8,column=1,padx=(0,22),pady=(8,20))
    events=queue.Queue();options=[];busy=False
    def run(fn,on_done,msg):
        nonlocal busy
        if busy:return
        busy=True
        status.set(msg)
        for w in [picker,refresh,submit,title,box]:w.configure(state='disabled')
        def work():
            try:events.put((on_done,fn(),None))
            except Exception as ex:events.put((None,None,str(ex) if isinstance(ex,Notice) else '操作未完成。请先检查 Codex 的最近对话，避免重复发送。'))
        threading.Thread(target=work,daemon=True).start()
        root.after(100,poll)
    def poll():
        nonlocal busy
        try:cb,out,error=events.get_nowait()
        except queue.Empty:root.after(150,poll);return
        busy=False
        for w in [refresh,title,box]:w.configure(state='normal')
        picker.configure(state='readonly')
        if error:status.set('操作未完成');messagebox.showerror('WorkBuddy',error,parent=root)
        else:cb(out)
        if root.winfo_exists():submit.configure(state='normal' if options else 'disabled')
    def loaded(items):
        options[:]=items
        picker['values']=[label+'   ['+slug+']' for slug,label in items];picker.current(0)
        status.set('共 '+str(len(items))+' 个模型。列表刷新不发送消息。')
    def reload_list():
        options.clear();picker.set('')
        run(catalog,loaded,'正在读取模型目录…')
    def opened(result):
        tid,ok=result
        if not ok:messagebox.showwarning('请检查新对话','尚未确认首条回复。请在 Codex 中查看该会话，避免重复发送。',parent=root)
        try:os.startfile('codex://threads/'+tid)
        except OSError:messagebox.showinfo('对话已保存','请在 Codex 最近对话中按标题查找。',parent=root)
        root.after(40,root.destroy)
    def send():
        idx=picker.current();msg=box.get('1.0','end-1c').strip()
        if idx<0 or not msg:status.set('请选择模型并填写第一条消息。');return
        model=options[idx][0]
        name=title.get()
        run(lambda:create(model,name,msg),opened,'正在等待首条回复，请不要重复发送…')
    refresh.configure(command=reload_list);submit.configure(command=send)
    root.protocol('WM_DELETE_WINDOW',lambda:root.bell() if busy else root.destroy())
    root.update_idletasks()
    width=min(max(625,root.winfo_reqwidth()+12),root.winfo_screenwidth()-32)
    height=min(max(555,root.winfo_reqheight()+25),root.winfo_screenheight()-96)
    root.geometry(f'{width}x{height}')
    root.minsize(min(width,585),min(height,root.winfo_reqheight()))
    root.after(20,reload_list);root.mainloop()


def main():
    if len(sys.argv) == 1:
        gui()
        return 0
    parser = argparse.ArgumentParser(description='创建独立的 WorkBuddy 国内版会话。消息将发给腾讯，按所选模型计费。',
                                     allow_abbrev=False)
    parser.add_argument('--model', required=True, help='例如 wb/glm-5.4')
    parser.add_argument('--message', required=True, help='第一条消息')
    parser.add_argument('--title', default='', help='对话标题')
    args = parser.parse_args()
    try:
        tid, completed = create(args.model, args.title, args.message)
    except Exception as exc:
        print(str(exc) if isinstance(exc, Notice) else '操作未完成，请先检查最近对话，避免重复发送。', file=sys.stderr)
        return 1
    print(tid, flush=True)
    if not completed:
        print('已创建会话，尚未确认首条回复。请先在 Codex 中查看，避免重复发送。', file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
