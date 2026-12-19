import { Router, Request, Response } from 'express';
import { DatabaseService } from '../services/supabaseService';
import { firebaseDb } from '../services/firebaseService';
import { clipRepository } from '../services/repositories/ClipRepository';
import { voiceoverRepository } from '../services/repositories/VoiceoverRepository';
import { requireUserJWT } from '../middleware/firebaseAuth';
import { denyUnlessOwner, getClipOwnerId } from '../middleware/ownership';
import { verifyUploadedMedia } from '../validation/fileValidation';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { buildVoiceoverPlan, validateVoiceoverPlan } from '../services/voiceover/VoiceoverPlan';

const router: Router = Router();
const db = new DatabaseService();

function safeErrorMessage(error: unknown, fallback = 'Internal server error'): string {
  if (process.env.NODE_ENV === 'production') {
    return fallback;
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallback;
}

// GET /api/voiceover/project/:id
router.get('/project/:id', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const projectId = req.params.id as string;
    const project = await db.getVoiceoverProject(projectId);
    
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }

    if (!denyUnlessOwner(project.user_id, req.user.id, res, 'voiceover project')) {
      return;
    }
    
    res.json(project);
  } catch (error: any) {
    console.warn('[Voiceover API]: Error fetching project:', error.message);
    res.status(404).json({ error: 'Project not found' });
  }
});

// GET /api/voiceover/projects
router.get('/projects', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const projects = await db.getVoiceoverProjectsByUser(userId);
    res.json(projects || []);
  } catch (error: any) {
    console.warn('[Voiceover API]: Error fetching projects, falling back to empty list:', error.message);
    res.json([]);
  }
});

// POST /api/voiceover/project
router.post('/project', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { sourceUrl, title, sourceDuration } = req.body;
    if (!sourceUrl) return res.status(400).json({ error: 'sourceUrl is required' });

    const projectData = {
      user_id: userId,
      source_url: sourceUrl,
      title: title || 'Untitled Voiceover',
      source_duration: sourceDuration || null,
      status: 'draft',
    };

    const project = await db.createVoiceoverProject(projectData);
    res.status(201).json(project);
  } catch (error: any) {
    console.error('[Voiceover API]: Error creating project:', error.message);
    res.status(500).json({ error: safeErrorMessage(error) });
  }
});

// PUT /api/voiceover/project/:id/segments
router.put('/project/:id/segments', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const projectId = req.params.id as string;
    const userId = req.user?.id;
    const segments = req.body.segments;

    if (!Array.isArray(segments)) return res.status(400).json({ error: 'segments must be an array' });

    // Verify ownership
    const project = await db.getVoiceoverProject(projectId);
    if (!denyUnlessOwner(project.user_id, userId, res, 'voiceover project')) {
      return;
    }

    const segmentsData = segments.map((seg: any) => ({
      id: seg.id || crypto.randomUUID(),
      project_id: projectId,
      user_id: userId,
      start_time: seg.start_time,
      end_time: seg.end_time,
      narration_text: seg.narration_text,
      clip_type: seg.clip_type || 'narration',
      status: 'pending',
    }));

    const saved = await db.saveVoiceoverSegments(segmentsData);
    res.json(saved);
  } catch (error: any) {
    console.error('[Voiceover API]: Error saving segments:', error.message);
    res.status(500).json({ error: safeErrorMessage(error) });
  }
});

