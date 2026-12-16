import * as XLSX from 'xlsx';
import {
  ALLOWED_EXCEL_COLUMNS,
  formatExcelDate,
  matchExcelColumn,
  normalizeCellString,
  parsePtBrNumber,
} from '../shared/excel.ts';
import type { ClienteRepresentanteItem, PedidoExcelRow } from '../shared/types.ts';

export interface ParsedExcelResult {
  nomeArquivo: string;
  rows: PedidoExcelRow[];
  colunasReconhecidas: string[];
  colunasIgnoradas: string[];
}

function normalizeHeaderToken(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export interface ParsedClientesRepsResult {
  nomeArquivo: string;
  sheetsRead: number;
  totalLinhasLidas: number;
  totalClientes: number;
  items: ClienteRepresentanteItem[];
}

function expandWorksheetRangeIfNeeded(worksheet: XLSX.WorkSheet) {
  let minR = Number.MAX_SAFE_INTEGER;
  let minC = Number.MAX_SAFE_INTEGER;
  let maxR = -1;
  let maxC = -1;

  if (worksheet['!ref']) {
    try {
      const existing = XLSX.utils.decode_range(worksheet['!ref']);
      minR = existing.s.r;
      minC = existing.s.c;
      maxR = existing.e.r;
      maxC = existing.e.c;
    } catch {
      // ignore malformed !ref
    }
  }

  for (const key of Object.keys(worksheet)) {
    if (key.startsWith('!')) continue;
    const cell = XLSX.utils.decode_cell(key);
    if (!Number.isFinite(cell.r) || !Number.isFinite(cell.c)) continue;
    if (cell.r < minR) minR = cell.r;
    if (cell.c < minC) minC = cell.c;
    if (cell.r > maxR) maxR = cell.r;
    if (cell.c > maxC) maxC = cell.c;
  }

  if (maxR >= 0 && maxC >= 0) {
    worksheet['!ref'] = XLSX.utils.encode_range({
      s: { r: Math.min(minR, 0), c: Math.min(minC, 0) },
      e: { r: maxR, c: maxC },
    });
  }
}

function detectClientesRepsHeaderColumns(headerRow: string[]) {
  const findHeaderIndex = (candidates: string[]): number => {
    for (const c of candidates) {
      const idx = headerRow.findIndex((h) => h === c);
      if (idx >= 0) return idx;
    }
    return -1;
  };

  const idxCodCliente = findHeaderIndex([
    'codigo cliente',
    'cod cliente',
    'codigo do cliente',
    'cod do cliente',
    'cd cliente',
    'cliente codigo',
    'cliente',
  ]);
  const idxCodRep = findHeaderIndex([
    'codigo rep',
    'cod rep',
    'codigo representante',
    'cod representante',
    'codigo do representante',
    'cod do representante',
    'cd rep',
    'codigo vendedor',
    'cod vendedor',
    'rep codigo',
  ]);
  let idxNomeRep = findHeaderIndex([
    'nome rep',
    'nome representante',
    'nome do representante',
    'representante',
    'nome vendedor',
    'vendedor',
    'rep nome',
  ]);

  if (idxNomeRep === idxCodRep) {
    idxNomeRep = -1;
  }

  if (idxCodCliente < 0 || (idxCodRep < 0 && idxNomeRep < 0)) {
    return null;
  }

  return { idxCodCliente, idxCodRep, idxNomeRep };
}

function readWorkbookFlexible(buffer: ArrayBuffer, fileName: string): XLSX.WorkBook {
  if (/\.csv$/i.test(fileName)) {
    const bytes = new Uint8Array(buffer);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      text = new TextDecoder('windows-1252').decode(bytes);
    }
    const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
    const semiCount = (firstLine.match(/;/g) || []).length;
    const commaCount = (firstLine.match(/,/g) || []).length;
    const tabCount = (firstLine.match(/\t/g) || []).length;
    const FS =
      tabCount > semiCount && tabCount > commaCount
        ? '\t'
        : semiCount >= commaCount && semiCount > 0
          ? ';'
          : ',';
    return XLSX.read(text, { type: 'string', FS, cellDates: false });
  }
  return XLSX.read(buffer, { type: 'array', cellDates: false });
}

