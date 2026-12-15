/* ==========================================================================
   NT98 — Persistent Call, Stream & Social Diagnostic Telemetry Logger
   Zero-plaintext, bounded ring-buffer + batched JSONL persistence via Tauri
   (with localStorage fallback in browser/Node test runs).
   ========================================================================== */

import type { CallTelemetryCategory, CallTelemetryEvent } from '../types/nt98';
import {
  ipcAppendCallTelemetryLog,
  ipcClearCallTelemetryLog,
  ipcReadCallTelemetryLog,
  isTauriRuntime,
} from './tauriIpc';

const MAX_IN_MEMORY_EVENTS = 1200;
const MAX_LOCALSTORAGE_EVENTS = 400;
const FLUSH_INTERVAL_MS = 4000;
const FLUSH_BATCH_TRIGGER = 24;
const LOCALSTORAGE_KEY = 'nt98.call_telemetry_log.v1';

const FORBIDDEN_SECRET_KEY_RE =
  /(secret|seed|private|password|passphrase|token|plaintext|body|content|keyhex|b64url)/i;

function sanitizeDetail(
  detail?: Record<string, unknown>,
): Record<string, string | number | boolean | null | undefined> {
  const out: Record<string, string | number | boolean | null | undefined> = {};
  if (!detail || typeof detail !== 'object') return out;
  for (const [k, v] of Object.entries(detail)) {
    if (FORBIDDEN_SECRET_KEY_RE.test(k)) continue;
    if (v === null || v === undefined) {
      out[k] = v as null | undefined;
    } else if (typeof v === 'boolean') {
      out[k] = v;
    } else if (typeof v === 'number') {
      out[k] = Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
    } else if (typeof v === 'string') {
      out[k] = v.length > 220 ? `${v.slice(0, 217)}...` : v;
    } else {
      try {
        const s = JSON.stringify(v);
        out[k] = s.length > 220 ? `${s.slice(0, 217)}...` : s;
      } catch {
        out[k] = '[unserializable]';
      }
    }
  }
  return out;
}

type TelemetryListener = (events: readonly CallTelemetryEvent[]) => void;

class CallTelemetryLogger {
  private events: CallTelemetryEvent[] = [];
  private pendingDiskLines: string[] = [];
  private seq = 0;
  private sessionId: string;
  private diskPath = '';
  private diskBytes = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;
  private listeners = new Set<TelemetryListener>();
  private hydrated = false;

