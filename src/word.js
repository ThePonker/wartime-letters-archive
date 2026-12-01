// Word (.docx) export of transcriptions, for relatives.
import { Document, Packer, Paragraph, TextRun, HeadingLevel, Table, TableRow, TableCell, WidthType, PageBreak, BorderStyle } from 'docx';

// Turn transcription marks into Word formatting: crossed out, inserted, underlined.
function runs(line) {
  const out = [];
  const re = /\[crossed out: ([^\]]*)\]|\[inserted: ([^\]]*)\]|(^|\s)_([^_]+)_|\[margin: ([^\]]*)\]/g;
  let last = 0, m;
  while ((m = re.exec(line))) {
    if (m.index > last) out.push(new TextRun(line.slice(last, m.index)));
    if (m[1] != null) out.push(new TextRun({ text: m[1], strike: true }));
    else if (m[2] != null) out.push(new TextRun({ text: m[2], superScript: false, italics: true }));
    else if (m[4] != null) { if (m[3]) out.push(new TextRun(m[3])); out.push(new TextRun({ text: m[4], underline: {} })); }
    else if (m[5] != null) out.push(new TextRun({ text: `[in the margin: ${m[5]}]`, italics: true }));
    last = re.lastIndex;
  }
  if (last < line.length) out.push(new TextRun(line.slice(last)));
  return out;
}

export async function lettersToDocx(items) {
  const children = [
    new Paragraph({ text: 'Wartime Letters', heading: HeadingLevel.TITLE }),
    new Paragraph({ children: [new TextRun({ text: `${items.length} letters · made ${new Date().toLocaleDateString('en-GB', { dateStyle: 'long' })}`, italics: true })] }),
    new Paragraph({ children: [new TextRun({ text: 'Transcriptions keep the writers’ own spelling. Crossed-out words are shown struck through; words added above the line are in italics.', size: 18 })] }),
  ];
  items.forEach(({ l, title, meta, pages }) => {
    children.push(new Paragraph({ children: [new PageBreak()] }));
    children.push(new Paragraph({ text: `${l.ref}  ${title}`, heading: HeadingLevel.HEADING_1 }));
    if (meta.length) {
      children.push(new Table({
        width: { size: 100, type: WidthType.PERCENTAGE },
        borders: { top: { style: BorderStyle.NONE }, bottom: { style: BorderStyle.NONE }, left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE }, insideHorizontal: { style: BorderStyle.SINGLE, size: 2, color: 'DDD1BC' }, insideVertical: { style: BorderStyle.NONE } },
        rows: meta.map(([k, v]) => new TableRow({ children: [
          new TableCell({ width: { size: 25, type: WidthType.PERCENTAGE }, children: [new Paragraph({ children: [new TextRun({ text: k, bold: true, size: 20 })] })] }),
          new TableCell({ children: [new Paragraph({ children: [new TextRun({ text: String(v), size: 20 })] })] }),
        ] })),
      }));
    }
    if (l.summary) children.push(new Paragraph({ spacing: { before: 200 }, children: [new TextRun({ text: l.summary, italics: true })] }));
    for (const p of pages) {
      children.push(new Paragraph({ text: p.label, heading: HeadingLevel.HEADING_3 }));
      const text = (p.text || '').trim() || '[not yet transcribed]';
      for (const para of text.split(/\n{2,}/)) {
        const lines = para.split('\n');
        const r = [];
        lines.forEach((ln, i) => { if (i) r.push(new TextRun({ text: '', break: 1 })); r.push(...runs(ln)); });
        children.push(new Paragraph({ children: r, spacing: { after: 160 } }));
      }
    }
  });
  const doc = new Document({ creator: 'Wartime Letters Archive', title: 'Wartime Letters', styles: { default: { document: { run: { font: 'Georgia', size: 22 } } } }, sections: [{ children }] });
  const blob = await Packer.toBlob(doc);
  return new Uint8Array(await blob.arrayBuffer());
}
