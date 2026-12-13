import math
from datetime import date

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from pydantic.alias_generators import to_camel
from typing import Optional, Literal


class TrackReposter(BaseModel):
    slug: str
    name: str
    avatar_url: Optional[str] = None


class TrackInfo(BaseModel):
    id: int
    title: str
    artist: Optional[str] = None
    album: Optional[str] = None
    year: Optional[int] = None
    bpm: Optional[int] = None
    genre: Optional[str] = None
    rating: float
    comparison_count: int
    wins: int
    losses: int
    duration: Optional[float] = None
    has_waveform: bool
    emojis: list[str] = []
    # Playlist ranking fields
    playlist_rating: Optional[float] = None
    playlist_comparison_count: Optional[int] = None
    global_rating: Optional[float] = None
    # Multi-source fields
    source: Optional[str] = None
    local_path: Optional[str] = None
    artwork_url: Optional[str] = None
    # Banner details (comparison decks)
    key_signature: Optional[str] = None
    added_at: Optional[str] = None
    sc_liked: bool = False
    soundcloud_url: Optional[str] = None
    reposters: list[TrackReposter] = []

    @field_validator("bpm", mode="before")
    @classmethod
    def round_bpm(cls, v: float | None) -> int | None:
        """Round the stored REAL bpm (e.g. Serato's 130.01) for display.

        Rounding happens only at the API boundary; tracks.bpm keeps the exact
        value because Serato owns BPM and MM writes it back into file tags.
        Half-up (not banker's) rounding so 72.5 -> 73 and 77.5 -> 78; BPM is
        always positive, so floor(v + 0.5) is enough.
        """
        return None if v is None else math.floor(v + 0.5)


class ComparisonPair(BaseModel):
    track_a: TrackInfo
    track_b: TrackInfo


class ComparisonRequest(BaseModel):
    """Unified request schema for comparison operations."""
    playlist_id: int  # REQUIRED - no optional modes


class RecordComparisonRequest(BaseModel):
    playlist_id: int
    track_a_id: int
    track_b_id: int
    winner_id: int


class UndoComparisonRequest(BaseModel):
    playlist_id: int
    comparison_id: int


class ComparisonProgress(BaseModel):
    compared: int
    total: int
    percentage: float


class ComparisonResponse(BaseModel):
    """Unified response schema for comparison operations."""
    pair: Optional[ComparisonPair]  # None when ranking complete
    progress: ComparisonProgress
    # Set by /record: the stored comparison (for undo) and the winner's rating change
    comparison_id: Optional[int] = None
    rating_delta: Optional[float] = None


class WaveformData(BaseModel):
    version: int = 2
    channels: int
    sample_rate: int
    samples_per_pixel: int
    bits: int = 8
    length: int
    peaks: list[int]

    model_config = {"frozen": True}  # Immutable


class GenreStat(BaseModel):
    genre: str
    track_count: int
    average_rating: float
    total_comparisons: int


class PlaylistBasicStats(BaseModel):
    total_tracks: int
    total_duration: float
    avg_duration: float
    year_min: Optional[int] = None
    year_max: Optional[int] = None


class PlaylistEloAnalysis(BaseModel):
    total_tracks: int
    rated_tracks: int
    compared_tracks: int
    coverage_percentage: float
    avg_playlist_rating: float
    min_playlist_rating: float
    max_playlist_rating: float
    avg_playlist_comparisons: float
    total_playlist_comparisons: int


class PlaylistQualityMetrics(BaseModel):
    total_tracks: int
    missing_bpm: int
    missing_key: int
    missing_year: int
    missing_genre: int
    without_tags: int
    completeness_score: float


class ArtistStat(BaseModel):
    artist: str
    track_count: int


class GenreDistribution(BaseModel):
    genre: str
    count: int
    percentage: float


class PlaylistTrackEntry(BaseModel):
    id: int
    title: str
    artist: Optional[str] = None
    rating: float
    wins: int
    losses: int
    comparison_count: int


