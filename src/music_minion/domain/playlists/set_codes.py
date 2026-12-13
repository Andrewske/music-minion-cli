"""Pure helpers for DJ-set markers (#127).

A set track's COMMENT starts with its set codes: "BHD04 BHD06 | <old comment>".
Folder dates come from the library layout `EDM/<YYYY>/<Mon YY>/`.
"""

import re
from datetime import date

SET_CODE_PATTERN = r"[A-Z]+\d{2}"
# Codes, then the separator; spaces/tabs only, so a prefix never eats a newline.
_PREFIX_RE = re.compile(
    rf"^(?P<codes>(?:{SET_CODE_PATTERN}[ \t]+)*{SET_CODE_PATTERN})(?P<sep>[ \t]*\|[ ]?)"
)
_FOLDER_RE = re.compile(r"/EDM/(\d{4})/([A-Z][a-z]{2}) \d{2}/")
_MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun",
           "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")  # fmt: skip


def split_set_codes(comment: str | None) -> tuple[list[str], str, str]:
    """(codes, separator, rest) for a comment; no prefix means no codes."""
    text = comment or ""
    match = _PREFIX_RE.match(text)
    if not match:
        return [], "", text
    return match.group("codes").split(), match.group("sep"), text[match.end() :]


def _join(codes: list[str], sep: str, rest: str) -> str:
    """Rebuild a comment, reusing the original separator so round trips are exact."""
    if not codes:
        return rest
    separator = sep or (" | " if rest else " |")
    return f"{' '.join(codes)}{separator}{rest}"


def add_set_code(comment: str | None, code: str) -> str:
    """Comment with `code` appended to its prefix; unchanged when already there."""
    codes, sep, rest = split_set_codes(comment)
    if code in codes:
        return comment or ""
    return _join([*codes, code], sep, rest)


def remove_set_code(comment: str | None, code: str) -> str:
    """Comment without `code`; unchanged when it isn't there. The prefix goes
    when no codes remain."""
    codes, sep, rest = split_set_codes(comment)
    if code not in codes:
        return comment or ""
    return _join([c for c in codes if c != code], sep, rest)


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
