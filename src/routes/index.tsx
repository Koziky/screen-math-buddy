import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import {
  Monitor,
  MonitorOff,
  Volume2,
  VolumeX,
  Crop,
  Upload,
  Sparkles,
  Loader2,
  Trash2,
  Send,
  MessageCircle,
} from "lucide-react";
import { toast, Toaster } from "sonner";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport, type UIMessage } from "ai";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "MathWatch — AI Math Solver That Watches Your Screen" },
      {
        name: "description",
        content:
          "Share your screen and let AI automatically detect and solve math problems from 1st grade to college, with voice answers, snippet tool, and image upload.",
      },
      { property: "og:title", content: "MathWatch — AI Math Solver" },
      {
        property: "og:description",
        content: "Real-time AI math solver that watches your screen and reads answers aloud.",
      },
    ],
  }),
  component: Index,
});

type Solution = {
  id: string;
  problem: string;
  answer: string;
  steps: string;
  source: "auto" | "snippet" | "upload";
  at: number;
};

async function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

// Shared audio element + queue so utterances play in order and can be cancelled.
let ttsAudio: HTMLAudioElement | null = null;
let ttsAbort: AbortController | null = null;
let ttsQueue: Promise<void> = Promise.resolve();
let ttsVolume = 0.5; // 0..1, controlled by the old-Roblox volume buttons

export function setTtsVolume(v: number) {
  ttsVolume = Math.max(0, Math.min(1, v));
  if (ttsAudio) ttsAudio.volume = ttsVolume;
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    // browser fallback: adjust any in-flight utterances next time speak is called
  }
}

// Play a short "oof"-style sound effect (old Roblox style) at the current volume.
// Synthesized with Web Audio so it works offline with no asset dependency.
export function playOof(volume?: number) {
  if (typeof window === "undefined") return;
  const vol = volume ?? ttsVolume;
  if (vol <= 0) return;
  try {
    const Ctx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    const ctx = new Ctx();
    const now = ctx.currentTime;

    // Body: quick descending sine — the "ooo" vowel
    const osc = ctx.createOscillator();
    osc.type = "sine";
    osc.frequency.setValueAtTime(360, now);
    osc.frequency.exponentialRampToValueAtTime(140, now + 0.22);
    const oscGain = ctx.createGain();
    oscGain.gain.setValueAtTime(0.0001, now);
    oscGain.gain.exponentialRampToValueAtTime(vol * 0.9, now + 0.02);
    oscGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.28);
    osc.connect(oscGain).connect(ctx.destination);

    // Noise burst at the tail — the "f"
    const noiseBuf = ctx.createBuffer(1, ctx.sampleRate * 0.12, ctx.sampleRate);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * 0.6;
    const noise = ctx.createBufferSource();
    noise.buffer = noiseBuf;
    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.0001, now + 0.18);
    nGain.gain.exponentialRampToValueAtTime(vol * 0.35, now + 0.2);
    nGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.32);
    noise.connect(nGain).connect(ctx.destination);

    osc.start(now);
    osc.stop(now + 0.3);
    noise.start(now + 0.18);
    noise.stop(now + 0.32);
    setTimeout(() => ctx.close().catch(() => {}), 500);
  } catch {
    // ignore
  }
}

function stopSpeaking() {
  ttsAbort?.abort();
  ttsAbort = null;
  if (ttsAudio) {
    ttsAudio.pause();
    if (ttsAudio.src.startsWith("blob:")) URL.revokeObjectURL(ttsAudio.src);
    ttsAudio.src = "";
    ttsAudio = null;
  }
  ttsQueue = Promise.resolve();
}

// Fallback browser TTS — used when AI gateway TTS is rate-limited or fails.
function speakBrowser(text: string) {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  const synth = window.speechSynthesis;
  const voices = synth.getVoices();
  const preferred =
    voices.find((v) => /Google US English|Samantha|Natural|Neural/i.test(v.name)) ??
    voices.find((v) => v.lang?.toLowerCase().startsWith("en")) ??
    voices[0];
  const u = new SpeechSynthesisUtterance(text);
  if (preferred) u.voice = preferred;
  u.lang = preferred?.lang ?? "en-US";
  u.rate = 1;
  u.pitch = 1.05;
  u.volume = ttsVolume;
  synth.speak(u);
}

