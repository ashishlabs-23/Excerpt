import { getSupabaseBrowserClient } from "./supabase";
import { getFirebaseAuth } from "./firebase";

const LOCAL_API_URL = "http://localhost:8010";

export function getApiBaseUrl(): string {
  return (process.env.NEXT_PUBLIC_API_URL || LOCAL_API_URL).replace(/\/$/, "");
}

export const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_URL || LOCAL_API_URL
).replace(/\/$/, "");

export class AuthRequiredError extends Error {
  constructor(message = "Authentication required") {
    super(message);
    this.name = "AuthRequiredError";
  }
}

export function apiUrl(path: string) {
  const base = getApiBaseUrl();
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

let cachedAccessToken: { token: string; expiresAtMs: number } | null = null;
let pendingTokenPromise: Promise<string | null> | null = null;

export async function getAccessToken(): Promise<string | null> {
  const now = Date.now();
  if (cachedAccessToken && cachedAccessToken.expiresAtMs - now > 60_000) {
    return cachedAccessToken.token;
  }

  if (pendingTokenPromise) {
    return pendingTokenPromise;
  }

  pendingTokenPromise = (async () => {
    try {
      // Primary: Firebase ID token (matches backend requireFirebaseAuth)
      const fbUser = getFirebaseAuth()?.currentUser;
      if (fbUser) {
        const fbToken = await fbUser.getIdToken();
        if (fbToken) {
          cachedAccessToken = { token: fbToken, expiresAtMs: now + 5 * 60_000 };
          return fbToken;
        }
      }

      // Secondary fallback: Supabase session token
      const supabase = getSupabaseBrowserClient();
      if (!supabase) return null;

      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        cachedAccessToken = null;
        return null;
      }

      const expiresAtMs = session.expires_at ? session.expires_at * 1000 : now + 3600_000;
      if (expiresAtMs - now < 60_000) {
        const { data: refreshed, error: refreshError } = await supabase.auth.refreshSession();
        if (!refreshError && refreshed.session?.access_token) {
          const refExpires = refreshed.session.expires_at ? refreshed.session.expires_at * 1000 : now + 3600_000;
          cachedAccessToken = { token: refreshed.session.access_token, expiresAtMs: refExpires };
          return refreshed.session.access_token;
        }
      }

      cachedAccessToken = { token: session.access_token, expiresAtMs };
      return session.access_token;
    } catch (err) {
      console.warn('[api]: Failed to get session token:', err);
      return null;
    } finally {
      pendingTokenPromise = null;
    }
  })();

  return pendingTokenPromise;
}

export async function authHeaders(init?: HeadersInit): Promise<Headers> {
  const headers = new Headers(init);
  const token = await getAccessToken();

  // Auth temporarily bypassed in non-production until scaling;
  // in production, require a real JWT unless explicitly overridden.
  const isProd = process.env.NODE_ENV === "production";
  if (!token) {
    if (isProd) {
      throw new AuthRequiredError();
    }
    headers.set("Authorization", "Bearer mock-token");
    return headers;
  }

  headers.set("Authorization", `Bearer ${token}`);
  return headers;
}

/**
 * @deprecated Use authHeaders() or authFetch() so requests carry the Supabase JWT.
 */
export function authorizedHeaders(headers?: HeadersInit) {
  console.warn(
    "[api]: authorizedHeaders() is deprecated and does not attach a user JWT. Use authFetch() instead.",
  );
  return new Headers(headers);
}

export async function authFetch(path: string, init?: RequestInit): Promise<Response> {
  const headers = await authHeaders(init?.headers);
  return fetch(apiUrl(path), { ...init, headers });
}

const playUrlMemoryCache = new Map<string, { url: string; expiresAt: number }>();

