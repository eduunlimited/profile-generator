"""Open Target, sign in with email and password, and confirm the account greeting."""

from __future__ import annotations

import asyncio
import random
import re
from collections.abc import Awaitable, Callable
from typing import Any
from urllib.parse import urlparse

ACCOUNT_NAME = re.compile(r"^\s*account\s*$", re.I)
SIGN_IN_NAME = re.compile(r"sign\s*in\s+or\s+create\s+account", re.I)
VERIFICATION_TEXT = re.compile(r"quick verification|press\s*&\s*hold", re.I)
SERVER_ERROR_TEXT = re.compile(r"something went wrong on our end", re.I)
PASSWORD_CHOICE = re.compile(
    r"sign\s*in\s+with\s+password|use\s+password|password\s+instead|enter\s+your\s+password",
    re.I,
)
SIGN_IN_BUTTON = re.compile(r"^\s*sign\s*in(\s+with\s+password)?\s*$", re.I)
SKIP_BUTTON = re.compile(r"^\s*skip(\s+for now)?\s*$", re.I)
PHONE_PROMPT = re.compile(r"add (your |a )?(mobile|phone)|mobile number|phone number", re.I)
HI_GREETING = re.compile(r"hi,\s+\S+", re.I)
HI_GREETING_LABEL = re.compile(r"^\s*hi,\s+\S+\s*$", re.I)
TARGET_HOME = "https://www.target.com/"
CLICK_GAP_MIN_MS = 1329
CLICK_GAP_MAX_MS = 4892
TYPE_MIN_MS = 55
TYPE_MAX_MS = 190
CONTINUE_ATTEMPTS = 5

Notify = Callable[[], Awaitable[None] | None]
Progress = Callable[[str], Awaitable[None] | None]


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
    return page


def _context_pages(page: Any) -> list[Any]:
    context = getattr(page, "context", None)
    candidates = list(context.pages) if context is not None else [page]
    if page not in candidates:
        candidates.append(page)
    return [candidate for candidate in candidates if not candidate.is_closed()]


def _password_locator(page: Any) -> Any:
    return page.locator("input[type='password'], #password, input[name='password']").or_(
        page.get_by_role("textbox", name=re.compile(r"password", re.I))
    )


async def _password_field_visible(page: Any) -> bool:
    field = _password_locator(page)
    try:
        return bool(await field.count()) and await field.first.is_visible()
    except Exception:
        return False


async def _page_with_password_field(page: Any) -> tuple[Any, Any] | None:
    for candidate in _context_pages(page):
        field = _password_locator(candidate)
        try:
            if await field.count() and await field.first.is_visible():
                return candidate, field
        except Exception:
            continue
    return None


async def _report(on_progress: Progress | None, message: str) -> None:
    if on_progress is None:
        return
    result = on_progress(message)
    if result is not None:
        await result


def _on_target_home(page: Any) -> bool:
    if page.is_closed():
        return False
    parsed = urlparse(page.url or "")
    host = (parsed.hostname or "").lower()
    if not host.endswith("target.com"):
        return False
    path = parsed.path.lower()
    if host.startswith("login.") or "login" in path:
        return False
    return True


async def _greeting_from_locator(locator: Any, max_length: int | None = None) -> str | None:
    try:
        count = await locator.count()
    except Exception:
        return None
    for index in range(min(count, 8)):
        item = locator.nth(index)
        try:
            if not await item.is_visible():
                continue
            text = " ".join((await item.inner_text()).split())
        except Exception:
            continue
        if max_length is not None and len(text) > max_length:
            continue
        match = HI_GREETING.search(text)
        if match:
            return match.group(0)
    return None


async def _greeting_text(page: Any) -> str | None:
    account = page.locator("#account, [data-test='@web/AccountLink'], [data-test*='AccountLink']").or_(
        page.get_by_role("link", name=HI_GREETING)
    ).or_(page.get_by_role("button", name=HI_GREETING))
    found = await _greeting_from_locator(account)
    if found:
        return found
    top = page.locator("header, [role='banner'], nav").get_by_text(HI_GREETING)
    found = await _greeting_from_locator(top)
    if found:
        return found
    return await _greeting_from_locator(page.get_by_text(HI_GREETING_LABEL), max_length=40)


async def _signed_in_greeting(page: Any) -> str | None:
    for candidate in _context_pages(page):
        if not _on_target_home(candidate):
            continue
        greeting = await _greeting_text(candidate)
        if greeting:
            return greeting
    return None


async def _phone_prompt_page(page: Any) -> Any | None:
    for candidate in _context_pages(page):
        prompt = candidate.get_by_text(PHONE_PROMPT)
        skip = candidate.get_by_role("button", name=SKIP_BUTTON).or_(
            candidate.get_by_role("link", name=SKIP_BUTTON)
        )
        try:
            prompt_visible = bool(await prompt.count()) and await prompt.first.is_visible()
            skip_visible = bool(await skip.count()) and await skip.first.is_visible()
        except Exception:
            continue
        if prompt_visible and skip_visible:
            return candidate
    return None


async def _click_skip(page: Any) -> None:
    skip = page.get_by_role("button", name=SKIP_BUTTON).or_(page.get_by_role("link", name=SKIP_BUTTON))
    try:
        await skip.first.click(timeout=8_000)
        return
    except Exception:
        text = page.get_by_text(SKIP_BUTTON)
        try:
            await text.first.click(timeout=8_000)
        except Exception as exc:
            raise RuntimeError("Could not press Skip on the phone prompt.") from exc


async def _password_step_left(page: Any) -> bool:
    if page.is_closed():
        return True
    return not await _password_field_visible(page)


