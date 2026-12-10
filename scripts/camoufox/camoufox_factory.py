from __future__ import annotations

import json
import os
import shutil
import sysconfig
from contextlib import suppress
from pathlib import Path
from typing import Any
from urllib.parse import urlparse


def repair_shadowed_camoufox_modules() -> None:
    """Remove leftover package folders that hide a newer single-file module.

    Camoufox replaced ``webgl/`` with ``webgl.py``. An in-place app update can
    leave the old folder in place, and Python then imports that folder instead
    of the module the rest of the package expects.
    """
    roots: list[Path] = []
    purelib = sysconfig.get_paths().get("purelib")
    if purelib:
        roots.append(Path(purelib) / "camoufox")
    for entry in os.environ.get("PYTHONPATH", "").split(os.pathsep):
        if entry.strip():
            roots.append(Path(entry.strip()) / "camoufox")

    seen: set[Path] = set()
    for package_dir in roots:
        try:
            resolved = package_dir.resolve()
        except OSError:
            continue
        if resolved in seen or not package_dir.is_dir():
            continue
        seen.add(resolved)
        for module_file in package_dir.glob("*.py"):
            if module_file.name == "__init__.py":
                continue
            shadow = package_dir / module_file.stem
            if not (shadow / "__init__.py").is_file():
                continue
            shutil.rmtree(shadow, ignore_errors=True)
            cache = package_dir / "__pycache__"
            if cache.is_dir():
                for stale in cache.glob(f"{module_file.stem}*.pyc"):
                    stale.unlink(missing_ok=True)


repair_shadowed_camoufox_modules()


def _parse_host_port_user_pass(raw: str) -> dict[str, str] | None:
    parts = raw.split(":")
    if len(parts) < 4:
        return None
    host, port_s, username = parts[0], parts[1], parts[2]
    password = ":".join(parts[3:])
    if not host or not port_s.isdigit() or not username:
        return None
    return {
        "server": f"http://{host}:{int(port_s)}",
        "username": username,
        "password": password,
    }


def parse_proxy_server(server: str) -> dict[str, str]:
    raw = server.strip()
    if not raw or raw.lower() in {"none", "direct"}:
        raise ValueError(f"Invalid proxy server URL: {server}")

    if "://" not in raw and "@" not in raw:
        colon_form = _parse_host_port_user_pass(raw)
        if colon_form:
            return colon_form

    if "://" not in raw:
        raw = "http://" + raw
    parsed = urlparse(raw)
    try:
        port = parsed.port
    except ValueError as exc:
        netloc = parsed.netloc
        colon_form = _parse_host_port_user_pass(netloc)
        if colon_form:
            if parsed.scheme and parsed.scheme != "http":
                colon_form["server"] = colon_form["server"].replace(
                    "http://", f"{parsed.scheme}://", 1
                )
            return colon_form
        raise ValueError(f"Invalid proxy server URL: {server}") from exc

    if not parsed.hostname or not port:
        raise ValueError(f"Invalid proxy server URL: {server}")
    proxy: dict[str, str] = {"server": f"{parsed.scheme}://{parsed.hostname}:{port}"}
    if parsed.username:
        proxy["username"] = parsed.username
    if parsed.password:
        proxy["password"] = parsed.password
    return proxy


def mask_proxy(server: str) -> str:
    if not server or server.strip().lower() in {"none", "direct"}:
        return "direct"
    try:
        parsed_proxy = parse_proxy_server(server)
        return parsed_proxy["server"].split("://", 1)[-1]
    except Exception:
        return "***"


def load_fingerprint(path: Path) -> dict[str, Any] | None:
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict):
        return None
    # Ignore legacy Chrome fingerprint.json from the old launcher.
    if "userAgent" in data or "user_agent" in data:
        return None
    return data


def save_fingerprint(path: Path, fingerprint: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(fingerprint, indent=2), encoding="utf-8")


