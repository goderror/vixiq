-- UP:
-- =============================================================
-- 作者关注状态缓存: 按「Pixiv 登录账号 + 作者 ID」保存最后一次确认值。
--
-- 用途: 作者管理页进入列表时先读缓存显示可核实状态, 只对可见行懒加载联网
-- 更新; 账号切换/退出后按新账号读取, 不把上一个账号的关注状态当成本账号的。
-- 联网失败时保留这里最后一次确认值, 由前端标记「待核对」。
-- =============================================================
CREATE TABLE IF NOT EXISTS author_follow_state (
    account_id TEXT NOT NULL,
    author_id  TEXT NOT NULL,
    followed   INTEGER NOT NULL,
    checked_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (account_id, author_id)
);

-- DOWN:
-- 回滚 v037 手工执行:
--   DROP TABLE IF EXISTS author_follow_state;