async def _wait_for_password_result(page: Any) -> str:
    saw_clear = False
    for _ in range(20):
        if await _password_step_left(page) or await _signed_in_greeting(page) or await _phone_prompt_page(page):
            return "left"
        visible = await _server_error_visible(page)
        if not visible:
            saw_clear = True
        elif saw_clear:
            return "error"
        await asyncio.sleep(0.4)
    if await _password_step_left(page) or await _signed_in_greeting(page) or await _phone_prompt_page(page):
        return "left"
    if await _server_error_visible(page):
        return "error"
    return "still"


async def _press_sign_in(page: Any, on_verification: Notify | None) -> None:
    named = page.get_by_role("button", name=SIGN_IN_BUTTON)
    try:
        has_named = bool(await named.count()) and await named.first.is_visible()
    except Exception:
        has_named = False
    button = named if has_named else page.locator("button[type='submit']")
    for attempt in range(1, CONTINUE_ATTEMPTS + 1):
        await _clear_verification_if_needed(page, on_verification)
        try:
            await button.first.click(timeout=20_000)
        except Exception as exc:
            raise RuntimeError("Could not press Sign in.") from exc
        result = await _wait_for_password_result(page)
        if result != "error":
            return
        if attempt == CONTINUE_ATTEMPTS:
            raise RuntimeError("Target still says something went wrong after Sign in was pressed 5 times.")
        await pause_between_clicks()


async def _password_choice(page: Any) -> tuple[Any, Any] | None:
    for candidate in _context_pages(page):
        locator = candidate.get_by_role("button", name=PASSWORD_CHOICE).or_(
            candidate.get_by_role("link", name=PASSWORD_CHOICE)
        ).or_(candidate.get_by_text(PASSWORD_CHOICE))
        try:
            if await locator.count() and await locator.first.is_visible():
                return candidate, locator
        except Exception:
            continue
    return None


async def _choose_password_sign_in(page: Any, on_verification: Notify | None, on_progress: Progress | None) -> Any:
    await _clear_verification_if_needed(page, on_verification)
    choice = None
    for _ in range(20):
        found = await _page_with_password_field(page)
        if found is not None:
            return found[0]
        picked = await _password_choice(page)
        if picked is not None:
            page, choice = picked
            break
        await asyncio.sleep(0.4)
    if choice is None:
        raise RuntimeError("Target did not offer sign in with password.")

    await _report(on_progress, "Choosing sign in with password.")
    await pause_between_clicks()
    try:
        await choice.first.click(timeout=20_000)
    except Exception as exc:
        raise RuntimeError("Could not choose sign in with password.") from exc

    await _clear_verification_if_needed(page, on_verification)
    for _ in range(30):
        found = await _page_with_password_field(page)
        if found is not None:
            return found[0]
        await asyncio.sleep(0.4)
    raise RuntimeError("Target did not show the password field.")


async def _wait_for_phone_prompt_to_clear(page: Any, on_verification: Notify | None) -> str | None:
    """Give Skip time to leave the phone screen before treating it as still there."""
    for _ in range(40):
        if page.is_closed():
            raise RuntimeError("The browser closed before Target confirmed the sign in.")
        await _clear_verification_if_needed(page, on_verification)
        greeting = await _signed_in_greeting(page)
        if greeting:
            return greeting
        if await _phone_prompt_page(page) is None:
            return None
        await asyncio.sleep(0.5)
    return None


async def _confirm_signed_in(page: Any, on_verification: Notify | None, on_progress: Progress | None) -> str:
    skipped = 0
    for _ in range(80):
        if page.is_closed():
            raise RuntimeError("The browser closed before Target confirmed the sign in.")
        await _clear_verification_if_needed(page, on_verification)
        greeting = await _signed_in_greeting(page)
        if greeting:
            return greeting
        phone_page = await _phone_prompt_page(page)
        if phone_page is not None:
            if skipped >= 2:
                raise RuntimeError("Target still asks to add a phone after Skip.")
            await _report(on_progress, "Skipping the phone prompt.")
            await pause_between_clicks()
            try:
                await _click_skip(phone_page)
            except RuntimeError:
                greeting = await _signed_in_greeting(page)
                if greeting:
                    return greeting
                if await _phone_prompt_page(page) is not None:
                    raise
            skipped += 1
            greeting = await _wait_for_phone_prompt_to_clear(page, on_verification)
            if greeting:
                return greeting
            continue
        await asyncio.sleep(0.5)
    raise RuntimeError("Target did not show Hi, [Name] after sign in.")


async def _sign_in_with_password(
    page: Any,
    password: str,
    on_verification: Notify | None,
    on_progress: Progress | None,
) -> str:
    secret = password
    if not secret.strip():
        raise RuntimeError("That account has no password saved.")

    page = await _choose_password_sign_in(page, on_verification, on_progress)
    found = await _page_with_password_field(page)
    if found is None:
        raise RuntimeError("Target did not show the password field.")
    page, field = found

    await _report(on_progress, "Entering the password.")
    await pause_between_clicks()
    await type_like_a_person(field, secret)
    await pause_between_clicks()
    await _press_sign_in(page, on_verification)
    return await _confirm_signed_in(page, on_verification, on_progress)


async def open_target_sign_in(
    page: Any,
    on_verification: Notify | None = None,
    login_email: str = "",
    login_password: str = "",
    on_progress: Progress | None = None,
) -> str:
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

    page = await _fill_email_and_continue(page, login_email, on_verification)
    return await _sign_in_with_password(page, login_password, on_verification, on_progress)
