"""Pure helpers for DJ-set markers (#127).

A set track's COMMENT starts with its set codes: "BHD04 BHD06 | <old comment>".
Folder dates come from the library layout `EDM/<YYYY>/<Mon YY>/`.
"""

import re
from datetime import date

SET_CODE_PATTERN = r"[A-Z]+\d{2}"
_PREFIX_RE = re.compile(rf"^((?:{SET_CODE_PATTERN}\s+)*{SET_CODE_PATTERN})\s*\|\s?")
_FOLDER_RE = re.compile(r"/EDM/(\d{4})/([A-Z][a-z]{2}) \d{2}/")
_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun",
           "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")  # fmt: skip


def split_set_codes(comment: str | None) -> tuple[list[str], str]:
    """(codes, rest) for a comment; no prefix means no codes."""
    text = comment or ""
    match = _PREFIX_RE.match(text)
    if not match:
        return [], text
    return match.group(1).split(), text[match.end() :]


def _join(codes: list[str], rest: str) -> str:
    if not codes:
        return rest
    prefix = " ".join(sorted(set(codes)))
    return f"{prefix} | {rest}" if rest else f"{prefix} |"


def add_set_code(comment: str | None, code: str) -> str:
    """Comment with `code` in its prefix; the rest is untouched. Idempotent."""
    codes, rest = split_set_codes(comment)
    return _join([*codes, code], rest)


def remove_set_code(comment: str | None, code: str) -> str:
    """Comment without `code`; the prefix goes when no codes remain."""
    codes, rest = split_set_codes(comment)
    return _join([c for c in codes if c != code], rest)


def folder_month(local_path: str | None) -> tuple[int, int] | None:
    """(year, month) from an `EDM/YYYY/Mon YY/` path, else None."""
    match = _FOLDER_RE.search(local_path or "")
    if not match or match.group(2) not in _MONTHS:
        return None
    return int(match.group(1)), _MONTHS.index(match.group(2)) + 1


def is_candidate_date_ok(
    local_path: str | None, year_tag: int | None, recorded_on: date | None
) -> bool:
    """Could this track have been in a set recorded on `recorded_on`?

    Dated folders compare by month. Undated files fall back to the year tag,
    and pass when that is missing too.
    """
    if recorded_on is None:
        return True
    month = folder_month(local_path)
    if month is not None:
        return month <= (recorded_on.year, recorded_on.month)
    return not year_tag or year_tag <= recorded_on.year
