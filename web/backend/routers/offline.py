"""Offline outbox endpoint: the phone replays queued writes here."""

from typing import Any

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from web.backend.offline.engine import Command, apply_batch
from web.backend.offline.registry import HANDLERS
from web.backend.server_identity import get_server_id

router = APIRouter()

MAX_BATCH = 500


class OfflineCommandIn(BaseModel):
    id: str = Field(min_length=1, max_length=128)
    kind: str = Field(min_length=1, max_length=64)
    payload: dict[str, Any]
    entityKeys: list[str] = Field(default_factory=list, max_length=16)


class OfflineCommandBatch(BaseModel):
    commands: list[OfflineCommandIn] = Field(max_length=MAX_BATCH)
    # server_id the phone wrote these commands against (from /health). The
    # mobile client always sends it; None skips the check (curl, old clients).
    expectedServerId: str | None = Field(default=None, min_length=1, max_length=128)


class OfflineCommandResult(BaseModel):
    id: str
    status: str  # applied|duplicate|conflict|invalid|mismatch|unsupported|blocked
    result: dict[str, Any] | None = None
    error: str | None = None


class OfflineCommandResponse(BaseModel):
    results: list[OfflineCommandResult]


SERVER_MISMATCH = "server_mismatch"


def server_mismatch_response(server_id: str) -> JSONResponse:
    """409 for a whole batch meant for another server. `detail` repeats the
    id because the shared API client only surfaces `detail` of error bodies."""
    body = {
        "error": SERVER_MISMATCH,
        "serverId": server_id,
        "detail": f"{SERVER_MISMATCH}: {server_id}",
    }
    return JSONResponse(status_code=409, content=body)


@router.post(
    "/offline/commands",
    response_model=OfflineCommandResponse,
    responses={409: {"description": "expectedServerId is not this server"}},
)
def post_offline_commands(
    batch: OfflineCommandBatch,
) -> OfflineCommandResponse | JSONResponse:
    """Apply commands in order, one transaction each; per-command status, HTTP 200.

    `expectedServerId` is checked before any write: a batch written against
    another server's data (numeric track ids mean nothing here) gets HTTP 409
    `{error: "server_mismatch", serverId}` and nothing is applied.

    Sync def: FastAPI runs it in the threadpool, so waiting on the SQLite write
    lock never blocks the event loop. A 5xx means some prefix may have
    committed; resending the same ids is safe (receipts dedup them).
    """
    if batch.expectedServerId is not None:
        own_id = get_server_id()
        if batch.expectedServerId != own_id:
            return server_mismatch_response(own_id)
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
