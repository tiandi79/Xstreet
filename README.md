# Xstreet（X 关注街区 v1）

把每天在 X（Twitter）上和你互动过的邻居，自动画成一座可交互的 **3D 小镇**：粉丝越多，房子占地越大——从小棚屋一路到大庄园。

## 核心功能

- **3D 互动街区（Three.js）**
  - 按当日回复你的人（不足时补齐你当日回复过的人）生成邻居建筑，按粉丝体量分级呈现不同规模的房屋。
  - 支持 **俯视鸟瞰 / 第一人称漫游（WASD + 鼠标）** 切换、昼夜切换、自动旋转、邻居搜索定位、随机飞跃与标签开关。
- **X 互动助手（`replies.html`）**
  - 查看当天谁回复了你的主贴、你是否去回访过对方的主贴，并支持互动率统计与分享卡片生成。
- **数据采集与单文件打包**
  - `src/` 提供分段采集、断点续跑与互动率聚合逻辑（兼容边缘 Worker + SQLite/D1 键值存储结构 `schema.sql`）。
  - `site/pack.py` 可将页面与数据打包为离线单 HTML 文件分享。

## 目录结构

- `site/`：3D 街区前端（`index.html`、`app.js`、`style.css`）、X 互动助手（`replies.html`、`replies*.js/css`）、离线打包脚本 `pack.py`
- `src/`：后端分段采集与统计逻辑（`worker.js`、`collect.js`、`replies-rates.js`）
- `tools/`：辅助数据抓取与解析脚本（`collect_fxtwitter.py`、`parse_gql_captures.py`、`x-gql-hook.js`）
- `schema.sql`：简易键值缓存表结构

## 本地预览

仓库仅包含核心源码，不含任何部署配置或私有密钥。纯前端页面可直接在 `site/` 目录启动本地静态服务预览：

```bash
cd site
python3 -m http.server 8080
```

打开 `http://localhost:8080` 即可查看 3D 街区示例。如需接入在线自动刷新，可自行配置环境变量与持久化存储。

## License

[MIT](./LICENSE)
