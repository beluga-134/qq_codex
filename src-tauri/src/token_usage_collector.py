# 「最近」栏目 token 面板的采集脚本：在 WSL 里跑（Rust 侧 token_usage.rs 经 include_str! 嵌进 exe，
# 启动时 wsl.exe --exec python3 - <SCAN_DAYS> <CACHE_PATH> 从 stdin 喂进去）。只用标准库，3.8+。
# 读 ~/.pi/agent 的 key 和会话日志、打 4 家接口，stdout 只打一行 JSON；对 WSL 零写入。
# 单跑调试：python3 token_usage_collector.py 7 /mnt/e/qq_codex/qq_codex/token-usage-cache.json
import concurrent.futures, datetime, glob, json, os, re, sys, time, urllib.error, urllib.request

SCAN_DAYS = int(sys.argv[1]) if len(sys.argv) > 1 else 7
# exe 同目录的缓存文件（/mnt/<盘符>/... 形式，Windows 那边的盘），没给就全量扫
CACHE = sys.argv[2] if len(sys.argv) > 2 else ''
HOME = os.path.expanduser('~')
AGENT = HOME + '/.pi/agent'
TIMEOUT = 12
out = {'generatedAt': int(time.time() * 1000), 'errors': {}}

now = datetime.datetime.now()
today = now.replace(hour=0, minute=0, second=0, microsecond=0)
since = today - datetime.timedelta(days=SCAN_DAYS)
since_local = since.astimezone()  # 带时区，和下面 astimezone() 后的时间戳同一口径
out['today'] = today.strftime('%Y-%m-%d')
out['todayStartMs'] = int(today.timestamp() * 1000)

# ---- 1. 本地会话日志：按天 / 厂家 / 模型汇总 token（只扫最近 SCAN_DAYS 天改过的文件）----
PROVIDER_MODEL = re.compile(rb'"provider":"([^"]+)","model":"([^"]+)","usage":\{')
TIMESTAMP = re.compile(rb'"timestamp":"([^"]+)"')
days = {}
hours = {}
errors = []
FIELDS = ('input', 'output', 'cacheRead', 'cacheWrite', 'total', 'calls', 'peakCny', 'offPeakCny')
COST_FIELDS = frozenset(('peakCny', 'offPeakCny'))
# 旧缓存没有逐请求峰谷费用，或 v2 曾把未计价项目误存成 0：schema 升级后强制重扫
CACHE_SCHEMA = 3
# 近 24h 按小时桶数（键 YYYY-MM-DD-HH），只收最近一天多的记录
now_dt = datetime.datetime.now().astimezone()
since_24h = now_dt - datetime.timedelta(hours=24)
out['hours24'] = [(now_dt - datetime.timedelta(hours=i)).strftime('%Y-%m-%d-%H') for i in range(24)]
cache = {}
pricing_cache = None
if CACHE:
    try:
        with open(CACHE, encoding='utf-8') as fh:
            saved = json.load(fh)
        cache = (saved.get('files') or {}) if int(saved.get('schema') or 0) == CACHE_SCHEMA else {}
        pricing_cache = saved.get('pricing')
    except Exception:
        cache = {}
new_cache = {}
PRICING_TTL_MS = 6 * 3600 * 1000  # 价目表 1.1MB、要下 5 秒，半年都不会变一次：6 小时复用一次缓存的


def blank():
    rec = dict.fromkeys(FIELDS, 0)
    # None = 没有采用官方价目；不能和“算了但金额为 0”混为一谈
    rec['peakCny'] = None
    rec['offPeakCny'] = None
    return rec


def merge(into, buckets):
    for key, provs in buckets.items():
        for prov, models in provs.items():
            for model, rec in models.items():
                tgt = into.setdefault(key, {}).setdefault(prov, {}).setdefault(model, blank())
                for k in FIELDS:
                    if k in COST_FIELDS:
                        value = rec.get(k)
                        if value is None:
                            continue
                        if tgt[k] is None:
                            tgt[k] = 0.0
                        # token 数是整数，峰谷费用是小数；不能把分/厘钱截没
                        tgt[k] += float(value)
                    else:
                        tgt[k] += int(rec.get(k) or 0)


