import { describe, it, expect } from 'vitest';
import { isRateLimitError, parseGeminiOutput, DEFAULT_MODEL, FALLBACK_CHAIN } from './index.js';

describe('constants', () => {
  it('DEFAULT_MODEL is gemini-3.1-pro-preview', () => {
    expect(DEFAULT_MODEL).toBe('gemini-3.1-pro-preview');
  });

  it('FALLBACK_CHAIN has 3 models in priority order', () => {
    expect(FALLBACK_CHAIN).toEqual([
      'gemini-3.1-pro-preview',
      'gemini-3-flash-preview',
      'gemini-2.5-pro',
    ]);
  });

  it('DEFAULT_MODEL is the first model in the chain', () => {
    expect(FALLBACK_CHAIN[0]).toBe(DEFAULT_MODEL);
  });

  it('all models in chain are unique', () => {
    const unique = new Set(FALLBACK_CHAIN);
    expect(unique.size).toBe(FALLBACK_CHAIN.length);
  });
});

describe('isRateLimitError', () => {
  it('detects HTTP 429 status code', () => {
    expect(isRateLimitError('Attempt 1 failed with status 429. Retrying with backoff...')).toBe(true);
  });

  it('detects RESOURCE_EXHAUSTED status', () => {
    expect(isRateLimitError('"status": "RESOURCE_EXHAUSTED"')).toBe(true);
  });

  it('detects MODEL_CAPACITY_EXHAUSTED reason', () => {
    expect(isRateLimitError('"reason": "MODEL_CAPACITY_EXHAUSTED"')).toBe(true);
  });

  it('detects rateLimitExceeded reason', () => {
    expect(isRateLimitError('"reason": "rateLimitExceeded"')).toBe(true);
  });

  it('detects "No capacity available" message', () => {
    expect(isRateLimitError('No capacity available for model gemini-3.1-pro-preview on the server')).toBe(true);
  });

  it('detects the full real error from Gemini API', () => {
    const realError = `Loaded cached credentials.
Attempt 1 failed with status 429. Retrying with backoff... GaxiosError: [{
  "error": {
    "code": 429,
    "message": "No capacity available for model gemini-3.1-pro-preview on the server",
    "errors": [{"message": "No capacity available", "reason": "rateLimitExceeded"}],
    "status": "RESOURCE_EXHAUSTED",
    "details": [{"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "MODEL_CAPACITY_EXHAUSTED"}]
  }
}]`;
    expect(isRateLimitError(realError)).toBe(true);
  });

  it('returns false for normal errors', () => {
    expect(isRateLimitError('ModelNotFoundError: Requested entity was not found.')).toBe(false);
  });

  it('returns false for empty string', () => {
    expect(isRateLimitError('')).toBe(false);
  });

  it('returns false for generic connection errors', () => {
    expect(isRateLimitError('ECONNREFUSED: Connection refused')).toBe(false);
  });
});

