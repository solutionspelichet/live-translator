// (pure → unit-tested)
// A key must never be written in the journal, whatever message carries it (an error of a service can quote the request): the journal is
// kept on the phone and shared. Masked: OpenAI / OpenRouter / ElevenLabs « sk-… », Google « AIza… », « Bearer … », « key=… » in a URL,
// and any long run of letters and digits that looks like a token.
export function redact(message) {
  return String(message)
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{12,}/g, '$1-…')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, 'AIza…')
    .replace(/\b(Bearer|Token|DeepL-Auth-Key)\s+[A-Za-z0-9._:-]{12,}/gi, '$1 …')
    .replace(/([?&](?:key|api_key|apikey|token|access_token)=)[^&\s"']+/gi, '$1…')
    .replace(/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/g, '…');
}

