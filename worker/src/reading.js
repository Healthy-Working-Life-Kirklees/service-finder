// Shared by the two places Claude reads something someone gives it about a service:
//   extract.js       "Update from text or a document" on All services (Admin, team passcode)
//   suggestread.js   "Fill this in for me" in Suggest a service (public page)
//
// What can be given: pasted text, a web address (the Worker fetches the page and keeps its text) and/or one file
// (a PDF or a picture; Word files are turned into text in the browser, site/extract-files.js).
//
// The request body is one line of JSON, then (only when a file is sent) a newline and the file in base64:
//   {"text":"...","url":"...","file":{"kind":"pdf"|"image","mediaType":"..."}, ...}\n<base64>
// The file part is passed straight through to the Anthropic API as a stream, without being parsed into a string,
// so a large PDF doesn't use up the Worker's CPU time (the Workers Free plan allows very little per request).
//
// Errors carry a "code" as well as English words, so the public page can show them in the person's language.

export const MAX_HEAD = 300000; // bytes of the JSON line
export const MAX_FILE_B64 = 6_800_000; // a 5 MB file, in base64
export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
const B64_BAD = /[^A-Za-z0-9+/=]/;
const PAGE_MAX_BYTES = 1_500_000; // of a web page's HTML
export const PAGE_MAX_TEXT = 20000; // characters of a web page's text

export function json(obj, status, cors) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...cors },
  });
}
export const fail = (status, code, error) => ({ fail: { status, code, error } });
export const failResponse = (f, cors) => json({ error: f.error, code: f.code }, f.status, cors);

const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};

// Reads the JSON line at the start of the body. Returns it with what comes after (the start of the file, if any).
async function readHead(body) {
  const reader = body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return { head: concat(parts), first: null, reader: null };
    const i = value.indexOf(10);
    if (i >= 0) {
      parts.push(value.subarray(0, i));
      return { head: concat(parts), first: value.subarray(i + 1), reader };
    }
    parts.push(value);
    size += value.length;
    if (size > MAX_HEAD) { reader.cancel().catch(() => {}); return { tooLarge: true }; }
  }
}

// The request's JSON line, text, web address and file. Returns { meta, text, url, file, fileBlock, ... } or { fail }.
// Nothing is read from the web here: see fetchPage.
export async function readSource(request, { maxText }) {
  if (!request.body) return fail(400, 'empty', 'Nothing was sent.');
  const total = Number(request.headers.get('Content-Length'));
  const got = await readHead(request.body);
  if (got.tooLarge) return fail(413, 'too-much-text', 'That was too much text. Please use a shorter part.');
  const drop = () => { if (got.reader) got.reader.cancel().catch(() => {}); };
  let meta;
  try { meta = JSON.parse(new TextDecoder().decode(got.head)); } catch { drop(); return fail(400, 'bad-request', 'That request could not be read.'); }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) { drop(); return fail(400, 'bad-request', 'That request could not be read.'); }
  const text = typeof meta.text === 'string' ? meta.text.trim() : '';
  if (text.length > maxText) { drop(); return fail(413, 'too-much-text', `That's too much text (at most ${maxText.toLocaleString('en-GB')} characters). Please use the part about this service.`); }
  const url = typeof meta.url === 'string' ? meta.url.trim() : '';
  const file = meta.file && typeof meta.file === 'object' ? meta.file : null;
  if (file && !got.reader) return fail(400, 'bad-request', 'The file is missing.');
  if (!file && got.reader) { drop(); return fail(400, 'bad-request', 'That request could not be read.'); }
  if (!text && !url && !file) return fail(400, 'nothing', 'Paste some text, give a web address or choose a document first.');
  let fileBlock = null;
  if (file) {
    if (file.kind === 'pdf') fileBlock = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: '@@FILE@@' } };
    else if (file.kind === 'image' && IMAGE_TYPES.includes(file.mediaType)) fileBlock = { type: 'image', source: { type: 'base64', media_type: file.mediaType, data: '@@FILE@@' } };
    else { drop(); return fail(400, 'file-type', 'That kind of file can’t be read. Use a PDF, a picture (JPEG, PNG, GIF or WebP) or a Word document.'); }
  }
  const b64Length = file && Number.isFinite(total) && total > 0 ? total - got.head.length - 1 : null;
  if (b64Length != null && b64Length > MAX_FILE_B64) { drop(); return fail(413, 'file-big', 'That file is too big (at most 5 MB). Try just the pages about this service, or a screenshot.'); }
  return { meta, text, url, file, fileBlock, first: got.first, reader: got.reader, b64Length, drop };
}