class PlaylistTracksResponse(BaseModel):
    playlist_name: str
    tracks: list[PlaylistTrackEntry]


class PlaylistStatsResponse(BaseModel):
    playlist_name: str
    playlist_type: str
    basic: PlaylistBasicStats
    elo: PlaylistEloAnalysis
    quality: PlaylistQualityMetrics
    top_artists: list[ArtistStat]
    top_genres: list[GenreDistribution]
    avg_comparisons_per_day: float
    estimated_days_to_full_coverage: Optional[float] = None


# Playlist Builder Schemas


class BuilderStartSessionRequest(BaseModel):
    playlist_id: int


class BuilderStartSessionResponse(BaseModel):
    session_id: int
    playlist_id: int
    started_at: str
    updated_at: str


class SessionResponse(BaseModel):
    id: int
    playlist_id: int
    last_processed_track_id: Optional[int] = None
    started_at: str
    updated_at: str


class TrackActionResponse(BaseModel):
    success: bool


class Filter(BaseModel):
    field: str
    operator: str
    value: str
    conjunction: str = "AND"


class FilterResponse(BaseModel):
    """Filter with ID - used for smart playlist filters."""
    id: int
    field: str
    operator: str
    value: str
    conjunction: str


class UpdateFiltersRequest(BaseModel):
    filters: list[Filter]


class FiltersResponse(BaseModel):
    filters: list[Filter]


class SmartFiltersResponse(BaseModel):
    """Response for smart playlist filters."""
    filters: list[FilterResponse]


class CandidatesResponse(BaseModel):
    candidates: list[dict]
    total: int
    limit: int
    offset: int


class SkippedTracksResponse(BaseModel):
    skipped: list[dict]
    total: int


class CreatePlaylistRequest(BaseModel):
    name: str
    description: Optional[str] = None
    library: Optional[str] = None  # defaults to the active library


class UpdatePlaylistRequest(BaseModel):
    """Partial update; only fields sent are written, null clears."""

    soundcloud_url: str | None = None
    recording_track_id: int | None = None
    emoji_id: str | None = None
    set_code: str | None = Field(default=None, pattern=r"^[A-Z]+\d{2}$")
    recorded_on: date | None = None


# Player schemas

class PlayContext(BaseModel):
    """Playback context for queue generation."""
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    type: Literal["playlist", "track", "builder", "search", "comparison", "organizer", "feed"]
    track_ids: Optional[list[int]] = None  # For comparison/feed context
    playlist_id: Optional[int] = None
    builder_id: Optional[int] = None
    query: Optional[str] = None
    start_index: int = 0
    shuffle: bool = True
    session_id: Optional[str] = None  # For organizer context
    bucket_id: Optional[str] = None  # For organizer: queue = bucket tracks when set

    @model_validator(mode='after')
    def validate_organizer_session_id(self):
        """Validate that organizer contexts include session_id."""
        if self.type == 'organizer' and not self.session_id:
            raise ValueError('session_id is required when type is "organizer"')
        return self


# SoundCloud Import Wizard Schemas


class ScPlaylistMatch(BaseModel):
    """A single track match between SoundCloud and local library."""
    sc_track_id: str
    sc_title: str
    sc_artist: str
    local_track_id: Optional[int] = None
    local_title: Optional[str] = None
    local_artist: Optional[str] = None
    confidence: float
    is_approved: bool = False
    is_missing: bool = False
    sc_position: Optional[int] = None


class MatchPlaylistResponse(BaseModel):
    """Response from matching a SoundCloud playlist to local library."""
    playlist_name: str
    sc_playlist_id: str
    matches: list[ScPlaylistMatch]
    auto_approved_count: int
    needs_review_count: int


class ScCreatePlaylistRequest(BaseModel):
    """Request to create a local playlist from SoundCloud matches."""
    playlist_name: str
    sc_playlist_id: str
    matches: list[ScPlaylistMatch]


class ScCreatePlaylistResponse(BaseModel):
    """Response from creating a local playlist from matches."""
    playlist_id: int
    track_count: int
