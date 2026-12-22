"""octop-memory 非公开调用的回归（P5-12，监督审 V2、V24）：垫片靠这些行为，升级 octop-memory 时这一组必须先过。

只在 GitHub 的 Windows 机器上、用拼好的运行时跑（不进产品，不在云端执行上游代码）：
  <运行时>/python.exe -I -B -X utf8 scripts/memory/upstream-checks.py --dir <空目录>
每一项打印「通过 / 不通过 + 说明」，最后一行是 JSON 汇总；有不通过的退出码 1。文字全是编的。
"""

import argparse
import json
import os
import sys

PROJECT = "ws_0b6c1f4e-6f2a-4c55-9a51-3d0e8f1b2c7a"
NS = "proj:" + PROJECT
PREFIX = "proj_ws_0b6c1f4e_6f2a_4c55_9a51_3d0e8f1b2c7a"
BASE_TABLES = ["meta", "memory_nodes", "raw_events", "candidates", "atoms", "entities", "aliases", "entity_pages", "thread_active_entities", "episodes", "digests", "journal"]
FTS_TABLES = ["memory_fts", "raw_events_fts", "candidates_fts", "atoms_fts", "episodes_fts"]
FTS_SHADOWS = ["data", "idx", "docsize", "config"]
# store 以后原文落在哪些表、哪一列（监督核过的清单）；多出一处，垫片按 id 删行就可能清不到
TEXT_PLACES = sorted(["raw_events.content", "candidates.title", "candidates.assertion", "candidates.verbatim_quote", "atoms.assertion", "atoms.verbatim_quote", "journal.after"])

results = []


def check(name, ok, detail=""):
    results.append({"name": name, "ok": bool(ok), "detail": detail})
    print(("通过  " if ok else "不通过  ") + name + (f"：{detail}" if detail else ""))


