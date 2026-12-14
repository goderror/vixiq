"""作者来源链接校验回归: 只走临时库与 test_client, 不触真实目录/账号/网络。"""
import unittest

from autotest.wallpaper.test_wallpaper_duplicates import WallpaperFixture
from web import server as ws

AID = '811299'
GOOD = [{'site': 'pixiv', 'url': f'https://www.pixiv.net/users/{AID}'}]


class AuthorLinksTest(WallpaperFixture):
    def test_author_links_validation(self):
        with ws._db() as db:
            db.upsert_author(AID, 'User')
            db.update_author(AID, urls=GOOD)
            before = db.get_author(AID)
        client = ws.create_app().test_client()
        for bad in (f'https://www.pixiv.net/users/{AID}', {'url': 'x'}, None):
            r = client.post('/api/library/author-edit',
                            json={'author_id': AID, 'urls': bad, 'name': 'Modified'})
            self.assertEqual(r.status_code, 400, bad)
            with ws._db() as db:
                now = db.get_author(AID)
            self.assertEqual(now['urls'], before['urls'], bad)
            self.assertEqual(now['name'], before['name'], bad)
        r = client.post('/api/library/author-edit', json={'author_id': AID})
        self.assertEqual(r.status_code, 200)
        with ws._db() as db:
            kept = db.get_author(AID)
        self.assertEqual(kept['urls'], before['urls'])
        self.assertEqual(kept['name'], before['name'])
        r = client.post('/api/library/author-edit', json={'author_id': AID, 'urls': []})
        self.assertEqual(r.status_code, 200)
        with ws._db() as db:
            cleared = db.get_author(AID)
        self.assertEqual(cleared['urls'], [])


if __name__ == '__main__':
    unittest.main()
