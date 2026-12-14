"""壁纸状态单例锁与状态。"""
from __future__ import annotations
import threading
# ── 🧹 壁纸副本清理 (「省空间」) —— 2026-09-24 只做省空间, 且必须逐条人工确认 ──
# 壁纸夹 7.4 GB / 1181 张, 全量算 MD5 要几十秒, 请求里等不起 → 后台线程扫 + 前端轮询进度。
# 结果**只报告, 绝不自动删**: 删哪几条一律由界面上的勾选决定, 且只进 Windows 回收站 (可还原)。
_WALL_DUPES = {"status": "idle", "stage": "", "done": 0, "total": 0,
               "current": "", "error": "", "at": 0.0, "scan_id": "", "result": None}
_WALL_DUPES_LOCK = threading.Lock()

# 换图与回收共用: 回收进入系统操作到完成前, 其它入口不能把目标设成当前壁纸;
# 换图请求拿到锁后要重新核对目标是否仍存在。RLock 允许同一请求内嵌套。
_WALL_OP_LOCK = threading.RLock()

# ── 🖼 壁纸夹归属扫描 (壁纸管理页) ──
# 快扫 (文件名/MD5) 秒级; 慢扫 (ORB 特征) 首次要加载整库特征, 上千张要跑几分钟 →
# 后台线程 + 前端轮询进度。只写 wallpaper_files 索引, 不删任何文件。
_WALL_FILES = {"status": "idle", "stage": "", "mode": "", "done": 0, "total": 0,
               "current": "", "error": "", "at": 0.0, "result": None}
_WALL_FILES_LOCK = threading.Lock()

# 旧索引身份升级 (2026-12-06): 列表请求不再同步全文哈希, 改为后台补齐变更令牌。
# attempted: key=目录+文件名 -> (size, mtime_ns, token); 同一身份失败/变更后不重复读整文件,
# 只有文件再次变化 (=stamp 变了) 才会重新核验。
_WALL_IDENTITY_ATTEMPTED: "dict[str, tuple]" = {}
_WALL_IDENTITY_LOCK = threading.Lock()
# 壁纸库虚拟条目一次性补登记 (按 DB 路径记, 每个进程只自动跑一次; 方法本身可重跑)
_WALL_LIB_BACKFILL_DONE: set[str] = set()
_WALL_LIB_BACKFILL_RUNNING: set[str] = set()
_WALL_LIB_BACKFILL_LOCK = threading.Lock()
# ── 🖼 壁纸库生成 ──
# 从图库挑够格的页复制进壁纸夹 (core/wallpaper_lib.py)。上千行判定 + 几百 MB 的复制,
# 同样不适合放在请求里等 → 后台线程 + 前端轮询, 与上面那份状态一模一样。
_WALL_LIB = {"status": "idle", "stage": "", "done": 0, "total": 0,
             "current": "", "error": "", "at": 0.0, "result": None}
_WALL_LIB_LOCK = threading.Lock()
