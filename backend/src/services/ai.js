const Groq = require('groq-sdk');
require('../config');

// ── Strips <think>...</think> reasoning tags from LLM responses ───────────────
function cleanLLMOutput(text) {
  if (!text || typeof text !== 'string') return '';
  let cleaned = text;
  if (cleaned.includes('</think>')) {
    cleaned = cleaned.split('</think>').pop();
  } else if (cleaned.includes('<think>')) {
    cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, '');
    cleaned = cleaned.replace(/<think>[\s\S]*$/gi, '');
  }
  return cleaned.trim();
}

// ── Groq ──────────────────────────────────────────────────────
let groq = null;
const apiKey = process.env.GROQ_API_KEY;
console.log(apiKey ? 'GROQ_API_KEY configured' : 'GROQ_API_KEY not set — AI features disabled');
if (apiKey) { groq = new Groq({ apiKey }); console.log('Groq AI enabled'); }

// Verified active chat models from GET https://api.groq.com/openai/v1/models:
// 1. qwen/qwen3.8-27b   (general / strategic advisor)
// 2. openai/gpt-oss-120b (deep reasoning auditor)
// 3. openai/gpt-oss-20b  (ultra-fast assistant)
const KNOWN_ACTIVE_MODELS = [
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-120b',
  'openai/gpt-oss-20b'
];

const PRIMARY_MODEL = process.env.GROQ_MODEL || 'qwen/qwen3.8-27b';
const REASONING_MODEL = process.env.GROQ_REASONING_MODEL || 'openai/gpt-oss-120b';
const FAST_MODEL = process.env.GROQ_FAST_MODEL || 'openai/gpt-oss-20b';

const GROQ_MODELS = Array.from(new Set([
  PRIMARY_MODEL,
  REASONING_MODEL,
  FAST_MODEL,
  ...KNOWN_ACTIVE_MODELS
])).filter(Boolean);

function getModelForPersona(persona) {
  if (persona === 'deepseek' || persona === 'claude') return REASONING_MODEL;
  if (persona === 'fast') return FAST_MODEL;
  return PRIMARY_MODEL;
}

// Validate configured model on startup asynchronously
if (groq && process.env.NODE_ENV !== 'test') {
  (async () => {
    try {
      const list = await groq.models.list();
      const activeIds = (list.data || []).filter(m => m.active !== false).map(m => m.id);
      if (!activeIds.includes(PRIMARY_MODEL)) {
        console.warn(`Warning: Configured GROQ_MODEL '${PRIMARY_MODEL}' is not in Groq's active models list (${activeIds.filter(id => !id.includes('whisper') && !id.includes('guard')).join(', ')}). Fallback models will be attempted.`);
      } else {
        console.log(`Groq model '${PRIMARY_MODEL}' validated and active`);
      }
    } catch (err) {
      // In offline/sandboxed environments, fallback to static check
      if (!KNOWN_ACTIVE_MODELS.includes(PRIMARY_MODEL)) {
        console.warn(`Warning: Configured GROQ_MODEL '${PRIMARY_MODEL}' is not in verified active models (${KNOWN_ACTIVE_MODELS.join(', ')}).`);
      }
    }
  })();
}

