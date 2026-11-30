"""kind -> handler. Later phases add bucket.create, comparison.record, ..."""

from collections.abc import Mapping

from web.backend.offline.command_types import Handler
from web.backend.offline.organizer import assign, unassign
from web.backend.offline.play import record_play

HANDLERS: Mapping[str, Handler] = {
    "play.record": record_play,
    "bucket.assign": assign,
    "bucket.unassign": unassign,
}
