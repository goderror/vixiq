-- UP:
-- =============================================================
-- 壁纸夹归属索引: 保留「自动识别到的来源」, 与「当前人工归属」分开。
--
-- 背景: wallpaper_files.artwork_id 会被人重新归属/解除归属覆盖。安全模式
-- 需要知道这张图**最初从哪个作品识别出来**, 不能因为新归属是普通分级就放行
-- 原来受限的图。source_artwork_id 只在扫描自动命中时更新, 人工编辑不碰它;
-- 文件内容改变 (mtime/size 变化) 时由下一次扫描重新计算。
--
-- 历史数据只能按当前归属回填一次 (更早的来源已被覆盖, 无法还原)。
-- =============================================================
ALTER TABLE wallpaper_files ADD COLUMN source_artwork_id TEXT;
ALTER TABLE wallpaper_files ADD COLUMN source_page_num INTEGER;

UPDATE wallpaper_files
   SET source_artwork_id = artwork_id,
       source_page_num = page_num
 WHERE source_artwork_id IS NULL
   AND artwork_id IS NOT NULL;

-- DOWN:
-- 回滚 v036 手工执行:
--   ALTER TABLE wallpaper_files DROP COLUMN source_artwork_id;
--   ALTER TABLE wallpaper_files DROP COLUMN source_page_num;
