"""kind -> handler. Later phases add bucket.create, bucket.setTrackOrder, ..."""

from collections.abc import Mapping

from web.backend.offline.command_types import Handler
from web.backend.offline.comparisons import record_comparison, undo_comparison
from web.backend.offline.organizer import assign, unassign
from web.backend.offline.play import record_play

HANDLERS: Mapping[str, Handler] = {
    "play.record": record_play,
    "bucket.assign": assign,
    "bucket.unassign": unassign,
    "comparison.record": record_comparison,
    "comparison.undo": undo_comparison,
}
