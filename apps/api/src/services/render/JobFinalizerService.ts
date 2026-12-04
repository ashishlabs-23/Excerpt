import { DatabaseService } from '../supabaseService';
import { firebaseDb } from '../firebaseService';
import { DeliveryValidator, createRenderPlan, RenderPlan } from '@excerpt/clipping-core';
import { JobStateMachine, JobStatus } from '../../utils/JobStateMachine';

export class JobFinalizerService {
  /**
   * Finalizes a job once all render jobs reach a terminal state.
   * Atomically transitions: READY_FOR_DELIVERY_VALIDATION -> FINALIZING -> COMPLETED / FAILED.
   */
  static async finalizeJob(db: DatabaseService, jobId: string, options: { force?: boolean } = {}): Promise<void> {
    console.log(`[JobFinalizer]: 🏁 Initiating fan-in delivery validation & finalization for job ${jobId}...`);

    // 1. Claim finalizing state
    const job = await db.getJob(jobId);
    if (!job) {
      console.warn(`[JobFinalizer]: Job ${jobId} not found.`);
      return;
    }

    if (!options.force && (job.status === 'completed' || job.status === 'failed')) {
      console.log(`[JobFinalizer]: Job ${jobId} already reached terminal state ${job.status}. Skipping.`);
      return;
    }

    await JobStateMachine.transition(db, jobId, JobStatus.FINALIZING, {
      progress: 95,
      stage_label: 'Validating delivery and finalizing clips',
    });

    // 2. Fetch clips for the job
    let finalClips: any[] = [];
    try {
      const fbClips = await firebaseDb.getClipsForJob(jobId);
      if (fbClips && fbClips.length > 0) finalClips = fbClips;
    } catch {}

    if (finalClips.length === 0) {
      try {
        const { data: dbClips } = await db.getSupabase()
          .from('clips')
          .select('*')
          .eq('job_id', jobId);
        if (dbClips) finalClips = dbClips;
      } catch {}
    }

    // 3. Reconstruct render plan from job payload or create standard plan
    const payload = job.payload || {};
    const renderPlan = payload.renderPlan || createRenderPlan({
      jobId,
      requestedClips: finalClips.length,
      acceptedClips: finalClips.map((c: any) => ({ id: c.id })),
    });

    // 4. Delivery Validation Stage (requires DeliveryReceipt unless explicitly relaxed in dev)
    const requireReceipt = process.env.REQUIRE_DELIVERY_RECEIPT !== 'false';
    const artifactChecks = (finalClips || []).map((c: any) => {
      const receipt = c.metadata?.delivery_receipt;
      const receiptValid = Boolean(
        receipt &&
        receipt.hasFtyp === true &&
        receipt.hasVideoStream === true &&
        Number(receipt.observedDurationSec) > 0
      );
      const fallbackValid = !requireReceipt && c.status === 'uploaded' && Boolean(c.storage_path);
      return {
        clipId: c.id,
        videoUrl: c.storage_path || c.video_url || '',
        isPlayable: receiptValid || fallbackValid,
        storageVerified: receiptValid || fallbackValid,
      };
    });

    const deliveryReport = DeliveryValidator.validate(renderPlan as any, artifactChecks);
    console.log(`[JobFinalizer]: Delivery Validation Report for ${jobId} -> Pass: ${deliveryReport.pass} (${deliveryReport.playable}/${deliveryReport.scheduled} playable)`);

    // 5. Final State Transition (never allow 0-playable-clip completion or non-standard status strings)
    const allowPartial = Boolean(payload.allowPartialDelivery);
    const isPartial = deliveryReport.playable < deliveryReport.scheduled;
    const finalPass = deliveryReport.pass && deliveryReport.playable > 0 && (!isPartial || allowPartial);

    if (!finalPass) {
      const failureReason =
        deliveryReport.playable <= 0
          ? 'Delivery validation failed: zero playable artifacts produced.'
          : (deliveryReport.reason || `Delivery validation failed (${deliveryReport.playable}/${deliveryReport.scheduled} playable).`);
      await db.updateJob(jobId, {
        status: 'failed',
        progress: 100,
        result: finalClips,
        error: failureReason,
        failed_reason: failureReason,
      });
      console.error(`[JobFinalizer]: ❌ Job ${jobId} failed delivery validation: ${failureReason}`);
    } else {
      await db.updateJob(jobId, {
        status: 'completed',
        progress: 100,
        result: finalClips,
        delivery_report: { ...deliveryReport, partial_delivery: isPartial },
      });
      console.log(`[JobFinalizer]: ✅ Job ${jobId} successfully finalized as completed!`);
    }

    // Clean up temporary job folder once delivery validation and finalization is finished
    const tempDir = require('path').join(process.cwd(), 'temp', jobId);
    try {
      const fs = require('fs');
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } catch {}
  }
}