# 官方国内人民币价目（每百万 token）。Kimi 当前 K3 系列不分峰谷；DeepSeek 空闲价为高峰价的一半。
# Kimi 缓存写按自动缓存的默认 5min 档；缓存读、写和普通输入是互斥计费项。
KIMI_PRICES = {
    'kimi-k3.1-pro': (13.0, 68.0, 1.3, 13.0),
    'kimi-k3.1-pro-highspeed': (26.0, 136.0, 1.3, 26.0),
    'kimi-k3': (20.0, 100.0, 2.0, 20.0),
}
# 每项：普通输入、输出、缓存读；旧 Flash 名仍按 Flash 价。
DEEPSEEK_PRICES = {
    'deepseek-flash': ((2.0, 8.0, 0.04), (1.0, 4.0, 0.02)),
    'deepseek-v4-flash': ((2.0, 8.0, 0.04), (1.0, 4.0, 0.02)),
    'deepseek-v4-flash-vision-exp': ((2.0, 8.0, 0.04), (1.0, 4.0, 0.02)),
    'deepseek-v4-pro': ((9.0, 27.0, 0.30), (4.5, 13.5, 0.15)),
}
# 国务院 2026 年放假安排；DeepSeek 法定节假日全天按空闲价。
CN_HOLIDAYS_2026 = set()
for _start, _end in (
        ('2026-01-01', '2026-01-03'), ('2026-02-15', '2026-02-23'),
        ('2026-04-04', '2026-04-06'), ('2026-05-01', '2026-05-05'),
        ('2026-06-19', '2026-06-21'), ('2026-09-25', '2026-09-27'),
        ('2026-10-01', '2026-10-07')):
    _d = datetime.date.fromisoformat(_start)
    _end_date = datetime.date.fromisoformat(_end)
    while _d <= _end_date:
        CN_HOLIDAYS_2026.add(_d.isoformat())
        _d += datetime.timedelta(days=1)
BEIJING_TZ = datetime.timezone(datetime.timedelta(hours=8))


def official_cost(prov, model, inp, outp, cr, cw, dt):
    """逐请求算官方价：返回 (高峰元, 空闲元)，价目没收录返回 (None, None)。"""
    if prov == 'moonshotai-cn':
        price = KIMI_PRICES.get(model)
        if not price:
            return None, None
        pi, po, pr, pw = price
        cost = (inp * pi + outp * po + cr * pr + cw * pw) / 1e6
        return cost, 0.0  # Kimi 当前统一价，全部记在高峰项；界面不显示峰谷拆分
    if prov == 'deepseek' and model in DEEPSEEK_PRICES:
        bj = dt.astimezone(BEIJING_TZ)
        peak = bj.weekday() < 5 and bj.date().isoformat() not in CN_HOLIDAYS_2026 \
            and (9 <= bj.hour < 12 or 14 <= bj.hour < 18)
        pi, po, pr = DEEPSEEK_PRICES[model][0 if peak else 1]
        cost = ((inp + cw) * pi + outp * po + cr * pr) / 1e6
        return (cost, 0.0) if peak else (0.0, cost)
    return None, None


try:
    for path in glob.glob(AGENT + '/sessions/*/*.jsonl'):
        try:
            st = os.stat(path)
            if st.st_mtime < since.timestamp():
                continue
            hit = cache.get(path)
            if hit and hit.get('size') == st.st_size and hit.get('mtime') == int(st.st_mtime) \
                    and hit.get('days') is not None and hit.get('hours') is not None:
                # 文件没动过：上次算过的直接拿来用，省掉 7 天 ~100MB 的重扫
                merge(days, hit['days'])
                merge(hours, hit['hours'])
                new_cache[path] = hit
                continue
            one = {}
            one_hours = {}
            with open(path, 'rb') as fh:
                for line in fh:
                    if b'"usage"' not in line or b'"role":"assistant"' not in line:
                        continue
                    m = PROVIDER_MODEL.search(line)
                    ts = TIMESTAMP.search(line) if m else None
                    if not m or not ts:
                        continue
                    try:
                        dt = datetime.datetime.fromisoformat(ts.group(1).decode().replace('Z', '+00:00')).astimezone()
                    except Exception:
                        continue
                    if dt < since_local:
                        continue
                    # usage 对象很小（含 cost 子对象），括号配对截出来单独解析，省得整行 json.loads
                    start = m.end() - 1
                    depth = 0
                    end = -1
                    for i in range(start, min(len(line), start + 4000)):
                        c = line[i]
                        if c == 123:
                            depth += 1
                        elif c == 125:
                            depth -= 1
                            if depth == 0:
                                end = i + 1
                                break
                    if end < 0:
                        continue
                    try:
                        u = json.loads(line[start:end])
                    except Exception:
                        continue
                    inp = int(u.get('input') or 0)
                    outp = int(u.get('output') or 0)
                    cr = int(u.get('cacheRead') or 0)
                    cw = int(u.get('cacheWrite') or 0)
                    prov = m.group(1).decode('utf-8', 'replace')
                    model = m.group(2).decode('utf-8', 'replace')
                    total_tokens = int(u.get('totalTokens') or (inp + outp + cr + cw))
                    peak_cost, off_peak_cost = official_cost(prov, model, inp, outp, cr, cw, dt)
                    # 天桶必记；最近 24h 的再记一份小时桶
                    targets = [one.setdefault(dt.strftime('%Y-%m-%d'), {}).setdefault(prov, {}).setdefault(model, blank())]
                    if dt >= since_24h:
                        targets.append(one_hours.setdefault(dt.strftime('%Y-%m-%d-%H'), {}).setdefault(prov, {}).setdefault(model, blank()))
                    for tgt in targets:
                        tgt['input'] += inp
                        tgt['output'] += outp
                        tgt['cacheRead'] += cr
                        tgt['cacheWrite'] += cw
                        tgt['total'] += total_tokens
                        tgt['calls'] += 1
                        if peak_cost is not None:
                            if tgt['peakCny'] is None:
                                tgt['peakCny'] = 0.0
                                tgt['offPeakCny'] = 0.0
                            tgt['peakCny'] += peak_cost
                            tgt['offPeakCny'] += off_peak_cost
            merge(days, one)
            merge(hours, one_hours)
            new_cache[path] = {'size': st.st_size, 'mtime': int(st.st_mtime), 'days': one, 'hours': one_hours}
        except Exception as e:
            errors.append('%s: %s' % (os.path.basename(path), e))