export async function parseClientesRepresentantesFile(
  file: File,
): Promise<ParsedClientesRepsResult> {
  const buffer = await file.arrayBuffer();
  const workbook = readWorkbookFlexible(buffer, file.name);
  if (workbook.SheetNames.length === 0) {
    throw new Error('A planilha não contém abas legíveis.');
  }

  const dedup = new Set<string>();
  const uniqueClients = new Set<string>();
  const items: ClienteRepresentanteItem[] = [];
  let totalLinhasLidas = 0;
  let sheetsRead = 0;
  let lastCols: { idxCodCliente: number; idxCodRep: number; idxNomeRep: number } | null = null;

  for (const sheetName of workbook.SheetNames) {
    const worksheet = workbook.Sheets[sheetName];
    if (!worksheet) continue;
    expandWorksheetRangeIfNeeded(worksheet);
    const rawMatrix = XLSX.utils.sheet_to_json<unknown[]>(worksheet, {
      header: 1,
      defval: '',
      raw: true,
    });
    if (rawMatrix.length === 0) continue;

    let cols: { idxCodCliente: number; idxCodRep: number; idxNomeRep: number } | null = null;
    let dataStartRow = 1;

    const maxHeaderScan = Math.min(10, rawMatrix.length);
    for (let r = 0; r < maxHeaderScan; r++) {
      const candidateRow = (rawMatrix[r] ?? []).map(normalizeHeaderToken);
      const detected = detectClientesRepsHeaderColumns(candidateRow);
      if (detected) {
        cols = detected;
        dataStartRow = r + 1;
        break;
      }
    }

    // Continuation sheet (e.g., Planilha2 in .xls splits > 65,536 rows without repeating headers)
    if (!cols && lastCols) {
      const firstRow = rawMatrix[0];
      if (Array.isArray(firstRow)) {
        const testCod = normalizeCellString(firstRow[lastCols.idxCodCliente]);
        const testRep =
          lastCols.idxCodRep >= 0
            ? normalizeCellString(firstRow[lastCols.idxCodRep])
            : normalizeCellString(firstRow[lastCols.idxNomeRep]);
        if (testCod && testRep) {
          cols = lastCols;
          dataStartRow = 0;
        }
      }
    }

    if (!cols) continue;
    lastCols = cols;
    sheetsRead++;

    for (let r = dataStartRow; r < rawMatrix.length; r++) {
      const row = rawMatrix[r];
      if (!Array.isArray(row)) continue;
      const codigoCliente = normalizeCellString(row[cols.idxCodCliente]);
      const codigoRep = cols.idxCodRep >= 0 ? normalizeCellString(row[cols.idxCodRep]) : '';
      const nomeRep = cols.idxNomeRep >= 0 ? normalizeCellString(row[cols.idxNomeRep]) : '';

      if (!codigoCliente && !codigoRep && !nomeRep) continue;
      totalLinhasLidas++;
      if (!codigoCliente || (!codigoRep && !nomeRep)) continue;

      const codUpper = codigoCliente.toUpperCase();
      const dedupKey = `${codUpper}||${codigoRep.toUpperCase()}||${nomeRep.toUpperCase()}`;
      if (dedup.has(dedupKey)) continue;
      dedup.add(dedupKey);
      uniqueClients.add(codUpper);

      items.push({
        codigoCliente,
        codigoRep,
        nomeRep,
      });
    }
  }

  if (sheetsRead === 0) {
    throw new Error(
      'Cabeçalho não reconhecido. Use colunas como: Codigo Cliente, Codigo Rep e Nome Rep.',
    );
  }

  if (items.length === 0) {
    throw new Error('Nenhum vínculo válido entre cliente e representante foi encontrado na planilha.');
  }

  return {
    nomeArquivo: file.name,
    sheetsRead,
    totalLinhasLidas,
    totalClientes: uniqueClients.size,
    items,
  };
}

