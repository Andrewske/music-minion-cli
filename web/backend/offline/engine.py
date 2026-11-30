"""Apply offline outbox commands, each in its own transaction with a receipt.

Per command: BEGIN IMMEDIATE (serializes concurrent writers), insert the
receipt (a PK hit returns the stored outcome), run the handler inside a
savepoint, store the outcome, commit once. Side effects returned by the
handler run after that commit and can never undo it.
"""

import hashlib
import json
import sqlite3
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from loguru import logger

from music_minion.core.database import get_db_connection
from web.backend.offline.command_types import (
    CommandConflict,
    CommandInvalid,
    CommandOutcome,
    Handler,
    HandlerResult,
    SideEffect,
)

# Receipts make a resent command id a no-op. Pruned after this many days; the
# phone stops blind resends earlier (mobile outboxTypes.ts STALE_SENT_AFTER_DAYS
# = 80: a `sent` entry older than that needs an explicit reissue/discard).
# Keep the phone's horizon below this one.
RECEIPT_RETENTION_DAYS = 90


@dataclass(frozen=True)
class Command:
    id: str
    kind: str
    payload: Mapping[str, Any]
    entity_keys: tuple[str, ...] = ()


def payload_hash(kind: str, payload: Mapping[str, Any]) -> str:
    """Stable hash of (kind, payload): key order and whitespace don't matter."""
    canonical = json.dumps(
        {"kind": kind, "payload": payload}, sort_keys=True, separators=(",", ":")
    )
    return hashlib.sha256(canonical.encode()).hexdigest()


def _replayed_outcome(
    row: sqlite3.Row, command: Command, digest: str
) -> CommandOutcome:
    """Outcome for a command id that already has a receipt."""
    if row["payload_hash"] != digest:
        return CommandOutcome(
            id=command.id,
            status="mismatch",
            error="command id already used with a different kind or payload",
        )
    stored = json.loads(row["result_json"] or "{}")
    status = "duplicate" if row["status"] == "applied" else row["status"]
    return CommandOutcome(
        id=command.id,
        status=status,
        result=stored.get("result"),
        error=stored.get("error"),
    )


def _claim_receipt(
    conn: sqlite3.Connection, command: Command, digest: str
) -> sqlite3.Row | None:
    """Insert a pending receipt; return the existing row if the id is taken."""
    inserted = conn.execute(
        """
        INSERT INTO offline_command_receipts (command_id, kind, payload_hash, status)
        VALUES (?, ?, ?, 'pending')
        ON CONFLICT(command_id) DO NOTHING
        """,
        (command.id, command.kind, digest),
    ).rowcount
    if inserted:
        return None
    return conn.execute(
        "SELECT payload_hash, status, result_json FROM offline_command_receipts"
        " WHERE command_id = ?",
        (command.id,),
    ).fetchone()


def _store_outcome(conn: sqlite3.Connection, outcome: CommandOutcome) -> None:
    body = json.dumps({"result": outcome.result, "error": outcome.error})
    conn.execute(
        """
        UPDATE offline_command_receipts
        SET status = ?, result_json = ?, applied_at = datetime('now')
        WHERE command_id = ?
        """,
        (outcome.status, body, outcome.id),
    )


def _run_handler(
    conn: sqlite3.Connection, handler: Handler, command: Command
) -> tuple[CommandOutcome, tuple[SideEffect, ...]]:
    """Run a handler in a savepoint; typed failures roll back only its writes."""
    conn.execute("SAVEPOINT offline_command")
    try:
        applied: HandlerResult = handler(conn, command.payload)
    except (CommandInvalid, CommandConflict) as e:
        conn.execute("ROLLBACK TO SAVEPOINT offline_command")
        conn.execute("RELEASE SAVEPOINT offline_command")
        status = "invalid" if isinstance(e, CommandInvalid) else "conflict"
        return CommandOutcome(id=command.id, status=status, error=str(e)), ()
    conn.execute("RELEASE SAVEPOINT offline_command")
    outcome = CommandOutcome(id=command.id, status="applied", result=applied.result)
    return outcome, applied.side_effects


def _apply_in_transaction(
    conn: sqlite3.Connection, command: Command, handlers: Mapping[str, Handler]
) -> tuple[CommandOutcome, tuple[SideEffect, ...]]:
    handler = handlers.get(command.kind)
    if handler is None:
        # No receipt: an older server must not poison an id the client will
        # resend after the pi is upgraded. Clients keep it pending and retry.
        error = f"unknown command kind {command.kind!r}"
        return CommandOutcome(id=command.id, status="unsupported", error=error), ()
    digest = payload_hash(command.kind, command.payload)
    existing = _claim_receipt(conn, command, digest)
    if existing is not None:
        return _replayed_outcome(existing, command, digest), ()
    outcome, effects = _run_handler(conn, handler, command)
    _store_outcome(conn, outcome)
    return outcome, effects


def apply_command(
    conn: sqlite3.Connection, command: Command, handlers: Mapping[str, Handler]
) -> CommandOutcome:
    """Apply one command in its own transaction, then run its side effects.

    Unexpected errors roll the transaction back (no receipt) and propagate, so
    the client resends the same id later and earlier commands stay committed.
    """
    conn.execute("BEGIN IMMEDIATE")
    try:
        outcome, effects = _apply_in_transaction(conn, command, handlers)
    except BaseException:
        conn.rollback()
        raise
    conn.commit()
    run_side_effects(command, effects)
    return outcome


def run_side_effects(command: Command, effects: Sequence[SideEffect]) -> None:
    """Post-commit work: failures are logged, never raised."""
    for effect in effects:
        try:
            effect()
        except Exception:  # noqa: BLE001 - side effects are arbitrary; never undo the commit
            logger.exception(
                f"offline command {command.id} ({command.kind}): post-commit side effect failed"
            )


BLOCKING_STATUSES = frozenset({"conflict", "invalid", "mismatch", "unsupported"})


def _blocked_outcome(command: Command) -> CommandOutcome:
    """Skipped, no receipt: an earlier command on the same entity failed."""
    error = "blocked by an earlier failed command on the same entity"
    return CommandOutcome(id=command.id, status="blocked", error=error)


def apply_batch(
    commands: Sequence[Command], handlers: Mapping[str, Handler]
) -> list[CommandOutcome]:
    """Apply commands strictly in order, one transaction each.

    Once a command fails, later commands sharing one of its entity keys are
    skipped as `blocked` (no receipt), so the client can resolve the failure
    before its dependents apply. Unrelated commands still apply.
    """
    failed_keys: set[str] = set()
    outcomes: list[CommandOutcome] = []
    with get_db_connection() as conn:
        for command in commands:
            keys = set(command.entity_keys)
            if keys & failed_keys:
                outcome = _blocked_outcome(command)
            else:
                outcome = apply_command(conn, command, handlers)
            if outcome.status in BLOCKING_STATUSES or outcome.status == "blocked":
                failed_keys |= keys
            outcomes.append(outcome)
    return outcomes


def prune_receipts(conn: sqlite3.Connection, days: int = RECEIPT_RETENTION_DAYS) -> int:
    """Delete receipts older than `days`; returns how many. Caller commits."""
    return conn.execute(
        "DELETE FROM offline_command_receipts WHERE created_at < datetime('now', ?)",
        (f"-{days} days",),
    ).rowcount
