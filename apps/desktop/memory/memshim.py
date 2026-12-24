"""PalDock 项目记忆垫片（P5-12 M1）。

本地服务起一个这样的进程，标准输入每行一个 JSON 请求，标准输出每行一个 JSON 回答，一次只做一件事：
  {"id": 1, "method": "remember", "params": {...}}  →  {"id": 1, "result": {...}} 或 {"id": 1, "error": {"code": "...", "message": "..."}}

只用标准库和 octop_memory（1.0.7，钉子在 scripts/memory/pins.json）。不开端口，不调要模型的路（capture / extract / promote）。
每个项目一个库文件 <root>/proj-<项目 ID>.db，namespace = proj:<项目 ID>（上游把它归一成表前缀，这里一律从 _backend._ns 取）。
同一个文件里另有两张我们自己的表，和上游的写入在同一个事务里：
  paldock_map      mem_ 编号 ↔ 上游 atom（重建会换 atom id，对照跟着库文件走，不跨库）
  paldock_applied  做过的操作编号（op_）和结果（只有编号），同一个操作再来直接回上次的结果
规矩（监督审 M1 设计 V1、V15）：metadata 里只放编号；topic 一律不传；种类只有 Decision、Fact。

方法：
  probe                                    Python、sqlite、octop-memory 版本，隔离判据
  remember  {project, op_id, mem_id, text, kind}
  correct   {project, op_id, mem_id, old_mem_id, text, kind}   存新的并顶掉老的（老的成为改口历史）
  recall    {project, query, limit?, min_shared?, coarse?}    两字词查法 + 按原文数共有词的筛（默认至少 1 个）
  list      {project, limit?}                                 全部版本（当前的、改口顶掉的、停用的）
  forget    {project, op_id, mem_ids, route?}                 真删：甲（删行 + 整理）不行就乙（从留着的重建新库），都不行就停用
  close     {project}                                         关掉这个项目的连接（空闲时）
  drop      {project}                                         关掉并删掉这个项目的库文件（「清掉这个项目的记忆」）
"""

import json
import os
import re
import sqlite3
import sys
import unicodedata
from contextlib import contextmanager

UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
PROJECT_ID = re.compile(rf"ws_{UUID}\Z")
MEM_ID = re.compile(rf"mem_{UUID}\Z")
OP_ID = re.compile(rf"op_{UUID}\Z")
KINDS = ("Decision", "Fact")
TEXT_MAX = 300
LIMIT_MAX = 20
LIST_MAX = 2000
FORGET_MAX = 50
TERMS_MAX = 24
COARSE = 20
COARSE_MAX = 200
# 上游实际存原文的几种形态：全文、candidates.title 的前 80 字、verbatim_quote 的前 200 字
NEEDLE_CUTS = (None, 80, 200)

HAN_RUN = re.compile("[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+")
WORD = re.compile("[A-Za-z0-9][A-Za-z0-9_-]*")


class Refused(Exception):
    """回给调用方的拒绝：code 是固定的几种，message 是给人看的中文。"""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def before_commit():
    """提交前的钩子：产品里什么都不做；runner 的崩溃测试把它换成直接退出进程（监督审 V7）。"""


# ---------------------------------------------------------------- 纯函数（不碰上游，runner 和本地都能直接测）


def split_terms(query):
    """连续汉字切成相邻两个字一组（只有一个字的不要），再加英文词和数字（小写），去重保序，最多 TERMS_MAX 个。"""
    out = []
    for run in HAN_RUN.findall(query):
        out += [run[i:i + 2] for i in range(len(run) - 1)]
    out += [w.lower() for w in WORD.findall(query)]
    return list(dict.fromkeys(out))[:TERMS_MAX]


def shared_terms(terms, text):
    """问话的词有几个出现在这条原文里（英文按小写比）。"""
    low = text.lower()
    return sum(1 for t in terms if t in low)


def need_shared(term_count, min_shared):
    """一条结果至少要和问话共有几个词才留：没给就是 1 个，不随问话长短变（监督 12-22 看 runner 数字后定）；0 = 不筛（只当量对照用）。"""
    if min_shared is None:
        return 1
    return min_shared


