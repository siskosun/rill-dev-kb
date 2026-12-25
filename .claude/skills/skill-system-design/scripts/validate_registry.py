#!/usr/bin/env python3
"""Validate a skill-system registry (YAML subset or JSON).

Checks:
  1. ID namespace prefixes are unique
  2. Code/op uniqueness within each registry section; no deprecated-code reuse
  3. Six-element completeness (signature, boundary, default, failure, version, acceptance cases)
  4. Enum key/name uniqueness inside each enum
  5. sample_wiring reference existence and acyclic effect chains
  6. Determinism meta fields present and sane; <TBD> placeholders reported as warnings

Usage: python validate_registry.py <registry.yaml|registry.json>
Exit code 0 = PASS, 1 = FAIL.
"""

import json
import re
import sys
from pathlib import Path

REQUIRED_FIELDS = ("since_version", "owner", "boundary", "default", "failure", "acceptance_cases")
SIGNATURE_FIELDS = ("signature", "params", "payload")
SECTIONS = ("condition_codes", "effect_ops", "trigger_events", "status_types")


def _scalar(text):
    text = text.strip()
    if text in ("", "null", "~"):
        return None
    if text.lower() in ("true", "false"):
        return text.lower() == "true"
    if text.startswith('"') and text.endswith('"'):
        return text[1:-1]
    if text.startswith("'") and text.endswith("'"):
        return text[1:-1]
    if text.startswith("{"):
        inner = text[1:-1].strip()
        out = {}
        if inner:
            for part in _split_top(inner, ","):
                if ":" in part:
                    k, v = part.split(":", 1)
                    out[k.strip().strip('"\'')] = _scalar(v)
        return out
    if text.startswith("["):
        inner = text[1:-1].strip()
        if not inner:
            return []
        return [_scalar(p) for p in _split_top(inner, ",")]
    if re.fullmatch(r"-?\d+", text):
        return int(text)
    if re.fullmatch(r"-?\d+\.\d+", text):
        return float(text)
    return text


def _split_top(text, sep):
    parts, buf, depth = [], [], 0
    for ch in text:
        if ch in "[{":
            depth += 1
        elif ch in "]}":
            depth -= 1
        if ch == sep and depth == 0:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    if buf:
        parts.append("".join(buf))
    return parts


def _strip_comment(line):
    in_quote = None
    for i, ch in enumerate(line):
        if ch in ('"', "'"):
            if in_quote == ch:
                in_quote = None
            elif in_quote is None:
                in_quote = ch
        elif ch == "#" and in_quote is None and (i == 0 or line[i - 1].isspace()):
            return line[:i]
    return line


def _parse_list_item(rest):
    if ":" in rest and not rest.startswith(("{", "[")):
        key, val = rest.split(":", 1)
        key = key.strip().strip('"\'')
        val = val.strip()
        item = {key: _scalar(val) if val else {}}
        return item
    return _scalar(rest)


# Fix list handling: when a key has an empty value, its children may be "- ..." lines.
# Patch parse loop to attach lists directly to the owning key.
def load_registry(path):
    text = Path(path).read_text(encoding="utf-8")
    if path.suffix.lower() == ".json":
        return json.loads(text)

    lines = []
    for raw in text.splitlines():
        line = _strip_comment(raw).rstrip()
        if line.strip():
            lines.append((len(line) - len(line.lstrip(" ")), line.strip()))

    root = {}
    # stack entries: (indent, container, owner_key_of_container)
    stack = [(-1, root, None)]
    for idx, (indent, content) in enumerate(lines):
        while len(stack) > 1 and indent <= stack[-1][0]:
            stack.pop()
        _, parent, _ = stack[-1]

        if content.startswith("- "):
            rest = content[2:].strip()
            if not isinstance(parent, list):
                raise ValueError(f"Unexpected list item: {content}")
            parent.append(_parse_list_item(rest))
            stack.append((indent, parent[-1], None))
            continue

        if ":" not in content:
            raise ValueError(f"Cannot parse line: {content}")
        key, val = content.split(":", 1)
        key, val = key.strip().strip("'\""), val.strip()
        if val != "":
            parent[key] = _scalar(val)
        else:
            # Look ahead from the next line to decide list vs dict
            child_is_list = False
            if idx + 1 < len(lines):
                nxt_indent, nxt = lines[idx + 1]
                if nxt_indent > indent and nxt.startswith("- "):
                    child_is_list = True
            child = [] if child_is_list else {}
            parent[key] = child
            stack.append((indent, child, key))
    return root


