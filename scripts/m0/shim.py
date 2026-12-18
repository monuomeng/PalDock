"""M0 垫片（P5-11，只做实验，不进产品）：一个进程，标准输入每行一个 JSON 请求，标准输出每行一个 JSON 回答。

只用标准库和 octop_memory 的 Memory。方法：
  probe                         Python、sqlite 版本，FTS5 有没有，octop-memory 版本
  save      {text, kind?}       Memory.store（README 写的公开用法），回 node_id、atom_id
  recall    {query, limit?}     Memory.recall（README 写的公开用法）
  search    {query, limit?}     Memory.search_atoms
  supersede {atom_id, text}     先 store 新的，再 Memory.supersede_atom
  deprecate {atom_id}           Memory.deprecate_atom
  delete    {node_id}           Memory.delete
请求 {"id": 1, "method": "save", "params": {...}}；回答 {"id": 1, "result": ...} 或 {"id": 1, "error": "..."}。
--secure-delete：打开库连接上的 PRAGMA secure_delete（碰了库的私有属性，只为 M0 量「删了还在不在」）。
"""

import argparse
import json
import sqlite3
import sys

from octop_memory import Memory, __version__


def node_out(n):
    return {"node_id": n.id, "atom_id": getattr(n, "atom_id", None), "content": n.content}


def atom_out(a):
    return {"atom_id": a.id, "content": a.assertion}


def probe(_memory, _p):
    con = sqlite3.connect(":memory:")
    try:
        con.execute("CREATE VIRTUAL TABLE t USING fts5(x)")
        fts5 = True
    except sqlite3.OperationalError:
        fts5 = False
    return {"python": sys.version.split()[0], "sqlite": sqlite3.sqlite_version, "fts5": fts5, "octop_memory": __version__}


def save(m, p):
    return node_out(m.store(p["text"], kind=p.get("kind", "Fact")))


def supersede(m, p):
    new = m.store(p["text"], kind=p.get("kind", "Fact"))
    return {"ok": m.supersede_atom(p["atom_id"], new_atom_id=new.atom_id), **node_out(new)}


METHODS = {
    "probe": probe,
    "save": save,
    "recall": lambda m, p: [node_out(n) for n in m.recall(p["query"], limit=p.get("limit", 3))],
    "search": lambda m, p: [atom_out(a) for a in m.search_atoms(p["query"], limit=p.get("limit", 3))],
    "supersede": supersede,
    "deprecate": lambda m, p: {"ok": m.deprecate_atom(p["atom_id"])},
    "delete": lambda m, p: {"ok": m.delete(p["node_id"])},
}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", required=True)
    parser.add_argument("--namespace", required=True)
    parser.add_argument("--secure-delete", action="store_true")
    args = parser.parse_args()
    memory = Memory(namespace=args.namespace, backend_config={"db_path": args.db})
    if args.secure_delete:
        memory._backend._conn.execute("PRAGMA secure_delete=ON")
    out = sys.stdout
    for line in sys.stdin:
        if not line.strip():
            continue
        req = {}
        try:
            req = json.loads(line)
            res = {"id": req.get("id"), "result": METHODS[req["method"]](memory, req.get("params") or {})}
        except Exception as error:  # 回给调用方，进程不退
            res = {"id": req.get("id"), "error": f"{type(error).__name__}: {error}"}
        out.write(json.dumps(res, ensure_ascii=False) + "\n")
        out.flush()


if __name__ == "__main__":
    main()