// The request to Anthropic as a stream: the JSON before the file, the file (checked as it passes: base64 only, and
// not too long), then the JSON after it.
function streamWithFile(prefix, first, reader, suffix, b64Length) {
  const enc = new TextEncoder();
  const latin1 = new TextDecoder('latin1');
  let seen = 0;
  const check = (chunk) => {
    seen += chunk.length;
    if (seen > MAX_FILE_B64) throw new Error('file too large');
    if (B64_BAD.test(latin1.decode(chunk).replace(/[\r\n]+$/, ''))) throw new Error('not base64');
  };
  const pre = enc.encode(prefix);
  const post = enc.encode(suffix);
  const source = new ReadableStream({
    start(c) {
      c.enqueue(pre);
      if (first && first.length) { check(first); c.enqueue(first); }
    },
    async pull(c) {
      const { value, done } = await reader.read();
      if (done) { c.enqueue(post); c.close(); return; }
      check(value);
      c.enqueue(value);
    },
    cancel() { reader.cancel().catch(() => {}); },
  });
  // With a known length the request has a Content-Length (Cloudflare's FixedLengthStream). Elsewhere (the tests),
  // a plain stream.
  if (b64Length != null && typeof FixedLengthStream !== 'undefined') {
    const fixed = new FixedLengthStream(pre.length + b64Length + post.length);
    source.pipeTo(fixed.writable).catch(() => {});
    return fixed.readable;
  }
  return source;
}

// Sends the payload (with the file, if any, in place of "@@FILE@@") and returns { out } or { fail }.
// Sonnet/Opus 5.x reject a forced tool call (as for the chat in index.js), so the prompt asks for it instead.
export async function callClaude(env, payload, src, toolName, timeoutMs) {
  if (/^claude-(sonnet|opus)-5/.test(payload.model)) payload.thinking = { type: 'between_tools' };
  else payload.tool_choice = { type: 'tool', name: toolName };
  let body;
  if (src.fileBlock) {
    const s = JSON.stringify(payload);
    const at = s.indexOf('@@FILE@@');
    body = streamWithFile(s.slice(0, at), src.first, src.reader, s.slice(at + 8), src.b64Length);
  } else body = JSON.stringify(payload);
  let r;
  try {
    const init = {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (typeof body !== 'string' && typeof FixedLengthStream === 'undefined') init.duplex = 'half';
    r = await fetch(`${env.ANTHROPIC_API_URL || 'https://api.anthropic.com'}/v1/messages`, init);
  } catch (err) {
    const msg = String(err && err.message);
    if (/too large/.test(msg)) return fail(413, 'file-big', 'That file is too big (at most 5 MB). Try just the pages about this service, or a screenshot.');
    if (/base64/.test(msg)) return fail(400, 'file-bad', 'The file could not be read. Please try again.');
    if (/timeout|abort/i.test(msg)) return fail(504, 'slow', 'Claude took too long. Try a shorter document, or paste the part about this service.');
    return fail(502, src.fileBlock ? 'file-bad' : 'ai-error', src.fileBlock ? 'The file couldn’t be sent to Claude. Please try again, or use a screenshot or the pasted text instead.' : 'Could not reach the AI service. Please try again.');
  }
  if (!r.ok) {
    let detail = '';
    try { const e = await r.json(); detail = String((e.error && e.error.message) || '').slice(0, 300); } catch {}
    if (r.status === 429 || r.status === 529 || r.status === 503) return fail(503, 'busy', 'The AI service is busy. Please try again in a moment.');
    if (r.status === 400 && /pdf|image|document|page/i.test(detail)) return fail(400, 'file-bad', 'Claude couldn’t open that file (' + detail + '). Try a screenshot of it, or paste its text.');
    return fail(502, 'ai-error', 'Something went wrong on our side. Please try again.');
  }
  return { out: await r.json() };
}

// ---------- Reading a web page ----------
// Only ordinary public web addresses: http(s), the usual ports, a host name with a dot, no IP addresses, no user
// names. (A Worker can't reach private networks anyway.) Only the page's text is kept, with its title, its
// description and the addresses of its email, phone and social media links.
export function checkUrl(raw) {
  let s = String(raw || '').trim();
  if (!s || s.length > 2000) return null;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { return null; }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || (u.port && !['80', '443'].includes(u.port))) return null;
  const host = u.hostname.toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || /^[\d.]+$/.test(host) || /\.(local|localhost|internal|lan|home|test|invalid|example)$/.test(host)) return null;
  u.hash = '';
  return u.href;
}

const SOCIAL_RE = /^https?:\/\/(www\.)?(facebook|instagram|x|twitter|linkedin|youtube|tiktok)\.com\//i;

