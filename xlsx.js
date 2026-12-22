"use strict";

const spreadsheetNamespace = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const xlsxType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipWorkbook(parts) {
  const encoder = new TextEncoder();
  const local = [];
  const directory = [];
  let offset = 0;
  let directorySize = 0;
  for (const [name, content] of Object.entries(parts)) {
    const filename = encoder.encode(name);
    const file = typeof content === "string" ? encoder.encode(content) : content;
    const crc = crc32(file);
    const header = new DataView(new ArrayBuffer(30));
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(4, 20, true);
    header.setUint16(12, 0x21, true);
    header.setUint32(14, crc, true);
    header.setUint32(18, file.length, true);
    header.setUint32(22, file.length, true);
    header.setUint16(26, filename.length, true);
    local.push(header.buffer, filename, file);

    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(14, 0x21, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, file.length, true);
    entry.setUint32(24, file.length, true);
    entry.setUint16(28, filename.length, true);
    entry.setUint32(42, offset, true);
    directory.push(entry.buffer, filename);
    offset += 30 + filename.length + file.length;
    directorySize += 46 + filename.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, directory.length / 2, true);
  end.setUint16(10, directory.length / 2, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  return new Blob([...local, ...directory, end.buffer], {type: xlsxType});
}

async function inspectWorkbook(file) {
  const parts = await readWorkbook(file);
  const book = parsePart(parts, "xl/workbook.xml");
  const uses1904 = ["1", "true"].includes(elements(book, "workbookPr")[0]?.getAttribute("date1904"));
  const relations = parsePart(parts, "xl/_rels/workbook.xml.rels");
  const sheet = elements(book, "sheet").find(item => item.getAttribute("name").trim() === "WJ");
  const id = sheet?.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id");
  const relation = elements(relations, "Relationship").find(item => item.getAttribute("Id") === id);
  if (!relation) throw new Error("В книге не найден лист WJ.");
  const path = new URL(relation.getAttribute("Target"), "https://workbook.invalid/xl/workbook.xml").pathname.slice(1);
  const doc = parsePart(parts, path);
  const shared = parts["xl/sharedStrings.xml"]
    ? elements(parsePart(parts, "xl/sharedStrings.xml"), "si").map(textOf) : [];
  function valueAt(ref) {
    const cell = doc.querySelector('c[r="' + ref + '"]');
    const value = elements(cell, "v")[0]?.textContent ?? "";
    if (cell?.getAttribute("t") === "s") return shared[Number(value)];
    if (cell?.getAttribute("t") === "inlineStr") return textOf(cell);
    return value;
  }
  const project = /^(\d{5})[./-](\d+(?:\.\d+)*)$/.exec(valueAt("C4")?.trim());
  if (!project) throw new Error("В C4 ожидается номер проекта и дробь, например 99999/02 или 26084/2.12.");
  const welds = elements(doc, "row").map(item => {
    const row = Number(item.getAttribute("r"));
    return {row, id: valueAt("A" + row)?.trim()};
  }).filter(item => item.row > 7 && /^W\d+(?:\.\d+)*$/.test(item.id));
  if (!welds.length || welds.length > 300 || new Set(welds.map(item => item.id)).size !== welds.length) {
    throw new Error("На листе WJ должно быть от 1 до 300 швов с уникальными номерами.");
  }
  return {project: project[1] + "-" + project[2], welds, parts, path, doc, uses1904};
}

function sameWelds(left, right) {
  return left.length === right.length && left.every(({id, row}, i) =>
    id === right[i].id && row === right[i].row);
}

function workbookFor(records, template, catalogWelds = []) {
  const added = new Set(catalogWelds.filter(w => w.added).map(w => w.id));
  const {welds, parts, path, doc, uses1904} = template;
  for (const {id, row} of welds) {
    const record = records[id];
    if (!record) {
      if (!added.has(id)) continue;
      for (const column of ["E", "G"]) {
        const cell = doc.querySelector('c[r="' + column + row + '"]');
        if (!cell) continue;
        if (elements(cell, "f").length) throw new Error("Формула в " + column + row);
        cell.removeAttribute("t");
        cell.replaceChildren();
      }
      continue;
    }
    for (const [column, value] of [["E", record.stamp], ["G", record.date]]) {
      const cell = ensureCell(doc, column, row);
      if (elements(cell, "f").length) throw new Error("В ячейке " + column + row + " находится формула.");
      if (column === "G") {
        cell.setAttribute("t", "n");
        const date = doc.createElementNS(spreadsheetNamespace, "v");
        date.textContent = Date.parse(value + "T00:00:00Z") / 86400000 + (uses1904 ? 24107 : 25569);
        cell.replaceChildren(date);
      } else {
        cell.setAttribute("t", "inlineStr");
        const inline = doc.createElementNS(spreadsheetNamespace, "is");
        const content = doc.createElementNS(spreadsheetNamespace, "t");
        content.textContent = value;
        inline.append(content);
        cell.replaceChildren(inline);
      }
    }
  }
  return zipWorkbook({...parts, [path]: new XMLSerializer().serializeToString(doc)});
}

function elements(node, name) {
  return node ? Array.from(node.getElementsByTagNameNS("*", name)) : [];
}

function textOf(node) {
  return elements(node, "t").map(item => item.textContent).join("");
}

function parsePart(parts, path) {
  if (!parts[path]) throw new Error("Книга Excel повреждена или защищена.");
  const text = new TextDecoder().decode(parts[path]);
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (elements(doc, "parsererror").length) throw new Error("Некорректный лист Excel.");
  return doc;
}

function ensureCell(doc, column, rowNumber) {
  const ref = column + rowNumber;
  const existing = doc.querySelector('c[r="' + ref + '"]');
  if (existing) return existing;
  const row = doc.querySelector('row[r="' + rowNumber + '"]');
  const cell = doc.createElementNS(spreadsheetNamespace, "c");
  cell.setAttribute("r", ref);
  const after = elements(row, "c").find(item => {
    const otherColumn = item.getAttribute("r").replace(/\d+$/, "");
    return otherColumn.length > column.length ||
      (otherColumn.length === column.length && otherColumn > column);
  });
  row.insertBefore(cell, after ?? null);
  return cell;
}

async function readWorkbook(file) {
  if (file.size > 10 * 1024 * 1024) throw new Error("Для пилота используйте книгу меньше 10 МБ.");
  const data = await file.arrayBuffer();
  const view = new DataView(data);
  const bytes = new Uint8Array(data);
  let end = bytes.length - 22;
  const start = Math.max(0, end - 65535);
  while (end >= start && (view.getUint32(end, true) !== 0x06054b50 ||
      end + 22 + view.getUint16(end + 20, true) !== bytes.length)) end--;
  if (end < start) throw new Error("Сохраните копию исходного .xls в Excel как .xlsx.");
  const count = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  const parts = Object.create(null);
  let unpacked = 0;
  for (let i = 0; i < count; i++) {
    if (view.getUint32(offset, true) !== 0x02014b50) throw new Error("Некорректный архив Excel.");
    const method = view.getUint16(offset + 10, true);
    const length = view.getUint32(offset + 20, true);
    const size = view.getUint32(offset + 24, true);
    const filenameLength = view.getUint16(offset + 28, true);
    const local = view.getUint32(offset + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + filenameLength));
    offset += 46 + filenameLength + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
    unpacked += size;
    if (unpacked > 40 * 1024 * 1024 || ![0, 8].includes(method)) throw new Error("Формат книги не поддерживается.");
    const from = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const compressed = bytes.subarray(from, from + length);
    const content = method === 0 ? compressed : new Uint8Array(await new Response(
      new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"))
    ).arrayBuffer());
    if (content.length !== size) throw new Error("Книга Excel повреждена.");
    parts[name] = content;
  }
  return parts;
}