export async function getClipPlayUrl(clipId: string): Promise<string> {
  const cached = playUrlMemoryCache.get(clipId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.url;
  }

  const response = await authFetch(`/api/video/play-token/${clipId}`, { method: "POST" });
  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error || "Failed to create play URL");
  }

  const playUrl = data.playUrl as string;
  const fullUrl = playUrl.startsWith("http") ? playUrl : apiUrl(playUrl);
  playUrlMemoryCache.set(clipId, { url: fullUrl, expiresAt: Date.now() + 8 * 60 * 1000 });
  return fullUrl;
}

/**
 * Gets a short-lived direct download URL for a clip.
 * The browser opens this URL natively — no blob buffering needed.
 * The API sets Content-Disposition: attachment with the correct filename.
 */
export async function getDirectDownloadUrl(clipId: string): Promise<string> {
  const response = await authFetch(`/api/video/download-token/${clipId}`, { method: "POST" });
  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error || "Failed to create download URL");
  }

  const downloadUrl = data.downloadUrl as string;
  if (downloadUrl.startsWith("http")) return downloadUrl;
  return apiUrl(downloadUrl);
}

export async function downloadAuthenticatedClip(
  clipId: string,
  fileName: string,
  queryParams?: Record<string, string>,
): Promise<void> {
  const search = new URLSearchParams(queryParams);
  const path = `/api/video/download/${clipId}${search.toString() ? `?${search.toString()}` : ""}`;

  const response = await authFetch(path);

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `Download failed (HTTP ${response.status})`);
  }

  const arrayBuffer = await response.arrayBuffer();
  // Force video/mp4 MIME type so the browser always saves as a playable file.
  const blob = new Blob([arrayBuffer], { type: "video/mp4" });
  const objectUrl = URL.createObjectURL(blob);

  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = fileName;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();

  // Defer cleanup so the browser has time to start the download
  window.setTimeout(() => {
    anchor.remove();
    URL.revokeObjectURL(objectUrl);
  }, 5000);
}

export async function exportCustomClip(
  clipId: string,
  fileName: string,
  payload: {
    trimIn?: number;
    trimOut?: number;
    cuts?: Array<{ start: number; end: number }>;
    cropOffset?: number;
    framingMode?: string;
    aspectRatio?: '1080-1920' | '1920-1080';
    quality?: 'high' | 'medium';
    captionStyle?: string;
    captionFontSize?: number;
    captionPosition?: 'bottom' | 'middle' | 'top';
    captionYPercent?: number;
    captionColor?: string;
    captions?: boolean;
    words?: any[];
  }
): Promise<void> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 180_000); // 3-minute hard ceiling for complex video rendering

  try {
    const response = await authFetch(`/api/video/export-clip/${clipId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!response.ok) {
      if (response.status === 504) {
        throw new Error("Export timed out on server. Please try exporting a shorter trim or standard quality.");
      }
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `Export failed (HTTP ${response.status})`);
    }

    const arrayBuffer = await response.arrayBuffer();
    const blob = new Blob([arrayBuffer], { type: "video/mp4" });
    const objectUrl = URL.createObjectURL(blob);

    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = fileName;
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();

    window.setTimeout(() => {
      anchor.remove();
      URL.revokeObjectURL(objectUrl);
    }, 5000);
  } catch (err: any) {
    if (err?.name === "AbortError") {
      throw new Error("Export request timed out after 3 minutes. Please try a shorter duration.");
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

export interface StageScopedRerenderPayload {
  trimInSec?: number;
  trimOutSec?: number;
  aspectRatio?: '1080-1920' | '1920-1080' | '9:16' | '16:9';
  framingMode?: string;
  captionPreset?: string;
  captionPosition?: 'top' | 'middle' | 'bottom';
  captionYPercent?: number;
  words?: Array<{ word: string; start: number; end: number }>;
  speakerFocusId?: string;
}

export async function rerenderClip(
  clipId: string,
  payload: StageScopedRerenderPayload
): Promise<{
  renderJobId: string;
  clipId: string;
  jobId: string;
  formatProfileId: string;
  usedCachedPerception: boolean;
}> {
  const response = await authFetch(`/api/video/clips/${clipId}/rerender`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Stage-scoped rerender failed (HTTP ${response.status})`);
  }
  return data;
}

