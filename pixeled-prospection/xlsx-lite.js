/* xlsx-lite : lecture / écriture de fichiers .xlsx sans aucune dépendance.
   Tout se passe dans le navigateur du téléphone, rien n'est envoyé nulle part. */
(function (g) {
  'use strict';
  const td = new TextDecoder();
  const te = new TextEncoder();
  const NS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

  /* ---------- ZIP : lecture ---------- */
  async function inflateRaw(u8) {
    const s = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  async function unzip(buf) {
    const u8 = new Uint8Array(buf);
    const dv = new DataView(buf);
    let e = u8.length - 22;
    while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0) throw new Error("Ce fichier n'est pas un classeur Excel .xlsx valide.");
    const n = dv.getUint16(e + 10, true);
    let p = dv.getUint32(e + 16, true);
    const files = {};
    for (let i = 0; i < n; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true);
      const csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true);
      const elen = dv.getUint16(p + 30, true);
      const clen = dv.getUint16(p + 32, true);
      const off = dv.getUint32(p + 42, true);
      const name = td.decode(u8.subarray(p + 46, p + 46 + nlen));
      p += 46 + nlen + elen + clen;
      const start = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
      files[name] = { method, data: u8.subarray(start, start + csize) };
    }
    return files;
  }
  async function fileText(files, name) {
    const f = files[name];
    if (!f) return null;
    return td.decode(f.method === 0 ? f.data : await inflateRaw(f.data));
  }

  /* ---------- XML ---------- */
  function xml(text) {
    const d = new DOMParser().parseFromString(text, 'application/xml');
    if (d.getElementsByTagName('parsererror').length) throw new Error('Fichier Excel illisible.');
    return d;
  }
  const els = (node, name) => Array.from(node.getElementsByTagNameNS('*', name));
  const firstEl = (node, name) => node.getElementsByTagNameNS('*', name)[0] || null;

  function colIndex(ref) {
    const m = /^([A-Z]+)/i.exec(ref);
    let n = 0;
    for (const ch of m[1].toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
    return n - 1;
  }
  function colName(i) {
    let s = '';
    i++;
    while (i > 0) {
      const m = (i - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      i = Math.floor((i - 1) / 26);
    }
    return s;
  }
  function isDateFmt(id, codes) {
    if ((id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58)) return true;
    const code = codes[id];
    if (!code) return false;
    const c = code.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '');
    return /[dmyhs]/i.test(c) && !/general/i.test(c);
  }
  const serialToDate = (s) => new Date(Math.round((s - 25569) * 86400000));

  /* ---------- Lecture ---------- */
  async function read(buf) {
    const files = await unzip(buf);
    const wbText = await fileText(files, 'xl/workbook.xml');
    if (!wbText) throw new Error("Ce fichier n'est pas un classeur Excel .xlsx valide.");
    const wb = xml(wbText);
    const relsText = (await fileText(files, 'xl/_rels/workbook.xml.rels')) || '<r/>';
    const rels = {};
    els(xml(relsText), 'Relationship').forEach((r) => {
      let t = r.getAttribute('Target') || '';
      t = t.startsWith('/') ? t.slice(1) : 'xl/' + t;
      rels[r.getAttribute('Id')] = t;
    });

    const shared = [];
    const ssText = await fileText(files, 'xl/sharedStrings.xml');
    if (ssText) {
      els(xml(ssText), 'si').forEach((si) => {
        let s = '';
        els(si, 't').forEach((t) => {
          let a = t.parentNode, skip = false;
          while (a && a !== si) { if (a.localName === 'rPh') skip = true; a = a.parentNode; }
          if (!skip) s += t.textContent;
        });
        shared.push(s);
      });
    }

    const codes = {};
    const xfDate = [];
    const stText = await fileText(files, 'xl/styles.xml');
    if (stText) {
      const st = xml(stText);
      els(st, 'numFmt').forEach((n) => { codes[+n.getAttribute('numFmtId')] = n.getAttribute('formatCode'); });
      const cx = firstEl(st, 'cellXfs');
      if (cx) els(cx, 'xf').forEach((x) => xfDate.push(isDateFmt(+x.getAttribute('numFmtId') || 0, codes)));
    }

    const sheets = [];
    for (const s of els(wb, 'sheet')) {
      const path = rels[s.getAttributeNS(NS_REL, 'id')];
      const text = path && (await fileText(files, path));
      const rows = [];
      if (text) {
        const doc = xml(text);
        for (const row of els(doc, 'row')) {
          const r0 = +row.getAttribute('r');
          const out = [];
          let auto = 0;
          for (const c of els(row, 'c')) {
            const ref = c.getAttribute('r');
            const ci = ref ? colIndex(ref) : auto;
            auto = ci + 1;
            const t = c.getAttribute('t');
            const vEl = firstEl(c, 'v');
            const v = vEl ? vEl.textContent : null;
            let val = null;
            if (t === 's') val = v === null ? null : shared[+v];
            else if (t === 'inlineStr') val = els(c, 't').map((x) => x.textContent).join('');
            else if (t === 'str') val = v;
            else if (t === 'b') val = v === '1';
            else if (t === 'e') val = null;
            else if (v !== null && v !== '') {
              const num = Number(v);
              val = xfDate[+c.getAttribute('s') || 0] && isFinite(num) ? serialToDate(num) : num;
            }
            out[ci] = val === '' ? null : val;
          }
          const idx = (r0 || rows.length + 1) - 1;
          while (rows.length < idx) rows.push([]);
          rows[idx] = Array.from(out, (x) => (x === undefined ? null : x));
        }
      }
      sheets.push({ name: s.getAttribute('name'), rows });
    }
    return { sheets };
  }

  /* ---------- Écriture ---------- */
  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  function crc32(u8) {
    let c = 0xffffffff;
    for (let i = 0; i < u8.length; i++) c = crcTable[(c ^ u8[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  async function deflateRaw(u8) {
    const s = new Blob([u8]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(s).arrayBuffer());
  }
  async function zip(entries) {
    const now = new Date();
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const parts = [];
    const central = [];
    let offset = 0;
    const canDeflate = typeof CompressionStream !== 'undefined';
    for (const [name, text] of entries) {
      const raw = te.encode(text);
      const nameB = te.encode(name);
      let method = 0;
      let data = raw;
      if (canDeflate) { data = await deflateRaw(raw); method = 8; }
      const crc = crc32(raw);
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
      lh.setUint16(8, method, true); lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true);
      lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, raw.length, true);
      lh.setUint16(26, nameB.length, true); lh.setUint16(28, 0, true);
      parts.push(lh.buffer, nameB, data);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
      ch.setUint16(8, 0x0800, true); ch.setUint16(10, method, true); ch.setUint16(12, dosTime, true);
      ch.setUint16(14, dosDate, true); ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true);
      ch.setUint32(24, raw.length, true); ch.setUint16(28, nameB.length, true); ch.setUint32(42, offset, true);
      central.push(ch.buffer, nameB);
      offset += 30 + nameB.length + data.length;
    }
    let cdSize = 0;
    central.forEach((b) => { cdSize += b.byteLength !== undefined ? b.byteLength : b.length; });
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end.buffer], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
  }

  const esc = (s) =>
    String(s)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const dateToSerial = (d) => Math.round((d.getTime() / 86400000 + 25569) * 1e6) / 1e6;

  const STYLES =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts>' +
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>' +
    '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0B5A78"/><bgColor indexed="64"/></patternFill></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"><alignment vertical="center" wrapText="1"/></xf>' +
    '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

  /* sheets: [{name, rows:[[...]], widths:[..], header:true, money:[colIdx]}] */
  async function write(sheets) {
    const sst = [];
    const sstMap = new Map();
    const sidx = (s) => {
      if (!sstMap.has(s)) { sstMap.set(s, sst.length); sst.push(s); }
      return sstMap.get(s);
    };
    const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
    const entries = [];
    const sheetXmls = sheets.map((sh) => {
      const money = new Set(sh.money || []);
      let maxCol = 0;
      const rowsXml = sh.rows.map((row, ri) => {
        const cells = [];
        row.forEach((v, ci) => {
          if (v === null || v === undefined || v === '') return;
          maxCol = Math.max(maxCol, ci + 1);
          const ref = colName(ci) + (ri + 1);
          if (sh.header && ri === 0) cells.push(`<c r="${ref}" s="2" t="s"><v>${sidx(String(v))}</v></c>`);
          else if (v instanceof Date) cells.push(`<c r="${ref}" s="1"><v>${dateToSerial(v)}</v></c>`);
          else if (typeof v === 'number' && isFinite(v)) cells.push(`<c r="${ref}"${money.has(ci) ? ' s="3"' : ''}><v>${v}</v></c>`);
          else if (typeof v === 'boolean') cells.push(`<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`);
          else cells.push(`<c r="${ref}" t="s"><v>${sidx(String(v))}</v></c>`);
        });
        return `<row r="${ri + 1}">${cells.join('')}</row>`;
      });
      const widths = (sh.widths || []).map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
      const view = sh.header
        ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
        : '';
      const filter = sh.header && sh.rows.length > 1 && maxCol ? `<autoFilter ref="A1:${colName(maxCol - 1)}${sh.rows.length}"/>` : '';
      return (
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${NS}">${view}` +
        (widths ? `<cols>${widths}</cols>` : '') +
        `<sheetData>${rowsXml.join('')}</sheetData>${filter}</worksheet>`
      );
    });
    const safe = (n, i) => esc(String(n || 'Feuille' + (i + 1)).replace(/[\[\]:*?\/\\]/g, ' ').slice(0, 31));
    entries.push([
      '[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>',
    ]);
    entries.push([
      '_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    ]);
    entries.push([
      'xl/workbook.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${NS}" xmlns:r="${NS_REL}"><sheets>` +
        sheets.map((s, i) => `<sheet name="${safe(s.name, i)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
        '</sheets></workbook>',
    ]);
    entries.push([
      'xl/_rels/workbook.xml.rels',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
        `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
        `<Relationship Id="rId${sheets.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    ]);
    entries.push(['xl/styles.xml', STYLES]);
    sheetXmls.forEach((x, i) => entries.push([`xl/worksheets/sheet${i + 1}.xml`, x]));
    entries.push([
      'xl/sharedStrings.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="${NS}" count="${sst.length}" uniqueCount="${sst.length}">` +
        sst.map((s) => `<si><t xml:space="preserve">${esc(s)}</t></si>`).join('') + '</sst>',
    ]);
    return zip(entries);
  }

  g.XLSXLite = { read, write };
})(window);
