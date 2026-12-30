"""Inventory file operations. Only the main process holds a task's source manifest."""
import argparse
from datetime import date
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import uuid

IMAGES = {'.jpg', '.jpeg', '.png', '.webp', '.heic'}
SUBPATH = Path('99_Luck_Hermes_Inbox')
MODES = {'inventory': '闭店盘点 + 报损', 'arrival': '早班到货核销', 'order': '订货单记录'}
CHANNELS = {'antigravity': 'Antigravity', 'codex': 'Codex 顶班'}


class Stop(Exception):
    """Only fixed, safe messages may be returned over IPC."""


def emit(percent, step):
    print(json.dumps(dict(type='progress', percent=percent, step=step), ensure_ascii=False),
          file=sys.stderr, flush=True)


def safe(path, config):
    p = Path(path)
    if not p.is_absolute() or '..' in p.parts or (os.name == 'nt' and
            (not re.fullmatch('[A-Za-z]:', p.drive) or ':' in str(p)[2:])):
        raise Stop('请指定本地挂载盘绝对路径')
    for root in (Path(r'F:\Luckin'), Path(config['workspace']), Path(config['user'])):
        if p.is_relative_to(root) or p.resolve().is_relative_to(root.resolve()):
            raise Stop('禁止使用业务目录或应用数据目录')
    for part in (p, *p.parents):
        if part.is_symlink() or getattr(part, 'is_junction', lambda: False)():
            raise Stop('不支持链接目录或链接文件')
    return p


def inbox(config, action, roots=None):
    target = config.get('inbox')
    if not target:
        if roots is None:
            roots = [Path(letter + ':\\', folder) for letter in 'GHIJKLMNOPQRSTUVWXYZFEDC'
                     for folder in ('我的云端硬盘', 'My Drive')]
        available = [r / SUBPATH for r in roots if r.is_dir()]
        if not available:
            if action != 'locate':
                raise Stop('未检测到 Drive 挂载，请先指定投递箱路径')
            return dict(path='', exists=False, files=[])
        # Preserve discovery of a unique legacy shop inbox without embedding a store identity.
        matches = [p for p in available if p.is_dir()]
        for p in available:
            parent = p.parent / '01_瑞幸门店' / '01_门店交接与概况'
            if parent.is_dir():
                matches.extend(child / SUBPATH for child in parent.iterdir() if (child / SUBPATH).is_dir())
        if len(matches) > 1:
            raise Stop('发现多个投递箱，请在设置中明确指定')
        target = matches[0] if matches else available[0]
    p = safe(target, config)
    if p == p.parent:
        raise Stop('请选择独立投递箱子目录')
    if action == 'create':
        p.mkdir(parents=True, exist_ok=True)
    files = []
    if action in ('locate', 'scan') and p.is_dir():
        files = sorted(str(x) for x in p.iterdir()
                       if x.suffix.lower() in IMAGES and not x.is_symlink() and x.is_file())
    return dict(path=str(p), exists=p.is_dir(), files=files)


def fingerprint(path):
    info = path.stat()
    if path.suffix.lower() not in IMAGES or not path.is_file() or info.st_nlink > 1 or info.st_size <= 0:
        raise Stop('图片无效、为空或为硬链接')
    digest = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            digest.update(chunk)
    # Preserve 64-bit file IDs and nanoseconds across the Electron JSON round trip.
    return [str(info.st_dev), str(info.st_ino), info.st_size, str(info.st_mtime_ns), digest.hexdigest()]


def staging(config, run):
    if not re.fullmatch('[a-f0-9]{32}', run):
        raise Stop('无效任务')
    root = Path(config['user']).resolve()
    folder = root / 'inventory_staging' / run
    if folder.resolve() != folder or folder.parent.is_symlink() or folder.is_symlink():
        raise Stop('暂存目录异常')
    return folder


def _validated_day(raw):
    if not isinstance(raw, str) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', raw):
        raise Stop('业务日期格式无效')
    try:
        return date.fromisoformat(raw).isoformat()
    except ValueError:
        raise Stop('业务日期格式无效') from None


