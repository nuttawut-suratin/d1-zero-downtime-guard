/**
 * Runs HTTP smoke checks against critical routes after deploy.
 */
export async function runSmokeChecks(
  urls,
  { timeoutMs = 8000, expectedStatus = 200, fetchImpl = fetch } = {}
) {
  const results = [];

  for (const url of urls) {
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchImpl(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
      });
      const latencyMs = Date.now() - started;
      const ok = response.status === expectedStatus;
      results.push({
        url,
        status: response.status,
        ok,
        latencyMs,
        error: ok ? null : `Expected HTTP ${expectedStatus}, got HTTP ${response.status}`,
      });
    } catch (err) {
      const latencyMs = Date.now() - started;
      results.push({
        url,
        status: null,
        ok: false,
        latencyMs,
        error: err?.name === "AbortError" ? `Timed out after ${timeoutMs}ms` : String(err?.message ?? err),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    passed: results.every((r) => r.ok),
    results,
  };
}
