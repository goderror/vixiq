-- UP:
-- =============================================================
-- 彻底移除的原图引用墓碑（2026-12-01）
--
-- 用户从壁纸回收站彻底移除引用后，wallpaper_usage 历史仍在；
-- 重启/补登记会重新扫描历史。按来源 key 记录墓碑，补登记跳过，
-- 只有用户主动重新加入（ensure_library_wallpaper_entry）才清除。
-- =============================================================
CREATE TABLE IF NOT EXISTS wallpaper_library_entry_tombstones (
    source_key TEXT PRIMARY KEY,
    removed_at TEXT NOT NULL DEFAULT (datetime('now')),
    reason     TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_wallpaper_library_tombstones_removed
    ON wallpaper_library_entry_tombstones(removed_at);

-- DOWN:
-- 墓碑用于阻止旧使用历史复活，不自动删除。
