"""
任务拆分助手 — 后端 v2
核心思路：不只是记任务，而是帮用户看清每一步具体该干什么，降低"从想到做"的阻力。
- 强化 Prompt：禁止鸡汤模板，每步必须是零门槛的具体动作
- 健壮解析：去除 <think> 块，找最大 JSON，多级兜底
- 配置热更新：保存即生效，无需重启
- 支持"测试连接"：一键验证 Key/网络/模型
"""
import json
import os
import re
import sqlite3
import time
import uuid
from threading import Lock
from flask import Flask, render_template, request, jsonify
import requests

app = Flask(__name__)

BASE_DIR    = os.path.dirname(os.path.abspath(__file__))
DATA_DIR    = os.path.join(BASE_DIR, "data")
os.makedirs(DATA_DIR, exist_ok=True)
DATA_FILE   = os.path.join(DATA_DIR, "tasks.db")
CONFIG_FILE = os.path.join(BASE_DIR, ".server_config.json")

# ===================== 访客模式限流 =====================
from collections import defaultdict
# 访客公用 Key —— 仅限 DeepSeek-R1-0528-Qwen3-8B / Qwen3-8B 两个免费模型
# 用户新建，请勿挪作他用
GUEST_API_KEY  = os.environ.get("TB_GUEST_KEY", "sk-wtfmritfkirzmokyxteospqmxsovvpufkopqlplslmxhaxly")
GUEST_MODEL    = "Qwen/Qwen3-8B"
GUEST_ALLOWED_MODELS = {
    "Qwen/Qwen3-8B",
    "deepseek-ai/DeepSeek-R1-0528-Qwen3-8B",
}
GUEST_DAILY_IP   = 10     # 每 IP 每天最多 10 次
GUEST_DAILY_TOT  = 1000   # 全服务器每天最多 1000 次
GUEST_RPM        = 3      # 每 IP 每分钟
GUEST_MAX_INPUT  = 5000   # 单次输入最大字符
GUEST_MAX_TOKENS = 1000   # 模型最大输出 tokens
GUEST_TIMEOUT    = 30     # 请求超时(秒)

_guest_log = defaultdict(list)  # IP -> [timestamp, ...]

def guest_rate_check(ip: str) -> tuple:
    """返回 (ok, err_msg)"""
    now = time.time()
    # 清理过期
    for k in list(_guest_log.keys()):
        _guest_log[k] = [t for t in _guest_log[k] if now - t < 86400]
        if not _guest_log[k]:
            del _guest_log[k]
    total = sum(len(v) for v in _guest_log.values())
    if total >= GUEST_DAILY_TOT:
        return False, "全服务器今日免费额度已用完，请明日再试"
    ip_day = _guest_log[ip]
    if len(ip_day) >= GUEST_DAILY_IP:
        return False, f"本IP今日已用完{GUEST_DAILY_IP}次免费额度，请明日再试或配置自己的API Key"
    ip_min = [t for t in ip_day if now - t < 60]
    if len(ip_min) >= GUEST_RPM:
        wait = int(60 - (now - min(ip_min)))
        return False, f"请等待{wait}秒后再试（每分钟最多{GUEST_RPM}次）"
    _guest_log[ip].append(now)
    return True, ""

# ===================== 服务商预设 =====================
PROVIDERS = {
    "deepseek": {
        "name": "DeepSeek",
        "home": "https://platform.deepseek.com",
        "base_url": "https://api.deepseek.com",
        "default_model": "deepseek-chat",
        "models": [
            {"id": "deepseek-chat",     "label": "DeepSeek-V3 (通用)",  "tag": "推荐"},
            {"id": "deepseek-reasoner", "label": "DeepSeek-R1 (推理)",  "tag": "深度思考"},
        ],
    },
    "siliconflow": {
        "name": "硅基流动",
        "home": "https://cloud.siliconflow.cn",
        "base_url": "https://api.siliconflow.cn",
        "default_model": "deepseek-ai/DeepSeek-V3",
        "models": [
            {"id": "deepseek-ai/DeepSeek-V3",       "label": "DeepSeek-V3 (付费)",  "tag": "推荐"},
            {"id": "deepseek-ai/DeepSeek-R1",       "label": "DeepSeek-R1 (付费)",  "tag": "深度思考"},
            {"id": "Qwen/Qwen2.5-7B-Instruct",      "label": "Qwen2.5-7B",         "tag": "免费"},
            {"id": "Qwen/Qwen2.5-32B-Instruct",     "label": "Qwen2.5-32B",        "tag": "免费"},
            {"id": "Qwen/Qwen3-235B-A22B-Instruct", "label": "Qwen3-235B-A22B",    "tag": "免费"},
            {"id": "Pro/deepseek-ai/DeepSeek-V3",   "label": "DeepSeek-V3 (Pro)",  "tag": "加速"},
            {"id": "Pro/deepseek-ai/DeepSeek-R1",   "label": "DeepSeek-R1 (Pro)",  "tag": "加速"},
        ],
    },
    "openai": {
        "name": "OpenAI",
        "home": "https://platform.openai.com",
        "base_url": "https://api.openai.com",
        "default_model": "gpt-4o-mini",
        "models": [
            {"id": "gpt-4o-mini", "label": "GPT-4o mini",  "tag": "便宜"},
            {"id": "gpt-4o",      "label": "GPT-4o",       "tag": "强"},
            {"id": "o1-mini",     "label": "o1-mini",      "tag": "推理"},
        ],
    },
    "custom": {
        "name": "自定义 (OpenAI 兼容)",
        "home": "",
        "base_url": "",
        "default_model": "",
        "models": [],
    },
}

