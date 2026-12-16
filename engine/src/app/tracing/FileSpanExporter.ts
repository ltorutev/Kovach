import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';

const decoder = new TextDecoder();

/**
 * Writes each finished span as one line of OTLP JSON (an ExportTraceServiceRequest holding that span).
 * This file is the source of truth for evals and checks (ADR-0003); viewers are optional.
 *
 * Appends synchronously: used with a SimpleSpanProcessor, a crash loses no span that had already ended.
 */
export class FileSpanExporter implements SpanExporter {
  private stopped = false;

  constructor(readonly filePath: string) {
    mkdirSync(dirname(filePath), { recursive: true });
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    if (this.stopped) {
      resultCallback({ code: ExportResultCode.FAILED, error: new Error('FileSpanExporter is shut down.') });
      return;
    }
    try {
      const lines = spans.map((span) => {
        const bytes = JsonTraceSerializer.serializeRequest([span]);
        if (bytes === undefined) throw new Error(`Could not serialize span ${span.name}.`);
        return decoder.decode(bytes);
      });
      if (lines.length > 0) appendFileSync(this.filePath, `${lines.join('\n')}\n`, 'utf8');
      resultCallback({ code: ExportResultCode.SUCCESS });
    } catch (error) {
      resultCallback({
        code: ExportResultCode.FAILED,
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  shutdown(): Promise<void> {
    this.stopped = true;
    return Promise.resolve();
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}
