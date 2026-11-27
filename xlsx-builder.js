/**
 * Generador nativo de archivos Excel (.xlsx - OpenXML) sin dependencias externas.
 * Funciona 100% offline (incluso abriendo index.html con doble clic vía file://).
 * Soporta múltiples hojas, estilos (colores, bordes, fuentes, alineación), celdas fusionadas,
 * formato de texto '@' para conservar ceros a la izquierda en DNI/Acto Médico/Teléfono y anchos de columna.
 */
(function (global) {
  'use strict';

  // Tabla CRC32 estándar para archivos ZIP
  const CRC_TABLE = (function () {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function encodeUTF8(str) {
    return new TextEncoder().encode(str);
  }

  // Empaquetador ZIP ligero (método STORE = 0, compatible con Excel, LibreOffice y Google Sheets)
  function createZipBlob(files) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    const now = new Date();
    const dosTime = ((now.getHours() & 0x1F) << 11) | ((now.getMinutes() & 0x3F) << 5) | ((now.getSeconds() >> 1) & 0x1F);
    const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7F) << 9) | (((now.getMonth() + 1) & 0x0F) << 5) | (now.getDate() & 0x1F);

    for (const file of files) {
      const nameBytes = encodeUTF8(file.name);
      const dataBytes = typeof file.content === 'string' ? encodeUTF8(file.content) : file.content;
      const crc = crc32(dataBytes);
      const size = dataBytes.length;

      // Local file header (30 bytes + name)
      const localHeader = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(localHeader.buffer);
      lv.setUint32(0, 0x04034b50, true); // signature
      lv.setUint16(4, 20, true);         // version needed
      lv.setUint16(6, 0x0800, true);     // UTF-8 flag
      lv.setUint16(8, 0, true);          // compression: store
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      localHeader.set(nameBytes, 30);

      localParts.push(localHeader, dataBytes);

      // Central directory header (46 bytes + name)
      const centralHeader = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(centralHeader.buffer);
      cv.setUint32(0, 0x02014b50, true); // signature
      cv.setUint16(4, 20, true);         // version made by
      cv.setUint16(6, 20, true);         // version needed
      cv.setUint16(8, 0x0800, true);     // UTF-8 flag
      cv.setUint16(10, 0, true);         // store
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      centralHeader.set(nameBytes, 46);

      centralParts.push(centralHeader);
      offset += localHeader.length + size;
    }

    const centralSize = centralParts.reduce((acc, arr) => acc + arr.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    const allChunks = [...localParts, ...centralParts, eocd];
    const totalLen = allChunks.reduce((s, a) => s + a.length, 0);
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const chunk of allChunks) {
      out.set(chunk, pos);
      pos += chunk.length;
    }
    return out;
  }

  function escapeXml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;')
      // Limpiar caracteres de control inválidos en XML 1.0
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
  }

  function colLetter(colIdx) {
    let n = colIdx + 1;
    let str = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      str = String.fromCharCode(65 + rem) + str;
      n = Math.floor((n - 1) / 26);
    }
    return str;
  }

  /**
   * Estilos predefinidos en styles.xml:
   * 0: Normal
   * 1: Título Principal (Azul Oscuro institucional, texto blanco 13pt negrita)
   * 2: Subtítulo / Metadatos (Gris suave, cursiva/normal)
   * 3: Banner Grupo Abancay (Azul EsSalud #00529B, blanco 11pt negrita)
   * 4: Banner Grupo Andahuaylas (Verde Azulado #0F766E, blanco 11pt negrita)
   * 5: Banner Grupo Otros (Índigo/Pizarra #4338CA, blanco 11pt negrita)
   * 6: Encabezado de Tabla (Fondo #E2E8F0, texto oscuro #0F172A negrita, bordes)
   * 7: Celda Texto Normal izquierda con bordes finos (@)
   * 8: Celda Texto Centrado con bordes finos (@) -> para DNI, Acto Médico, Teléfono, Fecha, Hora
   * 9: Celda Texto Alterna (zebra) izquierda con bordes finos (@)
   * 10: Celda Texto Alterna (zebra) centrada con bordes finos (@)
   */
  function buildStylesXml() {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="@"/>
  </numFmts>
  <fonts count="6">
    <font><sz val="10"/><color rgb="FF1E293B"/><name val="Calibri"/></font>
    <font><b/><sz val="13"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><sz val="10"/><color rgb="FF475569"/><name val="Calibri"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF1E293B"/><name val="Calibri"/></font>
  </fonts>
  <fills count="8">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF0B3B68"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF00529B"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF0F766E"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF4338CA"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFE2E8F0"/></patternFill></fill>
  </fills>
  <borders count="3">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
    <border>
      <left style="thin"><color rgb="FF94A3B8"/></left>
      <right style="thin"><color rgb="FF94A3B8"/></right>
      <top style="medium"><color rgb="FF64748B"/></top>
      <bottom style="medium"><color rgb="FF64748B"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="11">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" indent="1"/>
    </xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" indent="1"/>
    </xf>
    <xf numFmtId="0" fontId="3" fillId="4" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" indent="1"/>
    </xf>
    <xf numFmtId="0" fontId="3" fillId="5" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" indent="1"/>
    </xf>
    <xf numFmtId="0" fontId="3" fillId="6" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" indent="1"/>
    </xf>
    <xf numFmtId="164" fontId="4" fillId="7" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center"/>
    </xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center"/>
    </xf>
    <xf numFmtId="164" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center"/>
    </xf>
    <xf numFmtId="164" fontId="0" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center"/>
    </xf>
  </cellXfs>
  <cellStyles count="1">
    <cellStyle name="Normal" xfId="0" builtinId="0"/>
  </cellStyles>
</styleSheet>`;
  }

  function buildWorksheetXml(sheetDef) {
    const { rows, colWidths, merges, autoFilterRef } = sheetDef;
    let colsXml = '';
    if (colWidths && colWidths.length > 0) {
      colsXml = '<cols>' + colWidths.map((w, idx) =>
        `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`
      ).join('') + '</cols>';
    }

    const sheetDataParts = [];
    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const rowObj = rows[rIdx];
      if (!rowObj || !rowObj.cells || rowObj.cells.length === 0) continue;
      const rowNum = rIdx + 1;
      const htAttr = rowObj.height ? ` ht="${rowObj.height}" customHeight="1"` : '';
      const cellXml = rowObj.cells.map((cell, cIdx) => {
        if (cell === null || cell === undefined) return '';
        const ref = `${colLetter(cIdx)}${rowNum}`;
        const val = typeof cell === 'object' ? cell.v : cell;
        const styleIdx = (typeof cell === 'object' && cell.s !== undefined) ? cell.s : 0;
        if (val === '' || val === null || val === undefined) {
          return `<c r="${ref}" s="${styleIdx}"/>`;
        }
        return `<c r="${ref}" s="${styleIdx}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(val)}</t></is></c>`;
      }).join('');
      sheetDataParts.push(`<row r="${rowNum}"${htAttr}>${cellXml}</row>`);
    }

    const autoFilterXml = autoFilterRef ? `<autoFilter ref="${autoFilterRef}"/>` : '';
    const mergesXml = (merges && merges.length > 0)
      ? `<mergeCells count="${merges.length}">` + merges.map(m => `<mergeCell ref="${m}"/>`).join('') + `</mergeCells>`
      : '';

    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetViews><sheetView workbookViewId="0" showGridLines="1"/></sheetViews>
  <sheetFormatPr defaultRowHeight="19"/>
  ${colsXml}
  <sheetData>${sheetDataParts.join('')}</sheetData>
  ${autoFilterXml}
  ${mergesXml}
