import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import https from 'https';
import { execFile } from 'child_process';
import { getBinaryPath } from './videoProcessor';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export type VoiceProvider = 'google' | 'openai' | 'elevenlabs';
export type VoiceGender = 'NEUTRAL' | 'FEMALE' | 'MALE';
export type AudioEncoding = 'MP3' | 'LINEAR16' | 'OGG_OPUS';

export interface VoiceConfig {
  provider?: VoiceProvider;
  voiceId?: string;       // Google: 'en-US-Neural2-D', ElevenLabs: voice ID
  languageCode?: string;  // Google: 'en-US'
  gender?: VoiceGender;
  speakingRate?: number;  // 0.25 – 4.0 (Google), 0.5 – 2.0 (others)
  pitch?: number;         // -20 to +20 semitones (Google)
  volumeGainDb?: number;  // -96 to +16 dB (Google)
  sampleRateHz?: number;  // 8000 – 48000
  excitement?: number;    // 0.0 - 1.0 (emotion control)
  energy?: number;        // 0.0 - 1.0 (emotion control)
  drama?: number;         // 0.0 - 1.0 (emotion control)
}

export interface SynthesisResult {
  audioPath: string;
  provider: VoiceProvider;
  durationMs?: number;
  charsUsed: number;
}

export interface ProviderStatus {
  provider: VoiceProvider;
  healthy: boolean;
  degradedUntil: number; // epoch ms, 0 if healthy
  consecutiveFailures: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const CIRCUIT_BREAKER_THRESHOLD = 3;         // failures before degraded
const CIRCUIT_BREAKER_COOLDOWN_MS = 5 * 60000; // 5 minutes
const MAX_NARRATION_CHARS = 5000;

// Google Neural2 voices — best quality per gender
const GOOGLE_DEFAULT_VOICES: Record<VoiceGender, string> = {
  NEUTRAL: 'en-US-Neural2-D',
  FEMALE: 'en-US-Neural2-F',
  MALE: 'en-US-Neural2-D',
};

// ─────────────────────────────────────────────────────────────────────────────
// Circuit Breaker State
// ─────────────────────────────────────────────────────────────────────────────

const providerState: Record<VoiceProvider, ProviderStatus> = {
  google: { provider: 'google', healthy: true, degradedUntil: 0, consecutiveFailures: 0 },
  openai: { provider: 'openai', healthy: true, degradedUntil: 0, consecutiveFailures: 0 },
  elevenlabs: { provider: 'elevenlabs', healthy: true, degradedUntil: 0, consecutiveFailures: 0 },
};

function isProviderAvailable(provider: VoiceProvider): boolean {
  const state = providerState[provider];
  if (state.degradedUntil > Date.now()) return false;
  if (!state.healthy && state.degradedUntil <= Date.now()) {
    // Auto-recover after cooldown
    state.healthy = true;
    state.consecutiveFailures = 0;
    state.degradedUntil = 0;
    console.log(`[VoiceoverService]: Provider ${provider} auto-recovered from circuit breaker.`);
  }
  return state.healthy;
}

function recordProviderFailure(provider: VoiceProvider, error: string): void {
  const state = providerState[provider];
  state.consecutiveFailures++;
  console.warn(`[VoiceoverService]: Provider ${provider} failure #${state.consecutiveFailures}: ${error}`);
  if (state.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
    state.healthy = false;
    state.degradedUntil = Date.now() + CIRCUIT_BREAKER_COOLDOWN_MS;
    console.error(`[VoiceoverService]: Circuit breaker OPEN for ${provider}. Will retry after ${new Date(state.degradedUntil).toISOString()}`);
  }
}

function recordProviderSuccess(provider: VoiceProvider): void {
  const state = providerState[provider];
  state.consecutiveFailures = 0;
  state.healthy = true;
  state.degradedUntil = 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Input Sanitization
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Whitelisted safe SSML tags for expressive human and AI speech direction:
 * - <break time="..." strength="..."/> (dramatic pauses)
 * - <emphasis level="...">...</emphasis> (vocal emphasis)
 * - <prosody rate="..." pitch="..." volume="...">...</prosody> (pacing and pitch)
 * - <phoneme alphabet="..." ph="...">...</phoneme> (pronunciation)
 * - <say-as interpret-as="...">...</say-as> (digits, dates, acronyms)
 * - <sub alias="...">...</sub> (abbreviations)
 */
const SAFE_SSML_REGEX = /^<\/?(break|emphasis|prosody|phoneme|say-as|sub)(\s+[^>]*?)?\/?>$/i;

export function sanitizeNarrationText(text: string): string {
  if (typeof text !== 'string') throw new Error('Narration text must be a string.');

  // Strip dangerous injection chars while preserving SSML angle brackets and quotes
  let sanitized = text
    .replace(/[{}[\]\\]/g, '')
    // Replace any tag NOT in the safe SSML whitelist
    .replace(/<[^>]+>/g, (tag) => {
      return SAFE_SSML_REGEX.test(tag) ? tag : '';
    })
    .replace(/\s+/g, ' ')
    .trim();

  if (sanitized.length === 0) throw new Error('Narration text is empty after sanitization.');
  if (sanitized.length > MAX_NARRATION_CHARS) {
    sanitized = sanitized.slice(0, MAX_NARRATION_CHARS);
    console.warn('[VoiceoverService]: Narration text truncated to max chars.');
  }

  return sanitized;
}

const OPENAI_VOICES = new Set(['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer']);
const GOOGLE_VOICE_REGEX = /^[a-z]{2,3}-[A-Z]{2}-(Neural2|Wavenet|Standard|Studio|Journey|Chirp)-[A-Z0-9]+$/;

/**
 * Strips SSML tags for providers that do not natively parse Google SSML
 * (OpenAI TTS, ElevenLabs), turning <break/> tags into natural pause punctuation.
 */
export function stripSsmlForPlainTts(text: string): string {
  return text
    .replace(/<break\b[^>]*\/?>/gi, ' ... ')
    .replace(/<\/?(emphasis|prosody|phoneme|say-as|sub|speak)(\s+[^>]*?)?\/?>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function resolveVoiceIdForProvider(
  provider: VoiceProvider,
  voiceId: string | undefined,
  gender: VoiceGender
): string {
  if (provider === 'google') {
    if (voiceId && GOOGLE_VOICE_REGEX.test(voiceId)) return voiceId;
    return GOOGLE_DEFAULT_VOICES[gender];
  }
  if (provider === 'openai') {
    const normalized = voiceId?.toLowerCase();
    if (normalized && OPENAI_VOICES.has(normalized)) return normalized;
    return gender === 'FEMALE' ? 'nova' : 'onyx';
  }
  // ElevenLabs IDs are alphanumeric hashes (~20 chars) — don't pass Google/OpenAI names
  if (voiceId && !GOOGLE_VOICE_REGEX.test(voiceId) && !OPENAI_VOICES.has(voiceId.toLowerCase())) {
    return voiceId;
  }
  return 'pNInz6obpgDQGcFmaJgB';
}

function escapeXmlForSsmlText(text: string): string {
  // Preserve whitelisted SSML tags while escaping bare &, <, > in prose
  return text.replace(/(<\/?(?:break|emphasis|prosody|phoneme|say-as|sub)(?:\s+[^>]*?)?\/?>)|([&<>])/gi, (m, tag, ch) => {
    if (tag) return tag;
    if (ch === '&') return '&amp;';
    if (ch === '<') return '&lt;';
    return '&gt;';
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Google Cloud TTS
// ─────────────────────────────────────────────────────────────────────────────

async function synthesizeWithGoogle(
  text: string,
  config: VoiceConfig,
  outputPath: string
): Promise<void> {
  const apiKey = process.env.GOOGLE_TTS_API_KEY;
  const isKeyValidFormat = apiKey && apiKey.startsWith('AIzaSy');

  if (!isKeyValidFormat) {
    throw new Error('GOOGLE_TTS_API_KEY is missing or invalid format (expected AIzaSy...). Google Cloud TTS unavailable.');
  }

  const gender = config.gender || 'NEUTRAL';
  const voiceName = resolveVoiceIdForProvider('google', config.voiceId, gender);
  const languageCode = config.languageCode || 'en-US';
  const hasSsml = /<(break|emphasis|prosody|phoneme|say-as|sub)\b/i.test(text);

  const requestBody = {
    input: hasSsml ? { ssml: `<speak>${escapeXmlForSsmlText(text)}</speak>` } : { text },
    voice: {
      languageCode,
      name: voiceName,
      ssmlGender: gender,
    },
    audioConfig: {
      audioEncoding: 'MP3' as AudioEncoding,
      speakingRate: config.speakingRate ?? 1.0,
      pitch: config.pitch ?? (config.excitement !== undefined ? (config.excitement - 0.5) * 8.0 : 0),
      volumeGainDb: config.volumeGainDb ?? 0,
      sampleRateHertz: config.sampleRateHz ?? 44100,
      effectsProfileId: ['headphone-class-device'],
    },
  };

  const endpoint = `https://texttospeech.googleapis.com/v1/text:synthesize?key=${apiKey}`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody),
    signal: AbortSignal.timeout(30000),
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => 'unknown error');
    throw new Error(`Google Cloud TTS REST API failed (status ${response.status}: ${errBody}).`);
  }

  const data = (await response.json()) as { audioContent: string };
  if (!data.audioContent) {
    throw new Error('Google Cloud TTS returned empty audio payload.');
  }

  const audioBuffer = Buffer.from(data.audioContent, 'base64');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, audioBuffer);
}

// ─────────────────────────────────────────────────────────────────────────────
// OpenAI TTS (fallback)
// ─────────────────────────────────────────────────────────────────────────────

async function synthesizeWithOpenAI(
  text: string,
  config: VoiceConfig,
  outputPath: string
): Promise<void> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || apiKey === 'your_openai_api_key') {
    throw new Error('OPENAI_API_KEY not configured.');
  }

  const voice = resolveVoiceIdForProvider('openai', config.voiceId, config.gender || 'NEUTRAL');
  const speed = config.speakingRate ?? 1.0;
  const plainText = stripSsmlForPlainTts(text);

  const response = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'tts-1-hd',
      input: plainText,
      voice,
      speed: Math.max(0.25, Math.min(4.0, speed)),
      response_format: 'mp3',
    }),
    signal: AbortSignal.timeout(30000),
  });

  if (!response.ok) {
    const err = await response.text().catch(() => 'unknown');
    throw new Error(`OpenAI TTS error ${response.status}: ${err}`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, buffer);
}