def build_camoufox_kwargs(
    *,
    proxy_server: str | None,
    locale: str | None,
    timezone: str | None,
    storage_state_path: Path | None,
    fingerprint: dict[str, Any] | None = None,
    geoip: bool = True,
) -> dict[str, Any]:
    kwargs: dict[str, Any] = {
        "headless": False,
        "humanize": True,
        "firefox_user_prefs": {
            "browser.tabs.closeWindowWithLastTab": True,
            "browser.sessionstore.resume_from_crash": False,
            "browser.startup.page": 0,
            "browser.tabs.warnOnClose": False,
            "browser.tabs.warnOnCloseOtherTabs": False,
            "browser.link.open_newwindow.disabled": True,
        },
    }
    config: dict[str, Any] = {}
    if timezone:
        config["timezone"] = timezone
    if config:
        kwargs["config"] = config
    if geoip and proxy_server:
        kwargs["geoip"] = True
    if proxy_server and proxy_server.strip().lower() not in {"", "none", "direct"}:
        kwargs["proxy"] = parse_proxy_server(proxy_server)
    if locale:
        kwargs["locale"] = locale
    if fingerprint:
        kwargs["fingerprint"] = fingerprint
    # storage_state is applied when creating the Playwright context, not here.
    _ = storage_state_path
    return kwargs


CONFIG_FILENAME = "camoufox_config.json"
STORAGE_FILENAME = "storage_state.json"
PROFILE_DIRNAME = "profile"
LEGACY_MERGED_FILENAME = "legacy-merged.json"
STORAGE_IMPORTED_FILENAME = "storage-imported.json"

# Hardware and noise values that must stay put so a saved cookie looks like the same device.
STICKY_DEVICE_KEYS = (
    "navigator.userAgent",
    "navigator.platform",
    "navigator.hardwareConcurrency",
    "navigator.language",
    "screen.width",
    "screen.height",
    "screen.availWidth",
    "screen.availHeight",
    "webGl:vendor",
    "webGl:renderer",
    "canvas:seed",
    "audio:seed",
    "fonts:spacing_seed",
    "window.history.length",
    "timezone",
)


def summarize_fingerprint(fingerprint: dict[str, Any] | None, timezone: str | None) -> str:
    if not fingerprint:
        tz = timezone or "default timezone"
        return f"Camoufox · {tz} · fingerprint pending"
    navigator = fingerprint.get("navigator") if isinstance(fingerprint.get("navigator"), dict) else {}
    user_agent = (
        navigator.get("userAgent")
        or fingerprint.get("navigator.userAgent")
        or fingerprint.get("userAgent")
        or "Firefox UA"
    )
    browser = "Firefox UA"
    if "Chrome" in str(user_agent):
        browser = "Chrome UA"
    screen = fingerprint.get("screen") if isinstance(fingerprint.get("screen"), dict) else {}
    width = screen.get("width") or fingerprint.get("screen.width") or fingerprint.get("windowWidth") or "?"
    height = screen.get("height") or fingerprint.get("screen.height") or fingerprint.get("windowHeight") or "?"
    tz = timezone or fingerprint.get("timezone") or "?"
    return f"{width}x{height} · {tz} · {browser}"


def config_path(session_dir: Path) -> Path:
    return session_dir / CONFIG_FILENAME


def storage_state_path(session_dir: Path) -> Path:
    return session_dir / STORAGE_FILENAME


def profile_dir(session_dir: Path) -> Path:
    return session_dir / PROFILE_DIRNAME


def load_camoufox_config(path: Path) -> dict[str, Any] | None:
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict) or not data:
        return None
    return data


def save_camoufox_config(path: Path, config: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(config, indent=2), encoding="utf-8")


