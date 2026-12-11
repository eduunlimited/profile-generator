"""Open Target, type the sign-in email, and press Continue."""

from __future__ import annotations

import asyncio
import random
import re
from collections.abc import Awaitable, Callable
from typing import Any

ACCOUNT_NAME = re.compile(r"^\s*account\s*$", re.I)
SIGN_IN_NAME = re.compile(r"sign\s*in\s+or\s+create\s+account", re.I)
VERIFICATION_TEXT = re.compile(r"quick verification|press\s*&\s*hold", re.I)
SERVER_ERROR_TEXT = re.compile(r"something went wrong on our end", re.I)
TARGET_HOME = "https://www.target.com/"
CLICK_GAP_MIN_MS = 1329
CLICK_GAP_MAX_MS = 4892
TYPE_MIN_MS = 55
TYPE_MAX_MS = 190
CONTINUE_ATTEMPTS = 5

Notify = Callable[[], Awaitable[None] | None]


async def pause_between_clicks() -> None:
    await asyncio.sleep(random.randint(CLICK_GAP_MIN_MS, CLICK_GAP_MAX_MS) / 1000)


async def _verification_visible(page: Any) -> bool:
    if page.is_closed():
        return False
    for frame in page.frames:
        try:
            prompt = frame.get_by_text(VERIFICATION_TEXT)
            if await prompt.count() and await prompt.first.is_visible():
                return True
        except Exception:
            continue
    try:
        modal = page.locator("#px-captcha-modal")
        if await modal.count():
            box = await modal.first.bounding_box()
            if box and box["width"] >= 280 and box["height"] >= 160:
                return True
    except Exception:
        return False
    return False


async def _wait_for_person_to_clear_verification(page: Any, notify: Notify | None) -> None:
    if notify is not None:
        result = notify()
        if result is not None:
            await result
    while True:
        if page.is_closed():
            raise RuntimeError("The browser closed during the press-and-hold check.")
        if not await _verification_visible(page):
            return
        await asyncio.sleep(1)


async def _click_sign_in(page: Any) -> None:
    sign_in = page.locator(
        "#accountNav-signIn a, #accountNav-signIn, [data-test='accountNav-signIn']"
    ).or_(page.get_by_role("link", name=SIGN_IN_NAME)).or_(
        page.get_by_role("button", name=SIGN_IN_NAME)
    )
    await sign_in.first.click(timeout=20_000)


async def _clear_verification_if_needed(page: Any, on_verification: Notify | None) -> None:
    if await _verification_visible(page):
        await _wait_for_person_to_clear_verification(page, on_verification)
        await pause_between_clicks()


def _email_locator(page: Any) -> Any:
    return page.locator("#username, input[name='username'], input[type='email']").or_(
        page.get_by_role("textbox", name=re.compile(r"email|mobile|username", re.I))
    )


async def _page_with_email_field(page: Any) -> tuple[Any, Any] | None:
    context = getattr(page, "context", None)
    candidates = list(context.pages) if context is not None else [page]
    if page not in candidates:
        candidates.append(page)
    for candidate in candidates:
        if candidate.is_closed():
            continue
        field = _email_locator(candidate)
        try:
            if await field.count() and await field.first.is_visible():
                return candidate, field
        except Exception:
            continue
    return None


async def type_like_a_person(field: Any, value: str) -> None:
    """Type into a login field one key at a time. Used for email and password."""
    text = value.strip()
    target = field.first
    await target.click()
    await target.press("Control+A")
    await target.press("Backspace")
    for character in text:
        await target.press_sequentially(character, delay=0)
        await asyncio.sleep(random.randint(TYPE_MIN_MS, TYPE_MAX_MS) / 1000)
        if random.random() < 0.08:
            await asyncio.sleep(random.randint(160, 420) / 1000)


async def _server_error_visible(page: Any) -> bool:
    if page.is_closed():
        return False
    notice = page.get_by_text(SERVER_ERROR_TEXT)
    try:
        return bool(await notice.count()) and await notice.first.is_visible()
    except Exception:
        return False


async def _email_step_left(page: Any) -> bool:
    if page.is_closed():
        return True
    field = _email_locator(page)
    try:
        if not await field.count():
            return True
        return not await field.first.is_visible()
    except Exception:
        return True


