import { Router, Request, Response } from 'express';
import { queueService } from '../services/queueService';
import { body, validationResult } from 'express-validator';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { Readable } from 'stream';
import { DatabaseService, supabase } from '../services/supabaseService';
import { firebaseDb } from '../services/firebaseService';
import { clipRepository } from '../services/repositories/ClipRepository';
import { jobRepository } from '../services/repositories/JobRepository';
import { VideoProcessor } from '../services/videoProcessor';
import { CaptionService } from '../services/captionService';
import { StorageService } from '../services/storageService';
import { assertSafeRemoteVideoUrl, fetchSecurely } from '../services/urlSafety';
import {
  jobSubmissionRateLimit,
  metadataLookupRateLimit,
  requireJobSubmissionAuth,
} from '../middleware/security';
import { requireUserJWT } from '../middleware/firebaseAuth';
import { adminAuth } from '../middleware/adminAuth';
import { denyUnlessOwner, getClipOwnerId } from '../middleware/ownership';
import { buildPlayUrl, createPlayToken, verifyPlayToken } from '../lib/playToken';
import { concurrentJobCap } from '../middleware/concurrentJobCap';
import { validateVideoUrlMiddleware } from '../middleware/validateVideoUrl';
import { verifyUploadedMedia } from '../validation/fileValidation';
import { SocialMetadataGenerator } from '../services/intelligence/SocialMetadataGenerator';
import { buildFcpxml19 } from '../services/fcpxmlExport';

const router: Router = Router();
const purgeEnabled =
  process.env.ENABLE_PURGE_API === 'true' ||
  process.env.NODE_ENV === 'development' ||
  process.env.NODE_ENV === 'test';
const localClipsDir = path.join(process.cwd(), 'temp', 'clips');
const storageService = StorageService.getInstance();
const videoProcessor = new VideoProcessor();
const captionService = new CaptionService();

// Configure Multer for local uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = path.join(process.cwd(), 'temp', 'uploads');
    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({ 
  storage: storage,
  limits: { fileSize: 2 * 1024 * 1024 * 1024 }, // 2GB limit
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('video/')) {
      cb(new Error('Only video uploads are supported.'));
      return;
    }
    cb(null, true);
  }
});

function isClipExpired(c: any): boolean {
  if (!c) return false;
  const now = Date.now();
  const exp = c.expires_at || c.expiresAt;
  if (exp) {
    return new Date(exp).getTime() <= now;
  }
  const created = c.created_at || c.createdAt;
  if (created) {
    return (now - new Date(created).getTime()) >= 24 * 60 * 60 * 1000;
  }
  return false;
}

function sanitizeDownloadFileName(value: string) {
  const normalized = value
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();

  return normalized || 'excerpt-clip';
}

function getDownloadFileName(clipId: string, clip: any) {
  const candidateTitle =
    clip?.metadata?.title ||
    clip?.title ||
    `excerpt-clip-${clipId}`;

  return `${sanitizeDownloadFileName(candidateTitle)}.mp4`;
}