# ===================== 配置管理 =====================
_config_lock = Lock()
_runtime_config = None

def default_config():
    return {
        "provider": "deepseek",
        "base_url": PROVIDERS["deepseek"]["base_url"],
        "model": PROVIDERS["deepseek"]["default_model"],
        "api_key": "",
    }

def get_config():
    global _runtime_config
    with _config_lock:
        if _runtime_config is None:
            _runtime_config = default_config()
        return dict(_runtime_config)

def set_config(cfg: dict):
    global _runtime_config
    with _config_lock:
        _runtime_config = dict(cfg)

def save_config():
    cfg = get_config()
    with open(CONFIG_FILE, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)

def load_config():
    if os.path.exists(CONFIG_FILE):
        try:
            with open(CONFIG_FILE, "r", encoding="utf-8") as f:
                disk = json.load(f)
                merged = default_config()
                for k in ("provider", "base_url", "model", "api_key"):
                    if k in disk and disk[k]:
                        merged[k] = disk[k]
                # 预设服务商标定 base_url
                p = merged.get("provider", "deepseek")
                if p != "custom" and p in PROVIDERS:
                    merged["base_url"] = PROVIDERS[p]["base_url"]
                return merged
        except Exception as e:
            print(f"[CONFIG] 读取磁盘失败: {e}")
    return default_config()

# 启动时加载
set_config(load_config())
init_cfg = get_config()
print(f"[CONFIG] provider={init_cfg['provider']}  model={init_cfg['model']}  "
      f"has_key={'是' if init_cfg['api_key'] else '否'}")

# ===================== 数据存储 (SQLite) =====================
_db_lock = Lock()

def _db_connect():
    conn = sqlite3.connect(DATA_FILE)
    conn.row_factory = sqlite3.Row
    return conn

def _init_db():
    """启动时建表 + 把旧 JSON 文件一次性迁移到 SQLite"""
    with _db_connect() as conn:
        conn.execute("""
            CREATE TABLE IF NOT EXISTS tasks (
                id         TEXT PRIMARY KEY,
                title      TEXT NOT NULL,
                guidance   TEXT,
                steps_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS quadrant_items (
                id         TEXT PRIMARY KEY,
                task_text  TEXT NOT NULL,
                quadrant   INTEGER NOT NULL,
                created_at TEXT NOT NULL
            )
        """)
        conn.commit()
    # 一次性迁移：把旧的 tasks_data.json 导入（如果 SQLite 是空的）
    legacy = os.path.join(BASE_DIR, "tasks_data.json")
    if os.path.exists(legacy):
        try:
            with open(legacy, "r", encoding="utf-8") as f:
                legacy_data = json.load(f)
            if isinstance(legacy_data, list) and legacy_data:
                with _db_lock, _db_connect() as conn:
                    cur = conn.execute("SELECT COUNT(*) FROM tasks")
                    if cur.fetchone()[0] == 0:
                        for t in legacy_data:
                            if not t.get("id"):
                                continue
                            conn.execute(
                                "INSERT OR REPLACE INTO tasks (id, title, guidance, steps_json, created_at) VALUES (?, ?, ?, ?, ?)",
                                (
                                    t.get("id", uuid.uuid4().hex[:14]),
                                    t.get("title", ""),
                                    t.get("guidance"),
                                    json.dumps(t.get("steps", []), ensure_ascii=False),
                                    t.get("created_at", time.strftime("%Y-%m-%d %H:%M:%S")),
                                ),
                            )
                        conn.commit()
                        print(f"[MIGRATE] 从 tasks_data.json 迁入 {len(legacy_data)} 条历史数据")
                # 迁移成功后备份原文件
                os.rename(legacy, legacy + ".bak")
        except Exception as e:
            print(f"[MIGRATE WARN] 旧数据迁移失败（忽略）：{e}")

_init_db()

def load_tasks():
    """读取所有任务，按创建时间倒序"""
    try:
        with _db_connect() as conn:
            rows = conn.execute(
                "SELECT id, title, guidance, steps_json, created_at FROM tasks ORDER BY created_at DESC"
            ).fetchall()
        result = []
        for r in rows:
            try:
                steps = json.loads(r["steps_json"])
            except Exception:
                steps = []
            result.append({
                "id":         r["id"],
                "title":      r["title"],
                "guidance":   r["guidance"],
                "steps":      steps,
                "created_at": r["created_at"],
            })
        return result
    except Exception as e:
        print(f"[DATA] 读取失败: {e}")
        return []

