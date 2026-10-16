// Matches script characters to elements in the Higgsfield Elements library.

export const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// "FireTruck-Sheet" → "firetruck", "Coco-Char-Sheet" → "coco", "Grandpa-Sam-New" → "grandpasam"
export const stem = (name) => {
  let s = norm(name);
  for (let i = 0; i < 3; i++) s = s.replace(/(charsheet|sheet|char|character|new|prop|props|turnaround|ref|reference)$/, '');
  return s;
};

// Higgsfield serves a small "_min.webp" preview; the full-size PNG sits at the same path.
export const fullImageUrl = (url) => (url || '').replace(/_min\.webp(\?.*)?$/i, '.png');

export function normalizeElement(e) {
  const medias = (e.medias || []).filter((m) => m?.id && m?.url);
  return {
    id: e.id, name: e.name, category: e.category || '', description: e.description || '', status: e.status,
    medias: medias.map((m) => ({ id: m.id, url: m.url, type: m.type || 'image_job' })),
    cover: medias[0] ? fullImageUrl(medias[0].url) : null,
    preview: medias[0]?.url || null,
    createdAt: e.created_at || 0,
  };
}

/**
 * character: {name, aliases, elementName?}; elements: normalized, newest first.
 * Returns { best, how: 'script' | 'exact' | 'suggested' | null, candidates: [{id, name, score}] }.
 * 'script' and 'exact' are safe to use as-is; 'suggested' (e.g. Milo → Milo-Diwali-Sheet) needs a human OK.
 */
export function matchElement(character, elements) {
  const usable = elements.filter((e) => e.status === 'completed' && e.cover);
  if (character.elementName) {
    const hit = usable.find((e) => norm(e.name) === norm(character.elementName));
    if (hit) return { best: hit, how: 'script', candidates: [{ id: hit.id, name: hit.name, score: 4 }] };
  }
  const aliases = [...new Set([character.name, ...(character.aliases || []), character.elementName].filter(Boolean).flatMap((a) => [norm(a), stem(a)]))]
    .filter((a) => a.length >= 3);
  const scored = [];
  for (const e of usable) {
    const s = stem(e.name);
    let score = 0;
    if (aliases.includes(s) || aliases.includes(norm(e.name))) score = 3;
    else if (aliases.some((a) => s.startsWith(a) || (s.length >= 4 && a.endsWith(s)))) score = 2;
    if (score) scored.push({ e, score });
  }
  scored.sort((a, b) => b.score - a.score || b.e.createdAt - a.e.createdAt);
  const candidates = scored.map(({ e, score }) => ({ id: e.id, name: e.name, score }));
  if (!scored.length) return { best: null, how: null, candidates };
  return { best: scored[0].e, how: scored[0].score >= 3 ? 'exact' : 'suggested', candidates };
}

// Image models that understand <<<element_id>>> placeholders in the prompt (per Higgsfield's docs).
export const ELEMENT_PLACEHOLDER_MODELS = new Set(['nano_banana_pro', 'nano_banana_2', 'gpt_image_2', 'seedream_v4_5', 'seedream_v5_lite', 'cinematic_studio_2_5']);