def config_from_launch_env(env: dict[str, Any] | None) -> dict[str, Any] | None:
    """Reassemble the CAMOU_CONFIG chunks Camoufox actually sends to Firefox."""
    if not env:
        return None
    chunks: list[tuple[int, str]] = []
    for key, value in env.items():
        if not str(key).startswith("CAMOU_CONFIG_"):
            continue
        try:
            index = int(str(key).rsplit("_", 1)[1])
        except (TypeError, ValueError):
            continue
        chunks.append((index, str(value)))
    if not chunks:
        return None
    raw = "".join(value for _, value in sorted(chunks))
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None
    if not isinstance(data, dict):
        return None
    return data


def sticky_device_fields(config: dict[str, Any] | None) -> dict[str, Any]:
    if not config:
        return {}
    return {key: config.get(key) for key in STICKY_DEVICE_KEYS}


def merge_storage_states(paths: list[Path]) -> dict[str, Any]:
    """Newest file wins for the same cookie or localStorage key."""
    cookies: dict[tuple[str, str, str], dict[str, Any]] = {}
    origins: dict[str, dict[str, str]] = {}
    ordered = sorted((path for path in paths if path.is_file()), key=lambda path: path.stat().st_mtime)
    for path in ordered:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(data, dict):
            continue
        for cookie in data.get("cookies") or []:
            if not isinstance(cookie, dict):
                continue
            name = str(cookie.get("name") or "")
            if not name:
                continue
            key = (name, str(cookie.get("domain") or ""), str(cookie.get("path") or "/"))
            cookies[key] = cookie
        for origin in data.get("origins") or []:
            if not isinstance(origin, dict):
                continue
            origin_url = str(origin.get("origin") or "")
            if not origin_url:
                continue
            bucket = origins.setdefault(origin_url, {})
            for item in origin.get("localStorage") or []:
                if not isinstance(item, dict) or not item.get("name"):
                    continue
                bucket[str(item["name"])] = "" if item.get("value") is None else str(item["value"])
    return {
        "cookies": list(cookies.values()),
        "origins": [
            {
                "origin": origin_url,
                "localStorage": [{"name": name, "value": value} for name, value in items.items()],
            }
            for origin_url, items in origins.items()
        ],
    }


def prepare_email_session(session_dir: Path, legacy_dirs: list[Path]) -> None:
    """Fold older per-retailer session files into the one directory for this email."""
    session_dir.mkdir(parents=True, exist_ok=True)
    marker = session_dir / LEGACY_MERGED_FILENAME
    if marker.exists():
        return

    storage_path = storage_state_path(session_dir)
    saved_config = config_path(session_dir)
    sources: list[Path] = []
    configs: list[Path] = []
    for directory in legacy_dirs:
        if not directory.is_dir() or directory.resolve() == session_dir.resolve():
            continue
        legacy_storage = directory / STORAGE_FILENAME
        if legacy_storage.is_file():
            sources.append(legacy_storage)
        legacy_config = directory / CONFIG_FILENAME
        if legacy_config.is_file():
            configs.append(legacy_config)
    if storage_path.is_file():
        sources.append(storage_path)

    if sources:
        storage_path.write_text(
            json.dumps(merge_storage_states(sources), indent=2),
            encoding="utf-8",
        )
    if not saved_config.exists() and configs:
        newest = max(configs, key=lambda path: path.stat().st_mtime)
        saved_config.write_bytes(newest.read_bytes())

    marker.write_text(
        json.dumps({"storageSources": [str(path) for path in sources]}, indent=2),
        encoding="utf-8",
    )