  constructor() {
    this.sessionId = `nt98-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    this.hydrateFromLocalStorage();
  }

  private hydrateFromLocalStorage(): void {
    if (this.hydrated) return;
    this.hydrated = true;
    try {
      if (typeof localStorage === 'undefined') return;
      const raw = localStorage.getItem(LOCALSTORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const valid = parsed.filter(
          (e): e is CallTelemetryEvent =>
            Boolean(e && typeof e === 'object' && typeof e.event === 'string' && typeof e.tsMs === 'number'),
        );
        this.events = valid.slice(-MAX_IN_MEMORY_EVENTS);
        const maxSeq = this.events.reduce((m, e) => Math.max(m, Number(e.seq) || 0), 0);
        this.seq = maxSeq;
      }
    } catch {
      /* ignore corrupted localStorage */
    }
  }

  public getSessionId(): string {
    return this.sessionId;
  }

  public getDiskPath(): string {
    return this.diskPath;
  }

  public getDiskBytes(): number {
    return this.diskBytes;
  }

  public record(
    category: CallTelemetryCategory,
    event: string,
    detail?: Record<string, unknown>,
  ): CallTelemetryEvent {
    const now = Date.now();
    const entry: CallTelemetryEvent = {
      seq: ++this.seq,
      tsMs: now,
      tsIso: new Date(now).toISOString(),
      sessionId: this.sessionId,
      category,
      event: String(event || 'unknown').slice(0, 96),
      detail: sanitizeDetail(detail),
    };

    this.events.push(entry);
    if (this.events.length > MAX_IN_MEMORY_EVENTS) {
      this.events.splice(0, this.events.length - MAX_IN_MEMORY_EVENTS);
    }

    try {
      this.pendingDiskLines.push(JSON.stringify(entry));
      if (this.pendingDiskLines.length > MAX_IN_MEMORY_EVENTS) {
        this.pendingDiskLines.splice(0, this.pendingDiskLines.length - MAX_IN_MEMORY_EVENTS);
      }
    } catch {
      /* ignore */
    }

    this.notifyListeners();
    this.scheduleFlush();
    return entry;
  }

  public getEvents(limit = 300): readonly CallTelemetryEvent[] {
    if (limit <= 0 || limit >= this.events.length) return this.events.slice();
    return this.events.slice(-limit);
  }

  public getEventCount(): number {
    return this.events.length;
  }

  public subscribe(listener: TelemetryListener): () => void {
    this.listeners.add(listener);
    try {
      listener(this.events.slice(-150));
    } catch {
      /* ignore */
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners(): void {
    if (this.listeners.size === 0) return;
    const snap = this.events.slice(-150);
    for (const fn of this.listeners) {
      try {
        fn(snap);
      } catch {
        /* ignore */
      }
    }
  }

  private scheduleFlush(): void {
    if (this.pendingDiskLines.length >= FLUSH_BATCH_TRIGGER) {
      void this.flush();
      return;
    }
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, FLUSH_INTERVAL_MS);
    const timerObj = this.flushTimer as unknown as { unref?: () => void };
    if (typeof timerObj?.unref === 'function') {
      timerObj.unref();
    }
  }

  public async flush(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    // Always persist compact tail to localStorage for quick browser/WebView reload diagnostics
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(
          LOCALSTORAGE_KEY,
          JSON.stringify(this.events.slice(-MAX_LOCALSTORAGE_EVENTS)),
        );
      }
    } catch {
      /* quota or private mode */
    }

    if (this.flushing || this.pendingDiskLines.length === 0) return;
    if (!isTauriRuntime()) {
      this.pendingDiskLines.length = 0;
      return;
    }

    this.flushing = true;
    const batch = this.pendingDiskLines.splice(0, 200);
    try {
      const res = await ipcAppendCallTelemetryLog(batch);
      if (res.ok) {
        if (res.path) this.diskPath = res.path;
        this.diskBytes = res.totalBytes;
      }
    } catch {
      /* never fail app on telemetry flush */
    } finally {
      this.flushing = false;
      if (this.pendingDiskLines.length > 0) {
        this.scheduleFlush();
      }
    }
  }

  public async loadPersistedSummary(maxLines = 400): Promise<{
    path: string;
    totalBytes: number;
    events: CallTelemetryEvent[];
  }> {
    await this.flush();
    if (isTauriRuntime()) {
      const disk = await ipcReadCallTelemetryLog(maxLines);
      if (disk.ok) {
        if (disk.path) this.diskPath = disk.path;
        this.diskBytes = disk.totalBytes;
        const parsed: CallTelemetryEvent[] = [];
        for (const line of disk.lines ?? []) {
          try {
            const obj = JSON.parse(line) as CallTelemetryEvent;
            if (obj && typeof obj.event === 'string') parsed.push(obj);
          } catch {
            /* skip malformed line */
          }
        }
        return {
          path: this.diskPath,
          totalBytes: this.diskBytes,
          events: parsed.length > 0 ? parsed : this.events.slice(-maxLines),
        };
      }
    }
    return {
      path: this.diskPath || 'localStorage://nt98.call_telemetry_log.v1',
      totalBytes: this.diskBytes,
      events: this.events.slice(-maxLines),
    };
  }

  public exportJsonl(limit = MAX_IN_MEMORY_EVENTS): string {
    return this.getEvents(limit)
      .map((e) => JSON.stringify(e))
      .join('\n');
  }

  public async clear(): Promise<void> {
    this.events = [];
    this.pendingDiskLines = [];
    this.diskBytes = 0;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(LOCALSTORAGE_KEY);
      }
    } catch {
      /* ignore */
    }
    if (isTauriRuntime()) {
      await ipcClearCallTelemetryLog();
    }
    this.notifyListeners();
  }
}

export const callTelemetryLogger = new CallTelemetryLogger();

export function logCallTelemetry(
  category: CallTelemetryCategory,
  event: string,
  detail?: Record<string, unknown>,
): CallTelemetryEvent {
  return callTelemetryLogger.record(category, event, detail);
}

if (typeof globalThis !== 'undefined') {
  (
    globalThis as unknown as {
      __NT98_CALL_TELEMETRY__?: CallTelemetryLogger;
    }
  ).__NT98_CALL_TELEMETRY__ = callTelemetryLogger;
}