export async function queryJobMoments(
  jobId: string,
  prompt: string
): Promise<{
  jobId: string;
  matches: Array<{
    candidateId: string;
    relevanceScore: number;
    matchedKeywords: string[];
    durationMatched: boolean;
  }>;
}> {
  const response = await authFetch(`/api/video/jobs/${jobId}/query-moments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Query moments failed (HTTP ${response.status})`);
  }
  return data;
}

export interface PlatformSocialMetadata {
  headline: string;
  caption: string;
  hashtags: string[];
  callToAction: string;
  recommendedCoverFrameSec: number;
}

export interface SocialMetadataBundle {
  tiktok: PlatformSocialMetadata;
  youtubeShorts: PlatformSocialMetadata;
  instagramReels: PlatformSocialMetadata;
  suggestedStickers: string[];
}

/**
 * Fetches platform-tailored social metadata (TikTok, YouTube Shorts, Instagram Reels)
 * generated by the backend intelligence pipeline.
 */
export async function getClipSocialMetadata(clipId: string): Promise<SocialMetadataBundle> {
  const response = await authFetch(`/api/video/clips/${clipId}/social-metadata`);
  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(data.error || `Failed to fetch social metadata (${response.status})`);
  }

  return data as SocialMetadataBundle;
}

export type ApiResult<T> =
  | { success: true; data: T; error?: never }
  | { success: false; error: { statusCode: number; message: string }; data?: never };

export class ExcerptApiClient {
  private baseUrl: string;

  constructor(baseUrl: string = getApiBaseUrl()) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  async getJob(jobId: string): Promise<
    | { success: true; data: any; error?: never }
    | {
        success: false;
        error: {
          type: 'AUTH_RLS_DENIED' | 'NETWORK_ERROR' | 'UNKNOWN' | 'HTTP_ERROR';
          statusCode?: number;
          message: string;
        };
        data?: never;
      }
  > {
    try {
      const response = await fetch(`${this.baseUrl}/api/video/jobs/${jobId}`);
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          return {
            success: false,
            error: {
              type: 'AUTH_RLS_DENIED',
              statusCode: response.status,
              message: 'Authentication or access denied',
            },
          };
        }
        return {
          success: false,
          error: {
            type: 'HTTP_ERROR',
            statusCode: response.status,
            message: `Request failed with status ${response.status}`,
          },
        };
      }

      try {
        const data = await response.json();
        return { success: true, data };
      } catch (jsonErr: any) {
        return {
          success: false,
          error: {
            type: 'UNKNOWN',
            message: jsonErr?.message || 'Malformed JSON response',
          },
        };
      }
    } catch (netErr: any) {
      return {
        success: false,
        error: {
          type: 'NETWORK_ERROR',
          message: netErr?.message || 'Network error occurred',
        },
      };
    }
  }
}

export const apiClient = {
  createJob: async (videoUrl: string, numClips: number = 3): Promise<ApiResult<any>> => {
    try {
      const response = await authFetch("/api/video/generate-clips", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ videoUrl, numClips }),
      });
      let data: any = {};
      if (typeof response?.json === 'function') {
        data = await response.json().catch(() => ({}));
      }
      if (!response.ok) {
        return {
          success: false,
          error: {
            statusCode: response.status,
            message: data.error || (data.errors ? data.errors.map((e: any) => e.msg).join(", ") : `Request failed with status ${response.status}`),
          },
        };
      }
      return { success: true, data: { id: data.jobId, ...data } };
    } catch (err: any) {
      return {
        success: false,
        error: { statusCode: 500, message: err.message || "Network error occurred" },
      };
    }
  },
};

export const isPurgeEnabled =
  process.env.NEXT_PUBLIC_ENABLE_PURGE === "true" ||
  process.env.NODE_ENV !== "production";
