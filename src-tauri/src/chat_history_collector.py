# 「聊天记录」对话框的采集脚本：在 WSL 里跑（Rust 侧 chat_history.rs 经 include_str! 嵌进 exe，
# wsl.exe --exec python3 - <子命令> ... 从 stdin 喂进去）。只用标准库，3.8+。只认 pi。
# pi 的会话文件在 ~/.pi/agent/sessions/<目录名>/<时间>_<id>.jsonl，目录名 = cwd 把 / 换成 - 再两侧包 --
# （和 auto-session-name 扩展、pi session-manager 同款 slug）。
# 子命令：
#   sessions [target]  列会话。target 是会话文件路径 → 列它同目录的兄弟；是目录（cwd）→ 列那个 slug 目录；
#                      不给 → 全部目录里近 90 天改过的
#   load <path>        解析一个会话文件，成一轮轮「提问 → 纯回复」：思考、工具调用不要，中途解说标 final=false
# stdout 只打一行 JSON；对 WSL 零写入。
# 单跑调试：python3 chat_history_collector.py sessions /mnt/e/qq_codex/qq_codex
#           python3 chat_history_collector.py load ~/.pi/agent/sessions/--mnt-e-qq_codex-qq_codex--/xxx.jsonl
import datetime, glob, json, os, re, sys, time

HOME = os.path.expanduser('~')
ROOT = HOME + '/.pi/agent/sessions'
# 不指定目录时只看这么久以内改过的文件
RECENT_DAYS = 90
MAX_SESSIONS = 300
MAX_HEAD_LINES = 60
# pi 偶尔会往 user 消息里塞系统注入，首行就是一个光秃秃的 <tag>；用户手敲的话不会长这样
BARE_TAG = re.compile(r'^\s*<[a-z_]+>\s*\n')


def fail(message):
    print(json.dumps({'ok': False, 'error': message}, ensure_ascii=False))
    sys.exit(1)


def parse_time(value):
    """ISO 时间字符串 → Unix 毫秒；认不出来给 None"""
    if not value or not isinstance(value, str):
        return None
    try:
        stamp = datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))
        return int(stamp.timestamp() * 1000)
    except ValueError:
        return None


def text_of(content):
    """user 的 content 是字符串；assistant 的 content 是块数组，只取 text 块"""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ''
    return '\n'.join(b.get('text', '') for b in content if isinstance(b, dict) and b.get('type') == 'text')


def slug_of(cwd):
    """和 pi session-manager 同款：去首斜杠、[/\\:]→-、两侧包 --"""
    return "--" + re.sub(r"[/\\:]", "-", re.sub(r"^[/\\]", "", cwd)) + "--"


def session_meta(path):
    """只读文件头：session 行有 id / cwd / 时间，session_info 行有名字"""
    meta = {}
    name = None
    try:
        with open(path, encoding='utf-8', errors='replace') as fh:
            for _ in range(MAX_HEAD_LINES):
                line = fh.readline()
                if not line:
                    break
                if not line.startswith('{'):
                    continue
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                if row.get('type') == 'session':
                    meta = {'id': row.get('id'), 'cwd': row.get('cwd'), 'startedAt': parse_time(row.get('timestamp'))}
                elif row.get('type') == 'session_info' and row.get('name'):
                    name = row.get('name')
                if meta and name:
                    break
    except OSError:
        pass
    meta['name'] = name
    return meta


def describe(path):
    try:
        stat = os.stat(path)
    except OSError:
        return None
    meta = session_meta(path)
    return {
        'cli': 'pi',
        'path': path,
        'id': meta.get('id'),
        'cwd': meta.get('cwd'),
        'name': meta.get('name'),
        'startedAt': meta.get('startedAt'),
        'updatedAt': int(stat.st_mtime * 1000),
        'size': stat.st_size,
    }


# ---------------------------------------------------------------------------
# load：一个会话文件 → 一轮轮「提问 → 纯回复」
# ---------------------------------------------------------------------------

