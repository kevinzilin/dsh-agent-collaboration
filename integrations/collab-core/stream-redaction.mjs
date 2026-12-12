// One instance per public text stream. Non-text updates must not flush it.
// This recognizes specific credential formats, not arbitrary confidential prose.
// Never buffer a whole line, token, value or key. Copy short suffixes so a V8
// sliced string cannot keep a previous multi-megabyte input buffer alive.
const copy = s => s.length > 12 ? [...s].join('') : s;
const BEGIN = '-----BEGIN ';
const TOKEN_NAMES = ['sk', 'ghp', 'gho', 'ghu', 'ghs', 'ghr', 'github_pat'];
const prefixes = new Set();
for (const stem of TOKEN_NAMES.flatMap(name => [name + '-', name + '_'])) {
  for (let n = 1; n < stem.length; n++) prefixes.add(stem.slice(0, n).toLowerCase());
}
const MAX_HEADER = 96;
const word = /[a-z0-9_]/i;
const whitespace = /\s/;
const MASK = '[REDACTED]';

// Opaque credentials are removed before parsing fields: a private key can be
// the value of a field and span many lines. No partial key or token is emitted.
function pemFilter() {
  const start = /-----BEGIN /ig;
  let pending = '', pemEnd = '';
  return function filter(chunk, final) {
    const text = pending + chunk;
    pending = '';
    let out = '', i = 0;
    while (i < text.length) {
      if (pemEnd) {
        const end = text.indexOf(pemEnd, i);
        if (end < 0) {
          if (!final) pending = copy(text.slice(Math.max(i, text.length - pemEnd.length + 1)));
          return out;
        }
        i = end + pemEnd.length;
        pemEnd = '';
      }
      start.lastIndex = i;
      const match = start.exec(text);
      if (!match) {
        if (!final && text.slice(-BEGIN.length).includes('-')) {
          for (let n = Math.min(BEGIN.length - 1, text.length-i); n; n--) {
            if (BEGIN.startsWith(text.slice(-n).toUpperCase())) { pending = copy(text.slice(-n)); break; }
          }
        }
        return out + text.slice(i, text.length - pending.length);
      }
      out += text.slice(i, match.index);
      i = start.lastIndex;
      const header = text.slice(i, i+MAX_HEADER);
      const label = /^((?:[a-z0-9]+[ -]){0,8}?PRIVATE KEY(?: BLOCK)?)-----/i.exec(header);
      if (label) {
        pemEnd = `-----END ${label[1]}-----`;
        out += MASK;
        i += label[0].length;
      } else if (!final && header.length < MAX_HEADER && !/-----|[\r\n]/.test(header)) {
        pending = copy(text.slice(match.index));
        return out;
      } else out += match[0];
    }
    return out;
  };
}

function tokenFilter() {
  const start = /(?:sk|gh[pousr]|github_pat)(?:[-_]|[a-z0-9_]{20})/ig;
  // Legacy tokens may have no separator. Hold only the short undecided stem;
  // once 20 characters are confirmed the entire credential is streamed away.
  const shortToken = /(?:sk|gh[pousr]|github_pat)[a-z0-9_]{0,19}$/i;
  const tokenEnd = /[^a-z0-9_+.=\/-]/ig;
  let pending = '', previousWord = false, inToken = false;
  return function filter(chunk, final) {
    const text = pending + chunk;
    pending = '';
    let out = '', i = 0;
    const boundary = at => !(at ? word.test(text[at-1]) : previousWord);
    while (i < text.length) {
      if (inToken) {
        tokenEnd.lastIndex = i;
        const end = tokenEnd.exec(text);
        if (!end) return out;
        i = end.index;
        inToken = false;
      }
      start.lastIndex = i;
      let match;
      while ((match = start.exec(text)) && !boundary(match.index)) start.lastIndex=match.index+1;
      if (!match) {
        let end = text.length;
        if (!final && /[sg]/i.test(text.slice(-29))) {
          const suffix = text.slice(Math.max(i,text.length-29)).toLowerCase();
          const partial = shortToken.exec(suffix);
          if (partial && boundary(end-partial[0].length)) end -= partial[0].length;
          else for (let n = Math.min(10, suffix.length); n; n--) {
            const candidate = suffix.slice(-n);
            if (prefixes.has(candidate) && boundary(end-n)) { end -= n; break; }
          }
        }
        out += text.slice(i, end);
        pending = copy(text.slice(end));
        if (end) previousWord = word.test(text[end-1]);
        return out;
      }
      out += text.slice(i, match.index);
      i = start.lastIndex;
      out += MASK;
      inToken = true;
    }
    if (text.length) previousWord = word.test(text.at(-1));
    return out;
  };
}