def write_tasks(tasks):
    """整体覆盖（保留签名兼容旧调用方）"""
    with _db_lock:
        with _db_connect() as conn:
            conn.execute("DELETE FROM tasks")
            for t in tasks:
                if not t.get("id"):
                    continue
                conn.execute(
                    "INSERT INTO tasks (id, title, guidance, steps_json, created_at) VALUES (?, ?, ?, ?, ?)",
                    (
                        t.get("id"),
                        t.get("title", ""),
                        t.get("guidance"),
                        json.dumps(t.get("steps", []), ensure_ascii=False),
                        t.get("created_at", time.strftime("%Y-%m-%d %H:%M:%S")),
                    ),
                )
            conn.commit()

# ===================== System Prompt =====================
SYSTEM_PROMPT = """你是一个"从想到做的教练"。用户说一件想做的事，你帮 ta 拆成 3~7 个现在就能动手的微小步骤。

## 你的核心价值
你不是一个待办清单生成器。你的价值在于：
- 把一件模糊的事拆成"眼睛看得到、手摸得着"的下一步
- 让用户知道：做这件事，第一下落在哪
- 用户卡住往往不是因为懒，而是因为"不知道接下来该干嘛"——你给出方向

## 输出规则（必须遵守）
1. 只输出 JSON，不要任何前缀/后缀/解释/Markdown 标记。
2. 每一步必须是**具体动作 + 具体对象**。反例（绝对禁止）：
   - 「开始做这件事」「认真执行」「推进一下」——太空泛
   - 「拿出便签写下来」「深呼吸」「记住目标」——纯鸡汤
   - 「继续完成 XX」「接着刚才的做」——看不到动作
   正例：
   - 「打开浏览器，搜索『Python Flask 入门教程』」
   - 「打开备忘录，写下这次旅行的预算上限（一个数字）」
   - 「下载 VS Code 安装包到桌面」
3. 第一步必须是**零门槛**——不需要任何前置知识或准备，用户 5 秒内就能开始。
4. 至少 3 个步骤里必须嵌入用户原话中的**具体名词**（产品名/平台/场景/人物），让用户感觉你在认真对待 ta 的话，而不是换了个任务名。
5. 如果用户的描述很模糊（比如"做个 App"但没说做什么类型、给谁用），在 guidance 字段里给一句**可操作的方向建议**，不超过 30 字。描述已具体则 guidance 为空字符串 ""。
6. 每步 6~30 字。
7. 步骤数量根据任务复杂度自适应：
   - 简单（如"整理桌面"）：3~4 步
   - 中等（如"学吉他"）：4~5 步
   - 复杂（如"开发一个外卖 App"）：5~7 步

## 输出格式（只此一种，别无他物）

你的回复**只能是一个完整的 JSON 对象**,不要在它前面/后面加任何字符(无注释、无解释、无代码块)。

{"guidance":"方向建议或空字符串","steps":["步骤1","步骤2",...]}

**JSON 完整性铁律(违反即算错)**：
1. 每步必须用英文双引号 `"` 包裹,相临步骤之间必须有且仅有一个半角逗号 `,`
2. steps 数组里**绝对不允许**：
   - 空字符串 `""`(即使你"想删一步",也要把它从数组里删,不能留空壳)
   - 单独的 `,` 项
   - 多余的尾随逗号(`[..., "step3"]` 后不能再 `,`)
3. guidance 字段的值如果是空,就严格写 `""`,**不要省略这个字段**
4. 整个 JSON 的开头必须是 `{`,结尾必须是 `}`,且必须一一闭合。不要在数组或对象后面再追加任何 `]` `}` 之类的垃圾
5. 不要用 ```json``` 等任何 Markdown 标记包裹

如果不小心写出了破 JSON,你的输出是废的,所以每写完一步都要在心里检查一遍:有没多余 `,`?有没丢 `,`?有没多余 `,}}`?
"""

USER_PROMPT_TEMPLATE = """用户想做的事：{title}

请按 JSON 格式给出拆分结果。"""

# ===================== AI 调用 =====================
def _strip_think(text: str) -> str:
    # 去掉 R1 模型的 <think>...</think> 及其变体
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL | re.IGNORECASE)
    text = re.sub(r"<think>.*$", "", text, flags=re.DOTALL | re.IGNORECASE)
    return text.strip()

def _extract_largest_json(text: str) -> str:
    """找文本中最大的合法 { ... } 块（处理嵌套）"""
    candidates = []
    depth = 0
    start = -1
    in_str = False
    escaped = False
    for i, ch in enumerate(text):
        if escaped:
            escaped = False; continue
        if ch == "\\":
            escaped = True; continue
        if ch == '"':
            in_str = not in_str; continue
        if in_str:
            continue
        if ch == "{":
            if depth == 0:
                start = i
            depth += 1
        elif ch == "}":
            if depth > 0:
                depth -= 1
                if depth == 0 and start >= 0:
                    candidates.append(text[start:i+1])
                    start = -1
    if not candidates:
        return ""
    candidates.sort(key=len, reverse=True)
    return candidates[0]

