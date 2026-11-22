'use client';

import { useState, useCallback } from 'react';
import { telemetry } from './telemetry';

export type ApiState<T> =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'success'; data: T }
  | { status: 'error'; message: string; code?: number };

interface UseApiOptions<T> {
  onSuccess?: (data: T) => void;
  onError?: (message: string, code?: number) => void;
  /** Endpoint label used for telemetry error reporting. */
  endpointLabel?: string;
}

export function useApi<T, Args extends unknown[]>(
  apiFn: (...args: Args) => Promise<T>,
  options?: UseApiOptions<T>
): {
  state: ApiState<T>;
  execute: (...args: Args) => Promise<T | undefined>;
  reset: () => void;
} {
  const [state, setState] = useState<ApiState<T>>({ status: 'idle' });

  const execute = useCallback(
    async (...args: Args): Promise<T | undefined> => {
      setState({ status: 'loading' });

      try {
        const data = await apiFn(...args);
        setState({ status: 'success', data });
        options?.onSuccess?.(data);
        return data;
      } catch (err: unknown) {
        let message = 'An unexpected error occurred.';
        let code: number | undefined;

        if (err instanceof Response) {
          code = err.status;
          message = `Request failed with status ${err.status}`;
        } else if (err instanceof Error) {
          message = err.message;
        }

        // Report to telemetry
        telemetry.track({
          type: 'api_error',
          endpoint: options?.endpointLabel ?? 'unknown',
          statusCode: code ?? 0,
          message,
        });

        setState({ status: 'error', message, code });
        options?.onError?.(message, code);
        return undefined;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [apiFn]
  );

  const reset = useCallback(() => {
    setState({ status: 'idle' });
  }, []);

  return { state, execute, reset };
}
