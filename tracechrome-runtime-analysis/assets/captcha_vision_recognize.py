#!/usr/bin/env python3
"""OpenAI-compatible vision captcha recognizer.

The script only solves the image layer. It does not generate challenge tokens,
cookies, signatures, event semantics, or final business validation.
"""

from __future__ import annotations

import argparse
import base64
import json
import mimetypes
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path


DEFAULT_MODEL = "gpt-4.1-mini"

SYSTEM_PROMPT = """You identify visual puzzle elements for Web security research and UI test-harness verification.
Return strict JSON only, without markdown.
Allowed type values:
- slider
- puzzle
- click
- text_click
- order_click
- rotate
- icon_match
- object_click
- grid_select
- unknown

Output schema:
{
  "type": "...",
  "offset": null,
  "target_x": null,
  "bbox": null,
  "points": [],
  "grid_indices": [],
  "angle": null,
  "confidence": 0.0,
  "missing_info": [],
  "reason": ""
}

Rules:
- For slider/puzzle, estimate the gap distance and target x coordinate.
- For click/text_click/order_click/icon_match/object_click, return ordered points as {"x": number, "y": number, "label": "..."}.
- For grid_select, return grid_indices and optionally cell-center points.
- For rotate, return angle or equivalent drag distance if visible.
- Use unknown only when the image evidence is insufficient.
- Do not infer tokens, cookies, signatures, event traces, or request bodies.
"""


def image_data_uri(path: Path) -> str:
    data = path.read_bytes()
    mime = mimetypes.guess_type(path.name)[0] or "image/png"
    encoded = base64.b64encode(data).decode("ascii")
    return f"data:{mime};base64,{encoded}"


def extract_json(text: str) -> dict:
    stripped = text.strip()
    if stripped.startswith("```"):
        stripped = re.sub(r"^```(?:json)?\s*", "", stripped, flags=re.I)
        stripped = re.sub(r"\s*```$", "", stripped)
    try:
        return json.loads(stripped)
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", stripped, flags=re.S)
        if not match:
            raise
        return json.loads(match.group(0))


def api_settings() -> tuple[str, str, str]:
    api_key = os.getenv("VISION_API_KEY") or os.getenv("OPENAI_API_KEY")
    base_url = os.getenv("VISION_API_BASE") or os.getenv("OPENAI_BASE_URL") or "https://api.openai.com/v1"
    model = os.getenv("VISION_MODEL") or os.getenv("OPENAI_VISION_MODEL") or DEFAULT_MODEL
    if not api_key:
        raise RuntimeError("Set VISION_API_KEY or OPENAI_API_KEY before calling the vision API.")
    return api_key, base_url.rstrip("/"), model


def call_vision(images: list[Path], hint: str, timeout: int) -> dict:
    api_key, base_url, model = api_settings()

    content: list[dict] = [{"type": "text", "text": SYSTEM_PROMPT + "\nTask hint:\n" + hint.strip()}]
    for image in images:
        content.append({"type": "image_url", "image_url": {"url": image_data_uri(image)}})

    payload = {
        "model": model,
        "temperature": 0,
        "response_format": {"type": "json_object"},
        "messages": [{"role": "user", "content": content}],
    }

    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        f"{base_url}/chat/completions",
        data=data,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )

    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = json.loads(resp.read().decode("utf-8"))

    text = raw["choices"][0]["message"]["content"]
    result = extract_json(text)
    result.setdefault("raw_model", model)
    return result


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description="Recognize captcha image answers with a vision API.")
    parser.add_argument("images", nargs="+", help="Captcha image paths.")
    parser.add_argument("--hint", default="", help="Optional challenge prompt or expected captcha type.")
    parser.add_argument("--timeout", type=int, default=60, help="HTTP timeout seconds.")
    args = parser.parse_args(argv)

    images = [Path(item) for item in args.images]
    missing = [str(path) for path in images if not path.is_file()]
    if missing:
        print(json.dumps({"type": "unknown", "missing_info": missing, "reason": "image file not found"}, ensure_ascii=False))
        return 2

    try:
        result = call_vision(images, args.hint, args.timeout)
    except (RuntimeError, urllib.error.URLError, KeyError, json.JSONDecodeError) as exc:
        print(json.dumps({"type": "unknown", "missing_info": [str(exc)], "reason": "vision api failed"}, ensure_ascii=False))
        return 1

    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
