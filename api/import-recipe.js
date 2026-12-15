// Vercel serverless function: import a recipe from any recipe page URL.
// Fetches the page server-side (avoids browser CORS) and extracts the
// schema.org Recipe JSON-LD that most recipe sites embed for search engines.
// Returns structured recipe data in the shape the client saves to
// saved_recipes. Pages without Recipe JSON-LD are refused, not scraped.
//
// The URL is user-supplied, so fetching is treated as hostile: http(s) only,
// the hostname is DNS-resolved and rejected if it points at a private or
// reserved address, every redirect hop is re-validated, and the response is
// capped in size and time. (Residual risk: DNS rebinding — fetch re-resolves
// the hostname after our check, so a hostile DNS server could answer public
// first and private second. Accepted for this app; closing it would need a
// custom dispatcher that pins the validated address.)
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const MAX_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 10000;

class ImportError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------- SSRF guard ----------

function isPrivateIpv4(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return (
    a === 0 || // 0.0.0.0/8 "this host"
    a === 10 || // private
    a === 127 || // loopback
    (a === 169 && b === 254) || // link-local (cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 168) || // private
    (a === 100 && b >= 64 && b <= 127) || // CGNAT shared space
    a >= 224 // multicast + reserved
  );
}

function isPrivateIp(ip) {
  const kind = isIP(ip);
  if (kind === 4) return isPrivateIpv4(ip);
  if (kind !== 6) return true; // unparseable: refuse
  const groups = expandIpv6(ip);
  if (!groups) return true;
  // IPv4-mapped (::ffff:a.b.c.d) and compatible (::a.b.c.d) forms — note
  // URL parsing normalizes these to hex groups (::ffff:7f00:1), so judge by
  // the embedded IPv4 address reconstructed from the last two groups.
  const head = groups.slice(0, 5);
  if (head.every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0)) {
    const v4 = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
    // :: and ::1 land here too (0.0.0.0 / 0.0.0.1, both in 0.0.0.0/8).
    return isPrivateIpv4(v4);
  }
  const first = groups[0];
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  return false;
}

// IPv6 literal → 8 numeric groups, or null if malformed.
function expandIpv6(ip) {
  let addr = ip.toLowerCase().split('%')[0]; // drop zone id if present
  const v4Tail = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail) {
    const p = v4Tail[1].split('.').map(Number);
    if (p.some((n) => n > 255)) return null;
    const hi = ((p[0] << 8) | p[1]).toString(16);
    const lo = ((p[2] << 8) | p[3]).toString(16);
    addr = addr.slice(0, -v4Tail[1].length) + hi + ':' + lo;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (left.length + right.length > 8) return null;
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
    .map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff)
    ? groups
    : null;
}

// url.hostname keeps brackets on IPv6 literals ('[::1]'); strip them (and a
// trailing root dot) before any host checks.
function bareHost(url) {
  return url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

// Synchronous checks: parseable, http(s), not localhost/.local, and if the
// host is a literal IP it must be public. (WHATWG URL parsing normalizes
// tricks like http://2130706433/ to 127.0.0.1, so the literal check sees
// the real address.)
export function checkUrlSyntax(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ImportError(400, 'That does not look like a valid link.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ImportError(400, 'Only http and https links can be imported.');
  }
  const host = bareHost(url);
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost')) {
    throw new ImportError(400, 'That link points somewhere we cannot fetch.');
  }
  if (isIP(host) && isPrivateIp(host)) {
    throw new ImportError(400, 'That link points somewhere we cannot fetch.');
  }
  return url;
}

// DNS check: every resolved address must be public. Literal IPs were
// already checked in checkUrlSyntax.
export async function assertPublicHost(url) {
  const host = bareHost(url);
  if (isIP(host)) return;
  let addresses;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new ImportError(502, 'Could not reach that site. Check the link and try again.');
  }
  if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) {
    throw new ImportError(400, 'That link points somewhere we cannot fetch.');
  }
}

// ---------- fetch ----------

