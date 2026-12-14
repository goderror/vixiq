"""壁纸管理写操作（WallpaperStoreMixin）。

事务约定：本类所有方法只执行 SQL，使用 self.conn，不开启/提交/回滚事务，
不使用 with self.conn，也不捕获异常；由调用方（PixivDatabase 使用方）提供
整批事务。方法返回受影响行数或 lastrowid 供调用方判断。
"""

import sqlite3


class WallpaperStoreMixin:
    """壁纸写方法集合，由 PixivDatabase 继承使用。"""

    conn: sqlite3.Connection

    def create_wall_group(self, name):
        return self.conn.execute(
            'INSERT INTO wallpaper_groups(name) VALUES(?)', (name,)).lastrowid

    def rename_wall_group(self, gid, name):
        return self.conn.execute(
            'UPDATE wallpaper_groups SET name=? WHERE id=?', (name, gid)).rowcount

    def delete_wall_group(self, gid):
        self.conn.execute(
            'UPDATE wallpaper_files SET group_id=NULL WHERE group_id=?', (gid,))
        self.conn.execute(
            "UPDATE wallpaper_library_entries SET group_id=NULL, "
            "updated_at=datetime('now'), revision=revision+1 WHERE group_id=?", (gid,))
        self.conn.execute(
            'DELETE FROM wallpaper_groups WHERE id=?', (gid,))

    @staticmethod
    def _wall_file_columns():
        return {'favorite', 'labels_json', 'group_id', 'artwork_id',
                'page_num', 'match_kind', 'confidence', 'file_name'}

    def edit_wall_file(self, name, values):
        allowed = self._wall_file_columns()
        unknown = [k for k in values if k not in allowed]
        if unknown:
            raise ValueError(
                'edit_wall_file 收到不可编辑字段: ' + ','.join(map(str, unknown)))
        cols = [k for k in values if k in allowed]
        if not cols:
            return 0
        sql = ('UPDATE wallpaper_files SET '
               + ','.join(k + '=?' for k in cols)
               + ' WHERE file_name=?')
        return self.conn.execute(
            sql, (*(values[k] for k in cols), name)).rowcount

    def rename_wall_file(self, old, new):
        return self.conn.execute(
            'UPDATE wallpaper_files SET file_name=?,match_kind=? WHERE file_name=?',
            (new, 'manual', old)).rowcount

    @staticmethod
    def _wall_lib_entry_columns():
        return {'favorite', 'labels_json', 'group_id', 'owner_mode',
                'owner_artwork_id', 'owner_page_num', 'wallpaper_name',
                'removed_at', 'removed_reason', 'updated_at', 'revision'}

    def edit_wall_entry(self, rid, expected, values):
        allowed = self._wall_lib_entry_columns() - {'updated_at', 'revision'}
        unknown = [k for k in values if k not in allowed]
        if unknown:
            raise ValueError(
                'edit_wall_entry 收到不可编辑字段: ' + ','.join(map(str, unknown)))
        cols = [k for k in values if k in allowed]
        if not cols:
            return 0
        sql = ('UPDATE wallpaper_library_entries SET '
               + ','.join(k + '=?' for k in cols)
               + ", updated_at=datetime('now'), revision=revision+1 "
               + 'WHERE id=? AND revision=?')
        return self.conn.execute(
            sql, (*(values[k] for k in cols), rid, expected)).rowcount

    def rename_wall_entry(self, rid, expected, name):
        return self.edit_wall_entry(rid, expected, {'wallpaper_name': name})

    def label_wall_entry(self, rid, expected, encoded):
        return self.edit_wall_entry(rid, expected, {'labels_json': encoded})

    def trash_wall_file(self, tid, name, original_dir, rel, metadata_json):
        self.conn.execute(
            'INSERT INTO wallpaper_trash(id,original_name,original_dir,trash_rel,metadata_json) VALUES(?,?,?,?,?)',
            (tid, name, str(original_dir), rel, metadata_json))
        self.conn.execute(
            'DELETE FROM wallpaper_files WHERE file_name=?', (name,))

    def remove_wall_entry(self, rid, expected):
        return self.conn.execute(
            "UPDATE wallpaper_library_entries SET removed_at=datetime('now'), "
            "removed_reason='移出壁纸库', updated_at=datetime('now'), "
            "revision=revision+1 WHERE id=? AND revision=? AND removed_at IS NULL",
            (rid, expected)).rowcount

    def restore_wall_entry(self, rid):
        return self.conn.execute(
            "UPDATE wallpaper_library_entries SET removed_at=NULL, "
            "removed_reason='', updated_at=datetime('now'), "
            "revision=revision+1 WHERE id=? AND removed_at IS NOT NULL",
            (rid,)).rowcount

    def delete_wall_trash(self, tid):
        return self.conn.execute(
            'DELETE FROM wallpaper_trash WHERE id=?', (tid,)).rowcount

    def _wall_file_table_columns(self):
        rows = self.conn.execute('PRAGMA table_info(wallpaper_files)').fetchall()
        return {row[1] for row in rows}

    def restore_wall_file(self, tid, metadata):
        if not isinstance(metadata, dict):
            raise ValueError(
                'restore_wall_file 的 metadata 必须是 dict，收到 '
                + type(metadata).__name__)
        file_name = metadata.get('file_name')
        if not isinstance(file_name, str) or not file_name.strip():
            raise ValueError('restore_wall_file 的 metadata 缺少非空文件名 file_name')
        table_cols = self._wall_file_table_columns()
        unknown = [k for k in metadata if k not in table_cols]
        if unknown:
            raise ValueError(
                'restore_wall_file 收到不属于 wallpaper_files 的字段: '
                + ','.join(map(str, unknown)))
        keys = list(metadata)
        self.conn.execute(
            'INSERT INTO wallpaper_files(' + ','.join(keys) + ') VALUES('
            + ','.join('?' for _ in keys) + ')',
            tuple(metadata[k] for k in keys))
        return self.delete_wall_trash(tid)
