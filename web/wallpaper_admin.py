"""壁纸文件的整理与回收。只接受当前壁纸夹的索引文件，不操作图库原图。"""
import json
from functools import wraps
from pathlib import Path
import re
import shutil
import threading
import uuid
from urllib.parse import quote

from flask import jsonify, request

from core.wallpaper_trace import (
    combine_ratings, md5_cached, md5_rating_map, page_rows_by_rel,
)

_LOCK = threading.RLock()


def exclusive(fn):
    @wraps(fn)
    def wrapped(*args, **kwargs):
        with _LOCK:
            return fn(*args, **kwargs)
    return wrapped


def _copy_move(source, target):
    """跨盘可用，目标以独占方式创建；失败时保留源文件，不覆盖现有文件。"""
    created = False
    try:
        with source.open('rb') as inp, target.open('xb') as out:
            created = True
            shutil.copyfileobj(inp, out)
        shutil.copystat(source, target)
        if target.stat().st_size != source.stat().st_size:
            raise OSError('文件复制不完整')
        source.unlink()
    except Exception:
        if created:
            target.unlink(missing_ok=True)
        raise


def register(app, server, notify):
    # 传入模块而不是绑定函数，兼容运行时配置和隔离测试的替身。
    def body():
        value = request.get_json(silent=True)
        if not isinstance(value, dict):
            raise ValueError('请求必须为 JSON 对象')
        return value

    def names(data):
        value = data.get('names')
        if not isinstance(value, list) or not 1 <= len(value) <= 5000 or any(not isinstance(n, str) for n in value):
            raise ValueError('请选择壁纸（每次最多 5000 张）')
        return list(dict.fromkeys(value))

    def entry_ids(data):
        value = data.get('entry_ids')
        if not isinstance(value, list) or not 1 <= len(value) <= 5000 or any(not isinstance(x, str) for x in value):
            raise ValueError('请选择壁纸条目（每次最多 5000 项）')
        ids = list(dict.fromkeys(value))
        for eid in ids:
            prefix, _, tail = eid.partition(':')
            if prefix not in ('file', 'lib') or not tail:
                raise ValueError('条目 ID 无效：' + eid)
        return ids

    def targets(data):
        if server._wall_scan_active():
            raise ValueError('归属扫描进行中，请结束后再整理')
        _wall_dir, files, invalid = server._wall_stable_targets(data)
        if invalid:
            raise ValueError('；'.join(invalid))
        if not files:
            raise ValueError('请选择壁纸')
        with server._db() as db:
            result = []
            for name, file in files:
                row = db.conn.execute('SELECT * FROM wallpaper_files WHERE file_name=?', (name,)).fetchone()
                if not row or Path(row['dir']).resolve() != file.parent.resolve():
                    raise ValueError('索引与当前壁纸夹不一致，请先扫描：' + name)
                result.append((name, file, dict(row)))
        return result

    def current_guard(files):
        current = server._wallpaper_file()
        if current and any(p.resolve() == Path(current).resolve() for _, p, _ in files):
            raise ValueError('包含当前桌面壁纸，请先切换桌面壁纸再重命名或删除')

    def endpoint(fn):
        def wrapped(*args, **kwargs):
            try:
                with _LOCK:
                    return jsonify(fn(*args, **kwargs))
            except (ValueError, OSError) as exc:
                return jsonify(ok=False, msg=str(exc)), 400
        wrapped.__name__ = 'wall_admin_' + fn.__name__
        return wrapped

    @app.get('/api/wallpaper/groups')
    @endpoint
    def groups():
        with server._db() as db:
            # 实体与原图虚拟条目共同计数; 已移除条目不计入筛选可见数
            rows = db.conn.execute(
                'SELECT g.id,g.name,'
                '(SELECT COUNT(*) FROM wallpaper_files w WHERE w.group_id=g.id)'
                '+(SELECT COUNT(*) FROM wallpaper_library_entries e '
                '  WHERE e.group_id=g.id AND e.removed_at IS NULL) AS count '
                'FROM wallpaper_groups g ORDER BY g.name').fetchall()
        return {'ok': True, 'items': [dict(r) for r in rows]}

    @app.post('/api/wallpaper/groups/save')
    @endpoint
    def group_save():
        data = body()
        name = str(data.get('name') or '').strip()
        if not 1 <= len(name) <= 80:
            raise ValueError('分组名须为 1～80 个字符')
        with server._db() as db, db.conn:
            gid = data.get('id')
            exists = db.conn.execute('SELECT id FROM wallpaper_groups WHERE name=? COLLATE NOCASE', (name,)).fetchone()
            if exists and str(exists[0]) != str(gid):
                raise ValueError('已有同名分组')
            if gid is None:
                gid = db.conn.execute('INSERT INTO wallpaper_groups(name) VALUES(?)', (name,)).lastrowid
            elif not db.conn.execute('UPDATE wallpaper_groups SET name=? WHERE id=?', (name, gid)).rowcount:
                raise ValueError('分组不存在')
        return {'ok': True, 'id': gid}

    @app.post('/api/wallpaper/groups/delete')
    @endpoint
    def group_delete():
        gid = body().get('id')
        with server._db() as db, db.conn:
            # 同一事务解除两类条目, 否则原图会保留已删除的 group_id,
            # 「未分组」筛选漏掉它们
            db.conn.execute('UPDATE wallpaper_files SET group_id=NULL WHERE group_id=?', (gid,))
            db.conn.execute(
                "UPDATE wallpaper_library_entries SET group_id=NULL, "
                "updated_at=datetime('now'), revision=revision+1 WHERE group_id=?", (gid,))
            db.conn.execute('DELETE FROM wallpaper_groups WHERE id=?', (gid,))
        return {'ok': True}

    @app.get('/api/wallpaper/works')
    @endpoint
    def works():
        query = request.args.get('q', '').strip()[:200]
        with server._db() as db:
            rows = db.conn.execute(
                "SELECT a.artwork_id,a.title,COALESCE(au.name,'') author_name,"
                '(SELECT COUNT(*) FROM wallpaper_files w WHERE w.artwork_id=a.artwork_id) wallpaper_count '
                'FROM artworks a LEFT JOIN authors au ON a.author_id=au.author_id WHERE a.trashed_at IS NULL '
                "AND (a.artwork_id LIKE ? OR a.title LIKE ? OR au.name LIKE ?) ORDER BY a.updated_at DESC LIMIT 60",
                ('%' + query + '%',) * 3).fetchall()
            items = []
            for row in rows:
                item = dict(row)
                item['pages'] = [r[0] for r in db.conn.execute('SELECT page_num FROM pages WHERE artwork_id=? '
                                                              'AND trashed_at IS NULL ORDER BY page_num', (row['artwork_id'],))]
                items.append(item)
        return {'ok': True, 'items': items}

    @app.post('/api/wallpaper/files/prepare')
    @endpoint
    def prepare_targets():
        """确认前对所选文件取内容版本, 让确认清单与执行使用同一身份。"""
        data = body()
        files = targets(data)
        base = {str(t.get('name') or ''): t for t in (data.get('targets') or [])
                if isinstance(t, dict)}
        from core.wallpaper_trace import file_md5
        out = []
        for name, file, _row in files:
            md5 = file_md5(file)
            if not md5:
                raise ValueError(name + '：读不到文件内容')
            item = dict(base.get(name) or {})
            item.update(name=name, path=str(file), content_md5=md5)
            out.append(item)
        return {'ok': True, 'targets': out}

    @app.post('/api/wallpaper/files/edit')
    @endpoint
    def edit():
        data = body()
        files = targets(data)
        with server._db() as db:
            values, _lib_values = _edit_values(db.conn, data)
            if not values:
                raise ValueError('没有修改内容')
            _apply_file_edit(db, files, values)
        notify()
        return {'ok': True, 'updated': len(files),
                'targets': [name for name, _, _ in files]}

    def _edit_values(conn, data):
        """校验通用整理字段；返回 (实体列值, 虚拟条目列值)。"""
        values, lib = {}, {}
        if 'favorite' in data:
            if not isinstance(data['favorite'], bool):
                raise ValueError('收藏状态无效')
            values['favorite'] = int(data['favorite'])
            lib['favorite'] = int(data['favorite'])
        if 'labels' in data:
            labels = data['labels']
            if not isinstance(labels, list) or len(labels) > 20 or any(not isinstance(x, str) or len(x) > 40 for x in labels):
                raise ValueError('最多 20 个壁纸标签，每个最多 40 字')
            encoded = json.dumps(list(dict.fromkeys(x.strip() for x in labels if x.strip())), ensure_ascii=False)
            values['labels_json'] = encoded
            lib['labels_json'] = encoded
        if 'group_id' in data:
            gid = data['group_id']
            if gid is not None and type(gid) is not int:
                raise ValueError('分组无效')
            if gid is not None and not conn.execute('SELECT 1 FROM wallpaper_groups WHERE id=?', (gid,)).fetchone():
                raise ValueError('分组不存在')
            values['group_id'] = gid
            lib['group_id'] = gid
        if 'artwork_id' in data:
            aid = str(data['artwork_id'] or '').strip()
            if aid and not conn.execute('SELECT 1 FROM artworks WHERE artwork_id=? AND trashed_at IS NULL', (aid,)).fetchone():
                raise ValueError('所属作品不存在或已在回收站')
            page = data.get('page_num') if aid else None
            if page is not None and (type(page) is not int or not conn.execute(
                    'SELECT 1 FROM pages WHERE artwork_id=? AND page_num=? AND trashed_at IS NULL', (aid, page)).fetchone()):
                raise ValueError('作品中不存在这张图片')
            values.update(artwork_id=aid or None, page_num=page, match_kind='manual', confidence=1)
            if aid:
                lib.update(owner_mode='manual', owner_artwork_id=aid, owner_page_num=page)
            else:
                lib.update(owner_mode='cleared', owner_artwork_id='', owner_page_num=None)
        return values, lib

    def _apply_file_edit_rows(db, files, values):
        for name, _, _ in files:
            db.conn.execute('UPDATE wallpaper_files SET ' + ','.join(k + '=?' for k in values) + ' WHERE file_name=?',
                            (*values.values(), name))

    def _apply_file_edit(db, files, values):
        with db.conn:
            _apply_file_edit_rows(db, files, values)

    def _rename_file(data):
        files = targets(data)
        if len(files) != 1:
            raise ValueError('重命名每次选择一张壁纸')
        current_guard(files)
        old, source, row = files[0]
        new = data.get('new_name')
        if not isinstance(new, str) or not new.strip() or len(new) > 180 or re.search(r'[<>:"/\\|?*\x00-\x1f]', new) or new.endswith((' ', '.')):
            raise ValueError('文件名无效，不得包含路径或 Windows 禁用字符')
        if re.match(r'^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)', new, re.I):
            raise ValueError('文件名为 Windows 保留名称')
        if Path(new).suffix.lower() != source.suffix.lower():
            raise ValueError('重命名须保留原扩展名')
        if new == old:
            return {'ok': True, 'name': old, 'entry_id': 'file:' + old}
        dest = source.parent / new
        with server._db() as db:
            if dest.exists() or db.conn.execute('SELECT 1 FROM wallpaper_files WHERE file_name=? COLLATE NOCASE', (new,)).fetchone():
                raise ValueError('已有同名文件，不覆盖')
            _copy_move(source, dest)
            try:
                with db.conn:
                    db.conn.execute('UPDATE wallpaper_files SET file_name=?,match_kind=? WHERE file_name=?', (new, 'manual', old))
            except Exception:
                _copy_move(dest, source)
                raise
        return {'ok': True, 'name': new, 'entry_id': 'file:' + new}

    @app.post('/api/wallpaper/files/rename')
    @endpoint
    def rename():
        return _rename_file(body())

    @app.post('/api/wallpaper/entries/prepare')
    @endpoint
    def entries_prepare():
        """按条目 ID 取统一身份: 实体复用文件内容校验, 虚拟记录来源与更新时间。"""
        data = body()
        ids = entry_ids(data)
        file_names = [x[5:] for x in ids if x.startswith('file:')]
        lib_ids = [x for x in ids if x.startswith('lib:')]
        base = {str(t.get('entry_id') or ''): t for t in (data.get('targets') or [])
                if isinstance(t, dict)}
        from core.wallpaper_trace import file_md5
        out = {}
        if file_names:
            file_targets = [t for t in (data.get('targets') or [])
                            if isinstance(t, dict)
                            and (t.get('kind') == 'file'
                                 or str(t.get('entry_id') or '').startswith('file:'))]
            files = targets({'names': file_names, 'wall_dir': data.get('wall_dir'),
                             'targets': file_targets})
            for name, file, _row in files:
                md5 = file_md5(file)
                if not md5:
                    raise ValueError(name + '：读不到文件内容')
                item = dict(base.get('file:' + name) or base.get(name) or {})
                item.update(entry_id='file:' + name, kind='file', name=name,
                            path=str(file), content_md5=md5)
                out['file:' + name] = item
        if lib_ids:
            with server._db() as db:
                for eid in lib_ids:
                    row = db.get_library_wallpaper_entry(eid)
                    if row is None or str(row.get('removed_at') or ''):
                        raise ValueError('壁纸条目已失效：' + eid)
                    raw = str(row.get('source_path') or '')
                    name = str(row.get('wallpaper_name') or '') or (Path(raw).name if raw else eid)
                    item = dict(base.get(eid) or {})
                    item.update(entry_id=eid, kind='library', name=name,
                                source_key=str(row.get('source_key') or ''),
                                source_artwork_id=str(row.get('source_artwork_id') or ''),
                                source_page_num=row.get('source_page_num'),
                                source_path=raw,
                                updated_at=str(row.get('updated_at') or ''),
                                revision=int(row.get('revision') or 0))
                    out[eid] = item
        return {'ok': True, 'targets': [out[eid] for eid in ids]}

    @app.post('/api/wallpaper/entries/edit')
    @endpoint
    def entries_edit():
        """统一整理入口: 实体写壁纸文件索引, 虚拟只写壁纸条目记录。"""
        data = body()
        ids = entry_ids(data)
        file_names = [x[5:] for x in ids if x.startswith('file:')]
        lib_ids = [x for x in ids if x.startswith('lib:')]
        base = {str(t.get('entry_id') or ''): t for t in (data.get('targets') or [])
                if isinstance(t, dict)}
        file_targets = [t for t in (data.get('targets') or [])
                        if isinstance(t, dict)
                        and (t.get('kind') == 'file'
                             or str(t.get('entry_id') or '').startswith('file:'))]
        files = targets({'names': file_names, 'wall_dir': data.get('wall_dir'),
                         'targets': file_targets}) if file_names else []
        with server._db() as db:
            values, lib_values = _edit_values(db.conn, data)
            if not values and not lib_values:
                raise ValueError('没有修改内容')
            checked = []
            for eid in lib_ids:
                row = db.get_library_wallpaper_entry(eid)
                if row is None or str(row.get('removed_at') or ''):
                    raise ValueError('壁纸条目已失效：' + eid)
                known = base.get(eid) or {}
                expected = known.get('revision')
                if type(expected) is not int:
                    raise ValueError('确认清单缺少条目版本，请刷新后重试：' + eid)
                if known.get('source_key') and str(known.get('source_key')) != str(row.get('source_key') or ''):
                    raise ValueError('壁纸条目来源已变化，请刷新后重试：' + eid)
                checked.append((eid, int(row['id']), expected))
            # 同一事务内先复核 revision 再写两类条目; 任一冲突整体回滚,
            # 避免混合批量出现部分写入
            with db.conn:
                if files:
                    _apply_file_edit_rows(db, files, values)
                if lib_values:
                    cols = list(lib_values)
                    sql = ('UPDATE wallpaper_library_entries SET '
                           + ','.join(k + '=?' for k in cols)
                           + ", updated_at=datetime('now'), revision=revision+1 "
                           + 'WHERE id=? AND revision=?')
                    for eid, rid, expected in checked:
                        cur = db.conn.execute(sql, (*lib_values.values(), rid, expected))
                        if cur.rowcount != 1:
                            raise ValueError('壁纸条目已在其他操作中变化，请刷新后重试：' + eid)
        notify()
        return {'ok': True, 'updated': len(files) + len(lib_ids),
                'files': [name for name, _, _ in files], 'library': lib_ids,
                'targets': ids}

    @app.post('/api/wallpaper/entries/rename')
    @endpoint
    def entries_rename():
        """统一命名入口: 实体改名文件, 引用只改壁纸记录里的名称。"""
        data = body()
        ids = entry_ids(data)
        if len(ids) != 1:
            raise ValueError('重命名每次选择一项')
        eid = ids[0]
        if eid.startswith('file:'):
            return _rename_file({'names': [eid[5:]], 'targets': data.get('targets'),
                                 'wall_dir': data.get('wall_dir'),
                                 'new_name': data.get('new_name')})
        new = data.get('new_name')
        if not isinstance(new, str) or not new.strip() or len(new.strip()) > 180 or re.search(r'[\x00-\x1f]', new):
            raise ValueError('壁纸名称须为 1～180 个字符，且不含控制字符')
        name = new.strip()
        base = {str(t.get('entry_id') or ''): t for t in (data.get('targets') or [])
                if isinstance(t, dict)}
        with server._db() as db:
            row = db.get_library_wallpaper_entry(eid)
            if row is None or str(row.get('removed_at') or ''):
                raise ValueError('壁纸条目已失效：' + eid)
            known = base.get(eid) or {}
            expected = known.get('revision')
            if type(expected) is not int:
                raise ValueError('确认清单缺少条目版本，请刷新后重试')
            with db.conn:
                cur = db.conn.execute(
                    "UPDATE wallpaper_library_entries SET wallpaper_name=?, "
                    "updated_at=datetime('now'), revision=revision+1 "
                    "WHERE id=? AND revision=?", (name, int(row['id']), expected))
                if cur.rowcount != 1:
                    raise ValueError('壁纸条目已在其他操作中变化，请刷新后重试')
        notify()
        return {'ok': True, 'name': name, 'entry_id': eid}

    @app.post('/api/wallpaper/entries/labels')
    @endpoint
    def entries_labels():
        """壁纸标签: replace 单张整组保存, add/remove 批量只改指定词。"""
        data = body()
        ids = entry_ids(data)
        mode = str(data.get('mode') or '')
        if mode not in ('add', 'remove', 'replace'):
            raise ValueError('壁纸标签操作无效')
        raw = data.get('labels')
        if not isinstance(raw, list) or any(not isinstance(x, str) for x in raw):
            raise ValueError('壁纸标签格式无效')
        # 先修剪/去重, 再按唯一有效标签检查长度与数量
        new_labels = list(dict.fromkeys(x.strip() for x in raw if x.strip()))
        if any(len(x) > 40 for x in new_labels):
            raise ValueError('单个壁纸标签最多 40 字')
        if len(new_labels) > 20:
            raise ValueError('最多 20 个壁纸标签')
        if mode == 'replace' and len(ids) != 1:
            raise ValueError('整组替换每次只能选择一张壁纸')
        if mode == 'add' and not new_labels:
            raise ValueError('请输入要添加的壁纸标签')
        if mode == 'remove' and not new_labels:
            raise ValueError('请输入要移除的壁纸标签')
        file_names = [x[5:] for x in ids if x.startswith('file:')]
        lib_ids = [x for x in ids if x.startswith('lib:')]
        base = {str(t.get('entry_id') or ''): t for t in (data.get('targets') or [])
                if isinstance(t, dict)}
        file_targets = [t for t in (data.get('targets') or [])
                        if isinstance(t, dict)
                        and (t.get('kind') == 'file'
                             or str(t.get('entry_id') or '').startswith('file:'))]
        files = targets({'names': file_names, 'wall_dir': data.get('wall_dir'),
                         'targets': file_targets}) if file_names else []

        def merge_labels(current):
            cur = [str(x) for x in (current or []) if str(x).strip()]
            if mode == 'replace':
                out = list(new_labels)
            elif mode == 'add':
                out = list(dict.fromkeys(cur + new_labels))
            else:
                drop = set(new_labels)
                out = [x for x in cur if x not in drop]
            if len(out) > 20:
                raise ValueError('每张壁纸最多 20 个壁纸标签')
            return out

        with server._db() as db:
            checked = []
            for eid in lib_ids:
                row = db.get_library_wallpaper_entry(eid)
                if row is None or str(row.get('removed_at') or ''):
                    raise ValueError('壁纸条目已失效或已移出：' + eid)
                expected = (base.get(eid) or {}).get('revision')
                if type(expected) is not int:
                    raise ValueError('确认清单缺少条目版本，请刷新后重试：' + eid)
                if int(row.get('revision') or 0) != expected:
                    raise ValueError('壁纸条目已在其他操作中变化，请刷新后重试：' + eid)
                checked.append((eid, row, expected))
            file_values = {}
            for name, _, row in files:
                try:
                    cur = json.loads(row.get('labels_json') or '[]')
                except Exception:
                    cur = []
                normalized = list(dict.fromkeys(str(x).strip() for x in cur if str(x).strip()))
                merged = merge_labels(normalized)
                if merged != normalized:
                    file_values[name] = json.dumps(merged, ensure_ascii=False)
            lib_values = {}
            for eid, row, expected in checked:
                try:
                    cur = json.loads(row.get('labels_json') or '[]')
                except Exception:
                    cur = []
                normalized = list(dict.fromkeys(str(x).strip() for x in cur if str(x).strip()))
                merged = merge_labels(normalized)
                if merged != normalized:
                    lib_values[eid] = (json.dumps(merged, ensure_ascii=False),
                                       int(row['id']), expected)
            with db.conn:
                for name, encoded in file_values.items():
                    db.conn.execute(
                        'UPDATE wallpaper_files SET labels_json=? WHERE file_name=?',
                        (encoded, name))
                for eid, (encoded, rid, expected) in lib_values.items():
                    cur = db.conn.execute(
                        "UPDATE wallpaper_library_entries SET labels_json=?, "
                        "updated_at=datetime('now'), revision=revision+1 "
                        "WHERE id=? AND revision=?", (encoded, rid, expected))
                    if cur.rowcount != 1:
                        raise ValueError('壁纸条目已在其他操作中变化，请刷新后重试：' + eid)
        notify()
        return {'ok': True, 'updated': len(file_values) + len(lib_values),
                'files': list(file_values), 'library': list(lib_values)}

    @app.post('/api/wallpaper/files/trash')
    @endpoint
    def trash():
        # 与换图共用保护: 应用内回收同样不能在切换后落到另一个文件上
        with server._WALL_OP_LOCK:
            return _trash_body()

    def _move_files_to_app_trash(files):
        """实体文件移入应用回收站: 移动文件并写回收记录, 逐条返回失败原因。"""
        root = server._trash_root().resolve()
        done, failed = [], []
        with server._db() as db:
            for name, file, row in files:
                tid = uuid.uuid4().hex
                rel = 'wallpapers/' + tid + file.suffix.lower()
                dest = root / rel
                if root not in dest.resolve().parents:
                    failed.append(name + '：回收目录路径无效'); continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                try:
                    _copy_move(file, dest)
                    try:
                        with db.conn:
                            db.conn.execute('INSERT INTO wallpaper_trash(id,original_name,original_dir,trash_rel,metadata_json) VALUES(?,?,?,?,?)',
                                            (tid, name, str(file.parent.resolve()), rel, json.dumps(row, ensure_ascii=False)))
                            db.conn.execute('DELETE FROM wallpaper_files WHERE file_name=?', (name,))
                    except Exception:
                        _copy_move(dest, file)
                        raise
                    done.append(name)
                except Exception as exc:
                    failed.append(name + '：' + str(exc))
        return done, failed

    def _trash_body():
        files = targets(body())
        current_guard(files)
        done, failed = _move_files_to_app_trash(files)
        notify()
        try:
            server.audit_log.record('delete', '移出壁纸库', f'{len(done)} 张壁纸移入应用回收站')
        except OSError:
            pass
        return {'ok': True, 'moved': len(done), 'targets': done,
                'failed': failed}

    @app.post('/api/wallpaper/entries/remove')
    @endpoint
    def entries_remove():
        """统一移出: 实体进应用回收站, 原图引用只标记移除并保留可恢复记录。"""
        # 与换图共用保护: 从读取当前壁纸到移出落地都在同一锁内
        with server._WALL_OP_LOCK:
            return _entries_remove_body()

    def _entries_remove_body():
        data = body()
        ids = entry_ids(data)
        file_names = [x[5:] for x in ids if x.startswith('file:')]
        lib_ids = [x for x in ids if x.startswith('lib:')]
        base = {str(t.get('entry_id') or ''): t for t in (data.get('targets') or [])
                if isinstance(t, dict)}
        file_targets = [t for t in (data.get('targets') or [])
                        if isinstance(t, dict)
                        and (t.get('kind') == 'file'
                             or str(t.get('entry_id') or '').startswith('file:'))]
        files = targets({'names': file_names, 'wall_dir': data.get('wall_dir'),
                         'targets': file_targets}) if file_names else []
        current_guard(files)
        cur = server._wallpaper_file()
        try:
            cur_path = Path(cur).resolve() if cur is not None else None
        except OSError:
            cur_path = None
        # 先按 revision 预检并核对当前桌面: 任何修改前阻止过期或当前目标
        with server._db() as db:
            checked = []
            for eid in lib_ids:
                row = db.get_library_wallpaper_entry(eid)
                if row is None or str(row.get('removed_at') or ''):
                    raise ValueError('壁纸条目已失效或已移出：' + eid)
                sp = str(row.get('source_path') or '')
                if cur_path is not None and sp:
                    try:
                        if Path(sp).resolve() == cur_path:
                            raise ValueError('包含当前桌面壁纸：请先切换到另一张，再执行移出')
                    except OSError:
                        pass
                known = base.get(eid) or {}
                expected = known.get('revision')
                if type(expected) is not int:
                    raise ValueError('确认清单缺少条目版本，请刷新后重试：' + eid)
                if int(row.get('revision') or 0) != expected:
                    raise ValueError('壁纸条目已在其他操作中变化，请刷新后重试：' + eid)
                checked.append((eid, int(row['id']), expected))
            with db.conn:
                for eid, rid, expected in checked:
                    cur = db.conn.execute(
                        "UPDATE wallpaper_library_entries SET removed_at=datetime('now'), "
                        "removed_reason='移出壁纸库', updated_at=datetime('now'), "
                        "revision=revision+1 WHERE id=? AND revision=? AND removed_at IS NULL",
                        (rid, expected))
                    if cur.rowcount != 1:
                        raise ValueError('壁纸条目已在其他操作中变化，请刷新后重试：' + eid)
        done, failed = _move_files_to_app_trash(files) if files else ([], [])
        notify()
        try:
            server.audit_log.record(
                'delete', '移出壁纸库',
                f'{len(done)} 个文件移入应用回收站，{len(lib_ids)} 个原图引用仅移除壁纸记录')
        except OSError:
            pass
        return {'ok': True, 'moved': len(done), 'removed': len(lib_ids),
                'targets': done, 'library': lib_ids, 'failed': failed}

    @app.get('/api/wallpaper/trash')
    @endpoint
    def trash_list():
        with server._db() as db:
            rows = db.conn.execute('SELECT * FROM wallpaper_trash ORDER BY trashed_at DESC').fetchall()
            trash_root = server._trash_root()
            md5_by_wall = {}
            for row in rows:
                try:
                    fp = trash_root / str(row['trash_rel'] or '')
                    md5_by_wall[str(row['id'])] = md5_cached(fp) if fp.is_file() else ''
                except Exception:
                    md5_by_wall[str(row['id'])] = ''
            md5_map = md5_rating_map(db.conn, md5_by_wall.values())
            items = []
            for row in rows:
                metadata = json.loads(row['metadata_json'])
                owner_aid = str(metadata.get('artwork_id') or '')
                src_aid = str(metadata.get('source_artwork_id') or '')
                kind = str(metadata.get('match_kind') or '')
                work = db.conn.execute(
                    'SELECT is_r18 FROM artworks WHERE artwork_id=?',
                    (owner_aid or None,)).fetchone()
                # 真实来源与当前归属都参与分级; 来源已保存但作品缺失同样保持未知。
                source = (db.conn.execute(
                    'SELECT is_r18 FROM artworks WHERE artwork_id=?',
                    (src_aid,)).fetchone() if src_aid else None)
                # 回收件同样按「文件字节命中的所有页 + 真实来源 + 当前归属」合成。
                md5 = md5_by_wall.get(str(row['id'])) or ''
                md5_hits = list(md5_map.get(md5, [])) if md5 else []
                ratings = list(md5_hits)
                if src_aid:
                    ratings.append(None if source is None or source[0] is None
                                  else int(source[0]))
                elif kind in ('md5', 'name', 'visual'):
                    ratings.append(None)      # 旧记录没有真实来源列: 不凭当前归属放行
                if owner_aid:
                    if kind in ('', 'manual') and not src_aid and not md5_hits:
                        # 手工归属(或旧记录缺来源)且无独立内容命中: 不能证明来源普通
                        ratings.append(None)
                    else:
                        ratings.append(None if work is None or work[0] is None
                                      else int(work[0]))
                items.append({'id': row['id'], 'name': row['original_name'], 'trashed_at': row['trashed_at'],
                              'is_r18': combine_ratings(ratings), 'size': metadata.get('size', 0),
                              'thumb': '/api/local-img?root=trash&thumb=1&p=' + quote(row['trash_rel'], safe='')})
            groups = {int(r['id']): str(r['name'] or '')
                      for r in db.conn.execute('SELECT id,name FROM wallpaper_groups')}
            lib_rows = db.conn.execute(
                "SELECT * FROM wallpaper_library_entries WHERE removed_at IS NOT NULL "
                "ORDER BY removed_at DESC").fetchall()
            lib_aids = sorted({str(e['source_artwork_id'] or '') for e in lib_rows
                               if str(e['source_artwork_id'] or '')})
            lib_ratings = {}
            if lib_aids:
                for i in range(0, len(lib_aids), 400):
                    chunk = lib_aids[i:i + 400]
                    for r in db.conn.execute(
                            "SELECT artwork_id, is_r18 FROM artworks WHERE artwork_id IN ("
                            + ",".join("?" for _ in chunk) + ")", chunk):
                        lib_ratings[str(r['artwork_id'])] = (
                            None if r['is_r18'] is None else int(r['is_r18']))
        try:
            img_root = Path(server.paths.user_data(
                server._config["paths"].get("img_subdir") or "img")).resolve()
        except Exception:
            img_root = None
        lib_pre = []
        for e in lib_rows:
            raw = str(e['source_path'] or '')
            fp, exists, rel = None, False, ''
            if raw:
                try:
                    fp = Path(raw).resolve()
                    exists = fp.is_file()
                    if exists and img_root is not None:
                        rel = fp.relative_to(img_root).as_posix()
                except (OSError, ValueError):
                    rel = ''
            status = 'ok' if (exists and rel) else ('missing' if not exists else 'outside')
            try:
                fsize = int(fp.stat().st_size) if exists and fp is not None else 0
                ver = int(fp.stat().st_mtime) if exists and fp is not None else 0
            except OSError:
                fsize, ver, status = 0, 0, 'missing'
            md5 = ''
            if exists and fp is not None:
                try:
                    md5 = md5_cached(fp) or ''
                except Exception:
                    md5 = ''
            lib_pre.append((e, fp, exists, rel, status, fsize, ver, md5))
        try:
            with server._db() as db:
                lib_md5_map = md5_rating_map(db.conn, [x[7] for x in lib_pre])
                lib_rel_map = page_rows_by_rel(
                    db.conn, [x[3] for x in lib_pre if x[3]])
        except Exception:
            lib_md5_map, lib_rel_map = {}, {}
        lib_items = []
        for e, fp, exists, rel, status, fsize, ver, md5 in lib_pre:
            raw = str(e['source_path'] or '')
            try:
                labels = [str(x) for x in json.loads(e['labels_json'] or '[]')]
            except Exception:
                labels = []
            gid = e['group_id']
            try:
                gname = groups.get(int(gid), '') if gid is not None else ''
            except (TypeError, ValueError):
                gname = ''
            regs = lib_rel_map.get(rel.replace('\\', '/').strip('/').lower()) or []
            matched = [x for x in regs if md5 and x['md5'] == md5]
            ratings = list(lib_md5_map.get(md5, [])) if md5 else []
            if regs and not matched:
                ratings.append(None)          # 同名替换/内容已变, 路径登记失效
            src_aid = str(e['source_artwork_id'] or '')
            if src_aid:
                if matched:
                    sr = lib_ratings.get(src_aid)
                    ratings.append(None if sr is None else int(sr))
                else:
                    ratings.append(None)      # 来源登记无法用当前文件核实
            lib_items.append({
                'entry_id': f"lib:{int(e['id'])}",
                'name': str(e['wallpaper_name'] or '') or (fp.name if fp is not None else (
                    Path(raw).name if raw else f"lib:{int(e['id'])}")),
                'removed_at': str(e['removed_at'] or ''),
                'removed_reason': str(e['removed_reason'] or ''),
                'source_status': status,
                'source_artwork_id': src_aid,
                'is_r18': combine_ratings(ratings),
                'favorite': bool(e['favorite']),
                'labels': labels,
                'group_id': gid,
                'group_name': gname,
                'owner_mode': str(e['owner_mode'] or 'inherit'),
                'size': fsize,
                'path': str(fp) if fp is not None else raw,
                'thumb': ('/api/local-img?p=' + quote(rel, safe='') + '&thumb=1&_img_v='
                          + str(ver) + '&wp=1')
                if status == 'ok' else '',
            })
        return {'ok': True, 'items': items, 'library_items': lib_items}

    @app.post('/api/wallpaper/trash/library/<action>')
    @endpoint
    def trash_library_action(action):
        """恢复或彻底移除原图引用记录; 图库源文件与作品数据保持原样。"""
        if action not in ('restore', 'purge'):
            raise ValueError('无效操作')
        ids = entry_ids(body())
        if any(not x.startswith('lib:') for x in ids):
            raise ValueError('原图引用恢复只接受 lib: 条目')
        done, failed = 0, []
        with server._db() as db:
            for eid in ids:
                row = db.get_library_wallpaper_entry(eid)
                if row is None or not str(row.get('removed_at') or ''):
                    failed.append(eid + '：记录不存在或未移出'); continue
                with db.conn:
                    if action == 'purge':
                        # 留来源墓碑, 重启/补登记时旧使用历史不复活
                        if not db.purge_library_wallpaper_entry(eid, '彻底移除'):
                            failed.append(eid + '：记录不存在或未移出'); continue
                    else:
                        db.conn.execute(
                            "UPDATE wallpaper_library_entries SET removed_at=NULL, "
                            "removed_reason='', updated_at=datetime('now'), "
                            "revision=revision+1 WHERE id=? AND removed_at IS NOT NULL",
                            (int(row['id']),))
                done += 1
        notify()
        try:
            server.audit_log.record(
                'restore' if action == 'restore' else 'delete',
                '恢复原图引用' if action == 'restore' else '移除原图引用记录',
                f'{done} 项')
        except OSError:
            pass
        return {'ok': True, 'done': done, 'failed': failed}

    @app.post('/api/wallpaper/trash/<action>')
    @endpoint
    def trash_action(action):
        if action not in ('restore', 'purge'):
            raise ValueError('无效操作')
        if action == 'restore' and server._wall_scan_active():
            raise ValueError('归属扫描进行中，请结束后再恢复')
        data = body()
        ids = data.get('ids')
        if not isinstance(ids, list) or not ids or len(ids) > 5000 or any(not isinstance(i, str) for i in ids):
            raise ValueError('请选择回收记录')
        root = server._trash_root().resolve()
        wall_dir = server.candidates_dir(server._wallpaper_file())
        done, failed = 0, []
        with server._db() as db:
            for tid in dict.fromkeys(ids):
                row = db.conn.execute('SELECT * FROM wallpaper_trash WHERE id=?', (tid,)).fetchone()
                if not row:
                    failed.append(tid + '：记录已不存在'); continue
                source = (root / row['trash_rel']).resolve()
                if root not in source.parents or not source.is_file():
                    failed.append(row['original_name'] + '：回收文件不存在或路径无效'); continue
                if action == 'purge':
                    n, bad = server._recycle_files([str(source)])
                    if n != 1 or bad or source.exists():
                        failed.append(row['original_name'] + '：Windows 回收失败'); continue
                    with db.conn:
                        db.conn.execute('DELETE FROM wallpaper_trash WHERE id=?', (tid,))
                else:
                    parent = Path(row['original_dir']).resolve()
                    name = row['original_name']
                    if not wall_dir or parent != Path(wall_dir).resolve() or Path(name).name != name:
                        failed.append(name + '：原壁纸夹已变更，请恢复原文件夹设置后重试'); continue
                    dest = parent / name
                    if dest.exists() or db.conn.execute('SELECT 1 FROM wallpaper_files WHERE file_name=? COLLATE NOCASE', (name,)).fetchone():
                        failed.append(name + '：原位置已被占用，未覆盖'); continue
                    metadata = json.loads(row['metadata_json'])
                    if metadata.get('group_id') and not db.conn.execute('SELECT 1 FROM wallpaper_groups WHERE id=?', (metadata['group_id'],)).fetchone():
                        metadata['group_id'] = None
                    try:
                        _copy_move(source, dest)
                        try:
                            keys = list(metadata)
                            with db.conn:
                                db.conn.execute('INSERT INTO wallpaper_files(' + ','.join(keys) + ') VALUES(' + ','.join('?' for _ in keys) + ')', tuple(metadata.values()))
                                db.conn.execute('DELETE FROM wallpaper_trash WHERE id=?', (tid,))
                        except Exception:
                            _copy_move(dest, source)
                            raise
                    except Exception as exc:
                        failed.append(name + '：' + str(exc)); continue
                done += 1
        try:
            server.audit_log.record('restore' if action == 'restore' else 'delete', '恢复壁纸' if action == 'restore' else '回收壁纸文件', f'{done} 张')
        except OSError:
            pass
        notify()
        return {'ok': True, 'done': done, 'failed': failed}