async function createGroqCompletion(params) {
  if (!groq) throw new Error('Groq AI is not configured');
  const { disableReasoning = true, ...restParams } = params || {};
  const preferredModel = restParams.model || PRIMARY_MODEL;
  const modelsToTry = preferredModel
    ? Array.from(new Set([preferredModel, ...GROQ_MODELS]))
    : GROQ_MODELS;

  const buildPayloadForModel = (model, includeReasoningParams = true) => {
    const payload = { ...restParams, model };
    if (!includeReasoningParams) {
      delete payload.reasoning_effort;
      delete payload.reasoning_format;
      return payload;
    }
    if (payload.reasoning_effort === undefined) {
      if (model.startsWith('qwen/')) {
        payload.reasoning_effort = disableReasoning ? 'none' : 'low';
      } else if (model.startsWith('openai/gpt-oss')) {
        payload.reasoning_effort = 'low';
      }
    }
    return payload;
  };

  let lastErr = null;
  for (let i = 0; i < modelsToTry.length; i++) {
    const model = modelsToTry[i];
    try {
      if (i > 0) {
        console.warn(`Attempting fallback Groq model '${model}' (primary '${preferredModel}' failed: ${lastErr?.message || 'unavailable'})...`);
      }
      let completion;
      try {
        completion = await groq.chat.completions.create(buildPayloadForModel(model, true));
      } catch (innerErr) {
        const msg = String(innerErr?.message || '');
        if (innerErr?.status === 400 && /reasoning_effort|reasoning_format/i.test(msg)) {
          completion = await groq.chat.completions.create(buildPayloadForModel(model, false));
        } else {
          throw innerErr;
        }
      }
      if (i > 0) {
        console.warn(`Warning: AI request completed using fallback model '${model}' instead of preferred model '${preferredModel}'`);
      }
      return completion;
    } catch (err) {
      lastErr = err;
      const isNotFound =
        err.status === 404 ||
        err.code === 'model_not_found' ||
        err.code === 'model_decommissioned' ||
        (err.message && (
          err.message.includes('does not exist') ||
          err.message.includes('not have access') ||
          err.message.includes('decommissioned') ||
          err.message.includes('no longer supported') ||
          err.message.includes('deprecated') ||
          err.message.includes('model_not_found')
        ));
      if (isNotFound) {
        console.warn(`Groq model '${model}' not available (${err.code || err.status}: ${err.message || ''}), attempting next fallback model...`);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

// ── Privacy & Consent Helpers ─────────────────────────────────
const AI_CONSENT_ERROR = {
  error: 'Third-party AI features require your consent. Enable AI Data Sharing in Profile Settings.',
  code: 'AI_CONSENT_REQUIRED'
};

function hasAiConsent(user) {
  return Boolean(user && user.ai_consent === true);
}

/**
 * Redacts account numbers, card numbers, IFSC codes, emails, and long numeric
 * identifiers before sending text to external AI providers.
 */
function redactSensitiveText(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    // Credit/debit card numbers (13-19 digits with optional spaces/hyphens)
    .replace(/\b(?:\d[ -]*?){13,19}\b/g, '[REDACTED_CARD]')
    // Account / card references like "A/c XX1234", "Account No. 1234567890", "Card ending 4567"
    .replace(/\b((?:a\/c|acct|account|card)\s*(?:no\.?|number|ending(?:\s+in)?|#)?\s*[:\-]?\s*)([xX*\d-]{3,20})/gi, '$1[REDACTED_ACCOUNT]')
    // OTP / PIN / CVV codes
    .replace(/\b((?:otp|pin|cvv|cvc)\s*(?:is|code|:|\-)?\s*)\d{3,8}\b/gi, '$1[REDACTED_SECRET]')
    // Indian PAN numbers (5 letters + 4 digits + 1 letter)
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '[REDACTED_PAN]')
    // IFSC codes (4 letters + 0 + 6 alphanumeric)
    .replace(/\b[A-Z]{4}0[A-Z0-9]{6}\b/g, '[REDACTED_IFSC]')
    // Email addresses (preserves UPI VPAs without a TLD like merchant@ybl)
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]')
    // Standalone long numeric IDs (8-20 digits: unmasked accounts, phone numbers, UTRs)
    .replace(/\b\d{8,20}\b/g, '[REDACTED_NUMBER]');
}

// ── Langfuse v4 (native OpenTelemetry OTLP ingestion) ───────────
let langfuse = null;
const isLangfuseConfigured =
  process.env.LANGFUSE_PUBLIC_KEY &&
  process.env.LANGFUSE_PUBLIC_KEY.startsWith('pk-lf-') &&
  !process.env.LANGFUSE_PUBLIC_KEY.includes('your-') &&
  process.env.LANGFUSE_SECRET_KEY &&
  process.env.LANGFUSE_SECRET_KEY.startsWith('sk-lf-') &&
  !process.env.LANGFUSE_SECRET_KEY.includes('your-');

if (
  isLangfuseConfigured &&
  process.env.LANGFUSE_ENABLED === 'true' &&
  process.env.NODE_ENV !== 'test'
) {
  const { LangfuseClient } = require('./langfuse');
  langfuse = new LangfuseClient({
    publicKey: process.env.LANGFUSE_PUBLIC_KEY,
    secretKey: process.env.LANGFUSE_SECRET_KEY,
    baseUrl: process.env.LANGFUSE_HOST || 'https://cloud.langfuse.com'
  });
  console.log('Langfuse v4 tracing enabled');
}

module.exports = {
  groq,
  langfuse,
  GROQ_MODELS,
  getModelForPersona,
  createGroqCompletion,
  cleanLLMOutput,
  hasAiConsent,
  AI_CONSENT_ERROR,
  redactSensitiveText
};