export async function fetchRecipePage(rawUrl) {
  let url = checkUrlSyntax(rawUrl);
  const signal = AbortSignal.timeout(TIMEOUT_MS); // one budget for the whole chain
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHost(url);
    let res;
    try {
      res = await fetch(url, {
        redirect: 'manual',
        signal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml',
        },
      });
    } catch {
      throw new ImportError(502, 'Could not reach that site. Try again in a moment, or add the recipe by hand below.');
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location');
      if (!location || hop === MAX_REDIRECTS) {
        throw new ImportError(502, 'That link redirected too many times to follow.');
      }
      url = checkUrlSyntax(new URL(location, url).toString());
      continue;
    }
    if (!res.ok) {
      throw new ImportError(
        502,
        `Could not open that page (the site answered ${res.status}). Some sites block imports — you can add it by hand below.`
      );
    }
    const contentType = res.headers.get('content-type') || '';
    if (contentType && !/text\/html|application\/xhtml/i.test(contentType)) {
      throw new ImportError(422, 'That link is not a recipe page we can read. Try the page link, not a file or image.');
    }
    const html = await readCapped(res, contentType);
    return { html, finalUrl: url.toString() };
  }
  throw new ImportError(502, 'That link redirected too many times to follow.');
}

async function readCapped(res, contentType) {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new ImportError(422, 'That page is too big to import. Try adding the recipe by hand below.');
    }
    chunks.push(value);
  }
  const buf = Buffer.concat(chunks);
  const charset = contentType.match(/charset=([\w-]+)/i)?.[1] || 'utf-8';
  try {
    return new TextDecoder(charset).decode(buf);
  } catch {
    return buf.toString('utf-8');
  }
}

// ---------- schema.org Recipe parsing ----------

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  frac12: '½', frac14: '¼', frac34: '¾', frac13: '⅓', frac23: '⅔',
  frac18: '⅛', frac38: '⅜', frac58: '⅝', frac78: '⅞',
  deg: '°', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
  hellip: '…', mdash: '—', ndash: '–', times: '×', divide: '÷',
  eacute: 'é', egrave: 'è', agrave: 'à', ccedil: 'ç', ntilde: 'ñ',
  ouml: 'ö', uuml: 'ü', auml: 'ä', szlig: 'ß',
};

export function cleanText(value) {
  if (value == null) return '';
  return String(value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body) => {
      if (body[0] === '#') {
        const code = body[1] === 'x' || body[1] === 'X'
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : whole;
      }
      return ENTITIES[body] ?? whole;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function findRecipe(node) {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findRecipe(item);
      if (found) return found;
    }
    return null;
  }
  if (!node || typeof node !== 'object') return null;
  const type = node['@type'];
  if (type === 'Recipe' || (Array.isArray(type) && type.includes('Recipe'))) return node;
  if (Array.isArray(node['@graph'])) return findRecipe(node['@graph']);
  return null;
}

export function extractRecipeJsonLd(html) {
  const blocks = html.matchAll(
    /<script[^>]*type\s*=\s*["']application\/ld\+json[^"']*["'][^>]*>([\s\S]*?)<\/script>/gi
  );
  for (const [, raw] of blocks) {
    let data;
    try {
      data = JSON.parse(raw.trim());
    } catch {
      continue;
    }
    const recipe = findRecipe(data);
    if (recipe) return recipe;
  }
  return null;
}

function parseServings(yieldValue) {
  if (Array.isArray(yieldValue)) {
    for (const v of yieldValue) {
      const n = parseServings(v);
      if (n) return n;
    }
    return null;
  }
  if (typeof yieldValue === 'number') {
    return yieldValue > 0 && yieldValue <= 1000 ? Math.round(yieldValue) : null;
  }
  if (typeof yieldValue === 'string') {
    const m = yieldValue.match(/\d+(?:\.\d+)?/);
    if (!m) return null;
    const n = Math.round(parseFloat(m[0]));
    return n > 0 && n <= 1000 ? n : null;
  }
  return null;
}

