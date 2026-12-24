export const DEFAULT_RETRY_BACKOFF_MS = 2000;
export const MAX_TRANSIENT_RETRIES = 1;
export const TRANSIENT_UPSTREAM_STATUSES = [408, 429, 502, 503, 504, 520, 522, 524];
export const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_HTTP2_STREAM_ERROR',
  'ERR_HTTP2_SESSION_ERROR',
  'ERR_HTTP2_GOAWAY_SESSION',
  'ERR_HTTP2_STREAM_CANCEL',
]);

export const TRANSIENT_STREAM_ERROR_MESSAGE = /(?:upstream\s+(?:(?:http\/?2|h2)\s+)?stream\s+(?:failed|error|closed|reset|aborted|broken|interrupted|terminated)|(?:http\/?2|h2)\s+stream\s+(?:failed|error|closed|reset|aborted|broken|interrupted|terminated)|stream\s+error:\s*stream\s+id\b|RST_STREAM|ERR_HTTP2_(?:STREAM|SESSION|GOAWAY)|ERR_STREAM_PREMATURE_CLOSE|upstream\s+prematurely\s+closed|unexpected\s+EOF|unexpected\s+end\s+of\s+(?:stream|body|response|file)|stream\s+closed\s+unexpectedly|broken\s+pipe|connection\s+reset(?:\s+by\s+peer)?|socket\s+hang\s+up|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|fetch\s+failed|network\s+error|premature\s+close|连接.*(?:断开|重置|失败)|结束标志之前断开)/i;

const TRANSIENT_NETWORK_MESSAGE = /fetch failed|network error|socket hang up|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|premature close|terminated|连接.*(?:断开|重置|失败)|结束标志之前断开/i;

export function isTransientStreamErrorMessage(value) {
  return typeof value === 'string' && value.length > 0 && TRANSIENT_STREAM_ERROR_MESSAGE.test(value);
}

export function normalizeTransientRetry(value, { invalid } = {}) {
  if (value === undefined || value === false) return false;
  if (value === true) return true;
  throw (invalid ? invalid('瞬时异常重试开关无效') : new Error('瞬时异常重试开关无效'));
}

export function isTransientNetworkError(error) {
  if (!error || error.sampleSemanticFailure || error.responsePartIdentity || error.responsePartLimit || error.responseOutputLimit || error.usageStorage) {
    return false;
  }
  if (error.transientNetwork === true) return true;
  const code = error.code || error.cause?.code;
  if (typeof code === 'string' && TRANSIENT_NETWORK_CODES.has(code)) return true;
  if (Number.isInteger(error.upstreamStatus)) return false;
  const text = String(error?.message || error?.error || error || '');
  if (error.status) return error.status === 502 && isTransientStreamErrorMessage(text);
  return TRANSIENT_NETWORK_MESSAGE.test(text) || isTransientStreamErrorMessage(text);
}

export function isTransientRetryable(failure, control) {
  if (!control?.fetchCalled || control?.reason || control?.abort?.signal?.aborted) return false;
  if (!failure || failure.sampleSemanticFailure || failure.responsePartIdentity || failure.responsePartLimit || failure.responseOutputLimit || failure.usageStorage) {
    return false;
  }
  if (Number.isInteger(failure.upstreamStatus)) {
    return TRANSIENT_UPSTREAM_STATUSES.includes(failure.upstreamStatus);
  }
  return isTransientNetworkError(failure);
}
