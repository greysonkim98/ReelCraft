'use client';

import {
  COLOR_LOOKS,
  DEFAULT_LIMITS,
  NOTE_MAX_CHARS,
  REEL_IMAGE_SCENES_MAX,
  SCENE_MAX_SECONDS,
  SUBTITLE_STYLES,
  TEMPOS,
  VOICES,
  VOICE_SPEED,
  DEFAULT_VOICE_ID,
  USER_MEMOS_MAX_COUNT,
  USER_PROMPT_MAX_CHARS,
  computeMaxChars,
  type ProgressStage,
  type Segment,
  type Style,
  type UsageInfo,
  type Voice,
} from '@reelcraft/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { MusicControls } from './MusicControls';
import { musicLink, reportMusicExport, saveMusicPreference } from '@/lib/api';
import type { MusicPreference } from '@reelcraft/shared';
import { Icon } from './ui/Icon';
import { ApiError, generateScript, getHealth, getUsage, getRuntimeSettings } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { analyzeClips, type AnalyzeProgress } from '@/lib/ffmpeg/analyze';
import { RenderMemoryError, encodeVideo, type NarrationInput } from '@/lib/ffmpeg/encode';
import { CancelledError, cancelFFmpeg } from '@/lib/ffmpeg/loader';
import { buildSceneGrids, evenlySpaced } from '@/lib/ffmpeg/sampleFrames';
import { computeFingerprint } from '@/lib/fingerprint';
import { readClipInfo } from '@/lib/media';
import { previewVoice, synthesizeLine } from '@/lib/tts';
import { createProgressReporter, type ProgressReporter } from '@/lib/realtime';

interface ClipItem {
  id: string;
  file: File;
  duration: number;
  thumbnail?: string;
  fingerprint: string;
  note: string;
}

const STEPS = [
  'Clips',
  'Style',
  'Analyze',
  'Captions',
  'Voice',
  'Review',
  'Render',
  'Share',
] as const;
const STAGE_DESCRIPTIONS = [
  'Start with the moments you want to keep.',
  'Set the mood. Make it feel like you.',
  'Find the little moments that tell a bigger story.',
  'A few words can bring your story to life.',
  'Pick who reads your story.',
  'Fine-tune your scenes and make every word count.',
  'Bring it all together, right on your device.',
  'Your story is ready for the world.',
];

const fmtBytes = (n: number) =>
  n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : `${(n / 1024 ** 2).toFixed(1)} MB`;
const fmtSec = (n: number) => `${n.toFixed(1)}s`;
const round1 = (n: number) => Math.round(n * 10) / 10;
const fmtReset = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });

const COLOR_SWATCH: Record<string, string> = {
  natural: 'from-slate-300 to-slate-500',
  warm: 'from-amber-300 to-orange-500',
  cool: 'from-sky-300 to-indigo-500',
  vivid: 'from-fuchsia-400 to-lime-400',
  film: 'from-stone-400 to-amber-800',
  mono: 'from-neutral-200 to-neutral-800',
};

function Card({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      className={`rounded-xl border-2 p-3 text-left text-sm transition ${
        selected
          ? 'border-slate-900 bg-white shadow'
          : 'border-slate-200 bg-white hover:border-slate-400'
      }`}
    >
      {children}
    </button>
  );
}

