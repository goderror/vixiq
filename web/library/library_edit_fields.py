"""作品编辑字段及输入值规范化。"""

from __future__ import annotations

# ---- 单件作品编辑: 只写/只记实际变化的字段 ----
_EDIT_CONTROL_FIELDS = {"artwork_id", "author_id", "author_name",
                        "merge_author_id", "force_new_author"}
_EDIT_TEXT_FIELDS = ("title", "source", "source_url", "source_author",
                     "publish_date", "thumb_url")
_EDIT_INT_FIELDS = ("illust_type", "is_r18", "bookmark_count")
_EDIT_FIELD_LABELS = {
    "title": "修改标题",
    "illust_type": "修改类型",
    "is_r18": "修改 R18",
    "source": "修改来源",
    "source_url": "修改来源链接",
    "source_author": "修改来源作者",
    "publish_date": "修改发布日期",
    "bookmark_count": "修改收藏数",
    "thumb_url": "修改封面",
    "tags": "修改标签",
    "author": "修改作者",
}


def edit_text(v) -> str:
    return str(v or "").strip()


def edit_norm_tags(tags) -> "list[str]":
    return sorted({edit_text(t) for t in (tags or []) if edit_text(t)})


def edit_dedupe_tags(tags) -> "list[str]":
    out: "list[str]" = []
    seen: "set[str]" = set()
    for t in (tags or []):
        name = edit_text(t)
        if name and name not in seen:
            seen.add(name)
            out.append(name)
    return out


def edit_int(v) -> "int | None":
    if v is None or str(v).strip() == "":
        return None
    try:
        return int(v)
    except (TypeError, ValueError):
        return None
