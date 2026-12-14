"""用隔离的应用和真实订阅队列核对事件流及断线后的刷新补偿。"""
import atexit
import json
import queue
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from utils import paths
from web.system.event_bus import EventHub


class TestEventRoutes(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(paths, "writable_root", return_value=root))
        self.enterContext(patch.object(paths, "_CFG_CACHE", {}))
        self.enterContext(patch.object(paths, "_CLEANUP_REGISTERED", True))
        self.enterContext(patch("utils.activity_log.start"))
        self.enterContext(patch("utils.activity_log.log"))
        if "core.wallpaper_trace" not in sys.modules:
            from core import wallpaper_trace
            atexit.unregister(wallpaper_trace._flush_md5_cache)
        from web.system import activity, dirty
        from web import server

        self.server = server
        self.cap = dirty._DIRTY_ID_CAP
        self.enterContext(patch.dict(activity._ACT_STATE))
        self.enterContext(patch.object(server, "_config", {"paths": {}, "web": {}}))
        self.enterContext(patch.object(server, "_db", side_effect=AssertionError("不应访问图库")))
        self.enterContext(patch.object(dirty, "_dirty_state", {"rev": 0, "scopes": {}}))
        self.hub = self.enterContext(patch.object(server, "_hub", EventHub()))
        self.app = server.create_app()
        self.app.testing = True
        self.client = self.app.test_client()

    def connect(self):
        # 保留真实广播、订阅和取消。空队列立即产生 Empty，避免等 15 秒。
        subscribe = self.hub.subscribe

        def subscribe_nowait():
            q = subscribe()
            get = q.get
            q.get = lambda *args, **kwargs: get(block=False)
            return q

        with patch.object(self.hub, "subscribe", subscribe_nowait):
            stream = self.enterContext(self.client.get("/api/events", buffered=False))
            self.assertEqual(stream.mimetype, "text/event-stream")
            self.assertTrue(stream.cache_control.no_cache)
            self.assertEqual(stream.headers["X-Accel-Buffering"], "no")
            self.assertEqual(next(stream.response), b"retry: 1000\n\n")
        return stream

    def read_event(self, stream):
        frame = next(stream.response)
        self.assertTrue(frame.startswith(b"data: ") and frame.endswith(b"\n\n"), frame)
        return json.loads(frame[6:])

    def test_endpoints_and_guard(self):
        rules = [(r.rule, r.endpoint, r.methods - {"HEAD", "OPTIONS"},
                  self.app.view_functions[r.endpoint].__module__)
                 for r in self.app.url_map.iter_rules()
                 if r.rule in {"/api/events", "/api/focus", "/api/dirty"}]
        self.assertEqual(rules, [
            ("/api/events", "sse_events", {"GET"}, "web.system.event_bus"),
            ("/api/focus", "api_focus", {"POST"}, "web.system.event_bus"),
            ("/api/dirty", "api_dirty", {"GET"}, "web.system.dirty"),
        ])
        self.assertEqual(self.app.after_request_funcs[None][-1].__module__, "web.system.dirty")
        self.server._config["web"]["access_pin"] = "654321"
        for path, _, methods, _ in rules:
            with self.client.open(path, method=next(iter(methods)), headers={"CF-Ray": "test"}) as r:
                self.assertEqual(r.status_code, 401)
        self.assertEqual(self.hub.client_count(), 0)

    def test_keepalive_broadcast_and_disconnect(self):
        first, second = self.connect(), self.connect()
        self.assertEqual(next(first.response), b": keepalive\n\n")
        self.assertEqual(self.client.post("/api/focus").get_json(), {"ok": True, "clients": 2})
        for stream in (first, second):
            self.assertEqual(self.read_event(stream), {"type": "app_focus"})
        with patch.object(self.server, "_hub", EventHub()):
            first.close()  # 断线时仍须从建立连接时的事件中心取消订阅
        self.assertEqual(self.client.get("/api/diag/liveness").get_json()["clients"], 1)
        self.hub.publish({"type": "log", "msg": "下载完成"})
        self.assertEqual(self.read_event(second), {"type": "log", "msg": "下载完成"})
        second.close()
        self.assertEqual(self.client.post("/api/focus").get_json()["clients"], 0)
        self.assertEqual(self.client.get("/api/dirty").get_json()["rev"], 0)

    def test_full_subscriber_does_not_block_another_page(self):
        slow = self.hub.subscribe()
        self.addCleanup(self.hub.unsubscribe, slow)
        slow.maxsize = 2
        stream = self.connect()
        for n in range(3):
            self.hub.publish({"n": n})
        self.assertEqual(slow.get_nowait(), {"n": 1})
        slow.put_nowait({"n": 3})
        with patch.object(slow, "put_nowait", side_effect=queue.Full):
            self.hub.publish({"n": 4})
        self.assertEqual([self.read_event(stream)["n"] for _ in range(4)], [0, 1, 2, 4])

    def test_write_hook_stream_and_reconnect_share_one_revision(self):
        stream = self.connect()
        with patch("utils.audit_log.clear", return_value=1):
            self.assertEqual(self.client.post("/api/logs/operations/clear").status_code, 200)
        event = self.read_event(stream)
        self.assertEqual(event, {"type": "dirty", "rev": 1, "scopes": {"ops": {"rev": 1, "ids": []}}})
        stream.close()

        self.server.mark_dirty("authors", ids=["77"])
        resumed = self.connect()
        missed = self.client.get("/api/dirty", query_string={"since": event["rev"]}).get_json()
        self.assertEqual((missed["since"], missed["rev"], set(missed["scopes"])), (1, 2, {"authors"}))
        self.assertEqual(missed["scopes"]["authors"]["ids"], ["77"])
        self.server.mark_dirty("authors", ids=["77", "78"])
        update = self.read_event(resumed)
        self.assertEqual(update["rev"], 3)
        self.assertEqual(update["scopes"]["authors"], {"rev": 3, "ids": ["77", "78"]})
        self.assertEqual(self.client.get("/api/dirty?since=3").get_json()["scopes"], {})

    def test_first_oversized_batch_invalidates_whole_scope(self):
        stream = self.connect()
        ids = [str(i) for i in range(self.cap)]
        self.server.mark_dirty("pages", ids=ids + ["extra"])
        self.assertEqual(self.read_event(stream)["scopes"]["pages"]["ids"], ["*"])
        self.server.mark_dirty("authors", ids=ids[:1] + ids)  # 去重后刚好达到上限
        snapshot = self.client.get("/api/dirty?since=invalid").get_json()
        self.assertEqual(snapshot["since"], 0)
        self.assertEqual(snapshot["scopes"]["pages"]["ids"], ["*"])
        self.assertEqual(snapshot["scopes"]["authors"]["ids"], ids)

    def test_failed_broadcast_keeps_polling_snapshot(self):
        with patch.object(self.hub, "publish", side_effect=OSError("推送失败")) as publish:
            self.server.mark_dirty("artworks", ids=["101"])
            publish.assert_called_once()
        snapshot = self.client.get("/api/dirty?since=0").get_json()
        self.assertEqual(snapshot["rev"], 1)
        self.assertEqual(snapshot["scopes"]["artworks"]["ids"], ["101"])
