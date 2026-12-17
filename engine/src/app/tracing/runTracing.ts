import { join } from 'node:path';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-grpc';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, SimpleSpanProcessor, TracerProvider, type SpanProcessor } from '@opentelemetry/sdk-trace';
import { RESOURCE } from './attributes.js';
import { FileSpanExporter } from './FileSpanExporter.js';
import { OtelTraceSink } from './OtelTraceSink.js';
import type { TraceSink } from './TraceEvent.js';
import { WarnOnceExporter } from './WarnOnceExporter.js';

export const VIEWER_MAX_QUEUE_SIZE = 5_000;
const VIEWER_EXPORT_TIMEOUT_MS = 5_000;
const SAFE_SEGMENT = /^[a-z0-9][a-z0-9-]{0,127}$/i;

export interface RunTracingOptions {
  projectId: string;
  runId: string;

  runsDir: string;

  otlpEndpoint?: string;
  secrets: readonly string[];

  warn: (message: string) => void;
  viewerExportTimeoutMs?: number;
}

export interface RunTracing {
  sink: TraceSink;

  traceId: () => string | undefined;
  dir: string;
  traceFile: string;
  messagesFile: string;

  shutdown: () => Promise<void>;
}

export function startRunTracing(options: RunTracingOptions): RunTracing {
  for (const [name, value] of [
    ['projectId', options.projectId],
    ['runId', options.runId],
  ] as const) {
    if (!SAFE_SEGMENT.test(value)) throw new Error(`${name} "${value}" cannot be used as a folder name.`);
  }
  const dir = join(options.runsDir, options.projectId, options.runId);
  const traceFile = join(dir, 'trace.jsonl');
  const messagesFile = join(dir, 'messages.jsonl');

  const spanProcessors: SpanProcessor[] = [new SimpleSpanProcessor({ exporter: new FileSpanExporter(traceFile) })];
  const endpoint = options.otlpEndpoint?.trim();
  let viewer: WarnOnceExporter | undefined;
  if (endpoint !== undefined && endpoint !== '') {
    const timeoutMillis = options.viewerExportTimeoutMs ?? VIEWER_EXPORT_TIMEOUT_MS;
    const grpc = new OTLPTraceExporter({ url: endpoint, timeoutMillis });
    viewer = new WarnOnceExporter(grpc, endpoint, options.warn);
    spanProcessors.push(
      new BatchSpanProcessor({
        exporter: viewer,
        maxQueueSize: VIEWER_MAX_QUEUE_SIZE,
        exportTimeoutMillis: timeoutMillis,
      }),
    );
  }

  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      [RESOURCE.serviceName]: 'kovach',
      [RESOURCE.phoenixProject]: options.projectId,
      [RESOURCE.projectId]: options.projectId,
      [RESOURCE.runId]: options.runId,
    }),
    spanProcessors,
  });

  const sink = new OtelTraceSink({
    tracer: provider.getTracer('kovach'),
    messagesFile,
    secrets: options.secrets,
  });

  const shutdown = async (): Promise<void> => {
    try {
      await provider.shutdown();
    } catch (error) {
      if (viewer === undefined) throw error;
      viewer.warn(error instanceof Error ? error.message : String(error));
    }
  };

  return { sink, traceId: () => sink.traceId, dir, traceFile, messagesFile, shutdown };
}
