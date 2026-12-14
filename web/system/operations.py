"""设置页操作记录。只通过 utils.audit_log 访问审计文本。"""
from flask import jsonify, request

from utils import audit_log


def register(app):
    @app.route("/api/logs/operations")
    def api_logs_operations():
        """📋 操作记录 (审计): 图库/作者的增/改/删历史, 供设置页查看。
        query: limit=200, kind=add|update|delete (空=全部)。"""
        limit = request.args.get("limit", "200")
        try:
            limit = int(limit)
        except (TypeError, ValueError):
            limit = 200
        kind = (request.args.get("kind") or "").strip()
        try:
            return jsonify(audit_log.read(limit=limit, kind=kind))
        except OSError:
            return jsonify({"status": "error", "error": "无法读取操作记录，请检查日志目录"}), 500

    @app.route("/api/logs/operations/clear", methods=["POST"])
    def api_logs_operations_clear():
        """清空操作记录 (不影响任何图库数据, 只删审计文本)。"""
        try:
            cleared = audit_log.clear()
        except OSError:
            return jsonify({"status": "error", "error": "无法清空操作记录，请检查日志文件后重试"}), 500
        return jsonify({"status": "ok", "cleared": cleared})