// ISO8601 duration (PT1H30M, P1DT2H) → whole minutes, null if unusable.
function parseDurationMinutes(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(
    /^P(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i
  );
  if (!m || m.slice(1).every((g) => g === undefined)) return null;
  const [weeks, days, hours, minutes, seconds] = m.slice(1).map((g) => parseFloat(g) || 0);
  const total = Math.round(weeks * 7 * 1440 + days * 1440 + hours * 60 + minutes + seconds / 60);
  return total > 0 && total <= 7 * 1440 ? total : null;
}

function parseCookingMinutes(recipe) {
  const total = parseDurationMinutes(recipe.totalTime);
  if (total) return total;
  const prep = parseDurationMinutes(recipe.prepTime);
  const cook = parseDurationMinutes(recipe.cookTime);
  if (prep || cook) return (prep || 0) + (cook || 0);
  return null;
}

function parseImageUrl(image, sourceUrl) {
  const candidates = Array.isArray(image) ? image : [image];
  for (const c of candidates) {
    const raw = typeof c === 'string' ? c : c && typeof c === 'object' ? c.url : null;
    if (!raw || typeof raw !== 'string') continue;
    try {
      const resolved = new URL(raw, sourceUrl);
      if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
        return resolved.toString();
      }
    } catch {
      // keep looking
    }
  }
  return null;
}

function parseIngredients(recipe) {
  const raw = Array.isArray(recipe.recipeIngredient)
    ? recipe.recipeIngredient
    : Array.isArray(recipe.ingredients)
      ? recipe.ingredients
      : [];
  return raw
    .map((line) => cleanText(line))
    .filter(Boolean)
    .slice(0, 100)
    // Full line as the name — splitting quantity from name by guessing
    // would mangle more lines than it helps. Viewer renders quantity bold
    // when present; here it simply isn't.
    .map((name) => ({ quantity: '', name }));
}

function collectSteps(instructions, out) {
  if (typeof instructions === 'string') {
    const lines = instructions
      .replace(/<\/(p|li|div)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .split('\n')
      .map((line) => cleanText(line))
      .filter(Boolean);
    out.push(...lines);
    return;
  }
  if (Array.isArray(instructions)) {
    for (const item of instructions) collectSteps(item, out);
    return;
  }
  if (!instructions || typeof instructions !== 'object') return;
  if (Array.isArray(instructions.itemListElement)) {
    // HowToSection (or a HowToStep with sub-steps): flatten, and prefix the
    // section name onto its first step so the grouping isn't lost.
    const start = out.length;
    collectSteps(instructions.itemListElement, out);
    const sectionName = cleanText(instructions.name);
    if (sectionName && out.length > start) {
      out[start] = `${sectionName}: ${out[start]}`;
    }
    return;
  }
  const text = cleanText(instructions.text || instructions.name);
  if (text) out.push(text);
}

function parseSteps(recipe) {
  const lines = [];
  collectSteps(recipe.recipeInstructions, lines);
  return lines.slice(0, 100).map((step) => ({ step, detail: '' }));
}

// HTML page → recipe in the client's save shape, or null when the page has
// no usable Recipe JSON-LD.
export function parseRecipeFromHtml(html, sourceUrl) {
  const recipe = extractRecipeJsonLd(html);
  if (!recipe) return null;
  const name = cleanText(recipe.name);
  const ingredients = parseIngredients(recipe);
  const steps = parseSteps(recipe);
  if (!name || (!ingredients.length && !steps.length)) return null;
  return {
    name,
    servings: parseServings(recipe.recipeYield),
    cookingMinutes: parseCookingMinutes(recipe),
    imageUrl: parseImageUrl(recipe.image, sourceUrl),
    ingredients,
    steps,
    sourceUrl,
  };
}

// ---------- handler ----------

export default async function handler(req, res) {
  const rawUrl = req.query.url;
  if (!rawUrl || typeof rawUrl !== 'string') {
    return res.status(400).json({ error: 'Missing ?url=' });
  }
  try {
    const { html, finalUrl } = await fetchRecipePage(rawUrl);
    const recipe = parseRecipeFromHtml(html, finalUrl);
    if (!recipe) {
      return res.status(422).json({
        error: "Couldn't find a recipe on that page. It works best with recipe sites — or add it by hand below.",
      });
    }
    return res.status(200).json(recipe);
  } catch (e) {
    if (e instanceof ImportError) {
      return res.status(e.status).json({ error: e.message });
    }
    return res.status(502).json({
      error: 'Could not import that link. Try again in a moment, or add it by hand below.',
    });
  }
}