def validate(reg):
    errors, warnings = [], []
    required_meta = ("project", "version", "logic_tps", "global_action_gap_ticks", "max_trigger_depth", "max_reentry")
    meta = reg.get("meta", {})
    if not isinstance(meta, dict):
        errors.append("meta 必须是映射")
        meta = {}
    for k in required_meta:
        if k not in meta or meta[k] is None:
            errors.append(f"meta.{k} 缺失或为 null")

    for k in ("logic_tps", "max_trigger_depth"):
        if isinstance(meta.get(k), (int, float)) and meta[k] <= 0:
            errors.append(f"meta.{k} 必须 > 0")
    for k in ("global_action_gap_ticks", "max_reentry"):
        if isinstance(meta.get(k), (int, float)) and meta[k] < 0:
            errors.append(f"meta.{k} 不能为负")

    ns = meta.get("id_namespaces", {})
    if isinstance(ns, dict):
        prefixes = [v for v in ns.values() if isinstance(v, str)]
        if len(prefixes) != len(set(prefixes)):
            errors.append("meta.id_namespaces 中存在重复前缀")
    else:
        errors.append("meta.id_namespaces 必须是映射")

    seen_codes = {}
    total_entries = 0
    for section in SECTIONS:
        entries = reg.get(section, [])
        if not isinstance(entries, list):
            errors.append(f"{section} 必须是列表")
            continue
        for idx, entry in enumerate(entries):
            total_entries += 1
            if not isinstance(entry, dict):
                errors.append(f"{section}[{idx}] 必须是映射")
                continue
            code = entry.get("code") or entry.get("op")
            if not code:
                errors.append(f"{section}[{idx}] 缺少 code/op")
                continue
            key = (section, str(code))
            if key in seen_codes:
                errors.append(f"{section} 中码位/操作 {code} 重复定义（禁止码位复用）")
            seen_codes[key] = entry
            for field in REQUIRED_FIELDS:
                if field == "default":
                    if "default" not in entry and "defaults" not in entry:
                        errors.append(f"{section}.{code} 缺少六要素字段 default/defaults")
                    continue
                if field not in entry or entry[field] is None:
                    errors.append(f"{section}.{code} 缺少六要素字段 {field}")
            if not any(f in entry and entry[f] is not None for f in SIGNATURE_FIELDS):
                errors.append(f"{section}.{code} 缺少签名/参数字段（signature|params|payload）")
            if entry.get("deprecated_version") and not entry.get("since_version"):
                errors.append(f"{section}.{code} 标了废弃版本但缺 since_version")

    enums = reg.get("enums", {})
    if isinstance(enums, dict):
        for enum_name, mapping in enums.items():
            if not isinstance(mapping, dict):
                errors.append(f"enums.{enum_name} 必须是映射")
                continue
            names = [str(v) for v in mapping.values()]
            if len(names) != len(set(names)):
                errors.append(f"enums.{enum_name} 存在重复枚举名")

    # Reference and cycle checks on sample_wiring
    wiring = reg.get("sample_wiring", {})
    if isinstance(wiring, dict):
        graph = {}
        for node_id, cfg in wiring.items():
            deps = []
            if isinstance(cfg, dict):
                for k, v in cfg.items():
                    if isinstance(v, str) and v.startswith(("SK-", "EF-", "TR-", "SS-")):
                        deps.append(v)
                    elif isinstance(v, list):
                        deps.extend([x for x in v if isinstance(x, str) and x.startswith(("SK-", "EF-", "TR-", "SS-"))])
            graph[node_id] = deps
            for d in deps:
                if d not in wiring:
                    errors.append(f"sample_wiring.{node_id} 引用了未定义的 {d}")
        state = {}
        def dfs(n, path):
            state[n] = 1
            for d in graph.get(n, []):
                if state.get(d) == 1:
                    errors.append(f"sample_wiring 存在循环引用: {' -> '.join(path + [d])}")
                elif state.get(d, 0) == 0 and d in graph:
                    dfs(d, path + [d])
            state[n] = 2
        for n in graph:
            if state.get(n, 0) == 0:
                dfs(n, [n])

    if "<TBD>" in json.dumps(reg, ensure_ascii=False):
        warnings.append("注册表中仍含 <TBD> 占位，定稿前需确认")

    return errors, warnings, total_entries


def main():
    if len(sys.argv) != 2:
        print("用法: python validate_registry.py <registry.yaml|registry.json>")
        return 2
    path = Path(sys.argv[1])
    if not path.exists():
        print(f"文件不存在: {path}")
        return 2
    try:
        reg = load_registry(path)
    except Exception as exc:  # noqa: BLE001
        print(f"解析失败: {exc}")
        return 1
    errors, warnings, total = validate(reg)
    print(f"注册表: {path}")
    print(f"条目总数: {total}")
    for w in warnings:
        print(f"  [WARN] {w}")
    for e in errors:
        print(f"  [ERROR] {e}")
    if errors:
        print(f"FAIL: {len(errors)} 项错误")
        return 1
    print(f"PASS: 码位唯一、六要素齐全、引用与无环校验通过（{len(warnings)} 项警告）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