async def _wait_for_continue_result(page: Any) -> str:
    saw_clear = False
    for _ in range(20):
        if await _email_step_left(page):
            return "left"
        visible = await _server_error_visible(page)
        if not visible:
            saw_clear = True
        elif saw_clear:
            return "error"
        await asyncio.sleep(0.4)
    if await _email_step_left(page):
        return "left"
    if await _server_error_visible(page):
        return "error"
    return "still"


async def _press_continue_until_clear(page: Any, on_verification: Notify | None) -> None:
    continue_button = page.get_by_role("button", name=re.compile(r"^continue$", re.I)).or_(
        page.locator("#login")
    )
    for attempt in range(1, CONTINUE_ATTEMPTS + 1):
        await _clear_verification_if_needed(page, on_verification)
        try:
            await continue_button.first.click(timeout=20_000)
        except Exception as exc:
            raise RuntimeError("Could not press Continue.") from exc
        result = await _wait_for_continue_result(page)
        if result != "error":
            return
        if attempt == CONTINUE_ATTEMPTS:
            raise RuntimeError("Target still says something went wrong after Continue was pressed 5 times.")
        await pause_between_clicks()


async def _fill_email_and_continue(page: Any, email: str, on_verification: Notify | None) -> None:
    address = email.strip()
    if not address:
        raise RuntimeError("This entry has no email to type.")

    found = await _page_with_email_field(page)
    if found is None:
        await _clear_verification_if_needed(page, on_verification)
        try:
            await _email_locator(page).first.wait_for(state="visible", timeout=45_000)
        except Exception as exc:
            raise RuntimeError("Target did not show the email field.") from exc
        found = await _page_with_email_field(page)
    if found is None:
        raise RuntimeError("Target did not show the email field.")
    page, email_field = found

    await pause_between_clicks()
    await type_like_a_person(email_field, address)

    await pause_between_clicks()
    await _clear_verification_if_needed(page, on_verification)
    keep_signed_in = page.get_by_role("checkbox", name=re.compile(r"keep me signed in", re.I)).or_(
        page.locator("#keepMeSignedIn, input[name='keepMeSignedIn']")
    )
    try:
        checkbox = keep_signed_in.first
        await checkbox.wait_for(state="visible", timeout=8_000)
        if not await checkbox.is_checked():
            await checkbox.check()
    except Exception:
        label = page.get_by_text(re.compile(r"keep me signed in", re.I))
        try:
            await label.first.click(timeout=8_000)
        except Exception as exc:
            raise RuntimeError("Could not check Keep me signed in.") from exc

    await pause_between_clicks()
    await _press_continue_until_clear(page, on_verification)


async def open_target_sign_in(
    page: Any,
    on_verification: Notify | None = None,
    login_email: str = "",
) -> None:
    try:
        await page.goto(TARGET_HOME, wait_until="domcontentloaded", timeout=120_000)
    except Exception as exc:
        raise RuntimeError("Could not open target.com.") from exc

    await pause_between_clicks()
    if await _verification_visible(page):
        await _wait_for_person_to_clear_verification(page, on_verification)
        await pause_between_clicks()

    account = page.locator("#account, [data-test='@web/AccountLink']").or_(
        page.get_by_role("link", name=ACCOUNT_NAME)
    ).or_(page.get_by_role("button", name=ACCOUNT_NAME))
    try:
        await account.first.click(timeout=30_000)
    except Exception as exc:
        if await _verification_visible(page):
            await _wait_for_person_to_clear_verification(page, on_verification)
            await pause_between_clicks()
            try:
                await account.first.click(timeout=30_000)
            except Exception as retry_exc:
                raise RuntimeError("Could not click Account on Target after the press-and-hold check.") from retry_exc
        else:
            raise RuntimeError("Could not click Account on Target.") from exc

    await pause_between_clicks()
    if await _verification_visible(page):
        await _wait_for_person_to_clear_verification(page, on_verification)
        await pause_between_clicks()

    try:
        await _click_sign_in(page)
    except Exception as exc:
        if await _verification_visible(page):
            await _wait_for_person_to_clear_verification(page, on_verification)
            await pause_between_clicks()
            try:
                await _click_sign_in(page)
            except Exception as retry_exc:
                raise RuntimeError(
                    "Could not click Sign in or create account after the press-and-hold check."
                ) from retry_exc
        else:
            raise RuntimeError(
                "Could not click Sign in or create account. The Account menu did not show it."
            ) from exc

    if await _page_with_email_field(page) is None and await _verification_visible(page):
        await _wait_for_person_to_clear_verification(page, on_verification)
        await pause_between_clicks()

    await _fill_email_and_continue(page, login_email, on_verification)