def needles(text):
    """核对「删干净没有」要找的串：上游存的三种形态，带 " 或 \\ 的再加 JSON 转义形态（journal 里是转义过的）。"""
    out = []
    for cut in NEEDLE_CUTS:
        piece = text if cut is None else text[:cut]
        out.append(piece)
        escaped = json.dumps(piece, ensure_ascii=False)[1:-1]
        if escaped != piece:
            out.append(escaped)
    return list(dict.fromkeys(out))


def bad_text(text):
    """存之前的检查：一行、1–300 字、没有控制字符和行分隔符。返回问题（None = 能存）。"""
    if not isinstance(text, str) or not text.strip():
        return "内容是空的"
    if len(text) > TEXT_MAX:
        return f"超过 {TEXT_MAX} 字"
    if text != text.strip():
        return "前后有空白"
    if any(unicodedata.category(c) in ("Cc", "Cf", "Zl", "Zp") for c in text):
        return "带换行或控制字符"
    return None


def inside(path, home):
    norm = lambda p: os.path.normcase(os.path.abspath(p)).rstrip("\\/")
    return norm(path) == norm(home) or norm(path).startswith(norm(home) + os.sep)


def isolation_problems():
    """只用运行时自己目录里的东西：-I 开着（不读环境变量、不加用户 site），sys.path 每一项都在 python.exe 所在的目录里。"""
    home = os.path.dirname(os.path.abspath(sys.executable))
    out = []
    if sys.flags.isolated != 1:
        out.append("没带 -I")
    if sys.flags.no_user_site != 1:
        out.append("用户 site-packages 没关")
    outside = [p for p in sys.path if not inside(p, home)]
    if outside:
        out.append(f"运行时目录以外的 sys.path {len(outside)} 条")
    return out


# ---------------------------------------------------------------- 参数


def param(p, key, pattern=None):
    value = p.get(key)
    if not isinstance(value, str) or (pattern is not None and not pattern.match(value)):
        raise Refused("bad_request", f"{key} 不对")
    return value


def text_param(p):
    problem = bad_text(p.get("text"))
    if problem:
        raise Refused("bad_text", problem)
    return p["text"]


def kind_param(p):
    if p.get("kind") not in KINDS:
        raise Refused("bad_request", "kind 只能是 Decision 或 Fact")
    return p["kind"]


def int_param(p, key, default, low, high):
    value = p.get(key, default)
    if value is None:
        return None
    if not isinstance(value, int) or isinstance(value, bool) or not low <= value <= high:
        raise Refused("bad_request", f"{key} 不对")
    return value


# ---------------------------------------------------------------- 一个项目的库


class Project:
    """一个项目的库文件。path 平时是 <root>/proj-<ID>.db，重建时另开一个 .new。"""

    def __init__(self, path, project_id):
        from octop_memory import Memory

        self.id = project_id
        self.path = path
        self.memory = Memory(namespace=f"proj:{project_id}", backend_config={"db_path": self.path})
        self.backend = self.memory._backend
        self.ns = self.backend._ns
        with self.backend._conn_lock:
            self.conn.execute("CREATE TABLE IF NOT EXISTS paldock_map (mem_id TEXT PRIMARY KEY, atom_id TEXT NOT NULL UNIQUE, supersedes TEXT, seq INTEGER NOT NULL UNIQUE)")
            self.conn.execute("CREATE TABLE IF NOT EXISTS paldock_applied (op_id TEXT PRIMARY KEY, result TEXT NOT NULL)")
            self.conn.commit()

    @property
    def conn(self):
        return self.backend._conn

    def close(self):
        self.backend.close()

    @contextmanager
    def tx(self):
        """上游的事务（可重入）：里面的 store、supersede 和我们两张表一起提交，中途出错全部回滚。"""
        with self.memory.backend.transaction():
            yield self.conn
            before_commit()

    def applied(self, op_id):
        row = self.conn.execute("SELECT result FROM paldock_applied WHERE op_id = ?", (op_id,)).fetchone()
        return None if row is None else {**json.loads(row[0]), "replayed": True}

    def record(self, op_id, result):
        self.conn.execute("INSERT INTO paldock_applied (op_id, result) VALUES (?, ?)", (op_id, json.dumps(result, ensure_ascii=False)))
        return result

    def add_map(self, mem_id, atom_id, supersedes):
        self.conn.execute(
            "INSERT INTO paldock_map (mem_id, atom_id, supersedes, seq) VALUES (?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM paldock_map))",
            (mem_id, atom_id, supersedes),
        )

    def atom_of(self, mem_id):
        row = self.conn.execute("SELECT atom_id FROM paldock_map WHERE mem_id = ?", (mem_id,)).fetchone()
        if row is None:
            raise Refused("not_found", "没有这条记忆")
        return row[0]

    def mem_by_atom(self):
        return {r[1]: r[0] for r in self.conn.execute("SELECT mem_id, atom_id FROM paldock_map")}

    def kind_of(self, atom):
        row = self.conn.execute(f"SELECT candidate_type FROM {self.ns}_candidates WHERE id = ?", (atom.candidate_id,)).fetchone()
        return row[0] if row else None

    def store(self, text, kind, mem_id, op_id=None):
        meta = {"mem": mem_id} if op_id is None else {"mem": mem_id, "op": op_id}
        return self.memory.store(text, kind=kind, metadata=meta).atom_id

    def files(self):
        """这个项目在 root 下的全部文件（库、-wal、-shm、重建时的 .new / .old）。"""
        root, base = os.path.split(self.path)
        return [os.path.join(root, n) for n in os.listdir(root) if n.startswith(base)]