export async function parseSpreadsheetFile(file: File): Promise<ParsedExcelResult> {
  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array', cellDates: true });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    throw new Error('A planilha não contém abas legíveis.');
  }
  const worksheet = workbook.Sheets[firstSheetName];
  const rawMatrix = XLSX.utils.sheet_to_json<unknown[]>(worksheet, {
    header: 1,
    defval: '',
    raw: true,
  });

  if (rawMatrix.length < 2) {
    throw new Error('A planilha precisa ter cabeçalho e pelo menos uma linha de dados.');
  }

  const headerRow = (rawMatrix[0] ?? []).map((cell) => String(cell ?? '').trim());
  const columnMapping: Array<{
    index: number;
    spec: (typeof ALLOWED_EXCEL_COLUMNS)[number];
    originalHeader: string;
  }> = [];
  const colunasReconhecidas: string[] = [];
  const colunasIgnoradas: string[] = [];

  headerRow.forEach((h, idx) => {
    if (!h) return;
    const matched = matchExcelColumn(h);
    if (matched) {
      columnMapping.push({ index: idx, spec: matched, originalHeader: h });
      colunasReconhecidas.push(matched.label);
    } else {
      colunasIgnoradas.push(h);
    }
  });

  if (columnMapping.length === 0) {
    throw new Error(
      'Nenhuma das 36 colunas esperadas foi encontrada. Verifique o cabeçalho da planilha.',
    );
  }

  const rows: PedidoExcelRow[] = [];

  for (let r = 1; r < rawMatrix.length; r++) {
    const rawRow = rawMatrix[r];
    if (!Array.isArray(rawRow)) continue;
    const hasAnyValue = rawRow.some((cell) => cell !== '' && cell !== null && cell !== undefined);
    if (!hasAnyValue) continue;

    const record: PedidoExcelRow = {
      mes: '',
      semana: '',
      motorista: '',
      placa: '',
      sequencia: '',
      tipoOrdem: '',
      nroOrdem: '',
      cliente: '',
      razaoSocial: '',
      volumes: 0,
      praca: '',
      total: 0,
      rota: '',
      endereco: '',
      cidade: '',
      uf: '',
      tipo1: '',
      tipo2: '',
      entregas: 0,
      roteiro: '',
      roteiro2: '',
      populacao: '',
      carga: '',
      cidadesUf: '',
      agendado: '',
      ano: 0,
      peso: 0,
      dados: '',
      entregue: '',
      data: '',
      hora: '',
      faturado: '',
      dataEm: '',
      horaEm: '',
      dig: '',
      ent: '',
    };

    for (const col of columnMapping) {
      const val = rawRow[col.index];
      switch (col.spec.type) {
        case 'number':
          (record[col.spec.key] as number) = parsePtBrNumber(val);
          break;
        case 'integer':
          (record[col.spec.key] as number) = Math.trunc(parsePtBrNumber(val));
          break;
        case 'date':
          (record[col.spec.key] as string) = formatExcelDate(val);
          break;
        default:
          (record[col.spec.key] as string) = normalizeCellString(val);
          break;
      }
    }

    rows.push(record);
  }

  return {
    nomeArquivo: file.name,
    rows,
    colunasReconhecidas: Array.from(new Set(colunasReconhecidas)),
    colunasIgnoradas,
  };
}

export function exportRowsToExcel(
  rows: Array<Record<string, unknown>>,
  fileName: string,
  sheetName = 'Dados',
) {
  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31));
  const safeName = fileName.endsWith('.xlsx') ? fileName : `${fileName}.xlsx`;
  XLSX.writeFile(wb, safeName);
}

export function downloadModeloPlanilha() {
  const headers = ALLOWED_EXCEL_COLUMNS.map((c) => c.label);
  const ws = XLSX.utils.aoa_to_sheet([headers]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Modelo_Pedidos');
  XLSX.writeFile(wb, 'modelo_planilha_controle_chapas.xlsx');
}
