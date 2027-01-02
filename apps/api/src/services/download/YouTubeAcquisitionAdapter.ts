import fs from 'fs';
import path from 'path';
import { ErrorCategory, PipelineError, PipelineErrorCode } from '@excerpt/clipping-core';
import { DownloadIntelligenceEngine } from './DownloadEngine';
import { FailureClassifier } from './FailureClassifier';
import { DownloadAttempt } from './types';
import { HeatmapSegment } from './heatmapParser';

export interface AcquisitionCapabilities {
  hasCookies: boolean;
  hasProxy: boolean;
  hasPoToken: boolean;
  poToken?: string;
  clients: string[];
}

export interface AcquisitionResult {
  outputPath: string;
  strategyUsed: string;
  durationMs: number;
  fileSizeBytes: number;
  attempts: DownloadAttempt[];
  heatmap?: HeatmapSegment[];
}

export class YouTubeAcquisitionAdapter {
  private downloadEngine: DownloadIntelligenceEngine;

  constructor(downloadEngine?: DownloadIntelligenceEngine) {
    this.downloadEngine = downloadEngine || new DownloadIntelligenceEngine();
  }

  /**
   * Probes environment capabilities for YouTube extraction:
   * PO-Token, Cookies, Proxies, and supported player clients.
   */
  public probeCapabilities(): AcquisitionCapabilities {
    const poToken = process.env.YOUTUBE_PO_TOKEN || process.env.PO_TOKEN || undefined;
    const hasProxy = Boolean(
      process.env.HTTP_PROXY ||
      process.env.HTTPS_PROXY ||
      process.env.ROTATING_PROXY_URL ||
      process.env.PROXY_URL
    );

    let hasCookies = Boolean(
      process.env.YTDLP_COOKIES_B64?.trim() ||
      process.env.YOUTUBE_COOKIES ||
      process.env.COOKIES_CONTENT
    );
    if (!hasCookies) {
      const defaultCookiePath = path.join(process.cwd(), 'cookies.txt');
      if (fs.existsSync(defaultCookiePath) && fs.statSync(defaultCookiePath).size > 0) {
        hasCookies = true;
      }
    }

    const clients = ['ios', 'android_vr', 'web_embedded', 'tv', 'web', 'mweb'];

    return {
      hasCookies,
      hasProxy,
      hasPoToken: Boolean(poToken),
      poToken,
      clients,
    };
  }

  /**
   * Translates raw download and HTTP errors into canonical PipelineErrors.
   * Strictly distinguishes retryable rate limits (429) from capability failures (Bot Challenge, PO-Token, Private Video).
   */
  public classifyFailure(
    errorMsg: string,
    httpStatus?: number
  ): { code: PipelineErrorCode; retryable: boolean; reason: string; suggestedFix?: string } {
    const lower = (errorMsg || '').toLowerCase();
    const status = httpStatus || this.extractHttpStatus(errorMsg);

    // 1. Rate Limit (HTTP 429) -> Retryable with exponential backoff
    if (status === 429 || lower.includes('429') || lower.includes('too many requests')) {
      return {
        code: PipelineErrorCode.DownloadRateLimit,
        retryable: true,
        reason: 'YouTube rate limit reached (HTTP 429 / Too Many Requests).',
        suggestedFix: 'Back off request rate or route traffic through rotating residential proxy.',
      };
    }

    // 2. PO-Token Required -> Capability Failure (non-retryable without config)
    if (
      lower.includes('po token') ||
      lower.includes('po_token') ||
      lower.includes('proof of origin') ||
      lower.includes('visitordata') ||
      lower.includes('gds token required')
    ) {
      return {
        code: PipelineErrorCode.PoTokenRequired,
        retryable: false,
        reason: 'YouTube requires Proof-of-Origin (PO) token for playback extraction.',
        suggestedFix: 'Configure YOUTUBE_PO_TOKEN or generate visitorData PO token for yt-dlp.',
      };
    }

    // 3. Bot Challenge / Cloudflare / Google Block (HTTP 403) -> Capability Failure
    if (
      status === 403 ||
      lower.includes('sign in to confirm you') ||
      lower.includes('confirm you\'re not a bot') ||
      lower.includes('confirm you\u2019re not a bot') ||
      lower.includes('not a robot') ||
      lower.includes('bot detection') ||
      lower.includes('bot verification') ||
      lower.includes('cookies are no longer valid') ||
      lower.includes('login required') ||
      lower.includes('sign in to verify your age') ||
      lower.includes('age-restricted')
    ) {
      return {
        code: PipelineErrorCode.DownloadBotChallenge,
        retryable: false,
        reason: 'YouTube bot challenge encountered (HTTP 403 / Sign in required).',
        suggestedFix: 'Provide fresh authenticated session cookies or client PO-token.',
      };
    }

    // 4. Private / Deleted / Geo-blocked Video (HTTP 410 / 404 / 400) -> Permanent Failure
    if (
      status === 410 ||
      status === 404 ||
      status === 400 ||
      lower.includes('private video') ||
      lower.includes('video unavailable') ||
      lower.includes('video is unavailable') ||
      lower.includes('this video is private') ||
      lower.includes('this video has been removed') ||
      lower.includes('account associated with this video has been terminated') ||
      lower.includes('unavailable in your country') ||
      lower.includes('not made this video available in your country') ||
      lower.includes('geo-restricted') ||
      lower.includes('join this channel') ||
      lower.includes('premieres in') ||
      lower.includes('members-only')
    ) {
      return {
        code: PipelineErrorCode.DownloadPrivateVideo,
        retryable: false,
        reason: 'Video is private, removed, or unavailable.',
        suggestedFix: 'Verify the video URL is public and accessible in your region.',
      };
    }

    // 5. Format Unavailable -> Non-retryable Download Failure
    if (
      lower.includes('requested format is not available') ||
      lower.includes('no video formats found')
    ) {
      return {
        code: PipelineErrorCode.DownloadFailed,
        retryable: false,
        reason: 'Requested video format is not available for this stream.',
        suggestedFix: 'Check available formats or update yt-dlp.',
      };
    }

    // 5. Default General Download Failure
    return {
      code: PipelineErrorCode.DownloadFailed,
      retryable: false,
      reason: errorMsg || 'All acquisition strategies failed.',
      suggestedFix: 'Check video URL and yt-dlp updates.',
    };
  }