# ---------------------------------------------------------------- 方法


def remember(project, p):
    op_id, mem_id = param(p, "op_id", OP_ID), param(p, "mem_id", MEM_ID)
    text, kind = text_param(p), kind_param(p)
    with project.tx():
        done = project.applied(op_id)
        if done is not None:
            return done
        if project.conn.execute("SELECT 1 FROM paldock_map WHERE mem_id = ?", (mem_id,)).fetchone():
            raise Refused("conflict", "这个编号已经有记忆了")
        project.add_map(mem_id, project.store(text, kind, mem_id, op_id), None)
        return project.record(op_id, {"mem_id": mem_id})


def correct(project, p):
    op_id, mem_id, old_mem = param(p, "op_id", OP_ID), param(p, "mem_id", MEM_ID), param(p, "old_mem_id", MEM_ID)
    text, kind = text_param(p), kind_param(p)
    with project.tx():
        done = project.applied(op_id)
        if done is not None:
            return done
        old_atom = project.memory.get_atom(project.atom_of(old_mem))
        if old_atom is None or old_atom.deprecated_at is not None:
            raise Refused("conflict", "那条已经不是当前的了")
        new_atom = project.store(text, kind, mem_id, op_id)
        if not project.memory.supersede_atom(old_atom.id, new_atom_id=new_atom):
            raise Refused("conflict", "那条已经不是当前的了")
        project.add_map(mem_id, new_atom, old_mem)
        return project.record(op_id, {"mem_id": mem_id, "supersedes": old_mem})


def recall(project, p):
    query = p.get("query")
    if not isinstance(query, str):
        raise Refused("bad_request", "query 不对")
    limit = int_param(p, "limit", 5, 1, LIMIT_MAX)
    min_shared = int_param(p, "min_shared", None, 0, TERMS_MAX)
    # 先从上游取多少条再筛（只给量排位用；结果保持上游的先后，不按共有词数重排）
    coarse = int_param(p, "coarse", COARSE, 1, COARSE_MAX)
    terms = split_terms(query)
    # 词表为空时不调上游：search_atom_terms 不加 MATCH，会把全部有效记忆按时间倒序返回（监督审 第一节 2）
    if not terms:
        raise Refused("too_short", "问得太短，换个说法")
    need = need_shared(len(terms), min_shared)
    mems = project.mem_by_atom()
    items = []
    for atom in project.memory.search_atom_terms(terms, limit=coarse):
        shared = shared_terms(terms, atom.assertion)
        if atom.id in mems and shared >= need:
            items.append({"mem_id": mems[atom.id], "text": atom.assertion, "shared": shared})
    return {"terms": len(terms), "items": items[:limit]}


