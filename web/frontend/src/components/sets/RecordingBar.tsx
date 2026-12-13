import { Pause, Play, Rewind, FastForward } from 'lucide-react';
import type { MouseEvent } from 'react';
import { SKIP_MS, formatMs } from '../../lib/setRebuild';

interface RecordingBarProps {
  title: string;
  ms: number;
  durationMs: number;
  playing: boolean;
  markers: number[];
  onToggle: () => void;
  onSeek: (ms: number) => void;
  onSkip: (deltaMs: number) => void;
}

function fractionOf(ms: number, durationMs: number): number {
  return durationMs > 0 ? Math.min(1, ms / durationMs) : 0;
}

/** Recording transport: play/pause, ±10s, and a scrub bar with a tick per set entry. */
export function RecordingBar(props: RecordingBarProps): JSX.Element {
  const { title, ms, durationMs, playing, markers, onToggle, onSeek, onSkip } = props;
  const handleScrub = (event: MouseEvent<HTMLDivElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect();
    onSeek(((event.clientX - rect.left) / rect.width) * durationMs);
  };
  const button = 'p-2 rounded hover:bg-white/10 text-white/70 hover:text-white transition-colors';
  return (
    <div className="border border-white/10 rounded-lg p-4 bg-white/[0.02]">
      <div className="flex items-center gap-3">
        <button type="button" className={button} onClick={() => onSkip(-SKIP_MS)} title="Back 10s (←)">
          <Rewind className="w-4 h-4" />
        </button>
        <button type="button" className={`${button} text-obsidian-accent`} onClick={onToggle} title="Play/pause recording (Space)">
          {playing ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5" />}
        </button>
        <button type="button" className={button} onClick={() => onSkip(SKIP_MS)} title="Forward 10s (→)">
          <FastForward className="w-4 h-4" />
        </button>
        <div className="min-w-0 flex-1">
          <div className="text-sm text-white/80 truncate">{title}</div>
          <div className="text-xs text-white/40 font-sf-mono">
            {formatMs(ms)} / {formatMs(durationMs)}
          </div>
        </div>
      </div>
      <div className="relative h-3 mt-3 bg-white/10 rounded cursor-pointer" onClick={handleScrub} role="slider"
        aria-label="Recording position" aria-valuemin={0} aria-valuemax={durationMs} aria-valuenow={ms}>
        <div className="absolute inset-y-0 left-0 bg-obsidian-accent/40 rounded" style={{ width: `${fractionOf(ms, durationMs) * 100}%` }} />
        {markers.map((marker) => (
          <div key={marker} className="absolute inset-y-0 w-px bg-white/70" style={{ left: `${fractionOf(marker, durationMs) * 100}%` }} />
        ))}
      </div>
    </div>
  );
}
