import Groq from "groq-sdk";
import fs from "fs";
import path from "path";
import { VideoProcessor, getBinaryPath } from "./videoProcessor";
import { TranscriptionCircuitBreaker } from "./TranscriptionCircuitBreaker";

const processor = new VideoProcessor();

// Shared circuit breaker — singleton for the process
const circuitBreaker = TranscriptionCircuitBreaker.getInstance();

export interface WordInfo {
  word: string;
  start: number;
  end: number;
  confidence?: number;
}

/**
 * Structured telemetry for a single Whisper API call.
 * Persisted to job.payload.transcription_telemetry by the caller.
 */
export interface TranscriptionCallTelemetry {
  provider: 'groq' | 'openai';
  model: string;
  audioPath: string;
  audioDurationEstimatedSec?: number;
  requestStartedAt: string;
  requestCompletedAt: string | null;
  durationMs: number;
  outcome: 'success' | 'TRANSCRIPTION_TIMEOUT' | 'WORKER_SHUTDOWN' | 'WHISPER_HTTP_ERROR' | 'WHISPER_UNAVAILABLE' | 'CIRCUIT_OPEN';
  httpStatus: number | null;
  providerRequestId: string | null;
  retryable: boolean;
  circuitBreakerState: string;
}

export interface TranscriptionResult {
  text: string;
  segments: any[];
  words?: WordInfo[];
  /** Attached by _transcribeChunk for caller persistence */
  telemetry?: TranscriptionCallTelemetry;
}

/**
 * Abort signal reason codes — distinguish shutdown from timeout.
 * Pass as signal.reason when aborting so catch blocks can read it.
 */
export const ABORT_REASON = {
  TIMEOUT: 'TRANSCRIPTION_TIMEOUT',
  WORKER_SHUTDOWN: 'WORKER_SHUTDOWN',
} as const;

export class TranscriptionService {
  private _groq: Groq | null = null;

  private get groq(): Groq {
    if (!this._groq) {
      this._groq = new Groq({
        apiKey: process.env.GROQ_API_KEY,
      });
    }
    return this._groq;
  }