def list_all(project, p):
    limit = int_param(p, "limit", LIST_MAX, 1, LIST_MAX)
    atoms = {a.id: a for a in project.memory.list_atoms(include_deprecated=True, limit=LIST_MAX * 4)}
    mems = project.mem_by_atom()
    out = []
    for mem_id, atom_id, supersedes in project.conn.execute("SELECT mem_id, atom_id, supersedes FROM paldock_map ORDER BY seq DESC LIMIT ?", (limit,)):
        atom = atoms.get(atom_id) or project.memory.get_atom(atom_id)
        if atom is None:
            continue
        state = "current" if atom.deprecated_at is None else ("superseded" if atom.superseded_by else "disabled")
        out.append({"mem_id": mem_id, "text": atom.assertion, "kind": project.kind_of(atom) or "Fact", "state": state, "supersedes": supersedes, "superseded_by": mems.get(atom.superseded_by)})
    return {"items": out}


# ---------------------------------------------------------------- 真删（监督审 V3–V6）


def fts_tables(project):
    rows = project.conn.execute("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name LIKE ? ESCAPE '\\'", (project.ns.replace("_", "\\_") + "\\_%",))
    return [n for n, sql in rows if (sql or "").upper().startswith("CREATE VIRTUAL TABLE")]


def unlink_versions(project, targets):
    """单独删掉改口链中间的一版时，把前后两版接上（上游的 superseded_by 和我们的 supersedes 都接）。"""
    ns = project.ns
    for mem_id, atom in targets:
        prev = project.conn.execute("SELECT supersedes FROM paldock_map WHERE mem_id = ?", (mem_id,)).fetchone()[0]
        project.conn.execute("UPDATE paldock_map SET supersedes = ? WHERE supersedes = ?", (prev, mem_id))
        project.conn.execute(f"UPDATE {ns}_atoms SET superseded_by = ? WHERE superseded_by = ?", (atom.superseded_by, atom.id))


def delete_rows(project, targets):
    """甲的第一步：按 id 删掉这几条在上游各表里的行（FTS 由上游的删除触发器同步），atom_count 用 COUNT 重算。"""
    ns, conn = project.ns, project.conn
    atom_ids = [a.id for _, a in targets]
    cand_ids = [a.candidate_id for _, a in targets]
    raw_ids = sorted({r for _, a in targets for r in a.raw_event_ids})
    entity_ids = sorted({a.entity_id for _, a in targets})
    marks = lambda xs: ",".join("?" * len(xs))
    unlink_versions(project, targets)
    conn.execute(f"DELETE FROM {ns}_memory_nodes WHERE atom_id IN ({marks(atom_ids)})", atom_ids)
    conn.execute(f"DELETE FROM {ns}_journal WHERE target_atom_id IN ({marks(atom_ids)}) OR target_candidate_id IN ({marks(cand_ids)})", atom_ids + cand_ids)
    conn.execute(f"DELETE FROM {ns}_atoms WHERE id IN ({marks(atom_ids)})", atom_ids)
    conn.execute(f"DELETE FROM {ns}_candidates WHERE id IN ({marks(cand_ids)})", cand_ids)
    if raw_ids:
        conn.execute(f"DELETE FROM {ns}_raw_events WHERE id IN ({marks(raw_ids)})", raw_ids)
    mem_ids = [m for m, _ in targets]
    conn.execute(f"DELETE FROM paldock_map WHERE mem_id IN ({marks(mem_ids)})", mem_ids)
    conn.execute(
        f"UPDATE {ns}_entities SET atom_count = (SELECT COUNT(*) FROM {ns}_atoms a WHERE a.entity_id = {ns}_entities.id AND a.deprecated_at IS NULL) WHERE id IN ({marks(entity_ids)})",
        entity_ids,
    )


def compact(project):
    """甲的后半：FTS 合并掉已删的词条 → checkpoint → VACUUM → 再 checkpoint（VACUUM 的结果先进 -wal，主文件的旧页要等 checkpoint 才盖掉）。"""
    with project.backend._conn_lock:
        for t in fts_tables(project):
            project.conn.execute(f"INSERT INTO {t}({t}) VALUES ('optimize')")
        project.conn.commit()
        project.conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        project.conn.execute("VACUUM")
        project.conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")


