// Getting a document ready for Claude to read: "Update from text or a document" on All services (admin/services.js)
// and "Fill this in for me" in Suggest a service on the main page (feedback.js). Each error has a code
// (err.code) so the main page can say it in the person's language; the English words are for Admin.
//
//   PDF              sent as it is (up to 5 MB), for Claude to read pages, tables and pictures
//   picture          made smaller in the browser if it's large (a phone photo of a flyer), then sent
//   Word (.docx)     its text is taken out here, and sent with any pasted text
//
// Nothing is kept: the file is read in this browser tab and sent to the Worker once.
(function () {
  'use strict';
  const MAX_FILE = 5 * 1024 * 1024;
  const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

  const kindOf = (file) => {
    const name = (file.name || '').toLowerCase();
    if (file.type === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
    if (IMAGE_TYPES.includes(file.type) || /\.(jpe?g|png|gif|webp)$/.test(name)) return 'image';
    if (name.endsWith('.docx') || file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
    if (name.endsWith('.doc')) return 'doc';
    return '';
  };

  const oops = (code, message) => Object.assign(new Error(message), { code });

  // Base64 of some bytes, without the "data:" prefix.
  function toBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
      r.onerror = () => reject(oops('file-bad', 'The file could not be read.'));
      r.readAsDataURL(blob);
    });
  }

  // A picture, made no bigger than 2000 pixels on its longest side (Claude doesn't need more), as a JPEG or PNG.
  async function prepareImage(file) {
    let bmp;
    try { bmp = await createImageBitmap(file); } catch { throw oops('file-bad', "That picture couldn't be opened. Try a JPEG or PNG."); }
    const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size <= 3.5 * 1024 * 1024 && IMAGE_TYPES.includes(file.type)) return { mediaType: file.type, data: await toBase64(file) };
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    const g = c.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.85));
    return { mediaType: 'image/jpeg', data: await toBase64(blob) };
  }

  // ----- Word (.docx): a zip file; the text is in word/document.xml -----
  async function inflate(bytes) {
    const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  async function zipEntry(buf, wanted) {
    const v = new DataView(buf);
    const u8 = new Uint8Array(buf);
    // The end of central directory record is in the last 64 KB or so.
    let eocd = -1;
    for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw oops('file-bad', "That Word file couldn't be opened.");
    const count = v.getUint16(eocd + 10, true);
    let p = v.getUint32(eocd + 16, true);
    const dec = new TextDecoder();
    for (let n = 0; n < count; n++) {
      if (v.getUint32(p, true) !== 0x02014b50) break;
      const method = v.getUint16(p + 10, true);
      const size = v.getUint32(p + 20, true);
      const nameLen = v.getUint16(p + 28, true);
      const extraLen = v.getUint16(p + 30, true);
      const commentLen = v.getUint16(p + 32, true);
      const local = v.getUint32(p + 42, true);
      const name = dec.decode(u8.subarray(p + 46, p + 46 + nameLen));
      if (name === wanted) {
        const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
        const data = u8.subarray(start, start + size);
        if (method === 0) return data;
        if (method === 8) return inflate(data);
        throw oops('file-bad', "That Word file couldn't be opened.");
      }
      p += 46 + nameLen + extraLen + commentLen;
    }
    throw oops('file-bad', "That doesn't look like a Word document.");
  }
  // The document's text, one paragraph a line (table cells too), with tabs and line breaks kept.
  async function readDocx(file) {
    const xml = new TextDecoder().decode(await zipEntry(await file.arrayBuffer(), 'word/document.xml'));
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    const lines = [];
    for (const para of doc.getElementsByTagNameNS(W, 'p')) {
      let t = '';
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (c.namespaceURI !== W) continue;
          if (c.localName === 't') t += c.textContent;
          else if (c.localName === 'tab') t += '\t';
          else if (c.localName === 'br' || c.localName === 'cr') t += '\n';
          else if (c.localName !== 'p') walk(c);
        }
      };
      walk(para);
      if (t.trim()) lines.push(t.trim());
    }
    return lines.join('\n');
  }

  // A chosen file, ready to send: { kind: 'pdf'|'image', mediaType, data } or { kind: 'text', text }.
  async function prepare(file) {
    const kind = kindOf(file);
    if (kind === 'doc') throw oops('file-doc', 'Old-style Word files (.doc) can’t be read. Save it as .docx or PDF first, or copy and paste the text.');
    if (!kind) throw oops('file-type', 'That kind of file can’t be read. Use a PDF, a picture (JPEG, PNG, GIF or WebP) or a Word document (.docx).');
    if (kind === 'docx') {
      const text = await readDocx(file);
      if (!text.trim()) throw oops('file-empty', 'No text was found in that Word file.');
      return { kind: 'text', text };
    }
    if (kind === 'image') return { kind: 'image', ...(await prepareImage(file)) };
    if (file.size > MAX_FILE) throw oops('file-big', 'That PDF is too big (at most 5 MB). Try saving just the pages about this service, or take screenshots of them.');
    return { kind: 'pdf', mediaType: 'application/pdf', data: await toBase64(file) };
  }

  window.EXTRACT_FILES = { prepare, readDocx, kindOf, MAX_FILE };
})();
