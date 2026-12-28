export interface FcpxmlExportInput {
  clipId: string;
  title?: string;
  src?: string;
  isSourceMedia?: boolean;
  startSec: number;
  endSec: number;
  sourceDurationSec?: number | null;
  aspectRatio?: string;
}

export interface FcpxmlHandles {
  clipStartSec: number;
  clipEndSec: number;
  clipDurationSec: number;
  handleStartSec: number;
  handleEndSec: number;
  handleDurationSec: number;
}

export function escapeXml(value: unknown): string {
  const str = value === null || value === undefined ? '' : String(value);
  return str
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\uFFFE\uFFFF]/g, '')
    .replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, (m) => (m.length === 2 ? m : ''))
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function formatFcpxmlTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return '0s';
  }
  const ticks = Math.round(seconds * 30) * 100;
  if (ticks <= 0) {
    return '0s';
  }
  return `${ticks}/3000s`;
}

export function formatFcpxmlDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return '0s';
  }
  if (seconds < 1 / 60) {
    return '100/3000s';
  }
  const ticks = Math.round(seconds * 30) * 100;
  if (ticks <= 0) {
    return '100/3000s';
  }
  return `${ticks}/3000s`;
}

export function computeFcpxmlHandles(
  startSec: number,
  endSec: number,
  sourceDurationSec?: number | null
): FcpxmlHandles {
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= Math.max(0, startSec)) {
    throw new Error('Invalid clip time range');
  }

  const clipStartSec = Math.max(0, startSec);
  const hasValidSourceDuration =
    typeof sourceDurationSec === 'number' &&
    Number.isFinite(sourceDurationSec) &&
    sourceDurationSec > 0;

  const clipEndSec = hasValidSourceDuration ? Math.min(endSec, sourceDurationSec) : endSec;
  if (clipEndSec <= clipStartSec) {
    throw new Error('Invalid clip time range');
  }

  const clipDurationSec = clipEndSec - clipStartSec;
  const handleStartSec = Math.max(0, clipStartSec - 30);
  const rawHandleEnd = clipEndSec + 30;
  const handleEndSec = hasValidSourceDuration ? Math.min(sourceDurationSec, rawHandleEnd) : rawHandleEnd;
  const handleDurationSec = Math.max(clipDurationSec, handleEndSec - handleStartSec);

  return {
    clipStartSec,
    clipEndSec,
    clipDurationSec,
    handleStartSec,
    handleEndSec,
    handleDurationSec,
  };
}

function isHttpUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !url.trim()) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function buildFcpxml19(input: FcpxmlExportInput): {
  xml: string;
  filename: string;
  handles: FcpxmlHandles;
} {
  const handles = computeFcpxmlHandles(input.startSec, input.endSec, input.sourceDurationSec);

  const isLandscape =
    input.aspectRatio === '16:9' ||
    input.aspectRatio === '1920-1080' ||
    input.aspectRatio === '1920x1080';
  const width = isLandscape ? 1920 : 1080;
  const height = isLandscape ? 1080 : 1920;

  const safeId = (String(input.clipId || '').replace(/[^a-zA-Z0-9_-]/g, '_') || 'clip').slice(0, 64);
  const filename = `clip-${safeId}.fcpxml`;

  const hasHttpSrc = isHttpUrl(input.src);
  const isCaseA = input.isSourceMedia === true && hasHttpSrc;

  const effectiveSrc = hasHttpSrc ? input.src! : `clip-${safeId}.mp4`;
  const assetStartSec = isCaseA ? handles.handleStartSec : 0;
  const assetDurationSec = isCaseA ? handles.handleDurationSec : handles.clipDurationSec;
  const assetClipStartSec = isCaseA ? handles.clipStartSec : 0;

  const rawTitle = input.title && input.title.trim().length > 0 ? input.title : `Excerpt Clip ${input.clipId}`;
  const escapedTitle = escapeXml(rawTitle);
  const escapedSrc = escapeXml(effectiveSrc);

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE fcpxml>',
    '<fcpxml version="1.9">',
    '  <resources>',
    `    <format id="r1" name="FFVideoFormat1080p30" frameDuration="100/3000s" width="${width}" height="${height}"/>`,
    `    <asset id="r2" name="${escapedTitle}" src="${escapedSrc}" start="${formatFcpxmlTime(assetStartSec)}" duration="${formatFcpxmlDuration(assetDurationSec)}" hasVideo="1" hasAudio="1" format="r1"/>`,
    '  </resources>',
    '  <library>',
    '    <event name="Excerpt Export">',
    `      <project name="${escapedTitle}">`,
    `        <sequence format="r1" duration="${formatFcpxmlDuration(handles.clipDurationSec)}" tcStart="0s" tcFormat="NDF">`,
    '          <spine>',
    `            <asset-clip name="${escapedTitle}" ref="r2" offset="0s" start="${formatFcpxmlTime(assetClipStartSec)}" duration="${formatFcpxmlDuration(handles.clipDurationSec)}" format="r1"/>`,
    '          </spine>',
    '        </sequence>',
    '      </project>',
    '    </event>',
    '  </library>',
    '</fcpxml>',
  ].join('\n');

  return { xml, filename, handles };
}