def found_in_files(paths, strings):
    """按 UTF-8 字节在这些文件里找这些串；回找到的（文件名、第几个串），不回原文。"""
    hits = []
    encoded = [s.encode("utf-8") for s in strings]
    for path in paths:
        try:
            with open(path, "rb") as f:
                data = f.read()
        except OSError:
            continue
        hits += [{"file": os.path.basename(path), "needle": i} for i, b in enumerate(encoded) if b in data]
    return hits


def survivors(project, rows, drop):
    """从留着的记忆导出重建要的东西：按 seq 的原文、种类、改口关系（跳过被删的那几版，前后接上）。"""
    mems = project.mem_by_atom()
    atoms = {a.id: a for a in project.memory.list_atoms(include_deprecated=True, limit=LIST_MAX * 4)}
    found = {atom_id: atoms.get(atom_id) or project.memory.get_atom(atom_id) for _, atom_id, _ in rows}
    succ = {mem: mems.get(found[atom].superseded_by) for mem, atom, _ in rows if found[atom] is not None}
    out = []
    for mem, atom_id, _ in rows:
        atom = found[atom_id]
        if mem in drop or atom is None:
            continue
        nxt = succ.get(mem)
        while nxt in drop:
            nxt = succ.get(nxt)
        out.append({"mem_id": mem, "text": atom.assertion, "kind": project.kind_of(atom) or "Fact", "superseded_by": nxt, "disabled": atom.deprecated_at is not None and nxt is None})
    prev = {o["superseded_by"]: o["mem_id"] for o in out if o["superseded_by"]}
    for o in out:
        o["supersedes"] = prev.get(o["mem_id"])
    return out


def remove_files(paths):
    for path in paths:
        if os.path.exists(path):
            os.remove(path)




def tmp_files(root):
    tmp = os.path.join(root, "tmp")
    return [os.path.join(tmp, n) for n in os.listdir(tmp)] if os.path.isdir(tmp) else []


def rebuild(state, project, drop, op_id=None, result=None):
    """乙：留着的记忆（跳过 drop 里的）写进 .new，连同对照表和做过的操作；写好、关掉，再把旧文件换下来删掉。回 (新的 Project, 条数)。"""
    rows = list(project.conn.execute("SELECT mem_id, atom_id, supersedes FROM paldock_map ORDER BY seq"))
    keep = survivors(project, rows, drop)
    applied = [tuple(r) for r in project.conn.execute("SELECT op_id, result FROM paldock_applied")]
    path = project.path
    new_path, old_path = path + ".new", path + ".old"
    remove_files(with_journals(new_path))
    fresh = Project(new_path, project.id)
    try:
        atoms = {}
        with fresh.tx():
            for o in keep:
                atoms[o["mem_id"]] = fresh.store(o["text"], o["kind"], o["mem_id"])
                fresh.add_map(o["mem_id"], atoms[o["mem_id"]], o["supersedes"])
            for o in keep:
                if o["superseded_by"]:
                    fresh.memory.supersede_atom(atoms[o["mem_id"]], new_atom_id=atoms[o["superseded_by"]])
                elif o["disabled"]:
                    fresh.memory.deprecate_atom(atoms[o["mem_id"]], actor="rule")
            fresh.conn.executemany("INSERT INTO paldock_applied (op_id, result) VALUES (?, ?)", applied)
            if op_id is not None:
                fresh.record(op_id, result)
        kept = fresh.conn.execute("SELECT COUNT(*) FROM paldock_map").fetchone()[0]
        with fresh.backend._conn_lock:
            fresh.conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    finally:
        fresh.close()
    if kept != len(keep):
        remove_files(with_journals(new_path))
        raise RuntimeError(f"新库条数 {kept} 和导出的 {len(keep)} 对不上")
    # 换文件的顺序：旧的改名成 .old → .new 改名成正式的 → 删 .old。中途崩了由启动时的 recover_files 收尾
    state.close(project.id)
    remove_files([path + "-wal", path + "-shm"])
    os.replace(path, old_path)
    os.replace(new_path, path)
    remove_files(with_journals(old_path) + [new_path + "-wal", new_path + "-shm"])
    return state.open(project.id), kept


def with_journals(path):
    return [path, path + "-wal", path + "-shm"]