def prepare_camoufox_launch(
    *,
    session_dir: Path,
    proxy_server: str | None,
    locale: str | None,
    timezone: str | None,
) -> dict[str, Any]:
    """Build launch options that reuse the email's saved Camoufox device.

    The first launch lets Camoufox generate a Windows identity and writes that
    config. Later launches pass the same config back. Camoufox only fills keys
    that are missing, so the user agent, screen, GPU, fonts, and noise seeds
    stay on the device that owns the cookie.
    """
    profile = profile_dir(session_dir)
    profile.mkdir(parents=True, exist_ok=True)
    saved_path = config_path(session_dir)
    saved = load_camoufox_config(saved_path)
    config: dict[str, Any] = dict(saved) if saved else {}
    if timezone and "timezone" not in config:
        config["timezone"] = timezone

    base = build_camoufox_kwargs(
        proxy_server=proxy_server,
        locale=locale,
        timezone=None,
        storage_state_path=None,
        geoip=bool(proxy_server),
    )
    from camoufox.utils import launch_options

    options = launch_options(
        headless=base["headless"],
        humanize=base["humanize"],
        os="windows",
        geoip=base.get("geoip"),
        proxy=base.get("proxy"),
        locale=base.get("locale"),
        config=config or None,
        firefox_user_prefs=base["firefox_user_prefs"],
        # Timezone and, on later launches, the whole device config are pinned on purpose.
        i_know_what_im_doing=True,
        user_data_dir=str(profile),
    )
    launched = config_from_launch_env(options.get("env"))
    if launched:
        save_camoufox_config(saved_path, launched)
    return {
        "kwargs": {
            "from_options": options,
            "persistent_context": True,
        },
        "fingerprint": launched,
        "fingerprintSummary": summarize_fingerprint(launched, timezone),
    }


def _sanitize_cookie(cookie: dict[str, Any]) -> dict[str, Any] | None:
    name = cookie.get("name")
    if not name or cookie.get("value") is None:
        return None
    allowed = ("name", "value", "domain", "path", "expires", "httpOnly", "secure", "sameSite", "url")
    cleaned: dict[str, Any] = {}
    for key in allowed:
        if key not in cookie or cookie[key] is None:
            continue
        cleaned[key] = cookie[key]
    if "domain" not in cleaned and "url" not in cleaned:
        return None
    same_site = cleaned.get("sameSite")
    if isinstance(same_site, str):
        normalized = {"strict": "Strict", "lax": "Lax", "none": "None"}.get(same_site.lower(), same_site)
        if normalized in {"Strict", "Lax", "None"}:
            cleaned["sameSite"] = normalized
        else:
            cleaned.pop("sameSite", None)
    return cleaned


async def import_storage_state_once(context: Any, session_dir: Path) -> bool:
    """Load saved cookies and localStorage the first time this profile is used."""
    marker = session_dir / STORAGE_IMPORTED_FILENAME
    path = storage_state_path(session_dir)
    if marker.exists() or not path.is_file():
        return False
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    if not isinstance(data, dict):
        return False

    cookies = [
        cleaned
        for cookie in (data.get("cookies") or [])
        if isinstance(cookie, dict)
        for cleaned in [_sanitize_cookie(cookie)]
        if cleaned is not None
    ]
    if cookies:
        try:
            await context.add_cookies(cookies)
        except Exception:
            for cookie in cookies:
                with suppress(Exception):
                    await context.add_cookies([cookie])

    for origin in data.get("origins") or []:
        if not isinstance(origin, dict):
            continue
        origin_url = str(origin.get("origin") or "")
        items = origin.get("localStorage") or []
        if not origin_url.startswith("http") or not items:
            continue
        page = await context.new_page()
        try:
            await page.goto(origin_url, wait_until="domcontentloaded", timeout=20_000)
            await page.evaluate(
                """(entries) => {
                    for (const entry of entries) {
                        if (entry && entry.name) localStorage.setItem(entry.name, String(entry.value ?? ""));
                    }
                }""",
                items,
            )
        except Exception:
            pass
        finally:
            with suppress(Exception):
                await page.close()

    marker.write_text(json.dumps({"imported": True}), encoding="utf-8")
    return True


async def shutdown_camoufox(cm: Any, context: Any) -> None:
    from playwright.async_api import PlaywrightContextManager

    with suppress(Exception):
        await context.close()
    cm.browser = None
    with suppress(Exception):
        await PlaywrightContextManager.__aexit__(cm, None, None, None)