except Exception as e:
    errors.append(str(e))
out['days'] = days
out['hours'] = hours
if errors:
    out['errors']['sessions'] = '; '.join(errors[:5])

# ---- 2. 从 pi 的配置里拿 4 家 key（只在本机内存里过一遍，不落盘不打印）----
keys = {}
try:
    with open(AGENT + '/models.json', encoding='utf-8') as fh:
        providers = json.load(fh).get('providers') or {}
    with open(AGENT + '/auth.json', encoding='utf-8') as fh:
        auth = json.load(fh)
    keys['openlux'] = (providers.get('openlux') or {}).get('apiKey')
    keys['deepseek'] = (providers.get('deepseek') or {}).get('apiKey')
    keys['zai'] = (auth.get('zai-coding-cn') or {}).get('key')
    keys['kimi'] = (auth.get('moonshotai-cn') or {}).get('key')
except Exception as e:
    out['errors']['keys'] = str(e)


def get(url, key=None):
    headers = {'Accept': 'application/json', 'User-Agent': 'oicq-token-usage/1.0'}
    if key:
        headers['Authorization'] = 'Bearer ' + key
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
        return json.loads(resp.read().decode('utf-8'))


def http_error(e):
    # HTTPError 带响应体，截 200 字符方便看是 key 失效还是欠费
    if isinstance(e, urllib.error.HTTPError):
        try:
            body = e.read().decode('utf-8', 'replace')[:200]
        except Exception:
            body = ''
        return ('HTTP %s %s' % (e.code, body)).strip()
    return str(e)


# ---- 3. 四家接口并发打，谁慢谁等自己，不排队 ----
pricing_box = {}


def fetch_zai():
    if not keys.get('zai'):
        return {'error': 'auth.json 里没有 zai-coding-cn 的 key'}
    try:
        data = get('https://open.bigmodel.cn/api/monitor/usage/quota/limit', keys['zai']).get('data') or {}
        limits = data.get('limits') or []
        result = {'level': data.get('level'), 'windows': [
            {'unit': w.get('unit'), 'number': w.get('number'), 'current': w.get('currentValue'), 'limit': w.get('usage'),
             'remaining': w.get('remaining'), 'percentage': w.get('percentage'), 'resetAtMs': w.get('nextResetTime')}
            for w in limits]}
        if not limits:
            result['error'] = '接口没返回配额窗口'
        return result
    except Exception as e:
        return {'error': http_error(e)}


def fetch_kimi():
    if not keys.get('kimi'):
        return {'error': 'auth.json 里没有 moonshotai-cn 的 key'}
    try:
        data = get('https://api.moonshot.cn/v1/users/me/balance', keys['kimi']).get('data') or {}
        return {'availableBalance': data.get('available_balance')}
    except Exception as e:
        return {'error': http_error(e)}


def fetch_deepseek():
    if not keys.get('deepseek'):
        return {'error': 'models.json 里没有 deepseek 的 apiKey'}
    try:
        data = get('https://api.deepseek.com/user/balance', keys['deepseek'])
        infos = data.get('balance_infos') or []
        cny = next((i for i in infos if i.get('currency') == 'CNY'), infos[0] if infos else {})
        total = cny.get('total_balance')
        return {'isAvailable': data.get('is_available'), 'totalBalance': float(total) if total is not None else None}
    except Exception as e:
        return {'error': http_error(e)}


