/**
 * Lógica principal: Parser de reportes TXT de citas EsSalud, normalización de servicios/sedes,
 * motor de autocompletado de médicos con persistencia localStorage + respaldo JSON,
 * renderizado agrupado (Abancay -> Andahuaylas -> Otros) y exportación a Excel (.xlsx).
 */
(function (global) {
  'use strict';

  const LEGACY_STORAGE_DOCTORS_KEY = 'essalud_directorio_medicos_v1';
  const LEGACY_STORAGE_CONFIG_KEY = 'essalud_api_config_v1';

  // Diccionario de especialidades truncadas de EsSalud (14 caracteres) -> Nombre completo limpio
  const SERVICE_MAP = [
    [/^(?:MED[I1L]C[I1L]NA\s+C[O0]MPL|MED[.,]?\s*C[O0]MPL)[.\w\s]*$/i, 'MEDICINA COMPLEMENTARIA'],
    [/^MEDICINA\s+GENE[.\w\s]*$/i, 'MEDICINA GENERAL'],
    [/^MEDICINA\s+INTER[.\w\s]*$/i, 'MEDICINA INTERNA'],
    [/^MEDICINA\s+FAMI[.\w\s]*$/i, 'MEDICINA FAMILIAR'],
    [/^(?:MEDICINA\s+FISI|MED\.?\s*FISICA)[.\w\s]*$/i, 'MEDICINA FISICA Y REHABILITACION'],
    [/^END[O0]CR[I1L]N[.\w\s]*$/i, 'ENDOCRINOLOGIA'],
    [/^GASTR[O0]ENT[.\w\s]*$/i, 'GASTROENTEROLOGIA'],
    [/^UR[O0]L[O0]G[I1L]?A?\s+PED[.\w\s]*$/i, 'UROLOGIA PEDIATRICA'],
    [/^UR[O0]L[O0]G[.\w\s]*$/i, 'UROLOGIA GENERAL'],
    [/^CIRUGIA\s+GENER[.\w\s]*$/i, 'CIRUGIA GENERAL'],
    [/^CIRUGIA\s+PEDIA[.\w\s]*$/i, 'CIRUGIA PEDIATRICA'],
    [/^CIRUGIA\s+CABEZ[.\w\s]*$/i, 'CIRUGIA DE CABEZA Y CUELLO'],
    [/^CIRUGIA\s+TORAC[.\w\s]*$/i, 'CIRUGIA DE TORAX Y CARDIOVASCULAR'],
    [/^CIRUGIA\s+PLAST[.\w\s]*$/i, 'CIRUGIA PLASTICA'],
    [/^(?:ORTOPED\.?\s*Y\s*TRA[.\w\s]*|ORTOPEDIA\s*Y\s*T[.\w\s]*)$/i, 'ORTOPEDIA Y TRAUMATOLOGIA'],
    [/^(?:GINECOL\.?\s*Y\s*OBS[.\w\s]*|GINECO\s*OBSTET[.\w\s]*|GINECOLOGIA\s*Y[.\w\s]*)$/i, 'GINECOLOGIA Y OBSTETRICIA'],
    [/^OTORRINOLARIN[.\w\s]*$/i, 'OTORRINOLARINGOLOGIA'],
    [/^ODONTOESTOMAT[.\w\s]*$/i, 'ODONTOLOGIA'],
    [/^ODONTOLOG[.\w\s]*$/i, 'ODONTOLOGIA'],
    [/^ANESTESIOLOG[.\w\s]*$/i, 'ANESTESIOLOGIA'],
    [/^ONCOLOGIA\s+MED[.\w\s]*$/i, 'ONCOLOGIA MEDICA'],
    [/^TERAPIA\s+FISIC[.\w\s]*$/i, 'TERAPIA FISICA'],
    [/^TRABAJO\s+SOCIA[.\w\s]*$/i, 'TRABAJO SOCIAL'],
    [/^CARDIOLOG[.\w\s]*$/i, 'CARDIOLOGIA'],
    [/^DERMATOLOG[.\w\s]*$/i, 'DERMATOLOGIA'],
    [/^OFTALMOLOG[.\w\s]*$/i, 'OFTALMOLOGIA'],
    [/^NEUROCIRUG[.\w\s]*$/i, 'NEUROCIRUGIA'],
    [/^NEUROLOG[.\w\s]*$/i, 'NEUROLOGIA'],
    [/^NEUMOLOG[.\w\s]*$/i, 'NEUMOLOGIA'],
    [/^NEFROLOG[.\w\s]*$/i, 'NEFROLOGIA'],
    [/^REUMATOLOG[.\w\s]*$/i, 'REUMATOLOGIA'],
    [/^PSIQUIATR[.\w\s]*$/i, 'PSIQUIATRIA'],
    [/^PSICOLOG[.\w\s]*$/i, 'PSICOLOGIA'],
    [/^PEDIATR[.\w\s]*$/i, 'PEDIATRIA'],
    [/^GERIATR[.\w\s]*$/i, 'GERIATRIA'],
    [/^HEMATOLOG[.\w\s]*$/i, 'HEMATOLOGIA'],
    [/^INFECTOLOG[.\w\s]*$/i, 'INFECTOLOGIA'],
    [/^NUTRIC[.\w\s]*$/i, 'NUTRICION']
  ];

  const SURNAME_CONNECTORS = new Set([
    'DE', 'DEL', 'LA', 'LAS', 'LOS', 'SAN', 'SANTA', 'MC', 'MAC', 'VAN', 'VON', 'DA', 'DI'
  ]);

  /**
   * Formatea el nombre del médico dejando únicamente sus dos apellidos y su primer nombre.
   * Respeta apellidos compuestos (ej. "DE LA CRUZ PEREZ MARIA LUISA" -> "DE LA CRUZ PEREZ MARIA").
   */
  function formatDoctorShortName(fullStr) {
    const words = String(fullStr || '')
      .replace(/,/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase()
      .split(' ')
      .filter(Boolean);

    if (words.length <= 3) return words.join(' ');

    function takeSurnameGroup(startIdx) {
      const group = [];
      let i = startIdx;
      while (i < words.length && SURNAME_CONNECTORS.has(words[i])) {
        group.push(words[i]);
        i++;
      }
      if (i < words.length) {
        group.push(words[i]);
        i++;
      }
      return { text: group.join(' '), nextIdx: i };
    }

    const s1 = takeSurnameGroup(0);
    const s2 = takeSurnameGroup(s1.nextIdx);
    const firstGivenName = words[s2.nextIdx] || '';

    return [s1.text, s2.text, firstGivenName].filter(Boolean).join(' ');
  }

  function normalizeForCompare(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toUpperCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  function levenshteinDistance(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      let prevDiag = prev[0];
      prev[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const temp = prev[j];
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, prevDiag + cost);
        prevDiag = temp;
      }
    }
    return prev[b.length];
  }

  function wordSimilarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    const maxLen = Math.max(a.length, b.length);
    return maxLen === 0 ? 1 : 1 - levenshteinDistance(a, b) / maxLen;
  }

  function extractSurnameGroupsNorm(nameStr) {
    const words = normalizeForCompare(nameStr).split(' ').filter(Boolean);
    if (words.length === 0) return ['', ''];

    function takeGroup(startIdx) {
      const grp = [];
      let i = startIdx;
      while (i < words.length && SURNAME_CONNECTORS.has(words[i])) {
        grp.push(words[i]);
        i++;
      }
      if (i < words.length) {
        grp.push(words[i]);
        i++;
      }
      return { text: grp.join(' '), nextIdx: i };
    }

    const g1 = takeGroup(0);
    const g2 = takeGroup(g1.nextIdx);
    return [g1.text, g2.text];
  }

  /**
   * Verifica que el nombre devuelto por una consulta de DNI realmente corresponda
   * a los apellidos del médico que aparecen en el TXT (evita falsos positivos cuando
   * el DNI en el TXT tiene un dígito mal leído por OCR y pertenece a otra persona).
   */
  function areSurnamesCompatible(rawTxtName, candidateFullName) {
    const [rawS1, rawS2] = extractSurnameGroupsNorm(rawTxtName);
    const [candS1, candS2] = extractSurnameGroupsNorm(candidateFullName);

    if (!rawS1 || !candS1) return false;

    // 1° apellido: coincidencia exacta, de prefijo (>=4 letras) o similitud >= 0.70 (tolera 1-2 letras de OCR)
    const minLen1 = Math.min(rawS1.length, candS1.length);
    const s1Ok =
      rawS1 === candS1 ||
      (minLen1 >= 4 && (candS1.startsWith(rawS1) || rawS1.startsWith(candS1))) ||
      wordSimilarity(rawS1, candS1) >= 0.70;

    if (!s1Ok) return false;

    // 2° apellido (si aparece en el TXT con al menos 2 letras):
    if (rawS2 && rawS2.length >= 2 && candS2) {
      if (rawS2.length <= 4) {
        // Puede venir truncado al borde de la columna de 18 caracteres (ej. "SULLCAHUAMAN MUR" -> "MUNOZ")
        const prefixCand = candS2.slice(0, rawS2.length);
        const s2ShortOk =
          candS2.startsWith(rawS2) ||
          (rawS2.length >= 2 && candS2.slice(0, 2) === rawS2.slice(0, 2)) ||
          wordSimilarity(rawS2, prefixCand) >= 0.65;
        if (!s2ShortOk) return false;
      } else {
        const prefixCand = candS2.slice(0, rawS2.length);
        const s2LongOk =
          candS2 === rawS2 ||
          candS2.startsWith(rawS2) ||
          wordSimilarity(rawS2, candS2) >= 0.65 ||
          wordSimilarity(rawS2, prefixCand) >= 0.75;
        if (!s2LongOk) return false;
      }
    }

    return true;
  }

  function cleanServiceName(rawServiceActivity) {
    // 1. Quitar sufijos de actividad de EsSalud (incluso pegados sin espacio o con variaciones de puntuación)
    let cleaned = String(rawServiceActivity || '')
      .replace(/\s*(?:ATE[N.,\s]*(?:MED|PED|NO\s*MED|ODONT|URG|ESP|QUIR|COMP|CAM|ENF|PSIC|NUT|OBST|FIS|AMB)[.,\w\s]*|AT[.,]\s*MED[.,\w\s]*|PROC(?:ED)?[.,\w\s]*|TELECONSULTA\w*|TELEMONITOREO\w*|CONS[.,]\s*EXT[.,\w\s]*)\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase();

    // 2. Completar nombres truncados comunes de EsSalud
    for (const [regex, fullTitle] of SERVICE_MAP) {
      if (regex.test(cleaned)) {
        return fullTitle;
      }
    }
    return cleaned || 'SIN SERVICIO';
  }

  function classifyPlace(lugarRaw) {
    const raw = String(lugarRaw || '').replace(/\s+/g, ' ').trim().toUpperCase();
    // Abancay: H.II, H.II AB, H.II ABA, H.II ABAN, H.II ABANC, H.II ABANCA, H.II ABANCAY o texto con ABANCAY
    if (/\bABANC\w*/i.test(raw) || /^H\.?\s*II(?:\s+(?:A|AB[A-Z]*))?$/i.test(raw)) {
      return { group: 'abancay', lugarNorm: 'H.II ABANCAY' };
    }
    // Andahuaylas: H.I, H.I AN, H.I ANDA, H.I ANDAI, H.I ANDAH..., H.I ANDAHUAYLAS o texto con ANDAHUAY
    if (/\bANDAH\w*/i.test(raw) || /^H\.?\s*I(?:\s+(?:A|AN[A-Z]*))?$/i.test(raw)) {
      return { group: 'andahuaylas', lugarNorm: 'H.I ANDAHUAYLAS' };
    }
    return {
      group: 'otros',
      lugarNorm: raw || 'OTRO CENTRO'
    };
  }

  function extractPhones(rawPhoneSegment, gluedToStatus) {
    const parts = String(rawPhoneSegment || '')
      .split('/')
      .map(p => p.replace(/\D/g, '').trim())
      .filter(Boolean);

    if (parts.length === 0) return '';
    if (parts.length === 1) return parts[0];

    const [p1, p2] = parts;
    if (p1 === p2) return p1;

    if (gluedToStatus && p1.length >= 9 && p2.startsWith('9') && p2.length < 9) {
      return p1;
    }

    // Priorizar el celular completo de 9 dígitos para que el campo siempre sea numérico único
    const mobile9 = parts.find(p => /^9\d{8}$/.test(p));
    if (mobile9) return mobile9;

    return p1;
  }

  function formatAppointmentStatus(estadoRaw) {
    const clean = String(estadoRaw || '').trim().toUpperCase();
    if (!clean || /^PENDIENTE$/i.test(clean)) {
      return '-';
    }
    if (/^(?:ANULAD|CANCELAD)/i.test(clean)) {
      return 'CITA ANULADA EN EL SISTEMA';
    }
    return clean;
  }

  function parseLine(line, lineNumber) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return { skip: true };
    if (/^[-=_*\s.]+$/.test(trimmed)) return { skip: true };

    // Ancla principal: Fecha (DD/MM/YYYY) + Hora (HH:MM)
    const dateTimeMatch = trimmed.match(/(\d{2}\/\d{2}\/\d{4})\s+(\d{2}:\d{2})/);
    if (!dateTimeMatch) {
      return { error: true, lineNumber, raw: trimmed };
    }

    const fecha = dateTimeMatch[1];
    const hora = dateTimeMatch[2];
    const leftPart = trimmed.slice(0, dateTimeMatch.index).trim();
    const rightPart = trimmed.slice(dateTimeMatch.index + dateTimeMatch[0].length).trim();

    // Izquierda: [PACIENTE] [DNI_PACIENTE] [ACTO_MEDICO] [SERVICIO + ACTIVIDAD] [DNI_MEDICO] [MEDICO]
    const patientMatch = leftPart.match(/^(.+?)\s+(\d{6,12})\s+(\d{4,12})\s+(.+)$/);
    if (!patientMatch) {
      return { error: true, lineNumber, raw: trimmed };
    }

    const paciente = patientMatch[1].replace(/\s+/g, ' ').trim().toUpperCase();
    const dniPaciente = patientMatch[2].trim();
    const actoMedico = patientMatch[3].trim();
    const serviceAndDoctor = patientMatch[4].trim();

    const docMatch = serviceAndDoctor.match(/^(.+?)\s+(\d{6,12})\s+([A-ZÁÉÍÓÚÑÜa-záéíóúñü\s.'-]+)$/);
    if (!docMatch) {
      return { error: true, lineNumber, raw: trimmed };
    }

    const rawServicioActividad = docMatch[1].trim();
    const dniMedico = docMatch[2].trim();
    const medicoRaw = docMatch[3].replace(/\s+/g, ' ').trim().toUpperCase();
    const servicioLimpio = cleanServiceName(rawServicioActividad);

    // Derecha: [CUPO opcional] [TELEFONOS con /] [ESTADO] [LUGAR]
    let restRight = rightPart;
    let cupo = '';
    const cupoMatch = restRight.match(/^(\d{1,3})(?=\s+(?:\/|\d{5,}|PENDIENTE|NO\s+ATENDID|ATENDID|CITAD|ANULAD|REPROGRAMAD|INASISTENTE))\s*(.*)$/i);
    if (cupoMatch) {
      cupo = cupoMatch[1];
      restRight = cupoMatch[2].trim();
    }

    let rawTelefonos = '';
    let estado = '';
    let lugarRaw = '';
    let gluedToStatus = false;

    const statusMatch = restRight.match(/(PENDIENTE|NO\s+ATENDID[OA]?|ATENDID[OA]?|CITAD[OA]?|REPROGRAMAD[OA]?|INASISTENTE|ANULAD[OA]?|CANCELAD[OA]?)\s*(.*)$/i);
    if (statusMatch) {
      const beforeStatus = restRight.slice(0, statusMatch.index);
      gluedToStatus = beforeStatus.length > 0 && !/\s$/.test(beforeStatus);
      rawTelefonos = beforeStatus.trim();
      estado = statusMatch[1].toUpperCase();
      lugarRaw = statusMatch[2].trim();
    } else {
      rawTelefonos = restRight;
    }

    const telefono = extractPhones(rawTelefonos, gluedToStatus);
    const estadoImpreso = formatAppointmentStatus(estado);
    const { group, lugarNorm } = classifyPlace(lugarRaw);

    return {
      ok: true,
      data: {
        id: `${lineNumber}-${actoMedico}-${dniPaciente}`,
        lineNumber,
        paciente,
        dniPaciente,
        actoMedico,
        servicioRaw: rawServicioActividad,
        servicioLimpio,
        dniMedico,
        medicoRaw,
        medicoResuelto: medicoRaw,
        medicoCompletado: false,
        matchedDoctorId: null,
        fecha,
        hora,
        cupo,
        telefono,
        rawTelefonos,
        estado,
        estadoImpreso,
        lugarRaw,
        lugarNorm,
        group
      }
    };
  }

  function parseTxtContent(text) {
    const lines = String(text || '').split(/\r?\n/);
    const records = [];
    const ignoredLines = [];

    lines.forEach((line, idx) => {
      const res = parseLine(line, idx + 1);
      if (res.ok) {
        records.push(res.data);
      } else if (res.error) {
        ignoredLines.push({ lineNumber: res.lineNumber, raw: res.raw });
      }
    });

    return { records, ignoredLines };
  }

  function mergeSedeStrings(existingSede, incomingSede) {
    const parts = [];
    const seen = new Set();
    for (const raw of [existingSede, incomingSede]) {
      const items = String(raw || '').split('/').map(s => s.trim().toUpperCase()).filter(Boolean);
      for (const it of items) {
        const norm = normalizeForCompare(it);
        if (norm && !seen.has(norm)) {
          seen.add(norm);
          parts.push(it);
        }
      }
    }
    return parts.join(' / ');
  }

  function findByNameInPool(rawNorm, pool) {
    if (!rawNorm || pool.length === 0) return null;

    // A. Por patrón TXT explícito guardado
    for (const doc of pool) {
      if (doc.patronTxt) {
        const patNorm = normalizeForCompare(doc.patronTxt);
        if (patNorm && (patNorm === rawNorm || rawNorm.startsWith(patNorm) || patNorm.startsWith(rawNorm))) {
          return doc;
        }
      }
    }

    // B. El nombre completo empieza por el texto truncado del TXT
    if (rawNorm.length >= 5) {
      const prefixMatches = pool.filter(doc => {
        const fullNorm = normalizeForCompare(formatDoctorShortName(doc.nombreCompleto));
        const hasThreeWords = fullNorm.split(' ').length >= 3;
        return (
          fullNorm === rawNorm ||
          fullNorm.startsWith(rawNorm) ||
          (hasThreeWords && rawNorm.startsWith(fullNorm + ' '))
        );
      });
      if (prefixMatches.length > 0) {
        return prefixMatches[0];
      }
    }

    // C. Coincidencia palabra por palabra en orden
    const rawTokens = rawNorm.split(' ').filter(Boolean);
    if (rawTokens.length >= 2) {
      for (const doc of pool) {
        const fullTokens = normalizeForCompare(doc.nombreCompleto).split(' ').filter(Boolean);
        if (fullTokens.length >= rawTokens.length) {
          const allMatch = rawTokens.every((tok, idx) => fullTokens[idx].startsWith(tok));
          if (allMatch) return doc;
        }
      }
    }

    return null;
  }

  /**
   * Busca la mejor coincidencia en el directorio de médicos para un registro del TXT,
   * comparando también el Servicio para distinguir médicos con el mismo apellido en distintos servicios.
   * Soporta firma (medicoRaw, dniMedico, doctorsList) o (medicoRaw, dniMedico, servicioLimpio, doctorsList).
   */
  function matchDoctor(medicoRaw, dniMedico, servicioOrList, maybeList) {
    const servicioLimpio = Array.isArray(servicioOrList) ? '' : String(servicioOrList || '');
    const doctorsList = Array.isArray(servicioOrList) ? servicioOrList : maybeList;

    if (!doctorsList || doctorsList.length === 0) return null;

    const rawNorm = normalizeForCompare(medicoRaw);
    const cleanDni = String(dniMedico || '').trim();
    const srvNorm = normalizeForCompare(servicioLimpio);

    const sameServicePool = srvNorm
      ? doctorsList.filter(d => d.servicio && normalizeForCompare(d.servicio) === srvNorm)
      : doctorsList;
    const emptyServicePool = srvNorm
      ? doctorsList.filter(d => !d.servicio || !String(d.servicio).trim())
      : [];

    // 1. Por DNI del médico con apellidos compatibles (priorizando mismo servicio)
    if (cleanDni) {
      const dniCandidates = doctorsList.filter(d =>
        d.dniMedico &&
        String(d.dniMedico).trim() === cleanDni &&
        (!rawNorm || d.manualOverride || areSurnamesCompatible(rawNorm, d.nombreCompleto))
      );

      if (dniCandidates.length > 0) {
        if (srvNorm) {
          const exactSrvDni = dniCandidates.find(d => d.servicio && normalizeForCompare(d.servicio) === srvNorm);
          if (exactSrvDni) return exactSrvDni;
          const emptySrvDni = dniCandidates.find(d => !d.servicio || !String(d.servicio).trim());
          if (emptySrvDni) return emptySrvDni;

          // Si otro médico registrado para este servicio específico coincide por nombre, darle prioridad
          const bySameServiceName = findByNameInPool(rawNorm, sameServicePool);
          if (bySameServiceName) return bySameServiceName;
        }
        return dniCandidates[0];
      }
    }

    if (!rawNorm) return null;

    // 2. Coincidencia por nombre / patrón dentro del MISMO servicio
    const matchInSameService = findByNameInPool(rawNorm, sameServicePool);
    if (matchInSameService) return matchInSameService;

    // 3. Respaldo solo para médicos antiguos que aún no tenían servicio registrado
    // (Nunca cruza un médico que ya tenga registrado OTRO servicio distinto)
    if (srvNorm) {
      return findByNameInPool(rawNorm, emptyServicePool);
    }

    return null;
  }

  function applyDoctorMatches(records, doctorsList) {
    for (const rec of records) {
      const matched = matchDoctor(rec.medicoRaw, rec.dniMedico, rec.servicioLimpio, doctorsList);
      if (matched) {
        rec.medicoResuelto = formatDoctorShortName(matched.nombreCompleto);
        rec.medicoCompletado = true;
        rec.matchedDoctorId = matched.id;
      } else {
        rec.medicoResuelto = formatDoctorShortName(rec.medicoRaw);
        rec.medicoCompletado = false;
        rec.matchedDoctorId = null;
      }
    }
    return records;
  }

  function dateTimeToSortable(fecha, hora) {
    const [dd = '00', mm = '00', yyyy = '0000'] = String(fecha || '').split('/');
    return `${yyyy}${mm}${dd}_${hora || '00:00'}`;
  }

  function sortRecords(records, sortMode) {
    const copy = [...records];
    if (sortMode === 'original') {
      return copy.sort((a, b) => a.lineNumber - b.lineNumber);
    }
    if (sortMode === 'servicio_medico_hora') {
      return copy.sort((a, b) =>
        a.servicioLimpio.localeCompare(b.servicioLimpio, 'es') ||
        a.medicoResuelto.localeCompare(b.medicoResuelto, 'es') ||
        dateTimeToSortable(a.fecha, a.hora).localeCompare(dateTimeToSortable(b.fecha, b.hora))
      );
    }
    if (sortMode === 'hora') {
      return copy.sort((a, b) =>
        dateTimeToSortable(a.fecha, a.hora).localeCompare(dateTimeToSortable(b.fecha, b.hora)) ||
        a.medicoResuelto.localeCompare(b.medicoResuelto, 'es')
      );
    }
    // Por defecto: Médico -> Servicio -> Fecha y Hora
    return copy.sort((a, b) =>
      a.medicoResuelto.localeCompare(b.medicoResuelto, 'es') ||
      a.servicioLimpio.localeCompare(b.servicioLimpio, 'es') ||
      dateTimeToSortable(a.fecha, a.hora).localeCompare(dateTimeToSortable(b.fecha, b.hora))
    );
  }

  function groupAndOrderRecords(records, sortMode = 'original') {
    const abancay = [];
    const andahuaylas = [];
    const otros = [];

    for (const rec of records) {
      if (rec.group === 'abancay') abancay.push(rec);
      else if (rec.group === 'andahuaylas') andahuaylas.push(rec);
      else otros.push(rec);
    }

    const sortedOtros = sortMode === 'original'
      ? sortRecords(otros, 'original')
      : sortRecords(otros, sortMode).sort((a, b) => a.lugarNorm.localeCompare(b.lugarNorm, 'es'));

    return {
      abancay: sortRecords(abancay, sortMode),
      andahuaylas: sortRecords(andahuaylas, sortMode),
      otros: sortedOtros
    };
  }

  // Exportar utilidades para pruebas automatizadas en Node.js
  global.EsSaludParser = {
    formatDoctorShortName,
    formatAppointmentStatus,
    areSurnamesCompatible,
    cleanServiceName,
    classifyPlace,
    parseLine,
    parseTxtContent,
    matchDoctor,
    applyDoctorMatches,
    groupAndOrderRecords
  };

  // ============================================================================
  // INTERFAZ DE USUARIO EN EL NAVEGADOR
  // ============================================================================
  if (typeof document === 'undefined') return;

  const state = {
    rawRecords: [],
    ignoredLines: [],
    fileName: '',
    doctors: [],
    apiConfig: { provider: 'auto', token: '', customUrl: '', autoLookupOnUpload: true },
    ocrMismatchedDnis: new Set(),
    serverConnected: false,
    serverMode: 'none',
    sharedStoreActive: false,
    hasServerToken: false,
    autoLookupRunning: false,
    cancelAutoLookup: false,
    searchQuery: '',
    sedeFilter: 'all',
    estadoFilter: 'all',
    sortMode: 'original',
    doctorSearchQuery: '',
    doctorSedeFilter: 'all',
    editingDoctorId: null
  };

  let syncQueue = Promise.resolve();

  function sanitizeSavedDoctors(list) {
    if (!Array.isArray(list)) return { cleaned: [], removedCount: 0 };
    const cleaned = [];
    let removedCount = 0;
    for (const d of list) {
      if (!d || !d.nombreCompleto) continue;
      const shortName = formatDoctorShortName(d.nombreCompleto);
      if (d.patronTxt && !d.manualOverride && !areSurnamesCompatible(d.patronTxt, shortName)) {
        removedCount++;
        continue;
      }
      cleaned.push({
        ...d,
        nombreCompleto: shortName
      });
    }
    return { cleaned, removedCount };
  }

  function readAndPurgeLegacyLocalStorageOnce() {
    let legacyDocs = [];
    try {
      const raw = localStorage.getItem(LEGACY_STORAGE_DOCTORS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        legacyDocs = sanitizeSavedDoctors(parsed).cleaned;
      }
      localStorage.removeItem(LEGACY_STORAGE_DOCTORS_KEY);
      localStorage.removeItem(LEGACY_STORAGE_CONFIG_KEY);
    } catch (_) {}
    return legacyDocs;
  }

  function syncDoctorMutationToServer(payload) {
    syncQueue = syncQueue.then(async () => {
      if (!state.serverConnected || !state.sharedStoreActive) {
        showToast('Conecta la base Redis en Vercel → Storage para guardar médicos globalmente.');
        return;
      }
      try {
        const res = await fetch('/api/doctors', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => null);
        if (res.ok && data && data.ok && Array.isArray(data.doctors)) {
          state.doctors = sanitizeSavedDoctors(data.doctors).cleaned;
          refreshAll();
        } else if (data && data.error) {
          showToast(data.error);
        }
      } catch (_) {
        showToast('Error de red al guardar en la base de datos compartida.');
      }
    });
    return syncQueue;
  }

  async function pullLatestSharedDoctors() {
    if (!state.serverConnected || !state.sharedStoreActive) return;
    try {
      const res = await fetch('/api/doctors', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.ok && Array.isArray(data.doctors)) {
        state.doctors = sanitizeSavedDoctors(data.doctors).cleaned;
        refreshAll();
      }
    } catch (_) {}
  }

  async function initServerConnection() {
    const legacyDocs = readAndPurgeLegacyLocalStorageOnce();

    if (!location.protocol.startsWith('http')) {
      updateServerPill('none', false);
      return;
    }
    try {
      const res = await fetch('/api/state', { cache: 'no-store' });
      if (!res.ok) throw new Error('No API');
      const data = await res.json();
      if (data && data.ok) {
        state.serverConnected = true;
        state.serverMode = data.mode || 'local';
        state.sharedStoreActive = Boolean(data.sharedStore || state.serverMode === 'local');
        state.hasServerToken = Boolean(data.hasServerToken);
        updateServerPill(state.serverMode, state.sharedStoreActive);

        if (state.sharedStoreActive) {
          const serverDocs = Array.isArray(data.doctors) ? sanitizeSavedDoctors(data.doctors).cleaned : [];
          state.doctors = serverDocs;

          // Si había médicos antiguos en el navegador, migrarlos una sola vez a la base global (ya borrados de localStorage)
          if (legacyDocs.length > 0) {
            await syncDoctorMutationToServer({ action: 'batch', doctors: legacyDocs });
          }
        }

        if (data.config) {
          state.apiConfig = {
            provider: data.config.provider || 'decolecta',
            token: data.config.token || '',
            customUrl: data.config.customUrl || '',
            autoLookupOnUpload: true
          };
        }

        refreshAll();
        if (state.rawRecords.length > 0 && hasConfiguredApi()) {
          runAutoLookupForMissingDoctors({ silentIfNone: true });
        }
      }
    } catch (_) {
      state.serverConnected = false;
      state.serverMode = 'none';
      state.sharedStoreActive = false;
      updateServerPill('none', false);
    }
  }

  function updateServerPill(mode, sharedStore) {
    const pill = document.getElementById('serverStatusPill');
    const noCloudBanner = document.getElementById('noCloudStoreBanner');
    if (noCloudBanner) {
      noCloudBanner.classList.toggle('hidden', !(mode === 'cloud' && !sharedStore));
    }
    if (!pill) return;
    if (mode === 'cloud' && sharedStore) {
      pill.textContent = '● Base global activa (todos los usuarios)';
      pill.classList.add('connected');
      pill.title = 'Los médicos se guardan y actualizan para todos los usuarios en tiempo real (sin localStorage)';
    } else if (mode === 'cloud') {
      pill.textContent = '⚠ Falta conectar Storage en Vercel';
      pill.classList.remove('connected');
      pill.title = 'Conecta Redis o Upstash Redis en la pestaña Storage de Vercel';
    } else if (mode === 'local') {
      pill.textContent = '● Servidor local activo (medicos.json)';
      pill.classList.add('connected');
      pill.title = 'Guardando médicos en medicos.json';
    } else {
      pill.textContent = 'Sin conexión a servidor';
      pill.classList.remove('connected');
    }
  }

  function hasConfiguredApi() {
    if (state.hasServerToken) return true;
    if (state.apiConfig.provider === 'custom') {
      return Boolean(state.apiConfig.customUrl && state.apiConfig.customUrl.includes('{dni}'));
    }
    return Boolean(state.apiConfig.token && state.apiConfig.token.trim());
  }

  function extractFullNameClient(payload) {
    if (!payload || typeof payload !== 'object') return null;
    const src = (payload.data && typeof payload.data === 'object') ? payload.data : payload;
    const paterno = String(src.apellidoPaterno || src.apellido_paterno || src.first_last_name || src.apePaterno || '').replace(/\s+/g, ' ').trim().toUpperCase();
    const materno = String(src.apellidoMaterno || src.apellido_materno || src.second_last_name || src.apeMaterno || '').replace(/\s+/g, ' ').trim().toUpperCase();
    const nombresRaw = String(src.nombres || src.first_name || src.preNombres || '').replace(/\s+/g, ' ').trim().toUpperCase();
    const primerNombre = nombresRaw ? nombresRaw.split(' ')[0] : '';
    if (paterno || materno || primerNombre) {
      return [paterno, materno, primerNombre].filter(Boolean).join(' ');
    }
    const full = String(src.nombre_completo || src.nombreCompleto || src.full_name || '').trim();
    return full ? formatDoctorShortName(full) : null;
  }

  async function lookupSingleDni(dni, overrideConfig) {
    const cleanDni = String(dni || '').replace(/\D/g, '').trim();
    if (!/^\d{8}$/.test(cleanDni)) {
      return { ok: false, error: `El DNI "${dni}" debe tener 8 dígitos.` };
    }

    const cfg = overrideConfig || state.apiConfig;

    // 1. Vía recomendada: puente local Node.js (evita bloqueos CORS al 100%)
    if (state.serverConnected) {
      try {
        const res = await fetch('/api/lookup-dni', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            dni: cleanDni,
            provider: cfg.provider,
            token: cfg.token,
            customUrl: cfg.customUrl
          })
        });
        const data = await res.json();
        return data;
      } catch (err) {
        return { ok: false, error: `Error comunicándose con el servidor local: ${err.message}` };
      }
    }

    // 2. Respaldo directo desde el navegador si el usuario abrió index.html sin iniciar.bat
    const cleanToken = String(cfg.token || '').replace(/^Bearer\s+/i, '').trim();
    if (!cleanToken && cfg.provider !== 'custom') {
      return { ok: false, error: 'Configura primero tu Token de acceso en Directorio de Médicos.' };
    }

    const headers = { Accept: 'application/json' };
    if (cleanToken) headers.Authorization = `Bearer ${cleanToken}`;

    try {
      let res;
      if (cfg.provider === 'apiperu') {
        headers['Content-Type'] = 'application/json';
        res = await fetch('https://api.apiperu.dev/dni', {
          method: 'POST',
          headers,
          body: JSON.stringify({ dni: cleanDni })
        });
      } else if (cfg.provider === 'factiliza') {
        res = await fetch(`https://api.factiliza.com/pe/v1/dni/info/${cleanDni}`, { method: 'GET', headers });
      } else if (cfg.provider === 'custom') {
        const target = String(cfg.customUrl || '').replace(/\{dni\}/g, cleanDni);
        res = await fetch(target, { method: 'GET', headers });
      } else {
        const url = cleanToken.startsWith('apis-token-')
          ? `https://api.apis.net.pe/v2/reniec/dni?numero=${cleanDni}`
          : `https://api.decolecta.com/v1/reniec/dni?numero=${cleanDni}`;
        res = await fetch(url, { method: 'GET', headers });
      }

      const data = await res.json();
      if (!res.ok || (data && data.success === false)) {
        return { ok: false, error: (data && (data.message || data.error)) || `HTTP ${res.status}` };
      }
      const nombreCompleto = extractFullNameClient(data);
      if (!nombreCompleto) {
        return { ok: false, error: `Sin nombre para DNI ${cleanDni}.` };
      }
      return { ok: true, dni: cleanDni, nombreCompleto };
    } catch (_) {
      return {
        ok: false,
        corsBlocked: true,
        error: 'El navegador bloqueó la consulta directa (CORS). Cierra esta pestaña y abre la web con doble clic en "iniciar.bat" para consultar DNIs automáticamente sin bloqueos.'
      };
    }
  }

  async function runAutoLookupForMissingDoctors(options = {}) {
    if (state.autoLookupRunning) return;

    if (!hasConfiguredApi()) {
      if (!options.silentIfNone) {
        showToast('Falta configurar la variable DNI_API_TOKEN en el servidor (Vercel).');
      }
      return;
    }

    const unmatched = getUnmatchedDoctorsInTxt().filter(u => {
      const d = String(u.dniMedico || '').trim();
      return /^\d{8}$/.test(d) && !state.ocrMismatchedDnis.has(`${d}|${u.medicoRaw}`);
    });
    if (unmatched.length === 0) {
      if (!options.silentIfNone) {
        showToast('No quedan DNIs nuevos válidos por consultar automáticamente.');
      }
      return;
    }

    state.autoLookupRunning = true;
    state.cancelAutoLookup = false;

    const progressBanner = document.getElementById('autoLookupBanner');
    const progressText = document.getElementById('autoLookupText');
    const progressBar = document.getElementById('autoLookupBar');

    progressBanner.classList.remove('hidden');
    progressBar.style.width = '0%';

    let resolvedCount = 0;
    let mismatchCount = 0;
    let firstError = null;

    for (let i = 0; i < unmatched.length; i++) {
      if (state.cancelAutoLookup) break;
      const item = unmatched[i];
      const pct = Math.round((i / unmatched.length) * 100);
      progressBar.style.width = `${pct}%`;
      progressText.textContent = `Consultando automáticamente DNI ${item.dniMedico} (${item.medicoRaw}) — ${i + 1} de ${unmatched.length}...`;

      const res = await lookupSingleDni(item.dniMedico);
      if (res && res.ok && res.nombreCompleto) {
        // Verificar que los apellidos coincidan con el TXT (protege contra errores de OCR en los dígitos del DNI)
        if (areSurnamesCompatible(item.medicoRaw, res.nombreCompleto)) {
          await upsertDoctor({
            id: null,
            nombreCompleto: res.nombreCompleto,
            patronTxt: item.medicoRaw,
            dniMedico: item.dniMedico,
            servicio: item.servicio || '',
            sede: item.sede || ''
          });
          resolvedCount++;
        } else {
          mismatchCount++;
          state.ocrMismatchedDnis.add(`${item.dniMedico}|${item.medicoRaw}`);
        }
      } else {
        firstError = (res && res.error) || 'Error desconocido';
        if (res && (res.corsBlocked || res.status === 401 || res.status === 403 || res.status === 429 || /Token|CORS|internet/i.test(firstError))) {
          showApiStatus(firstError, false);
          showToast(firstError);
          break;
        }
      }
    }

    progressBar.style.width = '100%';
    state.autoLookupRunning = false;

    setTimeout(() => {
      progressBanner.classList.add('hidden');
    }, 800);

    if (resolvedCount > 0 && mismatchCount > 0) {
      const msg = `Se completaron ${resolvedCount} médico(s). Se descartaron ${mismatchCount} DNI(s) porque en el TXT tenían un dígito errado y no coincidían con los apellidos del médico (complétalos manualmente).`;
      showApiStatus(msg, true);
      showToast(`Completados: ${resolvedCount} | ${mismatchCount} DNI(s) no coincidían con el apellido.`);
    } else if (resolvedCount > 0) {
      const msg = `¡Listo! Se completaron y guardaron automáticamente ${resolvedCount} médico(s) por su DNI.`;
      showApiStatus(msg, true);
      showToast(msg);
    } else if (mismatchCount > 0) {
      const msg = `Los ${mismatchCount} DNI(s) restantes tienen algún dígito mal leído en el TXT (devuelven otra persona distinta al apellido) y se dejaron sin sobrescribir para registro manual.`;
      showApiStatus(msg, false);
      if (!options.silentIfNone) showToast(msg);
    } else if (firstError && !options.silentIfNone) {
      showToast(firstError);
    }
  }

  function showApiStatus(msg, isOk) {
    const box = document.getElementById('apiStatusMsg');
    if (!box) return;
    box.textContent = msg;
    box.classList.remove('hidden', 'ok', 'err');
    box.classList.add(isOk ? 'ok' : 'err');
  }

  function syncApiConfigInputs() {
    const prov = document.getElementById('selectApiProvider');
    const tok = document.getElementById('inputApiToken');
    const cust = document.getElementById('inputCustomApiUrl');
    const chk = document.getElementById('checkAutoLookup');
    const custGroup = document.getElementById('customUrlGroup');
    if (!prov) return;

    prov.value = state.apiConfig.provider || 'decolecta';
    tok.value = state.apiConfig.token || '';
    cust.value = state.apiConfig.customUrl || '';
    chk.checked = state.apiConfig.autoLookupOnUpload !== false;
    custGroup.style.display = prov.value === 'custom' ? 'block' : 'none';
  }

  function uid() {
    return 'doc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function upsertDoctor({ id, nombreCompleto, patronTxt, dniMedico, servicio, sede, manualOverride }) {
    const fullClean = formatDoctorShortName(nombreCompleto);
    const patClean = String(patronTxt || '').replace(/\s+/g, ' ').trim().toUpperCase();
    const dniClean = String(dniMedico || '').replace(/\D/g, '').trim();
    const srvClean = String(servicio || '').replace(/\s+/g, ' ').trim().toUpperCase();
    const sedeClean = mergeSedeStrings('', sede || '');

    if (!fullClean) return Promise.resolve(false);

    let targetDoc = null;

    if (id) {
      const idx = state.doctors.findIndex(d => d.id === id);
      if (idx !== -1) {
        state.doctors[idx] = {
          ...state.doctors[idx],
          nombreCompleto: fullClean,
          patronTxt: patClean,
          dniMedico: dniClean,
          servicio: srvClean,
          sede: mergeSedeStrings(state.doctors[idx].sede, sedeClean),
          manualOverride: Boolean(manualOverride)
        };
        targetDoc = state.doctors[idx];
      }
    } else {
      // Respetar diferencias de servicio cuando dos médicos apellidan igual en distintos servicios
      const existingIdx = state.doctors.findIndex(d => {
        const servicesDiffer = Boolean(
          srvClean && d.servicio && normalizeForCompare(srvClean) !== normalizeForCompare(d.servicio)
        );
        const sameDni = Boolean(dniClean && d.dniMedico === dniClean && areSurnamesCompatible(d.nombreCompleto, fullClean));
        const sameFull = normalizeForCompare(d.nombreCompleto) === normalizeForCompare(fullClean);
        const samePat = Boolean(patClean && d.patronTxt && normalizeForCompare(d.patronTxt) === normalizeForCompare(patClean));

        if (servicesDiffer) {
          return sameDni && sameFull;
        }
        return samePat || sameFull || sameDni;
      });

      if (existingIdx !== -1) {
        state.doctors[existingIdx] = {
          ...state.doctors[existingIdx],
          nombreCompleto: fullClean,
          patronTxt: patClean || state.doctors[existingIdx].patronTxt,
          dniMedico: dniClean || state.doctors[existingIdx].dniMedico,
          servicio: srvClean || state.doctors[existingIdx].servicio || '',
          sede: mergeSedeStrings(state.doctors[existingIdx].sede, sedeClean),
          manualOverride: Boolean(manualOverride || state.doctors[existingIdx].manualOverride)
        };
        targetDoc = state.doctors[existingIdx];
      } else {
        targetDoc = {
          id: uid(),
          nombreCompleto: fullClean,
          patronTxt: patClean,
          dniMedico: dniClean,
          servicio: srvClean,
          sede: sedeClean,
          manualOverride: Boolean(manualOverride)
        };
        state.doctors.unshift(targetDoc);
      }
    }

    refreshAll();
    if (targetDoc) {
      return syncDoctorMutationToServer({ action: 'upsert', doctor: targetDoc }).then(() => true);
    }
    return Promise.resolve(true);
  }

  /**
   * Llena automáticamente el hospital (sede) y el servicio faltante de los médicos guardados
   * según los datos reales del TXT cargado, sincronizando el cambio a la base global.
   */
  function enrichDoctorsFromLoadedRecords() {
    if (state.rawRecords.length === 0 || state.doctors.length === 0) return;

    const modifiedDocs = [];

    for (const rec of state.rawRecords) {
      if (!rec.matchedDoctorId) continue;
      const doc = state.doctors.find(d => d.id === rec.matchedDoctorId);
      if (!doc) continue;

      let changed = false;
      if (rec.lugarNorm) {
        const mergedSede = mergeSedeStrings(doc.sede, rec.lugarNorm);
        if (mergedSede !== (doc.sede || '')) {
          doc.sede = mergedSede;
          changed = true;
        }
      }
      if (!doc.servicio && rec.servicioLimpio) {
        doc.servicio = rec.servicioLimpio;
        changed = true;
      }

      if (changed && !modifiedDocs.some(m => m.id === doc.id)) {
        modifiedDocs.push({ ...doc });
      }
    }

    if (modifiedDocs.length > 0) {
      renderDoctorsDirectory();
      syncDoctorMutationToServer({ action: 'batch', doctors: modifiedDocs });
    }
  }

  function deleteDoctor(id) {
    state.doctors = state.doctors.filter(d => d.id !== id);
    if (state.editingDoctorId === id) {
      resetDoctorForm();
    }
    refreshAll();
    syncDoctorMutationToServer({ action: 'delete', id });
    showToast('Médico eliminado del directorio global.');
  }

  async function loadTxtIntoApp(text, sourceLabel, options = {}) {
    // Sincronizar primero médicos recientes desde la nube para no consultar DNIs ya guardados en otra PC
    if (state.serverConnected && state.sharedStoreActive) {
      await pullLatestSharedDoctors();
    }

    const { records, ignoredLines } = parseTxtContent(text);
    // Los registros de citas viven únicamente en variables temporales de la pestaña actual (jamás se persisten)
    state.rawRecords = records;
    state.ignoredLines = ignoredLines;
    state.fileName = sourceLabel || 'citas.txt';
    refreshAll();
    enrichDoctorsFromLoadedRecords();
    if (records.length > 0) {
      showToast(`Se cargaron ${records.length} citas temporalmente (no se almacenan).`);
      if (!options.skipAutoLookup && state.apiConfig.autoLookupOnUpload && hasConfiguredApi()) {
        runAutoLookupForMissingDoctors({ silentIfNone: true });
      }
    } else {
      showToast('No se encontraron líneas con el formato de citas esperado.');
    }
  }

  function clearLoadedAppointments() {
    state.rawRecords = [];
    state.ignoredLines = [];
    state.fileName = '';
    const pasteArea = document.getElementById('pasteTextarea');
    if (pasteArea) pasteArea.value = '';
    refreshAll();
    showToast('Citas limpiadas de la pantalla.');
  }

  function readFileSmartEncoding(file) {
    const reader = new FileReader();
    reader.onload = function (e) {
      const buffer = e.target.result;
      let text = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
      // Si el TXT proviene de Windows ANSI (ej. letras Ñ en Windows-1252), re-decodificar automáticamente
      if (text.includes('\uFFFD')) {
        text = new TextDecoder('windows-1252').decode(buffer);
      }
      loadTxtIntoApp(text, file.name);
    };
    reader.readAsArrayBuffer(file);
  }

  function getFilteredRecords() {
    const q = normalizeForCompare(state.searchQuery);
    return state.rawRecords.filter(rec => {
      if (state.sedeFilter !== 'all' && rec.group !== state.sedeFilter) {
        return false;
      }
      if (state.estadoFilter === 'pendiente' && rec.estadoImpreso !== '-') {
        return false;
      }
      if (state.estadoFilter === 'anulado' && rec.estadoImpreso !== 'CITA ANULADA EN EL SISTEMA') {
        return false;
      }
      if (!q) return true;
      const haystack = normalizeForCompare(
        `${rec.medicoResuelto} ${rec.medicoRaw} ${rec.servicioLimpio} ${rec.actoMedico} ${rec.dniPaciente} ${rec.paciente} ${rec.telefono} ${rec.fecha} ${rec.lugarNorm} ${rec.estadoImpreso}`
      );
      return haystack.includes(q);
    });
  }

  function getUnmatchedDoctorsInTxt() {
    const map = new Map();
    for (const rec of state.rawRecords) {
      if (!rec.medicoCompletado) {
        const key = `${rec.dniMedico || ''}|${rec.medicoRaw}|${rec.servicioLimpio}`;
        if (!map.has(key)) {
          map.set(key, {
            key,
            medicoRaw: rec.medicoRaw,
            dniMedico: rec.dniMedico,
            servicio: rec.servicioLimpio,
            sede: rec.lugarNorm,
            count: 0
          });
        } else {
          const entry = map.get(key);
          entry.sede = mergeSedeStrings(entry.sede, rec.lugarNorm);
        }
        map.get(key).count += 1;
      }
    }
    return Array.from(map.values()).sort((a, b) => a.medicoRaw.localeCompare(b.medicoRaw, 'es'));
  }

  function switchTab(tabName) {
    document.querySelectorAll('.nav-tab').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.view-panel').forEach(panel => {
      panel.classList.toggle('active', panel.id === `panel-${tabName}`);
    });
  }

  function renderStatsAndBadges() {
    const groupedAll = groupAndOrderRecords(state.rawRecords, state.sortMode);
    document.getElementById('statTotal').textContent = state.rawRecords.length;
    document.getElementById('statAbancay').textContent = groupedAll.abancay.length;
    document.getElementById('statAndahuaylas').textContent = groupedAll.andahuaylas.length;
    document.getElementById('statOtros').textContent = groupedAll.otros.length;

    document.getElementById('badgeDoctorsCount').textContent = state.doctors.length;
    document.getElementById('badgeCitasCount').textContent = state.rawRecords.length;

    const unmatched = getUnmatchedDoctorsInTxt();
    const banner = document.getElementById('unmatchedBanner');
    const unmatchedBadge = document.getElementById('badgeUnmatched');

    if (unmatched.length > 0) {
      banner.classList.remove('hidden');
      document.getElementById('unmatchedCountText').textContent = unmatched.length;
      unmatchedBadge.textContent = `${unmatched.length} sin completar`;
      unmatchedBadge.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
      unmatchedBadge.classList.add('hidden');
    }

    const btnExport = document.getElementById('btnExportExcel');
    const btnCopy = document.getElementById('btnCopyTable');
    const btnClear = document.getElementById('btnClearTxt');
    const hasData = state.rawRecords.length > 0;
    btnExport.disabled = !hasData;
    btnCopy.disabled = !hasData;
    if (btnClear) btnClear.style.display = hasData ? 'inline-flex' : 'none';

    const fileLabel = document.getElementById('loadedFileLabel');
    fileLabel.textContent = state.fileName
      ? `Archivo actual: ${state.fileName} (${state.rawRecords.length} citas)`
      : 'Arrastra aquí tu archivo .txt de citas o haz clic en "Seleccionar TXT"';
  }

  function buildSectionHtml(title, cssClass, items, showCenterBadge) {
    if (items.length === 0) return '';

    const rowsHtml = items.map(rec => {
      const tagHtml = rec.medicoCompletado
        ? `<span class="doc-tag doc-tag-matched" title="Completado automáticamente desde tu directorio">Completado</span>`
        : `<span class="doc-tag doc-tag-raw" title="Haz clic para registrar el nombre completo de este médico">Completar</span>`;

      const servicioHtml = showCenterBadge
        ? `${escapeHtml(rec.servicioLimpio)} <span class="badge badge-neutral">${escapeHtml(rec.lugarNorm)}</span>`
        : escapeHtml(rec.servicioLimpio);

      return `<tr>
        <td>
          <button type="button" class="doctor-cell-btn" data-quick-doc-raw="${escapeHtml(rec.medicoRaw)}" data-quick-doc-dni="${escapeHtml(rec.dniMedico)}" data-quick-doc-srv="${escapeHtml(rec.servicioLimpio)}" data-quick-doc-sede="${escapeHtml(rec.lugarNorm)}" data-quick-doc-id="${escapeHtml(rec.matchedDoctorId || '')}">
            <strong>${escapeHtml(rec.medicoResuelto)}</strong>
            ${tagHtml}
          </button>
        </td>
        <td>${servicioHtml}</td>
        <td class="col-mono">${escapeHtml(rec.actoMedico)}</td>
        <td class="col-mono">${escapeHtml(rec.dniPaciente)}</td>
        <td>${escapeHtml(rec.paciente)}</td>
        <td class="col-mono">${escapeHtml(rec.telefono || '-')}</td>
        <td class="col-mono">${escapeHtml(rec.fecha)}</td>
        <td class="col-mono">${escapeHtml(rec.hora)}</td>
        <td>${escapeHtml(rec.estadoImpreso || '-')}</td>
      </tr>`;
    }).join('');

    return `
      <section class="sede-section">
        <div class="sede-header ${cssClass}">
          <h3 class="sede-title">${escapeHtml(title)}</h3>
          <span class="sede-count">${items.length} ${items.length === 1 ? 'cita' : 'citas'}</span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Nombre del Médico</th>
                <th>Servicio</th>
                <th>Acto Médico</th>
                <th>DNI Paciente</th>
                <th>Nombre del Paciente</th>
                <th>Teléfono</th>
                <th>Fecha</th>
                <th>Hora</th>
                <th>Estado</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  function renderTables() {
    const container = document.getElementById('tablesContainer');
    const emptyState = document.getElementById('emptyState');
    const ignoredBox = document.getElementById('ignoredBox');

    if (state.rawRecords.length === 0) {
      container.innerHTML = '';
      emptyState.style.display = 'block';
      ignoredBox.style.display = 'none';
      return;
    }

    emptyState.style.display = 'none';
    const filtered = getFilteredRecords();
    const grouped = groupAndOrderRecords(filtered, state.sortMode);

    if (filtered.length === 0) {
      container.innerHTML = `<div class="empty-state"><h3>Sin resultados para el filtro actual</h3><p>Prueba cambiando el texto de búsqueda o el filtro de sede.</p></div>`;
    } else {
      let html = '';
      html += buildSectionHtml('1. H.II ABANCAY', 'abancay', grouped.abancay, false);
      html += buildSectionHtml('2. H.I ANDAHUAYLAS', 'andahuaylas', grouped.andahuaylas, false);
      html += buildSectionHtml('3. OTROS CENTROS ASISTENCIALES', 'otros', grouped.otros, true);
      container.innerHTML = html;
    }

    if (state.ignoredLines.length > 0) {
      ignoredBox.style.display = 'block';
      document.getElementById('ignoredSummary').textContent =
        `${state.ignoredLines.length} línea(s) de encabezado u otro formato fueron omitidas (clic para revisar)`;
      document.getElementById('ignoredPre').textContent = state.ignoredLines
        .map(l => `Línea ${l.lineNumber}: ${l.raw}`)
        .join('\n');
    } else {
      ignoredBox.style.display = 'none';
    }
  }

  function renderSedePillsHtml(sedeStr) {
    const clean = String(sedeStr || '').trim();
    if (!clean) {
      return `<span class="sede-pill sede-pill-empty">Se llenará con el TXT</span>`;
    }
    return clean.split('/').map(part => {
      const p = part.trim();
      if (!p) return '';
      if (/ABANCAY/i.test(p)) {
        return `<span class="sede-pill sede-pill-abancay">${escapeHtml(p)}</span>`;
      }
      if (/ANDAHUAYLAS/i.test(p)) {
        return `<span class="sede-pill sede-pill-andahuaylas">${escapeHtml(p)}</span>`;
      }
      return `<span class="sede-pill sede-pill-otros">${escapeHtml(p)}</span>`;
    }).join(' ');
  }

  function matchesDoctorSedeFilter(doc, filterVal) {
    if (!filterVal || filterVal === 'all') return true;
    const sede = String(doc.sede || '').trim().toUpperCase();
    if (filterVal === 'empty') return !sede;
    if (!sede) return false;
    if (filterVal === 'abancay') return /ABANCAY/i.test(sede);
    if (filterVal === 'andahuaylas') return /ANDAHUAYLAS/i.test(sede);
    if (filterVal === 'otros') {
      return sede.split('/').some(part => {
        const p = part.trim();
        return p && !/ABANCAY/i.test(p) && !/ANDAHUAYLAS/i.test(p);
      });
    }
    return true;
  }

  function renderDoctorsDirectory() {
    // 1. Médicos detectados sin registrar en el TXT actual
    const unmatched = getUnmatchedDoctorsInTxt();
    const detectedCard = document.getElementById('detectedDoctorsCard');
    const detectedList = document.getElementById('detectedDoctorsList');

    if (unmatched.length === 0) {
      detectedCard.style.display = state.rawRecords.length > 0 ? 'block' : 'none';
      detectedList.innerHTML = `<p style="margin:0; font-size:0.86rem; color: var(--success); font-weight:600;">Todos los médicos del TXT actual ya están registrados y completados.</p>`;
      document.getElementById('btnSaveAllDetected').style.display = 'none';
    } else {
      detectedCard.style.display = 'block';
      document.getElementById('btnSaveAllDetected').style.display = 'inline-flex';
      detectedList.innerHTML = unmatched.map(item => `
        <div class="detected-row">
          <div class="detected-meta">
            <strong>${escapeHtml(item.medicoRaw)}</strong>
            <span>${escapeHtml(item.servicio)} · ${escapeHtml(item.sede)} (${item.count}) · DNI: ${escapeHtml(item.dniMedico)}</span>
          </div>
          <input
            type="text"
            class="input detected-fullname-input"
            data-raw="${escapeHtml(item.medicoRaw)}"
            data-dni="${escapeHtml(item.dniMedico)}"
            data-srv="${escapeHtml(item.servicio)}"
            data-sede="${escapeHtml(item.sede)}"
            value="${escapeHtml(item.medicoRaw)}"
            placeholder="Escribe el nombre completo aquí..."
          />
          <button
            type="button"
            class="btn btn-primary btn-sm btn-save-single-detected"
            data-raw="${escapeHtml(item.medicoRaw)}"
            data-dni="${escapeHtml(item.dniMedico)}"
            data-srv="${escapeHtml(item.servicio)}"
            data-sede="${escapeHtml(item.sede)}"
          >Guardar</button>
        </div>
      `).join('');
    }

    // 2. Tabla de médicos registrados (con buscador de nombre/servicio/DNI + filtro por hospital)
    const q = normalizeForCompare(state.doctorSearchQuery);
    const filteredDocs = state.doctors.filter(d => {
      if (!matchesDoctorSedeFilter(d, state.doctorSedeFilter)) return false;
      if (!q) return true;
      return normalizeForCompare(
        `${d.nombreCompleto} ${d.servicio || ''} ${d.sede || ''} ${d.patronTxt || ''} ${d.dniMedico || ''}`
      ).includes(q);
    });

    const countBadge = document.getElementById('doctorsFilteredCount');
    if (countBadge) {
      countBadge.textContent = filteredDocs.length === state.doctors.length
        ? `${state.doctors.length} ${state.doctors.length === 1 ? 'médico' : 'médicos'}`
        : `Mostrando ${filteredDocs.length} de ${state.doctors.length}`;
    }

    const tbody = document.getElementById('doctorsTableBody');
    if (filteredDocs.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align:center; padding: 1.8rem; color: var(--text-muted);">
        ${state.doctors.length === 0
          ? 'Aún no hay médicos guardados. Regístralos en el formulario de la izquierda o al cargar un TXT.'
          : 'No se encontraron médicos con ese nombre o filtro de hospital.'}
      </td></tr>`;
      return;
    }

    tbody.innerHTML = filteredDocs.map(doc => {
      const metaParts = [];
      if (doc.patronTxt) metaParts.push(doc.patronTxt);
      if (doc.dniMedico) metaParts.push(`DNI: ${doc.dniMedico}`);
      const metaText = metaParts.length > 0 ? metaParts.join(' · ') : 'Prefijo automático';

      return `
        <tr>
          <td><strong>${escapeHtml(doc.nombreCompleto)}</strong></td>
          <td>${doc.servicio ? escapeHtml(doc.servicio) : '<span style="color: var(--text-light); font-size: 0.78rem;">Sin servicio</span>'}</td>
          <td>${renderSedePillsHtml(doc.sede)}</td>
          <td class="col-mono" style="font-size: 0.76rem; color: var(--text-muted);">${escapeHtml(metaText)}</td>
          <td style="white-space: nowrap; text-align: right;">
            <button type="button" class="btn btn-outline btn-sm" data-edit-doc="${escapeHtml(doc.id)}">Editar</button>
            <button type="button" class="btn btn-danger-ghost btn-sm" data-del-doc="${escapeHtml(doc.id)}">Eliminar</button>
          </td>
        </tr>
      `;
    }).join('');
  }

  function resetDoctorForm() {
    state.editingDoctorId = null;
    document.getElementById('docFormTitle').textContent = 'Registrar Médico Manualmente';
    document.getElementById('inputDocFull').value = '';
    document.getElementById('inputDocService').value = '';
    document.getElementById('inputDocPattern').value = '';
    document.getElementById('inputDocDni').value = '';
    document.getElementById('editDocSedeInfo').style.display = 'none';
    document.getElementById('btnSubmitDoc').textContent = 'Guardar Médico';
    document.getElementById('btnCancelEditDoc').style.display = 'none';
  }

  function populateDoctorFormForEdit(doc) {
    state.editingDoctorId = doc.id;
    document.getElementById('docFormTitle').textContent = 'Editar Médico Guardado';
    document.getElementById('inputDocFull').value = doc.nombreCompleto || '';
    document.getElementById('inputDocService').value = doc.servicio || '';
    document.getElementById('inputDocPattern').value = doc.patronTxt || '';
    document.getElementById('inputDocDni').value = doc.dniMedico || '';
    const sedeBox = document.getElementById('editDocSedeInfo');
    const sedeVal = document.getElementById('editDocSedeValue');
    if (sedeBox && sedeVal) {
      sedeBox.style.display = 'block';
      sedeVal.innerHTML = renderSedePillsHtml(doc.sede);
    }
    document.getElementById('btnSubmitDoc').textContent = 'Actualizar Médico';
    document.getElementById('btnCancelEditDoc').style.display = 'inline-flex';
    document.getElementById('inputDocFull').focus();
  }

  function openQuickDoctorModal(rawName, dniMedico, servicioLimpio, lugarNorm, existingDocId) {
    const modal = document.getElementById('quickDocModal');
    const existing = existingDocId
      ? state.doctors.find(d => d.id === existingDocId)
      : matchDoctor(rawName, dniMedico, servicioLimpio, state.doctors);

    document.getElementById('quickDocId').value = existing ? existing.id : '';
    document.getElementById('quickDocSede').value = lugarNorm || (existing ? existing.sede : '') || '';
    document.getElementById('quickDocRawInfo').textContent =
      `${rawName} · ${servicioLimpio || 'SIN SERVICIO'} · ${lugarNorm || ''} (DNI: ${dniMedico || 'N/D'})`;
    document.getElementById('quickDocPattern').value = existing ? (existing.patronTxt || rawName) : rawName;
    document.getElementById('quickDocDni').value = existing ? (existing.dniMedico || dniMedico) : dniMedico;
    document.getElementById('quickDocService').value = (existing && existing.servicio) ? existing.servicio : (servicioLimpio || '');
    document.getElementById('quickDocFull').value = existing ? existing.nombreCompleto : rawName;

    modal.classList.remove('hidden');
    const input = document.getElementById('quickDocFull');
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  function refreshAll() {
    applyDoctorMatches(state.rawRecords, state.doctors);
    renderStatsAndBadges();
    renderTables();
    renderDoctorsDirectory();
  }

  function exportToExcel() {
    if (state.rawRecords.length === 0) return;
    const activeRecords = getFilteredRecords();
    if (activeRecords.length === 0) {
      showToast('No hay citas con el filtro seleccionado para exportar.');
      return;
    }
    const grouped = groupAndOrderRecords(activeRecords, state.sortMode);
    const bytes = global.XlsxBuilder.buildAppointmentsWorkbook(grouped);
    const blob = new Blob([bytes], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const baseName = state.fileName ? state.fileName.replace(/\.[^.]+$/, '') : 'citas_essalud';
    a.href = url;
    a.download = `${baseName}_ordenado.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    showToast('Archivo Excel (.xlsx) generado y descargado.');
  }

  function copyFormattedTsv() {
    if (state.rawRecords.length === 0) return;
    const grouped = groupAndOrderRecords(getFilteredRecords(), state.sortMode);
    const lines = [];
    const header = ['NOMBRE DEL MEDICO', 'SERVICIO', 'ACTO MEDICO', 'DNI PACIENTE', 'NOMBRE DEL PACIENTE', 'TELEFONO', 'FECHA', 'HORA', 'ESTADO'].join('\t');

    const blocks = [
      ['H.II ABANCAY', grouped.abancay],
      ['H.I ANDAHUAYLAS', grouped.andahuaylas],
      ['OTROS CENTROS', grouped.otros]
    ];

    for (const [label, arr] of blocks) {
      if (arr.length === 0) continue;
      lines.push(`=== ${label} (${arr.length}) ===`);
      lines.push(header);
      for (const r of arr) {
        lines.push([
          r.medicoResuelto,
          r.servicioLimpio,
          r.actoMedico,
          r.dniPaciente,
          r.paciente,
          r.telefono || '-',
          r.fecha,
          r.hora,
          r.estadoImpreso || '-'
        ].join('\t'));
      }
      lines.push('');
    }

    navigator.clipboard.writeText(lines.join('\n')).then(() => {
      showToast('Tabla copiada al portapapeles (lista para pegar en Excel).');
    });
  }

  function bindEvents() {
    // Pestañas superiores
    document.querySelectorAll('.nav-tab').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    // Carga de archivo TXT
    const fileInput = document.getElementById('fileInputTxt');
    document.getElementById('btnSelectTxt').addEventListener('click', () => fileInput.click());
    document.getElementById('btnHeaderUpload').addEventListener('click', () => fileInput.click());

    fileInput.addEventListener('change', e => {
      const file = e.target.files && e.target.files[0];
      if (file) {
        readFileSmartEncoding(file);
        fileInput.value = '';
      }
    });

    // Drag & drop
    const dropzone = document.getElementById('dropzone');
    dropzone.addEventListener('dragover', e => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', e => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) readFileSmartEncoding(file);
    });

    // Botón seleccionar TXT desde el estado vacío
    const emptyUploadBtn = document.getElementById('btnEmptyUpload');
    if (emptyUploadBtn) {
      emptyUploadBtn.addEventListener('click', () => fileInput.click());
    }

    // Modal pegar texto directo
    const pasteModal = document.getElementById('pasteModal');
    document.getElementById('btnOpenPaste').addEventListener('click', () => {
      pasteModal.classList.remove('hidden');
      document.getElementById('pasteTextarea').focus();
    });
    document.getElementById('btnClosePaste').addEventListener('click', () => pasteModal.classList.add('hidden'));
    document.getElementById('btnCancelPaste').addEventListener('click', () => pasteModal.classList.add('hidden'));
    document.getElementById('btnProcessPaste').addEventListener('click', () => {
      const pasteArea = document.getElementById('pasteTextarea');
      const txt = pasteArea.value;
      pasteArea.value = '';
      pasteModal.classList.add('hidden');
      loadTxtIntoApp(txt, 'texto_pegado.txt');
    });

    const clearBtn = document.getElementById('btnClearTxt');
    if (clearBtn) {
      clearBtn.addEventListener('click', clearLoadedAppointments);
    }

    // Botones alerta médicos sin completar
    document.getElementById('btnGoCompleteDoctors').addEventListener('click', () => {
      switchTab('medicos');
    });
    document.getElementById('btnAutoCompleteNow').addEventListener('click', () => {
      runAutoLookupForMissingDoctors({ silentIfNone: false });
    });
    document.getElementById('btnCancelAutoLookup').addEventListener('click', () => {
      state.cancelAutoLookup = true;
    });

    // Botones individuales "🔍 Buscar DNI" en formulario manual y modal rápido
    document.getElementById('btnLookupSingleForm').addEventListener('click', async () => {
      const dni = document.getElementById('inputDocDni').value;
      const res = await lookupSingleDni(dni);
      if (res && res.ok) {
        document.getElementById('inputDocFull').value = res.nombreCompleto;
        showToast(`Encontrado: ${res.nombreCompleto}`);
      } else {
        showToast((res && res.error) || 'No se pudo consultar el DNI.');
      }
    });

    document.getElementById('btnLookupQuickModal').addEventListener('click', async () => {
      const dni = document.getElementById('quickDocDni').value;
      const pat = document.getElementById('quickDocPattern').value;
      const res = await lookupSingleDni(dni);
      if (res && res.ok) {
        if (pat && !areSurnamesCompatible(pat, res.nombreCompleto)) {
          showToast(`Aviso: El DNI ${dni} pertenece a "${res.nombreCompleto}" (no coincide con "${pat}", posible error de DNI en el TXT).`);
          return;
        }
        document.getElementById('quickDocFull').value = res.nombreCompleto;
        showToast(`Encontrado: ${res.nombreCompleto}`);
      } else {
        showToast((res && res.error) || 'No se pudo consultar el DNI.');
      }
    });

    // Filtros y ordenamiento
    document.getElementById('searchInput').addEventListener('input', e => {
      state.searchQuery = e.target.value;
      renderTables();
    });
    document.getElementById('sedeSelect').addEventListener('change', e => {
      state.sedeFilter = e.target.value;
      renderTables();
    });
    document.getElementById('estadoSelect').addEventListener('change', e => {
      state.estadoFilter = e.target.value;
      renderTables();
    });
    document.getElementById('sortSelect').addEventListener('change', e => {
      state.sortMode = e.target.value;
      renderTables();
    });

    // Exportar Excel y Copiar
    document.getElementById('btnExportExcel').addEventListener('click', exportToExcel);
    document.getElementById('btnCopyTable').addEventListener('click', copyFormattedTsv);

    // Clic directo sobre el médico en la tabla de citas
    document.getElementById('tablesContainer').addEventListener('click', e => {
      const btn = e.target.closest('.doctor-cell-btn');
      if (!btn) return;
      openQuickDoctorModal(
        btn.dataset.quickDocRaw,
        btn.dataset.quickDocDni,
        btn.dataset.quickDocSrv,
        btn.dataset.quickDocSede,
        btn.dataset.quickDocId
      );
    });

    // Modal rápido de completar médico
    const quickModal = document.getElementById('quickDocModal');
    document.getElementById('btnCloseQuickDoc').addEventListener('click', () => quickModal.classList.add('hidden'));
    document.getElementById('btnCancelQuickDoc').addEventListener('click', () => quickModal.classList.add('hidden'));
    document.getElementById('quickDocForm').addEventListener('submit', e => {
      e.preventDefault();
      const pat = document.getElementById('quickDocPattern').value;
      const rawDni = document.getElementById('quickDocDni').value.trim();
      const safeDni = state.ocrMismatchedDnis.has(`${rawDni}|${pat}`) ? '' : rawDni;
      upsertDoctor({
        id: document.getElementById('quickDocId').value || null,
        nombreCompleto: document.getElementById('quickDocFull').value,
        servicio: document.getElementById('quickDocService').value,
        sede: document.getElementById('quickDocSede').value,
        patronTxt: pat,
        dniMedico: safeDni,
        manualOverride: true
      }).then(ok => {
        if (ok) {
          enrichDoctorsFromLoadedRecords();
          quickModal.classList.add('hidden');
          showToast('Médico guardado y actualizado en todas sus citas.');
        }
      });
    });

    // Formulario CRUD Directorio de Médicos
    document.getElementById('doctorForm').addEventListener('submit', e => {
      e.preventDefault();
      const isEditing = Boolean(state.editingDoctorId);
      upsertDoctor({
        id: state.editingDoctorId,
        nombreCompleto: document.getElementById('inputDocFull').value,
        servicio: document.getElementById('inputDocService').value,
        patronTxt: document.getElementById('inputDocPattern').value,
        dniMedico: document.getElementById('inputDocDni').value,
        manualOverride: true
      }).then(ok => {
        if (ok) {
          enrichDoctorsFromLoadedRecords();
          resetDoctorForm();
          showToast(isEditing ? 'Médico actualizado correctamente.' : 'Médico registrado en el directorio.');
        }
      });
    });

    document.getElementById('btnCancelEditDoc').addEventListener('click', resetDoctorForm);

    document.getElementById('doctorSearchInput').addEventListener('input', e => {
      state.doctorSearchQuery = e.target.value;
      renderDoctorsDirectory();
    });

    const docSedeSel = document.getElementById('doctorSedeFilter');
    if (docSedeSel) {
      docSedeSel.addEventListener('change', e => {
        state.doctorSedeFilter = e.target.value;
        renderDoctorsDirectory();
      });
    }

    // Guardar médicos detectados en el TXT (individual y masivo)
    document.getElementById('detectedDoctorsList').addEventListener('click', e => {
      const btn = e.target.closest('.btn-save-single-detected');
      if (!btn) return;
      const row = btn.closest('.detected-row');
      const input = row.querySelector('.detected-fullname-input');
      if (!input || !input.value.trim()) return;
      const safeDni = state.ocrMismatchedDnis.has(`${btn.dataset.dni}|${btn.dataset.raw}`) ? '' : btn.dataset.dni;
      upsertDoctor({
        id: null,
        nombreCompleto: input.value,
        servicio: btn.dataset.srv || '',
        sede: btn.dataset.sede || '',
        patronTxt: btn.dataset.raw,
        dniMedico: safeDni,
        manualOverride: true
      });
      showToast('Médico guardado con su servicio y hospital.');
    });

    document.getElementById('btnSaveAllDetected').addEventListener('click', () => {
      const inputs = document.querySelectorAll('.detected-fullname-input');
      let savedCount = 0;
      inputs.forEach(input => {
        const val = input.value.replace(/\s+/g, ' ').trim().toUpperCase();
        const raw = input.dataset.raw;
        const safeDni = state.ocrMismatchedDnis.has(`${input.dataset.dni}|${raw}`) ? '' : input.dataset.dni;
        if (val && val !== raw) {
          upsertDoctor({
            id: null,
            nombreCompleto: val,
            servicio: input.dataset.srv || '',
            sede: input.dataset.sede || '',
            patronTxt: raw,
            dniMedico: safeDni,
            manualOverride: true
          });
          savedCount++;
        }
      });
      if (savedCount > 0) {
        showToast(`Se guardaron ${savedCount} médico(s) completados.`);
      } else {
        showToast('Edita al menos uno de los nombres recortados antes de guardar en bloque.');
      }
    });

    // Editar / Eliminar en la tabla de médicos
    document.getElementById('doctorsTableBody').addEventListener('click', e => {
      const editBtn = e.target.closest('[data-edit-doc]');
      if (editBtn) {
        const doc = state.doctors.find(d => d.id === editBtn.dataset.editDoc);
        if (doc) populateDoctorFormForEdit(doc);
        return;
      }
      const delBtn = e.target.closest('[data-del-doc]');
      if (delBtn) {
        const doc = state.doctors.find(d => d.id === delBtn.dataset.delDoc);
        if (doc && confirm(`¿Eliminar a "${doc.nombreCompleto}" del directorio de médicos?`)) {
          deleteDoctor(doc.id);
        }
      }
    });

    // Exportar / Importar respaldo JSON del directorio de médicos
    document.getElementById('btnExportDoctorsJson').addEventListener('click', () => {
      if (state.doctors.length === 0) {
        showToast('No hay médicos registrados para exportar.');
        return;
      }
      const blob = new Blob([JSON.stringify(state.doctors, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'directorio_medicos_essalud.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      showToast('Respaldo de médicos descargado (.json).');
    });

    const importDocsInput = document.getElementById('fileImportDoctorsJson');
    document.getElementById('btnImportDoctorsJson').addEventListener('click', () => importDocsInput.click());
    importDocsInput.addEventListener('change', e => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = ev => {
        try {
          const imported = JSON.parse(ev.target.result);
          if (!Array.isArray(imported)) throw new Error('Formato inválido');
          let count = 0;
          imported.forEach(item => {
            if (item && item.nombreCompleto) {
              upsertDoctor({
                id: null,
                nombreCompleto: item.nombreCompleto,
                servicio: item.servicio || '',
                sede: item.sede || '',
                patronTxt: item.patronTxt || '',
                dniMedico: item.dniMedico || ''
              });
              count++;
            }
          });
          showToast(`Se importaron ${count} médico(s) al directorio.`);
        } catch (_) {
          showToast('El archivo JSON seleccionado no tiene un formato válido.');
        }
        importDocsInput.value = '';
      };
      reader.readAsText(file, 'utf-8');
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    bindEvents();
    refreshAll();
    initServerConnection();
  });
})(typeof window !== 'undefined' ? window : globalThis);
