"""Shared types for offline command handlers.

Handlers are plain functions `(conn, payload) -> HandlerResult` that raise
`CommandInvalid` or `CommandConflict` for typed failures. Anything else they
raise is a server bug: the command's transaction rolls back and the request
fails, so the client resends the same id later.
"""

import sqlite3
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal

CommandStatus = Literal[
    "applied", "duplicate", "conflict", "invalid", "mismatch", "unsupported", "blocked"
]

SideEffect = Callable[[], None]


class CommandInvalid(ValueError):
    """The payload is malformed or violates the command's rules."""


class CommandConflict(ValueError):
    """The payload is well formed but server state rejects it (e.g. no such track)."""


@dataclass(frozen=True)
class HandlerResult:
    """What a handler applied, plus work to run only after the commit."""

    result: dict[str, Any]
    side_effects: tuple[SideEffect, ...] = field(default_factory=tuple)


Handler = Callable[[sqlite3.Connection, Mapping[str, Any]], HandlerResult]


@dataclass(frozen=True)
class CommandOutcome:
    """Per-command response entry."""

    id: str
    status: CommandStatus
    result: dict[str, Any] | None = None
    error: str | None = None
