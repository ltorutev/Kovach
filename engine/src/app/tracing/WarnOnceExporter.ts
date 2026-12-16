import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';

/**
 * Wraps the viewer's exporter. The viewer is optional, so a failed export must not stop the run, but it must not
 * be swallowed in silence either: the first failure is reported once, the rest are only counted.
 */
export class WarnOnceExporter implements SpanExporter {
  private warned = false;
  failures = 0;

  constructor(
    private readonly inner: SpanExporter,
    private readonly describe: string,
    private readonly warnFn: (message: string) => void,
  ) {}

  /** Reports a viewer problem, only the first time. Also used when the final flush times out. */
  warn(reason: string): void {
    if (this.warned) return;
    this.warned = true;
    this.warnFn(
      `Trace viewer at ${this.describe} is not receiving spans (${reason}). The run goes on; the trace file is complete.`,
    );
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.inner.export(spans, (result) => {
      if (result.code !== ExportResultCode.SUCCESS) {
        this.failures++;
        this.warn(result.error?.message ?? 'unknown error');
      }
      resultCallback(result);
    });
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }
}
