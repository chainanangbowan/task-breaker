# 任务拆分助手 v2

从"想到做"的行动教练。不是另一个待办清单，而是帮你看清**每一步具体该干什么**。

## v2 vs v1 主要改进

| 方面 | v1 问题 | v2 修复 |
|------|---------|--------|
| **拆分质量** | 所有任务返回相同模板话术（如"拿出便签写下来"） | 全新 System Prompt 强调**每步必须是具体动作+具体对象**，禁止鸡汤模板 |
| **解析稳健性** | 4 级兜底，硅基流动 R1 模型的 `<think>` 块会污染解析 | **7 级兜底**：去 `<think>` → 直接 JSON → 去代码块 → 最大 JSON 块 → 修复 JSON 格式 → 正则提取 → 行提取 → 兜底 |
| **设置面板** | 模型列表硬编码、切服务商不走校验、Key 占位符容易触发"请输入" | 动态从 `/api/providers` 拉模型列表、切换服务商自动补全 base_url、新增**测试连接**按钮 |
| **步骤管理** | 只能勾选/删除，不能改内容 | 新增**步骤编辑**（悬停出现 ✎ 按钮，点击内联编辑） |
| **配置热更新** | 需重启 | 保存后即时生效 |
| **界面** | 居中模态窗 | 右侧抽屉 panel，不遮挡操作区 |
| **视觉** | 紫色主题 | 橙色主调，更温暖、更有"行动感" |

## 快速开始

```bash
cd D:\CodeBuddy\task-breaker

# 安装依赖
pip install flask requests

# 启动
python app.py

# 浏览器打开
http://127.0.0.1:5000
```

## 配置 API

1. 点击右上角齿轮 ⚙ → 右侧弹出设置面板
2. 切换服务商（DeepSeek / 硅基流动 / OpenAI / 自定义）
3. 填入 API Key → 点「测试连接」验证 → 点「保存」
4. 关掉面板，在输入框写你想做的事，点「拆分」

## 支持的模型推荐

| 服务商 | 推荐模型 | 免费模型 |
|--------|---------|---------|
| 硅基流动 | `deepseek-ai/DeepSeek-V3`（付费） | `Qwen/Qwen2.5-7B-Instruct` |
| DeepSeek | `deepseek-chat` | — |
| OpenAI | `gpt-4o-mini` | — |

> 免费小模型（如 Qwen2.5-7B）对 JSON 格式的遵循度较低，可能偶尔解析失败。推荐用付费模型。

## API 接口

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/providers` | 服务商+模型清单 |
| GET | `/api/status` | 当前配置状态 |
| GET/POST | `/api/config` | 读写配置 |
| POST | `/api/test` | 测试 API 连接 |
| GET | `/api/tasks` | 获取任务列表 |
| POST | `/api/tasks` | 创建新任务（调 AI 拆分） |
| PATCH | `/api/tasks/:id/steps/:i` | 切换步骤完成 |
| PUT | `/api/tasks/:id/steps/:i` | 编辑步骤文本 |
| DELETE | `/api/tasks/:id` | 删除任务 |

## 目录结构

```
task-breaker/
├── app.py              # Flask 后端（~390 行）
├── requirements.txt
├── tasks_data.json     # 任务数据（自动生成）
├── .server_config.json # API 配置（含 Key）
├── templates/
│   └── index.html      # 前端页面
├── static/
│   ├── css/
│   │   └── style.css   # 样式
│   └── js/
│       └── app.js      # 前端逻辑
└── docs/               # 文档
```

## 核心设计理念

这个工具和普通待办 App 的区别在于：

1. **不是帮你记任务，是帮你拆任务** — 让每一步都具体到"5 秒内就能开始"
2. **面向"卡住"的用户** — 有些人不是不想做，而是不知道从哪开始，拆分助手给方向
