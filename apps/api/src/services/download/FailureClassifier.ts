import { FailureCategory } from './types';

export class FailureClassifier {
  public static classify(errorMsg: string, httpStatus?: number): FailureCategory {
    const lines = (errorMsg || '')
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean)
      .filter(l => !/^\[(debug|info)\]/i.test(l) && !/Command-line config:/i.test(l));
    const errorLines = lines.filter(l => /\bERROR:/i.test(l) && !/^WARNING:/i.test(l));
    if (errorLines.length > 0) {
      const errorLinesCategory = this.classifyText(errorLines.join('\n'), httpStatus);
      if (errorLinesCategory !== 'UNKNOWN') {
        return errorLinesCategory;
      }
    }

    return this.classifyText(lines.join('\n'), httpStatus);
  }

  private static classifyText(errorMsg: string, httpStatus?: number): FailureCategory {
    const status = httpStatus ?? this.extractHttpStatus(errorMsg);
    if (status === 429) return 'HTTP_429';

    const msg = (errorMsg || '').toLowerCase();

    // Regional block (check before generic "video unavailable")
    if (
      msg.includes('unavailable in your country') ||
      msg.includes('geo-restricted') ||
      msg.includes('not made this video available in your country')
    ) {
      return 'REGIONAL_BLOCK';
    }

    // PO Token required
    if (
      msg.includes('po token') ||
      msg.includes('po_token') ||
      msg.includes('proof of origin') ||
      msg.includes('visitordata') ||
      msg.includes('gds token required')
    ) {
      return 'PO_TOKEN_REQUIRED';
    }

    // Bot detection / HTTP 403
    if (
      msg.includes('sign in to confirm you') ||
      msg.includes("confirm you're not a bot") ||
      msg.includes('confirm you\u2019re not a bot') ||
      msg.includes('not a robot') ||
      msg.includes('bot detection') ||
      msg.includes('cookies are no longer valid') ||
      msg.includes('http error 403') ||
      status === 403
    ) {
      return 'BOT_DETECTION';
    }

    // Login / Age-restricted
    if (
      msg.includes('login required') ||
      msg.includes('sign in to verify your age') ||
      msg.includes('age-restricted')
    ) {
      return 'LOGIN_REQUIRED';
    }

    // Format unavailable
    if (
      msg.includes('requested format is not available') ||
      msg.includes('no video formats found')
    ) {
      return 'FORMAT_UNAVAILABLE';
    }

    // Private / removed / unavailable video
    if (
      msg.includes('private video') ||
      msg.includes('this video is private') ||
      msg.includes('video unavailable') ||
      msg.includes('video is unavailable') ||
      msg.includes('this video has been removed') ||
      msg.includes('account associated with this video has been terminated') ||
      msg.includes('join this channel') ||
      msg.includes('premieres in') ||
      msg.includes('members-only') ||
      status === 410 ||
      status === 404 ||
      status === 400
    ) {
      return 'PRIVATE_VIDEO';
    }

    if (msg.includes('too many requests') || msg.includes('http error 429')) {
      return 'HTTP_429';
    }

    if (msg.includes('killed_throttled') || msg.includes('download was too slow')) {
      return 'TIMEOUT';
    }

    if (
      msg.includes('timeout') ||
      msg.includes('timed out') ||
      msg.includes('network is unreachable') ||
      msg.includes('econnreset')
    ) {
      return 'NETWORK';
    }

    if (msg.includes('merge failed')) return 'MERGE_ERROR';

    return 'UNKNOWN';
  }

  public static isFastFailCategory(category: FailureCategory, hasCookies: boolean): boolean {
    if (
      category === 'PRIVATE_VIDEO' ||
      category === 'REGIONAL_BLOCK' ||
      category === 'PO_TOKEN_REQUIRED' ||
      category === 'FORMAT_UNAVAILABLE'
    ) {
      return true;
    }
    if ((category === 'BOT_DETECTION' || category === 'LOGIN_REQUIRED') && !hasCookies) {
      return true;
    }
    return false;
  }

  public static extractHttpStatus(errorMsg: string): number | undefined {
    const match = (errorMsg || '').match(/HTTP Error (\d+)/i) || (errorMsg || '').match(/\bstatus (\d{3})\b/i);
    return match ? parseInt(match[1], 10) : undefined;
  }

  public static extractConciseError(errorMsg: string): string {
    const lines = (errorMsg || '')
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean);
    const errorLines = lines.filter(l => /\bERROR:/i.test(l));
    if (errorLines.length > 0) {
      return errorLines[errorLines.length - 1];
    }
    const safeLines = lines.filter(
      l =>
        !/^\[(debug|info)\]/i.test(l) &&
        !/Command-line config:/i.test(l) &&
        !l.includes('/app/temp/') &&
        !l.includes('--extractor-args')
    );
    return safeLines[0] || '';
  }
}
