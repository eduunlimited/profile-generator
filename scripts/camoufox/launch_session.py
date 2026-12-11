#!/usr/bin/env python3
"""Launch a headed Camoufox session for one account. Reads JSON from stdin, prints JSON to stdout."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from contextlib import suppress
from pathlib import Path
from typing import Any

# Rust reads this process's stdout as UTF-8. Windows Python defaults to cp1252,
# so a geoip name or progress glyph would make that read fail. Keep the status
# pipe for one JSON line and send library output to stderr.
_STATUS_STREAM = sys.stdout.buffer
for _stream in (sys.stdout, sys.stderr):
    _reconfigure = getattr(_stream, "reconfigure", None)
    if callable(_reconfigure):
        with suppress(Exception):
            _reconfigure(encoding="utf-8", errors="replace")
sys.stdout = sys.stderr

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from camoufox_factory import (
    import_storage_state_once,
    mask_proxy,
    prepare_camoufox_launch,
    prepare_email_session,
    shutdown_camoufox,
    storage_state_path,
)


def _mark_session_running(session_dir: Path, account_id: str) -> None:
    marker = session_dir / "session-running.json"
    marker.write_text(
        json.dumps({"accountId": account_id, "pid": os.getpid()}),
        encoding="utf-8",
    )


def _clear_session_running(session_dir: Path) -> None:
    with suppress(Exception):
        (session_dir / "session-running.json").unlink()


def _emit_automation_progress(request: dict[str, Any], message: str) -> None:
    entry_id = str(request.get("entryId") or "").strip()
    if not entry_id:
        return
    _emit(
        {
            "ok": True,
            "event": "automation-progress",
            "entryId": entry_id,
            "message": message,
        }
    )


def _emit_automation(request: dict[str, Any], ok: bool, message: str) -> None:
    entry_id = str(request.get("entryId") or "").strip()
    if not entry_id:
        return
    _emit(
        {
            "ok": ok,
            "event": "automation",
            "entryId": entry_id,
            "message": message,
            "error": None if ok else message,
        }
    )


def _emit(payload: dict[str, Any]) -> None:
    _STATUS_STREAM.write((json.dumps(payload) + "\n").encode("utf-8"))
    _STATUS_STREAM.flush()


def _fail(message: str, *, code: int = 1) -> None:
    _emit({"ok": False, "error": message})
    raise SystemExit(code)


def _friendly_error(exc: BaseException) -> str:
    message = str(exc).strip()
    name = exc.__class__.__name__
    if name == "InvalidIP" or "Failed to get IP address" in message:
        return (
            "Could not reach the proxy for geo lookup. Check that the proxy host/port/credentials "
            "are correct, the proxy is online, or click refresh to assign a different proxy."
        )
    if "unexpected keyword argument" in message:
        return f"Camoufox launch misconfigured: {message}"
    if "Invalid proxy server URL" in message:
        return message
    if message:
        return message
    return f"Camoufox launch failed ({name})."


async def _wait_for_user_close(context: Any, keep_page: Any) -> None:
    closed = asyncio.Event()

    def mark_closed(*_args: Any) -> None:
        closed.set()

    browser = getattr(context, "browser", None)
    if browser is not None:
        browser.on("disconnected", mark_closed)
    context.on("close", mark_closed)

    async def close_blank_page(page: Any) -> None:
        for _ in range(8):
            if closed.is_set():
                return
            with suppress(Exception):
                if page.is_closed():
                    return
                url = page.url
                if url in ("about:blank", "about:home", "about:newtab"):
                    await page.close()
                    return
            await asyncio.sleep(0.05)

    def on_page(page: Any) -> None:
        if page == keep_page:
            return
        asyncio.create_task(close_blank_page(page))

    context.on("page", on_page)

    while not closed.is_set():
        open_pages = [page for page in context.pages if not page.is_closed()]
        if not open_pages:
            return
        try:
            await asyncio.wait_for(closed.wait(), timeout=0.15)
            return
        except asyncio.TimeoutError:
            continue


async def _load_start_url(page: Any, start_url: str) -> None:
    if not start_url or start_url == "about:blank":
        return
    with suppress(Exception):
        await page.goto(start_url, wait_until="domcontentloaded", timeout=120_000)


async def run_session(request: dict[str, Any]) -> dict[str, Any]:
    try:
        from camoufox.async_api import AsyncCamoufox
    except ImportError as exc:
        if exc.name == "camoufox":
            _fail(
                "Camoufox is not installed. Run: pip install camoufox[geoip] && python -m camoufox fetch"
            )
        _fail(f"Camoufox failed to load: {exc}")

    account_id = str(request.get("accountId") or "").strip()
    session_dir = Path(str(request.get("sessionDir") or "").strip())
    if not account_id or not session_dir:
        _fail("accountId and sessionDir are required.")

    legacy_dirs = [
        Path(str(path))
        for path in (request.get("legacySessionDirs") or [])
        if str(path).strip()
    ]
    prepare_email_session(session_dir, legacy_dirs)
    saved_storage = storage_state_path(session_dir)
    fingerprint_path = session_dir / "camoufox_config.json"

    proxy_server = (request.get("proxyServer") or "").strip() or None
    start_url = (request.get("startUrl") or "").strip() or "about:blank"
    timezone = (request.get("timezone") or "").strip() or None
    locale = (request.get("locale") or "en-US").strip() or "en-US"

    launch = prepare_camoufox_launch(
        session_dir=session_dir,
        proxy_server=proxy_server,
        locale=locale,
        timezone=timezone,
    )
    fingerprint_summary = str(launch["fingerprintSummary"])

    cm = AsyncCamoufox(**launch["kwargs"])
    context = await cm.__aenter__()
    cookies_persisted = False
    load_task: asyncio.Task[None] | None = None
    shutdown_done = False

    _emit(
        {
            "ok": True,
            "started": True,
            "sessionId": account_id,
            "accountId": account_id,
            "browserExecutable": "camoufox",
            "sessionDataDir": str(session_dir),
            "fingerprintPath": str(fingerprint_path),
            "proxyLabel": mask_proxy(proxy_server) if proxy_server else None,
            "fingerprintSummary": fingerprint_summary,
            "startUrl": start_url if start_url != "about:blank" else request.get("startUrl"),
            "cookiesPersisted": False,
        }
    )
    _mark_session_running(session_dir, account_id)

    try:
        await import_storage_state_once(context, session_dir)
        page = context.pages[0] if context.pages else await context.new_page()
        automation = str(request.get("automation") or "").strip()
        if automation == "target-sign-in":
            try:
                from target_sign_in import open_target_sign_in

                def on_verification() -> None:
                    _emit_automation_progress(
                        request,
                        "Target is showing Press & hold. Finish that check in the browser.",
                    )

                login_email = str(request.get("loginEmail") or "").strip()
                login_password = str(request.get("loginPassword") or "")

                def on_progress(message: str) -> None:
                    _emit_automation_progress(request, message)

                greeting = await open_target_sign_in(
                    page,
                    on_verification,
                    login_email,
                    login_password,
                    on_progress,
                )
                _emit_automation(request, True, f"Signed in. Target says {greeting}.")
            except Exception as exc:
                _emit_automation(request, False, _friendly_error(exc))
        else:
            load_task = asyncio.create_task(_load_start_url(page, start_url))
        await _wait_for_user_close(context, page)

        if load_task:
            load_task.cancel()
            with suppress(asyncio.CancelledError):
                await load_task

        with suppress(Exception):
            await context.storage_state(path=str(saved_storage))
        cookies_persisted = saved_storage.exists()

        await shutdown_camoufox(cm, context)
        shutdown_done = True
    finally:
        _clear_session_running(session_dir)
        if load_task and not load_task.done():
            load_task.cancel()
            with suppress(asyncio.CancelledError, Exception):
                await load_task
        if not shutdown_done:
            with suppress(Exception):
                await context.storage_state(path=str(saved_storage))
            cookies_persisted = saved_storage.exists()
            with suppress(Exception):
                await shutdown_camoufox(cm, context)

    return {
        "ok": True,
        "started": False,
        "sessionId": account_id,
        "accountId": account_id,
        "browserExecutable": "camoufox",
        "sessionDataDir": str(session_dir),
        "fingerprintPath": str(fingerprint_path),
        "proxyLabel": mask_proxy(proxy_server) if proxy_server else None,
        "fingerprintSummary": fingerprint_summary,
        "startUrl": start_url if start_url != "about:blank" else request.get("startUrl"),
        "cookiesPersisted": cookies_persisted,
    }


async def main_async(request: dict[str, Any]) -> None:
    try:
        await run_session(request)
    except SystemExit:
        raise
    except Exception as exc:
        _fail(_friendly_error(exc))


def main() -> None:
    parser = argparse.ArgumentParser(description="Launch Camoufox browser session")
    parser.add_argument("--request", help="JSON request payload")
    args = parser.parse_args()

    raw = args.request
    if not raw:
        raw = sys.stdin.read()
    if not raw.strip():
        _fail("Missing JSON request payload.")

    try:
        request = json.loads(raw)
    except json.JSONDecodeError as exc:
        _fail(f"Invalid JSON request: {exc}")

    try:
        asyncio.run(main_async(request))
    except SystemExit:
        raise
    except Exception as exc:
        _fail(_friendly_error(exc))


if __name__ == "__main__":
    main()
