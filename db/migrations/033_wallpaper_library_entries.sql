-- UP:
-- =============================================================
-- 壁纸库虚拟条目（2026-11-30）
--
-- 壁纸库 = 壁纸夹实体文件 + 直接使用图库原图的虚拟条目。
-- 实体条目继续用 wallpaper_files（文件身份/回收/当前桌面保护都以此为准）；
-- 这里只持久化「原图引用」的壁纸侧信息，图片仍从图库读取，不复制文件。
--
-- 口径:
--   source_key     唯一来源身份: page:<作品ID>:<页号> / path:<规范化绝对路径>
--   source_*       实际来源（作品/页/图库相对路径/绝对路径）；路径只是定位线索
--   owner_mode     inherit=继承来源作品 / manual=人工指定 / cleared=人工解除
--   owner_*        壁纸归属（筛选与整理用），与来源作品分开保存
--   removed_at     从壁纸库移除的时间；补登记/列表不得把已移除条目悄悄加回
--   favorite/labels_json/group_id/wallpaper_name  壁纸侧整理信息
--
-- 不建外键: 图库原图/作品被彻底删除时，这里保留壁纸侧信息并显示来源缺失。
-- =============================================================
CREATE TABLE IF NOT EXISTS wallpaper_library_entries (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    source_key        TEXT NOT NULL UNIQUE,
    source_kind       TEXT NOT NULL DEFAULT 'library',
    source_artwork_id TEXT NOT NULL DEFAULT '',
    source_page_num   INTEGER,
    source_rel        TEXT NOT NULL DEFAULT '',
    source_path       TEXT NOT NULL DEFAULT '',
    source_md5        TEXT NOT NULL DEFAULT '',
    last_used_at      TEXT NOT NULL DEFAULT '',
    owner_mode        TEXT NOT NULL DEFAULT 'inherit',
    owner_artwork_id  TEXT NOT NULL DEFAULT '',
    owner_page_num    INTEGER,
    wallpaper_name    TEXT NOT NULL DEFAULT '',
    favorite          INTEGER NOT NULL DEFAULT 0,
    labels_json       TEXT NOT NULL DEFAULT '[]',
    group_id          INTEGER,
    removed_at        TEXT,
    removed_reason    TEXT NOT NULL DEFAULT '',
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_wallpaper_library_entries_source
    ON wallpaper_library_entries(source_artwork_id, source_page_num);
CREATE INDEX IF NOT EXISTS idx_wallpaper_library_entries_owner
    ON wallpaper_library_entries(owner_artwork_id, owner_page_num);
CREATE INDEX IF NOT EXISTS idx_wallpaper_library_entries_group
    ON wallpaper_library_entries(group_id);
CREATE INDEX IF NOT EXISTS idx_wallpaper_library_entries_removed
    ON wallpaper_library_entries(removed_at);

-- DOWN:
-- 壁纸条目承载用户整理信息与移除记录，不自动删除。
