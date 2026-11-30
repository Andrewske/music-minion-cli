"""kind -> handler. Later phases add bucket.assign, ..."""

from collections.abc import Mapping

from web.backend.offline.command_types import Handler
from web.backend.offline.comparisons import record_comparison, undo_comparison
from web.backend.offline.play import record_play

HANDLERS: Mapping[str, Handler] = {
    "play.record": record_play,
    "comparison.record": record_comparison,
    "comparison.undo": undo_comparison,
}