def fetch_openlux():
    # 走 openlux 自己的用量接口（one-api 风格的 billing 两个端点，只认 key）。
    # total_usage 的单位是美分（one-api/new-api 沿用 OpenAI 旧账单接口的口径；实测 31 万 token 的
    # gemini-4-carbon 请求涨了 9.32 = 310771 × $2/M × 0.15 分组倍率 × 100），这里换成美元。
    if not keys.get('openlux'):
        return {'error': 'models.json 里没有 openlux 的 apiKey'}
    try:
        usage = get('https://api.openlux.ai/v1/dashboard/billing/usage', keys['openlux'])
        total = usage.get('total_usage')
        token_name = None
        group = None
        try:
            sub = get('https://api.openlux.ai/v1/dashboard/billing/subscription', keys['openlux'])
            token_name = sub.get('token_name')
            group = sub.get('group')
        except Exception:
            pass
        return {'totalUsd': float(total) / 100.0 if total is not None else None, 'tokenName': token_name, 'group': group}
    except Exception as e:
        return {'error': http_error(e)}


def fetch_pricing():
    # 公开接口，不用 key。整张表 1.1MB 要下 5 秒，缓存 6 小时内的直接用（存在 exe 同目录的缓存文件里）
    global pricing_cache
    fresh = pricing_cache if isinstance(pricing_cache, dict) and \
        int(time.time() * 1000) - int(pricing_cache.get('fetchedAt') or 0) < PRICING_TTL_MS else None
    if not fresh:
        pricing = get('https://api.openlux.ai/api/pricing')
        table = {}
        for m in pricing.get('data') or []:
            table[m.get('model_name')] = {k: m.get(k) for k in (
                'quota_type', 'model_ratio', 'model_price', 'completion_ratio', 'cache_ratio',
                'cache_creation_ratio', 'cache_creation_5m_ratio', 'enable_groups')}
        fresh = {'fetchedAt': int(time.time() * 1000), 'ratios': pricing.get('group_ratio') or {}, 'table': table}
    pricing_cache = fresh
    pricing_box['ratios'] = fresh.get('ratios') or {}
    pricing_box['table'] = fresh.get('table') or {}


jobs = {'zai': fetch_zai, 'kimi': fetch_kimi, 'deepseek': fetch_deepseek, 'openlux': fetch_openlux}
with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
    futures = {name: pool.submit(fn) for name, fn in jobs.items()}
    pricing_future = pool.submit(fetch_pricing)
    for name, future in futures.items():
        out[name] = future.result()
    try:
        pricing_future.result()
    except Exception as e:
        out['errors']['pricing'] = http_error(e)

# ---- 4. openlux 价目：给本地日志里每个模型估算美元费用 ----
# one-api/new-api 口径：quota_type 0 = 按 token，model_ratio 1 = $2 / 1M 输入，输出再乘 completion_ratio，
# 缓存读乘 cache_ratio，缓存写乘 cache_creation_ratio（claude 只有 5 分钟档）；quota_type 1 = 按次，model_price 美元/次。
# 再乘分组倍率：key 在 default（自动）分组，实际走哪个分组接口不告诉，实测 gemini-4-carbon 走的是它
# 可用分组里倍率最低的那个（Anti-Gemini-2 ×0.15），所以按“该模型可用分组里的最低倍率”估。
# 接口给的累计值本身已含真实倍率，这里只是为了让“按模型”那几行能跟上人民币。
ratios = pricing_box.get('ratios') or {}
table = pricing_box.get('table') or {}
buckets = list(days.items()) + list(hours.items())
for day, provs in buckets:
    for model, rec in (provs.get('openlux') or {}).items():
        price = table.get(model)
        if not price:
            continue
        groups = [g for g in (price.get('enable_groups') or []) if g in ratios]
        group = min(groups, key=lambda g: float(ratios[g])) if groups else None
        ratio = float(ratios[group]) if group else 1.0
        if price.get('quota_type') == 1:
            cost = rec['calls'] * float(price.get('model_price') or 0)
        else:
            unit = float(price.get('model_ratio') or 0) * 2.0 / 1e6
            cache_r = float(price.get('cache_ratio') or 0)
            cache_w = price.get('cache_creation_ratio')
            if cache_w is None:
                cache_w = price.get('cache_creation_5m_ratio')
            cache_w = float(cache_w or 0)
            cost = (rec['input'] + rec['cacheRead'] * cache_r + rec['cacheWrite'] * cache_w) * unit \
                + rec['output'] * unit * float(price.get('completion_ratio') or 1)
        rec['costUsd'] = cost * ratio
        rec['costRatio'] = ratio
        rec['costGroup'] = group

if CACHE:
    try:
        with open(CACHE, 'w', encoding='utf-8') as fh:
            json.dump({'schema': CACHE_SCHEMA, 'files': new_cache, 'pricing': pricing_cache}, fh)
    except Exception as e:
        out['errors']['cache'] = str(e)

# stdout 走管道时 locale 可能是 POSIX，用 buffer 写 UTF-8 字节最稳
sys.stdout.buffer.write(json.dumps(out, ensure_ascii=False).encode('utf-8'))
sys.stdout.buffer.write(b'\n')
