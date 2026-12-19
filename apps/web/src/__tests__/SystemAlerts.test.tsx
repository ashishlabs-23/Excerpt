import { executeAlertAction } from '../components/SystemAlerts';

describe('SystemAlerts executeAlertAction', () => {
  it('returns ok: true on 2xx response and sends x-admin-secret header when provided', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    const mockFetch = async (url: string, init?: RequestInit) => {
      capturedUrl = url;
      capturedInit = init;
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true }),
      } as Response;
    };

    const result = await executeAlertAction('alert-42', 'acknowledge', {
      adminSecret: '  top-secret  ',
      fetchFn: mockFetch,
    });

    expect(result).toEqual({ ok: true });
    expect(capturedUrl).toBe('/api/system/alerts/alert-42/acknowledge');
    expect(capturedInit?.method).toBe('POST');
    expect((capturedInit?.headers as Record<string, string>)['x-admin-secret']).toBe('top-secret');
  });

  it('surfaces clear unauthorized message on 403 instead of swallowing', async () => {
    const mockFetch = async () =>
      ({
        ok: false,
        status: 403,
        json: async () => ({ error: 'Forbidden' }),
      }) as Response;

    const result = await executeAlertAction('alert-1', 'resolve', {
      fetchFn: mockFetch,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('403');
    expect(result.error).toContain('x-admin-secret');
  });

  it('surfaces non-2xx HTTP error when response body is not JSON', async () => {
    const mockFetch = async () =>
      ({
        ok: false,
        status: 500,
        json: async () => {
          throw new Error('Unexpected token');
        },
      }) as Response;

    const result = await executeAlertAction('alert-2', 'acknowledge', {
      fetchFn: mockFetch,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('HTTP 500');
  });

  it('surfaces network errors instead of swallowing them', async () => {
    const mockFetch = async () => {
      throw new Error('Failed to fetch');
    };

    const result = await executeAlertAction('alert-3', 'resolve', {
      fetchFn: mockFetch,
    });

    expect(result).toEqual({ ok: false, error: 'Failed to fetch' });
  });
});
