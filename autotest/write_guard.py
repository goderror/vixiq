"""Write guard: detect raw write SQL passed to DB-API execute methods."""

import ast
import re
import sqlite3
from typing import List, Tuple

_WRITE_OPS = re.compile(r"\b(INSERT|UPDATE|DELETE|REPLACE)\b", re.IGNORECASE)
_LEAD_SKIP = re.compile(r"^(?:\s+|--[^\n]*(?:\n|$)|/\*.*?\*/)*", re.DOTALL)
_METHODS = {"execute", "executemany", "executescript"}


def _strip_leading(sql: str) -> str:
    m = _LEAD_SKIP.match(sql)
    return sql[m.end():] if m else sql


def _statements(sql: str) -> List[str]:
    """Split a script into statements using sqlite3.complete_statement.

    Only a ';' that closes a complete statement ends a statement, so semicolons
    inside string literals or comments never split.  A trailing fragment without
    ';' is returned as the last statement.
    """
    stmts = []
    start = 0
    for i, ch in enumerate(sql):
        if ch != ";":
            continue
        piece = sql[start:i + 1]
        if sqlite3.complete_statement(piece):
            stmts.append(piece)
            start = i + 1
    tail = sql[start:]
    if tail.strip():
        stmts.append(tail)
    return stmts


def _all_writes(sql: str) -> List[str]:
    """Return distinct write keywords, each first-keyword of its own statement."""
    if not sql:
        return []
    ops = []
    for stmt in _statements(sql):
        m = _WRITE_OPS.match(_strip_leading(stmt))
        if not m:
            continue
        word = m.group(1).upper()
        if word not in ops:
            ops.append(word)
    return ops