</worksheet>`;
  }

  function sanitizeSheetName(name, index) {
    const clean = String(name || `Hoja${index + 1}`)
      .replace(/[\\/?*[\]:]/g, ' ')
      .trim()
      .slice(0, 31);
    return clean || `Hoja${index + 1}`;
  }

  function generateWorkbookBytes(sheets) {
    const files = [];

    const sheetOverrides = sheets.map((_, i) =>
      `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
    ).join('\n  ');

    files.push({
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheetOverrides}
</Types>`
    });

    files.push({
      name: '_rels/.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`
    });

    const workbookSheetsXml = sheets.map((s, i) =>
      `<sheet name="${escapeXml(sanitizeSheetName(s.name, i))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`
    ).join('\n    ');

    files.push({
      name: 'xl/workbook.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${workbookSheetsXml}
  </sheets>
</workbook>`
    });

    const wbRelsXml = sheets.map((_, i) =>
      `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
    ).join('\n  ');

    files.push({
      name: 'xl/_rels/workbook.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${wbRelsXml}
  <Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`
    });

    files.push({
      name: 'xl/styles.xml',
      content: buildStylesXml()
    });

    sheets.forEach((sheet, idx) => {
      files.push({
        name: `xl/worksheets/sheet${idx + 1}.xml`,
        content: buildWorksheetXml(sheet)
      });
    });

    return createZipBlob(files);
  }

  /**
   * Construye el archivo Excel (.xlsx) para las citas agrupadas.
   * Columnas exactas solicitadas:
   * 1. Nombre del Médico
   * 2. Nombre del Servicio
   * 3. Acto Médico
   * 4. DNI del Paciente
   * 5. Nombre del Paciente
   * 6. Número de Teléfono
   * 7. Fecha de Cita
   * 8. Hora de Cita
   */
  function buildAppointmentsWorkbook(groupedData, options = {}) {
    const headers = [
      'NOMBRE DEL MÉDICO',
      'SERVICIO',
      'ACTO MÉDICO',
      'DNI PACIENTE',
      'NOMBRE DEL PACIENTE',
      'TELÉFONO',
      'FECHA',
      'HORA'
    ];
    const lastCol = colLetter(headers.length - 1); // 'H'

    function recordToCells(rec, isOdd, includeSedeSuffix) {
      const sLeft = isOdd ? 9 : 7;
      const sCenter = isOdd ? 10 : 8;
      const servicioLabel = includeSedeSuffix && rec.lugarNorm
        ? `${rec.servicioLimpio} (${rec.lugarNorm})`
        : rec.servicioLimpio;
      return [
        { v: rec.medicoResuelto, s: sLeft },
        { v: servicioLabel, s: sLeft },
        { v: rec.actoMedico, s: sCenter },
        { v: rec.dniPaciente, s: sCenter },
        { v: rec.paciente, s: sLeft },
        { v: rec.telefono || '-', s: sCenter },
        { v: rec.fecha, s: sCenter },
        { v: rec.hora, s: sCenter }
      ];
    }

    function computeWidths(records) {
      const mins = [30, 26, 14, 14, 32, 16, 13, 10];
      const maxs = [48, 38, 18, 18, 46, 24, 15, 12];
      const widths = [...mins];
      for (const rec of records) {
        const vals = [
          rec.medicoResuelto,
          rec.servicioLimpio,
          rec.actoMedico,
          rec.dniPaciente,
          rec.paciente,
          rec.telefono || '-',
          rec.fecha,
          rec.hora
        ];
        vals.forEach((v, idx) => {
          const len = String(v || '').length + 3;
          if (len > widths[idx]) {
            widths[idx] = Math.min(maxs[idx], len);
          }
        });
      }
      return widths;
    }

    const allRecords = [
      ...groupedData.abancay,
      ...groupedData.andahuaylas,
      ...groupedData.otros
    ];
    const colWidths = computeWidths(allRecords);

    // Hoja 1: Consolidado agrupado (Abancay -> Andahuaylas -> Otros)
    const consolidatedRows = [];
    const consolidatedMerges = [];

    const fechaGen = options.generatedAt || new Date().toLocaleString('es-PE');
    consolidatedRows.push({
      height: 28,
      cells: [
        { v: 'REPORTE ORDENADO DE CITAS MÉDICAS (ABANCAY / ANDAHUAYLAS)', s: 1 },
        ...Array(headers.length - 1).fill({ v: '', s: 1 })
      ]
    });
    consolidatedMerges.push(`A1:${lastCol}1`);

    consolidatedRows.push({
      height: 20,
      cells: [
        {
          v: `Total: ${allRecords.length} citas | H.II Abancay: ${groupedData.abancay.length} | H.I Andahuaylas: ${groupedData.andahuaylas.length}` +
            (groupedData.otros.length > 0 ? ` | Otros Centros: ${groupedData.otros.length}` : '') +
            ` | Generado: ${fechaGen}`,
          s: 2
        },
        ...Array(headers.length - 1).fill({ v: '', s: 2 })
      ]
    });
    consolidatedMerges.push(`A2:${lastCol}2`);

    consolidatedRows.push({ height: 10, cells: [] });

    const sections = [
      {
        title: `1. H.II ABANCAY (${groupedData.abancay.length} CITAS)`,
        style: 3,
        items: groupedData.abancay,
        alwaysShow: groupedData.abancay.length > 0
      },
      {
        title: `2. H.I ANDAHUAYLAS (${groupedData.andahuaylas.length} CITAS)`,
        style: 4,
        items: groupedData.andahuaylas,
        alwaysShow: groupedData.andahuaylas.length > 0
      }
    ];

    if (groupedData.otros.length > 0) {
      // Sub-agrupar Otros por centro asistencial para claridad total
      const byCenter = new Map();
      for (const item of groupedData.otros) {
        const key = item.lugarNorm || 'OTROS CENTROS';
        if (!byCenter.has(key)) byCenter.set(key, []);
        byCenter.get(key).push(item);
      }
      let subIdx = 0;
      for (const [centerName, items] of byCenter.entries()) {
        subIdx++;
        sections.push({
          title: `3.${subIdx > 1 ? subIdx + ' ' : ' '}OTROS CENTROS — ${centerName} (${items.length} CITAS)`,
          style: 5,
          items,
          alwaysShow: true
        });
      }
    }

    for (const sec of sections) {
      if (!sec.alwaysShow) continue;
      const bannerRowNum = consolidatedRows.length + 1;
      consolidatedRows.push({
        height: 25,
        cells: [
          { v: sec.title, s: sec.style },
          ...Array(headers.length - 1).fill({ v: '', s: sec.style })
        ]
      });
      consolidatedMerges.push(`A${bannerRowNum}:${lastCol}${bannerRowNum}`);

      consolidatedRows.push({
        height: 24,
        cells: headers.map(h => ({ v: h, s: 6 }))
      });

      sec.items.forEach((rec, idx) => {
        consolidatedRows.push({
          height: 20,
          cells: recordToCells(rec, idx % 2 === 1, false)
        });
      });

      consolidatedRows.push({ height: 12, cells: [] });
    }

    const sheets = [
      {
        name: 'Consolidado',
        rows: consolidatedRows,
        colWidths,
        merges: consolidatedMerges
      }
    ];

    // Pestañas adicionales individuales con AutoFiltro listo para usar en Excel
    function buildSingleGroupSheet(sheetName, bannerTitle, bannerStyle, items, includeCenterInOther) {
      const rows = [];
      const merges = [];

      rows.push({
        height: 26,
        cells: [
          { v: `${bannerTitle} — ${items.length} CITAS`, s: bannerStyle },
          ...Array(headers.length - 1).fill({ v: '', s: bannerStyle })
        ]
      });
      merges.push(`A1:${lastCol}1`);

      rows.push({
        height: 24,
        cells: headers.map(h => ({ v: h, s: 6 }))
      });

      items.forEach((rec, idx) => {
        rows.push({
          height: 20,
          cells: recordToCells(rec, idx % 2 === 1, includeCenterInOther)
        });
      });

      const lastRowNum = Math.max(2, rows.length);
      return {
        name: sheetName,
        rows,
        colWidths: computeWidths(items),
        merges,
        autoFilterRef: `A2:${lastCol}${lastRowNum}`
      };
    }

    if (groupedData.abancay.length > 0) {
      sheets.push(buildSingleGroupSheet('H.II Abancay', 'H.II ABANCAY', 3, groupedData.abancay, false));
    }
    if (groupedData.andahuaylas.length > 0) {
      sheets.push(buildSingleGroupSheet('H.I Andahuaylas', 'H.I ANDAHUAYLAS', 4, groupedData.andahuaylas, false));
    }
    if (groupedData.otros.length > 0) {
      sheets.push(buildSingleGroupSheet('Otros Centros', 'OTROS CENTROS ASISTENCIALES', 5, groupedData.otros, true));
    }

    return generateWorkbookBytes(sheets);
  }

  global.XlsxBuilder = {
    generateWorkbookBytes,
    buildAppointmentsWorkbook
  };
})(typeof window !== 'undefined' ? window : globalThis);