def parse_pi(path):
    meta = {}
    entries = {}
    order = []
    name = None
    with open(path, encoding='utf-8', errors='replace') as fh:
        for line in fh:
            if not line.startswith('{'):
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            kind = row.get('type')
            if kind == 'session':
                meta = {'id': row.get('id'), 'cwd': row.get('cwd'), 'startedAt': parse_time(row.get('timestamp'))}
                continue
            if kind == 'session_info' and row.get('name'):
                name = row.get('name')
            entry_id = row.get('id')
            if not entry_id:
                continue
            entries[entry_id] = row
            order.append(entry_id)
    # 会话是棵树（/tree 回退、fork 都会分叉）：只走最后一片叶子到根的这条线
    active = set()
    if order:
        cursor = order[-1]
        while cursor and cursor not in active:
            active.add(cursor)
            cursor = entries[cursor].get('parentId')
    turns = []

    def add_answer(text, at, final):
        if not turns:
            turns.append({'q': {'text': '', 'at': None}, 'answers': []})
        turn = turns[-1]
        turn['answers'].append({'text': text, 'at': at, 'final': final})
        if not final:
            # 后面还要接着干活：这一轮之前的回复也都是解说
            for answer in turn['answers']:
                answer['final'] = False

    for entry_id in order:
        if entry_id not in active:
            continue
        row = entries[entry_id]
        if row.get('type') != 'message':
            continue
        message = row.get('message') or {}
        role = message.get('role')
        content = message.get('content')
        at = parse_time(row.get('timestamp')) or parse_time(message.get('timestamp'))
        if role == 'user':
            text = text_of(content).strip()
            if text and not BARE_TAG.match(text):
                turns.append({'q': {'text': text, 'at': at}, 'answers': []})
        elif role == 'assistant':
            text = text_of(content).strip()
            if text:
                # 同一条回复里带 toolCall = 还要接着干活，这段话是解说
                busy = isinstance(content, list) and any(
                    isinstance(b, dict) and b.get('type') == 'toolCall' for b in content)
                add_answer(text, at, not busy)
    meta['name'] = name
    return meta, [t for t in turns if t['q']['text'] or t['answers']]


def inside_root(path):
    return os.path.realpath(path).startswith(ROOT + '/') and path.endswith('.jsonl')


def load_session(path):
    if not path.startswith('/') or '..' in path or '\\' in path or '\0' in path:
        fail('会话文件路径不合法')
    real = os.path.realpath(path)
    if not (real.startswith(ROOT + '/') and real.endswith('.jsonl')):
        fail('只允许读 ~/.pi/agent/sessions 里的 .jsonl')
    if not os.path.isfile(real):
        fail('会话文件不存在：' + real)
    meta, turns = parse_pi(real)
    stat = os.stat(real)
    session = {
        'cli': 'pi',
        'path': real,
        'id': meta.get('id'),
        'cwd': meta.get('cwd'),
        'name': meta.get('name'),
        'startedAt': meta.get('startedAt'),
        'updatedAt': int(stat.st_mtime * 1000),
        'size': stat.st_size,
        'turns': turns,
    }
    return {'ok': True, 'session': session}


# ---------------------------------------------------------------------------
# sessions：列会话
# ---------------------------------------------------------------------------

def list_sessions(target):
    since = time.time() - RECENT_DAYS * 86400
    errors = {}
    files = []
    if target.endswith('.jsonl'):
        # 某个会话的同目录兄弟：全列，不限时间
        directory = os.path.dirname(os.path.realpath(target))
        if not directory.startswith(ROOT + '/'):
            fail('会话文件不在 ~/.pi/agent/sessions 里')
        files = glob.glob(directory + '/*.jsonl')
    elif target:
        directory = os.path.join(ROOT, slug_of(target))
        files = glob.glob(directory + '/*.jsonl')
    else:
        files = [p for p in glob.glob(ROOT + '/**/*.jsonl', recursive=True) if os.stat(p).st_mtime >= since]
    sessions = []
    for path in files:
        item = describe(path)
        if item:
            sessions.append(item)
    sessions.sort(key=lambda s: s['updatedAt'] or 0, reverse=True)
    return {'ok': True, 'home': HOME, 'sessions': sessions[:MAX_SESSIONS], 'errors': errors}


def main():
    argv = sys.argv[1:]
    if not argv:
        fail('用法：sessions [target] | load <path>')
    if argv[0] == 'sessions':
        result = list_sessions(argv[1] if len(argv) > 1 and argv[1] != '-' else '')
    elif argv[0] == 'load' and len(argv) > 1:
        result = load_session(argv[1])
    else:
        fail('用法：sessions [target] | load <path>')
    sys.stdout.write(json.dumps(result, ensure_ascii=False))
    sys.stdout.write('\n')


if __name__ == '__main__':
    main()
