"""kind -> handler. Later phases add bucket.assign, comparison.record, ..."""

from collections.abc import Mapping

from web.backend.offline.command_types import Handler
from web.backend.offline.play import record_play

HANDLERS: Mapping[str, Handler] = {
    "play.record": record_play,
}