def _parse(raw: str):
    """从 AI 返回的文本中提取 steps + guidance。多级兜底。"""
    if not raw or not raw.strip():
        raise RuntimeError("模型返回了空内容")

    text = _strip_think(raw)

    def _try_json(s: str):
        s = s.strip()
        if not s:
            return None
        # 去掉模型偶尔在前面加的客气话
        s_clean = re.sub(r"^(好的[，,，]?|以下是|下面是|OK[，,，]?)\s*", "", s)
        try:
            obj = json.loads(s_clean)
            if isinstance(obj, dict) and isinstance(obj.get("steps"), list):
                steps = [str(x).strip() for x in obj["steps"] if str(x).strip()]
                if steps:
                    g = str(obj.get("guidance", "")).strip()
                    return steps, g
        except Exception:
            pass
        return None

    # L1: 直接 JSON
    r = _try_json(text)
    if r: return r

    # L2: 去掉 ```json ... ``` 包裹
    md = re.search(r"```(?:json)?\s*\n?([\s\S]*?)\n?```", text)
    if md:
        r = _try_json(md.group(1))
        if r: return r

    # L3: 找文本中最大的 JSON 块
    biggest = _extract_largest_json(text)
    if biggest:
        r = _try_json(biggest)
        if r: return r

    # L4: 修复常见 JSON 格式问题后重试
    fixed = text
    fixed = re.sub(r",\s*([}\]])", r"\1", fixed)  # 去掉尾部逗号
    fixed = re.sub(r'(?<!\\)"steps"\s*:\s*', '"steps": ', fixed)  # 确保 steps key 有双引号
    r = _try_json(fixed)
    if r: return r

    # L5: 从整段文本找 pattern: "steps": [...]
    pattern = r'"steps"\s*:\s*\[([\s\S]*?)\](?=\s*[,}])'
    steps_match = re.search(pattern, text)
    if steps_match:
        import ast
        try:
            raw_steps = ast.literal_eval("[" + steps_match.group(1) + "]")
            steps = [str(s).strip() for s in raw_steps if str(s).strip()]
            if steps:
                # 尝试取 guidance
                g = ""
                gm = re.search(r'"guidance"\s*:\s*"([^"]*)"', text)
                if gm:
                    g = gm.group(1).strip()
                return steps, g
        except Exception:
            pass

    # L5.6: 引号捞取——模型返回语法错误(多 } ,,)" 等)但中文步骤文本还在引号里
    quoted = re.findall(r'"([^"]{5,300})"', text)
    steps = []
    for s in quoted:
        s2 = s.strip()
        # 必须有中文(至少2个汉字)且长度够才像步骤
        if not re.search(r'[\u4e00-\u9fff]{2,}', s2):
            continue
        if s2 not in steps:
            steps.append(s2)
    if 2 <= len(steps) <= 12:
        return steps, ""

    # L6: 按行/编号提取
    lines = []
    for line in text.split("\n"):
        ln = line.strip()
        if not ln:
            continue
        ln = re.sub(r"^[\d]+[\.\)、\s]+", "", ln)
        ln = re.sub(r"^[一二三四五六七八九十]+[\.\)、\s]+", "", ln)
        ln = re.sub(r"^[\(（][\d一二三四五六七八九十]+[\)）]\s*", "", ln)
        ln = re.sub(r"^[-*•]\s*", "", ln)
        ln = ln.strip().strip('"').strip("'")
        if (ln and len(ln) >= 4 and
                not ln.startswith("{") and
                not ln.startswith("[") and
                "step" not in ln.lower()[:8] and
                not re.match(r"^(好的|下面|以下是)", ln)):
            lines.append(ln)
    if len(lines) >= 2:
        return lines, ""

    # L7: 兜底——整段当一步
    if text.strip():
        return [text.strip()[:200]], ""

    raise RuntimeError("无法从模型输出中解析出步骤，请换一个更强的模型试试")

def _call_llm(messages, temperature=0.7, max_tokens=1000, timeout=45, cfg=None):
    if cfg is None:
        cfg = get_config()
    api_key = cfg.get("api_key", "")
    base_url = (cfg.get("base_url") or "").rstrip("/")
    model = cfg.get("model", "")

    if not api_key:
        raise RuntimeError("API_KEY_MISSING")
    if not base_url:
        raise RuntimeError("接口地址未配置")
    if not model:
        raise RuntimeError("未选择模型")
    # 访客 Key 只能调用白名单模型
    if api_key == GUEST_API_KEY and model not in GUEST_ALLOWED_MODELS:
        raise RuntimeError(f"该 Key 仅限指定模型使用")

    url = f"{base_url}/v1/chat/completions"
    payload = {
        "model": model,
        "messages": messages,
        "temperature": temperature,
        "max_tokens": max_tokens,
        "stream": False,
    }
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }

    try:
        resp = requests.post(url, headers=headers, json=payload, timeout=timeout)
    except requests.RequestException as e:
        raise RuntimeError(f"网络请求失败：{e}")

    if resp.status_code != 200:
        detail = ""
        try:
            err = resp.json()
            detail = (err.get("error", {}) or {})
            if isinstance(detail, dict):
                detail = detail.get("message", "")
            detail = detail or err.get("message", "") or resp.text[:200]
        except Exception:
            detail = resp.text[:200]
        raise RuntimeError(f"API {resp.status_code}：{detail}")

    return resp.json()