function ProgressBar({ value, label }: { value: number; label?: string }) {
  return (
    <div>
      {label && <div className="mb-1 text-xs text-slate-600">{label}</div>}
      <div
        className="h-2.5 overflow-hidden rounded-full bg-slate-200"
        role="progressbar"
        aria-valuenow={Math.round(value * 100)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className="h-full bg-slate-900 transition-all"
          style={{ width: `${Math.round(value * 100)}%` }}
        />
      </div>
    </div>
  );
}

export function EditorWizard() {
  const { user, signOut, getToken } = useAuth();
  const [projectLimits, setProjectLimits] = useState({
    maxClips: 10,
    maxOutputSeconds: Number(DEFAULT_LIMITS.maxOutputSeconds),
  });
  const LIMITS = { ...DEFAULT_LIMITS, ...projectLimits };
  const refreshLimits = useCallback(async () => {
    if (!user) return { maxClips: 10, maxOutputSeconds: Number(DEFAULT_LIMITS.maxOutputSeconds) };
    const { limits } = await getRuntimeSettings(await getToken());
    setProjectLimits({ maxClips: limits.maxClips, maxOutputSeconds: limits.maxOutputSeconds });
    return limits;
  }, [user, getToken]);
  const pathname = usePathname();
  const router = useRouter();
  const stage = pathname.split('/')[2]?.toLowerCase() ?? 'clips';
  const step = Math.max(1, STEPS.findIndex((label) => label.toLowerCase() === stage) + 1);
  const setStep = useCallback(
    (n: number) => router.push(`/editor/${STEPS[n - 1]!.toLowerCase()}`, { scroll: false }),
    [router],
  );
  const [maxStep, setMaxStep] = useState(1);
  const [clips, setClips] = useState<ClipItem[]>([]);
  const [messages, setMessages] = useState<string[]>([]);
  useEffect(() => {
    if (user) void refreshLimits().catch((error) => setMessages([(error as Error).message]));
  }, [user, refreshLimits]);
  const [importing, setImporting] = useState(false);
  const [style, setStyle] = useState<Style>({
    color: 'natural',
    subtitle: 'classic',
    tempo: 'energetic',
    quality: '720p',
  });

  const [voice, setVoice] = useState<Voice>({
    enabled: false,
    voiceId: DEFAULT_VOICE_ID,
    speed: VOICE_SPEED.default,
  });
  const [voiceStatus, setVoiceStatus] = useState<{
    busy: boolean;
    label?: string;
    fraction?: number;
    error?: string;
  }>({
    busy: false,
  });
  const [, setVoiceSample] = useState<string | null>(null);

  const [segments, setSegments] = useState<Segment[]>([]);
  const [unusedClips, setUnusedClips] = useState<number[]>([]);
  const [hasAudio, setHasAudio] = useState<boolean[]>([]);
  const [analysisNotes, setAnalysisNotes] = useState<string[]>([]);
  const [analysis, setAnalysis] = useState<{
    running: boolean;
    progress?: AnalyzeProgress;
    error?: string;
  }>({ running: false });

  const [userPrompt, setUserPrompt] = useState('');
  const [usage, setUsage] = useState<UsageInfo | null>(null);
  const [ai, setAi] = useState<{
    running: boolean;
    /** 'looking' = packing the scene frames, 'writing' = the single AI request */
    phase?: 'looking' | 'writing';
    error?: string;
    needsVerification?: boolean;
    done?: boolean;
    fallback?: boolean;
    model?: string | null;
    /** false = the scene frames could not be read, so the captions only use the topic and notes */
    described?: boolean;
  }>({
    running: false,
  });
  const [render, setRender] = useState<{
    running: boolean;
    fraction: number;
    eta?: number;
    error?: string;
    memory?: boolean;
    notice?: string;
  }>({
    running: false,
    fraction: 0,
  });
  const [music, setMusic] = useState<MusicPreference>({
    enabled: false,
    trackId: null,
    volume: 0.18,
  });
  const [musicProjectId, setMusicProjectId] = useState<string>();
  const [musicSaveError, setMusicSaveError] = useState('');
  const musicSaveQueue = useRef(Promise.resolve());
  const outputMusic = useRef<string | null>(null);
  const musicDescription =
    `${style.tempo} ${style.color} instrumental background music for ${userPrompt}. ${clips.map((c) => c.note).join(' ')} ${segments.map((s) => s.subtitle).join(' ')}`.slice(
      0,
      1000,
    );
  function changeMusic(next: MusicPreference) {
    setMusic(next);
    setOutput(null);
  }
  useEffect(() => {
    if (!musicProjectId) return;
    let active = true;
    const id = musicProjectId;
    musicSaveQueue.current = musicSaveQueue.current
      .catch(() => {})
      .then(async () => {
        try {
          await saveMusicPreference(await getToken(), id, music);
          if (active) setMusicSaveError('');
        } catch (e) {
          if (active) setMusicSaveError((e as Error).message);
        }
      });
    return () => {
      active = false;
    };
  }, [music, musicProjectId, getToken]);
  const [output, setOutput] = useState<{ url: string; blob: Blob } | null>(null);

  const [isolated, setIsolated] = useState<boolean | null>(null);
  const [serverState, setServerState] = useState<'checking' | 'waking' | 'up' | 'down'>('checking');
  const abortRef = useRef<AbortController | null>(null);
  const reporterRef = useRef<ProgressReporter | null>(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const color = params.get('look');
    const subtitle = params.get('subtitle');
    const tempo = params.get('tempo');
    setStyle((previous) => ({
      ...previous,
      color: COLOR_LOOKS.includes(color as Style['color'])
        ? (color as Style['color'])
        : previous.color,
      subtitle: SUBTITLE_STYLES.includes(subtitle as Style['subtitle'])
        ? (subtitle as Style['subtitle'])
        : previous.subtitle,
      tempo: TEMPOS.includes(tempo as Style['tempo']) ? (tempo as Style['tempo']) : previous.tempo,
    }));
  }, []);

  useEffect(() => {
    if (!clips.length) return;
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeLeaving);
    return () => window.removeEventListener('beforeunload', warnBeforeLeaving);
  }, [clips.length]);

  useEffect(() => {
    setIsolated(window.crossOriginIsolated);
    // The free server sleeps when idle and takes up to a minute to wake: tell the user after 3 s.
    const timer = setTimeout(() => setServerState((s) => (s === 'checking' ? 'waking' : s)), 3000);
    getHealth()
      .then(() => setServerState('up'))
      .catch(() => setServerState('down'))
      .finally(() => clearTimeout(timer));
    return () => clearTimeout(timer);
  }, []);

  // The daily limit can change in runtimeConfig at any time (and resets at 00:00 UTC), so the
  // allowance is re-read when the captions step opens and when the tab regains focus, not only once.
  // A response older than the latest known usage (e.g. one that started before an AI run) is dropped.
  const usageSeq = useRef(0);
  const refreshUsage = useCallback(() => {
    if (!user) return;
    const seq = ++usageSeq.current;
    void getToken()
      .then(getUsage)
      .then((data) => {
        if (seq === usageSeq.current) setUsage(data);
      })
      .catch(() => undefined);
  }, [user, getToken]);
  useEffect(() => {
    if (step === 4) refreshUsage();
  }, [step, refreshUsage]);
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') refreshUsage();
    };
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshUsage]);
  useEffect(() => refreshUsage(), [refreshUsage]);

  useEffect(() => {
    return () => {
      if (output) URL.revokeObjectURL(output.url);
    };
  }, [output]);

  useEffect(() => () => reporterRef.current?.close(), []);

  const goto = useCallback(
    (n: number) => {
      setStep(n);
      setMaxStep((m) => Math.max(m, n));
    },
    [setStep],
  );

  const report = (stage: ProgressStage, percent: number, message?: string) =>
    reporterRef.current?.report(stage, percent, message);

  const totalSize = clips.reduce((s, c) => s + c.file.size, 0);
  const limitBytes = LIMITS.maxTotalMB * 1024 * 1024;
  const totalSeconds = segments.reduce((s, x) => s + (x.end - x.start), 0);
  const overLimit = totalSeconds > LIMITS.maxOutputSeconds + 1e-6;

  // ---------- step 1: import ----------
  async function addFiles(list: File[]) {
    let currentLimits: { maxClips: number };
    try {
      currentLimits = await refreshLimits();
    } catch (error) {
      setMessages([(error as Error).message]);
      return;
    }
    setImporting(true);
    const notes: string[] = [];
    const accepted: ClipItem[] = [];
    let used = totalSize;
    const known = new Set(clips.map((c) => c.fingerprint));
    const sorted = [...list].sort((a, b) => a.lastModified - b.lastModified);
    for (const file of sorted) {
      if (clips.length + accepted.length >= currentLimits.maxClips) {
        notes.push(`A project can contain at most ${currentLimits.maxClips} clips.`);
        break;
      }
      if (!file.type.startsWith('video/') && !/\.(mov|mp4|m4v|webm|mkv)$/i.test(file.name)) {
        notes.push(`${file.name}: not a video file.`);
        continue;
      }
      if (used + file.size > limitBytes) {
        notes.push(
          `${file.name}: not added, it would go over the ${LIMITS.maxTotalMB} MB total limit.`,
        );
        continue;
      }
      try {
        const info = await readClipInfo(file);
        if (info.duration > LIMITS.maxClipSeconds) {
          notes.push(
            `${file.name}: longer than the ${LIMITS.maxClipSeconds / 60}-minute limit per clip (${fmtSec(info.duration)}).`,
          );
          continue;
        }
        const fingerprint = await computeFingerprint(file);
        if (known.has(fingerprint)) {
          notes.push(`${file.name}: already added.`);
          continue;
        }
        known.add(fingerprint);
        used += file.size;
        accepted.push({
          id: crypto.randomUUID(),
          file,
          duration: info.duration,
          thumbnail: info.thumbnail,
          fingerprint,
          note: '',
        });
      } catch (err) {
        notes.push(`${file.name}: ${(err as Error).message}`);
      }
    }
    if (accepted.length > 0) {
      setClips((prev) => [...prev, ...accepted]);
      resetAnalysis();
    }
    setMessages(notes);
    setImporting(false);
  }

  function resetAnalysis() {
    setSegments([]);
    setUnusedClips([]);
    setHasAudio([]);
    setAnalysisNotes([]);
    setOutput(null);
    setMaxStep((m) => Math.min(m, 3));
  }

  function moveClip(from: number, to: number) {
    if (to < 0 || to >= clips.length || from === to) return;
    setClips((prev) => {
      const next = [...prev];
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item!);
      return next;
    });
    resetAnalysis();
  }

  const dragFrom = useRef<number | null>(null);

  // ---------- step 3: analysis ----------
  async function runAnalysis() {
    const controller = new AbortController();
    abortRef.current = controller;
    setAnalysis({ running: true });
    try {
      const currentLimits = await refreshLimits();
      if (clips.length > currentLimits.maxClips)
        throw new Error(`Remove clips to meet the current ${currentLimits.maxClips}-clip limit.`);
      const result = await analyzeClips({
        files: clips.map((c) => c.file),
        durations: clips.map((c) => c.duration),
        tempo: style.tempo,
        maxOutputSeconds: currentLimits.maxOutputSeconds,
        signal: controller.signal,
        onProgress: (progress) => setAnalysis({ running: true, progress }),
      });
      setSegments(result.segments);
      setUnusedClips(result.unusedClips);
      setHasAudio(result.hasAudio);
      setAnalysisNotes(result.notes);
      setAnalysis({ running: false });
    } catch (err) {
      setAnalysis({
        running: false,
        error: err instanceof CancelledError ? 'Analysis cancelled.' : (err as Error).message,
      });
    }
  }

  // ---------- step 4: AI captions ----------
  const memos = clips
    .map((c) => c.note.trim())
    .filter(Boolean)
    .slice(0, USER_MEMOS_MAX_COUNT);
  const outOfUses = usage !== null && usage.remaining <= 0;

  async function runAi() {
    setAi({ running: true, phase: 'looking' });
    try {
      const currentLimits = await refreshLimits();
      if (clips.length > currentLimits.maxClips)
        throw new Error(`The current project limit is ${currentLimits.maxClips} clips.`);
      const token = await getToken();
      const scenes = segments.map((s) => {
        const start = round1(s.start);
        return {
          scene_id: s.id,
          start,
          end: Math.max(start + 0.1, round1(Math.min(s.end, s.start + SCENE_MAX_SECONDS))),
          mood: [] as string[],
          setting: [] as string[],
          people: false,
          hearted: false,
          score: Math.min(1, Math.max(0, s.score ?? 0)),
          max_chars: s.maxChars,
        };
      });

      // Pack the scenes into a few labeled grid images that ride along with the one script request.
      // Best effort: if the frames cannot be read, the captions are still written from the topic and
      // notes, just without seeing the scenes. The free vision quota is small, so at most 9 scenes
      // are shown, spread across the reel.
      let grids: Awaited<ReturnType<typeof buildSceneGrids>> = [];
      try {
        const picks = evenlySpaced(scenes.length, REEL_IMAGE_SCENES_MAX);
        grids = await buildSceneGrids(
          clips.map((c) => c.file),
          picks.map((i) => ({
            scene_id: scenes[i]!.scene_id,
            clipIndex: segments[i]!.clipIndex,
            start: scenes[i]!.start,
            end: scenes[i]!.end,
          })),
        );
      } catch {
        grids = [];
      }

      setAi({ running: true, phase: 'writing' });
      const res = await generateScript(token, {
        scenes,
        userPrompt: userPrompt.trim(),
        userMemos: memos,
        images: grids,
      });
      const described = grids.length > 0;
      const byId = new Map(res.script.scenes.map((l) => [l.scene_id, l.caption]));
      setSegments((prev) =>
        prev.map((s) => ({ ...s, subtitle: byId.get(s.id) ?? s.subtitle, editedByUser: false })),
      );
      usageSeq.current++;
      setUsage(res.usage);
      setMusicProjectId(res.projectId);
      reporterRef.current?.close();
      reporterRef.current = createProgressReporter({ projectId: res.projectId, getToken });
      setAi({
        running: false,
        done: true,
        fallback: res.source === 'fallback',
        model: res.model,
        described,
      });
    } catch (err) {
      const e = err as ApiError;
      if (e.code === 'DAILY_LIMIT') {
        const details = e.details as { usage?: UsageInfo } | undefined;
        if (details?.usage) {
          usageSeq.current++;
          setUsage({ ...details.usage, remaining: 0 });
        }
      }
      setAi({
        running: false,
        needsVerification: e.code === 'NETWORK_VERIFICATION_REQUIRED',
        error:
          e.code === 'UNAUTHENTICATED'
            ? 'Your session expired. Go back to the home page and sign in again.'
            : e.message,
      });
    }
  }

  // ---------- step 5: review ----------
  function patchSegment(id: string, patch: Partial<Segment>) {
    setSegments((prev) =>
      prev.map((s) => {
        if (s.id !== id) return s;
        const next = { ...s, ...patch };
        next.maxChars = computeMaxChars(next.end - next.start);
        return next;
      }),
    );
    setOutput(null);
  }

  function moveSegment(i: number, to: number) {
    if (to < 0 || to >= segments.length) return;
    setSegments((prev) => {
      const next = [...prev];
      const [item] = next.splice(i, 1);
      next.splice(to, 0, item!);
      return next;
    });
    setOutput(null);
  }

  function addUnused(clipIndex: number) {
    const clip = clips[clipIndex];
    if (!clip) return;
    const end = round1(Math.min(clip.duration, 1.5));
    setSegments((prev) => [
      ...prev,
      {
        id: `m${Date.now()}`,
        clipIndex,
        start: 0,
        end,
        subtitle: '',
        maxChars: computeMaxChars(end),
        editedByUser: true,
      },
    ]);
    setUnusedClips((prev) => prev.filter((i) => i !== clipIndex));
  }

  // ---------- narration (voice step, review and render share one cache) ----------
  const narrRef = useRef(new Map<string, { wav: Uint8Array; durationSec: number; url: string }>());
  const [narrVersion, setNarrVersion] = useState(0);
  const narrKey = (text: string) => `${voice.voiceId}|${voice.speed}|${text.trim()}`;
  const hasNarration = (text: string) => narrRef.current.has(narrKey(text));
  const spokenSegments = segments.filter((x) => x.subtitle.trim());
  const narrationReady =
    narrVersion >= 0 &&
    spokenSegments.length > 0 &&
    spokenSegments.every((x) => hasNarration(x.subtitle));

  async function ensureNarration(
    signal?: AbortSignal,
    notify?: (message: string) => void,
    only?: Segment[],
  ): Promise<NarrationInput[]> {
    const controller = new AbortController();
    if (!signal) abortRef.current = controller;
    const sig = signal ?? controller.signal;
    const targets = (only ?? segments).filter((x) => x.subtitle.trim());
    const missing = [
      ...new Set(targets.filter((x) => !hasNarration(x.subtitle)).map((x) => x.subtitle.trim())),
    ];
    const status = (fraction: number, label: string) => {
      setVoiceStatus({ busy: true, label, fraction });
      notify?.(label);
    };
    try {
      // Recover narration already detached by a render made before the buffer-copy fix.
      // The preview Blob owns a separate copy, so recovery needs no new synthesis.
      for (const text of new Set(targets.map((target) => target.subtitle.trim()))) {
        const cached = narrRef.current.get(narrKey(text));
        if (cached && cached.wav.byteLength === 0) {
          const audio = await fetch(cached.url, { signal: sig });
          if (!audio.ok) throw new Error('Could not restore cached narration.');
          cached.wav = new Uint8Array(await audio.arrayBuffer());
        }
      }
      for (const [i, text] of missing.entries()) {
        if (sig.aborted) throw new CancelledError();
        status(i / missing.length, `Generating narration ${i + 1}/${missing.length}…`);
        report('tts', (i / missing.length) * 100, `Narration ${i + 1}/${missing.length}`);
        const line = await synthesizeLine(text, {
          voiceId: voice.voiceId,
          speed: voice.speed,
          onModelProgress: (f) => status(f, `Preparing voice model… ${Math.round(f * 100)}%`),
        });
        narrRef.current.set(narrKey(text), {
          ...line,
          url: URL.createObjectURL(
            new Blob([line.wav as Uint8Array<ArrayBuffer>], { type: 'audio/wav' }),
          ),
        });
        setNarrVersion((v) => v + 1);
      }
      if (missing.length > 0) report('tts', 100);
      setVoiceStatus({ busy: false });
      notify?.('');
    } catch (err) {
      setVoiceStatus({
        busy: false,
        error:
          err instanceof CancelledError ? undefined : `Narration failed: ${(err as Error).message}`,
      });
      report('failed', 0);
      throw err;
    }
    return targets.map((x) => {
      const n = narrRef.current.get(narrKey(x.subtitle))!;
      return { segmentId: x.id, wav: n.wav, durationSec: n.durationSec };
    });
  }

  async function listen(seg: Segment) {
    try {
      await ensureNarration(undefined, undefined, [seg]);
    } catch {
      return;
    }
    const n = narrRef.current.get(narrKey(seg.subtitle));
    if (n) void new Audio(n.url).play().catch(() => undefined);
  }

  async function playSample() {
    setVoiceStatus({ busy: true, label: 'Preparing voice…' });
    try {
      const url = await previewVoice(voice.voiceId, voice.speed, (f) =>
        setVoiceStatus({ busy: true, label: `Preparing voice model… ${Math.round(f * 100)}%` }),
      );
      setVoiceSample((old) => {
        if (old) URL.revokeObjectURL(old);
        return url;
      });
      setVoiceStatus({ busy: false });
      void new Audio(url).play().catch(() => undefined);
    } catch (err) {
      setVoiceStatus({
        busy: false,
        error: `Could not load the voice model: ${(err as Error).message}`,
      });
    }
  }

  // ---------- step 6: render ----------
  async function runRender() {
    const controller = new AbortController();
    abortRef.current = controller;
    setOutput(null);
    setRender({ running: true, fraction: 0 });
    report('rendering', 0);
    try {
      const currentLimits = await refreshLimits();
      if (
        clips.length > currentLimits.maxClips ||
        totalSeconds > currentLimits.maxOutputSeconds + 0.001
      )
        throw new Error(
          `This project exceeds the current limits: ${currentLimits.maxClips} clips and ${currentLimits.maxOutputSeconds} seconds.`,
        );
      const narration = voice.enabled
        ? await ensureNarration(controller.signal, (notice) =>
            setRender((r) => ({ ...r, notice: notice || undefined })),
          )
        : [];
      setRender((r) => ({ ...r, notice: undefined }));
      let soundtrack: { bytes: Uint8Array; volume: number } | undefined;
      if (music.enabled && music.trackId) {
        const link = await musicLink(await getToken(), music.trackId, 'download');
        const audio = await fetch(link.url, { signal: controller.signal, credentials: 'omit' });
        if (!audio.ok)
          throw new Error('Music could not be downloaded. Retry or turn music off to continue.');
        soundtrack = { bytes: new Uint8Array(await audio.arrayBuffer()), volume: music.volume };
      }
      const blob = await encodeVideo({
        music: soundtrack,
        files: clips.map((c) => c.file),
        hasAudio,
        segments,
        style,
        narration,
        signal: controller.signal,
        onNotice: (notice) => setRender((r) => ({ ...r, notice })),
        onProgress: ({ fraction, etaSeconds }) => {
          setRender((r) => ({ ...r, running: true, fraction, eta: etaSeconds }));
          report('rendering', fraction * 100);
        },
      });
      outputMusic.current = soundtrack ? music.trackId : null;
      setOutput({ url: URL.createObjectURL(blob), blob });
      setRender({ running: false, fraction: 1 });
      report('done', 100);
      goto(8);
    } catch (err) {
      report('failed', 0);
      if (err instanceof CancelledError)
        setRender({ running: false, fraction: 0, error: 'Rendering cancelled.' });
      else if (err instanceof RenderMemoryError)
        setRender({ running: false, fraction: 0, error: err.message, memory: true });
      else setRender({ running: false, fraction: 0, error: (err as Error).message });
    }
  }

  function cancelJob() {
    abortRef.current?.abort();
    cancelFFmpeg();
  }

  // ---------- step 7: share ----------
  const fileName = `reelcraft-${new Date().toISOString().slice(0, 10)}.mp4`;
  const [canShare, setCanShare] = useState(false);
  useEffect(() => {
    if (!output || typeof navigator.canShare !== 'function') return setCanShare(false);
    setCanShare(
      navigator.canShare({ files: [new File([output.blob], fileName, { type: 'video/mp4' })] }),
    );
  }, [output, fileName]);

  async function recordExport() {
    if (outputMusic.current) await reportMusicExport(await getToken(), outputMusic.current);
  }
  async function download(event: React.MouseEvent<HTMLAnchorElement>) {
    if (!outputMusic.current) return;
    event.preventDefault();
    if (!output) return;
    try {
      await recordExport();
      const anchor = document.createElement('a');
      anchor.href = output.url;
      anchor.download = fileName;
      anchor.click();
    } catch {
      setMusicSaveError(
        'Could not report music export. Please retry, or remove music and render again.',
      );
    }
  }
  async function share() {
    if (!output) return;
    try {
      await navigator.share({ files: [new File([output.blob], fileName, { type: 'video/mp4' })] });
      if (outputMusic.current) await recordExport();
    } catch (error) {
      if ((error as Error).name !== 'AbortError')
        setMusicSaveError('Sharing or music usage reporting failed. Please retry.');
    }
  }

  // ---------- UI ----------
  const nextDisabled =
    clips.length === 0 ||
    (step >= 3 && segments.length === 0) ||
    (step === 6 && overLimit) ||
    (step === 7 && !output);

  return (
    <div className="editor-workspace">
      <header className="editor-heading">
        <span className="eyebrow">THE REELCRAFT EDITOR / STEP {String(step).padStart(2, '0')}</span>
        <div className="flex items-start justify-between gap-2">
          <h1>
            Your next great reel<span className="mint">.</span>
          </h1>
          <div className="flex shrink-0 items-center gap-2 text-xs text-slate-600">
            <span className="max-w-[10rem] truncate" title={user?.email ?? undefined}>
              {user?.email}
            </span>
            {user && (
              <button
                type="button"
                onClick={() => void signOut()}
                className="rounded bg-slate-200 px-2 py-1 font-medium text-slate-800"
              >
                Sign out
              </button>
            )}
          </div>
        </div>
        <p className="text-xs text-slate-500">{STAGE_DESCRIPTIONS[step - 1]}</p>
        <div className="mt-2 flex flex-wrap gap-2 text-xs">
          <span
            className={`rounded-full px-2 py-0.5 ${isolated ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-900'}`}
          >
            {isolated === null
              ? 'Preparing editor…'
              : isolated
                ? 'Fast processing available'
                : 'Standard processing mode'}
          </span>
          <span
            className={`rounded-full px-2 py-0.5 ${
              serverState === 'up'
                ? 'bg-emerald-100 text-emerald-800'
                : serverState === 'down'
                  ? 'bg-rose-100 text-rose-800'
                  : 'bg-slate-200 text-slate-700'
            }`}
          >
            {serverState === 'up' && 'Server connected'}
            {serverState === 'checking' && 'Checking server…'}
            {serverState === 'waking' && 'Waking the server (up to a minute)…'}
            {serverState === 'down' && 'Server unreachable'}
          </span>
          {usage && (
            <span
              className="rounded-full bg-slate-200 px-2 py-0.5 text-slate-700"
              data-testid="usage"
            >
              {usage.remaining} of {usage.limit} AI caption runs left today
            </span>
          )}
        </div>
      </header>

      <nav aria-label="Steps" className="editor-steps">
        {STEPS.map((label, i) => {
          const n = i + 1;
          const reachable = n <= maxStep;
          return (
            <button
              key={label}
              type="button"
              disabled={!reachable || render.running || analysis.running || ai.running || importing}
              onClick={() => setStep(n)}
              aria-current={step === n ? 'step' : undefined}
              className={`shrink-0 rounded-full px-3 py-1 text-xs font-medium ${
                step === n
                  ? 'bg-slate-900 text-white'
                  : reachable
                    ? 'bg-slate-200 text-slate-800'
                    : 'bg-slate-100 text-slate-400'
              }`}
            >
              <span className="step-circle">
                {n < step ? <Icon name="check" size={14} /> : String(n).padStart(2, '0')}
              </span>
              <span>{label}</span>
            </button>
          );
        })}
      </nav>

      <div className="editor-grid">
        <div className="editor-step-panel">
          {step > 1 && clips.length === 0 && (
            <div className="notice">
              This editing session has no clips yet.{' '}
              <button className="text-link" onClick={() => setStep(1)}>
                Start by adding your videos
              </button>
              . Edits remain in this tab while you work.
            </div>
          )}

          {step === 1 && (
            <section aria-labelledby="s1" className="space-y-4">
              <div className="section-heading">
                <div>
                  <h2 id="s1" className="text-lg font-semibold">
                    Bring your moments
                  </h2>
                  <p className="muted">Every good story starts with a few clips.</p>
                </div>
                <span className="count-pill">{clips.length} clips</span>
              </div>
              <div>
                <ProgressBar
                  value={Math.min(1, totalSize / limitBytes)}
                  label={`${fmtBytes(totalSize)} of ${LIMITS.maxTotalMB} MB`}
                />
              </div>
              <label
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragFrom.current === null && !importing)
                    void addFiles([...e.dataTransfer.files]);
                }}
                className="clip-dropzone"
              >
                <span className="upload-symbol">
                  <Icon name="upload" size={28} />
                </span>
                <span className="font-medium">
                  {importing ? 'Reading…' : 'Choose videos or drop them here'}
                </span>
                <span className="text-xs">
                  MP4, MOV, WebM and more · Up to {LIMITS.maxClipSeconds / 60} minutes per clip
                </span>
                <span className="button primary">
                  {importing ? 'Reading your clips…' : 'Browse videos'}{' '}
                  <Icon name="plus" size={16} />
                </span>
                <input
                  type="file"
                  accept="video/*"
                  multiple
                  className="sr-only"
                  disabled={importing}
                  onChange={(e) => {
                    void addFiles([...(e.target.files ?? [])]);
                    e.target.value = '';
                  }}
                />
              </label>
              {!clips.length && (
                <div className="import-tips">
                  <div>
                    <Icon name="shield" />
                    <h3>Private by design</h3>
                    <p>Your original footage stays right here on your device.</p>
                  </div>
                  <div>
                    <Icon name="film" />
                    <h3>A little goes a long way</h3>
                    <p>Choose a few favorite moments for a reel up to 60 seconds.</p>
                  </div>
                </div>
              )}
              {messages.length > 0 && (
                <ul
                  className="space-y-1 rounded-lg bg-rose-50 p-3 text-xs text-rose-800"
                  role="alert"
                >
                  {messages.map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                </ul>
              )}
              <ol className="space-y-2">
                {clips.map((c, i) => (
                  <li
                    key={c.id}
                    draggable
                    onDragStart={() => (dragFrom.current = i)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      if (dragFrom.current !== null) moveClip(dragFrom.current, i);
                      dragFrom.current = null;
                    }}
                    onDragEnd={() => (dragFrom.current = null)}
                    className="flex gap-3 rounded-xl bg-white p-3 shadow-sm"
                  >
                    {c.thumbnail ? (
                      <img
                        src={c.thumbnail}
                        alt=""
                        className="h-20 w-14 shrink-0 rounded object-cover"
                      />
                    ) : (
                      <div className="h-20 w-14 shrink-0 rounded bg-slate-200" />
                    )}
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="truncate text-sm font-medium">
                        {i + 1}. {c.file.name}
                      </div>
                      <div className="text-xs text-slate-500">
                        {fmtSec(c.duration)} · {fmtBytes(c.file.size)}
                      </div>
                      <input
                        value={c.note}
                        maxLength={NOTE_MAX_CHARS}
                        aria-label={`${c.file.name} note`}
                        placeholder="Where were you, how did it feel? e.g. Santa Cruz, waves and golden light"
                        onChange={(e) =>
                          setClips((prev) =>
                            prev.map((x) => (x.id === c.id ? { ...x, note: e.target.value } : x)),
                          )
                        }
                        className="w-full rounded border border-slate-300 px-2 py-1 text-xs"
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <button
                        type="button"
                        aria-label="Move up"
                        onClick={() => moveClip(i, i - 1)}
                        className="rounded bg-slate-100 px-2 text-xs"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        aria-label="Move down"
                        onClick={() => moveClip(i, i + 1)}
                        className="rounded bg-slate-100 px-2 text-xs"
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        aria-label="Remove"
                        onClick={() => {
                          setClips((prev) => prev.filter((x) => x.id !== c.id));
                          resetAnalysis();
                        }}
                        className="rounded bg-rose-100 px-2 text-xs text-rose-700"
                      >
                        ✕
                      </button>
                    </div>
                  </li>
                ))}
              </ol>
            </section>
          )}

          {step === 2 && (
            <section aria-labelledby="s2" className="space-y-5">
              <h2 id="s2" className="text-lg font-semibold">
                Pick a style
              </h2>
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Color look</legend>
                <div className="grid grid-cols-3 gap-2">
                  {COLOR_LOOKS.map((c) => (
                    <Card
                      key={c}
                      selected={style.color === c}
                      onClick={() => setStyle({ ...style, color: c })}
                    >
                      <div className={`mb-2 h-10 rounded bg-gradient-to-br ${COLOR_SWATCH[c]}`} />
                      <span className="capitalize">{c}</span>
                    </Card>
                  ))}
                </div>
              </fieldset>
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Caption style</legend>
                <div className="grid grid-cols-2 gap-2">
                  {SUBTITLE_STYLES.map((s) => (
                    <Card
                      key={s}
                      selected={style.subtitle === s}
                      onClick={() => setStyle({ ...style, subtitle: s })}
                    >
                      <div className="mb-2 flex h-12 items-end justify-center rounded bg-slate-700 pb-1">
                        <span
                          className={
                            s === 'classic'
                              ? 'text-sm font-bold text-white [text-shadow:0_0_3px_#000,0_0_3px_#000]'
                              : s === 'box'
                                ? 'bg-black/60 px-1 text-sm font-bold text-white'
                                : s === 'pop'
                                  ? 'text-base font-extrabold text-yellow-300 [text-shadow:0_0_4px_#000,0_0_4px_#000]'
                                  : 'text-xs font-bold text-white [text-shadow:1px_2px_2px_#000]'
                          }
                        >
                          Salt air, zero plans
                        </span>
                      </div>
                      <span className="capitalize">{s}</span>
                    </Card>
                  ))}
                </div>
              </fieldset>
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Editing pace</legend>
                <div className="grid grid-cols-2 gap-2">
                  {TEMPOS.map((t) => (
                    <Card
                      key={t}
                      selected={style.tempo === t}
                      onClick={() => setStyle({ ...style, tempo: t })}
                    >
                      <div className="font-medium capitalize">{t}</div>
                      <div className="text-xs text-slate-500">
                        {t === 'energetic' ? '1–2 second cuts, fast' : '3–5 second cuts, relaxed'}
                      </div>
                    </Card>
                  ))}
                </div>
              </fieldset>
              <p className="text-xs text-slate-500">
                The video is exported as 720×1280 (9:16), the Instagram Reels format.
              </p>
            </section>
          )}

          {step === 3 && (
            <section aria-labelledby="s3" className="space-y-4">
              <h2 id="s3" className="text-lg font-semibold">
                Find the best scenes
              </h2>
              <p className="text-sm text-slate-600">
                Analyzes {clips.length} clip{clips.length === 1 ? '' : 's'} in your browser and
                drafts {style.tempo === 'energetic' ? '1–2' : '3–5'} second cuts.
              </p>
              {analysis.running ? (
                <div className="space-y-3">
                  <ProgressBar
                    value={analysis.progress?.overall ?? 0}
                    label={
                      analysis.progress
                        ? `${Math.round(analysis.progress.overall * 100)}% · clip ${analysis.progress.clipIndex + 1}/${clips.length} (${
                            analysis.progress.stage === 'proxy'
                              ? 'making preview'
                              : 'checking quality'
                          })`
                        : 'Loading ffmpeg…'
                    }
                  />
                  <button
                    type="button"
                    onClick={cancelJob}
                    className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => void runAnalysis()}
                  disabled={clips.length === 0}
                  className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-40"
                >
                  {segments.length > 0 ? 'Analyze again' : 'Start analysis'}
                </button>
              )}
              {analysis.error && (
                <p
                  role="alert"
                  data-testid="analysis-error"
                  className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800"
                >
                  {analysis.error}
                </p>
              )}
              {analysisNotes.length > 0 && (
                <ul className="space-y-1 rounded-lg bg-amber-50 p-3 text-xs text-amber-900">
                  {analysisNotes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              )}
              {segments.length > 0 && (
                <div
                  className="rounded-lg bg-white p-3 text-sm shadow-sm"
                  data-testid="analysis-summary"
                >
                  {segments.length} scene{segments.length === 1 ? '' : 's'} · {fmtSec(totalSeconds)}{' '}
                  total
                  {unusedClips.length > 0 && (
                    <span className="text-slate-500">
                      {' '}
                      · unused clips: {unusedClips.map((i) => i + 1).join(', ')}
                    </span>
                  )}
                </div>
              )}
            </section>
          )}

          {step === 4 && (
            <section aria-labelledby="s4" className="space-y-4">
              <h2 id="s4" className="text-lg font-semibold">
                AI captions
              </h2>
              <p className="text-sm text-slate-600">
                Describe the reel you want. This sentence, your clip notes, each scene&apos;s length
                and one small still picture per scene are sent to the AI. Your video itself is not,
                and the pictures are not stored.
              </p>
              <label className="block space-y-1 text-sm">
                <span className="font-medium">What kind of reel is this?</span>
                <input
                  value={userPrompt}
                  maxLength={USER_PROMPT_MAX_CHARS}
                  onChange={(e) => setUserPrompt(e.target.value)}
                  placeholder="e.g. relaxing weekend trip with friends"
                  className="w-full rounded border border-slate-300 px-3 py-2 text-sm"
                />
              </label>
              <p className="text-xs text-slate-500">
                {memos.length > 0
                  ? `Using ${memos.length} clip note${memos.length === 1 ? '' : 's'}: names of places and people come only from your notes.`
                  : 'No clip notes yet. Add notes in step 1 to get captions that mention real places.'}
              </p>
              {usage && (
                <p className="text-xs text-slate-500">
                  {outOfUses
                    ? `You have used all ${usage.limit} AI runs for today. They reset at ${fmtReset(usage.resetAt)}. You can still write captions yourself.`
                    : `${usage.remaining} of ${usage.limit} AI runs left today.`}
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void runAi()}
                  disabled={
                    !user ||
                    ai.running ||
                    segments.length === 0 ||
                    userPrompt.trim() === '' ||
                    outOfUses
                  }
                  className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-40"
                >
                  {ai.running
                    ? ai.phase === 'looking'
                      ? 'Looking at your scenes…'
                      : 'Writing captions…'
                    : segments.some((s) => s.subtitle)
                      ? 'Write them again'
                      : 'Write captions with AI'}
                </button>
                <button
                  type="button"
                  onClick={() => goto(5)}
                  className="rounded-lg bg-slate-200 px-4 py-2 text-sm font-semibold"
                >
                  Write captions myself
                </button>
              </div>
              {!user && (
                <p className="notice">
                  AI captions require sign-in. You can write captions yourself in this preview.{' '}
                  <a href="/login">Sign in with Google</a>
                </p>
              )}
              {ai.error && (
                <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800">
                  {ai.error}
                  {ai.needsVerification && (
                    <>
                      {' '}
                      <a
                        className="underline"
                        href="/verify"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Verify network in a new tab
                      </a>
                    </>
                  )}
                </p>
              )}
              {ai.done && !ai.fallback && (
                <p
                  className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-800"
                  data-testid="ai-done"
                >
                  Done. Review and edit the captions in the next step.
                  {ai.described === false &&
                    ' The scenes could not be looked at this time, so the captions follow your topic and notes only.'}
                </p>
              )}
              {ai.done && ai.fallback && (
                <p
                  className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900"
                  data-testid="ai-fallback"
                >
                  The AI was busy, so these captions are built from your notes. You can edit them in
                  the next step, and this did not use up a run.
                </p>
              )}
              <ol className="space-y-1 text-sm">
                {segments.map((s, i) => (
                  <li key={s.id} className="rounded bg-white px-3 py-2 shadow-sm">
                    <span className="text-xs text-slate-400">{i + 1}.</span>{' '}
                    {s.subtitle || <span className="text-slate-400">(empty)</span>}
                  </li>
                ))}
              </ol>
            </section>
          )}

          {step === 5 && (
            <section aria-labelledby="s5" className="space-y-4">
              <h2 id="s5" className="text-lg font-semibold">
                Choose a voice
              </h2>
              <p className="text-sm text-slate-600">
                Narration reads your captions aloud. You can listen to each scene in the next step.
              </p>
              <fieldset className="space-y-2">
                <legend className="sr-only">AI narration</legend>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={voice.enabled}
                    onChange={(e) => {
                      setVoice({ ...voice, enabled: e.target.checked });
                      setOutput(null);
                    }}
                  />
                  Read the captions aloud (mixed over your clip audio)
                </label>
                {voice.enabled && (
                  <div className="space-y-3">
                    {(['female', 'male'] as const).map((g) => (
                      <div key={g} className="space-y-1">
                        <div className="text-xs font-medium capitalize text-slate-500">{g}</div>
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                          {VOICES.filter((v) => v.gender === g).map((v) => (
                            <Card
                              key={v.id}
                              selected={voice.voiceId === v.id}
                              onClick={() => {
                                setVoice({ ...voice, voiceId: v.id });
                                setOutput(null);
                              }}
                            >
                              <div className="font-medium">{v.label}</div>
                              <div className="text-xs text-slate-500">{v.accent} accent</div>
                            </Card>
                          ))}
                        </div>
                      </div>
                    ))}
                    <label className="block text-sm">
                      Speed {voice.speed.toFixed(1)}×
                      <input
                        type="range"
                        className="block w-full"
                        min={VOICE_SPEED.min}
                        max={VOICE_SPEED.max}
                        step={0.1}
                        value={voice.speed}
                        onChange={(e) => {
                          setVoice({ ...voice, speed: Number(e.target.value) });
                          setOutput(null);
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => void playSample()}
                      disabled={voiceStatus.busy}
                      className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-medium disabled:opacity-40"
                    >
                      {voiceStatus.busy ? (voiceStatus.label ?? 'Loading…') : 'Play sample'}
                    </button>
                    {voiceStatus.error && (
                      <p role="alert" className="text-xs text-rose-700">
                        {voiceStatus.error}
                      </p>
                    )}
                    <p className="text-xs text-slate-500">
                      Voice is generated on your device. First use downloads a ~90 MB model; the
                      browser caches it for reuse. Generated narration and voice samples are also
                      saved locally, so matching text and voice settings can play without loading
                      the model again. Clearing browser storage may require another download.
                    </p>
                  </div>
                )}
              </fieldset>
              {voice.enabled && (
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={() => void ensureNarration().catch(() => undefined)}
                    disabled={voiceStatus.busy || spokenSegments.length === 0}
                    className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-40"
                  >
                    {narrationReady ? 'Narration ready' : 'Generate narration'}
                  </button>
                  {spokenSegments.length === 0 && (
                    <p className="text-xs text-slate-500">
                      Write captions first, then narration can be generated.
                    </p>
                  )}
                  {voiceStatus.busy && (
                    <>
                      <ProgressBar
                        value={voiceStatus.fraction ?? 0}
                        label={voiceStatus.label ?? ''}
                      />
                      <button
                        type="button"
                        onClick={cancelJob}
                        className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white"
                      >
                        Cancel
                      </button>
                    </>
                  )}
                </div>
              )}
            </section>
          )}

          {step === 6 && (
            <section aria-labelledby="s6" className="space-y-4">
              <h2 id="s6" className="text-lg font-semibold">
                Review and edit
              </h2>
              <div
                className={`rounded-lg p-3 text-sm ${overLimit ? 'bg-rose-50 text-rose-800' : 'bg-white shadow-sm'}`}
                role={overLimit ? 'alert' : undefined}
              >
                Total length {fmtSec(totalSeconds)} of {LIMITS.maxOutputSeconds}s
                {overLimit && ' — too long to render. Shorten some scenes.'}
              </div>
              <ol className="space-y-3">
                {segments.map((s, i) => (
                  <li key={s.id} className="space-y-2 rounded-xl bg-white p-3 shadow-sm">
                    <div className="flex items-center justify-between text-xs text-slate-500">
                      <span>
                        {i + 1}. Clip {s.clipIndex + 1} · {clips[s.clipIndex]?.file.name}
                      </span>
                      <span className="flex gap-1">
                        <button
                          type="button"
                          aria-label="Move up"
                          onClick={() => moveSegment(i, i - 1)}
                          className="rounded bg-slate-100 px-2"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          aria-label="Move down"
                          onClick={() => moveSegment(i, i + 1)}
                          className="rounded bg-slate-100 px-2"
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          aria-label="Remove"
                          onClick={() => {
                            setSegments((prev) => prev.filter((x) => x.id !== s.id));
                            setUnusedClips((prev) =>
                              segments.some((x) => x.id !== s.id && x.clipIndex === s.clipIndex)
                                ? prev
                                : [...prev, s.clipIndex].sort(),
                            );
                          }}
                          className="rounded bg-rose-100 px-2 text-rose-700"
                        >
                          ✕
                        </button>
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-xs">
                      <label className="flex items-center gap-1">
                        Start
                        <input
                          type="number"
                          step={0.1}
                          min={0}
                          max={Math.max(0, s.end - 0.5)}
                          value={s.start}
                          onChange={(e) =>
                            patchSegment(s.id, { start: Math.max(0, Number(e.target.value)) })
                          }
                          className="w-16 rounded border border-slate-300 px-1 py-0.5"
                        />
                      </label>
                      <label className="flex items-center gap-1">
                        End
                        <input
                          type="number"
                          step={0.1}
                          min={s.start + 0.5}
                          max={clips[s.clipIndex]?.duration}
                          value={s.end}
                          onChange={(e) =>
                            patchSegment(s.id, {
                              end: Math.min(
                                clips[s.clipIndex]?.duration ?? Infinity,
                                Number(e.target.value),
                              ),
                            })
                          }
                          className="w-16 rounded border border-slate-300 px-1 py-0.5"
                        />
                      </label>
                      <span className="text-slate-500">{fmtSec(s.end - s.start)}</span>
                    </div>
                    <div>
                      <textarea
                        rows={2}
                        value={s.subtitle}
                        maxLength={s.maxChars}
                        aria-label={`Scene ${i + 1} caption`}
                        onChange={(e) =>
                          patchSegment(s.id, { subtitle: e.target.value, editedByUser: true })
                        }
                        className="w-full resize-none rounded border border-slate-300 px-2 py-1 text-sm"
                      />
                      <div
                        className={`text-right text-xs ${s.subtitle.length >= s.maxChars ? 'text-amber-700' : 'text-slate-400'}`}
                      >
                        {s.subtitle.length}/{s.maxChars}
                      </div>
                      {voice.enabled && s.subtitle.trim() && (
                        <button
                          type="button"
                          onClick={() => void listen(s)}
                          disabled={voiceStatus.busy}
                          className="mt-1 rounded bg-slate-100 px-2 py-1 text-xs font-medium disabled:opacity-40"
                        >
                          {hasNarration(s.subtitle) ? '▶ Listen' : '▶ Generate & listen'}
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
              {unusedClips.length > 0 && (
                <div className="space-y-2 rounded-xl bg-white p-3 text-sm shadow-sm">
                  <div className="font-medium">Unused clips</div>
                  {unusedClips.map((i) => (
                    <div key={i} className="flex items-center justify-between text-xs">
                      <span className="truncate">
                        {i + 1}. {clips[i]?.file.name}
                      </span>
                      <button
                        type="button"
                        onClick={() => addUnused(i)}
                        className="rounded bg-slate-900 px-2 py-1 text-white"
                      >
                        Add
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {step >= 5 && (
            <>
              <MusicControls
                value={music}
                onChange={changeMusic}
                description={musicDescription}
                getToken={getToken}
                disabled={render.running}
              />
              {musicSaveError && (
                <p role="status" className="text-sm text-amber-800">
                  {musicSaveError}
                </p>
              )}
              {step === 8 && !output && (
                <button
                  type="button"
                  disabled={render.running || overLimit}
                  className="rounded-lg bg-slate-900 px-4 py-2 text-white"
                  onClick={() => void runRender()}
                >
                  {render.running ? 'Rendering preview?' : 'Render updated preview'}
                </button>
              )}
              {step === 8 && render.error && <p role="alert">{render.error}</p>}
            </>
          )}
          {step === 7 && (
            <section aria-labelledby="s7" className="space-y-4">
              <h2 id="s7" className="text-lg font-semibold">
                Render
              </h2>
              <p className="text-sm text-slate-600">
                Encodes a {style.quality} vertical video from your original clips. Rendering uses no
                AI, so you can redo it as often as you like.
              </p>
              {render.running ? (
                <div className="space-y-3">
                  <ProgressBar
                    value={render.fraction}
                    label={`${Math.round(render.fraction * 100)}%${render.eta !== undefined ? ` · about ${Math.ceil(render.eta)}s left` : ''}`}
                  />
                  <button
                    type="button"
                    onClick={cancelJob}
                    className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => void runRender()}
                  disabled={overLimit || segments.length === 0}
                  className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-40"
                >
                  Start rendering
                </button>
              )}
              {render.notice && (
                <p className="rounded-lg bg-amber-50 p-3 text-xs text-amber-900">{render.notice}</p>
              )}
              {render.error && (
                <div
                  role="alert"
                  data-testid="render-error"
                  className="space-y-2 rounded-lg bg-rose-50 p-3 text-sm text-rose-800"
                >
                  <p>{render.error}</p>
                  {render.memory && (
                    <p className="text-xs">
                      Try fewer or shorter scenes, or close other tabs and apps, then render again.
                    </p>
                  )}
                </div>
              )}
            </section>
          )}

          {step === 8 && (
            <section aria-labelledby="s8" className="space-y-4">
              <h2 id="s8" className="text-lg font-semibold">
                Share or download
              </h2>
              {output ? (
                <>
                  <video
                    src={output.url}
                    controls
                    playsInline
                    className="mx-auto max-h-[70vh] rounded-xl bg-black"
                  />
                  <div className="text-xs text-slate-500">{fmtBytes(output.blob.size)}</div>
                  <a
                    href={output.url}
                    download={fileName}
                    onClick={download}
                    className="block w-full rounded-xl bg-slate-900 px-4 py-3 text-center font-semibold text-white"
                  >
                    Download ({fileName})
                  </a>
                  {canShare && (
                    <button
                      type="button"
                      onClick={() => void share()}
                      className="w-full rounded-xl bg-slate-200 px-4 py-3 text-sm font-semibold"
                    >
                      Share video
                    </button>
                  )}
                </>
              ) : (
                <p className="text-sm text-slate-600">Nothing has been rendered yet.</p>
              )}
              <button
                type="button"
                onClick={() => setStep(5)}
                className="w-full rounded-xl bg-slate-200 px-4 py-3 text-sm font-semibold"
              >
                Back to editing
              </button>
            </section>
          )}
        </div>
        <aside className="editor-preview">
          <div className="preview-heading">
            <span className="eyebrow">YOUR REEL</span>
            <span className="count-pill">9:16</span>
          </div>
          <div className="editor-preview-screen">
            {output ? (
              <video src={output.url} controls playsInline />
            ) : clips[0]?.thumbnail ? (
              <>
                <img
                  src={clips[0].thumbnail}
                  alt="First clip preview"
                  className={`look-${style.color}`}
                />
                <span className={`phone-caption caption-${style.subtitle}`}>
                  {segments[0]?.subtitle || 'Your story goes here.'}
                </span>
              </>
            ) : (
              <div>
                <span className="preview-frame">
                  <Icon name="film" size={34} />
                </span>
                <strong>A story waiting to happen.</strong>
                <p>
                  Add your clips to see
                  <br />
                  your first moment here.
                </p>
              </div>
            )}
          </div>
          <div className="preview-specs">
            <span>
              <Icon name="clock" size={14} />
              {totalSeconds > 0 ? fmtSec(totalSeconds) : 'Up to 60s'}
            </span>
            <span>720p · MP4</span>
          </div>
          <div className="editor-session-note">
            <Icon name="shield" size={16} />
            <p>Your videos stay on your device. Keep this tab open to retain your edit.</p>
          </div>
        </aside>
      </div>
      <footer className="editor-legal-links">
        <a href="/terms" className="underline">
          Terms
        </a>
        <a href="/privacy" className="underline">
          Privacy
        </a>
        <a href="/licenses" className="underline">
          Open-source licenses
        </a>
      </footer>

      {step < 8 && (
        <div className="editor-actionbar">
          <div className="editor-actionbar-inner">
            <button
              type="button"
              disabled={step === 1 || analysis.running || render.running || ai.running || importing}
              onClick={() => setStep(step - 1)}
              className="rounded-lg bg-slate-200 px-4 py-2 text-sm font-semibold disabled:opacity-40"
            >
              Back
            </button>
            <button
              type="button"
              disabled={
                nextDisabled || analysis.running || render.running || ai.running || importing
              }
              onClick={() => goto(step + 1)}
              className="flex-1 rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white disabled:opacity-40"
            >
              {step === 7 ? 'View your reel' : `Continue to ${STEPS[step]?.toLowerCase()}`}{' '}
              <Icon name="arrow" size={16} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
