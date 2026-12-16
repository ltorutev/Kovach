/** One span as read back from a trace.jsonl line (OTLP JSON). Only what the summary needs. */
export interface TraceSpan {
  name: string;
  spanId: string;
  parentSpanId: string | undefined;
  startMs: number;
  endMs: number;
  status: { code?: number; message?: string };
  attributes: Record<string, string | number | boolean | string[]>;
  resource: Record<string, string | number | boolean | string[]>;
}

type OtlpValue = {
  stringValue?: string;
  intValue?: number | string;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values?: OtlpValue[] };
};
type OtlpKeyValue = { key: string; value: OtlpValue };

function toValue(value: OtlpValue): string | number | boolean | string[] {
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.intValue !== undefined) return Number(value.intValue);
  if (value.doubleValue !== undefined) return value.doubleValue;
  if (value.boolValue !== undefined) return value.boolValue;
  return (value.arrayValue?.values ?? []).map((v) => String(toValue(v)));
}

function toRecord(list: OtlpKeyValue[] | undefined): TraceSpan['attributes'] {
  return Object.fromEntries((list ?? []).map((kv) => [kv.key, toValue(kv.value)]));
}

/** Reads every span of a trace file, sorted by `kovach.seq` (start order). Lines that cannot be read are counted. */
export function parseTrace(fileText: string): { spans: TraceSpan[]; invalid: number } {
  const spans: TraceSpan[] = [];
  let invalid = 0;
  for (const raw of fileText.split('\n')) {
    if (raw.trim() === '') continue;
    try {
      const request = JSON.parse(raw) as {
        resourceSpans: {
          resource?: { attributes?: OtlpKeyValue[] };
          scopeSpans: {
            spans: {
              name: string;
              spanId: string;
              parentSpanId?: string;
              startTimeUnixNano: string;
              endTimeUnixNano: string;
              status?: { code?: number; message?: string };
              attributes?: OtlpKeyValue[];
            }[];
          }[];
        }[];
      };
      for (const rs of request.resourceSpans) {
        const resource = toRecord(rs.resource?.attributes);
        for (const ss of rs.scopeSpans) {
          for (const s of ss.spans) {
            spans.push({
              name: s.name,
              spanId: s.spanId,
              parentSpanId: s.parentSpanId === undefined || s.parentSpanId === '' ? undefined : s.parentSpanId,
              startMs: Number(BigInt(s.startTimeUnixNano) / 1_000_000n),
              endMs: Number(BigInt(s.endTimeUnixNano) / 1_000_000n),
              status: s.status ?? {},
              attributes: toRecord(s.attributes),
              resource,
            });
          }
        }
      }
    } catch {
      invalid++;
    }
  }
  const seq = (span: TraceSpan) => Number(span.attributes['kovach.seq'] ?? Number.MAX_SAFE_INTEGER);
  spans.sort((a, b) => seq(a) - seq(b));
  return { spans, invalid };
}

const clip = (text: string, max = 90): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};
const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)}s`;
const ERROR = 2;

/** Turns a trace file into a short timeline a person can read. */
export function summarizeTrace(fileText: string): string {
  const { spans, invalid } = parseTrace(fileText);
  const out: string[] = [];
  const root = spans.find((span) => span.parentSpanId === undefined);

  if (root !== undefined) {
    const r = root.resource;
    out.push(
      `Run ${String(r['kovach.run.id'])}  project=${String(r['kovach.project.id'])}  model=${String(root.attributes['gen_ai.request.model'])}  max rounds=${String(root.attributes['kovach.run.max_iterations'])}` +
        (root.attributes['kovach.run.max_attempts'] === undefined
          ? ''
          : `  max attempts=${String(root.attributes['kovach.run.max_attempts'])}`),
    );
  }
  for (const span of spans) {
    const a = span.attributes;
    const ms = span.endMs - span.startMs;
    if (span.name === 'agent.attempt') {
      out.push(`Attempt ${String(a['kovach.attempt'])}:`);
    } else if (span.name === 'validation.run') {
      const verdict = a['kovach.validation.passed'] === true ? 'passed' : 'FAILED';
      out.push(
        `  check ${verdict} (exit ${String(a['kovach.validation.exit_code'] ?? '?')}): ${clip(String(a['kovach.validation.output'] ?? ''), 120)}  [${seconds(ms)}]`,
      );
    } else if (span.name === 'agent.review') {
      const verdict =
        a['kovach.review.valid'] === false
          ? 'INVALID ANSWER'
          : `${String(a['kovach.review.blocking_issues'])} blocking, ${String(a['kovach.review.minor_issues'])} minor` +
            (Number(a['kovach.review.discarded_issues'] ?? 0) > 0
              ? `, ${String(a['kovach.review.discarded_issues'])} discarded`
              : '');
      out.push(
        `  review by ${String(a['gen_ai.response.model'] ?? a['gen_ai.request.model'])}: ${verdict}  $${String(a['kovach.cost.usd'])}  [${seconds(ms)}]`,
      );
    } else if (span.name.startsWith('chat ')) {
      const answered =
        a['gen_ai.response.model'] === undefined ? '' : `  answered by ${String(a['gen_ai.response.model'])}`;
      out.push(
        `Round ${String(a['kovach.iteration'])}: ${seconds(ms)}  finish=${String(a['gen_ai.response.finish_reasons'])}  ` +
          `in(hit/miss)=${String(a['kovach.cache.hit_tokens'])}/${String(a['kovach.cache.miss_tokens'])}  ` +
          `out=${String(a['gen_ai.usage.output_tokens'])}  $${String(a['kovach.cost.usd'])} (${String(a['kovach.cost.tariff'])})${answered}`,
      );
    } else if (span.name.startsWith('execute_tool ')) {
      const failed = span.status.code === ERROR ? '  FAILED' : '';
      out.push(
        `  tool ${String(a['gen_ai.tool.name'])}(${clip(String(a['gen_ai.tool.call.arguments'] ?? ''), 60)}) → ` +
          `${clip(String(a['gen_ai.tool.call.result'] ?? ''))}  [${seconds(ms)}]${failed}`,
      );
    }
  }
  if (root !== undefined) {
    const a = root.attributes;
    const total = seconds(root.endMs - root.startMs);
    if (root.status.code === ERROR) {
      out.push(
        `FAILED after ${String(a['kovach.run.iterations'])} rounds (${String(a['error.type'])}): ${clip(root.status.message ?? '', 200)}  [${total}]`,
      );
    } else {
      const attempts = a['kovach.run.attempts'] === undefined ? '' : `${String(a['kovach.run.attempts'])} attempts, `;
      out.push(
        `End (${String(a['kovach.run.stop_reason'])}): ${attempts}${String(a['kovach.run.iterations'])} rounds, $${String(a['kovach.run.cost.usd'])}, ${total}.`,
      );
    }
  } else if (spans.length > 0) {
    out.push('(no root span: the run did not finish or the file is incomplete)');
  }
  if (invalid > 0) out.push(`(${invalid} line${invalid === 1 ? '' : 's'} could not be read)`);
  return out.join('\n');
}
