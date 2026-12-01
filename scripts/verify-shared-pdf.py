#!/usr/bin/env python3
"""Verify a generated LexChrono shared-timeline PDF.

Usage:
  python3 scripts/verify-shared-pdf.py <pdf> [expected timeline title]

Checks:
  * old eyebrow "LEXCHRONO · SHARED TIMELINE" is absent
  * "Back to timeline p." labels are absent
  * "Link: timeline page" footer is absent
  * old generic cover title "Shared Timeline" is absent
  * expected timeline title appears on the cover
"""
from __future__ import annotations
import sys
from pypdf import PdfReader

pdf = sys.argv[1] if len(sys.argv) > 1 else ""
expected = sys.argv[2] if len(sys.argv) > 2 else ""
if not pdf:
    raise SystemExit("usage: verify-shared-pdf.py <pdf> [expected title]")
reader = PdfReader(pdf)
text = "\n".join((page.extract_text() or "") for page in reader.pages)
checks = {
    "old eyebrow removed": "LEXCHRONO  ·  SHARED TIMELINE" not in text and "LEXCHRONO · SHARED TIMELINE" not in text,
    "old cover title removed": "Shared Timeline" not in text,
    "page-number back link removed": "Back to timeline p." not in text,
    "old evidence footer link removed": "Link: timeline page" not in text,
}
if expected:
    checks[f"timeline title present: {expected}"] = expected in text
failed = [name for name, ok in checks.items() if not ok]
for name, ok in checks.items():
    print(("PASS " if ok else "FAIL ") + name)
print(f"Pages: {len(reader.pages)}")
if failed:
    print("FAILED: " + ", ".join(failed))
    raise SystemExit(1)
print("PASS shared-timeline PDF verification")