  /**
   * Executes resilient video acquisition against YouTube.
   * Probes capabilities, executes strategies, and guarantees either a valid output or canonical PipelineError.
   */
  public async acquire(
    url: string,
    outputPath: string,
    onProgress?: (percent: number, speed?: string, eta?: string, strategy?: string) => void
  ): Promise<AcquisitionResult> {
    const startedAt = Date.now();
    const capabilities = this.probeCapabilities();

    console.log(`[YouTubeAcquisition]: 🎯 Probing acquisition for ${url} (hasCookies=${capabilities.hasCookies}, hasProxy=${capabilities.hasProxy}, hasPoToken=${capabilities.hasPoToken})...`);

    try {
      const result = await this.downloadEngine.executeDownload(
        url,
        outputPath,
        onProgress || (() => {})
      );

      // Verify downloaded artifact
      if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size < 1000) {
        throw new Error(`Acquisition completed but output file is missing or empty at ${outputPath}`);
      }

      const fileSizeBytes = fs.statSync(outputPath).size;
      const durationMs = Date.now() - startedAt;
      const successfulAttempt = (result.attempts || []).find((a: any) => a.result === 'success' || a.success);
      const strategyUsed = successfulAttempt?.strategyId || 'direct-or-fallback';

      console.log(`[YouTubeAcquisition]: ✅ Acquisition successful via '${strategyUsed}' (${(fileSizeBytes / 1024 / 1024).toFixed(2)} MB in ${durationMs}ms)`);

      return {
        outputPath,
        strategyUsed,
        durationMs,
        fileSizeBytes,
        attempts: result.attempts,
        heatmap: result.heatmap,
      };
    } catch (err: any) {
      const rawMessage = err.message || String(err);
      const attempts = Array.isArray((err as any).attempts) ? (err as any).attempts : [];
      const lastAttempt = attempts.length > 0 ? attempts[attempts.length - 1] : undefined;
      const effectiveRootCause = (err as any).stderr || lastAttempt?.stderr_tail || rawMessage;
      const conciseYtDlpError = FailureClassifier.extractConciseError(effectiveRootCause || rawMessage);
      const classificationInput = [effectiveRootCause, rawMessage].filter(Boolean).join('\n');
      const classification = this.classifyFailure(classificationInput, lastAttempt?.httpStatus);

      const category =
        classification.code === PipelineErrorCode.DownloadBotChallenge ||
        classification.code === PipelineErrorCode.PoTokenRequired ||
        classification.code === PipelineErrorCode.DownloadPrivateVideo
          ? ErrorCategory.AUTH
          : classification.code === PipelineErrorCode.DownloadRateLimit
            ? ErrorCategory.RATE_LIMIT
            : ErrorCategory.DOWNLOAD;

      const isSafeUserDetail =
        Boolean(conciseYtDlpError) &&
        !/\[debug\]|Command-line config:|\/app\/temp\/|--extractor-args|--cookies|api[_-]?key|bearer\s+/i.test(
          conciseYtDlpError
        );
      const detailedMessage =
        isSafeUserDetail && !classification.reason.includes(conciseYtDlpError)
          ? `${classification.reason} (${conciseYtDlpError})`
          : classification.reason;

      console.error(`[YouTubeAcquisition]: ❌ Acquisition failed with [${classification.code}] (retryable=${classification.retryable}): ${detailedMessage}`);

      const pipelineErr = new PipelineError({
        category,
        code: classification.code,
        message: detailedMessage,
        stage: 'acquisition',
        component: 'YouTubeAcquisitionAdapter',
        provider: 'yt-dlp',
        retryable: classification.retryable,
        exitCode: (err as any).exitCode ?? lastAttempt?.exitCode ?? 1,
        suggestedFix: classification.suggestedFix,
        rootCause: effectiveRootCause,
        metadata: {
          url,
          attempts,
          capabilities,
        },
      });
      (pipelineErr as any).attempts = attempts;
      (pipelineErr as any).stderr = (err as any).stderr || lastAttempt?.stderr_tail;
      throw pipelineErr;
    }
  }

  private extractHttpStatus(msg: string): number | undefined {
    const match = msg.match(/HTTP Error (\d+)/i) || msg.match(/status (\d+)/i);
    return match ? parseInt(match[1], 10) : undefined;
  }
}
