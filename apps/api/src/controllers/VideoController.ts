import { Request, Response } from 'express';
import { JobRepository } from '../repositories';
import { ClipRepository } from '../repositories';
import { queueService } from '../services/queueService';
import logger from '../services/logger';

export class VideoController {
  private static instance: VideoController;
  private jobRepo: JobRepository;
  private clipRepo: ClipRepository;

  private constructor() {
    this.jobRepo = JobRepository.getInstance();
    this.clipRepo = ClipRepository.getInstance();
  }

  public static getInstance(): VideoController {
    if (!VideoController.instance) {
      VideoController.instance = new VideoController();
    }
    return VideoController.instance;
  }

  /**
   * Submits a YouTube / video URL for clipping and reframing.
   */
  public async submitJob(req: Request, res: Response): Promise<Response> {
    try {
      const {
        videoUrl,
        numClips = 3,
        intent = 'viral',
        avoidSimilarClips = 'balanced',
        generationMode = 'draft',
        aspectRatio = '1080-1920',
        framingMode = 'smart_crop',
        captionStyle = 'submagic',
      } = req.body;

      if (!videoUrl) {
        return res.status(400).json({ error: 'videoUrl is required' });
      }

      // Standardize aspect ratio to 1080-1920 or 1920-1080
      const standardizedAspect: '1080-1920' | '1920-1080' =
        aspectRatio === '1920-1080' || aspectRatio === '16:9' ? '1920-1080' : '1080-1920';

      const userId = (req as any).user?.id || 'anonymous';

      const jobId = await queueService.addJob({
        videoUrl,
        numClips: Number(numClips),
        intent,
        avoidSimilarClips,
        generationMode,
        userId,
        aspectRatio: standardizedAspect as any,
        framingMode,
        caption_style: captionStyle,
      });

      logger.info(`[VideoController] Successfully enqueued job ${jobId} for user ${userId}`);

      return res.status(202).json({
        jobId,
        status: 'queued',
        aspectRatio: standardizedAspect,
        message: 'Job submitted to clipping engine queue',
      });
    } catch (error: any) {
      logger.error(`[VideoController] Error submitting job: ${error.message || error}`);
      return res.status(500).json({ error: error.message || 'Internal server error submitting job' });
    }
  }

  /**
   * Retrieves the current processing status and telemetry of a job.
   */
  public async getJobStatus(req: Request, res: Response): Promise<Response> {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      if (!id) {
        return res.status(400).json({ error: 'Job ID parameter is required' });
      }

      const job = await this.jobRepo.getJob(id);
      if (!job) {
        return res.status(404).json({ error: `Job ${id} not found` });
      }

      return res.status(200).json({ job });
    } catch (error: any) {
      logger.error(`[VideoController] Error fetching job status: ${error.message || error}`);
      return res.status(500).json({ error: error.message || 'Internal server error fetching job' });
    }
  }

  /**
   * Lists generated clips for a given job.
   */
  public async getClipsForJob(req: Request, res: Response): Promise<Response> {
    try {
      const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      if (!id) {
        return res.status(400).json({ error: 'Job ID parameter is required' });
      }

      const clips = await this.clipRepo.listClipsForJob(id);
      return res.status(200).json({ clips });
    } catch (error: any) {
      logger.error(`[VideoController] Error fetching clips for job: ${error.message || error}`);
      return res.status(500).json({ error: error.message || 'Internal server error fetching clips' });
    }
  }
}

export const videoController = VideoController.getInstance();
