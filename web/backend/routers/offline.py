"""Offline outbox endpoint: the phone replays queued writes here."""

from typing import Any

from fastapi import APIRouter
from pydantic import BaseModel, Field

from web.backend.offline.engine import Command, apply_batch
from web.backend.offline.registry import HANDLERS

router = APIRouter()

MAX_BATCH = 500


class OfflineCommandIn(BaseModel):
    id: str = Field(min_length=1, max_length=128)
    kind: str = Field(min_length=1, max_length=64)
    payload: dict[str, Any]
    entityKeys: list[str] = Field(default_factory=list, max_length=16)


class OfflineCommandBatch(BaseModel):
    commands: list[OfflineCommandIn] = Field(max_length=MAX_BATCH)


class OfflineCommandResult(BaseModel):
    id: str
    status: str  # applied|duplicate|conflict|invalid|mismatch|unsupported|blocked
    result: dict[str, Any] | None = None
    error: str | None = None


class OfflineCommandResponse(BaseModel):
    results: list[OfflineCommandResult]


@router.post("/offline/commands", response_model=OfflineCommandResponse)
def post_offline_commands(batch: OfflineCommandBatch) -> OfflineCommandResponse:
    """Apply commands in order, one transaction each; per-command status, HTTP 200.

    Sync def: FastAPI runs it in the threadpool, so waiting on the SQLite write
    lock never blocks the event loop. A 5xx means some prefix may have
    committed; resending the same ids is safe (receipts dedup them).
    """
    commands = [
        Command(
            id=c.id, kind=c.kind, payload=c.payload, entity_keys=tuple(c.entityKeys)
        )
        for c in batch.commands
    ]
    outcomes = apply_batch(commands, HANDLERS)
    return OfflineCommandResponse(
        results=[OfflineCommandResult(**vars(o)) for o in outcomes]
    )