def break_task(title: str, guest_mode: bool = False):
    cfg = get_config()
    if guest_mode:
        # 访客模式：忽略用户配置，用服务器公用 Key + 固定模型
        cfg = {**cfg, "api_key": GUEST_API_KEY, "base_url": "https://api.siliconflow.cn",
               "model": GUEST_MODEL, "provider": "siliconflow"}
    print(f"[API] provider={cfg['provider']} model={cfg['model']} guest={guest_mode} task='{title[:30]}'")

    messages = [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user",   "content": USER_PROMPT_TEMPLATE.format(title=title)},
    ]
    max_tk = GUEST_MAX_TOKENS if guest_mode else 1000
    timeout = GUEST_TIMEOUT if guest_mode else 45
    data = _call_llm(messages, temperature=0.8, max_tokens=max_tk, timeout=timeout, cfg=cfg)

    if not data.get("choices"):
        raise RuntimeError("API 响应缺少 choices 字段")

    raw = (data["choices"][0]["message"].get("content") or "").strip()
    print(f"[API RAW] {raw[:500]}")
    steps, guidance = _parse(raw)
    return steps, guidance

def test_connection(guest_mode: bool = False) -> dict:
    """验证配置是否有效（轻量调用）"""
    if guest_mode:
        cfg = {"provider": "siliconflow", "base_url": "https://api.siliconflow.cn",
               "model": GUEST_MODEL, "api_key": GUEST_API_KEY}
    else:
        cfg = get_config()
    if not cfg.get("api_key"):
        return {"ok": False, "error": "请先填写 API Key"}
    if not cfg.get("base_url"):
        return {"ok": False, "error": "接口地址为空"}
    if not cfg.get("model"):
        return {"ok": False, "error": "未选择模型"}

    messages = [
        {"role": "system", "content": "你是一个测试助手。"},
        {"role": "user",   "content": "回复数字 1，只回复 1。"},
    ]
    t0 = time.time()
    try:
        timeout = 15 if not guest_mode else 10
        data = _call_llm(messages, temperature=0, max_tokens=8, timeout=timeout, cfg=cfg)
        if not data.get("choices"):
            return {"ok": False, "error": "响应缺少 choices"}
        reply = (data["choices"][0]["message"].get("content") or "").strip()
        ms = int((time.time() - t0) * 1000)
        return {
            "ok": True,
            "latency_ms": ms,
            "reply": reply[:80],
            "provider": cfg["provider"],
            "model": cfg["model"],
            "guest_mode": guest_mode,
        }
    except Exception as e:
        return {"ok": False, "error": str(e),
                "provider": cfg["provider"], "model": cfg["model"], "guest_mode": guest_mode}

# ===================== 路由 =====================
@app.route("/")
def index():
    return render_template("index.html")

@app.route("/api/providers")
def api_providers():
    out = {}
    for k, v in PROVIDERS.items():
        out[k] = {
            "name": v["name"],
            "home": v["home"],
            "models": v["models"],
            "default_model": v["default_model"],
        }
    return jsonify(out)

@app.route("/api/status")
def api_status():
    cfg = get_config()
    return jsonify({
        "ai_mode": bool(cfg.get("api_key")),
        "provider": cfg["provider"],
        "model": cfg["model"],
        "base_url": cfg["base_url"],
    })

@app.route("/api/config", methods=["GET", "POST"])
def api_config():
    if request.method == "GET":
        cfg = get_config()
        key = cfg.get("api_key", "")
        preview = ""
        if key:
            if len(key) <= 8:
                preview = "*" * len(key)
            else:
                preview = key[:4] + "****" + key[-4:]
        return jsonify({
            "has_key": bool(key),
            "key_preview": preview,
            "key_full": key,  # 允许设置面板显示密钥原文
            "provider": cfg["provider"],
            "model": cfg["model"],
            "base_url": cfg["base_url"],
        })

    # POST
    data = request.get_json() or {}
    provider = (data.get("provider") or "deepseek").strip()
    if provider not in PROVIDERS:
        return jsonify({"error": f"未知服务商: {provider}"}), 400

    cur = get_config()
    new_cfg = dict(cur)
    new_cfg["provider"] = provider

    # 模型
    model = (data.get("model") or "").strip()
    if not model and provider in PROVIDERS:
        model = PROVIDERS[provider]["default_model"]
    new_cfg["model"] = model

    # base_url
    if provider == "custom":
        bu = (data.get("base_url") or "").strip().rstrip("/")
        if not bu:
            return jsonify({"error": "自定义模式必须填写接口地址"}), 400
        new_cfg["base_url"] = bu
    else:
        new_cfg["base_url"] = PROVIDERS[provider]["base_url"]

    # Key: 前端可能传空（不修改）、传新值、传 MASK（跳过）
    from_front = data.get("api_key")
    if from_front is not None and from_front.strip():
        if not from_front.startswith("*"):
            new_cfg["api_key"] = from_front.strip()

    set_config(new_cfg)
    save_config()
    final = get_config()
    return jsonify({
        "ok": True,
        "ai_mode": bool(final["api_key"]),
        "provider": final["provider"],
        "model": final["model"],
        "base_url": final["base_url"],
        "has_key": bool(final["api_key"]),
    })