def recover_files(root):
    """上次重建换文件换到一半就停了：有 .old 说明 .new 已经写完；没有 .old 的 .new 是没写完的。"""
    for name in os.listdir(root):
        path = os.path.join(root, name)
        if name.endswith(".db.old"):
            base = path[: -len(".old")]
            if not os.path.exists(base):
                os.replace(base + ".new" if os.path.exists(base + ".new") else path, base)
            remove_files(with_journals(path))
        elif name.endswith(".db.new") and not os.path.exists(path[: -len(".new")] + ".old"):
            remove_files(with_journals(path))


def disable(project, targets, op_id, result):
    """甲乙都不行时的保底：先停用（查不到），记下这个操作；原文还在库里，调用方说实话。"""
    with project.tx():
        for _, atom in targets:
            project.memory.deprecate_atom(atom.id, actor="rule", note="PalDock forget fallback")
        if project.applied(op_id) is None:
            project.record(op_id, result)


def mem_ids_param(p):
    ids = p.get("mem_ids")
    if not isinstance(ids, list) or not 1 <= len(ids) <= FORGET_MAX or len(set(ids)) != len(ids) or not all(isinstance(m, str) and MEM_ID.match(m) for m in ids):
        raise Refused("bad_request", "mem_ids 不对")
    return ids


def forget(state, p):
    project = state.get(p)
    op_id, mem_ids = param(p, "op_id", OP_ID), mem_ids_param(p)
    route = p.get("route", "auto")
    if route not in ("auto", "rebuild"):
        raise Refused("bad_request", "route 不对")
    done = project.applied(op_id)
    if done is not None:
        # 重放（上次删到一半、或者没删干净）：原文已经不在手上，不能按字节核对；从留着的记忆重建一次，按构造就是干净的
        _, kept = rebuild(state, project, set(done.get("mem_ids", [])))
        return {**done, "route": "rebuild", "clean": True, "scan": False, "kept": kept}
    targets = [(m, project.memory.get_atom(project.atom_of(m))) for m in mem_ids]
    if any(a is None for _, a in targets):
        raise Refused("not_found", "对照表里有、上游没有的记忆")
    strings = list(dict.fromkeys(s for _, a in targets for s in needles(a.assertion)))
    ids = [a.id for _, a in targets]
    others = [r[0] for r in project.conn.execute(f"SELECT assertion FROM {project.ns}_atoms WHERE id NOT IN ({','.join('?' * len(ids))})", ids)]
    # 留着的记忆里正当地含有要找的串：按字节分不出来，直接走乙（新库只从留着的写出来）。
    # 留着的那条在日志里是 JSON 转义过的，转义形态也要比（监督审 61d036f W1）
    others += [json.dumps(o, ensure_ascii=False)[1:-1] for o in others]
    shared = any(s in o for s in strings for o in others)
    control = len(found_in_files(project.files(), strings)) > 0
    result = {"mem_ids": mem_ids}
    if route == "rebuild" or shared:
        try:
            project, kept = rebuild(state, project, set(mem_ids), op_id, result)
        except Exception as error:  # 乙不行：先把文件收拾回原样，再停用保底
            state.recover(project.id)
            disable(state.open(project.id), targets, op_id, result)
            return {**result, "route": "disabled", "clean": False, "scan": False, "control": control, "detail": type(error).__name__}
        if shared:
            # 按构造：新库只从留着的写出来；留着的那条正当含有这段字，按字节扫没有意义，不扫（scan 写 false）
            return {**result, "route": "rebuild_shared", "clean": True, "scan": False, "control": control, "kept": kept}
        hits = found_in_files(project.files() + tmp_files(state.root), strings)
        return {**result, "route": "rebuild", "clean": not hits, "scan": True, "control": control, "kept": kept, "hits": hits}
    with project.tx():
        delete_rows(project, targets)
        project.record(op_id, result)
    compact(project)
    hits = found_in_files(project.files() + tmp_files(state.root), strings)
    if not hits:
        return {**result, "route": "purge", "clean": True, "scan": True, "control": control}
    try:
        project, kept = rebuild(state, project, set())
    except Exception as error:  # 行已经删了（查不到），只是库文件里还没清干净
        state.recover(project.id)
        return {**result, "route": "purge", "clean": False, "scan": True, "control": control, "hits": hits, "detail": type(error).__name__}
    again = found_in_files(project.files() + tmp_files(state.root), strings)
    return {**result, "route": "purge_then_rebuild", "clean": not again, "scan": True, "control": control, "kept": kept, "hits": again}


