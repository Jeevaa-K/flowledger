// Langfuse v4 native OpenTelemetry (OTLP) tracing client
// Native HTTP/JSON exporter targeting POST /api/public/otel/v1/traces
// Supports Langfuse Cloud v4 without legacy v3 ingestion endpoints
const crypto = require('crypto');

function toAttr(k, v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { key: k, value: { intValue: v } } : { key: k, value: { doubleValue: v } };
  }
  if (typeof v === 'boolean') return { key: k, value: { boolValue: v } };
  return { key: k, value: { stringValue: typeof v === 'object' ? JSON.stringify(v) : String(v) } };
}

class LangfuseTrace {
  constructor(client, { name, input, userId, sessionId, metadata } = {}) {
    this.client = client;
    this.traceId = crypto.randomBytes(16).toString('hex');
    this.spanId = crypto.randomBytes(8).toString('hex');
    this.name = name || 'chat';
    this.userId = userId ? String(userId) : undefined;
    this.sessionId = sessionId ? String(sessionId) : undefined;
    this.input = input;
    this.output = undefined;
    this.metadata = metadata || {};
    this.startTimeUnixNano = String(Date.now() * 1000000);
    this.endTimeUnixNano = undefined;
    this.generations = [];
    this._flushed = false;
  }

  generation({ name, model, input, modelParameters, metadata } = {}) {
    const gen = new LangfuseGeneration(this, { name, model, input, modelParameters, metadata });
    this.generations.push(gen);
    return gen;
  }

  update({ output, metadata } = {}) {
    if (output !== undefined) this.output = output;
    if (metadata) Object.assign(this.metadata, metadata);
    this.endTimeUnixNano = String(Date.now() * 1000000);
    this.flush();
    return this;
  }

  flush() {
    if (this._flushed) return Promise.resolve();
    this._flushed = true;
    if (!this.endTimeUnixNano) this.endTimeUnixNano = String(Date.now() * 1000000);
    return this.client.sendTrace(this);
  }
}

class LangfuseGeneration {
  constructor(trace, { name, model, input, modelParameters, metadata } = {}) {
    this.trace = trace;
    this.spanId = crypto.randomBytes(8).toString('hex');
    this.name = name || 'llm-generation';
    this.model = model || 'llm';
    this.input = input;
    this.output = undefined;
    this.modelParameters = modelParameters || {};
    this.metadata = metadata || {};
    this.usage = {};
    this.startTimeUnixNano = String(Date.now() * 1000000);
    this.endTimeUnixNano = undefined;
  }

  end({ output, usage, metadata } = {}) {
    if (output !== undefined) this.output = output;
    if (usage) this.usage = usage;
    if (metadata) Object.assign(this.metadata, metadata);
    this.endTimeUnixNano = String(Date.now() * 1000000);
    return this;
  }
}

class LangfuseClient {
  constructor({ publicKey, secretKey, baseUrl } = {}) {
    this.publicKey = publicKey;
    this.secretKey = secretKey;
    this.baseUrl = (baseUrl || 'https://cloud.langfuse.com').replace(/\/+$/, '');
    this.authHeader = 'Basic ' + Buffer.from(this.publicKey + ':' + this.secretKey).toString('base64');
  }

  trace(params) {
    return new LangfuseTrace(this, params);
  }

  async sendTrace(trace) {
    try {
      const rootAttrs = [
        toAttr('user.id', trace.userId),
        toAttr('session.id', trace.sessionId),
        toAttr('langfuse.trace.name', trace.name),
        toAttr('input', trace.input),
        toAttr('output', trace.output)
      ];
      if (trace.metadata) {
        for (const [k, v] of Object.entries(trace.metadata)) {
          rootAttrs.push(toAttr(`metadata.${k}`, v));
        }
      }

      const spans = [
        {
          traceId: trace.traceId,
          spanId: trace.spanId,
          name: trace.name,
          kind: 1, // SPAN_KIND_INTERNAL
          startTimeUnixNano: trace.startTimeUnixNano,
          endTimeUnixNano: trace.endTimeUnixNano || String(Date.now() * 1000000),
          attributes: rootAttrs.filter(Boolean),
          status: { code: 1 }
        }
      ];

      for (const gen of trace.generations) {
        const genAttrs = [
          toAttr('user.id', trace.userId),
          toAttr('session.id', trace.sessionId),
          toAttr('gen_ai.system', 'groq'),
          toAttr('gen_ai.request.model', gen.model),
          toAttr('gen_ai.response.model', gen.model),
          toAttr('model', gen.model),
          toAttr('gen_ai.prompt', gen.input),
          toAttr('gen_ai.completion', gen.output),
          toAttr('input', gen.input),
          toAttr('output', gen.output),
          toAttr('gen_ai.usage.input_tokens', gen.usage?.promptTokens || gen.usage?.prompt_tokens),
          toAttr('gen_ai.usage.output_tokens', gen.usage?.completionTokens || gen.usage?.completion_tokens),
          toAttr('gen_ai.usage.total_tokens', (gen.usage?.promptTokens || gen.usage?.prompt_tokens || 0) + (gen.usage?.completionTokens || gen.usage?.completion_tokens || 0))
        ];
        if (gen.metadata) {
          for (const [k, v] of Object.entries(gen.metadata)) {
            genAttrs.push(toAttr(`metadata.${k}`, v));
          }
        }

        spans.push({
          traceId: trace.traceId,
          spanId: gen.spanId,
          parentSpanId: trace.spanId,
          name: gen.name,
          kind: 3, // SPAN_KIND_CLIENT
          startTimeUnixNano: gen.startTimeUnixNano,
          endTimeUnixNano: gen.endTimeUnixNano || String(Date.now() * 1000000),
          attributes: genAttrs.filter(Boolean),
          status: { code: 1 }
        });
      }

      const payload = {
        resourceSpans: [
          {
            resource: { attributes: [toAttr('service.name', 'flowledger')] },
            scopeSpans: [{ scope: { name: 'flowledger-ai' }, spans }]
          }
        ]
      };

      const res = await fetch(`${this.baseUrl}/api/public/otel/v1/traces`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': this.authHeader,
          'x-langfuse-ingestion-version': '4'
        },
        body: JSON.stringify(payload)
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        console.warn(`[Langfuse] Ingestion warning (status ${res.status}):`, text.slice(0, 200));
      }
    } catch (err) {
      console.warn('[Langfuse] Failed to export trace:', err.message);
    }
  }

  async flushAsync() {
    return Promise.resolve();
  }
}

module.exports = { LangfuseClient };