// POST /api/voiceover/project/:id/render
router.post('/project/:id/render', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const projectId = req.params.id as string;
    const userId = req.user?.id;
    const voiceConfig = req.body.voiceConfig || {};

    const project = await db.getVoiceoverProject(projectId);
    if (!denyUnlessOwner(project.user_id, userId, res, 'voiceover project')) {
      return;
    }

    // Fetch existing segments for this project
    const segments = await db.getVoiceoverSegments(projectId);
    const duration = project.source_duration || 30;

    const plan = buildVoiceoverPlan({
      sourceClipId: projectId,
      sourceVideoUrl: project.source_url,
      targetDuration: duration,
      segments: segments && segments.length > 0 ? segments : [
        {
          startTime: 0,
          endTime: duration,
          text: project.title || 'Voiceover narration',
          voice: voiceConfig.voiceId,
          provider: voiceConfig.provider || 'elevenlabs',
          ...voiceConfig,
        }
      ],
      defaultVoice: voiceConfig.voiceId,
      defaultProvider: voiceConfig.provider || 'elevenlabs',
      originalAudioPolicy: req.body.originalAudioPolicy || 'duck',
      duckingPolicy: req.body.duckingPolicy,
      captions: req.body.captions,
      metadata: { projectId }
    });

    const validation = validateVoiceoverPlan(plan);
    if (!validation.valid) {
      return res.status(400).json({ error: 'Invalid VoiceoverPlan', details: validation.errors });
    }

    // Queue DIRECTLY to voiceover_clips table so VoiceoverWorker exclusively owns and executes it
    const vcData = {
      source_clip_id: projectId,
      user_id: userId,
      provider: voiceConfig.provider || 'elevenlabs',
      voice: voiceConfig.voiceId || 'pNInz6obpgDQGcFmaJgB',
      narration_text: plan.timeline.segments.map(s => s.text).join(' '),
      status: 'pending',
      script_mode: 'project_timeline',
      metadata: {
        voiceoverPlan: plan,
        projectId,
        voiceConfig,
      }
    };

    const voiceoverClip = await db.createVoiceoverClip(vcData);
    await db.updateVoiceoverProject(projectId, { status: 'processing', source_job_id: voiceoverClip.id });

    res.status(202).json({
      voiceoverClipId: voiceoverClip.id,
      message: 'Voiceover render job queued for VoiceoverWorker',
      plan
    });
  } catch (error: any) {
    console.error('[Voiceover API]: Error queueing render:', error.message);
    res.status(500).json({ error: safeErrorMessage(error) });
  }
});

// GET /api/voiceover/voices
router.get('/voices', requireUserJWT, async (req: Request, res: Response) => {
  try {
    // Dynamic import to avoid circular dependency / early instantiation issues
    const { VoiceoverService } = await import('../services/VoiceoverService');
    const service = VoiceoverService.getInstance();
    
    const provider = (req.query.provider as string) || process.env.VOICEOVER_PRIMARY_PROVIDER || 'google';
    const voices = await service.getAvailableVoices(provider as any);
    
    res.json(voices);
  } catch (error: any) {
    console.error('[Voiceover API]: Error fetching voices:', error.message);
    res.status(500).json({ error: safeErrorMessage(error) });
  }
});

// Configure Multer for audio uploads (microphone / local audio files)
const audioStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = path.join(process.cwd(), 'temp', 'uploads');
    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, 'voice-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const uploadAudio = multer({
  storage: audioStorage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB limit for audio
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('audio/')) {
      cb(new Error('Only audio uploads are supported.'));
      return;
    }
    cb(null, true);
  }
});

