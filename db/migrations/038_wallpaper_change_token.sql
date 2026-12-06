-- UP:
-- =============================================================
-- 壁纸夹索引的可靠文件变更令牌。
--
-- mtime/大小/st_ctime 在「等长原地改写 + 还原时间」时都不变; NTFS ChangeTime
-- 会随写入更新, 用它判断索引里的 md5/来源是否仍对应当前文件内容。
-- 旧记录留空 → 下一次扫描/读取时重新核对, 不直接当普通放行。
-- =============================================================
ALTER TABLE wallpaper_files ADD COLUMN change_token TEXT;

-- DOWN:
-- 回滚 v038 手工执行:
--   ALTER TABLE wallpaper_files DROP COLUMN change_token;