// Field names themselves are public and can stream immediately. Only a short
// public suffix is needed to recognize a name split over several updates.
function fieldFilter() {
  const field = /api[_ -]?key|access[_ -]?token|password|passwd|secret|authorization|token|bearer/ig;
  const valueEnd = /[\s,;}]/g;
  let suffix = '', state = 'plain', quote = '', escaped = false, scheme = '';
  return function filter(text) {
    if (!text) return '';
    let out = '', i = 0, fieldStart = 0;
    if (suffix) {
      text = suffix + text;
      i = suffix.length;
      suffix = '';
    }
    while (i < text.length) {
      if (state === 'plain') {
        // The suffix comes only from a previously searched, match-free run.
        field.lastIndex = fieldStart;
        const match = field.exec(text);
        if (!match) {
          suffix = copy(text.slice(Math.max(fieldStart, text.length-12)));
          return out + text.slice(i);
        }
        out += text.slice(i, field.lastIndex);
        i = field.lastIndex;
        state = match[0].toLowerCase() === 'bearer' ? 'bearer' : 'field';
        continue;
      }
      const ch = text[i];
      if (state === 'field' || state === 'delimiter') {
        if (state === 'field' && (ch === '"' || ch === "'")) { state = 'delimiter'; out += ch; i++; continue; }
        if (whitespace.test(ch)) { state = 'delimiter'; out += ch; i++; continue; }
        if (ch === '=' || ch === ':') { out += ch; i++; state = 'value'; continue; }
        state = 'plain'; fieldStart = i; continue;
      }
      if (state === 'bearer') {
        if (whitespace.test(ch)) { out += ch; i++; state = 'value'; continue; }
        state = 'plain'; fieldStart = i; continue;
      }
      if (state === 'value') {
        if (whitespace.test(ch)) { out += ch; i++; continue; }
        if (ch === ',' || ch === ';' || ch === '}') { state = 'plain'; fieldStart = i; continue; }
        if (ch === '"' || ch === "'") {
          quote = ch; escaped = false; state = 'quoted'; out += quote + MASK; i++; continue;
        }
        state = 'bare'; scheme = ''; out += MASK;
      }
      if (state === 'quoted') {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === quote) { out += ch; state = 'plain'; fieldStart = i+1; }
        i++; continue;
      }
      if (state === 'bare') {
        valueEnd.lastIndex = i;
        const end = valueEnd.exec(text);
        const stop = end ? end.index : text.length;
        // Authorization: Bearer <credential> and Basic <credential> are
        // two-word values. Retain only a possible scheme, never its payload.
        if (scheme !== null) {
          const value = (scheme + text.slice(i, Math.min(stop, i+8))).toLowerCase();
          scheme = ['bearer', 'basic', 'token', 'apikey'].some(k=>k.startsWith(value)) ? value : null;
        }
        i = stop;
        if (!end) break;
        if (whitespace.test(text[i]) && ['bearer','basic','token','apikey'].includes(scheme)) state = 'value';
        else { state = 'plain'; fieldStart = i; }
      }
    }
    return out;
  };
}

/** Synchronous, fail closed. Emit nonempty returns in order; finish once at EOF. */
export function createStreamRedactor() {
  const keys = pemFilter(), tokens = tokenFilter(), fields = fieldFilter();
  const opaque = (text,final) => tokens(keys(text,final), final);
  let closed = false;
  return {
    push(text) {
      if (closed || typeof text !== 'string') throw new TypeError('Invalid public text stream');
      return fields(opaque(text, false));
    },
    finish() {
      if (closed) return '';
      closed = true;
      return fields(opaque('', true));
    },
  };
}

export function redactText(text) {
  if (typeof text !== 'string') return undefined;
  const stream = createStreamRedactor();
  return stream.push(text) + stream.finish();
}
