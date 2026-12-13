import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { streamUrlFor } from '../lib/audioSource';
import { PREVIEW_START_FRACTION, clampMs } from '../lib/setRebuild';
import { usePlayerStore } from '../stores/playerStore';

export interface SetAudio {
  recordingRef: RefObject<HTMLAudioElement | null>;
  previewRef: RefObject<HTMLAudioElement | null>;
  recordingMs: number;
  recordingPlaying: boolean;
  previewId: number | null;
  previewPlaying: boolean;
  toggleRecording: () => void;
  seekRecording: (ms: number) => void;
  skip: (deltaMs: number) => void;
  preview: (trackId: number) => void;
  togglePreview: () => void;
  back: () => void;
}

/** Mirror an <audio> element's time and play state into React state. */
function useElementState(ref: RefObject<HTMLAudioElement | null>): { ms: number; playing: boolean } {
  const [ms, setMs] = useState(0);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const onTime = (): void => setMs(el.currentTime * 1000);
    const onPlay = (): void => setPlaying(true);
    const onPause = (): void => setPlaying(false);
    const events: [string, () => void][] = [['timeupdate', onTime], ['seeked', onTime], ['play', onPlay], ['pause', onPause], ['ended', onPause]];
    events.forEach(([name, fn]) => el.addEventListener(name, fn));
    return () => events.forEach(([name, fn]) => el.removeEventListener(name, fn));
  }, [ref]);
  return { ms, playing };
}

/** Start `el` at PREVIEW_START_FRACTION once its duration is known. */
function startPreviewAt(el: HTMLAudioElement, src: string): void {
  el.src = src;
  el.addEventListener('loadedmetadata', () => {
    if (Number.isFinite(el.duration)) el.currentTime = el.duration * PREVIEW_START_FRACTION;
    void el.play();
  }, { once: true });
  el.load();
}

/**
 * Two page-local <audio> elements: the set recording and a candidate preview.
 * Pause and swap: previewing pauses the recording; back() stops the preview
 * and resumes the recording where it was. The global player stays out of it
 * (its play() can route to another device and would log history plays).
 * The recording opens at `initialMs`, so a returning session resumes there.
 */
export function useSetAudio(recordingTrackId: number, recordingDurationMs: number, initialMs: number): SetAudio {
  const recordingRef = useRef<HTMLAudioElement | null>(null);
  const previewRef = useRef<HTMLAudioElement | null>(null);
  const recording = useElementState(recordingRef);
  const previewState = useElementState(previewRef);
  const [previewId, setPreviewId] = useState<number | null>(null);

  useEffect(() => {
    const { isPlaying, pause } = usePlayerStore.getState();
    if (isPlaying) void pause();
  }, []);

  const seekRecording = useCallback((ms: number): void => {
    const el = recordingRef.current;
    if (el) el.currentTime = clampMs(ms, recordingDurationMs) / 1000;
  }, [recordingDurationMs]);

  const toggleRecording = useCallback((): void => {
    const el = recordingRef.current;
    if (!el) return;
    if (!el.paused) return el.pause();
    previewRef.current?.pause();
    void el.play();
  }, []);

  const skip = useCallback((deltaMs: number): void => {
    const el = previewRef.current && !previewRef.current.paused ? previewRef.current : recordingRef.current;
    if (el) el.currentTime = Math.max(0, el.currentTime + deltaMs / 1000);
  }, []);

  const preview = useCallback((trackId: number): void => {
    recordingRef.current?.pause();
    const el = previewRef.current;
    if (!el) return;
    setPreviewId(trackId);
    startPreviewAt(el, streamUrlFor(trackId));
  }, []);

  const togglePreview = useCallback((): void => {
    const el = previewRef.current;
    if (!el || previewId === null) return;
    if (el.paused) {
      recordingRef.current?.pause();
      void el.play();
    } else el.pause();
  }, [previewId]);

  const back = useCallback((): void => {
    previewRef.current?.pause();
    setPreviewId(null);
    void recordingRef.current?.play();
  }, []);

  // initialMs only matters when the recording (re)loads, not on every new entry.
  const initialMsRef = useRef(initialMs);
  useEffect(() => {
    const el = recordingRef.current;
    if (!el) return;
    el.src = streamUrlFor(recordingTrackId);
    el.addEventListener('loadedmetadata', () => {
      el.currentTime = initialMsRef.current / 1000;
    }, { once: true });
  }, [recordingTrackId]);

  return {
    recordingRef, previewRef,
    recordingMs: recording.ms, recordingPlaying: recording.playing,
    previewId, previewPlaying: previewState.playing,
    toggleRecording, seekRecording, skip, preview, togglePreview, back,
  };
}