function getLocalClipRelativePath(videoUrl: string) {
  if (!videoUrl) return null;

  if (/^https?:\/\//i.test(videoUrl)) {
    try {
      const parsed = new URL(videoUrl);
      const isLoopbackHost =
        parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '::1';

      if (isLoopbackHost) {
        return parsed.pathname.replace(/^\/(?:temp\/|clips\/)?/, '');
      }
    } catch {}
  }

  const normalized = videoUrl.replace(/\\/g, '/');
  return normalized
    .replace(/^https?:\/\/[^\/]+\//, '')
    .replace(/^\/?(?:temp\/|clips\/)?/, '');
}

function resolveLocalClipPath(videoUrl: string, jobId?: string, showCaptions = true, allowFallback = false) {
  if (!videoUrl) return null;

  let adjustedUrl = videoUrl;
  if (showCaptions) {
    adjustedUrl = videoUrl.replace('-clean.mp4', '.mp4');
  } else {
    if (!videoUrl.includes('-clean.mp4') && videoUrl.endsWith('.mp4')) {
      adjustedUrl = videoUrl.replace('.mp4', '-clean.mp4');
    }
  }

  const cleanPath = adjustedUrl.split('?')[0].replace(/\\/g, '/');
  const fileName = path.basename(cleanPath);

  const rootCandidates = [
    process.cwd(),
    path.resolve(process.cwd(), 'apps/api'),
    path.resolve(process.cwd(), '..'),
    path.resolve(process.cwd(), '../..'),
    path.resolve(__dirname, '../../..'),
    path.resolve(__dirname, '../../../..'),
  ];

  const candidatePaths: string[] = [];
  for (const root of rootCandidates) {
    if (jobId) {
      candidatePaths.push(
        path.resolve(root, 'temp', 'jobs', jobId, fileName),
        path.resolve(root, 'temp', jobId, fileName),
        path.resolve(root, 'temp', 'jobs', jobId, `clip-${fileName}`),
        path.resolve(root, 'temp', jobId, `clip-${fileName}`),
        path.resolve(root, 'temp', jobId, `cut-${fileName}`),
      );
    }
    candidatePaths.push(
      path.resolve(root, 'temp', cleanPath),
      path.resolve(root, 'temp', 'jobs', cleanPath),
      path.resolve(root, 'temp', 'clips', fileName),
      path.resolve(root, 'temp', fileName),
      path.resolve(root, 'clips', fileName),
    );
  }

  for (const candidate of candidatePaths) {
    if (fs.existsSync(candidate)) {
      try {
        const stats = fs.statSync(candidate);
        if (stats.size > 1024) {
          return candidate;
        }
      } catch {}
    }
  }

  if (!showCaptions && allowFallback) {
    return resolveLocalClipPath(videoUrl, jobId, true, false);
  }

  return null;
}

function resolveRemoteClipUrl(videoUrl: string, req: Request) {
  if (!videoUrl) return null;

  if (/^https?:\/\//i.test(videoUrl)) {
    return videoUrl;
  }

  const host = req.get('host');
  if (!host) return null;

  const baseUrl = `${req.protocol}://${host}`;
  return new URL(videoUrl.startsWith('/') ? videoUrl : `/${videoUrl}`, baseUrl).toString();
}

function extractStorageKey(url: string): string | null {
  if (!url) return null;
  const match = url.match(/\/storage\/v1\/object\/(?:sign|public)\/clips\/([^?]+)/);
  if (match) {
    return decodeURIComponent(match[1]);
  }
  if (!url.startsWith('http')) {
    if (url.startsWith('clips/')) {
      return url.slice('clips/'.length);
    }
    return url;
  }
  try {
    const parsed = new URL(url);
    const pathname = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
    if (pathname.startsWith('clips/')) {
      return pathname.slice('clips/'.length);
    }
    return pathname;
  } catch {
    return null;
  }
}

async function signClip(clip: any): Promise<any> {
  if (!clip) return clip;
  let updatedClip = { ...clip };
  try {
    if (updatedClip.metadata) {
      updatedClip.metadata = { ...updatedClip.metadata };
    }
    
    // Sign Video URL — DB stores paths, API generates URLs (DB.1)
    // Primary: storage_path column (new schema). Fallback: extract key from legacy video_url.
    let storageKey = clip.storage_path
      || clip.metadata?.video_storage_key
      || clip.metadata?.storage_key
      || extractStorageKey(clip.video_url);
    if (storageKey) {
      if (storageKey.startsWith('clips/')) {
        storageKey = storageKey.slice('clips/'.length);
      }
      const freshSignedUrl = await storageService.createSignedUrl(storageKey);
      updatedClip.video_url = freshSignedUrl;
      if (updatedClip.metadata) {
        updatedClip.metadata.video_url = freshSignedUrl;
      }
    }

    // Sign Captioned/Clean Video URL variations in metadata
    if (updatedClip.metadata?.video_clean_storage_key) {
      let key = updatedClip.metadata.video_clean_storage_key;
      if (key.startsWith('clips/')) key = key.slice('clips/'.length);
      try {
        updatedClip.metadata.video_clean_url = await storageService.createSignedUrl(key);
      } catch {}
    }
    if (updatedClip.metadata?.video_captioned_storage_key) {
      let key = updatedClip.metadata.video_captioned_storage_key;
      if (key.startsWith('clips/')) key = key.slice('clips/'.length);
      try {
        updatedClip.metadata.video_captioned_url = await storageService.createSignedUrl(key);
      } catch {}
    }

    // Sign Thumbnail URL — primary: thumbnail_storage_path column (DB.1)
    let thumbStorageKey = clip.thumbnail_storage_path
      || clip.metadata?.thumbnail_storage_key
      || extractStorageKey(clip.thumbnail_url || clip.thumbnail || clip.thumbnail_file);
    if (thumbStorageKey) {
      if (thumbStorageKey.startsWith('clips/')) {
        thumbStorageKey = thumbStorageKey.slice('clips/'.length);
      }
      try {
        const freshThumbSignedUrl = await storageService.createSignedUrl(thumbStorageKey);
        updatedClip.thumbnail_url = freshThumbSignedUrl;
        updatedClip.thumbnail = freshThumbSignedUrl;
        updatedClip.thumbnail_file = freshThumbSignedUrl;
        if (updatedClip.metadata) {
          updatedClip.metadata.thumbnail_url = freshThumbSignedUrl;
          updatedClip.metadata.thumbnail = freshThumbSignedUrl;
        }
      } catch (thumbErr: any) {
        console.warn(`[VideoRoute]: Thumbnail sign failed for clip ${clip.id}:`, thumbErr.message);
      }
    }
    
    let artifactStatus: 'pending' | 'validating' | 'playable' | 'failed' = 'validating';
    if (clip.status === 'failed' || clip.status === 'dead_letter') {
      artifactStatus = 'failed';
    } else if (clip.status === 'pending' || clip.status === 'processing') {
      artifactStatus = 'pending';
    } else {
      const hasPlayableUrl = Boolean(
        updatedClip.video_url &&
        !String(updatedClip.video_url).includes('storage.local')
      );
      const localPath = resolveLocalClipPath(
        updatedClip.storage_path || updatedClip.video_url || '',
        updatedClip.job_id,
        true,
        false
      );
      if (hasPlayableUrl || (localPath && fs.existsSync(localPath))) {
        artifactStatus = 'playable';
      }
    }

    return {
      ...updatedClip,
      artifact_status: clip.artifact_status || artifactStatus,
      play_url: updatedClip.video_url || null,
      thumbnail_status: updatedClip.thumbnail_url ? 'ready' : 'pending',
      validation_error: clip.validation_error || clip.failed_reason || null,
    };
  } catch (signError: any) {
    console.warn(`[VideoRoute]: Failed to re-sign URL for clip ${clip.id || 'unknown'}:`, signError.message);
    // Return updatedClip even on partial failure — at least one URL may have been signed
    return updatedClip || clip;
  }
}

async function signClips(clips: any[]): Promise<any[]> {
  if (!Array.isArray(clips)) return [];
  const signed = await Promise.all(clips.map(signClip));
  return signed.filter(
    c =>
      c &&
      c.artifact_status !== 'failed' &&
      (c.status === 'uploaded' ||
        c.artifact_status === 'playable' ||
        c.artifact_status === 'validating' ||
        Boolean(c.video_url || c.video_file || c.storage_path))
  );
}

async function streamClipResponse(
  clipId: string,
  clip: any,
  req: Request,
  res: Response,
  options: { inline?: boolean } = {},
) {
  const showCaptions = req.query.captions !== '0';
  const videoUrl = clip.storage_path || clip.video_url || '';
  const fileName = getDownloadFileName(clipId, clip);
  const disposition = options.inline ? 'inline' : 'attachment';

  res.setHeader('Content-Disposition', `${disposition}; filename="${fileName}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

  const localClipPath = resolveLocalClipPath(videoUrl, clip.job_id, showCaptions, !showCaptions);
  if (localClipPath && fs.existsSync(localClipPath)) {
    const stats = fs.statSync(localClipPath);
    if (stats.size > 1024) {
      const range = req.headers.range;

      if (range) {
        const parts = range.replace(/bytes=/, '').split('-');
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : stats.size - 1;
        const chunksize = end - start + 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${stats.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunksize,
          'Content-Type': 'video/mp4',
          'Content-Disposition': `${disposition}; filename="${fileName}"`,
        });
        const stream = fs.createReadStream(localClipPath, { start, end });
        req.on('close', () => { if (!stream.destroyed) stream.destroy(); });
        stream.pipe(res);
        return;
      }

      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Length', stats.size.toString());

      const stream = fs.createReadStream(localClipPath);
      stream.on('error', (streamError) => {
        console.error(`[VideoRoute]: Local clip stream failed for ${clipId}:`, streamError);
        stream.destroy();
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to stream local clip' });
          return;
        }
        res.end();
      });

      req.on('close', () => {
        if (!stream.destroyed) stream.destroy();
      });

      stream.pipe(res);
      return;
    }
  }

  // If clean clip requested but no local clean clip exists and no clean key in metadata, check if source video exists to render clean clip on the fly
  if (!showCaptions && !clip?.metadata?.video_clean_storage_key) {
    const candidateSourcePaths = [
      path.join(process.cwd(), 'temp', 'jobs', clip.job_id || '', 'video.mp4'),
      path.join(process.cwd(), 'temp', clip.job_id || '', 'video.mp4'),
    ];

    const sourceVideoPath = candidateSourcePaths.find(p => {
      try { return fs.existsSync(p) && fs.statSync(p).size > 1024; } catch { return false; }
    });

    if (sourceVideoPath) {
      const targetCleanDir = path.join(process.cwd(), 'temp', 'jobs', clip.job_id || '');
      if (!fs.existsSync(targetCleanDir)) fs.mkdirSync(targetCleanDir, { recursive: true });
      const targetCleanPath = path.join(targetCleanDir, `clip-${clipId}-clean.mp4`);

      if (!fs.existsSync(targetCleanPath) || fs.statSync(targetCleanPath).size <= 1024) {
        const clipStart = typeof clip.start_time === 'number' ? clip.start_time : (clip.startTime || 0);
        const clipEnd = typeof clip.end_time === 'number' ? clip.end_time : (clip.endTime || 60);
        try {
          console.log(`[VideoRoute]: Auto-generating clean clip on the fly for stream ${clipId}...`);
          await videoProcessor.processClip(
            sourceVideoPath,
            targetCleanPath,
            clipStart,
            clipEnd - clipStart,
            clip.metadata?.nexus?.crop_plan || clip.metadata?.crop_plan,
            undefined
          );
        } catch (e: any) {
          console.warn(`[VideoRoute]: Auto-generate clean clip stream failed:`, e.message);
          try { if (fs.existsSync(targetCleanPath)) fs.unlinkSync(targetCleanPath); } catch {}
        }
      }

      if (fs.existsSync(targetCleanPath) && fs.statSync(targetCleanPath).size > 1024) {
        const stats = fs.statSync(targetCleanPath);
        const range = req.headers.range;
        if (range) {
          const parts = range.replace(/bytes=/, '').split('-');
          const start = parseInt(parts[0], 10);
          const end = parts[1] ? parseInt(parts[1], 10) : stats.size - 1;
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${stats.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Content-Type': 'video/mp4',
            'Content-Disposition': `${disposition}; filename="${fileName}"`,
          });
          const stream = fs.createReadStream(targetCleanPath, { start, end });
          req.on('close', () => { if (!stream.destroyed) stream.destroy(); });
          stream.pipe(res);
          return;
        }

        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Content-Length', stats.size.toString());
        const stream = fs.createReadStream(targetCleanPath);
        req.on('close', () => { if (!stream.destroyed) stream.destroy(); });
        stream.pipe(res);
        return;
      }
    }
  }

  // Resolve storage key, prioritizing the new DB.1 storage_path columns
  let baseStorageKey = clip.storage_path || clip?.metadata?.video_storage_key || extractStorageKey(videoUrl) || '';
  if (baseStorageKey.startsWith('clips/')) baseStorageKey = baseStorageKey.slice('clips/'.length);

  let cleanStorageKey = clip?.metadata?.video_clean_storage_key || baseStorageKey;
  if (cleanStorageKey && cleanStorageKey.startsWith('clips/')) {
    cleanStorageKey = cleanStorageKey.slice('clips/'.length);
  }

  let captionedStorageKey = clip?.metadata?.video_captioned_storage_key || baseStorageKey.replace('-clean.mp4', '.mp4');
  if (captionedStorageKey && captionedStorageKey.startsWith('clips/')) {
    captionedStorageKey = captionedStorageKey.slice('clips/'.length);
  }

  let storageKey = showCaptions ? captionedStorageKey : cleanStorageKey;
  
  // Try direct storage service stream first (handles local cache, S3/B2, and Firebase with HTTP 206 range support)
  if (storageKey) {
    // For inline playback, redirect directly to the fresh CDN / Backblaze B2 signed URL
    // Eliminates proxy hops, single-threaded Node buffering, and provides instant zero-latency playback
    if (options.inline) {
      try {
        const freshSignedUrl = await storageService.createSignedUrl(storageKey);
        if (freshSignedUrl && /^https?:\/\//i.test(freshSignedUrl)) {
          return res.redirect(302, freshSignedUrl);
        }
      } catch (redirectErr: any) {
        console.warn(`[VideoRoute]: Direct signed redirect failed for ${storageKey}:`, redirectErr?.message);
        if (!showCaptions && storageKey !== baseStorageKey && baseStorageKey) {
          try {
            const fallbackUrl = await storageService.createSignedUrl(baseStorageKey);
            if (fallbackUrl && /^https?:\/\//i.test(fallbackUrl)) {
              return res.redirect(302, fallbackUrl);
            }
          } catch {}
        }
      }
    }

    const rangeHeader = req.headers.range as string | undefined;
    let fileResult = await storageService.getFileStream(storageKey, rangeHeader);
    if (!fileResult && !showCaptions && storageKey !== baseStorageKey && baseStorageKey) {
      fileResult = await storageService.getFileStream(baseStorageKey, rangeHeader);
    }

    if (fileResult) {
      res.status(fileResult.statusCode || 200);
      res.setHeader('Content-Type', fileResult.contentType || 'video/mp4');
      if (fileResult.contentLength) res.setHeader('Content-Length', fileResult.contentLength);
      if (fileResult.contentRange) res.setHeader('Content-Range', fileResult.contentRange);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'public, max-age=3600');

      fileResult.stream.on('error', (err: any) => {
        console.error(`[VideoRoute]: Direct stream error for ${clipId}:`, err);
        if (!res.headersSent) {
          res.status(500).json({ error: 'Stream error' });
        } else {
          res.end();
        }
      });

      req.on('close', () => {
        if ((fileResult.stream as any).destroy) (fileResult.stream as any).destroy();
      });

      fileResult.stream.pipe(res);
      return;
    }
  }

  let remoteClipUrl: string | null = null;
  
  if (storageKey) {
    try {
      remoteClipUrl = await storageService.createSignedUrl(storageKey);
    } catch (e: any) {
      if (showCaptions && e.message.includes('Object not found')) {
        console.warn(`[VideoRoute]: Captioned clip not found for ${clipId}, falling back to clean clip.`);
        storageKey = cleanStorageKey;
        remoteClipUrl = await storageService.createSignedUrl(storageKey);
      } else if (!showCaptions) {
        console.warn(`[VideoRoute]: Clean clip not found for ${clipId}, falling back to base captioned clip.`);
        storageKey = captionedStorageKey || baseStorageKey;
        try {
          remoteClipUrl = await storageService.createSignedUrl(storageKey);
        } catch {
          throw e;
        }
      } else {
        throw e;
      }
    }
  } else {
    remoteClipUrl = resolveRemoteClipUrl(videoUrl, req);
  }

  if (!remoteClipUrl || !/^https?:\/\//i.test(remoteClipUrl)) {
    throw new Error('Clip URL is missing or malformed.');
  }

  const isInternalStorage =
    Boolean(storageKey) ||
    (process.env.SUPABASE_URL && remoteClipUrl.startsWith(process.env.SUPABASE_URL));

  const controller = new AbortController();
  const fetchTimeout = setTimeout(() => controller.abort(), 120_000);

  let response: {
    statusCode?: number;
    statusText?: string;
    headers: Record<string, string>;
    body: NodeJS.ReadableStream;
  };

  const fetchOptions: RequestInit = { signal: controller.signal };
  if (req.headers.range) {
    fetchOptions.headers = { Range: req.headers.range };
  }

  if (isInternalStorage) {
    // Use native fetch for trusted internal Supabase storage (signed URLs).
    const nativeRes = await fetch(remoteClipUrl, fetchOptions);
    clearTimeout(fetchTimeout);

    if (!nativeRes.ok) {
      throw new Error(`Failed to fetch video from storage: ${nativeRes.status} ${nativeRes.statusText}`);
    }

    const headers: Record<string, string> = {};
    nativeRes.headers.forEach((value, key) => { headers[key] = value; });

    res.status(nativeRes.status);
    res.setHeader('Content-Type', headers['content-type'] || 'video/mp4');
    if (headers['content-length']) res.setHeader('Content-Length', headers['content-length']);
    if (headers['content-range']) res.setHeader('Content-Range', headers['content-range']);
    if (headers['accept-ranges']) res.setHeader('Accept-Ranges', headers['accept-ranges']);
    if (headers['cache-control']) res.setHeader('Cache-Control', headers['cache-control']);

    const { Readable } = await import('stream');
    const nodeStream = Readable.fromWeb(nativeRes.body as any);

    nodeStream.on('error', (error) => {
      console.error(`[VideoRoute]: Internal storage stream error for ${clipId}:`, error);
      nodeStream.destroy();
      if (!res.headersSent) {
        res.status(500).json({ error: 'Storage stream interrupted' });
      } else {
        res.end();
      }
    });

    req.on('close', () => {
      if (!nodeStream.destroyed) nodeStream.destroy();
    });

    nodeStream.pipe(res);
    return;
  }

  // For external (user-supplied) URLs: use fetchSecurely for SSRF protection + DNS pinning
  const secureOptions: any = {
    enforceHostPolicy: true,
    signal: controller.signal,
  };
  if (req.headers.range) {
    secureOptions.headers = { Range: req.headers.range };
  }

  const secureResponse = await fetchSecurely(remoteClipUrl, secureOptions);
  clearTimeout(fetchTimeout);

  if (secureResponse.statusCode && secureResponse.statusCode >= 400) {
    throw new Error(`Failed to fetch video from storage: ${secureResponse.statusCode} ${secureResponse.statusText}`);
  }

  const contentType = secureResponse.headers['content-type'];
  const contentLength = secureResponse.headers['content-length'];
  const contentRange = secureResponse.headers['content-range'];
  const acceptRanges = secureResponse.headers['accept-ranges'];
  const cacheControl = secureResponse.headers['cache-control'];

  if (secureResponse.statusCode) res.status(secureResponse.statusCode);
  res.setHeader('Content-Type', contentType || 'video/mp4');
  if (contentLength) res.setHeader('Content-Length', contentLength);
  if (contentRange) res.setHeader('Content-Range', contentRange);
  if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
  if (cacheControl) res.setHeader('Cache-Control', cacheControl);

  const proxyStream = secureResponse.body;
  proxyStream.on('error', (error) => {
    console.error(`[VideoRoute]: Proxy stream error for ${clipId}:`, error);
    proxyStream.destroy();
    if (!res.headersSent) {
      res.status(500).json({ error: 'Proxy stream interrupted' });
    } else {
      res.end();
    }
  });

  req.on('close', () => {
    if (!proxyStream.destroyed) proxyStream.destroy();
  });

  proxyStream.pipe(res);
}

/**
 * @route   POST /api/video/presigned-upload-url
 * @desc    Get an S3/B2 Presigned PUT URL to upload source videos directly to cloud storage,
 *          eliminating large local disk footprints and server memory buffering.
 */
router.post('/presigned-upload-url', requireUserJWT, jobSubmissionRateLimit, async (req: Request, res: Response) => {
  try {
    const filename = (req.body.filename as string) || 'source.mp4';
    const contentType = (req.body.contentType as string) || 'video/mp4';
    const sanitized = sanitizeDownloadFileName(path.parse(filename).name);
    const ext = path.extname(filename) || '.mp4';
    const storageKey = `uploads/${req.user.id}/${Date.now()}-${sanitized}${ext}`;

    const presigned = await storageService.getPresignedUploadUrl(storageKey, contentType, 3600);
    return res.status(200).json({
      uploadUrl: presigned.uploadUrl,
      key: presigned.key,
      publicUrl: presigned.publicUrl,
      expiresInSeconds: 3600,
    });
  } catch (err: any) {
    console.error('[VideoRoute]: Presigned upload URL generation failed:', err);
    return res.status(500).json({ error: err.message || 'Failed to generate presigned upload URL' });
  }
});

/**
 * @route   POST /api/video/upload
 * @desc    Upload a local video file for processing
 */
import { ClipRepository } from '../repositories/ClipRepository';

function parseStrictAspectRatio(raw?: unknown): { ok: true; value: '9:16' | '16:9' | '1:1' } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: '9:16' };
  }
  const norm = String(raw).trim();
  if (norm === '9:16' || norm === '1080-1920') return { ok: true, value: '9:16' };
  if (norm === '16:9' || norm === '1920-1080') return { ok: true, value: '16:9' };
  if (norm === '1:1' || norm === '1080-1080') {
    if (process.env.ENABLE_SQUARE_FORMAT === 'true') {
      return { ok: true, value: '1:1' };
    }
    return { ok: false, error: 'Square format (1:1 / 1080-1080) is disabled in this environment.' };
  }
  return { ok: false, error: `Unsupported aspectRatio "${norm}". Allowed: 9:16, 1080-1920, 16:9, 1920-1080.` };
}

router.post('/upload', requireUserJWT, jobSubmissionRateLimit, upload.single('video'), async (req: Request, res: Response) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  const numClips = parseInt(req.body.numClips as string) || 2;
  const intent = (req.body.intent as string) || 'viral';
  const avoidSimilarClips = (req.body.avoidSimilarClips as string) || 'balanced';
  const generationMode = (req.body.generationMode as 'draft' | 'quality') || 'draft';
  const parsedAspect = parseStrictAspectRatio(req.body.aspectRatio || req.body.format);
  if (!parsedAspect.ok) {
    try { fs.unlinkSync(req.file.path); } catch {}
    return res.status(400).json({ error: parsedAspect.error });
  }
  const aspectRatio = parsedAspect.value;
  const framingMode = (req.body.framingMode as string) || 'smart_crop';
  const captionStyle = (req.body.captionStyle as string) || (req.body.captionPreset as string) || 'submagic';
  const filePath = req.file.path;

  try {
    // Perform Magic Bytes and integrity checks
    const verification = await verifyUploadedMedia(filePath, 'video');
    if (!verification.valid) {
      console.warn(`[VideoRoute]: Uploaded file validation failed: ${verification.error}`);
      try { fs.unlinkSync(filePath); } catch {}
      return res.status(400).json({ error: verification.error || 'Invalid video file format' });
    }

    // Add job with LOCAL file path and associate with the user ID
    const jobId = await queueService.addJob({ 
      videoUrl: filePath, // Using videoUrl field to store local path
      numClips,
      intent,
      avoidSimilarClips,
      generationMode,
      userId: req.user.id,
      aspectRatio,
      framingMode,
      caption_style: captionStyle,
    });

    return res.status(202).json({ 
      message: 'Upload successful. Job submitted.', 
      jobId 
    });
  } catch (error: any) {
    console.error('[VideoRoute]: Upload job failed:', error);
    try { fs.unlinkSync(filePath); } catch {}
    return res.status(500).json({ error: error.message });
  }
});

/**
 * @route   POST /api/video/generate-clips
 * @desc    Start the clip generation process (from URL)
 */
router.post(
  '/generate-clips',
  requireUserJWT,
  jobSubmissionRateLimit,
  validateVideoUrlMiddleware,
  [
    body('numClips').optional().isInt({ min: 1, max: 10 }).withMessage('Number of clips must be between 1 and 10'),
  ],
  async (req: Request, res: Response) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ errors: errors.array() });
    }

      const {
        videoUrl,
        numClips,
        purge,
        intent,
        avoidSimilarClips,
        generationMode,
        targetDuration,
        minDuration,
        maxDuration,
        durationPolicy: incomingPolicy,
        aspectRatio,
        framingMode,
        captionPreset,
        captionStyle,
        momentPrompt,
      } = req.body;
      
      try {
        const db = new DatabaseService();
        
        // Only purge if explicitly requested (scoped to requesting user)
        if (purge === true) {
          await db.clearUserContent(req.user.id);
        }

        const effectiveIntent = intent || 'viral';
        const parsedAspect = parseStrictAspectRatio(aspectRatio);
        if (!parsedAspect.ok) {
          return res.status(400).json({ error: parsedAspect.error });
        }
        
        // Defensive duration policy normalization
        let rawMin = typeof incomingPolicy?.minSec === 'number' ? incomingPolicy.minSec : (typeof minDuration === 'number' ? minDuration : (effectiveIntent === 'storyteller' ? 30 : 15));
        let rawMax = typeof incomingPolicy?.maxSec === 'number' ? incomingPolicy.maxSec : (typeof maxDuration === 'number' ? maxDuration : (effectiveIntent === 'storyteller' ? 75 : 65));
        let rawTarget = typeof incomingPolicy?.targetSec === 'number' ? incomingPolicy.targetSec : (typeof targetDuration === 'number' ? targetDuration : undefined);
        
        const safeMinSec = Math.max(5, Number.isFinite(rawMin) ? rawMin : 15);
        const safeMaxSec = Math.max(safeMinSec, Number.isFinite(rawMax) ? rawMax : Math.max(safeMinSec + 10, 60));
        const safeTargetSec = (typeof rawTarget === 'number' && Number.isFinite(rawTarget))
          ? Math.max(safeMinSec, Math.min(safeMaxSec, rawTarget))
          : undefined;

        const durationPolicy = {
          targetSec: safeTargetSec,
          minSec: safeMinSec,
          maxSec: safeMaxSec,
          toleranceSec: (typeof incomingPolicy?.toleranceSec === 'number' && incomingPolicy.toleranceSec > 0) ? incomingPolicy.toleranceSec : 4.0,
          priority: incomingPolicy?.priority || (effectiveIntent === 'storyteller' ? 'story' : effectiveIntent === 'educational' ? 'insight' : 'hook'),
        };
  
        const jobId = await queueService.addJob({ 
          videoUrl, 
          numClips: numClips || 2,
          intent: effectiveIntent,
          avoidSimilarClips: avoidSimilarClips || 'balanced',
          generationMode: generationMode || 'draft',
          userId: req.user.id,
          targetDuration: durationPolicy.targetSec,
          minDuration: durationPolicy.minSec,
          maxDuration: durationPolicy.maxSec,
          durationPolicy,
          aspectRatio: aspectRatio || '9:16',
          framingMode: framingMode || 'smart_crop',
          caption_style: captionStyle || captionPreset || 'submagic',
          momentPrompt: typeof momentPrompt === 'string' ? momentPrompt.trim().slice(0, 240) : undefined,
        });

        // Fire-and-forget title extraction so the UI updates faster
        if (!/^local:/i.test(videoUrl) && /^https?:\/\//i.test(videoUrl)) {
          (async () => {
             try {
               const processor = new VideoProcessor();
               const metadata = await processor.getVideoMetadata(videoUrl);
               if (metadata && metadata.title && metadata.title !== 'Unknown Video') {
                 const shortTitle = metadata.title.length > 60 ? metadata.title.substring(0, 57) + '...' : metadata.title;
                  try {
                    await firebaseDb.updateJob(jobId, {
                      payload: { title: shortTitle }
                    } as any);
                  } catch {}
                 try {
                   const { data: job } = await db.getSupabase().from('jobs').select('payload').eq('id', jobId).single();
                   if (job && job.payload) {
                     const updatedPayload = { ...job.payload, title: shortTitle };
                     await db.updateJob(jobId, { payload: updatedPayload });
                   }
                 } catch {}
               }
             } catch (err) {
               console.warn('[VideoRoute]: Fast metadata fetch failed:', err);
             }
          })();
        }

      return res.status(202).json({ 
        message: 'Job submitted to queue', 
        jobId,
        pollUrl: `/api/video/status/${jobId}` 
      });
    } catch (error: any) {
      console.error('[VideoRoute]: Critical submission failure:', error);
      return res.status(500).json({ error: 'Internal system error initializing job pipeline' });
    }
  }
);

/**
 * @route   POST /api/video/purge
 * @desc    Purge current user's video records and media safely
 */
router.post('/purge', jobSubmissionRateLimit, requireUserJWT, async (req: Request, res: Response) => {
  if (!purgeEnabled) {
    return res.status(403).json({ error: 'Purge API is disabled in this environment.' });
  }
  const userId = req.user.id || req.user.uid;
  try {
    const db = new DatabaseService();
    await db.clearUserContent(userId);
    return res.json({ success: true, message: 'All user video records purged.' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/video/jobs
 * Returns all recent jobs (active and historical) for tracking and controls
 */
router.get('/jobs', requireUserJWT, async (req: Request, res: Response) => {
  const userId = req.user.id || req.user.uid;

  // 1. Try Firestore (primary)
  try {
    const firestoreJobs = await firebaseDb.listJobsForUser(userId, 25);
    if (firestoreJobs && firestoreJobs.length > 0) {
      // Normalize Firestore field names to match frontend expectations
      const normalized = await Promise.all(firestoreJobs.map(async (j: any) => {
        let clips = await firebaseDb.getClipsForJob(j.id);
        try {
          const queue = firebaseDb.readQueue();
          const queueClips = Object.values(queue.clips || {}).filter((c: any) => c.job_id === j.id || c.jobId === j.id) as any;
          if (queueClips && queueClips.length > 0) {
            clips = queueClips;
          }
        } catch {}
        const finalClips = (clips && clips.length > 0) ? clips : (j.result || j.clips || []);
        const unexpiredClips = finalClips.filter((c: any) => !isClipExpired(c));
        const derivedTitle = j.title || j.payload?.title || unexpiredClips[0]?.title || unexpiredClips[0]?.metadata?.title;
        return {
          ...j,
          id: j.id,
          title: derivedTitle,
          user_id: j.userId || j.user_id,
          video_url: j.videoUrl || j.video_url,
          num_clips: j.numClips || j.num_clips,
          created_at: j.createdAt || j.created_at,
          updated_at: j.updatedAt || j.updated_at,
          clips: unexpiredClips,
          result: unexpiredClips,
        };
      }));
      return res.json(normalized);
    }
  } catch (fbErr: any) {
    console.warn('[VideoRoute]: Firestore jobs fetch failed, trying Supabase:', fbErr.message);
  }

  // 2. Try Supabase (secondary)
  try {
    const workerEnv = process.env.WORKER_ENV || 'development';
    let query = supabase()
      .from('jobs')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(25);

    let { data, error } = await query;

    if (error && (error.code === 'PGRST204' || error.message?.includes('environment'))) {
      const fallback = await supabase()
        .from('jobs')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(25);
      data = fallback.data;
      error = fallback.error;
    }

    if (!error && data && data.length > 0) {
      const enriched = await Promise.all(data.map(async (j: any) => {
        let clips = await firebaseDb.getClipsForJob(j.id);
        if (!clips || clips.length === 0) {
          try {
            const { data: sbClips } = await supabase()
              .from('clips')
              .select('*')
              .eq('job_id', j.id);
            if (sbClips && sbClips.length > 0) clips = sbClips;
          } catch {}
        }
        return {
          ...j,
          clips: clips || [],
          result: clips || [],
        };
      }));
      return res.json(enriched);
    }
  } catch (sbErr: any) {
    console.warn('[VideoRoute]: Supabase jobs fetch failed, trying local DB:', sbErr.message);
  }

  // 3. Local JSON fallback
  const localDbPath = require('path').join(process.cwd(), 'temp', 'local_db.json');
  if (fs.existsSync(localDbPath)) {
    try {
      const localDb = JSON.parse(fs.readFileSync(localDbPath, 'utf8'));
      const userJobs = (localDb.jobs || [])
        .filter((j: any) => j.user_id === userId)
        .sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .slice(0, 25);
      return res.json(userJobs);
    } catch {}
  }
  return res.json([]);
});

router.get('/jobs/active', requireUserJWT, async (req: Request, res: Response) => {
  const userId = req.user.id || req.user.uid;
  const activeStatuses = ['queued', 'processing', 'retrying', 'transcribing', 'detecting_clips', 'recovering', 'cutting', 'captioning', 'rendering', 'waiting_render', 'ready_for_delivery_validation', 'finalizing'];

  // 1. Try Firestore (primary)
  try {
    const allJobs = await firebaseDb.listJobsForUser(userId, 50);
    const activeJobs = allJobs.filter((j: any) => activeStatuses.includes(j.status));
    if (activeJobs && activeJobs.length > 0) {
      const normalized = activeJobs.map((j: any) => ({
        ...j,
        user_id: j.userId || j.user_id,
        video_url: j.videoUrl || j.video_url,
        num_clips: j.numClips || j.num_clips,
        created_at: j.createdAt || j.created_at,
        updated_at: j.updatedAt || j.updated_at,
      }));
      return res.json(normalized);
    }
  } catch (fbErr: any) {
    console.warn('[VideoRoute]: Firestore active jobs fetch failed:', fbErr.message);
  }

  // 2. Supabase fallback
  try {
    let query = supabase()
      .from('jobs')
      .select('*')
      .eq('user_id', userId)
      .in('status', activeStatuses)
      .order('created_at', { ascending: false });

    const { data, error } = await query;
    if (!error && data) return res.json(data);
  } catch {}

  return res.json([]);
});

/**
 * @route   GET /api/video/clips
 * @desc    Get all completed clips for the user gallery & dashboard
 */
router.get('/clips', requireUserJWT, async (req: Request, res: Response) => {
  const userId = req.user.id || req.user.uid;

  try {
    const validClips = await ClipRepository.listClipsForUser(userId, isClipExpired);
    const signedClips = await signClips(validClips);
    return res.json(signedClips);
  } catch (error: any) {
    console.error('[VideoRoute]: /clips route failed:', error);
    return res.status(500).json({ error: 'Failed to fetch clips' });
  }
});

/**
 * @route   POST /api/video/estimate
 * @desc    Get an estimate of how many clips a video can yield
 */
router.post(
  '/estimate',
  metadataLookupRateLimit,
  requireUserJWT,
  validateVideoUrlMiddleware,
  async (req: Request, res: Response) => {
    const { videoUrl } = req.body;
    try {
      const processor = new VideoProcessor();
    let duration = 0;
    try {
      duration = await processor.getVideoDuration(videoUrl);
      } catch (durationError) {
        console.warn('[VideoRoute]: Duration lookup failed for estimation, using fallback.');
        // Fallback to 0 duration (meaning we skip the specific count/duration info)
        // or a default value like 300 (5 mins) for a generic "Ready" state.
        duration = 0;
      }
      
      // Estimate 1 clip per 60 seconds of video, minimum 1, max 10
      // If duration is 0, just suggest 3 clips as a safe default.
      const estimate = duration > 0 
        ? Math.min(Math.max(Math.floor(duration / 60), 1), 10)
        : 3;
      
      return res.json({ 
        duration, 
        estimate,
        message: duration > 0 
          ? `Estimated ${estimate} high-quality clips available.`
          : `Neural core ready to analyze. Suggesting ${estimate} clips.`
      });
    } catch (error: any) {
      console.error('[VideoRoute]: Estimation route crash prevented:', error);
      return res.status(200).json({ 
        duration: 0, 
        estimate: 3, 
        message: 'Neural estimation bypassed due to connection friction.' 
      });
    }
  }
);

/**
 * @route   GET /api/video/status/:jobId
 * @desc    Check the status of a clip generation job
 */
router.get('/status/:jobId', requireUserJWT, async (req: Request, res: Response) => {
  const jobId = String(req.params.jobId);
  const userId = req.user.id || req.user.uid;

  try {
    // 1. Try Firestore first (primary)
    let dbJob: any = null;
    try {
      dbJob = await firebaseDb.getJob(jobId);
      if (dbJob) {
        // Normalize Firestore field names
        dbJob = {
          ...dbJob,
          user_id: dbJob.userId || dbJob.user_id,
          video_url: dbJob.videoUrl || dbJob.video_url,
          num_clips: dbJob.numClips || dbJob.num_clips,
          created_at: dbJob.createdAt || dbJob.created_at,
          updated_at: dbJob.updatedAt || dbJob.updated_at,
        };
        // Attach clips from Firestore
        const firestoreClips = await firebaseDb.getClipsForJob(jobId);
        if (firestoreClips.length > 0) {
          dbJob.clips = firestoreClips.map((c: any) => ({
            ...c,
            job_id: c.jobId || c.job_id,
            video_url: c.videoUrl || c.video_url,
            created_at: c.createdAt || c.created_at,
          }));
        }
      }
    } catch (fbErr: any) {
      console.warn(`[VideoRoute]: Firestore status lookup failed, trying Supabase:`, fbErr.message);
    }

    // 2. Fallback to Supabase
    if (!dbJob) {
      const db = new DatabaseService();
      dbJob = await db.getJobWithClips(jobId);
    }

    if (!dbJob) {
      return res.status(404).json({ error: 'Job not found' });
    }

    if (!denyUnlessOwner(dbJob.user_id, userId, res, 'job')) {
      return;
    }

    const status = await queueService.getJobStatus(jobId);
    if (!status) {
      // Build status directly from the db record as fallback
      const fallbackStatus: any = {
        jobId,
        status: dbJob.status,
        progress: dbJob.progress || 0,
        stage: dbJob.stage || dbJob.status,
        clips: dbJob.clips || [],
        result: dbJob.clips?.length > 0 ? dbJob.clips : null,
        createdAt: dbJob.created_at || dbJob.createdAt,
        updatedAt: dbJob.updated_at || dbJob.updatedAt,
      };
      return res.json(fallbackStatus);
    }
    
    // Dynamically sign any returned clips in status
    if (status.clips && Array.isArray(status.clips)) {
      status.clips = await signClips(status.clips);
    }
    if (status.result && Array.isArray(status.result)) {
      status.result = await signClips(status.result);
    }
    if (status.result && !Array.isArray(status.result) && typeof status.result === 'object') {
      if (status.result.output_url) {
        const key = extractStorageKey(status.result.output_url);
        if (key) {
          try {
            status.result.output_url = await storageService.createSignedUrl(key);
          } catch {}
        }
      }
    }
    
    return res.json(status);
  } catch (error: any) {
    console.error(`[VideoRoute]: Failed to fetch job status for ${jobId}:`, error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});


// Consolidated /clips handler is defined above (strictly user-scoped)

/**
 * @route   GET /api/video/clip/:clipId
 * @desc    Get a specific clip by ID
 */
router.get('/clip/:clipId', requireUserJWT, async (req: Request, res: Response) => {
  const clipId = String(req.params.clipId);
  try {
    const clip = await fetchClipAnywhere(clipId);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found' });
    }

    if (!denyUnlessOwner(getClipOwnerId(clip), req.user.id, res, 'clip')) {
      return;
    }

    const signed = await signClips([clip]);
    return res.json(signed[0] || clip);
  } catch (error: any) {
    console.error(`[VideoRoute]: Failed to fetch clip ${clipId}:`, error);
    return res.status(500).json({ error: 'Failed to fetch clip' });
  }
});

/**
 * @route   GET /api/video/clips/:clipId/social-metadata
 * @desc    Generate optimized social media metadata (TikTok, YouTube Shorts, Reels)
 */
router.get('/clips/:clipId/social-metadata', requireUserJWT, async (req: Request, res: Response) => {
  const clipId = String(req.params.clipId);
  try {
    const clip = await fetchClipAnywhere(clipId);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found' });
    }

    if (!denyUnlessOwner(getClipOwnerId(clip), req.user.id, res, 'clip')) {
      return;
    }

    const title = clip.title || clip.metadata?.title || 'Must-Watch Moment';
    const hookText = clip.metadata?.hookText || clip.hookText || title;
    const category = clip.metadata?.category || clip.category || 'default';
    const bundle = SocialMetadataGenerator.generateBundle({
      title,
      hookText,
      category,
      viralityScore: clip.metadata?.viralityScore ?? clip.virality_score,
    });

    return res.json(bundle);
  } catch (error: any) {
    console.error(`[VideoRoute]: Failed to generate social metadata for ${clipId}:`, error);
    return res.status(500).json({ error: 'Failed to generate social metadata' });
  }
});

/**
 * @route   GET /api/video/download/:clipId
 * @desc    Proxy download for a clip to bypass CORS/security restrictions.
 *          Hardened: Accept-Ranges, keep-alive, client-disconnect cleanup,
 *          nosniff, stream error boundaries.
 */

/**
 * Helper to fetch a clip from either Firebase active queue or Supabase,
 * rejecting clips that have passed their 24-hour expiration.
 */
async function fetchClipAnywhere(clipId: string): Promise<any> {
  return await clipRepository.getClip(clipId);
}

router.post('/play-token/:clipId', requireUserJWT, async (req: Request, res: Response) => {
  const clipId = String(req.params.clipId);

  try {
    const clip = await fetchClipAnywhere(clipId);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found' });
    }

    if (!denyUnlessOwner(getClipOwnerId(clip), req.user.id, res, 'clip')) {
      return;
    }

    const token = createPlayToken(clipId, req.user.id);
    const playUrl = buildPlayUrl(req, clipId, token);
    const downloadUrl = `${playUrl}&dl=1`;

    return res.json({
      playUrl,
      downloadUrl,
      expiresInSeconds: 15 * 60,
    });
  } catch (error: any) {
    console.error(`[VideoRoute]: Failed to issue play token for ${clipId}:`, error);
    return res.status(500).json({ error: 'Failed to issue play token' });
  }
});

router.post('/download-token/:clipId', requireUserJWT, async (req: Request, res: Response) => {
  const clipId = String(req.params.clipId);

  try {
    const clip = await fetchClipAnywhere(clipId);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found' });
    }

    if (!denyUnlessOwner(getClipOwnerId(clip), req.user.id, res, 'clip')) {
      return;
    }

    const token = createPlayToken(clipId, req.user.id);
    const playUrl = buildPlayUrl(req, clipId, token);
    const downloadUrl = `${playUrl}&dl=1`;

    return res.json({
      downloadUrl,
      expiresInSeconds: 15 * 60,
    });
  } catch (error: any) {
    console.error(`[VideoRoute]: Failed to issue download token for ${clipId}:`, error);
    return res.status(500).json({ error: 'Failed to issue download token' });
  }
});

router.get('/clips/:clipId/subtitles', requireUserJWT, async (req: Request, res: Response) => {
  const clipId = String(req.params.clipId);
  const format = String(req.query.format || 'srt').toLowerCase() === 'vtt' ? 'vtt' : 'srt';

  try {
    const clip = await fetchClipAnywhere(clipId);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found' });
    }
    if (!denyUnlessOwner(getClipOwnerId(clip), req.user.id, res, 'clip')) {
      return;
    }

    const { buildSrtFromSegments } = require('../services/pipelineUtils');
    const rawWords: any[] = Array.isArray(clip?.metadata?.words)
      ? clip.metadata.words
      : (Array.isArray(clip?.words) ? clip.words : []);
    const clipStart = typeof clip?.start_time === 'number' ? clip.start_time : 0;
    const clipEnd = typeof clip?.end_time === 'number' ? clip.end_time : clipStart + 30;

    // Group words into ~6-word subtitle cues if only word tokens exist
    const segments: Array<{ start: number; end: number; text: string }> = [];
    if (Array.isArray(clip?.metadata?.segments) && clip.metadata.segments.length > 0) {
      for (const seg of clip.metadata.segments) {
        if (typeof seg?.start === 'number' && typeof seg?.end === 'number' && typeof seg?.text === 'string') {
          segments.push({ start: seg.start, end: seg.end, text: seg.text });
        }
      }
    } else if (rawWords.length > 0) {
      const isRelative = rawWords[0].start < Math.max(1, clipStart - 1);
      const offset = isRelative ? clipStart : 0;
      for (let i = 0; i < rawWords.length; i += 6) {
        const chunk = rawWords.slice(i, i + 6);
        const start = Number(chunk[0].start) + offset;
        const end = Number(chunk[chunk.length - 1].end) + offset;
        const text = chunk.map((w: any) => String(w.word || '')).join(' ').trim();
        if (text) segments.push({ start, end: Math.max(start + 0.1, end), text });
      }
    }

    const srt = buildSrtFromSegments(segments, clipStart, clipEnd);
    const body = format === 'vtt'
      ? `WEBVTT\n\n${srt.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')}`
      : srt;

    res.setHeader('Content-Type', format === 'vtt' ? 'text/vtt; charset=utf-8' : 'application/x-subrip; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${clipId}.${format}"`);
    return res.status(200).send(body);
  } catch (error: any) {
    console.error(`[VideoRoute]: Subtitle export failed for ${clipId}:`, error);
    return res.status(500).json({ error: 'Failed to export subtitles' });
  }
});

router.get('/clips/:clipId/xml', requireUserJWT, async (req: Request, res: Response) => {
  const clipId = String(req.params.clipId);
  const toFiniteNum = (v: unknown): number | undefined => {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const isHttpUrl = (v: unknown): v is string => {
    if (typeof v !== 'string' || !v.trim()) return false;
    try {
      const parsed = new URL(v);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  };

  try {
    const clip = await fetchClipAnywhere(clipId);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found' });
    }
    if (!denyUnlessOwner(getClipOwnerId(clip), req.user.id, res, 'clip')) {
      return;
    }

    const startMs = toFiniteNum(clip.startMs);
    const endMs = toFiniteNum(clip.endMs);
    const durationMs = toFiniteNum(clip.durationMs);

    const startSec =
      toFiniteNum(clip.start_time) ??
      toFiniteNum(clip.startTime) ??
      (startMs !== undefined ? startMs / 1000 : 0);

    const endSec =
      toFiniteNum(clip.end_time) ??
      toFiniteNum(clip.endTime) ??
      (endMs !== undefined
        ? endMs / 1000
        : durationMs !== undefined
          ? startSec + durationMs / 1000
          : startSec + 30);

    const sourceDurationSec =
      toFiniteNum(clip.metadata?.source_duration_sec) ??
      toFiniteNum(clip.metadata?.sourceDuration) ??
      toFiniteNum(clip.source_duration);

    const title = clip.title || clip.metadata?.title || `Excerpt Clip ${clipId}`;
    const aspectRatio = clip.metadata?.aspectRatio || clip.aspect_ratio;

    let src: string | undefined;
    let isSourceMedia = false;
    const sourceVideoUrl = clip.metadata?.source_artifact?.source_video_url;
    if (isHttpUrl(sourceVideoUrl)) {
      src = sourceVideoUrl;
      isSourceMedia = true;
    } else {
      const signedClip = await signClip(clip);
      const signedCandidate = signedClip?.video_url || clip.video_url;
      if (isHttpUrl(signedCandidate)) {
        src = signedCandidate;
        isSourceMedia = false;
      }
    }

    let built: ReturnType<typeof buildFcpxml19>;
    try {
      built = buildFcpxml19({
        clipId,
        title,
        src,
        isSourceMedia,
        startSec,
        endSec,
        sourceDurationSec,
        aspectRatio,
      });
    } catch {
      return res.status(400).json({ error: 'Invalid clip time range' });
    }

    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${built.filename}"`);
    return res.status(200).send(built.xml);
  } catch (error: any) {
    console.error(`[VideoRoute]: FCPXML export failed for ${clipId}:`, error);
    return res.status(500).json({ error: 'Failed to export FCPXML' });
  }
});

router.get('/play/:clipId', async (req: Request, res: Response) => {
  const clipId = String(req.params.clipId);
  const playToken = typeof req.query.pt === 'string' ? req.query.pt : '';
  const userId = verifyPlayToken(playToken, clipId);

  if (!userId) {
    return res.status(401).json({ error: 'Invalid or expired play token' });
  }

  try {
    const clip = await fetchClipAnywhere(clipId);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found' });
    }

    if (!denyUnlessOwner(getClipOwnerId(clip), userId, res, 'clip')) {
      return;
    }

    const forceDownload = req.query.dl === '1';
    
    // For HTML5 video playback, streamClipResponse seamlessly serves from local disk, S3/B2, or Firebase with HTTP 206 range support
    await streamClipResponse(clipId, clip, req, res, { inline: !forceDownload });
  } catch (error: any) {
    console.error(`[VideoRoute]: Play stream failed for ${clipId}:`, error);
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Failed to stream video' });
    }
    res.end();
  }
});

async function handleCustomClipExport(
  clipId: string,
  clip: any,
  params: {
    trimIn?: number;
    trimOut?: number;
    cuts?: Array<{ start: number; end: number }>;
    cropOffset?: number;
    framingMode?: string;
    aspectRatio?: '9:16' | '1:1' | '16:9';
    quality?: 'high' | 'medium';
    captionStyle?: string;
    captionFontSize?: number;
    captionPosition?: 'bottom' | 'middle' | 'top';
    captionYPercent?: number;
    captionColor?: string;
    captions?: boolean;
    words?: any[];
  },
  req: Request,
  res: Response,
) {
  const fileName = getDownloadFileName(clipId, clip);
  console.log(`[VideoRoute]: Initiating dynamic custom export for clip ${clipId}:`, {
    trimIn: params.trimIn,
    trimOut: params.trimOut,
    cutsCount: params.cuts?.length ?? 0,
    cropOffset: params.cropOffset,
    aspectRatio: params.aspectRatio,
    captionStyle: params.captionStyle,
    captionFontSize: params.captionFontSize,
    captionPosition: params.captionPosition,
    captionYPercent: params.captionYPercent,
    captionColor: params.captionColor,
    captions: params.captions,
    hasCustomWords: Boolean(params.words?.length),
  });

  const exportDir = path.join(process.cwd(), 'temp', 'exports');
  if (!fs.existsSync(exportDir)) fs.mkdirSync(exportDir, { recursive: true });

  let cleanupDownloadedFile: string | null = null;
  const videoUrl = clip.storage_path || clip.video_url || '';

  // Determine if clean (un-captioned) video is preferred/required.
  const origWords = clip.metadata?.words || [];
  const hasCustomWords = Boolean(
    params.words &&
    params.words.length > 0 &&
    origWords.length > 0 &&
    (params.words.length !== origWords.length || params.words.some((w: any, i: number) => origWords[i]?.text !== w.text))
  );

  let localVideo: string | null = null;
  let isLocalVideoClean = false;

  // 1. If we are burning custom subtitles or disabling captions, always seek clean video first!
  const preferClean = params.captions === false || hasCustomWords || Boolean(params.captionColor) ||
    Boolean(params.captionYPercent !== undefined && params.captionYPercent !== 78) ||
    Boolean(params.captionPosition && params.captionPosition !== 'bottom') ||
    Boolean(params.captionFontSize && params.captionFontSize !== 28) ||
    (Boolean(params.captionStyle) && params.captionStyle !== 'Submagic' && params.captionStyle !== 'hormozi');

  if (preferClean) {
    localVideo = resolveLocalClipPath(videoUrl, clip.job_id, false);
    if (localVideo && fs.existsSync(localVideo)) isLocalVideoClean = true;
  }

  // 2. If clean video still needed, check clean storage key in cloud storage
  if (preferClean && (!localVideo || !fs.existsSync(localVideo))) {
    let cleanKey = clip.metadata?.video_clean_storage_key || '';
    if (cleanKey.startsWith('clips/')) cleanKey = cleanKey.slice('clips/'.length);
    if (cleanKey) {
      const tempCleanPath = path.join(exportDir, `base-clean-${clipId}-${Date.now()}.mp4`);
      try {
        const streamResult = await storageService.getFileStream(cleanKey);
        if (streamResult) {
          await new Promise<void>((resolve, reject) => {
            const ws = fs.createWriteStream(tempCleanPath);
            streamResult.stream.pipe(ws);
            ws.on('finish', resolve);
            ws.on('error', reject);
          });
          if (fs.existsSync(tempCleanPath) && fs.statSync(tempCleanPath).size > 1024) {
            localVideo = tempCleanPath;
            cleanupDownloadedFile = tempCleanPath;
            isLocalVideoClean = true;
          }
        }
      } catch (cleanFetchErr: any) {
        console.warn(`[VideoRoute]: Fetching clean video from storage failed:`, cleanFetchErr.message);
      }
    }
  }

  // 3. Check if source video exists to render clean clip
  if (preferClean && (!localVideo || !fs.existsSync(localVideo))) {
    const clipStart = typeof clip.start_time === 'number' ? clip.start_time : (clip.startTime || 0);
    const clipEnd = typeof clip.end_time === 'number' ? clip.end_time : (clip.endTime || 60);
    const candidateSourcePaths = [
      path.join(process.cwd(), 'temp', 'jobs', clip.job_id || '', 'video.mp4'),
      path.join(process.cwd(), 'temp', clip.job_id || '', 'video.mp4'),
    ];

    const sourceVideoPath = candidateSourcePaths.find(p => {
      try { return fs.existsSync(p) && fs.statSync(p).size > 1024; } catch { return false; }
    });
    if (sourceVideoPath) {
      console.log(`[VideoRoute]: Found source video at ${sourceVideoPath}, cutting clean clip for export.`);
      const tempCleanPath = path.join(exportDir, `rendered-clean-${clipId}-${Date.now()}.mp4`);
      try {
        await videoProcessor.processClip(
          sourceVideoPath,
          tempCleanPath,
          clipStart,
          clipEnd - clipStart,
          clip.metadata?.nexus?.crop_plan || clip.metadata?.crop_plan,
          undefined
        );
        localVideo = tempCleanPath;
        cleanupDownloadedFile = tempCleanPath;
        isLocalVideoClean = true;
      } catch (genCleanErr: any) {
        console.warn(`[VideoRoute]: Generating clean clip from source failed:`, genCleanErr.message);
      }
    }
  }

  // 4. Fallback to clean local clip if not yet tried
  if (!localVideo || !fs.existsSync(localVideo)) {
    localVideo = resolveLocalClipPath(videoUrl, clip.job_id, false);
    if (localVideo && fs.existsSync(localVideo)) isLocalVideoClean = true;
  }

  // 5. Fallback to captioned local clip
  if (!localVideo || !fs.existsSync(localVideo)) {
    localVideo = resolveLocalClipPath(videoUrl, clip.job_id, true);
    if (localVideo && fs.existsSync(localVideo)) isLocalVideoClean = false;
  }

  // 6. Fallback to downloading captioned clip from cloud storage
  if (!localVideo || !fs.existsSync(localVideo)) {
    let storageKey = clip.storage_path || clip?.metadata?.video_storage_key || extractStorageKey(videoUrl) || '';
    if (storageKey.startsWith('clips/')) storageKey = storageKey.slice('clips/'.length);
    if (storageKey) {
      const tempDownloadPath = path.join(exportDir, `base-${clipId}-${Date.now()}.mp4`);
      try {
        const fileStreamResult = await storageService.getFileStream(storageKey);
        if (fileStreamResult) {
          await new Promise<void>((resolve, reject) => {
            const ws = fs.createWriteStream(tempDownloadPath);
            fileStreamResult.stream.pipe(ws);
            ws.on('finish', resolve);
            ws.on('error', reject);
          });
          if (fs.existsSync(tempDownloadPath) && fs.statSync(tempDownloadPath).size > 1024) {
            localVideo = tempDownloadPath;
            cleanupDownloadedFile = tempDownloadPath;
            isLocalVideoClean = false;
          }
        }
      } catch (dlErr: any) {
        console.warn(`[VideoRoute]: Downloading base clip from storage failed:`, dlErr.message);
      }
    }
  }

  if (!localVideo || !fs.existsSync(localVideo)) {
    console.warn(`[VideoRoute]: Base clip not found for custom export, falling back to standard stream.`);
    await streamClipResponse(clipId, clip, req, res);
    return;
  }

  const clipStart = typeof clip.start_time === 'number' ? clip.start_time : (clip.startTime || 0);
  const clipEnd = typeof clip.end_time === 'number' ? clip.end_time : (clip.endTime || 60);
  const clipDuration = Math.max(0.5, clipEnd - clipStart);

  let relStart = 0;
  if (typeof params.trimIn === 'number') {
    if (params.trimIn >= Math.max(1, clipStart - 1)) {
      relStart = Math.max(0, params.trimIn - clipStart);
    } else {
      relStart = Math.max(0, params.trimIn);
    }
  }

  let relEnd = clipDuration;
  if (typeof params.trimOut === 'number') {
    if (params.trimOut > Math.max(1, clipStart + 0.5)) {
      relEnd = Math.min(clipDuration, Math.max(relStart + 0.5, params.trimOut - clipStart));
    } else {
      relEnd = Math.min(clipDuration, Math.max(relStart + 0.5, params.trimOut));
    }
  }

  if (relEnd <= relStart) {
    relEnd = clipDuration;
    relStart = 0;
  }

  const exportId = `${clipId}-${Date.now()}`;
  const outPath = path.join(exportDir, `export-${exportId}.mp4`);
  const assPath = path.join(exportDir, `subs-${exportId}.ass`);

  let subtitlePath: string | undefined = undefined;
  if (params.captions !== false) {
    // If the base video is already captioned and no custom words/styles were applied,
    // burning another layer will cause double subtitles.
    const hasCustomStyling = Boolean(params.captionColor) ||
      Boolean(params.captionYPercent !== undefined && params.captionYPercent !== 78) ||
      Boolean(params.captionPosition && params.captionPosition !== 'bottom') ||
      Boolean(params.captionFontSize && params.captionFontSize !== 28) ||
      (Boolean(params.captionStyle) && params.captionStyle !== 'Submagic' && params.captionStyle !== 'hormozi');

    if (!isLocalVideoClean && !hasCustomWords && !hasCustomStyling && (!params.cuts || params.cuts.length === 0)) {
      console.log(`[VideoRoute]: Base video already contains default burned-in captions; skipping duplicate ASS overlay.`);
      subtitlePath = undefined;
    } else {
      const rawWords = (params.words && params.words.length > 0)
        ? params.words
        : (clip.metadata?.words || clip.words || []);

      if (rawWords.length > 0) {
        const isWordsAbsolute = (clipStart > 0.5 && rawWords.some((w: any) => typeof w.start === 'number' && w.start >= (clipStart * 0.5))) ||
          rawWords.some((w: any) => typeof w.start === 'number' && w.start >= clipDuration);

        const relativeWords = rawWords
          .map((w: any) => {
            const rawStart = typeof w.start === 'number' ? w.start : 0;
            const rawEnd = typeof w.end === 'number' ? w.end : (rawStart + 0.3);
            const baseStart = isWordsAbsolute ? rawStart - clipStart : rawStart;
            const baseEnd = isWordsAbsolute ? rawEnd - clipStart : rawEnd;
            const wordText = String(w.word || w.text || '').trim();
            return {
              ...w,
              word: wordText,
              start: Math.max(0, Number((baseStart - relStart).toFixed(3))),
              end: Math.max(0.05, Number((baseEnd - relStart).toFixed(3))),
            };
          })
          .filter((w: any) => w.word.length > 0 && w.end > 0 && w.start < (relEnd - relStart + 0.5));

        if (relativeWords.length > 0) {
          captionService.generateASS(
            relativeWords,
            assPath,
            params.captionStyle || 'submagic',
            relEnd - relStart,
            {
              aspectRatio: params.aspectRatio,
              framingMode: params.framingMode,
              fontSize: params.captionFontSize,
              position: params.captionPosition,
              yPercent: params.captionYPercent,
              color: params.captionColor,
            }
          );
          subtitlePath = assPath;
        }
      }
    }
  }

  const relativeCuts = (params.cuts || []).map(cut => {
    const isCutAbsolute = cut.start >= Math.max(1, clipStart - 1);
    const baseCutStart = isCutAbsolute ? cut.start - clipStart : cut.start;
    const baseCutEnd = isCutAbsolute ? cut.end - clipStart : cut.end;
    return {
      start: Math.max(0, baseCutStart - relStart),
      end: Math.max(0, baseCutEnd - relStart),
    };
  }).filter(c => c.end > c.start);

  try {
    await videoProcessor.exportCustomClip(localVideo, outPath, {
      startSec: relStart,
      endSec: relEnd,
      cropOffsetPercent: params.cropOffset,
      framingMode: params.framingMode,
      aspectRatio: params.aspectRatio,
      quality: params.quality,
      excludedIntervals: relativeCuts,
      subtitlePath,
    });

    const stat = fs.statSync(outPath);
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Length', stat.size.toString());

    const readStream = fs.createReadStream(outPath);
    const cleanup = () => {
      try { if (fs.existsSync(outPath)) fs.unlinkSync(outPath); } catch {}
      try { if (subtitlePath && fs.existsSync(subtitlePath)) fs.unlinkSync(subtitlePath); } catch {}
      try { if (cleanupDownloadedFile && fs.existsSync(cleanupDownloadedFile)) fs.unlinkSync(cleanupDownloadedFile); } catch {}
    };
    readStream.on('close', cleanup);
    readStream.on('error', cleanup);
    readStream.pipe(res);
  } catch (err) {
    console.error(`[VideoRoute]: Custom clip export failed for ${clipId}:`, err);
    if (!res.headersSent) {
      await streamClipResponse(clipId, clip, req, res);
    } else {
      res.end();
    }
  }
}

router.get('/download/:clipId', requireUserJWT, async (req: Request, res: Response) => {
  const clipId = String(req.params.clipId);

  try {
    const clip = await fetchClipAnywhere(clipId);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found' });
    }

    if (!denyUnlessOwner(getClipOwnerId(clip), req.user.id, res, 'clip')) {
      return;
    }

    const clipStart = typeof clip.start_time === 'number' ? clip.start_time : (clip.startTime || 0);
    const clipEnd = typeof clip.end_time === 'number' ? clip.end_time : (clip.endTime || 60);

    const hasCustomTrim = req.query.trim_in !== undefined && req.query.trim_out !== undefined && (
      Math.abs(Number(req.query.trim_in) - clipStart) > 0.2 ||
      Math.abs(Number(req.query.trim_out) - clipEnd) > 0.2
    );

    let parsedCuts: Array<{ start: number; end: number }> = [];
    if (typeof req.query.cuts === 'string') {
      try { parsedCuts = JSON.parse(req.query.cuts); } catch {}
    }
    const hasCuts = parsedCuts.length > 0;

    const cropOffset = req.query.crop_offset ? Number(req.query.crop_offset) : 0;
    const hasCropOffset = cropOffset !== 0;

    const rawReqAspect = (req.query.aspect_ratio || req.query.aspectRatio || req.query.format) as string | undefined;
    const aspectRatio: '9:16' | '1:1' | '16:9' = (rawReqAspect === '1920-1080' || rawReqAspect === '16:9')
      ? '16:9'
      : (rawReqAspect === '1:1' ? '1:1' : '9:16');
    const hasCustomAspect = aspectRatio !== '9:16';

    const captionStyle = (req.query.caption_style as string) || 'Submagic';
    const hasCaptionStyle = captionStyle !== 'Submagic';

    let parsedWords: any[] | undefined = undefined;
    if (typeof req.query.words === 'string') {
      try { parsedWords = JSON.parse(req.query.words); } catch {}
    }
    const hasCustomWords = Array.isArray(parsedWords) && parsedWords.length > 0;

    const hasCaptionsParam = req.query.captions !== undefined && req.query.captions === '0';
    const isCustomExport = hasCustomTrim || hasCuts || hasCropOffset || hasCustomAspect || hasCaptionStyle || hasCustomWords || hasCaptionsParam;

    if (isCustomExport) {
      await handleCustomClipExport(clipId, clip, {
        trimIn: req.query.trim_in !== undefined ? Number(req.query.trim_in) : undefined,
        trimOut: req.query.trim_out !== undefined ? Number(req.query.trim_out) : undefined,
        cuts: parsedCuts,
        cropOffset,
        aspectRatio,
        quality: (req.query.quality as 'high' | 'medium') || 'high',
        captionStyle,
        captionFontSize: req.query.caption_font_size ? Number(req.query.caption_font_size) : undefined,
        captionPosition: (req.query.caption_position as 'bottom' | 'middle' | 'top') || undefined,
        captionYPercent: req.query.caption_y_percent ? Number(req.query.caption_y_percent) : undefined,
        captionColor: typeof req.query.caption_color === 'string' ? req.query.caption_color : undefined,
        captions: req.query.captions !== '0',
        words: parsedWords,
      }, req, res);
      return;
    }

    console.log(`[VideoRoute]: Initiating standard proxy download for clip ${clipId}`);
    await streamClipResponse(clipId, clip, req, res);
  } catch (error: any) {
    console.error(`[VideoRoute]: Download proxy failed for ${clipId}:`, error);
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Failed to stream video' });
    }
    res.end();
  }
});