// ─────────────────────────────────────────────────────────────────────────────
// ElevenLabs TTS (premium tier, optional)
// ─────────────────────────────────────────────────────────────────────────────

async function synthesizeWithElevenLabs(
  text: string,
  config: VoiceConfig,
  outputPath: string
): Promise<void> {
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) throw new Error('ELEVENLABS_API_KEY not configured.');

  const voiceId = resolveVoiceIdForProvider('elevenlabs', config.voiceId, config.gender || 'NEUTRAL');
  const plainText = stripSsmlForPlainTts(text);

  const excitement = config.excitement ?? 0.5;
  const energy = config.energy ?? 0.5;
  const drama = config.drama ?? 0.0;

  // Modulate ElevenLabs voice settings:
  // stability: lower = more expressive/varied performance; higher = consistent/monotone
  const stability = Math.max(0.1, Math.min(1.0, 1.0 - excitement * 0.45));
  // similarity_boost: clarity & punch
  const similarityBoost = Math.max(0.2, Math.min(1.0, 0.5 + energy * 0.4));
  // style: expressive exaggeration/drama (0.0 - 1.0)
  const style = Math.max(0.0, Math.min(1.0, drama));
  // ElevenLabs supports speed in [0.7, 1.2]
  const speed = Math.max(0.7, Math.min(1.2, config.speakingRate ?? 1.0));

  const response = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream`,
    {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
        'Accept': 'audio/mpeg',
      },
      body: JSON.stringify({
        text: plainText,
        model_id: 'eleven_turbo_v2_5',
        voice_settings: {
          stability,
          similarity_boost: similarityBoost,
          style,
          speed,
          use_speaker_boost: true,
        },
      }),
      signal: AbortSignal.timeout(30000),
    }
  );

  if (!response.ok) {
    const err = await response.text().catch(() => 'unknown');
    throw new Error(`ElevenLabs TTS error ${response.status}: ${err}`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, buffer);
}

// ─────────────────────────────────────────────────────────────────────────────
// Provider Cascade
// ─────────────────────────────────────────────────────────────────────────────

const PROVIDER_CASCADE: VoiceProvider[] = ['elevenlabs', 'google', 'openai'];

function resolveProviderCascade(preferred?: VoiceProvider): VoiceProvider[] {
  if (!preferred) return PROVIDER_CASCADE;
  return [preferred, ...PROVIDER_CASCADE.filter(p => p !== preferred)];
}

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

export class VoiceoverService {
  private static instance: VoiceoverService;

  static getInstance(): VoiceoverService {
    if (!VoiceoverService.instance) {
      VoiceoverService.instance = new VoiceoverService();
    }
    return VoiceoverService.instance;
  }

  /**
   * Computes a deterministic SHA-256 cache file path for TTS synthesis.
   */
  getCacheFilePath(text: string, config: VoiceConfig, provider: VoiceProvider): string {
    const cacheDir = path.resolve(process.cwd(), 'temp', 'tts_cache');
    if (!fs.existsSync(cacheDir)) {
      fs.mkdirSync(cacheDir, { recursive: true });
    }
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify({
        text,
        provider,
        voiceId: config.voiceId,
        languageCode: config.languageCode ?? 'en-US',
        gender: config.gender,
        speakingRate: config.speakingRate ?? 1.0,
        pitch: config.pitch ?? 0,
        volumeGainDb: config.volumeGainDb ?? 0,
        excitement: config.excitement ?? 0.5,
        energy: config.energy ?? 0.5,
        drama: config.drama ?? 0.0,
      }))
      .digest('hex');
    return path.join(cacheDir, `${provider}_${hash}.mp3`);
  }

  /**
   * Main synthesis entry point. Tries providers in cascade order with disk caching.
   * Returns the path of the generated MP3 audio file.
   */
  async synthesize(
    rawText: string,
    config: VoiceConfig,
    outputDir: string,
    segmentId: string
  ): Promise<SynthesisResult> {
    const text = sanitizeNarrationText(rawText);
    const outputPath = path.join(outputDir, `vo_${segmentId}.mp3`);

    const preferred = config.provider ||
      (process.env.VOICEOVER_PRIMARY_PROVIDER as VoiceProvider | undefined) ||
      'google';
    const cascade = resolveProviderCascade(preferred);

    let lastError: Error | null = null;

    for (const provider of cascade) {
      if (!isProviderAvailable(provider)) {
        console.log(`[VoiceoverService]: Skipping ${provider} — circuit breaker OPEN.`);
        continue;
      }

      // Check SHA-256 synthesis cache
      const cachePath = this.getCacheFilePath(text, config, provider);
      if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
        console.log(`[VoiceoverService]: ⚡ Cache HIT for segment ${segmentId} via ${provider}`);
        fs.mkdirSync(outputDir, { recursive: true });
        fs.copyFileSync(cachePath, outputPath);
        return {
          audioPath: outputPath,
          provider,
          durationMs: 0,
          charsUsed: text.length,
        };
      }

      console.log(`[VoiceoverService]: Trying provider ${provider} for segment ${segmentId}...`);
      const startMs = Date.now();

      try {
        switch (provider) {
          case 'google':
            await synthesizeWithGoogle(text, config, outputPath);
            break;
          case 'openai':
            await synthesizeWithOpenAI(text, config, outputPath);
            break;
          case 'elevenlabs':
            await synthesizeWithElevenLabs(text, config, outputPath);
            break;
        }

        recordProviderSuccess(provider);
        const elapsed = Date.now() - startMs;
        console.log(`[VoiceoverService]: Synthesis SUCCESS via ${provider} in ${elapsed}ms`);

        // Save into cache for future identical requests & previews
        try {
          fs.copyFileSync(outputPath, cachePath);
        } catch (cacheErr: any) {
          console.warn(`[VoiceoverService]: Failed to write TTS cache:`, cacheErr.message);
        }

        return {
          audioPath: outputPath,
          provider,
          durationMs: elapsed,
          charsUsed: text.length,
        };
      } catch (err: any) {
        lastError = err;
        recordProviderFailure(provider, err.message);
        console.warn(`[VoiceoverService]: Provider ${provider} failed: ${err.message}. Trying next...`);
      }
    }

    throw new Error(
      `All TTS providers exhausted. Last error: ${lastError?.message || 'unknown'}`
    );
  }

  /**
   * Returns available voices for the given provider.
   * Google TTS — returns a curated list of Neural2 voices.
   */
  async getAvailableVoices(provider: VoiceProvider = 'google'): Promise<any[]> {
    if (provider === 'google') {
      return [
        { id: 'en-US-Neural2-D', name: 'Neural2 - Adam', gender: 'MALE', lang: 'en-US' },
        { id: 'en-US-Neural2-F', name: 'Neural2 - Sarah', gender: 'FEMALE', lang: 'en-US' },
        { id: 'en-US-Neural2-A', name: 'Neural2 - Amy', gender: 'FEMALE', lang: 'en-US' },
        { id: 'en-US-Neural2-C', name: 'Neural2 - Chris', gender: 'FEMALE', lang: 'en-US' },
        { id: 'en-US-Neural2-E', name: 'Neural2 - Elena', gender: 'FEMALE', lang: 'en-US' },
        { id: 'en-US-Neural2-G', name: 'Neural2 - Grace', gender: 'FEMALE', lang: 'en-US' },
        { id: 'en-US-Neural2-H', name: 'Neural2 - Henry', gender: 'MALE', lang: 'en-US' },
        { id: 'en-US-Neural2-I', name: 'Neural2 - Ivan', gender: 'MALE', lang: 'en-US' },
        { id: 'en-US-Neural2-J', name: 'Neural2 - James', gender: 'MALE', lang: 'en-US' },
        { id: 'en-GB-Neural2-A', name: 'Neural2 - Ava (British)', gender: 'FEMALE', lang: 'en-GB' },
        { id: 'en-GB-Neural2-B', name: 'Neural2 - Ben (British)', gender: 'MALE', lang: 'en-GB' },
        { id: 'en-IN-Neural2-A', name: 'Neural2 - Aria (Indian)', gender: 'FEMALE', lang: 'en-IN' },
        { id: 'en-IN-Neural2-B', name: 'Neural2 - Brahm (Indian)', gender: 'MALE', lang: 'en-IN' },
      ];
    }
    if (provider === 'openai') {
      return [
        { id: 'alloy', name: 'Alloy', gender: 'NEUTRAL' },
        { id: 'echo', name: 'Echo', gender: 'MALE' },
        { id: 'fable', name: 'Fable', gender: 'NEUTRAL' },
        { id: 'onyx', name: 'Onyx', gender: 'MALE' },
        { id: 'nova', name: 'Nova', gender: 'FEMALE' },
        { id: 'shimmer', name: 'Shimmer', gender: 'FEMALE' },
      ];
    }
    if (provider === 'elevenlabs') {
      const standardVoices = [
        { id: 'pNInz6obpgDQGcFmaJgB', name: 'Adam (Standard)', gender: 'MALE', description: 'Deep narration' },
        { id: '21m00Tcm4TlvDq8ikWAM', name: 'Rachel (Standard)', gender: 'FEMALE', description: 'Warm narration' },
        { id: 'EXAVITQu4vr4xnSDxMaL', name: 'Bella (Standard)', gender: 'FEMALE', description: 'Expressive audio' },
        { id: 'ErXwobaYiN019PkySvjV', name: 'Antoni (Standard)', gender: 'MALE', description: 'Professional voice' },
        { id: 'AZnzlk1XvdvUeBnXmlld', name: 'Dom (Standard)', gender: 'MALE', description: 'Dynamic speaker' },
      ];

      const apiKey = process.env.ELEVENLABS_API_KEY;
      if (apiKey) {
        try {
          const response = await fetch('https://api.elevenlabs.io/v1/voices', {
            headers: { 'xi-api-key': apiKey },
            signal: AbortSignal.timeout(10000),
          });
          if (response.ok) {
            const data = await response.json() as { voices: any[] };
            const cloned = (data.voices || [])
              .filter(v => v.category === 'cloned')
              .map(v => ({
                id: v.voice_id,
                name: `${v.name} (Cloned)`,
                gender: v.labels?.gender?.toUpperCase() || 'NEUTRAL',
                description: v.description || 'Cloned custom voice'
              }));
            return [...cloned, ...standardVoices];
          }
        } catch (e: any) {
          console.warn('[VoiceoverService]: Failed to fetch ElevenLabs custom voices:', e.message);
        }
      }
      return standardVoices;
    }
    return [];
  }

  /** Returns provider health status for monitoring */
  getProviderStatus(): Record<VoiceProvider, Omit<ProviderStatus, 'provider'>> {
    return Object.fromEntries(
      Object.entries(providerState).map(([p, s]) => [
        p,
        { healthy: s.healthy, degradedUntil: s.degradedUntil, consecutiveFailures: s.consecutiveFailures },
      ])
    ) as any;
  }
}
