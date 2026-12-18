"""M0 垫片（P5-11，只做实验，不进产品）：一个进程，标准输入每行一个 JSON 请求，标准输出每行一个 JSON 回答。

只用标准库和 octop_memory 的 Memory。方法：
  probe                         Python、sqlite 版本，FTS5 有没有，octop-memory 版本
  save      {text, kind?}       Memory.store（README 写的公开用法），回 node_id、atom_id
  recall    {query, limit?}     Memory.recall（README 写的公开用法）
  search    {query, limit?}     Memory.search_atoms
  supersede {atom_id, text}     先 store 新的，再 Memory.supersede_atom
  deprecate {atom_id}           Memory.deprecate_atom
  delete    {node_id}           Memory.delete
  terms     {query, limit?}     额外的一种查法：我们自己把查询切成相邻两个汉字和英文词，交给 Memory.search_atom_terms（README 没写，按词 OR）
  scan      {marker}            直接读库（私有的 _backend._conn）：原文的字节留在哪些表、哪一列、几行
  purge     {marker}            真删「甲」：按 scan 找到的普通表删掉含标记的行（FTS 虚表和它的影子表不直接删），再 checkpoint + VACUUM
  export    {}                  还活着的记忆原文（Memory.get_tree，README 没写），真删「乙」重建新库用
请求 {"id": 1, "method": "save", "params": {...}}；回答 {"id": 1, "result": ...} 或 {"id": 1, "error": "..."}。
--secure-delete：打开库连接上的 PRAGMA secure_delete（碰了库的私有属性，只为 M0 量「删了还在不在」）。
"""

import argparse
import json
import re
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


HAN_RUN = re.compile("[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+")
WORD = re.compile("[A-Za-z0-9][A-Za-z0-9_-]*")


def split_terms(query):
    """连续汉字切成相邻两个字一组（只有一个字就留一个字），再加英文词和数字，去重保序。"""
    out = []
    for run in HAN_RUN.findall(query):
        out += [run] if len(run) < 2 else [run[i:i + 2] for i in range(len(run) - 1)]
    out += WORD.findall(query)
    return list(dict.fromkeys(out))


def tables(con):
    rows = con.execute("SELECT name, sql FROM sqlite_master WHERE type = 'table'").fetchall()
    virtual = [n for n, sql in rows if (sql or "").upper().startswith("CREATE VIRTUAL TABLE")]
    shadow = [n for n, _ in rows if any(n.startswith(v + "_") for v in virtual)]
    return [n for n, _ in rows], set(virtual), set(shadow)


def quoted(name):
    return '"' + name.replace('"', '""') + '"'


def hits(con, marker):
    """每张表、每一列里含标记字节的行数（按 UTF-8 字节比，BLOB 也比）。"""
    names, virtual, shadow = tables(con)
    out = []
    for t in names:
        for col in [r[1] for r in con.execute(f"PRAGMA table_info({quoted(t)})").fetchall()]:
            try:
                n = con.execute(f"SELECT COUNT(*) FROM {quoted(t)} WHERE instr(CAST({quoted(col)} AS BLOB), CAST(? AS BLOB)) > 0", (marker,)).fetchone()[0]
            except sqlite3.Error as error:
                out.append({"table": t, "column": col, "error": str(error)})
                continue
            if n:
                out.append({"table": t, "column": col, "rows": n, "virtual": t in virtual, "shadow": t in shadow})
    return out


def purge(m, p):
    con = m._backend._conn
    found = hits(con, p["marker"])
    done = []
    for h in found:
        if h.get("virtual") or h.get("shadow") or "rows" not in h:
            continue
        try:
            cur = con.execute(f"DELETE FROM {quoted(h['table'])} WHERE instr(CAST({quoted(h['column'])} AS BLOB), CAST(? AS BLOB)) > 0", (p["marker"],))
            done.append({"table": h["table"], "column": h["column"], "deleted": cur.rowcount})
        except sqlite3.Error as error:
            done.append({"table": h["table"], "column": h["column"], "error": str(error)})
    con.commit()
    con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    con.execute("VACUUM")
    return {"before": found, "deleted": done, "after": hits(con, p["marker"])}


METHODS = {
    "probe": probe,
    "save": save,
    "recall": lambda m, p: [node_out(n) for n in m.recall(p["query"], limit=p.get("limit", 3))],
    "search": lambda m, p: [atom_out(a) for a in m.search_atoms(p["query"], limit=p.get("limit", 3))],
    "supersede": supersede,
    "deprecate": lambda m, p: {"ok": m.deprecate_atom(p["atom_id"])},
    "delete": lambda m, p: {"ok": m.delete(p["node_id"])},
    "terms": lambda m, p: [atom_out(a) for a in m.search_atom_terms(split_terms(p["query"]), limit=p.get("limit", 3))],
    "scan": lambda m, p: hits(m._backend._conn, p["marker"]),
    "purge": purge,
    "export": lambda m, _p: [n.content for n in m.get_tree() if n.atom_id and n.content],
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