// Pause AI TTS for this many ms after a 429 to avoid hammering the gateway.
let ttsBackoffUntil = 0;

async function speakOne(text: string) {
  if (Date.now() < ttsBackoffUntil) {
    speakBrowser(text);
    return;
  }
  const ac = new AbortController();
  ttsAbort = ac;
  let res: Response;
  try {
    res = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, voice: "nova" }),
      signal: ac.signal,
    });
  } catch {
    speakBrowser(text);
    return;
  }
  if (!res.ok) {
    if (res.status === 429) ttsBackoffUntil = Date.now() + 60_000;
    speakBrowser(text);
    return;
  }
  const blob = await res.blob();
  if (ac.signal.aborted) return;
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  audio.volume = ttsVolume;
  ttsAudio = audio;
  await new Promise<void>((resolve) => {
    audio.onended = () => {
      URL.revokeObjectURL(url);
      resolve();
    };
    audio.onerror = () => {
      URL.revokeObjectURL(url);
      speakBrowser(text);
      resolve();
    };
    audio.play().catch(() => {
      speakBrowser(text);
      resolve();
    });
  });
}

function speak(text: string, enabled: boolean) {
  if (!enabled || typeof window === "undefined") return;
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return;
  ttsQueue = ttsQueue.then(() => speakOne(clean).catch(() => {}));
}

