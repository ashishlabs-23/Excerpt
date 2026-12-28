import { fetchPexelsVerticalClip } from '../services/media/StockBRollService';
import os from 'os';
import path from 'path';

describe('StockBRollService (opt-in Pexels vertical B-roll)', () => {
  const prevKey = process.env.PEXELS_API_KEY;

  afterEach(() => {
    if (prevKey === undefined) delete process.env.PEXELS_API_KEY;
    else process.env.PEXELS_API_KEY = prevKey;
  });

  it('returns null cleanly when PEXELS_API_KEY is unset', async () => {
    delete process.env.PEXELS_API_KEY;
    const out = path.join(os.tmpdir(), `pexels-unset-${Date.now()}.mp4`);
    await expect(fetchPexelsVerticalClip('city lights', out)).resolves.toBeNull();
  });

  it('returns null cleanly when query is empty', async () => {
    process.env.PEXELS_API_KEY = 'test-key';
    const out = path.join(os.tmpdir(), `pexels-empty-${Date.now()}.mp4`);
    await expect(fetchPexelsVerticalClip('   ', out)).resolves.toBeNull();
  });
});
