import { createObserveModule } from "@nestjs/observe";

export function isObserveEnabled(): boolean {
  const hasCredentials = Boolean(
    process.env.OBSERVE_APP_KEY?.trim() &&
    process.env.OBSERVE_APP_SECRET?.trim(),
  );
  if (!hasCredentials) return false;
  // @nestjs/observe spawns a background worker_threads flush loop that freezes
  // between Vercel Serverless Function invocations, causing ETIMEDOUT errors
  // on warm container reuse and extra CPU/memory overhead.
  if (
    process.env.VERCEL === "1" &&
    process.env.OBSERVE_ALLOW_SERVERLESS !== "true"
  ) {
    return false;
  }
  return true;
}

export const { ObserveModule, ObserveInstrument } = createObserveModule({
  sourceContext: false,
});