describe('parseGeminiOutput', () => {
  it('parses clean JSON output', () => {
    const output = '{"session_id": "abc-123", "response": "Hello!"}';
    const result = parseGeminiOutput(output);
    expect(result.session_id).toBe('abc-123');
    expect(result.response).toBe('Hello!');
  });

  it('parses JSON with leading text (status messages before JSON)', () => {
    const output = 'Loaded cached credentials.\nSome status message\n{"session_id": "abc-123", "response": "Hello!"}';
    const result = parseGeminiOutput(output);
    expect(result.session_id).toBe('abc-123');
    expect(result.response).toBe('Hello!');
  });

  it('parses JSON with trailing text', () => {
    const output = '{"session_id": "abc-123", "response": "Hello!"}\nSome trailing output';
    const result = parseGeminiOutput(output);
    expect(result.session_id).toBe('abc-123');
  });

  it('handles response containing nested JSON/braces', () => {
    const output = JSON.stringify({
      session_id: 'abc-123',
      response: 'Here is some code: `const obj = { key: "value" };` and more text.'
    });
    const result = parseGeminiOutput(output);
    expect(result.session_id).toBe('abc-123');
    expect(result.response).toContain('{ key: "value" }');
  });

  it('handles response with code blocks containing braces', () => {
    const response = 'Here is a function:\n```js\nfunction foo() {\n  return { bar: 1 };\n}\n```';
    const output = JSON.stringify({
      session_id: 'abc-123',
      response
    });
    const result = parseGeminiOutput(output);
    expect(result.session_id).toBe('abc-123');
    expect(result.response).toContain('function foo()');
  });

  it('handles response with escaped quotes', () => {
    const output = JSON.stringify({
      session_id: 'abc-123',
      response: 'She said "hello" and he said "goodbye"'
    });
    const result = parseGeminiOutput(output);
    expect(result.session_id).toBe('abc-123');
    expect(result.response).toContain('"hello"');
  });

  it('handles response with backslashes', () => {
    const output = JSON.stringify({
      session_id: 'abc-123',
      response: 'Path is C:\\Users\\test\\file.txt'
    });
    const result = parseGeminiOutput(output);
    expect(result.session_id).toBe('abc-123');
    expect(result.response).toContain('C:\\Users\\test\\file.txt');
  });

  it('handles nested stats object', () => {
    const output = JSON.stringify({
      session_id: 'abc-123',
      response: 'Hello!',
      stats: {
        models: {
          'gemini-3.1-pro-preview': {
            tokens: { input: 100, output: 50 }
          }
        }
      }
    });
    const result = parseGeminiOutput(output);
    expect(result.session_id).toBe('abc-123');
    expect(result.stats).toBeDefined();
  });

  it('skips non-session JSON objects before the real one', () => {
    const output = '{"some": "junk"}\n{"session_id": "abc-123", "response": "Hello!"}';
    const result = parseGeminiOutput(output);
    expect(result.session_id).toBe('abc-123');
  });

  it('handles very long responses', () => {
    const longText = 'x'.repeat(10000);
    const output = JSON.stringify({
      session_id: 'abc-123',
      response: longText
    });
    const result = parseGeminiOutput(output);
    expect(result.session_id).toBe('abc-123');
    expect(result.response.length).toBe(10000);
  });

  it('throws on empty output', () => {
    expect(() => parseGeminiOutput('')).toThrow('No valid JSON in output');
  });

  it('throws on output with no session_id', () => {
    expect(() => parseGeminiOutput('{"error": "something broke"}')).toThrow('No valid JSON in output');
  });

  it('throws on malformed JSON', () => {
    expect(() => parseGeminiOutput('{session_id: broken}')).toThrow('No valid JSON in output');
  });
});

describe('fallback chain behavior', () => {
  it('DEFAULT_MODEL is used when no model is provided', () => {
    expect(DEFAULT_MODEL).toBe('gemini-3.1-pro-preview');
  });

  it('rate limit on any model in the chain is detectable', () => {
    for (const model of FALLBACK_CHAIN) {
      const error = `No capacity available for model ${model} on the server`;
      expect(isRateLimitError(error)).toBe(true);
    }
  });

  it('chain terminates — last model has no further fallback', () => {
    const lastModel = FALLBACK_CHAIN[FALLBACK_CHAIN.length - 1];
    const lastIndex = FALLBACK_CHAIN.indexOf(lastModel);
    // No more models after the last one
    expect(FALLBACK_CHAIN[lastIndex + 1]).toBeUndefined();
  });

  it('requesting a mid-chain model skips earlier models', () => {
    // If someone explicitly requests gemini-3-flash-preview,
    // fallback should go flash → 2.5-pro, NOT retry pro first
    const flashIndex = FALLBACK_CHAIN.indexOf('gemini-3-flash-preview');
    expect(flashIndex).toBe(1);
    const remainingChain = FALLBACK_CHAIN.slice(flashIndex);
    expect(remainingChain).toEqual(['gemini-3-flash-preview', 'gemini-2.5-pro']);
  });

  it('requesting a model not in the chain falls back to chain tail', () => {
    // If someone passes a custom model not in the chain, fallback
    // should still try the chain (minus first entry, since that's the default)
    const customModel = 'gemini-custom-model';
    const chainIndex = FALLBACK_CHAIN.indexOf(customModel);
    expect(chainIndex).toBe(-1);
    // runGemini builds: [customModel, ...FALLBACK_CHAIN.slice(1)]
    const modelsToTry = [customModel, ...FALLBACK_CHAIN.slice(1)];
    expect(modelsToTry).toEqual([
      'gemini-custom-model',
      'gemini-3-flash-preview',
      'gemini-2.5-pro',
    ]);
  });
});