def _static_prefix(node: ast.AST) -> str:
    """Return the literal prefix of a string-ish expression."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        out = []
        for v in node.values:
            if isinstance(v, ast.Constant) and isinstance(v.value, str):
                out.append(v.value)
            else:
                break
        return "".join(out)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        return _static_prefix(node.left)
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
        if node.func.attr == "format":
            return _static_prefix(node.func.value)
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
        if node.func.id in ("f", "format", "str"):
            if node.args:
                return _static_prefix(node.args[0])
    return ""


def _sql_prefix(node: ast.AST, assigns: dict) -> str:
    """Static prefix of the SQL argument, following a name bound in this scope."""
    if isinstance(node, ast.Name):
        prefix = assigns.get(node.id)
        return prefix if prefix is not None else ""
    return _static_prefix(node)


class _ScopeVisitor(ast.NodeVisitor):
    """Walk in lexical order, tracking simple-name SQL prefixes per scope.

    Each function/async function/class body gets its own binding dict; bindings
    made inside ``with``/``for``/``if`` blocks are visible because the walk
    simply descends into them.  The right-hand side is visited before the
    binding is recorded, so ``sql = sql + x`` still sees the old prefix, and a
    later assignment overwrites the earlier one (a SELECT hides an UPDATE).
    """

    def __init__(self) -> None:
        self.found = set()
        self.env = {}

    def _push(self) -> dict:
        saved = self.env
        self.env = {}
        return saved

    def _pop(self, saved: dict) -> None:
        self.env = saved

    def _bind(self, target: ast.AST, value: ast.AST) -> None:
        self.visit(value)          # 先访问右值, 再记绑定
        self.env[target.id] = _static_prefix(value)

    def visit_Assign(self, node: ast.Assign) -> None:
        for tgt in node.targets:
            if isinstance(tgt, ast.Name):
                self._bind(tgt, node.value)
        if not any(isinstance(t, ast.Name) for t in node.targets):
            self.generic_visit(node)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        if isinstance(node.target, ast.Name) and node.value is not None:
            self._bind(node.target, node.value)
            return
        self.generic_visit(node)

    def _visit_scoped(self, node: ast.AST) -> None:
        saved = self._push()
        self.generic_visit(node)
        self._pop(saved)

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self._visit_scoped(node)

    def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
        self._visit_scoped(node)

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        self._visit_scoped(node)

    def visit_Call(self, node: ast.Call) -> None:
        func = node.func
        if (isinstance(func, ast.Attribute) and func.attr in _METHODS
                and node.args):
            sql = _sql_prefix(node.args[0], self.env)
            if sql:
                for op in _all_writes(sql):
                    self.found.add((node.lineno, op))
        self.generic_visit(node)


def find_raw_writes(source: str) -> List[Tuple[int, str]]:
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return []
    visitor = _ScopeVisitor()
    visitor.visit(tree)
    return sorted(visitor.found)


def self_test() -> None:
    src = 'cur.execute("""\n  -- note\n  UPDATE t SET a=1\n""")'
    assert find_raw_writes(src) == [(1, "UPDATE")], find_raw_writes(src)

    src = 'cur.executemany("DELETE FROM t WHERE id=?", ids)'
    assert find_raw_writes(src) == [(1, "DELETE")], find_raw_writes(src)

    src = 'cur.execute("  /* hi */ insert into t values (1)")'
    assert find_raw_writes(src) == [(1, "INSERT")], find_raw_writes(src)

    src = ('cur.execute("SELECT * FROM t")\n'
           'cur.execute("-- UPDATE in comment\\nSELECT 1")\n'
           'cur.execute("REPLACE INTO t VALUES (1)")\n')
    assert find_raw_writes(src) == [(3, "REPLACE")], find_raw_writes(src)

    src = 'cur.executescript("--x\\nINSERT INTO a VALUES(1);\\nUPDATE b SET c=1;")'
    assert find_raw_writes(src) == [(1, "INSERT"), (1, "UPDATE")], find_raw_writes(src)

    src = 'cur.execute(f"UPDATE t SET a={x}")'
    assert find_raw_writes(src) == [(1, "UPDATE")], find_raw_writes(src)

    # 分号后跟写语句 (原先整段只按首个关键字判断 → 漏检)
    src = 'c.executescript(\'SELECT 1; UPDATE foo SET x=1\')'
    assert find_raw_writes(src) == [(1, "UPDATE")], find_raw_writes(src)

    # 字符串字面量里的分号不是语句边界 (原先误报) —— 结尾无分号的语句也要查
    src = 'c.executescript("INSERT INTO x VALUES(\'a;UPDATE a;\')")'
    assert find_raw_writes(src) == [(1, "INSERT")], find_raw_writes(src)

    # 整段 SELECT 无写语句, 含伪 DELETE/UPDATE 字面量
    src = 'c.executescript("SELECT \'DELETE FROM t; UPDATE t\'; SELECT 1")'
    assert find_raw_writes(src) == [], find_raw_writes(src)

    # 第 1 条是纯 SELECT 里带伪 DELETE, 最后一条才是真写
    src = 'c.executescript("SELECT \'DELETE FROM t; UPDATE t\'; SELECT 1; DELETE FROM t")'
    assert find_raw_writes(src) == [(1, "DELETE")], find_raw_writes(src)

    # 先给 sql 变量赋值为 UPDATE 前缀 (拼接动态内容), 再 execute → 检出
    src = ('def f(db, x):\n'
           '    sql = "UPDATE t SET a=1 WHERE b=" + x\n'
           '    db.conn.execute(sql, (x,))\n')
    assert find_raw_writes(src) == [(3, "UPDATE")], find_raw_writes(src)

    # 同一作用域内 sql 被重新赋值为 SELECT → 不误报
    src = ('def f(db, x):\n'
           '    sql = "UPDATE t SET a=1 WHERE b=" + x\n'
           '    sql = "SELECT * FROM t WHERE b=" + x\n'
           '    db.conn.execute(sql, (x,))\n')
    assert find_raw_writes(src) == [], find_raw_writes(src)

    # with + for 块内的赋值必须可见; 循环体内 rebind 为 SELECT → 只报第 5 行
    src = ('def f():\n'
           ' with db.conn:\n'
           '  for x in xs:\n'
           "   sql = 'UPDATE t SET '+x\n"
           '   db.conn.execute(sql)\n'
           "   sql = 'SELECT 1'\n"
           '   db.conn.execute(sql)')
    assert find_raw_writes(src) == [(5, "UPDATE")], find_raw_writes(src)


if __name__ == "__main__":
    self_test()
    print("write_guard: self_test passed")