function Index() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const captureCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const inFlightRef = useRef(false);
  const lastAnsweredRef = useRef<string>("");
  const lastFrameHashRef = useRef<string>("");
  const backoffUntilRef = useRef<number>(0);
  const backoffStepRef = useRef<number>(0);
  const spokenChatRef = useRef<Set<string>>(new Set());

  // Chat with the AI
  const recentSolutionsRef = useRef<{ problem: string; answer: string }[]>([]);
  const chatTransport = useRef(
    new DefaultChatTransport({
      api: "/api/chat",
      prepareSendMessagesRequest: ({ messages, id }) => ({
        body: { id, messages, recentSolutions: recentSolutionsRef.current },
      }),
    }),
  ).current;
  const {
    messages: chatMessages,
    sendMessage: sendChat,
    status: chatStatus,
    setMessages: setChatMessages,
  } = useChat({
    transport: chatTransport,
    onError: (e) => toast.error(e.message || "Chat error"),
  });
  const [chatInput, setChatInput] = useState("");
  const chatScrollRef = useRef<HTMLDivElement>(null);

  const [sharing, setSharing] = useState(false);
  const [voiceOn, setVoiceOn] = useState(true);
  const [volume, setVolume] = useState(5); // 0..10, old-Roblox style

  useEffect(() => {
    setTtsVolume(volume / 10);
  }, [volume]);

  const bumpVolume = useCallback(
    (delta: number) => {
      setVolume((prev) => {
        const next = Math.max(0, Math.min(10, prev + delta));
        // Preview at the new level, like old Roblox
        playOof(next / 10);
        return next;
      });
    },
    [],
  );
  const [autoScan, setAutoScan] = useState(true);
  const [scanInterval, setScanInterval] = useState(8);
  const [solving, setSolving] = useState(false);
  const [solutions, setSolutions] = useState<Solution[]>([]);
  const [snippetMode, setSnippetMode] = useState(false);
  const [snippetRect, setSnippetRect] = useState<null | {
    x: number;
    y: number;
    w: number;
    h: number;
  }>(null);
  const [snippetStart, setSnippetStart] = useState<null | { x: number; y: number }>(null);
  const [cooldownSec, setCooldownSec] = useState(0);

  // Tick a visible countdown while we're in backoff.
  useEffect(() => {
    const id = setInterval(() => {
      const ms = backoffUntilRef.current - Date.now();
      setCooldownSec(ms > 0 ? Math.ceil(ms / 1000) : 0);
    }, 500);
    return () => clearInterval(id);
  }, []);

  // capture frame from video
  const captureFrameDataUrl = useCallback(
    async (crop?: { x: number; y: number; w: number; h: number }, displayRect?: DOMRect) => {
      const video = videoRef.current;
      if (!video || !video.videoWidth) return null;
      const canvas = captureCanvasRef.current ?? document.createElement("canvas");
      captureCanvasRef.current = canvas;

      let sx = 0,
        sy = 0,
        sw = video.videoWidth,
        sh = video.videoHeight;

      if (crop && displayRect) {
        const scaleX = video.videoWidth / displayRect.width;
        const scaleY = video.videoHeight / displayRect.height;
        sx = Math.max(0, crop.x * scaleX);
        sy = Math.max(0, crop.y * scaleY);
        sw = Math.min(video.videoWidth - sx, crop.w * scaleX);
        sh = Math.min(video.videoHeight - sy, crop.h * scaleY);
      }

      // Downscale to keep payload small
      const maxW = 1280;
      const scale = sw > maxW ? maxW / sw : 1;
      canvas.width = Math.round(sw * scale);
      canvas.height = Math.round(sh * scale);
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/jpeg", 0.75);
    },
    [],
  );

  const solveImage = useCallback(
    async (dataUrl: string, source: Solution["source"]) => {
      setSolving(true);
      try {
        const res = await fetch("/api/solve", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            imageDataUrl: dataUrl,
            lastAnswered: source === "auto" ? lastAnsweredRef.current : undefined,
          }),
        });
        if (!res.ok) {
          const t = await res.text();
          const isRate =
            res.status === 429 ||
            /429|rate.?limit|too\s*many\s*requests/i.test(t);
          const isCredits = res.status === 402 || /402|credit|payment/i.test(t);
          if (isRate) {
            backoffStepRef.current = Math.min(backoffStepRef.current + 1, 4);
            const wait = Math.min(15 * 2 ** (backoffStepRef.current - 1), 120);
            backoffUntilRef.current = Date.now() + wait * 1000;
            setCooldownSec(wait);
            toast.warning(`AI is busy — retrying in ${wait}s`, { id: "rate-limit" });
          } else if (isCredits) {
            toast.error("AI credits exhausted. Add credits in workspace billing.");
          } else {
            toast.error("Solve failed: " + t.slice(0, 120));
          }
          return;
        }
        // success → reset backoff
        backoffStepRef.current = 0;
        backoffUntilRef.current = 0;
        const data = await res.json();
        if (data.status === "none") {
          if (source !== "auto") toast.info("No math problem detected.");
          return;
        }
        if (data.status === "same") return;
        const sol: Solution = {
          id: crypto.randomUUID(),
          problem: data.problem,
          answer: data.answer,
          steps: data.steps,
          source,
          at: Date.now(),
        };
        lastAnsweredRef.current = sol.problem;
        setSolutions((prev) => [sol, ...prev].slice(0, 50));
        speak(`Answer: ${sol.answer}`, voiceOn);
      } catch (e) {
        toast.error("Network error");
      } finally {
        setSolving(false);
      }
    },
    [voiceOn],
  );

  // Cheap perceptual hash of a frame to skip scans when nothing changed.
  const hashFrame = useCallback(() => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return "";
    const c = document.createElement("canvas");
    c.width = 32;
    c.height = 18;
    const ctx = c.getContext("2d");
    if (!ctx) return "";
    ctx.drawImage(video, 0, 0, 32, 18);
    const d = ctx.getImageData(0, 0, 32, 18).data;
    let h = 0;
    for (let i = 0; i < d.length; i += 16) {
      h = ((h << 5) - h + d[i] + d[i + 1] + d[i + 2]) | 0;
    }
    return String(h);
  }, []);

  const tick = useCallback(async () => {
    if (inFlightRef.current) return;
    // Respect backoff window from 429 responses
    if (Date.now() < backoffUntilRef.current) return;
    // Skip if frame is identical to the last scanned one
    const h = hashFrame();
    if (h && h === lastFrameHashRef.current) return;
    inFlightRef.current = true;
    try {
      const url = await captureFrameDataUrl();
      if (url) {
        lastFrameHashRef.current = h;
        await solveImage(url, "auto");
      }
    } finally {
      inFlightRef.current = false;
    }
  }, [captureFrameDataUrl, solveImage, hashFrame]);

  // Keep ref in sync so the chat transport always sends the latest context
  useEffect(() => {
    recentSolutionsRef.current = solutions.slice(0, 5).map((s) => ({
      problem: s.problem,
      answer: s.answer,
    }));
  }, [solutions]);

  // Speak finished assistant messages once
  useEffect(() => {
    if (!voiceOn || chatStatus !== "ready") return;
    const last = chatMessages[chatMessages.length - 1];
    if (!last || last.role !== "assistant") return;
    if (spokenChatRef.current.has(last.id)) return;
    const text = (last.parts as UIMessage["parts"])
      .map((p) => (p.type === "text" ? p.text : ""))
      .join(" ")
      .trim();
    if (text) {
      spokenChatRef.current.add(last.id);
      speak(text, true);
    }
  }, [chatMessages, chatStatus, voiceOn]);

  // Auto-scroll chat
  useEffect(() => {
    const el = chatScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chatMessages, chatStatus]);

  const onChatSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const t = chatInput.trim();
    if (!t || chatStatus === "submitted" || chatStatus === "streaming") return;
    setChatInput("");
    sendChat({ text: t });
  };


  // manage auto-scan loop
  useEffect(() => {
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
    if (sharing && autoScan) {
      intervalRef.current = setInterval(tick, scanInterval * 1000);
    }
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [sharing, autoScan, scanInterval, tick]);

  const startShare = async () => {
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 5 },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
      stream.getVideoTracks()[0].addEventListener("ended", stopShare);
      setSharing(true);
      toast.success("Screen sharing started");
    } catch {
      toast.error("Screen share cancelled");
    }
  };

  const stopShare = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setSharing(false);
    stopSpeaking();
  }, []);

  useEffect(() => () => stopShare(), [stopShare]);

  // Snippet drawing handlers
  const overlayRef = useRef<HTMLDivElement>(null);
  const onSnipDown = (e: React.PointerEvent) => {
    if (!snippetMode) return;
    const rect = overlayRef.current!.getBoundingClientRect();
    setSnippetStart({ x: e.clientX - rect.left, y: e.clientY - rect.top });
    setSnippetRect({ x: e.clientX - rect.left, y: e.clientY - rect.top, w: 0, h: 0 });
  };
  const onSnipMove = (e: React.PointerEvent) => {
    if (!snippetMode || !snippetStart) return;
    const rect = overlayRef.current!.getBoundingClientRect();
    const x2 = e.clientX - rect.left;
    const y2 = e.clientY - rect.top;
    setSnippetRect({
      x: Math.min(snippetStart.x, x2),
      y: Math.min(snippetStart.y, y2),
      w: Math.abs(x2 - snippetStart.x),
      h: Math.abs(y2 - snippetStart.y),
    });
  };
  const onSnipUp = async () => {
    if (!snippetMode || !snippetRect || !overlayRef.current) return;
    const rect = overlayRef.current.getBoundingClientRect();
    const r = snippetRect;
    setSnippetMode(false);
    setSnippetStart(null);
    setSnippetRect(null);
    if (r.w < 10 || r.h < 10) return;
    const url = await captureFrameDataUrl(r, rect);
    if (url) await solveImage(url, "snippet");
  };

  const onUpload = async (file: File) => {
    const url = await blobToDataUrl(file);
    await solveImage(url, "upload");
  };

  return (
    <div className="min-h-screen bg-background text-foreground">
      <Toaster richColors position="top-center" />

      <header className="border-b border-border/60 bg-card/40 backdrop-blur sticky top-0 z-20">
        <div className="container mx-auto px-4 py-4 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="size-9 rounded-lg bg-primary text-primary-foreground grid place-items-center">
              <Sparkles className="size-5" />
            </div>
            <div>
              <h1 className="text-lg font-semibold leading-tight">MathWatch</h1>
              <p className="text-xs text-muted-foreground">AI watches & solves math on your screen</p>
            </div>
          </div>
          <div className="flex items-center gap-4">
            {/* Old-Roblox style volume: [-] [ bars 0..10 ] [+], plays "oof" on change */}
            <div
              className="flex items-center gap-1 rounded-md border bg-card px-1.5 py-1 shadow-sm select-none"
              aria-label="Volume"
              title={`Volume ${volume}/10`}
            >
              <button
                type="button"
                onClick={() => bumpVolume(-1)}
                disabled={volume <= 0}
                className="size-6 grid place-items-center rounded border bg-background text-sm font-bold leading-none hover:bg-muted disabled:opacity-40"
                aria-label="Decrease volume"
              >
                −
              </button>
              <div className="flex items-end gap-[2px] h-5 px-1" aria-hidden>
                {Array.from({ length: 10 }).map((_, i) => (
                  <span
                    key={i}
                    className={`w-[3px] rounded-sm ${
                      i < volume ? "bg-primary" : "bg-muted"
                    }`}
                    style={{ height: `${25 + i * 7}%` }}
                  />
                ))}
              </div>
              <button
                type="button"
                onClick={() => bumpVolume(1)}
                disabled={volume >= 10}
                className="size-6 grid place-items-center rounded border bg-background text-sm font-bold leading-none hover:bg-muted disabled:opacity-40"
                aria-label="Increase volume"
              >
                +
              </button>
              <span className="ml-1 text-xs tabular-nums text-muted-foreground w-4 text-right">
                {volume}
              </span>
            </div>
            <div className="flex items-center gap-2">
              {voiceOn && volume > 0 ? (
                <Volume2 className="size-4" />
              ) : (
                <VolumeX className="size-4" />
              )}
              <Label htmlFor="voice" className="text-sm">Voice</Label>
              <Switch
                id="voice"
                checked={voiceOn}
                onCheckedChange={(v) => {
                  setVoiceOn(v);
                  if (!v) stopSpeaking();
                }}
              />
            </div>
          </div>
        </div>
      </header>

      <main className="container mx-auto px-4 py-6 grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left: screen + controls */}
        <section className="lg:col-span-2 space-y-4">
          <Card className="p-4 space-y-4">
            <div className="flex flex-wrap items-center gap-2 justify-between">
              <div className="flex items-center gap-2">
                <Badge variant={sharing ? "default" : "secondary"} className="gap-1.5">
                  <span
                    className={`size-2 rounded-full ${sharing ? "bg-green-500 animate-pulse" : "bg-muted-foreground"}`}
                  />
                  {sharing ? "Watching" : "Idle"}
                </Badge>
                {solving && (
                  <Badge variant="outline" className="gap-1.5">
                    <Loader2 className="size-3 animate-spin" /> Solving
                  </Badge>
                )}
                {cooldownSec > 0 && (
                  <Badge variant="destructive" className="gap-1.5">
                    AI busy — retrying in {cooldownSec}s
                  </Badge>
                )}
              </div>
              <div className="flex items-center gap-2">
                {!sharing ? (
                  <Button onClick={startShare} className="gap-2">
                    <Monitor className="size-4" /> Start screen share
                  </Button>
                ) : (
                  <Button onClick={stopShare} variant="destructive" className="gap-2">
                    <MonitorOff className="size-4" /> Stop
                  </Button>
                )}
              </div>
            </div>

            <div
              ref={overlayRef}
              onPointerDown={onSnipDown}
              onPointerMove={onSnipMove}
              onPointerUp={onSnipUp}
              className={`relative aspect-video w-full overflow-hidden rounded-lg border border-border bg-black/80 ${
                snippetMode ? "cursor-crosshair" : ""
              }`}
            >
              <video
                ref={videoRef}
                muted
                playsInline
                className="w-full h-full object-contain"
              />
              {!sharing && (
                <div className="absolute inset-0 grid place-items-center text-muted-foreground text-sm">
                  <div className="text-center space-y-2 px-6">
                    <Monitor className="size-10 mx-auto opacity-50" />
                    <p>Click "Start screen share" to begin. The AI will scan automatically.</p>
                  </div>
                </div>
              )}
              {snippetRect && (
                <div
                  className="absolute border-2 border-primary bg-primary/10 pointer-events-none"
                  style={{
                    left: snippetRect.x,
                    top: snippetRect.y,
                    width: snippetRect.w,
                    height: snippetRect.h,
                  }}
                />
              )}
              {snippetMode && (
                <div className="absolute top-2 left-1/2 -translate-x-1/2 bg-primary text-primary-foreground text-xs px-3 py-1 rounded-full">
                  Drag to select a math problem
                </div>
              )}
            </div>

            <div className="flex flex-wrap gap-2 items-center">
              <Button
                variant="outline"
                disabled={!sharing}
                onClick={() => setSnippetMode((s) => !s)}
                className="gap-2"
              >
                <Crop className="size-4" />
                {snippetMode ? "Cancel snippet" : "Snippet"}
              </Button>

              <Button variant="outline" className="gap-2" asChild>
                <label>
                  <Upload className="size-4" />
                  Upload image
                  <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) onUpload(f);
                      e.target.value = "";
                    }}
                  />
                </label>
              </Button>

              <Button
                variant="outline"
                disabled={!sharing || solving}
                onClick={tick}
                className="gap-2"
              >
                <Sparkles className="size-4" /> Scan now
              </Button>

              <div className="ml-auto flex items-center gap-3">
                <div className="flex items-center gap-2">
                  <Label htmlFor="auto" className="text-sm">Auto-scan</Label>
                  <Switch id="auto" checked={autoScan} onCheckedChange={setAutoScan} />
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <Label className="text-sm whitespace-nowrap">
                    Every {scanInterval >= 60
                      ? `${Math.floor(scanInterval / 60)}m ${scanInterval % 60}s`
                      : `${scanInterval}s`}
                  </Label>
                  <Input
                    type="number"
                    min={1}
                    max={600}
                    value={scanInterval}
                    onChange={(e) => {
                      const v = Math.min(600, Math.max(1, Number(e.target.value) || 1));
                      setScanInterval(v);
                    }}
                    className="w-20 text-sm"
                  />
                  <div className="flex items-center gap-1">
                    {[5, 15, 30, 60, 120, 300].map((sec) => (
                      <Button
                        key={sec}
                        type="button"
                        variant={scanInterval === sec ? "secondary" : "outline"}
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => setScanInterval(sec)}
                      >
                        {sec >= 60 ? `${sec / 60}m` : `${sec}s`}
                      </Button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </Card>

          {solutions[0] && (
            <Card className="p-5 border-primary/40 bg-primary/5">
              <div className="flex items-start justify-between gap-3 mb-2">
                <Badge variant="default">Latest answer</Badge>
                <span className="text-xs text-muted-foreground capitalize">{solutions[0].source}</span>
              </div>
              <p className="text-sm text-muted-foreground mb-1">Problem</p>
              <p className="font-mono text-sm mb-3 whitespace-pre-wrap">{solutions[0].problem}</p>
              <p className="text-sm text-muted-foreground mb-1">Answer</p>
              <p className="text-3xl font-bold text-primary mb-3 break-words">{solutions[0].answer}</p>
              {solutions[0].steps && (
                <>
                  <p className="text-sm text-muted-foreground mb-1">Steps</p>
                  <p className="text-sm whitespace-pre-wrap leading-relaxed">{solutions[0].steps}</p>
                </>
              )}
              <Button
                variant="ghost"
                size="sm"
                className="mt-3 gap-2"
                onClick={() => speak(`The answer is ${solutions[0].answer}. ${solutions[0].steps}`, true)}
              >
                <Volume2 className="size-4" /> Read aloud
              </Button>
            </Card>
          )}
        </section>

        {/* Right: tabs (history + chat) */}
        <aside className="space-y-3">
          <Tabs defaultValue="history" className="w-full">
            <TabsList className="grid grid-cols-2 w-full">
              <TabsTrigger value="history" className="gap-1.5">
                <Sparkles className="size-3.5" /> History
              </TabsTrigger>
              <TabsTrigger value="chat" className="gap-1.5">
                <MessageCircle className="size-3.5" /> Chat
              </TabsTrigger>
            </TabsList>

            <TabsContent value="history">
              <Card className="p-4">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="font-semibold">Solved problems</h2>
                  {solutions.length > 0 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setSolutions([])}
                      className="gap-1.5 text-muted-foreground"
                    >
                      <Trash2 className="size-3.5" /> Clear
                    </Button>
                  )}
                </div>
                <ScrollArea className="h-[560px] pr-3">
                  {solutions.length === 0 ? (
                    <p className="text-sm text-muted-foreground py-8 text-center">
                      Solved problems will appear here.
                    </p>
                  ) : (
                    <ul className="space-y-2">
                      {solutions.map((s) => (
                        <li
                          key={s.id}
                          className="rounded-lg border border-border p-3 hover:bg-accent/40 transition-colors"
                        >
                          <div className="flex items-center justify-between mb-1">
                            <Badge variant="outline" className="text-[10px] capitalize">
                              {s.source}
                            </Badge>
                            <span className="text-[10px] text-muted-foreground">
                              {new Date(s.at).toLocaleTimeString()}
                            </span>
                          </div>
                          <p className="text-xs font-mono text-muted-foreground line-clamp-2 mb-1">
                            {s.problem}
                          </p>
                          <p className="font-semibold text-primary break-words">{s.answer}</p>
                        </li>
                      ))}
                    </ul>
                  )}
                </ScrollArea>
              </Card>
            </TabsContent>

            <TabsContent value="chat">
              <Card className="p-0 overflow-hidden flex flex-col h-[620px]">
                <div className="flex items-center justify-between px-4 py-3 border-b border-border">
                  <div>
                    <h2 className="font-semibold leading-tight">Ask MathWatch</h2>
                    <p className="text-xs text-muted-foreground">
                      Chat about any problem — including the ones on your screen.
                    </p>
                  </div>
                  {chatMessages.length > 0 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setChatMessages([]);
                        spokenChatRef.current.clear();
                        stopSpeaking();
                      }}
                      className="gap-1.5 text-muted-foreground"
                    >
                      <Trash2 className="size-3.5" />
                    </Button>
                  )}
                </div>

                <div ref={chatScrollRef} className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
                  {chatMessages.length === 0 && (
                    <div className="text-sm text-muted-foreground text-center py-10 space-y-2">
                      <MessageCircle className="size-8 mx-auto opacity-50" />
                      <p>Say hi or ask a math question.</p>
                      <p className="text-xs">Try: "Explain the last problem you solved."</p>
                    </div>
                  )}
                  {chatMessages.map((m) => {
                    const text = (m.parts as UIMessage["parts"])
                      .map((p) => (p.type === "text" ? p.text : ""))
                      .join("");
                    const isUser = m.role === "user";
                    return (
                      <div
                        key={m.id}
                        className={`flex ${isUser ? "justify-end" : "justify-start"}`}
                      >
                        <div
                          className={`max-w-[85%] rounded-2xl px-3.5 py-2 text-sm whitespace-pre-wrap leading-relaxed ${
                            isUser
                              ? "bg-primary text-primary-foreground rounded-br-sm"
                              : "bg-muted text-foreground rounded-bl-sm"
                          }`}
                        >
                          {text || (
                            <span className="inline-flex items-center gap-1 opacity-70">
                              <Loader2 className="size-3 animate-spin" /> thinking…
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                  {(chatStatus === "submitted" || chatStatus === "streaming") &&
                    chatMessages[chatMessages.length - 1]?.role === "user" && (
                      <div className="flex justify-start">
                        <div className="bg-muted rounded-2xl rounded-bl-sm px-3.5 py-2 text-sm inline-flex items-center gap-2 text-muted-foreground">
                          <Loader2 className="size-3 animate-spin" /> thinking…
                        </div>
                      </div>
                    )}
                </div>

                <form
                  onSubmit={onChatSubmit}
                  className="border-t border-border p-3 flex items-center gap-2"
                >
                  <Input
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    placeholder="Ask anything…"
                    autoFocus
                    disabled={chatStatus === "submitted" || chatStatus === "streaming"}
                  />
                  <Button
                    type="submit"
                    size="icon"
                    disabled={
                      !chatInput.trim() ||
                      chatStatus === "submitted" ||
                      chatStatus === "streaming"
                    }
                  >
                    <Send className="size-4" />
                  </Button>
                </form>
              </Card>
            </TabsContent>
          </Tabs>

          <Card className="p-4 text-xs text-muted-foreground space-y-1.5">
            <p className="font-medium text-foreground">Tips</p>
            <p>• Auto-scan checks your screen on a timer; repeats are skipped.</p>
            <p>• Use Snippet for messy screens with multiple problems.</p>
            <p>• Ask the chat to explain steps or try a similar problem.</p>
            <p>• Voice now uses a natural human-sounding voice when available.</p>
          </Card>
        </aside>
      </main>
    </div>
  );
}
