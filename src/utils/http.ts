export async function parseApiError(res: Response, fallback: string): Promise<string> {
  try {
    const rawText = await res.text();
    const trimmed = rawText.trim();
    if (trimmed) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (
          parsed &&
          typeof parsed === 'object' &&
          'error' in parsed &&
          typeof (parsed as { error?: unknown }).error === 'string' &&
          (parsed as { error: string }).error.trim().length > 0
        ) {
          return (parsed as { error: string }).error.trim();
        }
      } catch {
        // Non-JSON error body (e.g., proxy HTML 502/503 page) — return clean fallback message.
      }
    }
  } catch {
    // Ignore body read failures and fall back to status message.
  }
  return res.status > 0 ? `${fallback} (HTTP ${res.status})` : fallback;
}

export async function readResponseJsonSafe<T = Record<string, unknown>>(
  res: Response,
  fallback: string
): Promise<T> {
  let rawText = '';
  try {
    rawText = await res.text();
  } catch {
    throw new Error(
      res.status > 0
        ? `${fallback} (unable to read server response, HTTP ${res.status})`
        : `${fallback} (unable to read server response)`
    );
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error(
      res.status > 0
        ? `${fallback} (empty server response, HTTP ${res.status})`
        : `${fallback} (empty server response)`
    );
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    throw new Error(
      res.status > 0
        ? `${fallback} (unexpected server response, HTTP ${res.status})`
        : `${fallback} (unexpected server response)`
    );
  }
}