// The page's text. Uses Cloudflare's HTMLRewriter where there is one (fast, streaming), otherwise a simple strip
// (the tests, in Node).
async function pageText(html) {
  const out = { title: '', description: '', links: new Set(), text: '' };
  if (typeof HTMLRewriter !== 'undefined') {
    const parts = [];
    let skip = 0;
    let inTitle = false;
    const rw = new HTMLRewriter()
      .on('script, style, noscript, svg, template, iframe', { element(e) { skip++; e.onEndTag(() => { skip--; }); } })
      .on('title', { element(e) { inTitle = true; e.onEndTag(() => { inTitle = false; }); } })
      .on('meta', { element(e) { const n = (e.getAttribute('name') || e.getAttribute('property') || '').toLowerCase(); if (['description', 'og:description'].includes(n) && !out.description) out.description = e.getAttribute('content') || ''; } })
      .on('a', { element(e) { const h = e.getAttribute('href') || ''; if (/^(mailto|tel):/i.test(h) || SOCIAL_RE.test(h)) out.links.add(h.slice(0, 300)); } })
      .on('p, br, li, h1, h2, h3, h4, h5, h6, div, tr, td, th, section, article, header, footer, address, dd, dt', { element() { parts.push('\n'); } })
      .on('a, span, button, label, strong, em, b, i, small', { element() { parts.push(' '); } })
      .onDocument({ text(t) { if (inTitle) out.title += t.text; else if (!skip) parts.push(t.text); } });
    await rw.transform(new Response(html)).arrayBuffer();
    out.text = parts.join('');
  } else {
    const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    out.title = m ? m[1] : '';
    const d = html.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)/i);
    out.description = d ? d[1] : '';
    for (const a of html.matchAll(/href=["']([^"']+)["']/gi)) if (/^(mailto|tel):/i.test(a[1]) || SOCIAL_RE.test(a[1])) out.links.add(a[1].slice(0, 300));
    out.text = html.replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, ' ').replace(/<(br|p|li|h\d|div|tr|section|article)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ');
  }
  const decode = (s) => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n) < 0x110000 ? Number(n) : 32));
  const tidy = (s) => decode(s).replace(/[ \t\r\f\v]+/g, ' ').replace(/ *\n[\n ]*/g, '\n').trim();
  return { title: tidy(out.title).slice(0, 300), description: tidy(out.description).slice(0, 500), links: [...out.links].slice(0, 30), text: tidy(out.text) };
}

// Fetches a public web page and returns { url, text } (the text ready to give Claude) or { fail }.
export async function fetchPage(raw) {
  const url = checkUrl(raw);
  if (!url) return fail(400, 'bad-url', 'That web address doesn’t look right.');
  let r;
  try {
    r = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; HWL-Support-Finder/1.0; reads one page a person asked it to)', accept: 'text/html,text/plain;q=0.9,*/*;q=0.1', 'accept-language': 'en-GB,en;q=0.9' },
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    return fail(422, 'page', 'That web page couldn’t be opened. Try pasting its text instead.');
  }
  if (!r.ok) { r.body && r.body.cancel().catch(() => {}); return fail(422, 'page', `That web page couldn't be opened (it answered ${r.status}). Try pasting its text instead.`); }
  const type = (r.headers.get('content-type') || '').toLowerCase();
  if (type.includes('application/pdf')) { r.body && r.body.cancel().catch(() => {}); return fail(400, 'page-pdf', 'That address is a PDF. Download it and choose it as a document instead.'); }
  if (type && !/text\/html|text\/plain|application\/xhtml/.test(type)) { r.body && r.body.cancel().catch(() => {}); return fail(400, 'page', 'That address isn’t a web page. Try pasting its text instead.'); }
  // Read at most PAGE_MAX_BYTES of it.
  const reader = r.body.getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.length;
    if (size >= PAGE_MAX_BYTES) { reader.cancel().catch(() => {}); break; }
  }
  const html = new TextDecoder().decode(concat(parts));
  const p = type.includes('text/plain') ? { title: '', description: '', links: [], text: html.replace(/[ \t]+/g, ' ').trim() } : await pageText(html);
  const text = p.text.slice(0, PAGE_MAX_TEXT);
  // A page that is all script (some sites build the page in the browser) has almost no text.
  if (text.length < 80 && !p.description) return fail(400, 'page-empty', 'That web page has almost no text that can be read (it may be built as it opens). Try pasting its text instead.');
  const finalUrl = r.url || url;
  return {
    url: finalUrl,
    text: [
      `Web address: ${finalUrl}`,
      ...(p.title ? [`Title: ${p.title}`] : []),
      ...(p.description ? [`Description: ${p.description}`] : []),
      ...(p.links.length ? [`Contact and social media links on the page: ${p.links.join(' ')}`] : []),
      '',
      text,
    ].join('\n'),
  };
}