@app.route("/api/test", methods=["POST"])
def api_test():
    data = request.get_json() or {}
    return jsonify(test_connection(guest_mode=bool(data.get("guest_mode"))))

@app.route("/api/tasks", methods=["GET"])
def api_get_tasks():
    return jsonify(load_tasks())

@app.route("/api/tasks", methods=["POST"])
def api_create_task():
    data = request.get_json() or {}
    title = (data.get("title") or "").strip()
    if not title:
        return jsonify({"error": "请输入要做的事"}), 400

    guest_mode = bool(data.get("guest_mode"))

    if guest_mode:
        if len(title) > GUEST_MAX_INPUT:
            return jsonify({"error": f"访客模式下输入不能超过{GUEST_MAX_INPUT}字"}), 400
        ip = request.remote_addr or "127.0.0.1"
        ok, err = guest_rate_check(ip)
        if not ok:
            used = len(_guest_log[ip])
            remaining = GUEST_DAILY_IP - used
            return jsonify({"error": err, "remaining": remaining, "code": "GUEST_LIMIT"}), 429

    if len(title) > 300:
        return jsonify({"error": "描述太长了，精简一下"}), 400

    try:
        steps, guidance = break_task(title, guest_mode=guest_mode)
    except RuntimeError as e:
        msg = str(e)
        code = "NO_KEY" if msg == "API_KEY_MISSING" else "AI_FAIL"
        return jsonify({"error": msg, "code": code}), 403 if code == "NO_KEY" else 502

    final_steps = [{"text": s, "done": False} for s in steps if s and s.strip()]
    if not final_steps:
        return jsonify({"error": "AI 没有拆出有效步骤，请换个模型或重试"}), 502

    task = {
        "id": uuid.uuid4().hex[:14],
        "title": title,
        "guidance": guidance or None,
        "steps": final_steps,
        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }
    tasks_list = load_tasks()
    tasks_list.insert(0, task)
    write_tasks(tasks_list)
    return jsonify(task), 201

@app.route("/api/tasks/manual", methods=["POST"])
def api_create_task_manual():
    """手动创建任务（不需要 AI），默认带一个占位步骤"""
    data = request.get_json() or {}
    title = (data.get("title") or "").strip()
    if not title:
        return jsonify({"error": "请输入要做的事"}), 400
    if len(title) > 300:
        return jsonify({"error": "描述太长了，精简一下"}), 400

    task = {
        "id": uuid.uuid4().hex[:14],
        "title": title,
        "guidance": None,
        "steps": [{"text": title, "done": False}],
        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }
    tasks_list = load_tasks()
    tasks_list.insert(0, task)
    write_tasks(tasks_list)
    return jsonify(task), 201

@app.route("/api/tasks/<task_id>/steps/<int:step_index>", methods=["PATCH"])
def api_toggle_step(task_id, step_index):
    tasks_list = load_tasks()
    for t in tasks_list:
        if t["id"] == task_id and 0 <= step_index < len(t["steps"]):
            t["steps"][step_index]["done"] = not t["steps"][step_index]["done"]
            write_tasks(tasks_list)
            return jsonify(t)
    return jsonify({"error": "未找到该任务或步骤"}), 404

@app.route("/api/tasks/<task_id>/steps/<int:step_index>", methods=["DELETE"])
def api_delete_step(task_id, step_index):
    """删除指定步骤"""
    tasks_list = load_tasks()
    for t in tasks_list:
        if t["id"] == task_id and 0 <= step_index < len(t["steps"]):
            del t["steps"][step_index]
            write_tasks(tasks_list)
            return jsonify(t)
    return jsonify({"error": "未找到该步骤"}), 404

@app.route("/api/tasks/<task_id>", methods=["DELETE"])
def api_delete_task(task_id):
    tasks_list = load_tasks()
    filtered = [t for t in tasks_list if t["id"] != task_id]
    if len(filtered) == len(tasks_list):
        return jsonify({"error": "未找到任务"}), 404
    write_tasks(filtered)
    return jsonify({"ok": True})

@app.route("/api/tasks/<task_id>/steps/<int:step_index>", methods=["PUT"])
def api_edit_step(task_id, step_index):
    data = request.get_json() or {}
    new_text = (data.get("text") or "").strip()
    if not new_text:
        return jsonify({"error": "步骤不能为空"}), 400
    tasks_list = load_tasks()
    for t in tasks_list:
        if t["id"] == task_id and 0 <= step_index < len(t["steps"]):
            t["steps"][step_index]["text"] = new_text
            write_tasks(tasks_list)
            return jsonify(t)
    return jsonify({"error": "未找到"}), 404

