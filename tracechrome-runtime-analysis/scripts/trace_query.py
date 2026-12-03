#!/usr/bin/env python3
"""
Lossless TraceChrome trace evidence locator.

This script only indexes, searches, ranges, and retrieves evidence from a
TraceChrome trace_root (or legacy trace directory). It does not decide whether
an environment item should be patched.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from pathlib import Path
from typing import Any, Iterable


TEXT_EXTS = {".jsonl", ".json", ".js", ".txt", ".har", ".log"}
SKIP_DIRS = {"profile", ".git", "__pycache__"}
COMMON_FIELDS = [
    "seq",
    "pid",
    "tid",
    "ts_ms",
    "requestId",
    "request_id",
    "origin_pid",
    "origin_call_id",
    "call_id",
    "parent_call_id",
    "func_id",
    "depth",
    "record_type",
    "record_kind",
    "call_count",
    "op",
    "phase",
    "type",
    "event",
    "target",
    "prop",
    "name",
    "function",
    "callee",
    "method",
    "status",
    "response_status",
    "requestKind",
    "contentType",
    "host",
    "path",
    "file",
    "url",
    "script",
    "source",
    "callee_url",
    "caller_url",
]


def eprint(*parts: object) -> None:
    print(*parts, file=sys.stderr)


def sha16(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()[:16]


def short_text(text: str, limit: int = 96) -> str:
    text = text.replace("\r", "\\r").replace("\n", "\\n")
    if len(text) <= limit:
        return text
    half = max(8, (limit - 10) // 2)
    return f"{text[:half]}...{text[-half:]}"


def summarize_value(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return f"bool:{value}"
    if isinstance(value, (int, float)):
        return f"{type(value).__name__}:{value}"
    if isinstance(value, str):
        if len(value) <= 160:
            return f"str:{short_text(value, 160)}"
        return (
            f"str len={len(value)} sha256={sha16(value)} "
            f"prefix={short_text(value[:48], 48)} suffix={short_text(value[-48:], 48)}"
        )
    if isinstance(value, list):
        return f"list count={len(value)}"
    if isinstance(value, dict):
        keys = list(value.keys())
        shown = ",".join(str(k) for k in keys[:12])
        more = "" if len(keys) <= 12 else f",...(+{len(keys) - 12})"
        return f"object keys=[{shown}{more}]"
    return type(value).__name__


def parse_json_line(text: str) -> Any | None:
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


def make_json_path(parent: str, key: object) -> str:
    if isinstance(key, int):
        return f"{parent}[{key}]"
    key_s = str(key)
    if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", key_s):
        return f"{parent}.{key_s}"
    return f"{parent}[{json.dumps(key_s, ensure_ascii=False)}]"


def iter_scalars(value: Any, path: str = "$") -> Iterable[tuple[str, Any]]:
    stack: list[tuple[str, Any]] = [(path, value)]
    while stack:
        cur_path, cur = stack.pop()
        if isinstance(cur, dict):
            for key, child in reversed(list(cur.items())):
                stack.append((make_json_path(cur_path, key), child))
        elif isinstance(cur, list):
            for idx in range(len(cur) - 1, -1, -1):
                stack.append((make_json_path(cur_path, idx), cur[idx]))
        else:
            yield cur_path, cur


def json_path_tokens(path: str) -> list[object]:
    path = path.strip()
    if not path:
        return []
    if path.startswith("/"):
        # JSON pointer support.
        parts = path.split("/")[1:]
        tokens: list[object] = []
        for part in parts:
            part = part.replace("~1", "/").replace("~0", "~")
            tokens.append(int(part) if part.isdigit() else part)
        return tokens
    if path.startswith("$"):
        path = path[1:]
    if path.startswith("."):
        path = path[1:]

    tokens = []
    i = 0
    buf = []
    while i < len(path):
        ch = path[i]
        if ch == ".":
            if buf:
                tokens.append("".join(buf))
                buf = []
            i += 1
            continue
        if ch == "[":
            if buf:
                tokens.append("".join(buf))
                buf = []
            end = path.find("]", i)
            if end == -1:
                raise ValueError(f"unclosed bracket in path: {path}")
            inner = path[i + 1 : end].strip()
            if (inner.startswith('"') and inner.endswith('"')) or (
                inner.startswith("'") and inner.endswith("'")
            ):
                tokens.append(json.loads(inner.replace("'", '"')))
            elif inner.isdigit() or (inner.startswith("-") and inner[1:].isdigit()):
                tokens.append(int(inner))
            else:
                tokens.append(inner)
            i = end + 1
            continue
        buf.append(ch)
        i += 1
    if buf:
        tokens.append("".join(buf))
    return tokens


def get_path(value: Any, path: str) -> Any:
    cur = value
    for token in json_path_tokens(path):
        if isinstance(token, int):
            if not isinstance(cur, list):
                raise KeyError(f"expected list before [{token}]")
            cur = cur[token]
        else:
            if not isinstance(cur, dict):
                raise KeyError(f"expected object before .{token}")
            cur = cur[token]
    return cur


def resolve_root(root: str) -> Path:
    p = Path(root).expanduser().resolve()
    if not p.exists():
        raise SystemExit(f"root does not exist: {p}")
    return p


def resolve_file(root: Path, file_arg: str) -> Path:
    p = Path(file_arg)
    if not p.is_absolute():
        p = root / p
    p = p.resolve()
    if not p.exists():
        raise SystemExit(f"file does not exist: {p}")
    return p


def rel(root: Path, path: Path) -> str:
    try:
        return str(path.relative_to(root))
    except ValueError:
        return str(path)


def iter_text_files(root: Path, partitions: list[str] | None) -> Iterable[Path]:
    bases: list[Path]
    if partitions:
        bases = [root / part for part in partitions]
    else:
        bases = [root]
    for base in bases:
        if not base.exists():
            continue
        if base.is_file():
            if base.suffix.lower() in TEXT_EXTS:
                yield base
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
            for filename in filenames:
                path = Path(dirpath) / filename
                if path.suffix.lower() in TEXT_EXTS:
                    yield path


def read_line(path: Path, line_no: int) -> str:
    with path.open("r", encoding="utf-8", errors="replace") as fh:
        for idx, line in enumerate(fh, 1):
            if idx == line_no:
                return line.rstrip("\n")
    raise SystemExit(f"line {line_no} not found in {path}")


def base_summary(obj: Any) -> dict[str, Any]:
    if not isinstance(obj, dict):
        return {"type": type(obj).__name__}
    out = {}
    for field in COMMON_FIELDS:
        if field in obj:
            value = obj[field]
            if isinstance(value, (dict, list)):
                out[field] = summarize_value(value)
            else:
                out[field] = value
    return out


def format_summary(root: Path, path: Path, line_no: int, obj: Any, extra: dict[str, Any] | None = None) -> str:
    parts = [f"{rel(root, path)}:{line_no}"]
    summary = base_summary(obj)
    if extra:
        summary.update(extra)
    for key, value in summary.items():
        parts.append(f"{key}={value}")
    return " | ".join(parts)


def emit_record(args: argparse.Namespace, record: dict[str, Any] | str) -> None:
    if args.format == "json":
        print(json.dumps(record, ensure_ascii=False, separators=(",", ":")))
    else:
        print(record if isinstance(record, str) else " | ".join(f"{k}={v}" for k, v in record.items()))


def command_index(args: argparse.Namespace) -> int:
    root = resolve_root(args.root)
    index_path = root / "http_packet" / "index.jsonl"
    if not index_path.exists():
        index_path = root / "index.jsonl"
    if not index_path.exists():
        raise SystemExit(f"http_packet/index.jsonl or index.jsonl not found under {root}")

    count = 0
    with index_path.open("r", encoding="utf-8", errors="replace") as fh:
        for line_no, line in enumerate(fh, 1):
            obj = parse_json_line(line)
            if not isinstance(obj, dict):
                continue
            url_val = str(obj.get("url", ""))
            status_val = obj.get("status", obj.get("response_status", ""))
            kind_val = str(obj.get("requestKind", obj.get("resource_type", "")))
            if args.url and args.url.lower() not in url_val.lower():
                continue
            if args.method and args.method.lower() != str(obj.get("method", "")).lower():
                continue
            if args.status is not None and str(args.status) != str(status_val):
                continue
            if args.kind and args.kind.lower() not in kind_val.lower():
                continue
            emit_record(args, format_summary(root, index_path, line_no, obj))
            count += 1
            if count >= args.limit:
                break
    return 0


def command_search(args: argparse.Namespace) -> int:
    root = resolve_root(args.root)
    flags = 0 if args.case_sensitive else re.IGNORECASE
    pattern = re.compile(args.query if args.regex else re.escape(args.query), flags)
    partitions = args.partition.split(",") if args.partition else None

    count = 0
    for path in iter_text_files(root, partitions):
        with path.open("r", encoding="utf-8", errors="replace") as fh:
            for line_no, line in enumerate(fh, 1):
                if not pattern.search(line):
                    continue
                obj = parse_json_line(line)
                if obj is None:
                    record = f"{rel(root, path)}:{line_no} | raw_match={short_text(line.rstrip(), 180)}"
                    emit_record(args, record)
                else:
                    matches = []
                    for scalar_path, scalar_value in iter_scalars(obj):
                        if pattern.search(str(scalar_value)):
                            matches.append(f"{scalar_path}:{summarize_value(scalar_value)}")
                            if len(matches) >= args.match_paths:
                                break
                    extra = {"match_paths": ";".join(matches) if matches else "$"}
                    emit_record(args, format_summary(root, path, line_no, obj, extra))
                count += 1
                if count >= args.limit:
                    return 0
    return 0


def command_range(args: argparse.Namespace) -> int:
    root = resolve_root(args.root)
    path = resolve_file(root, args.file)
    start = max(1, args.line - args.before)
    end = args.line + args.after
    with path.open("r", encoding="utf-8", errors="replace") as fh:
        for line_no, line in enumerate(fh, 1):
            if line_no < start:
                continue
            if line_no > end:
                break
            text = line.rstrip("\n")
            if args.raw:
                print(f"{rel(root, path)}:{line_no}\t{text}")
                continue
            obj = parse_json_line(text)
            if obj is None:
                emit_record(args, f"{rel(root, path)}:{line_no} | raw={short_text(text, 220)}")
            else:
                emit_record(args, format_summary(root, path, line_no, obj))
    return 0


def command_get(args: argparse.Namespace) -> int:
    root = resolve_root(args.root)
    path = resolve_file(root, args.file)
    text = read_line(path, args.line)
    obj = parse_json_line(text)
    if obj is None:
        if args.path:
            raise SystemExit("cannot apply json path to non-json line")
        value: Any = text
    else:
        value = get_path(obj, args.path) if args.path else obj

    if args.out:
        out_path = Path(args.out).expanduser().resolve()
        mode = "w"
        with out_path.open(mode, encoding="utf-8", errors="replace") as fh:
            if isinstance(value, str) and args.raw:
                fh.write(value)
            else:
                json.dump(value, fh, ensure_ascii=False, indent=2 if args.pretty else None)
                fh.write("\n")
        print(str(out_path))
        return 0

    if isinstance(value, str) and args.raw:
        print(value)
    else:
        print(json.dumps(value, ensure_ascii=False, indent=2 if args.pretty else None))
    return 0


def command_decision_probe(args: argparse.Namespace) -> int:
    root = resolve_root(args.root)
    run_path = root / "run.jsonl"
    if not run_path.exists():
        raise SystemExit(f"run.jsonl not found under {root}")
    target: dict[str, Any] | None = None
    with run_path.open("r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            obj = parse_json_line(line)
            if not isinstance(obj, dict):
                continue
            if args.pid is not None and obj.get("pid") != args.pid:
                continue
            if args.target_seq is not None:
                if obj.get("seq") == args.target_seq:
                    target = obj
                    break
                continue
            if obj.get("member") != args.member:
                continue
            if args.text and args.text not in line and args.text not in json.dumps(obj.get("args", ""), ensure_ascii=False):
                continue
            target = obj
            break
    if target is None:
        raise SystemExit("decision target record not found")
    t_seq = int(target.get("seq") or 0)
    t_pid = target.get("pid")
    t_ctx = target.get("context_id")
    excludes = [x.strip() for x in (args.exclude or "").split(",") if x.strip()]
    ring: list[dict[str, Any]] = []
    after: list[dict[str, Any]] = []
    with run_path.open("r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            obj = parse_json_line(line)
            if not isinstance(obj, dict):
                continue
            seq = int(obj.get("seq") or 0)
            if seq == t_seq or obj.get("type") in ("trace_init", "context_init"):
                continue
            if seq > t_seq and args.after <= 0:
                break
            if seq > t_seq and len(after) >= args.after:
                break
            if t_pid is not None and obj.get("pid") != t_pid:
                continue
            if not args.all_contexts and t_ctx is not None and obj.get("context_id") != t_ctx:
                continue
            iface = str(obj.get("interface") or "")
            member = str(obj.get("member") or "")
            full = f"{iface}.{member}"
            if any(ex == full or ex == iface or ex == member for ex in excludes):
                continue
            if seq < t_seq:
                ring.append(obj)
                if len(ring) > args.window:
                    ring.pop(0)
            else:
                after.append(obj)
    buckets: dict[str, dict[str, Any]] = {}
    for r in ring:
        k = f"{r.get('interface', '')}.{r.get('member', '')}"
        b = buckets.setdefault(k, {"api": k, "count": 0, "first_seq": r.get("seq"), "last_seq": r.get("seq")})
        b["count"] += 1
        b["last_seq"] = r.get("seq")
    out = {
        "decision": {"seq": t_seq, "pid": t_pid, "context_id": t_ctx, "interface": target.get("interface"), "member": target.get("member"), "args": target.get("args")},
        "window": args.window,
        "preceding_summary": sorted(buckets.values(), key=lambda x: (-x["count"], x["first_seq"] or 0)),
        **({"preceding_reads": [base_summary(r) for r in ring]} if args.detail == "full" else {}),
        **({"following_reads": [base_summary(r) for r in after]} if after else {}),
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def command_canvas_sequences(args: argparse.Namespace) -> int:
    root = resolve_root(args.root)
    run_path = root / "run.jsonl"
    if not run_path.exists():
        raise SystemExit(f"run.jsonl not found under {root}")
    canvas2d = {"CanvasRenderingContext2D", "OffscreenCanvasRenderingContext2D"}
    webgl = {"WebGLRenderingContext", "WebGL2RenderingContext"}
    audio = {"OfflineAudioContext", "AudioContext", "BaseAudioContext", "AudioBuffer", "AnalyserNode", "OscillatorNode", "DynamicsCompressorNode", "AudioParam"}
    reads = {"getImageData", "toDataURL", "toBlob", "convertToBlob", "readPixels", "startRendering", "getChannelData", "copyFromChannel", "getFloatFrequencyData", "getByteFrequencyData", "getFloatTimeDomainData", "getByteTimeDomainData"}
    pending: dict[str, dict[str, Any]] = {}
    seqs: list[dict[str, Any]] = []
    with run_path.open("r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            if not any(tok in line for tok in ("Canvas", "WebGL", "Audio", "Analyser", "Oscillator", "Compressor")):
                continue
            obj = parse_json_line(line)
            if not isinstance(obj, dict):
                continue
            iface = str(obj.get("interface") or "")
            domain = "canvas2d" if iface in canvas2d or iface in ("HTMLCanvasElement", "OffscreenCanvas") else ("webgl" if iface in webgl else ("webaudio" if iface in audio else None))
            if not domain or (args.kind != "all" and domain != args.kind):
                continue
            pid = obj.get("pid", 0)
            if args.pid is not None and pid != args.pid:
                continue
            oid = (obj.get("thisObj") or {}).get("id") if isinstance(obj.get("thisObj"), dict) else None
            if not oid:
                continue
            key = f"{pid}:{domain}:{oid}"
            st = pending.setdefault(key, {"idx": 0, "ops": [], "state": {}})
            member = str(obj.get("member") or "")
            if member in reads:
                st["idx"] += 1
                entry = {
                    "draw_sequence_id": f"{pid}:{oid}:{st['idx']}" if domain == "canvas2d" else f"{pid}:{domain}:{oid}:{st['idx']}",
                    "kind": domain,
                    "pid": pid,
                    "context_object_id": oid,
                    "read_seq": obj.get("seq"),
                    "read_method": member,
                    "ops_since_last_read": len(st["ops"]),
                    "context_state": dict(st["state"]),
                    **({"bufferSummary": obj.get("bufferSummary")} if "bufferSummary" in obj else {}),
                    **({"ops": st["ops"]} if args.include_ops else {}),
                }
                seqs.append(entry)
                st["ops"] = []
            elif not member.startswith("get "):
                if member.startswith("set "):
                    st["state"][member[4:]] = obj.get("value")
                st["ops"].append({"seq": obj.get("seq"), "interface": iface, "member": member, "args": obj.get("args")})
    print(json.dumps({"kind": args.kind, "total": len(seqs), "sequences": seqs[: args.limit]}, ensure_ascii=False, indent=2))
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Query TraceChrome trace_root evidence without losing source locations.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_index = sub.add_parser("index", help="filter http_packet/index.jsonl (or legacy index.jsonl)")
    p_index.add_argument("root", help="TraceChrome trace_root directory")
    p_index.add_argument("--url", help="case-insensitive URL substring")
    p_index.add_argument("--method", help="HTTP method")
    p_index.add_argument("--status", help="HTTP status")
    p_index.add_argument("--kind", help="requestKind / resource_type substring")
    p_index.add_argument("--limit", type=int, default=50)
    p_index.add_argument("--format", choices=["text", "json"], default="text")
    p_index.set_defaults(func=command_index)

    p_search = sub.add_parser("search", help="stream search trace text/json files")
    p_search.add_argument("root", help="TraceChrome trace_root directory")
    p_search.add_argument("--query", required=True, help="text or regex to search")
    p_search.add_argument("--regex", action="store_true", help="treat query as regex")
    p_search.add_argument("--case-sensitive", action="store_true")
    p_search.add_argument("--partition", help="comma-separated partitions such as jscall,http_packet,entropy,storage,cookie,event,wasm")
    p_search.add_argument("--limit", type=int, default=80)
    p_search.add_argument("--match-paths", type=int, default=8, help="max matching json paths per record")
    p_search.add_argument("--format", choices=["text", "json"], default="text")
    p_search.set_defaults(func=command_search)

    p_range = sub.add_parser("range", help="read a bounded line window around file:line")
    p_range.add_argument("root", help="TraceChrome trace_root directory")
    p_range.add_argument("--file", required=True, help="file path relative to root, or absolute path")
    p_range.add_argument("--line", type=int, required=True)
    p_range.add_argument("--before", type=int, default=20)
    p_range.add_argument("--after", type=int, default=20)
    p_range.add_argument("--raw", action="store_true", help="print original lines")
    p_range.add_argument("--format", choices=["text", "json"], default="text")
    p_range.set_defaults(func=command_range)

    p_get = sub.add_parser("get", help="retrieve exact JSON field from file:line")
    p_get.add_argument("root", help="TraceChrome trace_root directory")
    p_get.add_argument("--file", required=True, help="file path relative to root, or absolute path")
    p_get.add_argument("--line", type=int, required=True)
    p_get.add_argument("--path", help="json path, e.g. $.args[0].body or /args/0/body")
    p_get.add_argument("--raw", action="store_true", help="print strings without JSON quoting")
    p_get.add_argument("--pretty", action="store_true")
    p_get.add_argument("--out", help="write exact value to file and print output path")
    p_get.set_defaults(func=command_get)

    p_dp = sub.add_parser("decision-probe", help="summarize host API reads around a target seq or postMessage")
    p_dp.add_argument("root", help="TraceChrome trace_root directory")
    p_dp.add_argument("--target-seq", type=int)
    p_dp.add_argument("--member", default="postMessage")
    p_dp.add_argument("--text")
    p_dp.add_argument("--pid", type=int)
    p_dp.add_argument("--window", type=int, default=80)
    p_dp.add_argument("--after", type=int, default=0)
    p_dp.add_argument("--exclude", default="", help="comma-separated noisy APIs e.g. 'Window.get window,Window.atob'")
    p_dp.add_argument("--detail", choices=["summary", "full"], default="summary")
    p_dp.add_argument("--all-contexts", action="store_true")
    p_dp.set_defaults(func=command_decision_probe)

    p_cs = sub.add_parser("canvas-sequences", help="group Canvas 2D / WebGL / WebAudio draw sequences by read-back")
    p_cs.add_argument("root", help="TraceChrome trace_root directory")
    p_cs.add_argument("--kind", choices=["all", "canvas2d", "webgl", "webaudio"], default="all")
    p_cs.add_argument("--pid", type=int)
    p_cs.add_argument("--include-ops", action="store_true")
    p_cs.add_argument("--limit", type=int, default=50)
    p_cs.set_defaults(func=command_canvas_sequences)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