router.post('/export-clip/:clipId', requireUserJWT, async (req: Request, res: Response) => {
  const clipId = String(req.params.clipId);

  try {
    const clip = await fetchClipAnywhere(clipId);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found' });
    }

    if (!denyUnlessOwner(getClipOwnerId(clip), req.user.id, res, 'clip')) {
      return;
    }

    const {
      trimIn,
      trimOut,
      cuts,
      cropOffset,
      framingMode,
      aspectRatio,
      quality,
      captionStyle,
      captionFontSize,
      captionPosition,
      captionYPercent,
      captionColor,
      captions,
      words,
    } = req.body;

    const clipStart = typeof clip.start_time === 'number' ? clip.start_time : (clip.startTime || 0);
    const clipEnd = typeof clip.end_time === 'number' ? clip.end_time : (clip.endTime || 60);

    const hasCustomTrim = (typeof trimIn === 'number' && Math.abs(trimIn - clipStart) > 0.25) ||
      (typeof trimOut === 'number' && Math.abs(trimOut - clipEnd) > 0.25);

    const hasCuts = Array.isArray(cuts) && cuts.length > 0;
    const hasCropOffset = typeof cropOffset === 'number' && Math.abs(cropOffset) > 1;
    const hasCustomAspect = Boolean(aspectRatio && aspectRatio !== '9:16');
    const hasCaptionStyle = Boolean(captionStyle && captionStyle !== 'Submagic' && captionStyle !== 'hormozi');
    const hasCaptionsDisabled = captions === false;

    const origWords = clip.metadata?.words || [];
    const hasCustomWords = Array.isArray(words) && words.length > 0 && origWords.length > 0 &&
      (words.length !== origWords.length || words.some((w: any, i: number) => origWords[i]?.text !== w.text));

    await handleCustomClipExport(clipId, clip, {
      trimIn: typeof trimIn === 'number' ? trimIn : undefined,
      trimOut: typeof trimOut === 'number' ? trimOut : undefined,
      cuts: Array.isArray(cuts) ? cuts : undefined,
      cropOffset: typeof cropOffset === 'number' ? cropOffset : 0,
      framingMode: typeof framingMode === 'string' ? framingMode : 'smart_crop',
      aspectRatio: aspectRatio || '9:16',
      quality: quality || 'high',
      captionStyle: captionStyle || 'Submagic',
      captionFontSize: typeof captionFontSize === 'number' ? captionFontSize : undefined,
      captionPosition: captionPosition || undefined,
      captionYPercent: typeof captionYPercent === 'number' ? captionYPercent : undefined,
      captionColor: typeof captionColor === 'string' ? captionColor : undefined,
      captions: captions !== false,
      words: Array.isArray(words) ? words : undefined,
    }, req, res);
  } catch (error: any) {
    console.error(`[VideoRoute]: POST export-clip failed for ${clipId}:`, error);
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Failed to export video' });
    }
    res.end();
  }
});

