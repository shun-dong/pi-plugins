// These are transport failures, never a blanket retry of arbitrary provider errors.
export function networkFailure(error) {
  const message = typeof error === "string" ? error : [error?.code, error?.message,
    error?.cause?.code, error?.cause?.message].filter(Boolean).join(" ")
  if (/WebSocket closed.*(?:1002|1003|1007|1008|1009)|certificate|self.signed|CERT_|ERR_TLS_|authorization|unauthori[zs]ed|insufficient.quota|rate.limit|invalid.api.key|aborted by user/i.test(message)) return false
  return /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|ENETDOWN|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|BODY_TIMEOUT|HEADERS_TIMEOUT|RES_CONTENT_LENGTH_MISMATCH))\b|fetch failed|network (?:error|unreachable|failure)|socket hang up|other side closed|connection (?:reset|closed|failed|refused|timed out|error|timeout)|connect timeout|(?:SSE|WebSocket|stream|response body|response headers|request).{0,55}(?:timed out|idle timeout|closed before|disconnected|ended before|ended without a stop reason|premature|connection lost)|WebSocket (?:error|closed|failure)|^terminated(?:$|:)|TLS connection was established/i.test(message)
}

export function delayFor(attempt) {
  return Math.min(60000, 5000 * 2 ** Math.min(4, attempt - 1))
}