# ---------------------------------------------------------------- 进程


class State:
    def __init__(self, root):
        self.root = root
        self.projects = {}

    def path_of(self, project_id):
        return os.path.join(self.root, f"proj-{project_id}.db")

    def open(self, project_id):
        if project_id not in self.projects:
            self.projects[project_id] = Project(self.path_of(project_id), project_id)
        return self.projects[project_id]

    def get(self, p):
        return self.open(param(p, "project", PROJECT_ID))

    def close(self, project_id):
        project = self.projects.pop(project_id, None)
        if project is not None:
            project.close()

    def recover(self, project_id):
        """重建中途出错以后：关掉连接，按启动时的规矩把 .new / .old 收拾好，下次用到再打开。"""
        self.close(project_id)
        recover_files(self.root)

    def close_all(self):
        for project_id in list(self.projects):
            self.close(project_id)


def probe(state, _p):
    import octop_memory

    con = sqlite3.connect(":memory:")
    try:
        con.execute("CREATE VIRTUAL TABLE t USING fts5(x)")
        fts5 = True
    except sqlite3.OperationalError:
        fts5 = False
    finally:
        con.close()
    return {"python": sys.version.split()[0], "sqlite": sqlite3.sqlite_version, "fts5": fts5, "octop_memory": octop_memory.__version__, "isolation": isolation_problems(), "open": len(state.projects)}


def close_project(state, p):
    state.close(param(p, "project", PROJECT_ID))
    return {"closed": True}


def drop_project(state, p):
    project_id = param(p, "project", PROJECT_ID)
    state.close(project_id)
    base = os.path.basename(state.path_of(project_id))
    remove_files([os.path.join(state.root, n) for n in os.listdir(state.root) if n.startswith(base)])
    return {"dropped": True}


METHODS = {
    "probe": probe,
    "remember": lambda s, p: remember(s.get(p), p),
    "correct": lambda s, p: correct(s.get(p), p),
    "recall": lambda s, p: recall(s.get(p), p),
    "list": lambda s, p: list_all(s.get(p), p),
    "forget": forget,
    "close": close_project,
    "drop": drop_project,
}


def answer(state, line):
    req = {}
    try:
        req = json.loads(line)
        if not isinstance(req, dict) or req.get("method") not in METHODS:
            raise Refused("bad_request", "没有这个方法")
        params = req.get("params") or {}
        if not isinstance(params, dict):
            raise Refused("bad_request", "params 不对")
        return {"id": req.get("id"), "result": METHODS[req["method"]](state, params)}
    except Refused as refused:
        return {"id": req.get("id") if isinstance(req, dict) else None, "error": {"code": refused.code, "message": str(refused)}}
    except Exception as error:  # 回给调用方，进程不退；只回类型和上游的说明，不回请求里的原文
        return {"id": req.get("id") if isinstance(req, dict) else None, "error": {"code": "internal", "message": f"{type(error).__name__}: {error}"}}


def main(argv=None):
    import argparse
    import logging
    import shutil

    parser = argparse.ArgumentParser()
    parser.add_argument("--root", required=True)
    args = parser.parse_args(argv)
    # 上游的日志里有原文（store 时 info 级别带 assertion）：一律不出，免得删掉的记忆留在 PalDock 的日志里
    upstream = logging.getLogger("octop_memory")
    upstream.addHandler(logging.NullHandler())
    upstream.propagate = False
    problems = isolation_problems()
    if problems:
        sys.stderr.write("记忆进程的运行环境不对：" + "；".join(problems) + "\n")
        return 3
    root = os.path.abspath(args.root)
    tmp = os.path.join(root, "tmp")
    shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(tmp, exist_ok=True)
    recover_files(root)
    state = State(root)
    try:
        for line in sys.stdin:
            if line.strip():
                sys.stdout.write(json.dumps(answer(state, line), ensure_ascii=False) + "\n")
                sys.stdout.flush()
    finally:
        state.close_all()
    return 0


if __name__ == "__main__":
    sys.exit(main())
