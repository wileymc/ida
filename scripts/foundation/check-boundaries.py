#!/usr/bin/env python3
"""Reject dependencies from the foundation back into IDA application modules."""
from pathlib import Path
import re

root = Path(__file__).resolve().parents[2]
errors = []
for manifest in (root / "crates").glob("*/Cargo.toml"):
    content = manifest.read_text()
    for dependency in re.findall(r'path\s*=\s*"([^"]+)"', content):
        resolved = (manifest.parent / dependency).resolve()
        if root / "crates" not in resolved.parents:
            errors.append(f"{manifest}: application dependency {dependency}")
for source in (root / "packages/ui").rglob("*"):
    if source.suffix not in (".ts", ".tsx", ".css"): continue
    for dependency in re.findall(r'(?:from\s+|@import\s+|import\s+)[\'"]([^\'"]+)', source.read_text()):
        if dependency.startswith(".") and root / "packages/ui" not in (source.parent / dependency).resolve().parents:
            errors.append(f"{source}: application import {dependency}")
        if not dependency.startswith(".") and dependency not in ("react", "react-dom", "react-icons/lu", "react-icons/pi", "sonner"):
            errors.append(f"{source}: unexpected runtime dependency {dependency}")
if errors: raise SystemExit("\n".join(errors))
print("Foundation dependency boundaries passed")