  /**
   * Transcribes a video file. Uses 'Neural Chunking' for files > 20 MB.
   * Shared circuit breaker protects against Groq outages at the process level.
   */
  async transcribe(videoPath: string): Promise<TranscriptionResult> {
    const transcribeStart = Date.now();
    const audioPath = videoPath.replace(/\.[^.]+$/, '_audio.mp3');
    console.log(`[TranscriptionService]: [AUDIO_EXTRACT_START] ts=${new Date().toISOString()}`);
    await processor.extractAudio(videoPath, audioPath);
    const audioExtractMs = Date.now() - transcribeStart;
    console.log(`[TranscriptionService]: [AUDIO_EXTRACT_DONE] elapsedMs=${audioExtractMs} ts=${new Date().toISOString()}`);

    const chunks: string[] = [];

    try {
      if (!fs.existsSync(audioPath)) {
        return { text: '', segments: [], words: [] };
      }

      const audioSize = fs.statSync(audioPath).size;
      const sizeMB = audioSize / 1024 / 1024;
      console.log(`[TranscriptionService]: Audio weight: ${sizeMB.toFixed(2)} MB`);

      // Edge case: empty audio file
      if (audioSize === 0) {
        return { text: '', segments: [], words: [] };
      }

      const MAX_SIZE_MB = 20; // Safe margin for 25 MB Groq limit
      if (sizeMB < MAX_SIZE_MB) {
        return await this._transcribeChunk(audioPath);
      }

      console.log(`[TranscriptionService]: 🧩 Neural Chunking Active -> Splitting ${sizeMB.toFixed(1)}MB audio...`);
      const generatedChunks = await this._splitAudio(audioPath);
      chunks.push(...generatedChunks);
      console.log(`[TranscriptionService]: 🧩 Found ${chunks.length} chunks. Synchronizing...`);

      if (chunks.length === 0) {
        return { text: '', segments: [], words: [] };
      }

      let fullText = '';
      let allSegments: any[] = [];
      let allWords: any[] = [];

      for (let i = 0; i < chunks.length; i++) {
        console.log(`[TranscriptionService]: 📡 Neural Decode -> Chunk ${i + 1}/${chunks.length}...`);
        const result = await this._transcribeChunk(chunks[i]);

        const chunkStart = i * 600;
        const chunkEnd = chunkStart + 600;

        const filteredSegments = result.segments.filter(seg => {
          const absoluteStart = seg.start + chunkStart;
          return i === chunks.length - 1 || absoluteStart < chunkEnd;
        });

        const offsetSegments = filteredSegments.map(seg => ({
          ...seg,
          start: seg.start + chunkStart,
          end: seg.end + chunkStart,
        }));

        const filteredWords = (result.words || []).filter(w => {
          const absoluteStart = w.start + chunkStart;
          return i === chunks.length - 1 || absoluteStart < chunkEnd;
        });

        const offsetWords = filteredWords.map(w => ({
          ...w,
          start: w.start + chunkStart,
          end: w.end + chunkStart,
        }));

        allSegments.push(...offsetSegments);
        allWords.push(...offsetWords);
        const chunkText = filteredSegments.map(seg => seg.text).join(' ');
        fullText += (fullText ? ' ' : '') + chunkText;
      }

      return { text: fullText, segments: allSegments, words: allWords };
    } finally {
      // Guaranteed cleanup of all created temporary chunks and intermediate audio files on success and failure/timeout
      for (const chunk of chunks) {
        try {
          if (fs.existsSync(chunk)) fs.unlinkSync(chunk);
        } catch {}
      }
      try {
        if (fs.existsSync(audioPath)) fs.unlinkSync(audioPath);
      } catch {}
    }
  }

  private async _splitAudio(inputPath: string): Promise<string[]> {
    const tempDir = path.dirname(inputPath);
    const chunkDuration = 600; // 10 minutes
    const overlap = 10;

    let duration: number;
    try {
      duration = await processor.getVideoDuration(inputPath);
    } catch {
      return [];
    }

    if (!duration || duration <= 0 || isNaN(duration)) {
      return [];
    }

    const chunks: string[] = [];
    const ffmpeg = getBinaryPath('ffmpeg');
    const { execFile } = require('child_process');

    for (let start = 0; start < duration; start += chunkDuration) {
      const chunkPath = path.join(
        tempDir,
        `chunk_${Math.floor(start / chunkDuration).toString().padStart(3, '0')}.wav`
      );
      const actualDuration = Math.min(chunkDuration + overlap, duration - start);

      await new Promise<void>((resolve, reject) => {
        const args = [
          '-accurate_seek',
          '-ss', start.toString(),
          '-i', inputPath,
          '-t', actualDuration.toString(),
          '-c:a', 'pcm_s16le',
          '-ar', '16000',
          '-ac', '1',
          '-y',
          chunkPath
        ];
        execFile(ffmpeg, args, (error: any) => {
          if (error) reject(error);
          else resolve();
        });
      });
      chunks.push(chunkPath);
    }

    return chunks;
  }