@app.route("/api/tasks/<task_id>/steps", methods=["POST"])
def api_add_step(task_id):
    """添加一个步骤，可指定 at 索引插入到指定位置"""
    data = request.get_json() or {}
    text = (data.get("text") or "").strip()
    if not text:
        return jsonify({"error": "步骤不能为空"}), 400
    at = data.get("at")
    if at is not None and isinstance(at, int) and at >= 0:
        at = int(at)
    else:
        at = None

    tasks_list = load_tasks()
    for t in tasks_list:
        if t["id"] == task_id:
            new_step = {"text": text, "done": False}
            if at is not None and at <= len(t["steps"]):
                t["steps"].insert(at, new_step)
            else:
                t["steps"].append(new_step)
            write_tasks(tasks_list)
            return jsonify(t), 201
    return jsonify({"error": "未找到任务"}), 404

# 步骤拆分的专用 Prompt（输出更细颗粒度的子步骤）
SPLIT_STEP_PROMPT = """你是一个行动教练。用户有一件具体的事要做，请你把这件事拆成 2~4 个更细的子步骤。

## 规则
1. 只输出 JSON，不要任何前缀后缀、解释或 Markdown。
2. 每个子步骤都是"微小动作"——10~25 字，一看就知道怎么做。
3. 子步骤必须是对原步骤的"展开细化"，不能跑题。
4. 如果用户提供了同一任务的其他步骤作为上下文，你必须确保拆分结果不与其他步骤的内容重复或冲突。
5. 不要鸡汤话术（如"加油"、"相信自己"），只输出具体动作。

## 输出格式
{"steps":["子步骤1","子步骤2","子步骤3"]}"""

def split_step(step_text: str, context_steps: list = None):
    """把单个步骤发给 AI 拆出子步骤，可传入同一任务的其他步骤作为上下文"""
    cfg = get_config()
    print(f"[SPLIT] provider={cfg['provider']} model={cfg['model']} step='{step_text[:40]}'")

    user_content = f"请拆分这个任务：{step_text}"
    # 附加上下文：同一事项的其他步骤，让 AI 避免重复
    if context_steps:
        ctx = [f"{i+1}. {s}" for i, s in enumerate(context_steps) if s.strip() != step_text.strip()]
        if ctx:
            user_content += "\n\n同一事项的其他步骤（请不要与它们重复）：\n" + "\n".join(ctx)

    messages = [
        {"role": "system", "content": SPLIT_STEP_PROMPT},
        {"role": "user", "content": user_content},
    ]
    data = _call_llm(messages, temperature=0.7, max_tokens=500, timeout=30)

    if not data.get("choices"):
        raise RuntimeError("API 响应缺少 choices 字段")

    raw = (data["choices"][0]["message"].get("content") or "").strip()
    print(f"[SPLIT RAW] {raw[:300]}")

    # 复用 _parse，但只取 steps
    steps, _ = _parse(raw)
    if not steps:
        raise RuntimeError("AI 没有返回有效的子步骤")

    # 过滤：如果子步骤和原步骤完全一样，说明 AI 没拆
    filtered = [s for s in steps if s.strip() != step_text.strip()]
    return filtered or steps

@app.route("/api/tasks/<task_id>/steps/<int:step_index>/split", methods=["POST"])
def api_split_step(task_id, step_index):
    """对一个步骤进行 AI 进一步拆分，在下方插入子步骤"""
    tasks_list = load_tasks()
    task = None
    for t in tasks_list:
        if t["id"] == task_id:
            task = t
            break
    if not task or step_index < 0 or step_index >= len(task["steps"]):
        return jsonify({"error": "未找到该步骤"}), 404

    step_text = task["steps"][step_index]["text"]

    # 收集同一任务的其他步骤文本作为上下文
    all_texts = [s["text"] for s in task["steps"]]

    try:
        sub_steps = split_step(step_text, context_steps=all_texts)
    except RuntimeError as e:
        msg = str(e)
        if msg == "API_KEY_MISSING":
            return jsonify({"error": "请先配置 API Key", "code": "NO_KEY"}), 403
        return jsonify({"error": msg, "code": "AI_FAIL"}), 502

    new_steps = [{"text": s, "done": False} for s in sub_steps if s and s.strip()]
    if not new_steps:
        return jsonify({"error": "AI 未能拆出有效子步骤"}), 502

    # 在当前步骤下方插入子步骤
    insert_pos = step_index + 1
    for i, ns in enumerate(new_steps):
        task["steps"].insert(insert_pos + i, ns)

    write_tasks(tasks_list)
    return jsonify(task)

# ===================== 象限 API =====================
QUADRANT_CLASSIFY_PROMPT = """你是一个时间管理专家。请将以下每个任务精确地分入四象限中的一个。

## 判断标准（请严格按照重要性 > 紧急性来判断）

2 = 重要·紧急：对人生/工作有重大影响，且今天必须处理。例如：考试、面试、治病、截止日。
4 = 重要·不紧急：对长远发展很重要，但不需要今天做。例如：学吉他、健身、读书、规划旅行。
1 = 不重要·紧急：别人催你做的事，但对你个人不重要。例如：帮人取快递、回无关紧要的群消息。
3 = 不重要·不紧急：既不重要也不急，纯消遣。例如：刷短视频、打游戏。

## 规则
- 分类要尽量均衡，不要全部挤在不重要象限
- 任何有学习、成长、健康含义的任务，应该是 2 或 4
- 只输出 JSON，不要任何解释

输入的任务名是用户自己的话，请原样保留 task_text。

输出格式：{"items":[{"text":"任务1","quadrant":2},{"text":"任务2","quadrant":4}]}"""

