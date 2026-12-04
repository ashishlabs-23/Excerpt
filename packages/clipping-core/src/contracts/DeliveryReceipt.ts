import { FormatProfileId } from './RenderPlan';

export interface DeliveryReceipt {
  schemaVersion: '1.0.0';
  clipId: string;
  jobId: string;
  formatProfileId: FormatProfileId;
  observedWidth: number;
  observedHeight: number;
  observedDurationSec: number;
  hasVideoStream: boolean;
  hasAudioStream: boolean;
  hasFtyp: boolean;
  mimeType: string;
  supportsRange206: boolean;
  captionVerified: boolean;
  thumbnailVerified: boolean;
  validatedAt: string;
}

export function buildDeliveryReceipt(
  input: Omit<DeliveryReceipt, 'schemaVersion' | 'validatedAt'>
): DeliveryReceipt {
  return {
    schemaVersion: '1.0.0',
    ...input,
    validatedAt: new Date().toISOString(),
  };
}
