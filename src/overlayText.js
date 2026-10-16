// Spelling/typo checks for overlay captions. Pure functions; the dictionary lookup itself comes from
// Electron's built-in spell checker (passed in as isMisspelled).

export const words = (text) => [...String(text || '').matchAll(/[A-Za-z][A-Za-z']*[A-Za-z]|[A-Za-z]/g)].map((m) => m[0].replace(/'s$/i, ''));

// Typos a dictionary can't see: repeated words, doubled spaces, stray spaces before punctuation, odd quotes.
export function typoChecks(text) {
  const t = String(text || '');
  const out = [];
  const rep = t.match(/\b(\w+)\s+\1\b/i);
  if (rep) out.push(`repeated word “${rep[1]}”`);
  if (/ {2,}/.test(t)) out.push('double space');
  if (/\s[,.!?;:]/.test(t)) out.push('space before punctuation');
  if (/^\s|\s$/.test(t)) out.push('leading/trailing space');
  if ((t.match(/"/g) || []).length % 2) out.push('unmatched quote');
  if (/[a-z][.!?]\s+[a-z]/.test(t)) out.push('sentence starts with a lowercase letter');
  return out;
}

// known: words that are fine even if the dictionary disagrees (cast names, title words, "add to dictionary").
export function overlayIssues(text, { isMisspelled = () => false, known = [] } = {}) {
  const ok = new Set(known.flatMap((k) => words(k)).map((w) => w.toLowerCase()));
  const misspelled = [...new Set(words(text).filter((w) => w.length > 1 && !ok.has(w.toLowerCase()) && isMisspelled(w)))];
  return { misspelled, typos: typoChecks(text) };
}