def prompt(config, folder, images):
    mode, channel = config['mode'], config['channel']
    day = _validated_day(config.get('date'))
    rules = (Path(__file__).resolve().parent.parent/'memory'/'daily_inventory.md').read_text(encoding='utf-8')
    handoff = ('Codex 零干扰代班。仅限本次指定任务，不改变反重力工作流，不操作其他会话、项目或浏览器。'
               if channel == 'codex' else 'Antigravity 仅接收这一次任务，禁止并行重复派发。')
    receipt = dict(run_id=folder.name, mode=mode, date=day, images=len(images), completed=True)
    proof = ('仅在本批所有图片均处理完毕、业务写入与双快照回读全部成功后，'
             '以 UTF-8 原子写入本地回执 ' + str(folder/'receipt.json') +
             '，内容严格为 ' + json.dumps(receipt) + '。有遗漏、歧义或失败时禁止写回执。')
    return '\n'.join([f"任务 {folder.name} · {CHANNELS[channel]}",
                      f"唯一模式 {mode} · {MODES[mode]} · 业务日期 {day}",
                      f"工作区 {config['workspace']}", handoff, '暂存图片清单：',
                      *[str(x) for x in images], '', rules, proof])


def stage(config):
    emit(35, '暂存图片并生成规则指令')
    day = _validated_day(config.get('date'))
    folder = staging(config, uuid.uuid4().hex)
    folder.mkdir(parents=True, exist_ok=False)
    files, images = [], []
    try:
        for src in dict.fromkeys(Path(x) for x in config['paths']):
            p = safe(src, config)
            sig = fingerprint(p)
            dest = folder / ('%04d%s' % (len(files)+1, p.suffix.lower()))
            shutil.copyfile(p, dest)
            if fingerprint(dest)[-1] != sig[-1]:
                raise Stop('图片复制期间发生变化，已停止')
            images.append(dest)
            files.append(dict(path=str(p), sig=sig))
        if not images:
            raise Stop('队列为空')
        text = prompt({**config, 'date': day}, folder, images)
        (folder/'dispatch_prompt.md').write_text(text, encoding='utf-8')
        return dict(run=folder.name, files=files, prompt=text, mode=config['mode'], date=day)
    except Exception:
        shutil.rmtree(folder, ignore_errors=True)
        raise


def receipt_matches(config, manifest):
    file = staging(config, manifest['run']) / 'receipt.json'
    try:
        if not file.is_file() or file.stat().st_nlink != 1 or file.is_symlink() or file.stat().st_size > 4096:
            return False
        data = json.loads(file.read_text(encoding='utf-8-sig'))
        return (isinstance(data, dict) and data.get('completed') is True and
                data.get('run_id') == manifest['run'] and data.get('mode') == manifest['mode'] and
                data.get('date') == manifest['date'] and type(data.get('images')) is int and
                data['images'] == len(manifest['files']))
    except (ValueError, OSError, RecursionError):
        return False


def finish(config, manifest, outcome):
    if outcome not in ('verified', 'confirmed'):
        return dict(count=0, bytes=0, protected=True)
    if outcome == 'verified' and not receipt_matches(config, manifest):
        return dict(pending=True, protected=True)
    folder = staging(config, manifest['run'])
    sources = []
    if config['remove'] is True:
        for row in manifest['files']:
            p = safe(row['path'], config)
            if fingerprint(p) != row['sig']:
                raise Stop('原图已变化，整批保留，请人工核对')
            sources.append((p, row['sig']))
    # Only the app-created UUID directory is disposable. Never recurse into a source directory.
    shutil.rmtree(folder)
    count = size = 0
    for p, sig in sources:
        try:
            if fingerprint(safe(p, config)) == sig:
                p.unlink()
                count += 1
                size += sig[2]
        except (Stop, OSError):
            continue
    return dict(count=count, bytes=size, skipped=len(sources)-count, protected=not count)