// POST /api/voiceover/voice/clone
router.post('/voice/clone', requireUserJWT, uploadAudio.single('file'), async (req: Request, res: Response) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No audio file uploaded' });
  }

  const filePath = req.file.path;
  const name = req.body.name || 'Cloned Voice';
  const description = req.body.description || 'Voice cloned in Excerpt Studio';

  try {
    // 1. Magic bytes and integrity verification
    const verification = await verifyUploadedMedia(filePath, 'audio');
    if (!verification.valid) {
      console.warn(`[Voiceover API]: Cloned voice audio verification failed: ${verification.error}`);
      try { fs.unlinkSync(filePath); } catch {}
      return res.status(400).json({ error: verification.error || 'Invalid audio file format' });
    }

    const apiKey = process.env.ELEVENLABS_API_KEY;
    if (!apiKey) {
      throw new Error('ELEVENLABS_API_KEY is not configured on the server.');
    }

    // 2. Prepare Form Data for ElevenLabs
    const formData = new FormData();
    formData.append('name', name);
    formData.append('description', description);
    
    const fileBuffer = fs.readFileSync(filePath);
    const fileBlob = new Blob([fileBuffer], { type: req.file.mimetype });
    formData.append('files', fileBlob, req.file.originalname);

    console.log(`[Voiceover API]: Sending voice clone request to ElevenLabs: "${name}"`);
    
    // 3. Post to ElevenLabs
    const response = await fetch('https://api.elevenlabs.io/v1/voices/add', {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey
      },
      body: formData as any
    });

    try { fs.unlinkSync(filePath); } catch {}

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[Voiceover API]: ElevenLabs add voice failed:`, errText);
      const clientError = process.env.NODE_ENV === 'production'
        ? 'ElevenLabs voice clone request failed.'
        : `ElevenLabs failed: ${errText.slice(0, 200)}`;
      return res.status(response.status).json({ error: clientError });
    }

    const result = await response.json() as { voice_id: string };
    console.log(`[Voiceover API]: Voice cloned successfully. ID: ${result.voice_id}`);
    
    return res.status(201).json({
      voiceId: result.voice_id,
      name,
      message: 'Voice cloned successfully'
    });

  } catch (error: any) {
    console.error('[Voiceover API]: Voice clone error:', error);
    try { fs.unlinkSync(filePath); } catch {}
    return res.status(500).json({ error: safeErrorMessage(error, 'Internal server error during voice cloning.') });
  }
});

// ============================================================================
// NEW DECOUPLED ARCHITECTURE: Derived Voiceover Clips
// ============================================================================

// POST /api/voiceover/clip/:clipId
router.post('/clip/:clipId', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const clipId = req.params.clipId as string;
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { provider, voice, narrationText, scriptMode, timeline, segments, originalAudioPolicy, duckingPolicy, voiceConfig, captions } = req.body;

    // Verify clip ownership
    const clip = await clipRepository.getClip(clipId);
    if (!clip || !denyUnlessOwner(getClipOwnerId(clip), userId, res, 'clip')) {
       return;
    }

    const rawSegments = Array.isArray(segments) && segments.length > 0
      ? segments
      : (timeline?.segments && Array.isArray(timeline.segments) && timeline.segments.length > 0)
        ? timeline.segments
        : null;

    const sourceDuration = (clip.end_time && clip.start_time)
      ? Math.max(1, Number(clip.end_time) - Number(clip.start_time))
      : 30;

    const planSegments = rawSegments || [
      {
        startTime: 0,
        endTime: sourceDuration,
        text: narrationText || 'Untitled voiceover',
        voice,
        provider,
        ...(voiceConfig || {})
      }
    ];

    const plan = buildVoiceoverPlan({
      sourceClipId: clipId,
      sourceVideoUrl: clip.storage_path || clip.video_url,
      targetDuration: sourceDuration,
      segments: planSegments,
      defaultVoice: voice,
      defaultProvider: provider,
      originalAudioPolicy: originalAudioPolicy || 'duck',
      duckingPolicy: duckingPolicy || { duckLevelDb: -14, attackMs: 25, releaseMs: 250 },
      captions,
      metadata: {
        style: req.body.style,
        language: req.body.language,
        voiceConfig: voiceConfig || null,
      }
    });

    const validation = validateVoiceoverPlan(plan);
    if (!validation.valid) {
      return res.status(400).json({ error: 'Invalid VoiceoverPlan', details: validation.errors });
    }

    const fullNarrationText = plan.timeline.segments.map(s => s.text).join(' ');

    const vcData = {
      source_clip_id: clipId,
      user_id: userId,
      provider: provider || plan.timeline.segments[0]?.provider || 'elevenlabs',
      voice: voice || plan.timeline.segments[0]?.voice || 'pNInz6obpgDQGcFmaJgB',
      narration_text: fullNarrationText,
      status: 'pending',
      script_mode: scriptMode || 'timeline',
      metadata: {
        voiceoverPlan: plan,
        timeline: plan.timeline,
        originalAudioPolicy: plan.originalAudioPolicy,
        style: req.body.style,
        language: req.body.language,
        voiceConfig: voiceConfig || null,
      }
    };

    const voiceoverClip = await db.createVoiceoverClip(vcData);
    res.status(201).json(voiceoverClip);
  } catch (error: any) {
    console.error('[Voiceover API]: Error creating voiceover clip:', error.message);
    res.status(500).json({ error: safeErrorMessage(error) });
  }
});

// GET /api/voiceover/detail/:id
router.get('/detail/:id', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const id = req.params.id as string;
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { data, error } = await db.getSupabase()
      .from('voiceover_clips')
      .select('*, clips(*)')
      .eq('id', id)
      .single();

    if (error || !data) {
      return res.status(404).json({ error: 'Voiceover clip not found' });
    }

    if (!denyUnlessOwner(data.user_id, userId, res, 'voiceover clip')) {
      return;
    }

    res.json(data);
  } catch (error: any) {
    console.error('[Voiceover API]: Error fetching voiceover detail:', error.message);
    res.status(500).json({ error: safeErrorMessage(error) });
  }
});

// POST /api/voiceover/voice/preview
router.post('/voice/preview', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const { provider, voiceId, voiceConfig, text } = req.body;
    if (!provider || !voiceId) {
      return res.status(400).json({ error: 'provider and voiceId are required' });
    }

    const { VoiceoverService } = await import('../services/VoiceoverService');
    const service = VoiceoverService.getInstance();
    
    const previewText = text || "Welcome to Excerpt Neural Voiceover Studio.";
    const config = {
      provider: provider as any,
      voiceId,
      ...(voiceConfig || {})
    };

    // Fast-path: Check disk cache
    const cachePath = service.getCacheFilePath(previewText, config, provider as any);
    if (fs.existsSync(cachePath) && fs.statSync(cachePath).size > 0) {
      console.log(`[Voiceover API]: ⚡ Serving voice preview from disk cache.`);
      const cachedBuffer = fs.readFileSync(cachePath);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('X-Cache', 'HIT');
      return res.send(cachedBuffer);
    }

    const tempDir = path.join(process.cwd(), 'temp', 'previews');
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    
    const previewId = crypto.randomUUID();
    const result = await service.synthesize(previewText, config, tempDir, previewId);
    
    const audioBuffer = fs.readFileSync(result.audioPath);
    try { fs.unlinkSync(result.audioPath); } catch {}
    
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('X-Cache', 'MISS');
    res.send(audioBuffer);
  } catch (error: any) {
    console.error('[Voiceover API]: Error generating voice preview:', error.message);
    res.status(500).json({ error: safeErrorMessage(error) });
  }
});

// POST /api/voiceover/generate-script
router.post('/generate-script', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const { style, language, contextText, customInstruction, clipId, visualContext: inputVisualContext } = req.body;
    if (!style || !language) {
      return res.status(400).json({ error: 'style and language are required' });
    }

    let visualContext = inputVisualContext;
    if (!visualContext && clipId) {
      try {
        const clip = await db.getClip(clipId);
        if (clip) {
          visualContext = {
            clipTitle: clip.title,
            clipSummary: clip.summary,
            visualEvents: clip.visual_events || clip.metadata?.visual_events,
            facesDetected: clip.metadata?.faces_detected,
            ocrText: clip.metadata?.ocr_text,
          };
        }
      } catch (err: any) {
        console.warn(`[Voiceover API]: Could not fetch clip context for ${clipId}:`, err.message);
      }
    }

    const { ScriptGenerationService } = await import('../services/ScriptGenerationService');
    const service = ScriptGenerationService.getInstance();
    const script = await service.generateScript(style, language, contextText, customInstruction, visualContext);
    res.json({ script });
  } catch (error: any) {
    console.error('[Voiceover API]: Error generating script:', error.message);
    res.status(500).json({ error: safeErrorMessage(error) });
  }
});

// GET /api/voiceover/clip/:clipId
router.get('/clip/:clipId', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const clipId = req.params.clipId as string;
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const clip = await clipRepository.getClip(clipId);
    if (!clip) {
      return res.status(404).json({ error: 'Clip not found' });
    }
    if (!denyUnlessOwner(getClipOwnerId(clip), userId, res, 'clip')) {
      return;
    }

    const voiceovers = await db.getVoiceoverClipsBySource(clipId);
    res.json(voiceovers || []);
  } catch (error: any) {
    console.warn('[Voiceover API]: Error fetching voiceovers for clip, returning empty list:', error.message);
    res.json([]);
  }
});

// GET /api/voiceover/all
router.get('/all', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const voiceovers = await db.getAllVoiceoverClipsByUser(userId);
    res.json(voiceovers || []);
  } catch (error: any) {
    console.warn('[Voiceover API]: Error fetching all voiceovers, returning empty list:', error.message);
    res.json([]);
  }
});

// POST /api/voiceover/:id/like
router.post('/:id/like', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { data: vc, error: fetchErr } = await db.getSupabase()
      .from('voiceover_clips')
      .select('user_id')
      .eq('id', id)
      .single();
    if (fetchErr || !vc) {
      return res.status(404).json({ error: 'Voiceover clip not found' });
    }
    if (!denyUnlessOwner(vc.user_id, userId, res, 'voiceover clip')) {
      return;
    }

    const { data, error } = await db.getSupabase()
      .from('voiceover_feedback')
      .upsert({ voiceover_id: id, liked: true, disliked: false }, { onConflict: 'voiceover_id' })
      .select();
    if (error) throw error;
    res.json({ success: true, data });
  } catch (error: any) {
    console.error('[Voiceover API]: Error liking voiceover:', error.message);
    res.status(500).json({ error: safeErrorMessage(error) });
  }
});

// POST /api/voiceover/:id/dislike
router.post('/:id/dislike', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { data: vc, error: fetchErr } = await db.getSupabase()
      .from('voiceover_clips')
      .select('user_id')
      .eq('id', id)
      .single();
    if (fetchErr || !vc) {
      return res.status(404).json({ error: 'Voiceover clip not found' });
    }
    if (!denyUnlessOwner(vc.user_id, userId, res, 'voiceover clip')) {
      return;
    }

    const { data, error } = await db.getSupabase()
      .from('voiceover_feedback')
      .upsert({ voiceover_id: id, liked: false, disliked: true }, { onConflict: 'voiceover_id' })
      .select();
    if (error) throw error;
    res.json({ success: true, data });
  } catch (error: any) {
    console.error('[Voiceover API]: Error disliking voiceover:', error.message);
    res.status(500).json({ error: safeErrorMessage(error) });
  }
});

// POST /api/voiceover/:id/play
router.post('/:id/play', requireUserJWT, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { data: vc, error: fetchErr } = await db.getSupabase()
      .from('voiceover_clips')
      .select('user_id')
      .eq('id', id)
      .single();
    if (fetchErr || !vc) {
      return res.status(404).json({ error: 'Voiceover clip not found' });
    }
    if (!denyUnlessOwner(vc.user_id, userId, res, 'voiceover clip')) {
      return;
    }

    const { data: existing } = await db.getSupabase()
      .from('voiceover_feedback')
      .select('play_count')
      .eq('voiceover_id', id)
      .maybeSingle();

    const newPlayCount = (existing?.play_count || 0) + 1;
    const { data, error } = await db.getSupabase()
      .from('voiceover_feedback')
      .upsert({ voiceover_id: id, play_count: newPlayCount }, { onConflict: 'voiceover_id' })
      .select();
    if (error) throw error;
    res.json({ success: true, play_count: newPlayCount });
  } catch (error: any) {
    console.error('[Voiceover API]: Error incrementing play count:', error.message);
    res.status(500).json({ error: safeErrorMessage(error) });
  }
});

export default router;
