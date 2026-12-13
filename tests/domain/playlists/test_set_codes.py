"""Set-code COMMENT prefixes and folder-date rules (#127)."""

from datetime import date

import pytest

from music_minion.domain.playlists.set_codes import (
    add_set_code,
    folder_month,
    is_candidate_date_ok,
    remove_set_code,
    split_set_codes,
)


@pytest.mark.parametrize(
    ("comment", "expected"),
    [
        (None, "BHD03 |"),
        ("", "BHD03 |"),
        ("sc description", "BHD03 | sc description"),
        ("BHD04 | sc description", "BHD03 BHD04 | sc description"),
        ("BHD03 | already", "BHD03 | already"),
        ("1612 - elo note", "BHD03 | 1612 - elo note"),
    ],
)
def test_add_set_code(comment: str | None, expected: str) -> None:
    assert add_set_code(comment, "BHD03") == expected


def test_add_is_idempotent() -> None:
    once = add_set_code("note", "BN01")
    assert add_set_code(once, "BN01") == once


@pytest.mark.parametrize(
    ("comment", "expected"),
    [
        ("BHD03 | note", "note"),
        ("BHD03 |", ""),
        ("BHD03 BHD04 | note", "BHD04 | note"),
        ("BHD04 | note", "BHD04 | note"),
        ("note | with pipe", "note | with pipe"),
        ("", ""),
    ],
)
def test_remove_set_code(comment: str, expected: str) -> None:
    assert remove_set_code(comment, "BHD03") == expected


def test_remove_undoes_add() -> None:
    original = "SoundCloud description | with a pipe"
    assert remove_set_code(add_set_code(original, "IOT01"), "IOT01") == original


def test_split_ignores_lowercase_words() -> None:
    assert split_set_codes("fire track | yes") == ([], "fire track | yes")


@pytest.mark.parametrize(
    ("path", "expected"),
    [
        ("/home/kevin/Music/EDM/2021/Dec 21/x.mp3", (2021, 12)),
        ("/home/kevin/Music/EDM/2019/Mar 19/sub/x.mp3", (2019, 3)),
        ("/home/kevin/Music/EDM/ALL/x.mp3", None),
        ("/home/kevin/Music/EDM/2021/Foo 21/x.mp3", None),
        (None, None),
    ],
)
def test_folder_month(path: str | None, expected: tuple[int, int] | None) -> None:
    assert folder_month(path) == expected


SET_DATE = date(2021, 12, 10)


@pytest.mark.parametrize(
    ("path", "year", "ok"),
    [
        ("/m/EDM/2021/Dec 21/x.mp3", None, True),
        ("/m/EDM/2021/Nov 21/x.mp3", 2030, True),  # folder beats a wrong tag
        ("/m/EDM/2022/Jan 22/x.mp3", None, False),
        ("/m/EDM/ALL/x.mp3", 2021, True),
        ("/m/EDM/ALL/x.mp3", 2022, False),
        ("/m/EDM/ALL/x.mp3", None, True),
        ("/m/EDM/ALL/x.mp3", 0, True),
    ],
)
def test_candidate_date_rule(path: str, year: int | None, ok: bool) -> None:
    assert is_candidate_date_ok(path, year, SET_DATE) is ok


def test_no_set_date_allows_everything() -> None:
    assert is_candidate_date_ok("/m/EDM/2026/Jan 26/x.mp3", 2026, None)