# Static PowerShell only. Paths are passed as environment data, never executable text.
FOCUS = r"""
$ErrorActionPreference='Stop'
$workspace=$env:HERMES_WORK
if(-not (Test-Path -LiteralPath $workspace -PathType Container)){exit 2}
if($env:HERMES_AGENT -eq 'codex'){
    Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList ('"'+$workspace+'"')
    Start-Sleep -Milliseconds 550
    $names=@('Codex')
}else{
    $exe=$env:HERMES_ANTIGRAVITY
    $names=@('Antigravity','Antigravity IDE')
    if($exe){$names=@([IO.Path]::GetFileNameWithoutExtension($exe))}
    if(-not (Get-Process -Name $names -ErrorAction SilentlyContinue)){
        if(-not $exe){
            $exe=@("$env:LOCALAPPDATA\Programs\Antigravity\Antigravity.exe","$env:ProgramFiles\Antigravity\Antigravity.exe",
                   "$env:LOCALAPPDATA\Programs\Antigravity IDE\Antigravity IDE.exe") |
                 Where-Object {Test-Path -LiteralPath $_ -PathType Leaf} | Select-Object -First 1
        }
        if(-not $exe -or -not (Test-Path -LiteralPath $exe -PathType Leaf)){exit 3}
        Start-Process -FilePath $exe -ArgumentList ('"'+$workspace+'"') -WorkingDirectory $workspace
    }
}
for($i=0;$i -lt 40;$i++){
    $target=Get-Process -Name $names -ErrorAction SilentlyContinue |
        Where-Object {$_.MainWindowHandle -ne 0} |
        Sort-Object @{Expression={$_.MainWindowTitle.Contains((Split-Path $workspace -Leaf))};Descending=$true} |
        Select-Object -First 1
    if($target){
        if((New-Object -ComObject WScript.Shell).AppActivate([int]$target.Id)){exit 0}
        exit 4
    }
    if($env:HERMES_AGENT -eq 'codex'){exit 4}
    Start-Sleep -Milliseconds 400
}
exit 5
"""


def dispatch(config):
    emit(55, '唤醒执行通道 · ' + CHANNELS[config['channel']])
    exe = config.get('antigravity', '')
    if exe and (not Path(exe).is_absolute() or Path(exe).suffix.lower() != '.exe'):
        raise Stop('请检查反重力程序路径')
    shell = Path(os.environ['SystemRoot']) / 'System32/WindowsPowerShell/v1.0/powershell.exe'
    proc = subprocess.run([str(shell), '-NoProfile', '-NonInteractive', '-Command', FOCUS],
                          env=dict(os.environ, HERMES_AGENT=config['channel'], HERMES_ANTIGRAVITY=exe,
                                   HERMES_WORK=config['workspace']),
                          capture_output=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), timeout=23)
    if proc.returncode == 4:
        return dict(step='工作区已定位，请手动聚焦通道并粘贴指令')
    if proc.returncode:
        raise Stop('执行通道或工作区未就绪，请核对路径或切换 Codex')
    return dict(step='已尝试聚焦执行通道，请在目标工作区粘贴并发送指令')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--action', required=True, choices=['scan', 'locate', 'create', 'stage', 'dispatch', 'receipt', 'finish'])
    action = parser.parse_args().action
    try:
        cfg = json.load(sys.stdin)
        if action == 'stage':
            value = stage(cfg)
        elif action == 'dispatch':
            value = dispatch(cfg)
        elif action == 'receipt':
            value = dict(matches=receipt_matches(cfg, cfg['manifest']))
        elif action == 'finish':
            value = finish(cfg, cfg['manifest'], cfg['outcome'])
        else:
            value = inbox(cfg, action)
        print(json.dumps(value))
    except Stop as exc:
        print(json.dumps(dict(error=str(exc))))
    except Exception:
        print(json.dumps(dict(error='操作未完成，请检查程序、目录权限与图片可用性')))


if __name__ == '__main__':
    main()