def places(conn, prefix, text):
    rows = conn.execute("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\'", (prefix.replace("_", "\\_") + "\\_%",)).fetchall()
    out = []
    for name, sql in rows:
        if (sql or "").upper().startswith("CREATE VIRTUAL TABLE") or any(name.endswith("_" + s) for s in FTS_SHADOWS):
            continue
        for col in [r[1] for r in conn.execute(f'PRAGMA table_info("{name}")')]:
            n = conn.execute(f'SELECT COUNT(*) FROM "{name}" WHERE instr(CAST("{col}" AS BLOB), CAST(? AS BLOB)) > 0', (text,)).fetchone()[0]
            if n:
                out.append(f"{name[len(prefix) + 1:]}.{col}")
    return sorted(out)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", required=True)
    args = parser.parse_args()
    os.makedirs(args.dir, exist_ok=True)
    home = os.environ.get("USERPROFILE") or os.path.expanduser("~")
    home_before = os.path.exists(os.path.join(home, ".octop-memory"))

    from octop_memory import Memory, __version__

    print(f"octop-memory {__version__}，Python {sys.version.split()[0]}")
    db = os.path.join(args.dir, "proj-up.db")
    m = Memory(namespace=NS, backend_config={"db_path": db})
    b = m._backend
    conn = b._conn

    check("namespace 归一成表前缀，从 _backend._ns 取得到", b._ns == PREFIX, b._ns)
    names = sorted(r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'"))
    want = sorted([f"{PREFIX}_{t}" for t in BASE_TABLES] + [f"{PREFIX}_{t}" for t in FTS_TABLES] + [f"{PREFIX}_{t}_{s}" for t in FTS_TABLES for s in FTS_SHADOWS])
    check("这个 namespace 建出来的表名清单", names == want, json.dumps({"多": sorted(set(names) - set(want)), "少": sorted(set(want) - set(names))}, ensure_ascii=False))
    check("库是 WAL、auto_vacuum=INCREMENTAL", conn.execute("PRAGMA journal_mode").fetchone()[0] == "wal" and conn.execute("PRAGMA auto_vacuum").fetchone()[0] == 2)

    text = "回调地址统一走内网网关，外网不开放"
    meta = {"mem": "mem_00000000-0000-4000-8000-000000000001", "op": "op_00000000-0000-4000-8000-000000000002"}
    leaf = m.store(text, kind="Decision", metadata=meta)
    atom = m.get_atom(leaf.atom_id)
    check("store 回叶子节点，带 atom_id", bool(leaf.atom_id) and atom is not None)
    check("topic 不传时 search_terms 是 [\"General\"]", atom.search_terms == ["General"], json.dumps(atom.search_terms))
    node_content = conn.execute(f"SELECT content FROM {PREFIX}_memory_nodes WHERE atom_id = ?", (atom.id,)).fetchone()[0]
    check("叶子节点的 memory_nodes.content 存空串", node_content == "", repr(node_content))
    check("原文落在的地方和清单一致", places(conn, PREFIX, text) == TEXT_PLACES, json.dumps(places(conn, PREFIX, text), ensure_ascii=False))
    meta_places = places(conn, PREFIX, meta["mem"])
    check("metadata 进 raw_events.payload、candidates.payload、memory_nodes.metadata 三处", meta_places == sorted(["raw_events.payload", "candidates.payload", "memory_nodes.metadata"]), json.dumps(meta_places))
    kind = conn.execute(f"SELECT candidate_type FROM {PREFIX}_candidates WHERE id = ?", (atom.candidate_id,)).fetchone()[0]
    check("种类存在 candidates.candidate_type", kind == "Decision", kind)

    other = m.store("测试环境的数据库每周日凌晨重置一次", kind="Fact")
    everything = m.search_atom_terms([], limit=20)
    check("search_atom_terms 词表为空时不加 MATCH，回全部有效记忆（垫片因此不拿空词表调它）", len(everything) == 2, str(len(everything)))
    check("问话带 general 会命中全库（search_terms 那一列；垫片按原文再数一遍）", len(m.search_atom_terms(["general"], limit=20)) == 2)
    hit = m.search_atom_terms(["内网", "网关"], limit=20)
    check("两字词按 OR 查得到", [a.id for a in hit] == [atom.id], str(len(hit)))

    with b._conn_lock:
        count_before = conn.execute(f"SELECT atom_count FROM {PREFIX}_entities WHERE id = ?", (atom.entity_id,)).fetchone()[0]
    newer = m.store("回调地址统一走内网网关，测试环境也一样", kind="Decision")
    ok = m.supersede_atom(atom.id, new_atom_id=newer.atom_id)
    old = m.get_atom(atom.id)
    check("supersede_atom：老的写 superseded_by 和 deprecated_at", ok and old.superseded_by == newer.atom_id and old.deprecated_at is not None)
    check("supersede_atom：老的叶子节点删掉了", conn.execute(f"SELECT COUNT(*) FROM {PREFIX}_memory_nodes WHERE atom_id = ?", (atom.id,)).fetchone()[0] == 0)
    check("supersede_atom：被顶掉的查不到", atom.id not in [a.id for a in m.search_atom_terms(["内网", "网关"], limit=20)])
    check("supersede_atom：对已经顶掉的再顶回 False", m.supersede_atom(atom.id, new_atom_id=other.atom_id) is False)
    count_after = conn.execute(f"SELECT atom_count FROM {PREFIX}_entities WHERE id = ?", (atom.entity_id,)).fetchone()[0]
    check("supersede_atom 不改 atom_count（store 加 1）", count_after == count_before + 1, f"{count_before} → {count_after}")

    before = conn.execute(f"SELECT COUNT(*) FROM {PREFIX}_journal WHERE action = 'deprecate'").fetchone()[0]
    ok = m.deprecate_atom(other.atom_id, actor="rule")
    count_dep = conn.execute(f"SELECT atom_count FROM {PREFIX}_entities WHERE id = ?", (atom.entity_id,)).fetchone()[0]
    journal = conn.execute(f"SELECT before FROM {PREFIX}_journal WHERE action = 'deprecate' AND target_atom_id = ?", (other.atom_id,)).fetchone()
    check("deprecate_atom：atom_count 减 1，写一条 journal，before 里有原文", ok and count_dep == count_after - 1 and journal is not None and "测试环境的数据库" in journal[0] and conn.execute(f"SELECT COUNT(*) FROM {PREFIX}_journal WHERE action = 'deprecate'").fetchone()[0] == before + 1)
    check("deprecate_atom：停用的查不到", other.atom_id not in [a.id for a in m.search_atom_terms(["数据", "据库"], limit=20)])

    listed = m.list_atoms(include_deprecated=True, limit=10)
    check("list_atoms(include_deprecated=True) 回全部三条，新的在前", [a.id for a in listed][:1] == [newer.atom_id] and len(listed) == 3)
    check("list_atoms 默认只回有效的", [a.id for a in m.list_atoms(limit=10)] == [newer.atom_id])

    try:
        with m.backend.transaction():
            m.store("这一条不该留下：事务里抛错", kind="Fact")
            conn.execute("CREATE TABLE IF NOT EXISTS paldock_applied (op_id TEXT PRIMARY KEY, result TEXT NOT NULL)")
            conn.execute("INSERT INTO paldock_applied VALUES ('op_x', '{}')")
            raise RuntimeError("故意的")
    except RuntimeError:
        pass
    gone = conn.execute(f"SELECT COUNT(*) FROM {PREFIX}_atoms WHERE assertion LIKE '这一条不该留下%'").fetchone()[0] == 0
    applied = conn.execute("SELECT COUNT(*) FROM sqlite_master WHERE name = 'paldock_applied'").fetchone()[0]
    applied_rows = conn.execute("SELECT COUNT(*) FROM paldock_applied").fetchone()[0] if applied else 0
    check("backend.transaction() 里 store 和我们自己的表一起回滚（store 不单独提交）", gone and applied_rows == 0)
    with m.backend.transaction():
        with m.backend.transaction():
            inner = m.store("嵌套事务里存的一条", kind="Fact")
    check("transaction() 可重入，嵌套时由外层提交", m.get_atom(inner.atom_id) is not None)

    check("核心路径不碰家目录（没多出 ~/.octop-memory）", os.path.exists(os.path.join(home, ".octop-memory")) == home_before)
    b.close()
    failed = [r["name"] for r in results if not r["ok"]]
    print(json.dumps({"upstream": __version__, "passed": len(results) - len(failed), "failed": failed}, ensure_ascii=False))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