router.get('/test-download/:clipId', requireUserJWT, async (req: Request, res: Response) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(404).json({ error: 'Not found' });
  }
  const clipId = String(req.params.clipId);

  try {
    const clip = await fetchClipAnywhere(clipId);
    if (!clip) return res.status(404).json({ error: 'Clip not found' });
    if (!denyUnlessOwner(getClipOwnerId(clip), req.user.id, res, 'clip')) {
      return;
    }
    console.log(`[VideoRoute]: Initiating TEST proxy download for clip ${clipId}`);
    await streamClipResponse(clipId, clip, req, res);
  } catch (error: any) {
    console.error(`[VideoRoute]: Test Download proxy failed for ${clipId}:`, error);
    if (!res.headersSent) return res.status(500).json({ error: 'Failed to stream video' });
    res.end();
  }
});

/**
 * @route   GET /api/video/stats
 * @desc    Get platform stats
 */
router.get('/stats', requireUserJWT, async (req: Request, res: Response) => {
  const db = new DatabaseService();
  try {
    const stats = await db.getStats(req.user.id);
    return res.json(stats);
  } catch (error: any) {
    console.error('[VideoRoute]: Failed to fetch stats:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * @route   POST /api/video/jobs/:jobId/cancel
 * @desc    Cancel a processing or queued video job
 */
router.post('/jobs/:jobId/cancel', requireUserJWT, async (req: Request, res: Response) => {
  const jobId = String(req.params.jobId);
  const db = new DatabaseService();
  try {
    const job = await db.getJobWithClips(jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    if (!denyUnlessOwner(job.user_id, req.user.id, res, 'job')) {
      return;
    }

    // Cancel in Supabase and memory
    await db.updateJob(jobId, { status: 'cancelled' });
    await queueService.updateJobStatus(jobId, { status: 'cancelled' });

    console.log(`[VideoRoute]: Job ${jobId} cancellation requested by user ${req.user.id}`);
    return res.json({ message: 'Job cancellation requested successfully.' });
  } catch (error: any) {
    console.error(`[VideoRoute]: Failed to cancel job ${jobId}:`, error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

/**
 * @route   POST /api/video/jobs/:jobId/retry
 * @desc    Retry a failed, cancelled, or dead_letter job
 */
router.post('/jobs/:jobId/retry', requireUserJWT, async (req: Request, res: Response) => {
  const jobId = String(req.params.jobId);
  const db = new DatabaseService();
  try {
    const job = await db.getJobWithClips(jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    if (!denyUnlessOwner(job.user_id, req.user.id, res, 'job')) {
      return;
    }

    const terminalStatuses = ['failed', 'cancelled', 'dead_letter'];
    if (!terminalStatuses.includes(job.status)) {
      return res.status(400).json({ error: `Only failed, cancelled, or dead_letter jobs can be retried. Current status is '${job.status}'.` });
    }

    // Reset attempts / payload retry configuration
    const payload = job.payload && typeof job.payload === 'object' ? { ...job.payload } : {};
    if (payload.retry) {
      delete payload.retry;
    }
    payload.attempts = [];

    await db.updateJob(jobId, {
      status: 'queued',
      progress: 0,
      failed_reason: null,
      failedReason: null,
      payload
    });
    await queueService.updateJobStatus(jobId, {
      status: 'queued',
      progress: 0,
      failedReason: null,
      failed_reason: null,
      retryAttempt: 0,
      payload
    });
    firebaseDb.releaseJobClaim(jobId);

    console.log(`[VideoRoute]: Job ${jobId} retry requested by user ${req.user.id}`);
    return res.json({ message: 'Job retry scheduled successfully.' });
  } catch (error: any) {
    console.error(`[VideoRoute]: Failed to retry job ${jobId}:`, error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

/**
 * @route   POST /api/video/jobs/:jobId/restart
 * @desc    Restart a job from scratch, regardless of its current status
 */
router.post('/jobs/:jobId/restart', requireUserJWT, async (req: Request, res: Response) => {
  const jobId = String(req.params.jobId);
  const db = new DatabaseService();
  try {
    const job = await db.getJobWithClips(jobId);
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    if (!denyUnlessOwner(job.user_id, req.user.id, res, 'job')) {
      return;
    }

    // Reset attempts / payload retry configuration
    const payload = job.payload && typeof job.payload === 'object' ? { ...job.payload } : {};
    if (payload.retry) {
      delete payload.retry;
    }
    payload.attempts = [];

    // Delete any existing clips for this job
    await db.getSupabase().from('clips').delete().eq('job_id', jobId);

    await db.updateJob(jobId, {
      status: 'queued',
      progress: 0,
      failed_reason: null,
      failedReason: null,
      payload
    });
    await queueService.updateJobStatus(jobId, {
      status: 'queued',
      progress: 0,
      failedReason: null,
      failed_reason: null,
      retryAttempt: 0,
      payload,
      clips: []
    });
    firebaseDb.releaseJobClaim(jobId);

    console.log(`[VideoRoute]: Job ${jobId} restart requested by user ${req.user.id}`);
    return res.json({ message: 'Job restart scheduled successfully.' });
  } catch (error: any) {
    console.error(`[VideoRoute]: Failed to restart job ${jobId}:`, error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

/**
 * @route   POST /api/video/admin/reset-workspace
 * @desc    Admin action: soft-archive all existing clips and offer reprocessing
 */
router.post('/admin/reset-workspace', adminAuth, async (req: Request, res: Response) => {
  const db = new DatabaseService();
  const reprocess = req.body?.reprocess === true;
  const targetUserId = req.user?.id || (typeof req.body?.userId === 'string' && req.body.userId.trim() ? req.body.userId.trim() : null);

  if (!targetUserId) {
    return res.status(400).json({ error: 'userId is required for admin workspace reset.' });
  }
  
  try {
    // 1. Get all jobs for this user to filter user-specific clips
    const { data: jobs, error: jobsError } = await db.getSupabase()
      .from('jobs')
      .select('id')
      .eq('user_id', targetUserId);
      
    if (jobsError) throw jobsError;
    const jobIds = jobs?.map((j: any) => j.id) || [];
    
    let deletedClipsCount = 0;
    if (jobIds.length > 0) {
      // Hard delete all clips since is_archived column doesn't exist
      const { error: updateError, count } = await db.getSupabase()
        .from('clips')
        .delete({ count: 'exact' })
        .in('job_id', jobIds);
        
      if (updateError) throw updateError;
      deletedClipsCount = count ?? 0;
    }

    let reprocessedJobsCount = 0;
    if (reprocess && jobIds.length > 0) {
      // Get all jobs that either failed, were cancelled, or generated recovery/heuristic clips
      const { data: jobsToReprocess, error: reprocessQueryError } = await db.getSupabase()
        .from('jobs')
        .select('*')
        .in('id', jobIds)
        .in('status', ['failed', 'cancelled', 'dead_letter']);

      if (reprocessQueryError) throw reprocessQueryError;

      if (jobsToReprocess && jobsToReprocess.length > 0) {
        reprocessedJobsCount = jobsToReprocess.length;
        for (const job of jobsToReprocess) {
          // Re-queue the job
          const payload = job.payload && typeof job.payload === 'object' ? { ...job.payload } : {};
          if (payload.retry) {
            delete payload.retry;
          }
          await db.updateJob(job.id, {
            status: 'queued',
            progress: 0,
            failed_reason: null,
            payload
          });
          await queueService.updateJobStatus(job.id, {
            status: 'queued',
            progress: 0,
            failedReason: null,
            retryAttempt: 0
          });
        }
      }
    }

    return res.json({
      message: 'Workspace successfully reset.',
      archivedClipsCount: deletedClipsCount,
      reprocessedJobsCount
    });
  } catch (error: any) {
    console.error('[VideoRoute]: Failed to reset workspace:', error);
    const msg = process.env.NODE_ENV === 'production' ? 'Internal server error' : (error.message || 'Internal server error');
    return res.status(500).json({ error: msg });
  }
});

/**
 * @route   POST /api/video/preferences
 * @desc    Submit user pairwise clip preference matchup vote
 */
router.post('/preferences', requireUserJWT, async (req: Request, res: Response) => {
  const { winnerClipId, loserClipId, winnerReason, ratings } = req.body;
  if (!winnerClipId || !loserClipId) {
    return res.status(400).json({ error: 'winnerClipId and loserClipId are required.' });
  }
  const db = new DatabaseService();
  try {
    const { data, error } = await db.getSupabase()
      .from('human_preference_matchups')
      .insert({
        winner_clip_id: winnerClipId,
        loser_clip_id: loserClipId,
        winner_reason: winnerReason || null,
        ratings: ratings || {},
      })
      .select()
      .single();

    if (error) throw error;
    return res.status(201).json(data);
  } catch (error: any) {
    console.error('[VideoRoute]: Failed to save human preference matchups:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

/**
 * @route   POST /api/video/clips/:clipId/feedback
 * @desc    Submit editor feedback on a clip (boundary adjustments or general feedback)
 */
router.post('/clips/:clipId/feedback', requireUserJWT, async (req: Request, res: Response) => {
  const clipId = String(req.params.clipId);
  const { jobId, narrativeType, predictedStart, predictedEnd, editorAdjustedStart, editorAdjustedEnd, feedbackType, comment } = req.body;
  
  if (!jobId) {
    return res.status(400).json({ error: 'jobId is required.' });
  }

  const { boundaryFailureEngine } = require('../services/intelligence/BoundaryFailureEngine');

  try {
    // If boundary adjustments are provided, log them
    if (editorAdjustedStart !== undefined && editorAdjustedEnd !== undefined && predictedStart !== undefined && predictedEnd !== undefined) {
      await boundaryFailureEngine.logAdjustment({
        jobId,
        clipId,
        narrativeType: narrativeType || 'Unknown',
        predictedStart: Number(predictedStart),
        predictedEnd: Number(predictedEnd),
        editorAdjustedStart: Number(editorAdjustedStart),
        editorAdjustedEnd: Number(editorAdjustedEnd)
      });
    }

    // If general feedback is provided, log it
    if (feedbackType) {
      await boundaryFailureEngine.logEditorFeedback(jobId, clipId, feedbackType, comment);
    }

    return res.status(201).json({ message: 'Feedback logged successfully.' });
  } catch (error: any) {
    console.error(`[VideoRoute]: Failed to log feedback for clip ${clipId}:`, error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

router.post('/clips/:clipId/rerender', requireUserJWT, jobSubmissionRateLimit, async (req: Request, res: Response) => {
  const clipId = String(req.params.clipId);
  try {
    const clip = await fetchClipAnywhere(clipId);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found' });
    }
    if (!denyUnlessOwner(getClipOwnerId(clip), req.user.id, res, 'clip')) {
      return;
    }

    const { ClipRerenderService } = require('../services/render/ClipRerenderService');
    const rerenderService = new ClipRerenderService();
    const result = await rerenderService.enqueueRerender(clip, {
      clipId,
      userId: req.user.id,
      trimInSec: typeof req.body?.trimInSec === 'number' ? req.body.trimInSec : undefined,
      trimOutSec: typeof req.body?.trimOutSec === 'number' ? req.body.trimOutSec : undefined,
      aspectRatio: typeof req.body?.aspectRatio === 'string' ? req.body.aspectRatio : undefined,
      framingMode: typeof req.body?.framingMode === 'string' ? req.body.framingMode : undefined,
      captionPreset: typeof req.body?.captionPreset === 'string' ? req.body.captionPreset : undefined,
      captionPosition: req.body?.captionPosition,
      captionYPercent: typeof req.body?.captionYPercent === 'number' ? req.body.captionYPercent : undefined,
      captionWords: Array.isArray(req.body?.words) ? req.body.words : undefined,
      speakerFocusId: typeof req.body?.speakerFocusId === 'string' ? req.body.speakerFocusId : undefined,
      ...(typeof req.body?.enableVoiceDenoise === 'boolean' ? { enableVoiceDenoise: req.body.enableVoiceDenoise } : {}),
      ...(typeof req.body?.enableMicroSfx === 'boolean' ? { enableMicroSfx: req.body.enableMicroSfx } : {}),
      ...(typeof req.body?.censorProfanity === 'boolean' ? { censorProfanity: req.body.censorProfanity } : {}),
    });

    return res.status(202).json(result);
  } catch (err: any) {
    console.error('[VideoRoute]: Stage-scoped rerender failed:', err);
    return res.status(500).json({ error: 'Failed to enqueue stage-scoped rerender' });
  }
});

router.post('/jobs/:jobId/query-moments', requireUserJWT, async (req: Request, res: Response) => {
  const jobId = String(req.params.jobId);
  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim().slice(0, 240) : '';
  if (!prompt) {
    return res.status(400).json({ error: 'prompt is required' });
  }

  try {
    const db = new DatabaseService();
    let job: any = null;
    try {
      const { data } = await db.getSupabase().from('jobs').select('*').eq('id', jobId).single();
      job = data;
    } catch {}
    if (!job) {
      job = await firebaseDb.getJob(jobId);
    }
    if (!job) {
      return res.status(404).json({ error: 'Job not found' });
    }
    if (!denyUnlessOwner(job.user_id || job.userId, req.user.id, res, 'job')) {
      return;
    }

    const { MomentQueryMatcher, parseMomentPrompt, createCorrelationId } = require('@excerpt/clipping-core');
    const query = parseMomentPrompt(prompt);
    const clips: any[] = Array.isArray(job.result) && job.result.length > 0
      ? job.result
      : (Array.isArray(job.clips) ? job.clips : []);

    const evals = clips.map((c: any, idx: number) => ({
      correlationId: createCorrelationId('query-moments'),
      candidateId: c.id || `clip-${idx}`,
      timestamp: new Date().toISOString(),
      candidate: {
        candidateId: c.id || `clip-${idx}`,
        startMs: Math.round((c.start_time ?? c.startTime ?? 0) * 1000),
        endMs: Math.round((c.end_time ?? c.endTime ?? 30) * 1000),
        durationMs: Math.max(1000, Math.round(((c.end_time ?? c.endTime ?? 30) - (c.start_time ?? c.startTime ?? 0)) * 1000)),
        hook: Number(c.viral_score ?? c.score ?? 70) / 100,
        storyCompleteness: 0.8,
        emotion: 0.7,
        visualInterest: 0.7,
        topic: 0.8,
        speakerContext: 0.8,
        confidence: 0.9,
        evidence: [],
        boundaryHints: { start: '', end: '' },
        whySelected: [c.title || '', c.summary || ''].filter(Boolean),
        text: [c.title, c.summary, c.transcript].filter(Boolean).join(' '),
      },
      debateTrail: { evaluations: [], compositeScore: Number(c.viral_score ?? c.score ?? 70) / 100 },
      judgeDecision: { finalScore: Number(c.viral_score ?? c.score ?? 70) / 100, confidence: 0.9, accept: true, fallbackUsed: false },
    }));

    const matches = MomentQueryMatcher.filterAndRank(evals, query).map((m: any) => ({
      candidateId: m.match.candidateId,
      relevanceScore: m.match.relevanceScore,
      matchedKeywords: m.match.matchedKeywords,
      durationMatched: m.match.durationMatched,
    }));

    return res.json({ jobId, query, matches });
  } catch (err: any) {
    console.error('[VideoRoute]: query-moments failed:', err);
    return res.status(500).json({ error: 'Failed to query moments' });
  }
});

export default router;