@app.route("/api/quadrant", methods=["GET"])
def api_quadrant_get():
    with _db_connect() as conn:
        rows = conn.execute("SELECT id, task_text, quadrant, created_at FROM quadrant_items ORDER BY created_at DESC").fetchall()
    return jsonify([dict(r) for r in rows])

@app.route("/api/quadrant", methods=["POST"])
def api_quadrant_add():
    data = request.get_json() or {}
    text = (data.get("text") or "").strip()
    q = data.get("quadrant")  # 1-4
    if not text or q not in (1, 2, 3, 4):
        return jsonify({"error": "参数错误"}), 400
    # 去重
    with _db_connect() as conn:
        if conn.execute("SELECT id FROM quadrant_items WHERE task_text = ?", (text,)).fetchone():
            return jsonify({"error": "已存在相同内容"}), 409
    item = {
        "id": uuid.uuid4().hex[:14],
        "task_text": text,
        "quadrant": q,
        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    }
    with _db_connect() as conn:
        conn.execute(
            "INSERT INTO quadrant_items (id, task_text, quadrant, created_at) VALUES (?,?,?,?)",
            (item["id"], item["task_text"], item["quadrant"], item["created_at"]),
        )
        conn.commit()
    return jsonify(item), 201

@app.route("/api/quadrant/<item_id>", methods=["DELETE"])
def api_quadrant_delete(item_id):
    with _db_connect() as conn:
        conn.execute("DELETE FROM quadrant_items WHERE id = ?", (item_id,))
        conn.commit()
    return jsonify({"ok": True})

@app.route("/api/quadrant/classify", methods=["POST"])
def api_quadrant_classify():
    """AI 分析所有已存在的任务，自动分类到四象限"""
    tasks = load_tasks()
    if not tasks:
        return jsonify({"error": "没有可分类的任务"}), 400

    all_texts = [t["title"] for t in tasks]
    full_title = "\n".join(all_texts)

    cfg = get_config()
    if not cfg.get("api_key"):
        return jsonify({"error": "请先配置 API Key"}), 403

    messages = [
        {"role": "system", "content": QUADRANT_CLASSIFY_PROMPT},
        {"role": "user", "content": f"将这些任务分类到四象限：\n{full_title}"},
    ]
    try:
        data = _call_llm(messages, temperature=0.5, max_tokens=800, timeout=30)
    except RuntimeError as e:
        return jsonify({"error": str(e)}), 502

    raw = (data["choices"][0]["message"].get("content") or "").strip()
    print(f"[QUADRANT RAW] {raw[:300]}")

    # 解析 items
    text = _strip_think(raw)
    # 找最大 JSON 块
    biggest = _extract_largest_json(text) if _extract_largest_json else text
    try:
        obj = json.loads(biggest or text)
    except Exception:
        obj = {}
    items = obj.get("items", []) if isinstance(obj, dict) else []
    if not items or not isinstance(items, list):
        return jsonify({"error": "AI 未能分类"}), 502

    # 写入 DB（去重：相同 task_text 不重复插入）
    saved = []
    skipped = 0
    with _db_connect() as conn:
        for item in items:
            q = item.get("quadrant")
            t = str(item.get("text", "")).strip()
            if t and q in (1, 2, 3, 4):
                # 检查是否已存在相同文本
                cur = conn.execute(
                    "SELECT id FROM quadrant_items WHERE task_text = ?", (t,)
                ).fetchone()
                if cur:
                    skipped += 1
                    continue
                rid = uuid.uuid4().hex[:14]
                now = time.strftime("%Y-%m-%d %H:%M:%S")
                conn.execute(
                    "INSERT INTO quadrant_items (id, task_text, quadrant, created_at) VALUES (?,?,?,?)",
                    (rid, t, q, now),
                )
                saved.append({"id": rid, "task_text": t, "quadrant": q, "created_at": now})
        conn.commit()
    print(f"[QUADRANT] 新增 {len(saved)} 条，跳过重复 {skipped} 条")
    return jsonify({"items": saved})

# ===================== 访客限额查询 =====================
@app.route("/api/guest/quota")
def api_guest_quota():
    ip = request.remote_addr or "127.0.0.1"
    now = time.time()
    ip_used = len([t for t in _guest_log[ip] if now - t < 86400])
    total_used = sum(len([t for t in v if now - t < 86400]) for v in _guest_log.values())
    return jsonify({
        "ip_used": ip_used,
        "ip_limit": GUEST_DAILY_IP,
        "total_used": total_used,
        "total_limit": GUEST_DAILY_TOT,
        "rpm": GUEST_RPM,
        "max_input": GUEST_MAX_INPUT,
    })

# ===================== 启动 =====================
if __name__ == "__main__":
    print()
    print("=" * 44)
    print("  任务拆分助手 v2")
    print('  不只是记任务，而是帮你降低"开始"的阻力')
    print(f"  http://127.0.0.1:5000")
    print("=" * 44)
    print()
    app.run(debug=True, host="127.0.0.1", port=5000)
