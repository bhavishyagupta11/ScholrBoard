import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import AiChatHistory from '../../models/AiChatHistory.js';
import {
  sendChatMessage,
  buildGenerationConfig,
  setGeminiClientFactoryForTest,
} from '../../controllers/aiController.js';
import { requestLogger } from '../../middleware/requestLogger.js';

const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(c) { out.statusCode = c; return this; },
    json(j) { out.body = j; return this; },
  };
};

describe('V14 AI Coach Chat Reliability & History Integrity', () => {
  const userId = '507f1f77bcf86cd799439088';
  const origNodeEnv = process.env.NODE_ENV;
  const origPrimary = process.env.GEMINI_PRIMARY_MODEL;
  const origFallback = process.env.GEMINI_FALLBACK_MODELS;
  const origKey = process.env.GEMINI_API_KEY;
  const origFirstTimeout = process.env.AI_CHAT_FIRST_MODEL_TIMEOUT_MS;
  const origModelTimeout = process.env.AI_CHAT_MODEL_TIMEOUT_MS;
  const origTotalBudget = process.env.AI_CHAT_TOTAL_BUDGET_MS;

  const origCreate = AiChatHistory.create;
  const origFindOne = AiChatHistory.findOne;

  let createdDocs;
  let storedDoc;

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    createdDocs = [];
    storedDoc = null;
    process.env.GEMINI_PRIMARY_MODEL = 'gemini-3.8-flash';
    process.env.GEMINI_FALLBACK_MODELS = 'gemini-3.6-flash,gemini-3.5-flash-lite';
    delete process.env.AI_CHAT_FIRST_MODEL_TIMEOUT_MS;
    delete process.env.AI_CHAT_MODEL_TIMEOUT_MS;
    delete process.env.AI_CHAT_TOTAL_BUDGET_MS;

    AiChatHistory.create = async (payload) => {
      const doc = {
        _id: new mongoose.Types.ObjectId(),
        ...payload,
        savedCount: 1,
        async save() { this.savedCount++; return this; },
      };
      createdDocs.push(doc);
      storedDoc = doc;
      return doc;
    };
    AiChatHistory.findOne = async ({ _id }) => {
      if (storedDoc && String(storedDoc._id) === String(_id)) return storedDoc;
      return null;
    };
  });

  afterEach(() => {
    setGeminiClientFactoryForTest(null);
    AiChatHistory.create = origCreate;
    AiChatHistory.findOne = origFindOne;
    if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv; else delete process.env.NODE_ENV;
    if (origPrimary !== undefined) process.env.GEMINI_PRIMARY_MODEL = origPrimary; else delete process.env.GEMINI_PRIMARY_MODEL;
    if (origFallback !== undefined) process.env.GEMINI_FALLBACK_MODELS = origFallback; else delete process.env.GEMINI_FALLBACK_MODELS;
    if (origKey !== undefined) process.env.GEMINI_API_KEY = origKey; else delete process.env.GEMINI_API_KEY;
    if (origFirstTimeout !== undefined) process.env.AI_CHAT_FIRST_MODEL_TIMEOUT_MS = origFirstTimeout; else delete process.env.AI_CHAT_FIRST_MODEL_TIMEOUT_MS;
    if (origModelTimeout !== undefined) process.env.AI_CHAT_MODEL_TIMEOUT_MS = origModelTimeout; else delete process.env.AI_CHAT_MODEL_TIMEOUT_MS;
    if (origTotalBudget !== undefined) process.env.AI_CHAT_TOTAL_BUDGET_MS = origTotalBudget; else delete process.env.AI_CHAT_TOTAL_BUDGET_MS;
  });

  it('fails over once immediately from failing primary model to healthy fallback while preserving history', async () => {
    const attempts = [];
    setGeminiClientFactoryForTest(() => ({
      getGenerativeModel: ({ model }) => ({
        startChat: ({ history }) => ({
          sendMessage: async (msg) => {
            attempts.push({ model, historyLen: history.length, msg });
            if (model === 'gemini-3.8-flash') {
              throw new Error('503 Service Unavailable');
            }
            if (model === 'gemini-3.6-flash') {
              throw new Error('429 Resource Exhausted quota');
            }
            return {
              response: {
                text: () => `Answered via ${model}: Deloitte HCE preparation plan`,
                usageMetadata: { totalTokenCount: 120 },
              },
            };
          },
        }),
      }),
    }));

    const res = makeRes();
    await sendChatMessage(
      { user: { _id: userId }, body: { message: 'Tell me about Deloitte HCE role?' } },
      res
    );

    assert.equal(res.out.statusCode, 200);
    assert.equal(res.out.body.success, true);
    assert.equal(res.out.body.modelUsed, 'gemini-3.5-flash-lite');
    assert.deepEqual(
      attempts.map((a) => a.model),
      ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'],
      'Primary/fallback models must fail over immediately without repeating failing primary model'
    );
    assert.equal(createdDocs.length, 1);
    assert.equal(createdDocs[0].messages.length, 2);

    // Follow-up turn sends history through fallback seamlessly
    const res2 = makeRes();
    await sendChatMessage(
      { user: { _id: userId }, body: { message: 'What interview rounds should I expect?', conversationId: createdDocs[0]._id } },
      res2
    );
    assert.equal(res2.out.statusCode, 200);
    assert.equal(storedDoc.messages.length, 4);
    assert.equal(attempts[attempts.length - 1].historyLen, 2);
  });

  it('returns 503 GEMINI_API_KEY_NOT_CONFIGURED instead of mock JSON or saving bogus history', async () => {
    delete process.env.GEMINI_API_KEY;
    setGeminiClientFactoryForTest(null);

    const res = makeRes();
    await sendChatMessage(
      { user: { _id: userId }, body: { message: 'Hello coach' } },
      res
    );

    assert.equal(res.out.statusCode, 503);
    assert.equal(res.out.body.success, false);
    assert.equal(res.out.body.code, 'GEMINI_API_KEY_NOT_CONFIGURED');
    assert.equal(createdDocs.length, 0, 'Must not persist orphan AiChatHistory on config error');
  });

  it('returns 504 AI_TIMEOUT cleanly without saving orphan or duplicate error history', async () => {
    process.env.AI_CHAT_FIRST_MODEL_TIMEOUT_MS = '20';
    process.env.AI_CHAT_MODEL_TIMEOUT_MS = '20';
    process.env.AI_CHAT_TOTAL_BUDGET_MS = '90';

    setGeminiClientFactoryForTest(() => ({
      getGenerativeModel: () => ({
        startChat: () => ({
          sendMessage: () => new Promise(() => {}), // never resolves
        }),
      }),
    }));

    const res = makeRes();
    await sendChatMessage(
      { user: { _id: userId }, body: { message: 'Explain Deloitte NLA vs HCE' } },
      res
    );

    assert.equal(res.out.statusCode, 504);
    assert.equal(res.out.body.success, false);
    assert.equal(res.out.body.code, 'AI_TIMEOUT');
    assert.equal(createdDocs.length, 0, 'Timeout must not save user/error bubbles into DB');
  });

  it('returns 503 AI_RATE_LIMITED on 429 across all models and preserves existing conversation', async () => {
    const existingId = new mongoose.Types.ObjectId();
    storedDoc = {
      _id: existingId,
      userId,
      messages: [
        { role: 'user', content: 'Previous question' },
        { role: 'model', content: 'Previous real answer' },
      ],
      messageCount: 2,
      totalTokensUsed: 50,
      async save() { throw new Error('Should not save failed turn'); },
    };

    setGeminiClientFactoryForTest(() => ({
      getGenerativeModel: () => ({
        startChat: () => ({
          sendMessage: async () => { throw new Error('429 RESOURCE_EXHAUSTED quota'); },
        }),
      }),
    }));

    const res = makeRes();
    await sendChatMessage(
      { user: { _id: userId }, body: { message: 'Follow-up failing question', conversationId: existingId } },
      res
    );

    assert.equal(res.out.statusCode, 503);
    assert.equal(res.out.body.success, false);
    assert.equal(res.out.body.code, 'AI_RATE_LIMITED');
    assert.equal(storedDoc.messages.length, 2, 'Failed turn must leave prior turns clean');
  });

  it('AIChatPage preserves active chat on profile refresh and avoids duplicate prompt append on retry', () => {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const uiSrc = fs.readFileSync(
      path.resolve(__dirname, '../../../client/src/pages/AIChatPage.jsx'),
      'utf8'
    );
    assert.ok(!uiSrc.includes('}, [profile]);'), 'Greeting effect must not wipe chat on every profile reference change');
    assert.ok(uiSrc.includes('isRetry'), 'Retry must reuse the existing user message instead of duplicating it');
    assert.ok(uiSrc.includes('inFlightRef.current'), 'Must prevent concurrent double submissions');
    assert.ok(!uiSrc.includes("text: 'Sorry, I could not complete that request"), 'Must not push fake error AI messages into transcript');
  });

  it('recovers from transient 503 overload within budget, never retries 429 models, preserves history on failure, and strips unsupported thinking_level on lite models', async () => {
    // 1. thinkingConfig scoping: allowed on 3.8 / 3.6 / 3-flash, stripped on flash-lite
    assert.deepEqual(
      buildGenerationConfig('gemini-3.8-flash', { customConfig: { thinking_level: 'low' } }),
      { thinkingConfig: { thinkingLevel: 'low' } }
    );
    assert.deepEqual(
      buildGenerationConfig('gemini-3-flash-preview', { customConfig: { thinking_level: 'low' } }),
      { thinkingConfig: { thinkingLevel: 'low' } }
    );
    assert.equal(
      buildGenerationConfig('gemini-3.5-flash-lite', { customConfig: { thinking_level: 'low' } }),
      undefined
    );
    assert.equal(
      buildGenerationConfig('gemini-3.1-flash-lite', { customConfig: { thinking_level: 'low' } }),
      undefined
    );

    // 2. Turn 1 succeeds, Turn 2 hits transient 503 on all models once then succeeds on bounded Pass 2 recovery
    const calls = [];
    setGeminiClientFactoryForTest(() => ({
      getGenerativeModel: ({ model }) => ({
        startChat: ({ history }) => ({
          sendMessage: async () => {
            calls.push({ model, historyLen: history.length });
            if (history.length === 0) {
              if (model !== 'gemini-3.5-flash-lite') throw new Error('503 Service Unavailable');
              return { response: { text: () => 'Turn 1 answer: Deloitte HCE', usageMetadata: { totalTokenCount: 40 } } };
            }
            // Turn 2: first time seeing 3.5-lite with history fails with transient 503; Pass 2 succeeds cleanly
            const priorLiteTurn2Calls = calls.filter((c) => c.historyLen === 2 && c.model === 'gemini-3.5-flash-lite').length;
            if (model !== 'gemini-3.5-flash-lite' || priorLiteTurn2Calls === 1) {
              throw new Error('[503 UNAVAILABLE] This model is currently experiencing high demand.');
            }
            return { response: { text: () => 'Turn 2 recovered answer: Revise DBMS, OS, SQL', usageMetadata: { totalTokenCount: 65 } } };
          },
        }),
      }),
    }));

    const r1 = makeRes();
    await sendChatMessage({ user: { _id: userId }, body: { message: 'Deloitte HCE role?' } }, r1);
    assert.equal(r1.out.statusCode, 200);
    assert.equal(r1.out.body.messageCount, 2);

    const r2 = makeRes();
    await sendChatMessage(
      { user: { _id: userId }, body: { message: 'What 3 topics?', conversationId: r1.out.body.conversationId } },
      r2
    );
    assert.equal(r2.out.statusCode, 200);
    assert.equal(r2.out.body.modelUsed, 'gemini-3.5-flash-lite');
    assert.equal(storedDoc.messages.length, 4);
    assert.equal(storedDoc.messages.filter((m) => m.role === 'user').length, 2);

    // 3. Mixed 429 + 503: Pass 2 must NEVER retry the 429 model, preserves DB on failure, logs all models w/ requestId, and manual retry succeeds cleanly without duplicating turns
    const failCalls = [];
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      let allowLiteSuccess = false;
      setGeminiClientFactoryForTest(() => ({
        getGenerativeModel: ({ model }) => ({
          startChat: () => ({
            sendMessage: async () => {
              failCalls.push(model);
              if (model === 'gemini-3.8-flash') throw new Error('429 RESOURCE_EXHAUSTED for AIzaSyFakeKeyDoNotLog1234567890');
              if (model === 'gemini-3.5-flash-lite' && allowLiteSuccess) {
                return { response: { text: () => 'Turn 3 manual retry succeeded', usageMetadata: { totalTokenCount: 55 } } };
              }
              throw new Error('503 Service Unavailable');
            },
          }),
        }),
      }));

      const rFail = makeRes();
      await sendChatMessage(
        {
          user: { _id: userId },
          headers: { 'rndr-id': 'rndr-chat-audit-1' },
          body: { message: 'Turn 3 failing once', conversationId: r1.out.body.conversationId },
        },
        rFail
      );
      assert.equal(rFail.out.statusCode, 503);
      assert.equal(rFail.out.body.code, 'ALL_MODELS_FAILED');
      // 3.8-flash hit 429 so must be tried ONLY once (never in Pass 2), while 503 models are retried once
      assert.equal(failCalls.filter((m) => m === 'gemini-3.8-flash').length, 1);
      assert.equal(storedDoc.messages.length, 4, 'Failed turn 3 must not mutate or duplicate storedDoc messages');

      const logLine = warnings.find((w) => w.includes('rndr-chat-audit-1'));
      assert.ok(logLine, 'Operator warning must include rndr-id correlation');
      assert.ok(logLine.includes('gemini-3.6-flash') && logLine.includes('gemini-3.5-flash-lite'), 'Operator log must not truncate fallback attempts');
      assert.equal(logLine.includes('AIzaSyFakeKeyDoNotLog'), false, 'Operator log must redact API keys');

      // User clicks Retry prompt cleanly -> persists exactly 1 user + 1 model pair (length 6)
      allowLiteSuccess = true;
      const rRetry = makeRes();
      await sendChatMessage(
        {
          user: { _id: userId },
          body: { message: 'Turn 3 failing once', conversationId: r1.out.body.conversationId },
        },
        rRetry
      );
      assert.equal(rRetry.out.statusCode, 200);
      assert.equal(storedDoc.messages.length, 6);
      assert.equal(storedDoc.messages.filter((m) => m.content === 'Turn 3 failing once').length, 1);
    } finally {
      console.warn = origWarn;
    }

    // 4. Genuine all-429 quota exhaustion never triggers Pass 2 retries and returns AI_RATE_LIMITED
    const quotaCalls = [];
    setGeminiClientFactoryForTest(() => ({
      getGenerativeModel: ({ model }) => ({
        startChat: () => ({
          sendMessage: async () => {
            quotaCalls.push(model);
            throw new Error('429 RESOURCE_EXHAUSTED quota');
          },
        }),
      }),
    }));
    const rQuota = makeRes();
    await sendChatMessage({ user: { _id: userId }, body: { message: 'Quota hit test' } }, rQuota);
    assert.equal(rQuota.out.statusCode, 503);
    assert.equal(rQuota.out.body.code, 'AI_RATE_LIMITED');
    assert.deepEqual(quotaCalls, ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite']);

    // 5. requestLogger captures rndr-id requestId cleanly
    const origErr = console.error;
    const reqLogs = [];
    console.error = (...args) => reqLogs.push(args.join(' '));
    try {
      const listeners = {};
      requestLogger(
        { method: 'POST', originalUrl: '/api/ai/chat', ip: '127.0.0.1', headers: { 'rndr-id': 'rndr-req-99' } },
        { statusCode: 503, on: (evt, fn) => { listeners[evt] = fn; } },
        () => {}
      );
      listeners.finish();
      const parsed = JSON.parse(reqLogs[0].replace('[request] ', ''));
      assert.equal(parsed.requestId, 'rndr-req-99');
    } finally {
      console.error = origErr;
    }
  });
});