  /**
   * Sends one audio chunk to the Groq Whisper API.
   * Checks the circuit breaker before calling and records the outcome after.
   * Throws structured errors with .transcriptionErrorCode for the worker catch.
   */
  private async _transcribeChunk(audioPath: string, options: any = {}, retryAttempt: number = 0): Promise<TranscriptionResult> {
    const chunkStart = Date.now();
    const requestStartedAt = new Date().toISOString();
    const cbStatus = circuitBreaker.getStatus();

    console.log(`[TranscriptionService]: [WHISPER_REQUEST_START] audioPath=${path.basename(audioPath)} circuitState=${cbStatus.state} ts=${requestStartedAt}`);

    // ── Circuit breaker check ──────────────────────────────────────────────
    if (!circuitBreaker.canRequest()) {
      const err = new Error(`CIRCUIT_OPEN: Groq circuit breaker is OPEN after ${cbStatus.consecutiveFailures} failures. Last error: ${cbStatus.lastFailureCode}`);
      (err as any).transcriptionErrorCode = 'CIRCUIT_OPEN';
      (err as any).retryable = true; // Retry later when circuit closes
      console.warn(`[TranscriptionService]: [CIRCUIT_OPEN] Rejecting request immediately. Opens in ~${Math.round(((cbStatus.openedAt ?? 0) + 60000 - Date.now()) / 1000)}s`);
      throw err;
    }

    // ── Build request ──────────────────────────────────────────────────────
    const ext = path.extname(audioPath).toLowerCase();
    const isWav = ext === '.wav';
    const mimeType = isWav ? 'audio/wav' : 'audio/mpeg';
    const fileName = isWav ? 'audio.wav' : 'audio.mp3';

    const fileBuffer = fs.readFileSync(audioPath);
    const fileBlob = new Blob([fileBuffer], { type: mimeType });
    const formData = new FormData();
    formData.append("file", fileBlob, fileName);
    formData.append("model", "whisper-large-v3-turbo");
    formData.append("response_format", "verbose_json");
    formData.append("timestamp_granularities[]", "word");
    formData.append("timestamp_granularities[]", "segment");

    // ── Timeout with distinct abort reason ────────────────────────────────
    const GROQ_TIMEOUT_MS = 90_000;
    const controller = new AbortController();
    let abortReason: string = ABORT_REASON.TIMEOUT;

    const timeoutId = setTimeout(() => {
      abortReason = ABORT_REASON.TIMEOUT;
      controller.abort(ABORT_REASON.TIMEOUT);
      console.error(`[TranscriptionService]: [WHISPER_TIMEOUT] Groq fetch aborted after ${GROQ_TIMEOUT_MS / 1000}s ts=${new Date().toISOString()}`);
    }, GROQ_TIMEOUT_MS);

    // Allow external callers (worker shutdown) to signal this controller
    // by calling transcriptionService.abortCurrentRequest(ABORT_REASON.WORKER_SHUTDOWN)
    this._activeController = controller;
    this._setAbortReason = (r: string) => { abortReason = r; };

    let response: Response;
    try {
      response = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: { "Authorization": `Bearer ${process.env.GROQ_API_KEY}` },
        body: formData as any,
        signal: controller.signal,
      });
    } catch (fetchErr: any) {
      clearTimeout(timeoutId);
      this._activeController = null;

      // Distinguish: was this our timeout, or a worker shutdown abort, or a network error?
      const isAbort = fetchErr.name === 'AbortError';
      const code = isAbort ? abortReason : 'WHISPER_UNAVAILABLE';

      const telemetry: TranscriptionCallTelemetry = {
        provider: 'groq',
        model: 'whisper-large-v3-turbo',
        audioPath: path.basename(audioPath),
        requestStartedAt,
        requestCompletedAt: new Date().toISOString(),
        durationMs: Date.now() - chunkStart,
        outcome: code as any,
        httpStatus: null,
        providerRequestId: null,
        retryable: code !== ABORT_REASON.WORKER_SHUTDOWN,
        circuitBreakerState: cbStatus.state,
      };

      console.error(`[TranscriptionService]: [WHISPER_FETCH_FAILED] code=${code} durationMs=${telemetry.durationMs}`);
      circuitBreaker.recordFailure(code);

      const structured = new Error(`${code}: ${fetchErr.message}`);
      (structured as any).transcriptionErrorCode = code;
      (structured as any).retryable = telemetry.retryable;
      (structured as any).telemetry = telemetry;
      throw structured;
    } finally {
      clearTimeout(timeoutId);
      this._activeController = null;
      this._setAbortReason = undefined;
    }

    // ── Read provider request ID from response headers ────────────────────
    const providerRequestId =
      response.headers.get('x-request-id') ||
      response.headers.get('cf-ray') ||
      response.headers.get('x-groq-request-id') ||
      null;

    const groqElapsedMs = Date.now() - chunkStart;
    console.log(`[TranscriptionService]: [WHISPER_RESPONSE] status=${response.status} elapsedMs=${groqElapsedMs} requestId=${providerRequestId ?? 'none'} ts=${new Date().toISOString()}`);

    if (!response.ok) {
      const body = await response.text();
      console.error(`[TranscriptionService]: [WHISPER_ERROR] status=${response.status} requestId=${providerRequestId} body=${body.slice(0, 300)}`);

      if (response.status === 429 && retryAttempt < 3) {
        const delayMs = (retryAttempt + 1) * 5000;
        console.warn(`[TranscriptionService]: ⏳ Groq Whisper 429 rate limit hit. Retrying in ${delayMs / 1000}s (Attempt ${retryAttempt + 1}/3)...`);
        await new Promise(res => setTimeout(res, delayMs));
        return this._transcribeChunk(audioPath, options, retryAttempt + 1);
      }

      // Single-step OpenAI Whisper fallback when Groq auth/quota fails and OPENAI_API_KEY is configured
      if ((response.status === 401 || response.status === 403 || response.status === 429) && process.env.OPENAI_API_KEY) {
        console.warn(`[TranscriptionService]: Groq returned ${response.status}; trying OpenAI Whisper fallback...`);
        try {
          const oaForm = new FormData();
          oaForm.append("file", fileBlob, fileName);
          oaForm.append("model", "whisper-1");
          oaForm.append("response_format", "verbose_json");
          oaForm.append("timestamp_granularities[]", "word");
          oaForm.append("timestamp_granularities[]", "segment");
          const oaResp = await fetch("https://api.openai.com/v1/audio/transcriptions", {
            method: "POST",
            headers: { "Authorization": `Bearer ${process.env.OPENAI_API_KEY}` },
            body: oaForm as any,
            signal: AbortSignal.timeout(GROQ_TIMEOUT_MS),
          });
          if (oaResp.ok) {
            const oaData = await oaResp.json() as any;
            const oaRequestId = oaResp.headers.get('x-request-id') || null;
            circuitBreaker.recordSuccess(oaRequestId ?? undefined);

            const segments = Array.isArray(oaData?.segments)
              ? oaData.segments.map((seg: any) => {
                  const start = Number.isFinite(Number(seg?.start)) ? Number(seg.start) : 0;
                  const end = Number.isFinite(Number(seg?.end)) ? Number(seg.end) : start;
                  return {
                    ...seg,
                    start,
                    end,
                    text: String(seg?.text || ''),
                  };
                })
              : [];

            const rawWords = Array.isArray(oaData?.words) && oaData.words.length > 0
              ? oaData.words
              : segments.flatMap((seg: any) => (Array.isArray(seg.words) ? seg.words : []));

            const words: WordInfo[] = rawWords
              .map((w: any) => ({
                word: String(w?.word || ''),
                start: Number(w?.start),
                end: Number(w?.end),
                confidence: w?.probability ?? w?.confidence ?? 1,
              }))
              .filter((w: WordInfo) => Number.isFinite(w.start) && Number.isFinite(w.end));

            const text = segments.length > 0
              ? segments.map((seg: any) => `[${seg.start.toFixed(1)}s - ${seg.end.toFixed(1)}s]: ${seg.text.trim()}`).join('\n')
              : String(oaData?.text || '').trim();

            const telemetry: TranscriptionCallTelemetry = {
              provider: 'openai',
              model: 'whisper-1',
              audioPath: path.basename(audioPath),
              requestStartedAt,
              requestCompletedAt: new Date().toISOString(),
              durationMs: Date.now() - chunkStart,
              outcome: 'success',
              httpStatus: oaResp.status,
              providerRequestId: oaRequestId,
              retryable: false,
              circuitBreakerState: 'CLOSED',
            };

            console.log(`[TranscriptionService]: OpenAI Whisper fallback succeeded in ${telemetry.durationMs}ms (segments=${segments.length}, words=${words.length}).`);
            return { text, segments, words, telemetry };
          }
          const oaBody = await oaResp.text();
          console.error(`[TranscriptionService]: OpenAI Whisper fallback failed status=${oaResp.status} body=${oaBody.slice(0, 200)}`);
        } catch (oaErr: any) {
          console.error(`[TranscriptionService]: OpenAI Whisper fallback error: ${oaErr.message}`);
        }
      }

      const code = 'WHISPER_HTTP_ERROR';
      circuitBreaker.recordFailure(code);

      const telemetry: TranscriptionCallTelemetry = {
        provider: 'groq',
        model: 'whisper-large-v3-turbo',
        audioPath: path.basename(audioPath),
        requestStartedAt,
        requestCompletedAt: new Date().toISOString(),
        durationMs: groqElapsedMs,
        outcome: code,
        httpStatus: response.status,
        providerRequestId,
        retryable: response.status !== 400,
        circuitBreakerState: cbStatus.state,
      };

      const structured = new Error(`WHISPER_HTTP_ERROR: status=${response.status} requestId=${providerRequestId} body=${body.slice(0, 200)}`);
      (structured as any).transcriptionErrorCode = code;
      (structured as any).httpStatus = response.status;
      (structured as any).retryable = telemetry.retryable;
      (structured as any).telemetry = telemetry;
      throw structured;
    }

    // ── Success path ───────────────────────────────────────────────────────
    circuitBreaker.recordSuccess(providerRequestId ?? undefined);

    const jsonResponse = await response.json() as any;
    const segments = jsonResponse.segments || [];
    // Groq returns word timestamps either at top-level or nested inside each segment.
    // Extract from top-level first; fall back to segment-level words if top-level is empty.
    let words = jsonResponse.words || [];
    if (words.length === 0 && segments.length > 0) {
      words = segments.flatMap((seg: any) => (seg.words || []).map((w: any) => ({
        word: w.word,
        start: w.start,
        end: w.end,
        confidence: w.probability ?? w.confidence ?? 1,
      })));
    }
    const text = segments.map((seg: any) => `[${seg.start.toFixed(1)}s - ${seg.end.toFixed(1)}s]: ${seg.text.trim()}`).join('\n');

    const telemetry: TranscriptionCallTelemetry = {
      provider: 'groq',
      model: 'whisper-large-v3-turbo',
      audioPath: path.basename(audioPath),
      requestStartedAt,
      requestCompletedAt: new Date().toISOString(),
      durationMs: Date.now() - chunkStart,
      outcome: 'success',
      httpStatus: response.status,
      providerRequestId,
      retryable: false,
      circuitBreakerState: 'CLOSED',
    };

    console.log(`[TranscriptionService]: [WHISPER_COMPLETE] segments=${segments.length} words=${words.length} durationMs=${telemetry.durationMs} requestId=${providerRequestId ?? 'none'} ts=${new Date().toISOString()}`);
    return { text, segments, words, telemetry };
  }

  // ── Shutdown hook ──────────────────────────────────────────────────────────
  // Call this from the worker's SIGTERM handler so in-flight Groq requests
  // are tagged WORKER_SHUTDOWN, not TRANSCRIPTION_TIMEOUT.
  private _activeController: AbortController | null = null;
  private _setAbortReason?: (r: string) => void;

  abortCurrentRequest(reason: string = ABORT_REASON.WORKER_SHUTDOWN): void {
    if (this._activeController) {
      if (this._setAbortReason) this._setAbortReason(reason);
      this._activeController.abort(reason);
      console.warn(`[TranscriptionService]: In-flight request aborted with reason=${reason}`);
    }
  }
}
