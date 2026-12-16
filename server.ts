import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response, type NextFunction } from 'express';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import {
  buildChaveCarga,
  buildChaveUnica,
  formatExcelDate,
  normalizeCellString,
  parsePtBrNumber,
  resolveBillingYear,
} from './src/shared/excel.ts';
import type {
  AppUserDTO,
  CargaResumo,
  ChapaCadastroDTO,
  ClientesRepresentantesMeta,
  FilterOptions,
  GlobalFilters,
  ImportPreviewItem,
  LancamentoChapaDTO,
  PedidoExcelRow,
  RepresentanteRef,
} from './src/shared/types.ts';

const BOOTSTRAP_ADMIN_EMAIL = 'analistapatrick38@gmail.com';
const FIREBASE_JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'),
);

function loadFirebaseProjectId(): string {
  const fromEnv = (process.env.FIREBASE_PROJECT_ID || '').trim();
  if (fromEnv) return fromEnv;
  const candidates = [
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
    path.resolve(process.cwd(), '..', 'firebase-applet-config.json'),
  ];
  for (const cfgPath of candidates) {
    try {
      if (!fs.existsSync(cfgPath)) continue;
      const raw = fs.readFileSync(cfgPath, 'utf8');
      const parsed = JSON.parse(raw) as { projectId?: string };
      const pid = String(parsed.projectId ?? '').trim();
      if (pid) return pid;
    } catch {
      // try next path
    }
  }
  return '';
}

const FIREBASE_PROJECT_ID = loadFirebaseProjectId();

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let cachedSupabase: SupabaseClient | null = null;
let cachedSupabaseKeySignature = '';

function getSupabase(): SupabaseClient {
  const rawUrl = (process.env.SUPABASE_URL || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/\/rest\/v1\/?$/i, '')
    .replace(/\/+$/, '');
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '')
    .trim()
    .replace(/^["']|["']$/g, '');
  if (!rawUrl || !key) {
    throw new HttpError(
      503,
      'Supabase não configurado. Adicione SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY nos Segredos do AI Studio e execute supabase_schema.sql no Editor SQL do Supabase.',
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new HttpError(
      503,
      'SUPABASE_URL inválido nos Segredos do AI Studio. O valor precisa ser no formato: https://SEU_PROJETO.supabase.co',
    );
  }

  if (parsedUrl.protocol !== 'https:' || !parsedUrl.hostname.endsWith('.supabase.co')) {
    throw new HttpError(
      503,
      `SUPABASE_URL incorreto nos Segredos (domínio atual: "${parsedUrl.hostname}"). Altere SUPABASE_URL para a Project URL do Supabase (ex.: https://SEU_PROJETO.supabase.co).`,
    );
  }

  if (key.startsWith('sb_publishable_')) {
    throw new HttpError(
      503,
      'Chave incorreta em SUPABASE_SERVICE_ROLE_KEY: você colocou a "Chave publicável" (sb_publishable_...). No Supabase em Configurações > Chaves de API, copie a chave de "Chaves secretas" (que começa com sb_secret_...) e atualize nos Segredos do AI Studio.',
    );
  }

  const url = parsedUrl.origin;
  const sig = `${url}::${key.slice(0, 12)}`;
  if (!cachedSupabase || cachedSupabaseKeySignature !== sig) {
    cachedSupabase = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    cachedSupabaseKeySignature = sig;
  }
  return cachedSupabase;
}

function handleSupabaseError(error: { code?: string; message?: string } | null, context: string): never {
  const code = String(error?.code ?? '');
  const msg = String(error?.message ?? 'Erro desconhecido no Supabase.');
  if (code === '42P01' || code === 'PGRST205' || /relation .* does not exist|could not find the table/i.test(msg)) {
    throw new HttpError(
      503,
      'Tabelas não encontradas no Supabase. Copie e execute o script supabase_schema.sql no Editor SQL do seu projeto Supabase.',
    );
  }
  if (code === '42501' || /permission denied for table/i.test(msg)) {
    throw new HttpError(
      503,
      'Permissão negada no Supabase (42501). Execute os comandos GRANT para service_role no Editor SQL do Supabase (conforme o final de supabase_schema.sql) e confirme que SUPABASE_SERVICE_ROLE_KEY usa a chave sb_secret_.',
    );
  }
  if (/<!doctype html|<html/i.test(msg)) {
    throw new HttpError(
      503,
      `Resposta HTML inesperada ao conectar no Supabase (${context}). Verifique nos Segredos do AI Studio se SUPABASE_URL está exatamente como https://SEU_PROJETO.supabase.co e se SUPABASE_SERVICE_ROLE_KEY é a chave secreta correta.`,
    );
  }
  throw new HttpError(500, `Erro no banco de dados (${context}): ${msg}`);
}

interface CargaDoc {
  id: number;
  chaveCarga: string;
  codigoCarga: string;
  ano: number;
  mes: string;
  semana: string;
  motorista: string;
  placa: string;
  dataReferencia: string;
  cidadePrincipal: string;
  ufPrincipal: string;
  qtdPedidos: number;
  qtdClientes: number;
  totalVolumes: number;
  pesoTotal: number;
  valorTotal: number;
  conferenciaPendente: boolean;
  ausenteUltimaImportacao: boolean;
  observacoes: string;
  criadoEm: string;
  atualizadoEm: string;
}

interface PedidoDoc extends PedidoExcelRow {
  id: number;
  chaveUnica: string;
  cargaId: number;
  importacaoId: number;
  hashConteudo: string;
  presenteUltimaImportacao: boolean;
  atualizadoEm: string;
}

interface ChapaDoc extends ChapaCadastroDTO {
  criadoEm: string;
  atualizadoEm: string;
}

interface LancamentoDoc {
  id: number;
  cargaId: number;
  chapaId: number | null;
  tipoChapa: 'CADASTRADO' | 'EVENTUAL';
  nomeChapa: string;
  quantidade: number;
  valorIndividual: number;
  valorTotal: number;
  dataServico: string;
  observacao: string;
  responsavel: string;
  usuarioId: number;
  excluido: boolean;
  criadoEm: string;
  atualizadoEm: string;
}

interface ImportacaoDoc {
  id: number;
  nomeArquivo: string;
  usuarioId: number;
  usuarioNome: string;
  usuarioEmail: string;
  totalLinhas: number;
  inseridos: number;
  atualizados: number;
  semAlteracao: number;
  ausentesNaPlanilha: number;
  cargasCriadas: number;
  cargasAtualizadas: number;
  inconsistencias: number;
  detalhesInconsistencias: Array<{ linha: number; motivo: string; chave?: string }>;
  status: string;
  criadoEm: string;
}

interface HistoricoDoc {
  id: number;
  entidade: string;
  entidadeId: number | null;
  acao: string;
  descricao: string;
  dadosAnteriores: Record<string, unknown> | null;
  dadosNovos: Record<string, unknown> | null;
  usuarioId: number;
  usuarioEmail: string;
  usuarioNome: string;
  criadoEm: string;
}

interface PedidoIndexItem {
  cargaId: number;
  cliente: string;
  razaoSocial: string;
  cidade: string;
  nroOrdem: string;
  total: number;
}

interface ClientesRepresentantesStore {
  meta: ClientesRepresentantesMeta;
  byCodigo: Map<string, RepresentanteRef[]>;
  byCodigoSemZeros: Map<string, RepresentanteRef[]>;
}

const CACHE_TTL_MS = 15_000;
const PEDIDO_INDEX_TTL_MS = 600_000;
const CLIENTES_REP_TTL_MS = 60_000;
const CLIENTE_CACHE_TTL_MS = 30_000;

const serverCache = {
  cargas: null as CargaDoc[] | null,
  pedidos: null as PedidoDoc[] | null,
  pedidoIndex: null as PedidoIndexItem[] | null,
  chapas: null as ChapaDoc[] | null,
  lancamentos: null as LancamentoDoc[] | null,
  importacoes: null as ImportacaoDoc[] | null,
  historico: null as HistoricoDoc[] | null,
  configuracoes: null as Record<string, unknown> | null,
  clientesRepresentantes: null as ClientesRepresentantesStore | null,
};

const clienteCargaIdsCache = new Map<string, { ids: number[]; fetchedAt: number }>();

const serverCacheFetchedAt: Record<keyof typeof serverCache, number> = {
  cargas: 0,
  pedidos: 0,
  pedidoIndex: 0,
  chapas: 0,
  lancamentos: 0,
  importacoes: 0,
  historico: 0,
  configuracoes: 0,
  clientesRepresentantes: 0,
};

const inFlight = {
  cargas: null as Promise<CargaDoc[]> | null,
  pedidos: null as Promise<PedidoDoc[]> | null,
  pedidoIndex: null as Promise<PedidoIndexItem[]> | null,
  chapas: null as Promise<ChapaDoc[]> | null,
  lancamentos: null as Promise<LancamentoDoc[]> | null,
  importacoes: null as Promise<ImportacaoDoc[]> | null,
  historico: null as Promise<HistoricoDoc[]> | null,
  configuracoes: null as Promise<Record<string, unknown>> | null,
  clientesRepresentantes: null as Promise<ClientesRepresentantesStore> | null,
};

function isCacheFresh(key: keyof typeof serverCache): boolean {
  const ttl =
    key === 'pedidoIndex'
      ? PEDIDO_INDEX_TTL_MS
      : key === 'clientesRepresentantes'
        ? CLIENTES_REP_TTL_MS
        : CACHE_TTL_MS;
  return (
    serverCache[key] !== null &&
    Date.now() - serverCacheFetchedAt[key] < ttl
  );
}

function invalidateServerCache(...keys: Array<keyof typeof serverCache>) {
  for (const k of keys) {
    serverCache[k] = null;
    serverCacheFetchedAt[k] = 0;
    if (k === 'pedidos') {
      serverCache.pedidoIndex = null;
      serverCacheFetchedAt.pedidoIndex = 0;
      clienteCargaIdsCache.clear();
    }
  }
}

function truncStr(val: unknown, maxLen: number): string {
  const s = String(val ?? '');
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

async function fetchAllRows<T extends Record<string, unknown>>(
  supabase: SupabaseClient,
  table: string,
  orderCol = 'id',
  ascending = true,
  maxRows = 100000,
  selectCols = '*',
): Promise<T[]> {
  const pageSize = 1000;
  const { data: firstData, count, error: firstError } = await supabase
    .from(table)
    .select(selectCols, { count: 'exact' })
    .order(orderCol, { ascending })
    .range(0, pageSize - 1);
  if (firstError) handleSupabaseError(firstError, `select ${table}`);

  const firstRows = (firstData ?? []) as unknown as T[];
  if (firstRows.length < pageSize) return firstRows;

  const totalTarget = Math.min(maxRows, count ?? maxRows);
  const offsets: number[] = [];
  for (let offset = pageSize; offset < totalTarget; offset += pageSize) {
    offsets.push(offset);
  }
  if (offsets.length === 0) return firstRows;

  const all: T[] = [...firstRows];
  const concurrency = 8;
  for (let i = 0; i < offsets.length; i += concurrency) {
    const batch = offsets.slice(i, i + concurrency);
    const results = await Promise.all(
      batch.map(async (offset) => {
        const { data, error } = await supabase
          .from(table)
          .select(selectCols)
          .order(orderCol, { ascending })
          .range(offset, offset + pageSize - 1);
        if (error) handleSupabaseError(error, `select ${table}`);
        return (data ?? []) as unknown as T[];
      }),
    );
    let reachedEnd = false;
    for (const rows of results) {
      all.push(...rows);
      if (rows.length < pageSize) reachedEnd = true;
    }
    if (reachedEnd && count === null) break;
  }
  return all;
}

function mapCargaRow(r: Record<string, unknown>): CargaDoc {
  return {
    id: Number(r['id']),
    chaveCarga: String(r['chave_carga'] ?? ''),
    codigoCarga: String(r['codigo_carga'] ?? ''),
    ano: Number(r['ano'] ?? 0),
    mes: String(r['mes'] ?? ''),
    semana: String(r['semana'] ?? ''),
    motorista: String(r['motorista'] ?? ''),
    placa: String(r['placa'] ?? ''),
    dataReferencia: String(r['data_referencia'] ?? ''),
    cidadePrincipal: String(r['cidade_principal'] ?? ''),
    ufPrincipal: String(r['uf_principal'] ?? ''),
    qtdPedidos: Number(r['qtd_pedidos'] ?? 0),
    qtdClientes: Number(r['qtd_clientes'] ?? 0),
    totalVolumes: Number(r['total_volumes'] ?? 0),
    pesoTotal: Number(r['peso_total'] ?? 0),
    valorTotal: Number(r['valor_total'] ?? 0),
    conferenciaPendente: Boolean(r['conferencia_pendente']),
    ausenteUltimaImportacao: Boolean(r['ausente_ultima_importacao']),
    observacoes: String(r['observacoes'] ?? ''),
    criadoEm: String(r['criado_em'] ?? new Date().toISOString()),
    atualizadoEm: String(r['atualizado_em'] ?? new Date().toISOString()),
  };
}

function mapPedidoRow(r: Record<string, unknown>): PedidoDoc {
  return {
    id: Number(r['id']),
    chaveUnica: String(r['chave_unica'] ?? ''),
    cargaId: Number(r['carga_id'] ?? 0),
    importacaoId: Number(r['importacao_id'] ?? 0),
    hashConteudo: String(r['hash_conteudo'] ?? ''),
    presenteUltimaImportacao: Boolean(r['presente_ultima_importacao']),
    mes: String(r['mes'] ?? ''),
    semana: String(r['semana'] ?? ''),
    motorista: String(r['motorista'] ?? ''),
    placa: String(r['placa'] ?? ''),
    sequencia: String(r['sequencia'] ?? ''),
    tipoOrdem: String(r['tipo_ordem'] ?? ''),
    nroOrdem: String(r['nro_ordem'] ?? ''),
    cliente: String(r['cliente'] ?? ''),
    razaoSocial: String(r['razao_social'] ?? ''),
    volumes: Number(r['volumes'] ?? 0),
    praca: String(r['praca'] ?? ''),
    total: Number(r['total'] ?? 0),
    rota: String(r['rota'] ?? ''),
    endereco: String(r['endereco'] ?? ''),
    cidade: String(r['cidade'] ?? ''),
    uf: String(r['uf'] ?? ''),
    tipo1: String(r['tipo1'] ?? ''),
    tipo2: String(r['tipo2'] ?? ''),
    entregas: Number(r['entregas'] ?? 0),
    roteiro: String(r['roteiro'] ?? ''),
    roteiro2: String(r['roteiro2'] ?? ''),
    populacao: String(r['populacao'] ?? ''),
    carga: String(r['carga'] ?? ''),
    cidadesUf: String(r['cidades_uf'] ?? ''),
    agendado: String(r['agendado'] ?? ''),
    ano: Number(r['ano'] ?? 0),
    peso: Number(r['peso'] ?? 0),
    dados: String(r['dados'] ?? ''),
    entregue: String(r['entregue'] ?? ''),
    data: String(r['data'] ?? ''),
    hora: String(r['hora'] ?? ''),
    faturado: String(r['faturado'] ?? ''),
    dataEm: String(r['data_em'] ?? ''),
    horaEm: String(r['hora_em'] ?? ''),
    dig: String(r['dig'] ?? ''),
    ent: String(r['ent'] ?? ''),
    atualizadoEm: String(r['atualizado_em'] ?? new Date().toISOString()),
  };
}

function mapChapaRow(r: Record<string, unknown>): ChapaDoc {
  return {
    id: Number(r['id']),
    nome: String(r['nome'] ?? ''),
    apelido: String(r['apelido'] ?? ''),
    telefone: String(r['telefone'] ?? ''),
    documento: String(r['documento'] ?? ''),
    cidade: String(r['cidade'] ?? ''),
    valorPadrao: Number(r['valor_padrao'] ?? 0),
    observacao: String(r['observacao'] ?? ''),
    ativo: Boolean(r['ativo']),
    criadoEm: String(r['criado_em'] ?? new Date().toISOString()),
    atualizadoEm: String(r['atualizado_em'] ?? new Date().toISOString()),
  };
}

function mapLancamentoRow(r: Record<string, unknown>): LancamentoDoc {
  return {
    id: Number(r['id']),
    cargaId: Number(r['carga_id'] ?? 0),
    chapaId: r['chapa_id'] === null || r['chapa_id'] === undefined ? null : Number(r['chapa_id']),
    tipoChapa: r['tipo_chapa'] === 'EVENTUAL' ? 'EVENTUAL' : 'CADASTRADO',
    nomeChapa: String(r['nome_chapa'] ?? ''),
    quantidade: Number(r['quantidade'] ?? 1),
    valorIndividual: Number(r['valor_individual'] ?? 0),
    valorTotal: Number(r['valor_total'] ?? 0),
    dataServico: String(r['data_servico'] ?? ''),
    observacao: String(r['observacao'] ?? ''),
    responsavel: String(r['responsavel'] ?? ''),
    usuarioId: Number(r['usuario_id'] ?? 1),
    excluido: Boolean(r['excluido']),
    criadoEm: String(r['criado_em'] ?? new Date().toISOString()),
    atualizadoEm: String(r['atualizado_em'] ?? new Date().toISOString()),
  };
}

function mapImportacaoRow(r: Record<string, unknown>): ImportacaoDoc {
  return {
    id: Number(r['id']),
    nomeArquivo: String(r['nome_arquivo'] ?? ''),
    usuarioId: Number(r['usuario_id'] ?? 1),
    usuarioNome: String(r['usuario_nome'] ?? ''),
    usuarioEmail: String(r['usuario_email'] ?? ''),
    totalLinhas: Number(r['total_linhas'] ?? 0),
    inseridos: Number(r['inseridos'] ?? 0),
    atualizados: Number(r['atualizados'] ?? 0),
    semAlteracao: Number(r['sem_alteracao'] ?? 0),
    ausentesNaPlanilha: Number(r['ausentes_na_planilha'] ?? 0),
    cargasCriadas: Number(r['cargas_criadas'] ?? 0),
    cargasAtualizadas: Number(r['cargas_atualizadas'] ?? 0),
    inconsistencias: Number(r['inconsistencias'] ?? 0),
    detalhesInconsistencias: Array.isArray(r['detalhes_inconsistencias'])
      ? (r['detalhes_inconsistencias'] as Array<{ linha: number; motivo: string; chave?: string }>)
      : [],
    status: String(r['status'] ?? ''),
    criadoEm: String(r['criado_em'] ?? new Date().toISOString()),
  };
}

function mapHistoricoRow(r: Record<string, unknown>): HistoricoDoc {
  return {
    id: Number(r['id']),
    entidade: String(r['entidade'] ?? ''),
    entidadeId: r['entidade_id'] === null || r['entidade_id'] === undefined ? null : Number(r['entidade_id']),
    acao: String(r['acao'] ?? ''),
    descricao: String(r['descricao'] ?? ''),
    dadosAnteriores: (r['dados_anteriores'] as Record<string, unknown> | null) ?? null,
    dadosNovos: (r['dados_novos'] as Record<string, unknown> | null) ?? null,
    usuarioId: Number(r['usuario_id'] ?? 1),
    usuarioEmail: String(r['usuario_email'] ?? ''),
    usuarioNome: String(r['usuario_nome'] ?? ''),
    criadoEm: String(r['criado_em'] ?? new Date().toISOString()),
  };
}

async function fetchCargas(): Promise<CargaDoc[]> {
  if (isCacheFresh('cargas') && serverCache.cargas) return serverCache.cargas;
  if (inFlight.cargas) return inFlight.cargas;
  inFlight.cargas = (async () => {
    try {
      const rows = await fetchAllRows(getSupabase(), 'cargas', 'id', true, 100000);
      const list = rows.map(mapCargaRow);
      serverCache.cargas = list;
      serverCacheFetchedAt.cargas = Date.now();
      return list;
    } finally {
      inFlight.cargas = null;
    }
  })();
  return inFlight.cargas;
}

async function fetchPedidos(): Promise<PedidoDoc[]> {
  if (isCacheFresh('pedidos') && serverCache.pedidos) return serverCache.pedidos;
  if (inFlight.pedidos) return inFlight.pedidos;
  inFlight.pedidos = (async () => {
    try {
      const rows = await fetchAllRows(getSupabase(), 'pedidos', 'id', true, 200000);
      const list = rows.map(mapPedidoRow);
      serverCache.pedidos = list;
      serverCacheFetchedAt.pedidos = Date.now();
      return list;
    } finally {
      inFlight.pedidos = null;
    }
  })();
  return inFlight.pedidos;
}

async function fetchPedidosIndex(): Promise<PedidoIndexItem[]> {
  if (isCacheFresh('pedidos') && serverCache.pedidos) {
    return serverCache.pedidos.map((p) => ({
      cargaId: p.cargaId,
      cliente: p.cliente,
      razaoSocial: p.razaoSocial,
      cidade: p.cidade,
      nroOrdem: p.nroOrdem,
      total: Number(p.total || 0),
    }));
  }
  if (isCacheFresh('pedidoIndex') && serverCache.pedidoIndex) return serverCache.pedidoIndex;
  if (inFlight.pedidoIndex) return inFlight.pedidoIndex;
  inFlight.pedidoIndex = (async () => {
    try {
      const rows = await fetchAllRows(
        getSupabase(),
        'pedidos',
        'id',
        true,
        200000,
        'carga_id,cliente,razao_social,cidade,nro_ordem,total',
      );
      const list: PedidoIndexItem[] = rows.map((r) => ({
        cargaId: Number(r['carga_id'] ?? 0),
        cliente: String(r['cliente'] ?? ''),
        razaoSocial: String(r['razao_social'] ?? ''),
        cidade: String(r['cidade'] ?? ''),
        nroOrdem: String(r['nro_ordem'] ?? ''),
        total: Number(r['total'] ?? 0),
      }));
      serverCache.pedidoIndex = list;
      serverCacheFetchedAt.pedidoIndex = Date.now();
      return list;
    } finally {
      inFlight.pedidoIndex = null;
    }
  })();
  return inFlight.pedidoIndex;
}

interface PedidoImportSlim {
  id: number;
  chaveUnica: string;
  cargaId: number;
  hashConteudo: string;
  presenteUltimaImportacao: boolean;
  cliente: string;
  volumes: number;
  peso: number;
  total: number;
  ano: number;
  motorista: string;
  placa: string;
  mes: string;
  semana: string;
  cidade: string;
  uf: string;
  faturado: string;
  data: string;
  dataEm: string;
}

async function fetchPedidosForImport(): Promise<PedidoImportSlim[]> {
  if (isCacheFresh('pedidos') && serverCache.pedidos) {
    return serverCache.pedidos;
  }
  const rows = await fetchAllRows(
    getSupabase(),
    'pedidos',
    'id',
    true,
    200000,
    'id,chave_unica,carga_id,hash_conteudo,presente_ultima_importacao,cliente,volumes,peso,total,ano,motorista,placa,mes,semana,cidade,uf,faturado,data,data_em',
  );
  return rows.map((r) => ({
    id: Number(r['id']),
    chaveUnica: String(r['chave_unica'] ?? ''),
    cargaId: Number(r['carga_id'] ?? 0),
    hashConteudo: String(r['hash_conteudo'] ?? ''),
    presenteUltimaImportacao: Boolean(r['presente_ultima_importacao']),
    cliente: String(r['cliente'] ?? ''),
    volumes: Number(r['volumes'] ?? 0),
    peso: Number(r['peso'] ?? 0),
    total: Number(r['total'] ?? 0),
    ano: Number(r['ano'] ?? 0),
    motorista: String(r['motorista'] ?? ''),
    placa: String(r['placa'] ?? ''),
    mes: String(r['mes'] ?? ''),
    semana: String(r['semana'] ?? ''),
    cidade: String(r['cidade'] ?? ''),
    uf: String(r['uf'] ?? ''),
    faturado: String(r['faturado'] ?? ''),
    data: String(r['data'] ?? ''),
    dataEm: String(r['data_em'] ?? ''),
  }));
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const count = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) break;
        await worker(items[idx]!, idx);
      }
    }),
  );
}

async function lookupPreviewBatchState(
  chaveUnicas: string[],
  chaveCargas: string[],
  includeTotalAtivos: boolean,
): Promise<{
  pedidoHashByKey: Map<string, string>;
  cargaKeysSet: Set<string>;
  totalAtivosDb: number | undefined;
}> {
  if (
    isCacheFresh('pedidos') &&
    serverCache.pedidos &&
    isCacheFresh('cargas') &&
    serverCache.cargas
  ) {
    const pedidoHashByKey = new Map(serverCache.pedidos.map((p) => [p.chaveUnica, p.hashConteudo]));
    const cargaKeysSet = new Set(serverCache.cargas.map((c) => c.chaveCarga));
    const totalAtivosDb = includeTotalAtivos
      ? serverCache.pedidos.filter((p) => p.presenteUltimaImportacao).length
      : undefined;
    return { pedidoHashByKey, cargaKeysSet, totalAtivosDb };
  }

  const supabase = getSupabase();
  const pedidoHashByKey = new Map<string, string>();
  const cargaKeysSet = new Set<string>();

  const uniquePedidoKeys = Array.from(new Set(chaveUnicas.filter(Boolean)));
  const uniqueCargaKeys = Array.from(new Set(chaveCargas.filter(Boolean)));
  const keyChunkSize = 120;

  const pedidoChunks: string[][] = [];
  for (let i = 0; i < uniquePedidoKeys.length; i += keyChunkSize) {
    pedidoChunks.push(uniquePedidoKeys.slice(i, i + keyChunkSize));
  }
  const cargaChunks: string[][] = [];
  for (let i = 0; i < uniqueCargaKeys.length; i += keyChunkSize) {
    cargaChunks.push(uniqueCargaKeys.slice(i, i + keyChunkSize));
  }

  let totalAtivosDb: number | undefined;

  await Promise.all([
    runWithConcurrency(pedidoChunks, 6, async (chunk) => {
      const { data, error } = await supabase
        .from('pedidos')
        .select('chave_unica,hash_conteudo')
        .in('chave_unica', chunk);
      if (error) handleSupabaseError(error, 'preview lookup pedidos');
      for (const row of data ?? []) {
        const rec = row as Record<string, unknown>;
        pedidoHashByKey.set(String(rec['chave_unica'] ?? ''), String(rec['hash_conteudo'] ?? ''));
      }
    }),
    runWithConcurrency(cargaChunks, 6, async (chunk) => {
      const { data, error } = await supabase
        .from('cargas')
        .select('chave_carga')
        .in('chave_carga', chunk);
      if (error) handleSupabaseError(error, 'preview lookup cargas');
      for (const row of data ?? []) {
        const rec = row as Record<string, unknown>;
        cargaKeysSet.add(String(rec['chave_carga'] ?? ''));
      }
    }),
    includeTotalAtivos
      ? (async () => {
          const { count, error } = await supabase
            .from('pedidos')
            .select('id', { count: 'exact', head: true })
            .eq('presente_ultima_importacao', true);
          if (error) handleSupabaseError(error, 'count active pedidos');
          totalAtivosDb = Number(count ?? 0);
        })()
      : Promise.resolve(),
  ]);

  return { pedidoHashByKey, cargaKeysSet, totalAtivosDb };
}

async function fetchPedidosByCargaId(cargaId: number): Promise<PedidoDoc[]> {
  const supabase = getSupabase();
  const pageSize = 1000;
  const all: Record<string, unknown>[] = [];
  let offset = 0;
  while (all.length < 25000) {
    const { data, error } = await supabase
      .from('pedidos')
      .select(
        'id,carga_id,sequencia,nro_ordem,cliente,razao_social,cidade,uf,tipo_ordem,volumes,total,entregue,data,presente_ultima_importacao',
      )
      .eq('carga_id', cargaId)
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) handleSupabaseError(error, 'select pedidos by carga_id');
    const rows = (data ?? []) as Record<string, unknown>[];
    all.push(...rows);
    if (rows.length < pageSize) break;
    offset += pageSize;
  }
  return all.map(mapPedidoRow);
}

async function fetchChapas(): Promise<ChapaDoc[]> {
  if (isCacheFresh('chapas') && serverCache.chapas) return serverCache.chapas;
  if (inFlight.chapas) return inFlight.chapas;
  inFlight.chapas = (async () => {
    try {
      const rows = await fetchAllRows(getSupabase(), 'chapas', 'nome', true, 10000);
      const list = rows.map(mapChapaRow);
      serverCache.chapas = list;
      serverCacheFetchedAt.chapas = Date.now();
      return list;
    } finally {
      inFlight.chapas = null;
    }
  })();
  return inFlight.chapas;
}

async function fetchLancamentos(): Promise<LancamentoDoc[]> {
  if (isCacheFresh('lancamentos') && serverCache.lancamentos) return serverCache.lancamentos;
  if (inFlight.lancamentos) return inFlight.lancamentos;
  inFlight.lancamentos = (async () => {
    try {
      const rows = await fetchAllRows(getSupabase(), 'lancamentos_chapas', 'id', true, 100000);
      const list = rows.map(mapLancamentoRow);
      serverCache.lancamentos = list;
      serverCacheFetchedAt.lancamentos = Date.now();
      return list;
    } finally {
      inFlight.lancamentos = null;
    }
  })();
  return inFlight.lancamentos;
}

async function fetchImportacoes(): Promise<ImportacaoDoc[]> {
  if (isCacheFresh('importacoes') && serverCache.importacoes) return serverCache.importacoes;
  if (inFlight.importacoes) return inFlight.importacoes;
  inFlight.importacoes = (async () => {
    try {
      const { data, error } = await getSupabase()
        .from('importacoes')
        .select('*')
        .order('criado_em', { ascending: false })
        .limit(200);
      if (error) handleSupabaseError(error, 'select importacoes');
      const list = (data ?? []).map((r) => mapImportacaoRow(r as Record<string, unknown>));
      serverCache.importacoes = list;
      serverCacheFetchedAt.importacoes = Date.now();
      return list;
    } finally {
      inFlight.importacoes = null;
    }
  })();
  return inFlight.importacoes;
}

async function fetchHistorico(): Promise<HistoricoDoc[]> {
  if (isCacheFresh('historico') && serverCache.historico) return serverCache.historico;
  if (inFlight.historico) return inFlight.historico;
  inFlight.historico = (async () => {
    try {
      const { data, error } = await getSupabase()
        .from('historico_alteracoes')
        .select('*')
        .order('criado_em', { ascending: false })
        .limit(300);
      if (error) handleSupabaseError(error, 'select historico_alteracoes');
      const list = (data ?? []).map((r) => mapHistoricoRow(r as Record<string, unknown>));
      serverCache.historico = list;
      serverCacheFetchedAt.historico = Date.now();
      return list;
    } finally {
      inFlight.historico = null;
    }
  })();
  return inFlight.historico;
}

async function fetchConfiguracoes(): Promise<Record<string, unknown>> {
  if (isCacheFresh('configuracoes') && serverCache.configuracoes) return serverCache.configuracoes;
  if (inFlight.configuracoes) return inFlight.configuracoes;
  inFlight.configuracoes = (async () => {
    try {
      const map: Record<string, unknown> = {
        nomeEmpresa: 'Operação Logística',
        valorPadraoChapa: 50,
        alertaPercentualMaximo: 3,
      };
      const { data, error } = await getSupabase()
        .from('configuracoes')
        .select('*')
        .not('chave', 'like', '__tmp_imp_%')
        .not('chave', 'like', '__clientes_rep_%')
        .limit(50);
      if (error) handleSupabaseError(error, 'select configuracoes');
      for (const row of data ?? []) {
        const r = row as Record<string, unknown>;
        const k = String(r['chave'] ?? '');
        if (!k || k.startsWith('__tmp_imp_') || k.startsWith('__clientes_rep_')) continue;
        map[k] = k === 'nomeEmpresa' ? String(r['valor'] ?? '') : Number(r['valor'] ?? 0) || 0;
      }
      serverCache.configuracoes = map;
      serverCacheFetchedAt.configuracoes = Date.now();
      return map;
    } finally {
      inFlight.configuracoes = null;
    }
  })();
  return inFlight.configuracoes;
}

function normalizeCodigoToken(cod: string): string {
  const trimmed = cod.trim().toUpperCase();
  if (/^\d+\.0+$/.test(trimmed)) {
    return trimmed.replace(/\.0+$/, '');
  }
  return trimmed;
}

function normalizeCodigoClienteSemZeros(cod: string): string {
  const clean = normalizeCodigoToken(cod);
  if (/^\d+$/.test(clean)) {
    return clean.replace(/^0+/, '') || '0';
  }
  return clean;
}

function buildClientesRepresentantesStore(
  tuples: Array<[string, string, string]>,
  meta: ClientesRepresentantesMeta,
): ClientesRepresentantesStore {
  const byCodigo = new Map<string, RepresentanteRef[]>();
  const byCodigoSemZeros = new Map<string, RepresentanteRef[]>();
  const seenPerClient = new Map<string, Set<string>>();

  for (const [rawCod, rawRepCod, rawRepNome] of tuples) {
    const cod = normalizeCodigoToken(rawCod);
    const codigoRep = normalizeCodigoToken(rawRepCod);
    const nomeRep = rawRepNome.trim();
    if (!cod || (!codigoRep && !nomeRep)) continue;

    const sig = `${codigoRep.toUpperCase()}||${nomeRep.toUpperCase()}`;
    let seen = seenPerClient.get(cod);
    if (!seen) {
      seen = new Set<string>();
      seenPerClient.set(cod, seen);
    }
    if (seen.has(sig)) continue;
    seen.add(sig);

    const ref: RepresentanteRef = { codigoRep, nomeRep };
    const list = byCodigo.get(cod) ?? [];
    list.push(ref);
    byCodigo.set(cod, list);

    const noZero = normalizeCodigoClienteSemZeros(cod);
    if (noZero !== cod) {
      const nzList = byCodigoSemZeros.get(noZero) ?? [];
      if (!nzList.some((x) => `${x.codigoRep.toUpperCase()}||${x.nomeRep.toUpperCase()}` === sig)) {
        nzList.push(ref);
        byCodigoSemZeros.set(noZero, nzList);
      }
    }
  }

  return { meta, byCodigo, byCodigoSemZeros };
}

async function fetchClientesRepresentantes(forceFresh = false): Promise<ClientesRepresentantesStore> {
  if (!forceFresh && isCacheFresh('clientesRepresentantes') && serverCache.clientesRepresentantes) {
    return serverCache.clientesRepresentantes;
  }
  if (!forceFresh && inFlight.clientesRepresentantes) return inFlight.clientesRepresentantes;
  const loader = (async () => {
    try {
      const emptyMeta: ClientesRepresentantesMeta = {
        totalClientes: 0,
        totalVinculos: 0,
        totalLinhasLidas: 0,
        nomeArquivo: '',
        atualizadoEm: '',
      };
      const { data, error } = await getSupabase()
        .from('configuracoes')
        .select('chave,valor')
        .like('chave', '__clientes_rep_%')
        .order('chave', { ascending: true })
        .limit(1000);
      if (error) handleSupabaseError(error, 'select clientes_representantes');

      let meta: ClientesRepresentantesMeta = emptyMeta;
      const chunkRows: Array<{ idx: number; valor: string }> = [];

      for (const row of data ?? []) {
        const r = row as Record<string, unknown>;
        const k = String(r['chave'] ?? '');
        const v = String(r['valor'] ?? '');
        if (k === '__clientes_rep_meta') {
          try {
            const parsed = JSON.parse(v) as Partial<ClientesRepresentantesMeta>;
            meta = {
              totalClientes: Number(parsed.totalClientes ?? 0),
              totalVinculos: Number(parsed.totalVinculos ?? 0),
              totalLinhasLidas: Number(parsed.totalLinhasLidas ?? 0),
              nomeArquivo: String(parsed.nomeArquivo ?? ''),
              atualizadoEm: String(parsed.atualizadoEm ?? ''),
            };
          } catch {
            meta = emptyMeta;
          }
        } else if (k.startsWith('__clientes_rep_chunk_')) {
          const idx = Number(k.slice('__clientes_rep_chunk_'.length)) || 0;
          chunkRows.push({ idx, valor: v });
        }
      }

      chunkRows.sort((a, b) => a.idx - b.idx);
      const tuples: Array<[string, string, string]> = [];
      for (const ch of chunkRows) {
        try {
          const arr = JSON.parse(ch.valor);
          if (Array.isArray(arr)) {
            for (const item of arr) {
              if (Array.isArray(item) && item.length >= 3) {
                tuples.push([String(item[0] ?? ''), String(item[1] ?? ''), String(item[2] ?? '')]);
              }
            }
          }
        } catch {
          // ignore malformed chunk
        }
      }

      const store = buildClientesRepresentantesStore(tuples, meta);
      serverCache.clientesRepresentantes = store;
      serverCacheFetchedAt.clientesRepresentantes = Date.now();
      return store;
    } finally {
      if (!forceFresh) inFlight.clientesRepresentantes = null;
    }
  })();
  if (!forceFresh) inFlight.clientesRepresentantes = loader;
  return loader;
}

function lookupClienteRepresentantes(
  codigoCliente: string,
  store: ClientesRepresentantesStore,
): RepresentanteRef[] {
  const cod = normalizeCodigoToken(codigoCliente);
  if (!cod) return [];
  const exact = store.byCodigo.get(cod);
  if (exact && exact.length > 0) return exact;
  const noZero = normalizeCodigoClienteSemZeros(cod);
  return store.byCodigoSemZeros.get(noZero) ?? [];
}

async function registrarHistorico(params: {
  entidade: string;
  entidadeId?: number | null;
  acao: string;
  descricao: string;
  dadosAnteriores?: Record<string, unknown> | null;
  dadosNovos?: Record<string, unknown> | null;
  user: AppUserDTO;
}) {
  const { error } = await getSupabase().from('historico_alteracoes').insert({
    entidade: truncStr(params.entidade, 60),
    entidade_id: params.entidadeId ?? null,
    acao: truncStr(params.acao, 60),
    descricao: truncStr(params.descricao, 1000),
    dados_anteriores: params.dadosAnteriores ?? null,
    dados_novos: params.dadosNovos ?? null,
    usuario_id: params.user.id,
    usuario_email: truncStr(params.user.email, 200),
    usuario_nome: truncStr(params.user.nome, 160),
  });
  if (error) handleSupabaseError(error, 'insert historico_alteracoes');
  invalidateServerCache('historico');
}

function extractFilters(queryObj: Record<string, unknown>): Partial<GlobalFilters> {
  return {
    ano: String(queryObj['ano'] ?? ''),
    mes: String(queryObj['mes'] ?? ''),
    semana: String(queryObj['semana'] ?? ''),
    motorista: String(queryObj['motorista'] ?? ''),
    placa: String(queryObj['placa'] ?? ''),
    carga: String(queryObj['carga'] ?? ''),
    cidade: String(queryObj['cidade'] ?? ''),
    uf: String(queryObj['uf'] ?? ''),
    cliente: String(queryObj['cliente'] ?? '').trim(),
  };
}

function formatClienteLabel(cliente: string, razaoSocial: string): string {
  const cod = cliente.trim();
  const razao = razaoSocial.trim();
  if (cod && razao) return `${cod} — ${razao}`;
  return razao || cod;
}

function matchesClientePedido(
  p: { cliente: string; razaoSocial: string },
  clienteFilter: string,
): boolean {
  const needle = clienteFilter.trim().toLowerCase();
  if (!needle) return true;
  const label = formatClienteLabel(p.cliente, p.razaoSocial).toLowerCase();
  if (label === needle) return true;
  if (
    p.cliente.toLowerCase().includes(needle) ||
    p.razaoSocial.toLowerCase().includes(needle) ||
    label.includes(needle)
  ) {
    return true;
  }
  return false;
}

function getMatchingCargaIdsByCliente(
  pedidosList: Array<{ cargaId: number; cliente: string; razaoSocial: string }>,
  clienteFilter?: string,
): Set<number> | null {
  const needle = (clienteFilter ?? '').trim();
  if (!needle) return null;
  const ids = new Set<number>();
  for (const p of pedidosList) {
    if (matchesClientePedido(p, needle)) {
      ids.add(p.cargaId);
    }
  }
  return ids;
}

async function fetchCargaIdsByCliente(clienteFilter?: string): Promise<Set<number> | null> {
  const needle = (clienteFilter ?? '').trim();
  if (!needle) return null;

  // Fast path 1: already cached in memory
  if (isCacheFresh('pedidos') && serverCache.pedidos) {
    return getMatchingCargaIdsByCliente(serverCache.pedidos, needle);
  }
  if (isCacheFresh('pedidoIndex') && serverCache.pedidoIndex) {
    return getMatchingCargaIdsByCliente(serverCache.pedidoIndex, needle);
  }

  // Fast path 2: per-client short cache
  const cacheKey = needle.toLowerCase();
  const cached = clienteCargaIdsCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < CLIENTE_CACHE_TTL_MS) {
    return new Set(cached.ids);
  }

  // Fast path 3: direct targeted Supabase query instead of scanning all pedidos
  const cleanPostgrest = (v: string) => v.replace(/[,()%*]/g, ' ').trim();
  const supabase = getSupabase();
  const pageSize = 1000;
  const matchedIds = new Set<number>();
  let offset = 0;

  while (offset < 25000) {
    let query = supabase.from('pedidos').select('carga_id,cliente,razao_social');
    if (needle.includes('—')) {
      const [codPart, ...rest] = needle.split('—');
      const codClean = cleanPostgrest(codPart ?? '');
      const razaoClean = cleanPostgrest(rest.join('—'));
      if (codClean && razaoClean) {
        query = query.ilike('cliente', `%${codClean}%`).ilike('razao_social', `%${razaoClean}%`);
      } else if (codClean) {
        query = query.ilike('cliente', `%${codClean}%`);
      } else if (razaoClean) {
        query = query.ilike('razao_social', `%${razaoClean}%`);
      }
    } else {
      const safe = cleanPostgrest(needle);
      if (safe) {
        query = query.or(`cliente.ilike.%${safe}%,razao_social.ilike.%${safe}%`);
      }
    }

    const { data, error } = await query.range(offset, offset + pageSize - 1);
    if (error) handleSupabaseError(error, 'select carga_ids by cliente');
    const rows = (data ?? []) as Array<{
      carga_id?: number;
      cliente?: string;
      razao_social?: string;
    }>;
    for (const r of rows) {
      const p = {
        cliente: String(r.cliente ?? ''),
        razaoSocial: String(r.razao_social ?? ''),
      };
      if (matchesClientePedido(p, needle)) {
        matchedIds.add(Number(r.carga_id ?? 0));
      }
    }
    if (rows.length < pageSize) break;
    offset += pageSize;
  }

  if (clienteCargaIdsCache.size > 200) {
    clienteCargaIdsCache.clear();
  }
  clienteCargaIdsCache.set(cacheKey, {
    ids: Array.from(matchedIds),
    fetchedAt: Date.now(),
  });
  return matchedIds;
}

function matchesCargaFilters(
  c: CargaDoc,
  f: Partial<GlobalFilters>,
  matchingCargaIdsByCliente?: Set<number> | null,
): boolean {
  if (f.ano && String(c.ano) !== String(f.ano)) return false;
  if (f.mes && c.mes !== f.mes) return false;
  if (f.semana && c.semana !== f.semana) return false;
  if (f.motorista && c.motorista !== f.motorista) return false;
  if (f.placa && c.placa !== f.placa) return false;
  if (f.carga && c.codigoCarga !== f.carga) return false;
  if (f.cidade && c.cidadePrincipal !== f.cidade) return false;
  if (f.uf && c.ufPrincipal !== f.uf) return false;
  if (matchingCargaIdsByCliente && !matchingCargaIdsByCliente.has(c.id)) return false;
  return true;
}

function matchesPedidoFilters(p: PedidoDoc, f: Partial<GlobalFilters>): boolean {
  if (f.ano && String(p.ano) !== String(f.ano)) return false;
  if (f.mes && p.mes !== f.mes) return false;
  if (f.semana && p.semana !== f.semana) return false;
  if (f.motorista && p.motorista !== f.motorista) return false;
  if (f.placa && p.placa !== f.placa) return false;
  if (f.carga && p.carga !== f.carga) return false;
  if (f.cidade && p.cidade !== f.cidade) return false;
  if (f.uf && p.uf !== f.uf) return false;
  if (f.cliente && !matchesClientePedido(p, f.cliente)) return false;
  return true;
}

function buildChapasAggByCarga(lancs: LancamentoDoc[]) {
  const agg = new Map<
    number,
    { qtdChapas: number; valorTotalChapas: number; nomesSet: Set<string> }
  >();
  for (const l of lancs) {
    if (l.excluido) continue;
    const cur = agg.get(l.cargaId) ?? {
      qtdChapas: 0,
      valorTotalChapas: 0,
      nomesSet: new Set<string>(),
    };
    cur.qtdChapas += Number(l.quantidade || 0);
    cur.valorTotalChapas += Number(l.valorTotal || 0);
    if (l.nomeChapa) cur.nomesSet.add(l.nomeChapa);
    agg.set(l.cargaId, cur);
  }
  return agg;
}

function toCargaResumo(
  c: CargaDoc,
  agg?: { qtdChapas: number; valorTotalChapas: number; nomesSet: Set<string> },
): CargaResumo {
  const qtdChapas = agg?.qtdChapas ?? 0;
  const valorTotalChapas = Math.round((agg?.valorTotalChapas ?? 0) * 100) / 100;
  const valorTotal = Math.round(Number(c.valorTotal || 0) * 100) / 100;
  const percentualChapas =
    valorTotal > 0 ? Math.round((valorTotalChapas / valorTotal) * 10000) / 100 : 0;
  const valorAposChapas = Math.round((valorTotal - valorTotalChapas) * 100) / 100;
  const status: CargaResumo['status'] = c.conferenciaPendente
    ? 'CONFERÊNCIA PENDENTE'
    : qtdChapas > 0
      ? 'COM CHAPA'
      : 'SEM CHAPA';
  return {
    id: c.id,
    chaveCarga: c.chaveCarga,
    codigoCarga: c.codigoCarga,
    ano: c.ano,
    mes: c.mes,
    semana: c.semana,
    motorista: c.motorista,
    placa: c.placa,
    dataReferencia: c.dataReferencia,
    cidadePrincipal: c.cidadePrincipal,
    ufPrincipal: c.ufPrincipal,
    qtdPedidos: c.qtdPedidos,
    qtdClientes: c.qtdClientes,
    totalVolumes: c.totalVolumes,
    pesoTotal: c.pesoTotal,
    valorTotal,
    qtdChapas,
    valorTotalChapas,
    percentualChapas,
    valorAposChapas,
    nomesChapas: agg ? Array.from(agg.nomesSet).join(', ') : '',
    conferenciaPendente: c.conferenciaPendente,
    ausenteUltimaImportacao: c.ausenteUltimaImportacao,
    observacoes: c.observacoes,
    status,
  };
}

function sanitizeRow(raw: Partial<PedidoExcelRow>): PedidoExcelRow {
  const anoRaw = Number(raw.ano ?? 0);
  const ano = Number.isFinite(anoRaw) ? Math.trunc(anoRaw) : 0;
  const faturado = formatExcelDate(raw.faturado);
  const data = formatExcelDate(raw.data);
  const dataEm = formatExcelDate(raw.dataEm);
  return {
    mes: truncStr(normalizeCellString(raw.mes).toUpperCase(), 40),
    semana: truncStr(normalizeCellString(raw.semana), 40),
    motorista: truncStr(normalizeCellString(raw.motorista).toUpperCase(), 160),
    placa: truncStr(normalizeCellString(raw.placa).toUpperCase(), 40),
    sequencia: truncStr(normalizeCellString(raw.sequencia), 40),
    tipoOrdem: truncStr(normalizeCellString(raw.tipoOrdem).toUpperCase(), 40),
    nroOrdem: truncStr(normalizeCellString(raw.nroOrdem), 80),
    cliente: truncStr(normalizeCellString(raw.cliente), 160),
    razaoSocial: truncStr(normalizeCellString(raw.razaoSocial), 240),
    volumes: Math.round(parsePtBrNumber(raw.volumes) * 100) / 100,
    praca: truncStr(normalizeCellString(raw.praca), 120),
    total: Math.round(parsePtBrNumber(raw.total) * 100) / 100,
    rota: truncStr(normalizeCellString(raw.rota), 120),
    endereco: truncStr(normalizeCellString(raw.endereco), 300),
    cidade: truncStr(normalizeCellString(raw.cidade).toUpperCase(), 120),
    uf: truncStr(normalizeCellString(raw.uf).toUpperCase(), 10),
    tipo1: truncStr(normalizeCellString(raw.tipo1), 60),
    tipo2: truncStr(normalizeCellString(raw.tipo2), 60),
    entregas: Math.round(parsePtBrNumber(raw.entregas) * 100) / 100,
    roteiro: truncStr(normalizeCellString(raw.roteiro), 120),
    roteiro2: truncStr(normalizeCellString(raw.roteiro2), 120),
    populacao: truncStr(normalizeCellString(raw.populacao), 60),
    carga: truncStr(normalizeCellString(raw.carga).toUpperCase(), 120),
    cidadesUf: truncStr(normalizeCellString(raw.cidadesUf), 160),
    agendado: truncStr(normalizeCellString(raw.agendado), 60),
    ano,
    peso: Math.round(parsePtBrNumber(raw.peso) * 1000) / 1000,
    dados: truncStr(normalizeCellString(raw.dados), 300),
    entregue: truncStr(normalizeCellString(raw.entregue).toUpperCase(), 60),
    data: truncStr(data, 40),
    hora: truncStr(normalizeCellString(raw.hora), 40),
    faturado: truncStr(faturado, 40),
    dataEm: truncStr(dataEm, 40),
    horaEm: truncStr(normalizeCellString(raw.horaEm), 40),
    dig: truncStr(normalizeCellString(raw.dig), 40),
    ent: truncStr(normalizeCellString(raw.ent), 40),
  };
}

function computeRowHash(dados: PedidoExcelRow): string {
  const payload = JSON.stringify([
    dados.mes,
    dados.semana,
    dados.motorista,
    dados.placa,
    dados.sequencia,
    dados.tipoOrdem,
    dados.nroOrdem,
    dados.cliente,
    dados.razaoSocial,
    dados.volumes,
    dados.praca,
    dados.total,
    dados.rota,
    dados.endereco,
    dados.cidade,
    dados.uf,
    dados.tipo1,
    dados.tipo2,
    dados.entregas,
    dados.roteiro,
    dados.roteiro2,
    dados.populacao,
    dados.carga,
    dados.cidadesUf,
    dados.agendado,
    dados.ano,
    dados.peso,
    dados.dados,
    dados.entregue,
    dados.data,
    dados.hora,
    dados.faturado,
    dados.dataEm,
    dados.horaEm,
    dados.dig,
    dados.ent,
  ]);
  return crypto.createHash('sha256').update(payload).digest('hex');
}

interface PreparedRow {
  linha: number;
  chaveUnica: string;
  chaveCarga: string;
  hashConteudo: string;
  dados: PedidoExcelRow;
}

function prepareRows(rawRows: Partial<PedidoExcelRow>[], startLine = 2) {
  const seenKeys = new Set<string>();
  const validRows: PreparedRow[] = [];
  const detalhesInconsistencias: Array<{ linha: number; motivo: string; chave?: string }> = [];
  const previewInvalid: ImportPreviewItem[] = [];

  for (let i = 0; i < rawRows.length; i++) {
    const linha = startLine + i;
    const dados = sanitizeRow(rawRows[i] ?? {});
    const resolvedAno = resolveBillingYear({
      faturado: dados.faturado,
      data: dados.data,
      dataEm: dados.dataEm,
      fallbackAno: dados.ano,
    });
    if (resolvedAno > 0) dados.ano = resolvedAno;

    if (!dados.nroOrdem && !dados.carga) {
      const motivo = 'Linha sem Nro Ordem e sem CARGA.';
      detalhesInconsistencias.push({ linha, motivo });
      if (previewInvalid.length < 30) {
        previewInvalid.push({
          linha,
          chaveUnica: '',
          chaveCarga: '',
          status: 'ERRO',
          motivo,
          dados,
        });
      }
      continue;
    }

    const chaveUnica = truncStr(buildChaveUnica(dados), 250);
    const chaveCarga = truncStr(buildChaveCarga(dados), 200);
    if (!chaveUnica || !chaveCarga) {
      const motivo = 'Chave única ou chave de carga inválida.';
      detalhesInconsistencias.push({ linha, motivo });
      continue;
    }

    if (seenKeys.has(chaveUnica)) {
      const motivo = 'Registro duplicado dentro da mesma planilha.';
      detalhesInconsistencias.push({ linha, motivo, chave: chaveUnica });
      if (previewInvalid.length < 30) {
        previewInvalid.push({
          linha,
          chaveUnica,
          chaveCarga,
          status: 'DUPLICADO',
          motivo,
          dados,
        });
      }
      continue;
    }

    seenKeys.add(chaveUnica);
    validRows.push({
      linha,
      chaveUnica,
      chaveCarga,
      hashConteudo: computeRowHash(dados),
      dados,
    });
  }

  return { validRows, detalhesInconsistencias, previewInvalid };
}

function pedidoToDbRecord(
  p: PedidoExcelRow,
  meta: {
    chaveUnica: string;
    cargaId: number;
    importacaoId: number;
    hashConteudo: string;
    presenteUltimaImportacao: boolean;
    atualizadoEm: string;
  },
) {
  return {
    chave_unica: meta.chaveUnica,
    carga_id: meta.cargaId,
    importacao_id: meta.importacaoId,
    hash_conteudo: meta.hashConteudo,
    presente_ultima_importacao: meta.presenteUltimaImportacao,
    mes: p.mes,
    semana: p.semana,
    motorista: p.motorista,
    placa: p.placa,
    sequencia: p.sequencia,
    tipo_ordem: p.tipoOrdem,
    nro_ordem: p.nroOrdem,
    cliente: p.cliente,
    razao_social: p.razaoSocial,
    volumes: p.volumes,
    praca: p.praca,
    total: p.total,
    rota: p.rota,
    endereco: p.endereco,
    cidade: p.cidade,
    uf: p.uf,
    tipo1: p.tipo1,
    tipo2: p.tipo2,
    entregas: p.entregas,
    roteiro: p.roteiro,
    roteiro2: p.roteiro2,
    populacao: p.populacao,
    carga: p.carga,
    cidades_uf: p.cidadesUf,
    agendado: p.agendado,
    ano: p.ano,
    peso: p.peso,
    dados: p.dados,
    entregue: p.entregue,
    data: p.data,
    hora: p.hora,
    faturado: p.faturado,
    data_em: p.dataEm,
    hora_em: p.horaEm,
    dig: p.dig,
    ent: p.ent,
    atualizado_em: meta.atualizadoEm,
  };
}

async function confirmarImportacaoSupabase(params: {
  nomeArquivo: string;
  rows: Partial<PedidoExcelRow>[];
  marcarAusentes: boolean;
  user: AppUserDTO;
}) {
  const supabase = getSupabase();
  const { validRows, detalhesInconsistencias } = prepareRows(params.rows);
  if (validRows.length === 0) {
    throw new HttpError(400, 'Nenhum registro válido encontrado para importar.');
  }

  const [existingCargas, existingPedidos, existingLancs] = await Promise.all([
    fetchCargas(),
    fetchPedidosForImport(),
    fetchLancamentos(),
  ]);

  const cargaByKey = new Map<string, CargaDoc>();
  for (const c of existingCargas) cargaByKey.set(c.chaveCarga, { ...c });

  const pedidoByKey = new Map<string, PedidoImportSlim>();
  for (const p of existingPedidos) pedidoByKey.set(p.chaveUnica, { ...p });

  const cargasWithActiveLancs = new Set<number>();
  for (const l of existingLancs) {
    if (!l.excluido) cargasWithActiveLancs.add(l.cargaId);
  }

  const nowIso = new Date().toISOString();

  // 1. Insert any new cargas first so PostgreSQL assigns real IDs
  const newCargaRecords: Array<Record<string, unknown>> = [];
  const seenNewCargaKeys = new Set<string>();
  const touchedCargaKeys = new Set<string>();

  for (const r of validRows) {
    touchedCargaKeys.add(r.chaveCarga);
    if (!cargaByKey.has(r.chaveCarga) && !seenNewCargaKeys.has(r.chaveCarga)) {
      seenNewCargaKeys.add(r.chaveCarga);
      newCargaRecords.push({
        chave_carga: r.chaveCarga,
        codigo_carga: truncStr(r.dados.carga || r.dados.nroOrdem || 'SEM_CARGA', 120),
        ano: r.dados.ano,
        mes: r.dados.mes,
        semana: r.dados.semana,
        motorista: r.dados.motorista,
        placa: r.dados.placa,
        data_referencia: truncStr(r.dados.faturado || r.dados.data || r.dados.dataEm || '', 40),
        cidade_principal: r.dados.cidade,
        uf_principal: r.dados.uf,
        qtd_pedidos: 0,
        qtd_clientes: 0,
        total_volumes: 0,
        peso_total: 0,
        valor_total: 0,
        conferencia_pendente: false,
        ausente_ultima_importacao: false,
        observacoes: '',
        criado_em: nowIso,
        atualizado_em: nowIso,
      });
    }
  }

  let cargasCriadas = 0;
  const newCargaIds = new Set<number>();
  for (let i = 0; i < newCargaRecords.length; i += 500) {
    const chunk = newCargaRecords.slice(i, i + 500);
    const { data, error } = await supabase
      .from('cargas')
      .upsert(chunk, { onConflict: 'chave_carga' })
      .select('*');
    if (error) handleSupabaseError(error, 'upsert cargas');
    for (const row of data ?? []) {
      const mapped = mapCargaRow(row as Record<string, unknown>);
      cargaByKey.set(mapped.chaveCarga, mapped);
      newCargaIds.add(mapped.id);
      cargasCriadas++;
    }
  }

  // Insert importacoes log header first to get real importacaoId
  const { data: impCreatedRow, error: impErr } = await supabase
    .from('importacoes')
    .insert({
      nome_arquivo: truncStr(params.nomeArquivo || 'planilha.xlsx', 240),
      usuario_id: params.user.id,
      usuario_nome: truncStr(params.user.nome, 160),
      usuario_email: truncStr(params.user.email, 200),
      total_linhas: params.rows.length,
      inseridos: 0,
      atualizados: 0,
      sem_alteracao: 0,
      ausentes_na_planilha: 0,
      cargas_criadas: cargasCriadas,
      cargas_atualizadas: 0,
      inconsistencias: detalhesInconsistencias.length,
      detalhes_inconsistencias: detalhesInconsistencias.slice(0, 50),
      status: 'CONCLUIDA',
    })
    .select('*')
    .single();
  if (impErr || !impCreatedRow) handleSupabaseError(impErr, 'insert importacoes');
  const importacaoId = Number((impCreatedRow as Record<string, unknown>)['id']);

  // 2. Reconcile pedidos and batch-upsert changed/new rows
  let inseridos = 0;
  let atualizados = 0;
  let semAlteracao = 0;
  const currentImportUniqueKeys = new Set<string>();
  const pedidosUpsertRows: Array<Record<string, unknown>> = [];

  for (const r of validRows) {
    currentImportUniqueKeys.add(r.chaveUnica);
    const cargaId = cargaByKey.get(r.chaveCarga)!.id;
    const prev = pedidoByKey.get(r.chaveUnica);
    if (!prev) {
      inseridos++;
      pedidosUpsertRows.push(
        pedidoToDbRecord(r.dados, {
          chaveUnica: r.chaveUnica,
          cargaId,
          importacaoId,
          hashConteudo: r.hashConteudo,
          presenteUltimaImportacao: true,
          atualizadoEm: nowIso,
        }),
      );
      pedidoByKey.set(r.chaveUnica, {
        id: 0,
        chaveUnica: r.chaveUnica,
        cargaId,
        hashConteudo: r.hashConteudo,
        presenteUltimaImportacao: true,
        cliente: r.dados.cliente,
        volumes: r.dados.volumes,
        peso: r.dados.peso,
        total: r.dados.total,
        ano: r.dados.ano,
        motorista: r.dados.motorista,
        placa: r.dados.placa,
        mes: r.dados.mes,
        semana: r.dados.semana,
        cidade: r.dados.cidade,
        uf: r.dados.uf,
        faturado: r.dados.faturado,
        data: r.dados.data,
        dataEm: r.dados.dataEm,
      });
    } else if (prev.hashConteudo !== r.hashConteudo || !prev.presenteUltimaImportacao || prev.cargaId !== cargaId) {
      if (prev.hashConteudo !== r.hashConteudo) atualizados++;
      else semAlteracao++;
      pedidosUpsertRows.push(
        pedidoToDbRecord(r.dados, {
          chaveUnica: r.chaveUnica,
          cargaId,
          importacaoId,
          hashConteudo: r.hashConteudo,
          presenteUltimaImportacao: true,
          atualizadoEm: nowIso,
        }),
      );
      pedidoByKey.set(r.chaveUnica, {
        ...prev,
        cargaId,
        hashConteudo: r.hashConteudo,
        presenteUltimaImportacao: true,
        cliente: r.dados.cliente,
        volumes: r.dados.volumes,
        peso: r.dados.peso,
        total: r.dados.total,
        ano: r.dados.ano,
        motorista: r.dados.motorista,
        placa: r.dados.placa,
        mes: r.dados.mes,
        semana: r.dados.semana,
        cidade: r.dados.cidade,
        uf: r.dados.uf,
        faturado: r.dados.faturado,
        data: r.dados.data,
        dataEm: r.dados.dataEm,
      });
    } else {
      semAlteracao++;
    }
  }

  const pedidosUpsertChunks: Array<Array<Record<string, unknown>>> = [];
  for (let i = 0; i < pedidosUpsertRows.length; i += 800) {
    pedidosUpsertChunks.push(pedidosUpsertRows.slice(i, i + 800));
  }
  await runWithConcurrency(pedidosUpsertChunks, 4, async (chunk) => {
    const { error } = await supabase
      .from('pedidos')
      .upsert(chunk, { onConflict: 'chave_unica' });
    if (error) handleSupabaseError(error, 'upsert pedidos');
  });

  // 3. Mark orders absent from this import
  let ausentesNaPlanilha = 0;
  const absentPedidoIds: number[] = [];
  if (params.marcarAusentes) {
    for (const p of pedidoByKey.values()) {
      if (!currentImportUniqueKeys.has(p.chaveUnica) && p.presenteUltimaImportacao) {
        ausentesNaPlanilha++;
        p.presenteUltimaImportacao = false;
        if (p.id > 0) absentPedidoIds.push(p.id);
      }
    }
    const absentIdChunks: number[][] = [];
    for (let i = 0; i < absentPedidoIds.length; i += 500) {
      absentIdChunks.push(absentPedidoIds.slice(i, i + 500));
    }
    await runWithConcurrency(absentIdChunks, 4, async (idChunk) => {
      const { error } = await supabase
        .from('pedidos')
        .update({ presente_ultima_importacao: false, atualizado_em: nowIso })
        .in('id', idChunk);
      if (error) handleSupabaseError(error, 'update absent pedidos');
    });
  }

  // 4. Recompute aggregates per carga
  const pedidosByCarga = new Map<number, PedidoImportSlim[]>();
  for (const p of pedidoByKey.values()) {
    const arr = pedidosByCarga.get(p.cargaId) ?? [];
    arr.push(p);
    pedidosByCarga.set(p.cargaId, arr);
  }

  let cargasAtualizadas = 0;
  const cargasToUpdate: Array<Record<string, unknown>> = [];

  for (const carga of cargaByKey.values()) {
    const list = pedidosByCarga.get(carga.id) ?? [];
    const wasNew = newCargaIds.has(carga.id);
    const touched = touchedCargaKeys.has(carga.chaveCarga);
    if (!touched && !params.marcarAusentes) continue;

    const clientesSet = new Set<string>();
    let totalVolumes = 0;
    let pesoTotal = 0;
    let valorTotal = 0;
    let ano = carga.ano;
    let motorista = carga.motorista;
    let placa = carga.placa;
    let mes = carga.mes;
    let semana = carga.semana;
    let cidadePrincipal = carga.cidadePrincipal;
    let ufPrincipal = carga.ufPrincipal;
    let dataReferencia = carga.dataReferencia;
    let hasPresentOrder = false;

    for (const p of list) {
      if (p.presenteUltimaImportacao) hasPresentOrder = true;
      if (p.cliente) clientesSet.add(p.cliente);
      totalVolumes += Number(p.volumes || 0);
      pesoTotal += Number(p.peso || 0);
      valorTotal += Number(p.total || 0);
      if (p.ano > 0) ano = p.ano;
      if (p.motorista) motorista = p.motorista;
      if (p.placa) placa = p.placa;
      if (p.mes) mes = p.mes;
      if (p.semana) semana = p.semana;
      if (p.cidade) cidadePrincipal = p.cidade;
      if (p.uf) ufPrincipal = p.uf;
      const ref = p.faturado || p.data || p.dataEm;
      if (ref) dataReferencia = ref;
    }

    totalVolumes = Math.round(totalVolumes * 100) / 100;
    pesoTotal = Math.round(pesoTotal * 1000) / 1000;
    valorTotal = Math.round(valorTotal * 100) / 100;
    const ausenteUltimaImportacao = params.marcarAusentes
      ? !hasPresentOrder
      : carga.ausenteUltimaImportacao;
    const conferenciaPendente =
      carga.conferenciaPendente ||
      (!wasNew &&
        Math.abs(carga.valorTotal - valorTotal) > 0.01 &&
        cargasWithActiveLancs.has(carga.id));

    const changed =
      wasNew ||
      carga.ano !== ano ||
      carga.mes !== mes ||
      carga.semana !== semana ||
      carga.motorista !== motorista ||
      carga.placa !== placa ||
      carga.dataReferencia !== dataReferencia ||
      carga.cidadePrincipal !== cidadePrincipal ||
      carga.ufPrincipal !== ufPrincipal ||
      carga.qtdPedidos !== list.length ||
      carga.qtdClientes !== clientesSet.size ||
      carga.totalVolumes !== totalVolumes ||
      carga.pesoTotal !== pesoTotal ||
      carga.valorTotal !== valorTotal ||
      carga.conferenciaPendente !== conferenciaPendente ||
      carga.ausenteUltimaImportacao !== ausenteUltimaImportacao;

    if (changed) {
      if (!wasNew) cargasAtualizadas++;
      cargasToUpdate.push({
        id: carga.id,
        chave_carga: carga.chaveCarga,
        codigo_carga: carga.codigoCarga,
        ano,
        mes,
        semana,
        motorista,
        placa,
        data_referencia: dataReferencia,
        cidade_principal: cidadePrincipal,
        uf_principal: ufPrincipal,
        qtd_pedidos: list.length,
        qtd_clientes: clientesSet.size,
        total_volumes: totalVolumes,
        peso_total: pesoTotal,
        valor_total: valorTotal,
        conferencia_pendente: conferenciaPendente,
        ausente_ultima_importacao: ausenteUltimaImportacao,
        observacoes: carga.observacoes,
        criado_em: carga.criadoEm,
        atualizado_em: nowIso,
      });
    }
  }

  const cargaUpdateChunks: Array<Array<Record<string, unknown>>> = [];
  for (let i = 0; i < cargasToUpdate.length; i += 500) {
    cargaUpdateChunks.push(cargasToUpdate.slice(i, i + 500));
  }
  await runWithConcurrency(cargaUpdateChunks, 4, async (chunk) => {
    const { error } = await supabase.from('cargas').upsert(chunk, { onConflict: 'id' });
    if (error) handleSupabaseError(error, 'update cargas totals');
  });

  const { data: impUpdatedRow, error: impUpdErr } = await supabase
    .from('importacoes')
    .update({
      inseridos,
      atualizados,
      sem_alteracao: semAlteracao,
      ausentes_na_planilha: ausentesNaPlanilha,
      cargas_criadas: cargasCriadas,
      cargas_atualizadas: cargasAtualizadas,
    })
    .eq('id', importacaoId)
    .select('*')
    .single();
  if (impUpdErr) handleSupabaseError(impUpdErr, 'update importacoes');

  invalidateServerCache('cargas', 'pedidos', 'importacoes');

  await registrarHistorico({
    entidade: 'IMPORTACAO',
    entidadeId: importacaoId,
    acao: 'IMPORTACAO',
    descricao: truncStr(
      `Importação "${params.nomeArquivo}": ${inseridos} novos, ${atualizados} atualizados, ${semAlteracao} sem alteração, ${ausentesNaPlanilha} ausentes. Lançamentos de chapas preservados.`,
      1000,
    ),
    dadosNovos: {
      importacaoId,
      inseridos,
      atualizados,
      semAlteracao,
      ausentesNaPlanilha,
      cargasCriadas,
      cargasAtualizadas,
    },
    user: params.user,
  });

  return mapImportacaoRow((impUpdatedRow ?? impCreatedRow) as Record<string, unknown>);
}

const pendingImportSessions = new Map<
  number,
  { userId: number; nomeArquivo: string; totalLinhas: number; batches: Map<number, Partial<PedidoExcelRow>[]> }
>();
let importSessionCounter = Date.now();

interface AuthenticatedRequest extends Request {
  appUser?: AppUserDTO;
}

async function authenticateRequest(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  try {
    const authHeader = String(req.headers.authorization ?? '');
    if (!authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Token de autenticação não informado.' });
      return;
    }
    const token = authHeader.slice(7).trim();
    if (!token || !FIREBASE_PROJECT_ID) {
      res.status(401).json({ error: 'Autenticação indisponível.' });
      return;
    }

    const { payload } = await jwtVerify(token, FIREBASE_JWKS, {
      issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
      audience: FIREBASE_PROJECT_ID,
    });

    const uid = String(payload.sub ?? '').trim();
    const email = truncStr(String(payload['email'] ?? ''), 200);
    const emailVerified = Boolean(payload['email_verified']);
    if (!uid || !emailVerified) {
      res.status(401).json({ error: 'Conta Google não verificada.' });
      return;
    }

    const defaultNome = truncStr(
      String(payload['name'] ?? '') || (email ? email.split('@')[0] : 'Operador'),
      160,
    );

    const supabase = getSupabase();
    const { data: existing, error: selErr } = await supabase
      .from('users')
      .select('*')
      .eq('uid', uid)
      .maybeSingle();
    if (selErr) handleSupabaseError(selErr, 'select users');

    if (existing) {
      const row = existing as Record<string, unknown>;
      if (row['ativo'] === false) {
        res.status(403).json({ error: 'Usuário desativado no sistema.' });
        return;
      }
      req.appUser = {
        id: Number(row['id']),
        uid: String(row['uid']),
        email: String(row['email'] ?? email),
        nome: String(row['nome'] ?? defaultNome),
        permissao: String(row['permissao'] ?? 'OPERADOR'),
        ativo: Boolean(row['ativo']),
        ultimoAcesso: row['ultimo_acesso'] ? String(row['ultimo_acesso']) : null,
      };
      next();
      return;
    }

    const isAdminEmail = email.toLowerCase() === BOOTSTRAP_ADMIN_EMAIL.toLowerCase();
    const permissao = isAdminEmail ? 'ADMIN' : 'OPERADOR';
    const { data: created, error: insErr } = await supabase
      .from('users')
      .upsert(
        {
          uid,
          email,
          nome: defaultNome,
          permissao,
          ativo: true,
        },
        { onConflict: 'uid' },
      )
      .select('*')
      .single();
    if (insErr || !created) handleSupabaseError(insErr, 'create user');
    const cRow = created as Record<string, unknown>;
    req.appUser = {
      id: Number(cRow['id']),
      uid: String(cRow['uid']),
      email: String(cRow['email'] ?? email),
      nome: String(cRow['nome'] ?? defaultNome),
      permissao: String(cRow['permissao'] ?? permissao),
      ativo: Boolean(cRow['ativo']),
      ultimoAcesso: cRow['ultimo_acesso'] ? String(cRow['ultimo_acesso']) : null,
    };
    next();
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    res.status(401).json({ error: 'Sessão inválida ou expirada. Faça login novamente.' });
  }
}

function requireWriteRole(user: AppUserDTO): void {
  if (user.permissao === 'VISUALIZADOR') {
    throw new HttpError(403, 'Perfil somente leitura não possui permissão para alterar dados.');
  }
}

export function createApiApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '50mb' }));

  const api = express.Router();
  api.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    next();
  });
  api.use(authenticateRequest);

  type AsyncRouteHandler = (
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction,
  ) => Promise<unknown>;

  const wrapAsync =
    (fn: AsyncRouteHandler) =>
    (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      Promise.resolve(fn(req, res, next)).catch(next);
    };

  const route = {
    get: (routePath: string, fn: AsyncRouteHandler) => api.get(routePath, wrapAsync(fn)),
    post: (routePath: string, fn: AsyncRouteHandler) => api.post(routePath, wrapAsync(fn)),
    patch: (routePath: string, fn: AsyncRouteHandler) => api.patch(routePath, wrapAsync(fn)),
    put: (routePath: string, fn: AsyncRouteHandler) => api.put(routePath, wrapAsync(fn)),
    delete: (routePath: string, fn: AsyncRouteHandler) => api.delete(routePath, wrapAsync(fn)),
  };

  // 1. /api/me
  route.get('/me', async (req: AuthenticatedRequest, res) => {
    const [imps, hists] = await Promise.all([fetchImportacoes(), fetchHistorico()]);
    const lastImp = imps[0];
    const lastHist = hists[0];
    const tImp = lastImp ? new Date(lastImp.criadoEm).getTime() : 0;
    const tHist = lastHist ? new Date(lastHist.criadoEm).getTime() : 0;
    const maxTime = Math.max(tImp, tHist);
    res.json({
      user: req.appUser,
      meta: {
        ultimaAtualizacao: maxTime > 0 ? new Date(maxTime).toISOString() : null,
        ultimaPlanilha: lastImp?.nomeArquivo ?? null,
      },
    });
  });

  // 2. /api/filtros
  route.get('/filtros', async (_req, res) => {
    const [cargasList, chapasList, pedidosIndex] = await Promise.all([
      fetchCargas(),
      fetchChapas(),
      fetchPedidosIndex(),
    ]);
    const clientesMap = new Map<string, string>();
    for (const p of pedidosIndex) {
      const label = formatClienteLabel(p.cliente, p.razaoSocial);
      if (!label) continue;
      const key = `${p.cliente.trim().toUpperCase()}::${p.razaoSocial.trim().toUpperCase()}`;
      if (!clientesMap.has(key)) {
        clientesMap.set(key, label);
      }
    }
    const clientes = Array.from(clientesMap.values())
      .sort((a, b) => a.localeCompare(b, 'pt-BR'))
      .slice(0, 2000);

    const options: FilterOptions = {
      anos: Array.from(new Set(cargasList.map((c) => c.ano).filter((a) => a > 0))).sort((a, b) => b - a),
      meses: Array.from(new Set(cargasList.map((c) => c.mes).filter(Boolean))).sort(),
      semanas: Array.from(new Set(cargasList.map((c) => c.semana).filter(Boolean))).sort(),
      motoristas: Array.from(new Set(cargasList.map((c) => c.motorista).filter(Boolean))).sort(),
      placas: Array.from(new Set(cargasList.map((c) => c.placa).filter(Boolean))).sort(),
      cargas: Array.from(new Set(cargasList.map((c) => c.codigoCarga).filter(Boolean)))
        .sort()
        .slice(0, 500),
      cidades: Array.from(new Set(cargasList.map((c) => c.cidadePrincipal).filter(Boolean))).sort(),
      ufs: Array.from(new Set(cargasList.map((c) => c.ufPrincipal).filter(Boolean))).sort(),
      clientes,
      chapasNomes: Array.from(
        new Set(chapasList.filter((ch) => ch.ativo).map((ch) => ch.nome).filter(Boolean)),
      ).sort(),
    };
    res.json(options);
  });

  // 3. /api/dashboard
  route.get('/dashboard', async (req, res) => {
    const filters = extractFilters(req.query);
    const [cargasList, lancs, clienteMatchedIds] = await Promise.all([
      fetchCargas(),
      fetchLancamentos(),
      fetchCargaIdsByCliente(filters.cliente),
    ]);
    const aggMap = buildChapasAggByCarga(lancs);
    const filtered = cargasList.filter((c) => matchesCargaFilters(c, filters, clienteMatchedIds));

    let totalCargas = 0;
    let totalPedidos = 0;
    let valorTotalCargas = 0;
    let cargasComChapas = 0;
    let cargasSemChapas = 0;
    let cargasPendentes = 0;
    let totalChapasUtilizados = 0;
    let valorTotalPagoChapas = 0;

    const monthMap = new Map<string, { mes: string; valorCargas: number; custoChapas: number; qtdCargas: number }>();
    const driverMap = new Map<string, { motorista: string; custoChapas: number; valorCargas: number; qtdCargas: number }>();
    const cityMap = new Map<string, { cidade: string; custoChapas: number; valorCargas: number; qtdCargas: number }>();

    for (const c of filtered) {
      const agg = aggMap.get(c.id);
      const vCarga = Number(c.valorTotal || 0);
      const qChapa = agg?.qtdChapas ?? 0;
      const vChapa = agg?.valorTotalChapas ?? 0;

      totalCargas++;
      totalPedidos += Number(c.qtdPedidos || 0);
      valorTotalCargas += vCarga;
      totalChapasUtilizados += qChapa;
      valorTotalPagoChapas += vChapa;

      if (c.conferenciaPendente) cargasPendentes++;
      else if (qChapa > 0) cargasComChapas++;
      else cargasSemChapas++;

      const mesKey = c.mes || 'SEM MÊS';
      const mEntry = monthMap.get(mesKey) ?? { mes: mesKey, valorCargas: 0, custoChapas: 0, qtdCargas: 0 };
      mEntry.valorCargas += vCarga;
      mEntry.custoChapas += vChapa;
      mEntry.qtdCargas += 1;
      monthMap.set(mesKey, mEntry);

      const drvKey = c.motorista || 'NÃO INFORMADO';
      const dEntry = driverMap.get(drvKey) ?? { motorista: drvKey, custoChapas: 0, valorCargas: 0, qtdCargas: 0 };
      dEntry.custoChapas += vChapa;
      dEntry.valorCargas += vCarga;
      dEntry.qtdCargas += 1;
      driverMap.set(drvKey, dEntry);

      const cityKey = c.cidadePrincipal
        ? `${c.cidadePrincipal}${c.ufPrincipal ? `/${c.ufPrincipal}` : ''}`
        : 'NÃO INFORMADA';
      const cEntry = cityMap.get(cityKey) ?? { cidade: cityKey, custoChapas: 0, valorCargas: 0, qtdCargas: 0 };
      cEntry.custoChapas += vChapa;
      cEntry.valorCargas += vCarga;
      cEntry.qtdCargas += 1;
      cityMap.set(cityKey, cEntry);
    }

    const MONTH_ORDER = [
      'JANEIRO', 'FEVEREIRO', 'MARÇO', 'MARCO', 'ABRIL', 'MAIO', 'JUNHO',
      'JULHO', 'AGOSTO', 'SETEMBRO', 'OUTUBRO', 'NOVEMBRO', 'DEZEMBRO',
    ];

    const porMes = Array.from(monthMap.values())
      .sort((a, b) => {
        const ia = MONTH_ORDER.indexOf(a.mes.toUpperCase());
        const ib = MONTH_ORDER.indexOf(b.mes.toUpperCase());
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        return a.mes.localeCompare(b.mes);
      })
      .map((m) => ({
        mes: m.mes,
        valorCargas: Math.round(m.valorCargas * 100) / 100,
        custoChapas: Math.round(m.custoChapas * 100) / 100,
        percentualCusto: m.valorCargas > 0 ? Math.round((m.custoChapas / m.valorCargas) * 10000) / 100 : 0,
        qtdCargas: m.qtdCargas,
      }));

    const porMotorista = Array.from(driverMap.values())
      .filter((d) => d.custoChapas > 0 || d.valorCargas > 0)
      .sort((a, b) => b.custoChapas - a.custoChapas || b.valorCargas - a.valorCargas)
      .slice(0, 10)
      .map((d) => ({
        motorista: d.motorista,
        custoChapas: Math.round(d.custoChapas * 100) / 100,
        valorCargas: Math.round(d.valorCargas * 100) / 100,
        percentualCusto: d.valorCargas > 0 ? Math.round((d.custoChapas / d.valorCargas) * 10000) / 100 : 0,
      }));

    const porCidade = Array.from(cityMap.values())
      .filter((c) => c.custoChapas > 0 || c.valorCargas > 0)
      .sort((a, b) => b.custoChapas - a.custoChapas || b.valorCargas - a.valorCargas)
      .slice(0, 10)
      .map((c) => ({
        cidade: c.cidade,
        custoChapas: Math.round(c.custoChapas * 100) / 100,
        valorCargas: Math.round(c.valorCargas * 100) / 100,
        percentualCusto: c.valorCargas > 0 ? Math.round((c.custoChapas / c.valorCargas) * 10000) / 100 : 0,
      }));

    res.json({
      kpis: {
        totalCargas,
        totalPedidos,
        valorTotalCargas: Math.round(valorTotalCargas * 100) / 100,
        cargasComChapas,
        cargasSemChapas,
        cargasPendentes,
        totalChapasUtilizados,
        valorTotalPagoChapas: Math.round(valorTotalPagoChapas * 100) / 100,
        percentualGeralCusto:
          valorTotalCargas > 0 ? Math.round((valorTotalPagoChapas / valorTotalCargas) * 10000) / 100 : 0,
      },
      charts: {
        porMes,
        porMotorista,
        porCidade,
        distribuicaoCargas: {
          comChapas: cargasComChapas,
          semChapas: cargasSemChapas,
          conferenciaPendente: cargasPendentes,
        },
      },
    });
  });

  // 4. /api/cargas
  route.get('/cargas', async (req, res) => {
    const filters = extractFilters(req.query);
    const search = String(req.query['search'] ?? '').trim().toLowerCase();
    const statusFilter = String(req.query['status'] ?? '');
    const sortBy = String(req.query['sortBy'] ?? '');
    const sortDir = req.query['sortDir'] === 'asc' ? 'asc' : 'desc';
    const exportAll = req.query['export'] === 'true';
    const page = Math.max(1, Number(req.query['page'] ?? 1));
    const limitNum = exportAll ? 25000 : Math.min(200, Math.max(1, Number(req.query['limit'] ?? 25)));

    const [cargasList, lancs, clienteMatchedIds, pedidosIndex] = await Promise.all([
      fetchCargas(),
      fetchLancamentos(),
      fetchCargaIdsByCliente(filters.cliente),
      search ? fetchPedidosIndex() : Promise.resolve([] as PedidoIndexItem[]),
    ]);
    const aggMap = buildChapasAggByCarga(lancs);

    let searchMatchedCargaIds: Set<number> | null = null;
    if (search) {
      searchMatchedCargaIds = new Set<number>();
      for (const p of pedidosIndex) {
        if (
          p.cliente.toLowerCase().includes(search) ||
          p.razaoSocial.toLowerCase().includes(search) ||
          p.cidade.toLowerCase().includes(search) ||
          p.nroOrdem.toLowerCase().includes(search)
        ) {
          searchMatchedCargaIds.add(p.cargaId);
        }
      }
    }

    const itemsAll: CargaResumo[] = [];
    for (const c of cargasList) {
      if (!matchesCargaFilters(c, filters, clienteMatchedIds)) continue;
      if (search) {
        const directMatch =
          c.codigoCarga.toLowerCase().includes(search) ||
          c.motorista.toLowerCase().includes(search) ||
          c.placa.toLowerCase().includes(search) ||
          c.cidadePrincipal.toLowerCase().includes(search) ||
          (searchMatchedCargaIds?.has(c.id) ?? false);
        if (!directMatch) continue;
      }
      const resumo = toCargaResumo(c, aggMap.get(c.id));
      if (statusFilter && resumo.status !== statusFilter) continue;
      itemsAll.push(resumo);
    }

    const mult = sortDir === 'asc' ? 1 : -1;
    itemsAll.sort((a, b) => {
      switch (sortBy) {
        case 'codigoCarga':
          return mult * a.codigoCarga.localeCompare(b.codigoCarga);
        case 'motorista':
          return mult * a.motorista.localeCompare(b.motorista);
        case 'qtdPedidos':
          return mult * (a.qtdPedidos - b.qtdPedidos);
        case 'totalVolumes':
          return mult * (a.totalVolumes - b.totalVolumes);
        case 'valorTotal':
          return mult * (a.valorTotal - b.valorTotal);
        case 'qtdChapas':
          return mult * (a.qtdChapas - b.qtdChapas);
        case 'valorTotalChapas':
          return mult * (a.valorTotalChapas - b.valorTotalChapas);
        case 'percentualChapas':
          return mult * (a.percentualChapas - b.percentualChapas);
        default:
          return b.id - a.id;
      }
    });

    let cargasComChapa = 0;
    let cargasSemChapa = 0;
    let cargasPendentes = 0;
    let totalPedidos = 0;
    let totalVolumes = 0;
    let valorTotalCargas = 0;
    let totalChapas = 0;
    let valorTotalChapas = 0;

    for (const it of itemsAll) {
      if (it.status === 'COM CHAPA') cargasComChapa++;
      else if (it.status === 'SEM CHAPA') cargasSemChapa++;
      else if (it.status === 'CONFERÊNCIA PENDENTE') cargasPendentes++;
      totalPedidos += it.qtdPedidos;
      totalVolumes += it.totalVolumes;
      valorTotalCargas += it.valorTotal;
      totalChapas += it.qtdChapas;
      valorTotalChapas += it.valorTotalChapas;
    }

    valorTotalCargas = Math.round(valorTotalCargas * 100) / 100;
    valorTotalChapas = Math.round(valorTotalChapas * 100) / 100;
    const total = itemsAll.length;
    const offset = exportAll ? 0 : (page - 1) * limitNum;

    res.json({
      items: itemsAll.slice(offset, offset + limitNum),
      resumo: {
        totalCargas: total,
        cargasComChapa,
        cargasSemChapa,
        cargasPendentes,
        totalPedidos,
        totalVolumes: Math.round(totalVolumes * 100) / 100,
        valorTotalCargas,
        totalChapas,
        valorTotalChapas,
        percentualGeral:
          valorTotalCargas > 0 ? Math.round((valorTotalChapas / valorTotalCargas) * 10000) / 100 : 0,
      },
      total,
      page,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    });
  });

  route.get('/cargas/:id', async (req, res) => {
    const cargaId = Number(req.params.id);
    if (!Number.isInteger(cargaId) || cargaId <= 0) {
      res.status(400).json({ error: 'ID de carga inválido.' });
      return;
    }
    const supabase = getSupabase();
    const cargaPromise: Promise<CargaDoc | null> =
      isCacheFresh('cargas') && serverCache.cargas
        ? Promise.resolve(serverCache.cargas.find((c) => c.id === cargaId) ?? null)
        : (async () => {
            const { data, error } = await supabase
              .from('cargas')
              .select('*')
              .eq('id', cargaId)
              .maybeSingle();
            if (error) handleSupabaseError(error, 'select carga by id');
            return data ? mapCargaRow(data as Record<string, unknown>) : null;
          })();

    const lancsPromise: Promise<LancamentoDoc[]> =
      isCacheFresh('lancamentos') && serverCache.lancamentos
        ? Promise.resolve(
            serverCache.lancamentos.filter((l) => l.cargaId === cargaId && !l.excluido),
          )
        : (async () => {
            const { data, error } = await supabase
              .from('lancamentos_chapas')
              .select('*')
              .eq('carga_id', cargaId)
              .eq('excluido', false);
            if (error) handleSupabaseError(error, 'select lancamentos by carga_id');
            return (data ?? []).map((r) => mapLancamentoRow(r as Record<string, unknown>));
          })();

    const [carga, pedidosRaw, lancsRaw, hists] = await Promise.all([
      cargaPromise,
      fetchPedidosByCargaId(cargaId),
      lancsPromise,
      fetchHistorico(),
    ]);

    if (!carga) {
      res.status(404).json({ error: 'Carga não encontrada.' });
      return;
    }

    const lancamentosCarga = [...lancsRaw].sort(
      (a, b) => b.dataServico.localeCompare(a.dataServico) || b.id - a.id,
    );
    const pedidosCarga = [...pedidosRaw].sort((a, b) => {
      const sa = Number(a.sequencia.replace(/\D/g, '')) || Number.MAX_SAFE_INTEGER;
      const sb = Number(b.sequencia.replace(/\D/g, '')) || Number.MAX_SAFE_INTEGER;
      return sa - sb || a.id - b.id;
    });
    const aggMap = buildChapasAggByCarga(lancamentosCarga);
    const historicoCarga = hists
      .filter(
        (h) =>
          (h.entidade === 'CARGA' && h.entidadeId === cargaId) ||
          (h.entidade === 'LANCAMENTO_CHAPA' &&
            (Number(h.dadosNovos?.['cargaId']) === cargaId ||
              Number(h.dadosAnteriores?.['cargaId']) === cargaId)),
      )
      .slice(0, 50);
    res.json({
      carga: toCargaResumo(carga, aggMap.get(cargaId)),
      pedidos: pedidosCarga,
      lancamentos: lancamentosCarga,
      historico: historicoCarga,
    });
  });

  route.patch('/cargas/:id', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);
    const cargaId = Number(req.params.id);
    const cargasList = await fetchCargas();
    const existing = cargasList.find((c) => c.id === cargaId);
    if (!existing) {
      res.status(404).json({ error: 'Carga não encontrada.' });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const updatePayload: Record<string, unknown> = { atualizado_em: new Date().toISOString() };
    if (typeof body['conferenciaPendente'] === 'boolean') {
      updatePayload['conferencia_pendente'] = body['conferenciaPendente'];
    }
    if (typeof body['observacoes'] === 'string') {
      updatePayload['observacoes'] = truncStr(body['observacoes'], 2000);
    }

    const { data, error } = await getSupabase()
      .from('cargas')
      .update(updatePayload)
      .eq('id', cargaId)
      .select('*')
      .single();
    if (error || !data) handleSupabaseError(error, 'update cargas');
    invalidateServerCache('cargas');

    const updated = mapCargaRow(data as Record<string, unknown>);
    await registrarHistorico({
      entidade: 'CARGA',
      entidadeId: cargaId,
      acao: typeof body['conferenciaPendente'] === 'boolean' ? 'CONFERENCIA' : 'EDICAO',
      descricao: `Atualização na carga ${existing.codigoCarga}`,
      dadosAnteriores: {
        conferenciaPendente: existing.conferenciaPendente,
        observacoes: existing.observacoes,
      },
      dadosNovos: {
        conferenciaPendente: updated.conferenciaPendente,
        observacoes: updated.observacoes,
      },
      user: currentUser,
    });

    res.json({ carga: updated });
  });

  // 5. /api/pedidos
  route.get('/pedidos', async (req, res) => {
    const filters = extractFilters(req.query);
    const search = String(req.query['search'] ?? '').trim();
    const entregueFilter = String(req.query['entregue'] ?? '').trim();
    const exportAll = req.query['export'] === 'true';
    const page = Math.max(1, Number(req.query['page'] ?? 1));
    const limitNum = exportAll ? 25000 : Math.min(200, Math.max(1, Number(req.query['limit'] ?? 30)));
    const offset = exportAll ? 0 : (page - 1) * limitNum;

    if (!exportAll && !(isCacheFresh('pedidos') && serverCache.pedidos)) {
      const cleanPostgrest = (v: string) => v.replace(/[,()%*]/g, ' ').trim();
      let query = getSupabase().from('pedidos').select('*', { count: 'exact' });
      if (filters.ano) query = query.eq('ano', Number(filters.ano));
      if (filters.mes) query = query.eq('mes', filters.mes);
      if (filters.semana) query = query.eq('semana', filters.semana);
      if (filters.motorista) query = query.eq('motorista', filters.motorista);
      if (filters.placa) query = query.eq('placa', filters.placa);
      if (filters.carga) query = query.eq('carga', filters.carga);
      if (filters.cidade) query = query.eq('cidade', filters.cidade);
      if (filters.uf) query = query.eq('uf', filters.uf);
      if (entregueFilter) {
        query = query.ilike('entregue', `%${cleanPostgrest(entregueFilter)}%`);
      }
      if (filters.cliente) {
        const cl = filters.cliente;
        if (cl.includes('—')) {
          const [codPart, ...rest] = cl.split('—');
          const codClean = cleanPostgrest(codPart ?? '');
          const razaoClean = cleanPostgrest(rest.join('—'));
          if (codClean && razaoClean) {
            query = query.ilike('cliente', `%${codClean}%`).ilike('razao_social', `%${razaoClean}%`);
          } else if (codClean) {
            query = query.ilike('cliente', `%${codClean}%`);
          }
        } else {
          const safeCl = cleanPostgrest(cl);
          if (safeCl) {
            query = query.or(`cliente.ilike.%${safeCl}%,razao_social.ilike.%${safeCl}%`);
          }
        }
      }
      if (search) {
        const safeS = cleanPostgrest(search);
        if (safeS) {
          query = query.or(
            `nro_ordem.ilike.%${safeS}%,cliente.ilike.%${safeS}%,razao_social.ilike.%${safeS}%,cidade.ilike.%${safeS}%,carga.ilike.%${safeS}%`,
          );
        }
      }
      const { data, count, error } = await query
        .order('id', { ascending: false })
        .range(offset, offset + limitNum - 1);
      if (error) handleSupabaseError(error, 'select pedidos paginated');
      const total = count ?? 0;
      res.json({
        items: (data ?? []).map((r) => mapPedidoRow(r as Record<string, unknown>)),
        total,
        page,
        limit: limitNum,
        totalPages: Math.max(1, Math.ceil(total / limitNum)),
      });
      return;
    }

    const searchLower = search.toLowerCase();
    const entregueLower = entregueFilter.toLowerCase();
    const pedidosList = await fetchPedidos();
    const filtered = pedidosList.filter((p) => {
      if (!matchesPedidoFilters(p, filters)) return false;
      if (entregueLower && !p.entregue.toLowerCase().includes(entregueLower)) return false;
      if (searchLower) {
        const hit =
          p.nroOrdem.toLowerCase().includes(searchLower) ||
          p.cliente.toLowerCase().includes(searchLower) ||
          p.razaoSocial.toLowerCase().includes(searchLower) ||
          p.cidade.toLowerCase().includes(searchLower) ||
          p.carga.toLowerCase().includes(searchLower);
        if (!hit) return false;
      }
      return true;
    });
    filtered.sort((a, b) => b.id - a.id);

    const total = filtered.length;
    res.json({
      items: filtered.slice(offset, offset + limitNum),
      total,
      page,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    });
  });

  route.get('/pedidos/:id', async (req, res) => {
    const pedidoId = Number(req.params.id);
    if (!Number.isInteger(pedidoId) || pedidoId <= 0) {
      res.status(400).json({ error: 'ID de pedido inválido.' });
      return;
    }
    const supabase = getSupabase();
    let pedido: PedidoDoc | null =
      isCacheFresh('pedidos') && serverCache.pedidos
        ? serverCache.pedidos.find((p) => p.id === pedidoId) ?? null
        : null;
    if (!pedido) {
      const { data, error } = await supabase
        .from('pedidos')
        .select('*')
        .eq('id', pedidoId)
        .maybeSingle();
      if (error) handleSupabaseError(error, 'select pedido by id');
      if (data) pedido = mapPedidoRow(data as Record<string, unknown>);
    }
    if (!pedido) {
      res.status(404).json({ error: 'Pedido não encontrado.' });
      return;
    }

    const cargaPromise: Promise<CargaDoc | null> =
      isCacheFresh('cargas') && serverCache.cargas
        ? Promise.resolve(serverCache.cargas.find((c) => c.id === pedido.cargaId) ?? null)
        : (async () => {
            const { data, error } = await supabase
              .from('cargas')
              .select('*')
              .eq('id', pedido.cargaId)
              .maybeSingle();
            if (error) handleSupabaseError(error, 'select carga for pedido');
            return data ? mapCargaRow(data as Record<string, unknown>) : null;
          })();

    const lancsPromise: Promise<LancamentoDoc[]> =
      isCacheFresh('lancamentos') && serverCache.lancamentos
        ? Promise.resolve(
            serverCache.lancamentos.filter((l) => l.cargaId === pedido.cargaId && !l.excluido),
          )
        : (async () => {
            const { data, error } = await supabase
              .from('lancamentos_chapas')
              .select('*')
              .eq('carga_id', pedido.cargaId)
              .eq('excluido', false);
            if (error) handleSupabaseError(error, 'select lancamentos for pedido');
            return (data ?? []).map((r) => mapLancamentoRow(r as Record<string, unknown>));
          })();

    const [carga, lancsCarga] = await Promise.all([cargaPromise, lancsPromise]);
    const aggMap = buildChapasAggByCarga(lancsCarga);
    res.json({
      pedido,
      cargaResumo: carga ? toCargaResumo(carga, aggMap.get(carga.id)) : null,
      lancamentosCarga: lancsCarga,
    });
  });

  // 6. /api/chapas
  route.get('/chapas', async (_req, res) => {
    const list = await fetchChapas();
    res.json({ items: list });
  });

  route.post('/chapas', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const nome = truncStr(String(body['nome'] ?? '').trim().toUpperCase(), 160);
    if (!nome) {
      res.status(400).json({ error: 'O nome do chapa é obrigatório.' });
      return;
    }
    const valorPadrao = Math.round(Math.max(0, Number(body['valorPadrao'] ?? 0) || 0) * 100) / 100;
    const { data, error } = await getSupabase()
      .from('chapas')
      .insert({
        nome,
        apelido: truncStr(String(body['apelido'] ?? '').trim(), 100),
        telefone: truncStr(String(body['telefone'] ?? '').trim(), 60),
        documento: truncStr(String(body['documento'] ?? '').trim(), 60),
        cidade: truncStr(String(body['cidade'] ?? '').trim().toUpperCase(), 120),
        valor_padrao: valorPadrao,
        observacao: truncStr(String(body['observacao'] ?? '').trim(), 1000),
        ativo: true,
      })
      .select('*')
      .single();
    if (error || !data) handleSupabaseError(error, 'insert chapas');
    invalidateServerCache('chapas');

    const newChapa = mapChapaRow(data as Record<string, unknown>);
    await registrarHistorico({
      entidade: 'CHAPA',
      entidadeId: newChapa.id,
      acao: 'CRIACAO',
      descricao: `Cadastro de chapa: ${newChapa.nome}`,
      dadosNovos: newChapa as unknown as Record<string, unknown>,
      user: currentUser,
    });
    res.status(201).json({ chapa: newChapa });
  });

  route.patch('/chapas/:id', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);
    const chapaId = Number(req.params.id);
    const chapasList = await fetchChapas();
    const existing = chapasList.find((c) => c.id === chapaId);
    if (!existing) {
      res.status(404).json({ error: 'Chapa não encontrado.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const valorPadrao =
      body['valorPadrao'] !== undefined
        ? Math.round(Math.max(0, Number(body['valorPadrao']) || 0) * 100) / 100
        : existing.valorPadrao;
    const updates = {
      nome:
        typeof body['nome'] === 'string' && body['nome'].trim()
          ? truncStr(body['nome'].trim().toUpperCase(), 160)
          : existing.nome,
      apelido:
        typeof body['apelido'] === 'string' ? truncStr(body['apelido'].trim(), 100) : existing.apelido,
      telefone:
        typeof body['telefone'] === 'string' ? truncStr(body['telefone'].trim(), 60) : existing.telefone,
      documento:
        typeof body['documento'] === 'string' ? truncStr(body['documento'].trim(), 60) : existing.documento,
      cidade:
        typeof body['cidade'] === 'string'
          ? truncStr(body['cidade'].trim().toUpperCase(), 120)
          : existing.cidade,
      valor_padrao: valorPadrao,
      observacao:
        typeof body['observacao'] === 'string'
          ? truncStr(body['observacao'].trim(), 1000)
          : existing.observacao,
      ativo: typeof body['ativo'] === 'boolean' ? body['ativo'] : existing.ativo,
      atualizado_em: new Date().toISOString(),
    };
    const { data, error } = await getSupabase()
      .from('chapas')
      .update(updates)
      .eq('id', chapaId)
      .select('*')
      .single();
    if (error || !data) handleSupabaseError(error, 'update chapas');
    invalidateServerCache('chapas');

    const updated = mapChapaRow(data as Record<string, unknown>);
    await registrarHistorico({
      entidade: 'CHAPA',
      entidadeId: chapaId,
      acao: 'EDICAO',
      descricao: `Edição de chapa cadastrado: ${updated.nome}`,
      dadosAnteriores: existing as unknown as Record<string, unknown>,
      dadosNovos: updated as unknown as Record<string, unknown>,
      user: currentUser,
    });
    res.json({ chapa: updated });
  });

  route.delete('/chapas/:id', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);
    const chapaId = Number(req.params.id);
    const chapasList = await fetchChapas();
    const existing = chapasList.find((c) => c.id === chapaId);
    if (!existing) {
      res.status(404).json({ error: 'Chapa não encontrado.' });
      return;
    }
    const { error } = await getSupabase()
      .from('chapas')
      .update({ ativo: false, atualizado_em: new Date().toISOString() })
      .eq('id', chapaId);
    if (error) handleSupabaseError(error, 'delete chapas');
    invalidateServerCache('chapas');

    await registrarHistorico({
      entidade: 'CHAPA',
      entidadeId: chapaId,
      acao: 'EXCLUSAO',
      descricao: `Chapa desativado do cadastro: ${existing.nome}`,
      dadosAnteriores: existing as unknown as Record<string, unknown>,
      dadosNovos: { ...existing, ativo: false } as unknown as Record<string, unknown>,
      user: currentUser,
    });
    res.json({ ok: true });
  });

  // 7. /api/lancamentos
  route.get('/lancamentos', async (req, res) => {
    const filters = extractFilters(req.query);
    const nomeChapaFilter = String(req.query['nomeChapa'] ?? '').trim().toLowerCase();
    const dataInicio = String(req.query['dataInicio'] ?? '');
    const dataFim = String(req.query['dataFim'] ?? '');
    const exportAll = req.query['export'] === 'true';
    const page = Math.max(1, Number(req.query['page'] ?? 1));
    const limitNum = exportAll ? 25000 : Math.min(200, Math.max(1, Number(req.query['limit'] ?? 30)));

    const [lancs, cargasList, clienteMatchedIds] = await Promise.all([
      fetchLancamentos(),
      fetchCargas(),
      fetchCargaIdsByCliente(filters.cliente),
    ]);
    const cargaById = new Map(cargasList.map((c) => [c.id, c]));

    const joined: LancamentoChapaDTO[] = [];
    for (const l of lancs) {
      if (l.excluido) continue;
      const c = cargaById.get(l.cargaId);
      if (!c || !matchesCargaFilters(c, filters, clienteMatchedIds)) continue;
      if (nomeChapaFilter && !l.nomeChapa.toLowerCase().includes(nomeChapaFilter)) continue;
      if (dataInicio && l.dataServico < dataInicio) continue;
      if (dataFim && l.dataServico > dataFim) continue;

      const valorCarga = Number(c.valorTotal || 0);
      joined.push({
        id: l.id,
        cargaId: l.cargaId,
        codigoCarga: c.codigoCarga,
        motorista: c.motorista,
        placa: c.placa,
        cidadePrincipal: c.cidadePrincipal,
        ufPrincipal: c.ufPrincipal,
        mes: c.mes,
        semana: c.semana,
        valorCarga,
        percentualCarga: valorCarga > 0 ? Math.round((l.valorTotal / valorCarga) * 10000) / 100 : 0,
        chapaId: l.chapaId,
        tipoChapa: l.tipoChapa,
        nomeChapa: l.nomeChapa,
        quantidade: l.quantidade,
        valorIndividual: l.valorIndividual,
        valorTotal: l.valorTotal,
        dataServico: l.dataServico,
        observacao: l.observacao,
        responsavel: l.responsavel,
        criadoEm: l.criadoEm,
        atualizadoEm: l.atualizadoEm,
      });
    }

    joined.sort((a, b) => b.dataServico.localeCompare(a.dataServico) || b.id - a.id);

    const resumoMap = new Map<
      string,
      { nomeChapa: string; qtdServicos: number; totalChapas: number; totalRecebido: number; cargasSet: Set<number> }
    >();
    for (const it of joined) {
      const cur = resumoMap.get(it.nomeChapa) ?? {
        nomeChapa: it.nomeChapa,
        qtdServicos: 0,
        totalChapas: 0,
        totalRecebido: 0,
        cargasSet: new Set<number>(),
      };
      cur.qtdServicos++;
      cur.totalChapas += it.quantidade;
      cur.totalRecebido += it.valorTotal;
      cur.cargasSet.add(it.cargaId);
      resumoMap.set(it.nomeChapa, cur);
    }

    const resumoPorChapa = Array.from(resumoMap.values())
      .map((r) => ({
        nomeChapa: r.nomeChapa,
        qtdServicos: r.qtdServicos,
        totalChapas: r.totalChapas,
        totalRecebido: Math.round(r.totalRecebido * 100) / 100,
        qtdCargas: r.cargasSet.size,
        mediaPorServico: r.qtdServicos > 0 ? Math.round((r.totalRecebido / r.qtdServicos) * 100) / 100 : 0,
      }))
      .sort((a, b) => b.totalRecebido - a.totalRecebido);

    const total = joined.length;
    const offset = exportAll ? 0 : (page - 1) * limitNum;
    res.json({
      items: joined.slice(offset, offset + limitNum),
      resumoPorChapa,
      total,
      page,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    });
  });

  route.post('/lancamentos', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const cargaId = Number(body['cargaId']);
    if (!Number.isInteger(cargaId) || cargaId <= 0) {
      res.status(400).json({ error: 'Carga inválida.' });
      return;
    }
    const cargasList = await fetchCargas();
    const carga = cargasList.find((c) => c.id === cargaId);
    if (!carga) {
      res.status(404).json({ error: 'Carga não encontrada.' });
      return;
    }

    let tipoChapa: 'CADASTRADO' | 'EVENTUAL' =
      body['tipoChapa'] === 'EVENTUAL' ? 'EVENTUAL' : 'CADASTRADO';
    let chapaId: number | null = body['chapaId'] ? Number(body['chapaId']) : null;
    let nomeChapa = truncStr(String(body['nomeChapa'] ?? '').trim().toUpperCase(), 160);

    if (tipoChapa === 'CADASTRADO' && chapaId) {
      const chapasList = await fetchChapas();
      const ch = chapasList.find((item) => item.id === chapaId);
      if (ch) nomeChapa = ch.nome;
    } else {
      tipoChapa = 'EVENTUAL';
      chapaId = null;
    }
    if (!nomeChapa) {
      res.status(400).json({ error: 'Informe o nome do chapa.' });
      return;
    }

    const quantidade = Math.min(1000, Math.max(1, Math.trunc(Number(body['quantidade'] ?? 1) || 1)));
    const valorIndividual = Math.round(Math.max(0, Number(body['valorIndividual'] ?? 0) || 0) * 100) / 100;
    const valorTotal = Math.round(quantidade * valorIndividual * 100) / 100;
    const dataServico = truncStr(
      String(body['dataServico'] ?? '').trim() || new Date().toISOString().slice(0, 10),
      20,
    );
    const observacao = truncStr(String(body['observacao'] ?? '').trim(), 1000);
    const responsavel = truncStr(
      String(body['responsavel'] ?? '').trim() || currentUser.nome,
      160,
    );

    const { data, error } = await getSupabase()
      .from('lancamentos_chapas')
      .insert({
        carga_id: cargaId,
        chapa_id: chapaId,
        tipo_chapa: tipoChapa,
        nome_chapa: nomeChapa,
        quantidade,
        valor_individual: valorIndividual,
        valor_total: valorTotal,
        data_servico: dataServico,
        observacao,
        responsavel,
        usuario_id: currentUser.id,
        excluido: false,
      })
      .select('*')
      .single();
    if (error || !data) handleSupabaseError(error, 'insert lancamentos_chapas');
    invalidateServerCache('lancamentos');

    const newLanc = mapLancamentoRow(data as Record<string, unknown>);
    await registrarHistorico({
      entidade: 'LANCAMENTO_CHAPA',
      entidadeId: newLanc.id,
      acao: 'CRIACAO',
      descricao: `Lançamento de ${quantidade}x chapa "${nomeChapa}" (${valorTotal.toFixed(2)}) na carga ${carga.codigoCarga}`,
      dadosNovos: newLanc as unknown as Record<string, unknown>,
      user: currentUser,
    });
    res.status(201).json({ lancamento: newLanc });
  });

  route.patch('/lancamentos/:id', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);
    const lancId = Number(req.params.id);
    const lancs = await fetchLancamentos();
    const existing = lancs.find((l) => l.id === lancId && !l.excluido);
    if (!existing) {
      res.status(404).json({ error: 'Lançamento não encontrado.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const tipoChapa: 'CADASTRADO' | 'EVENTUAL' =
      body['tipoChapa'] === 'EVENTUAL'
        ? 'EVENTUAL'
        : body['tipoChapa'] === 'CADASTRADO'
          ? 'CADASTRADO'
          : existing.tipoChapa;
    let chapaId =
      body['chapaId'] !== undefined
        ? body['chapaId']
          ? Number(body['chapaId'])
          : null
        : existing.chapaId;
    const nomeChapa =
      typeof body['nomeChapa'] === 'string' && body['nomeChapa'].trim()
        ? truncStr(body['nomeChapa'].trim().toUpperCase(), 160)
        : existing.nomeChapa;
    if (tipoChapa === 'EVENTUAL') chapaId = null;

    const quantidade =
      body['quantidade'] !== undefined
        ? Math.min(1000, Math.max(1, Math.trunc(Number(body['quantidade']) || 1)))
        : existing.quantidade;
    const valorIndividual =
      body['valorIndividual'] !== undefined
        ? Math.round(Math.max(0, Number(body['valorIndividual']) || 0) * 100) / 100
        : existing.valorIndividual;
    const valorTotal = Math.round(quantidade * valorIndividual * 100) / 100;

    const { data, error } = await getSupabase()
      .from('lancamentos_chapas')
      .update({
        carga_id: body['cargaId'] ? Number(body['cargaId']) : existing.cargaId,
        chapa_id: chapaId,
        tipo_chapa: tipoChapa,
        nome_chapa: nomeChapa,
        quantidade,
        valor_individual: valorIndividual,
        valor_total: valorTotal,
        data_servico:
          typeof body['dataServico'] === 'string' && body['dataServico'].trim()
            ? truncStr(body['dataServico'].trim(), 20)
            : existing.dataServico,
        observacao:
          typeof body['observacao'] === 'string'
            ? truncStr(body['observacao'].trim(), 1000)
            : existing.observacao,
        responsavel:
          typeof body['responsavel'] === 'string' && body['responsavel'].trim()
            ? truncStr(body['responsavel'].trim(), 160)
            : existing.responsavel,
        atualizado_em: new Date().toISOString(),
      })
      .eq('id', lancId)
      .select('*')
      .single();
    if (error || !data) handleSupabaseError(error, 'update lancamentos_chapas');
    invalidateServerCache('lancamentos');

    const updated = mapLancamentoRow(data as Record<string, unknown>);
    await registrarHistorico({
      entidade: 'LANCAMENTO_CHAPA',
      entidadeId: lancId,
      acao: 'EDICAO',
      descricao: `Edição do lançamento de chapa "${updated.nomeChapa}" (R$ ${updated.valorTotal.toFixed(2)})`,
      dadosAnteriores: existing as unknown as Record<string, unknown>,
      dadosNovos: updated as unknown as Record<string, unknown>,
      user: currentUser,
    });
    res.json({ lancamento: updated });
  });

  route.delete('/lancamentos/:id', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);
    const lancId = Number(req.params.id);
    const lancs = await fetchLancamentos();
    const existing = lancs.find((l) => l.id === lancId && !l.excluido);
    if (!existing) {
      res.status(404).json({ error: 'Lançamento não encontrado.' });
      return;
    }
    const { error } = await getSupabase()
      .from('lancamentos_chapas')
      .update({ excluido: true, atualizado_em: new Date().toISOString() })
      .eq('id', lancId);
    if (error) handleSupabaseError(error, 'delete lancamentos_chapas');
    invalidateServerCache('lancamentos');

    await registrarHistorico({
      entidade: 'LANCAMENTO_CHAPA',
      entidadeId: lancId,
      acao: 'EXCLUSAO',
      descricao: `Exclusão lógica do lançamento de chapa "${existing.nomeChapa}" (R$ ${existing.valorTotal.toFixed(2)})`,
      dadosAnteriores: existing as unknown as Record<string, unknown>,
      dadosNovos: { ...existing, excluido: true } as unknown as Record<string, unknown>,
      user: currentUser,
    });
    res.json({ ok: true });
  });

  // 8. /api/importacoes
  route.get('/importacoes', async (_req, res) => {
    const items = await fetchImportacoes();
    res.json({ items });
  });

  route.post('/importacoes/preview-lote', async (req: AuthenticatedRequest, res) => {
    requireWriteRole(req.appUser!);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rows = Array.isArray(body['rows']) ? (body['rows'] as Partial<PedidoExcelRow>[]) : [];
    const offsetLinha = Number(body['offsetLinha'] ?? 2);
    const includeTotalAtivos = Boolean(body['includeTotalAtivos']);

    const prepared = prepareRows(rows, offsetLinha);
    const { pedidoHashByKey, cargaKeysSet, totalAtivosDb } = await lookupPreviewBatchState(
      prepared.validRows.map((r) => r.chaveUnica),
      prepared.validRows.map((r) => r.chaveCarga),
      includeTotalAtivos,
    );

    let inseridos = 0;
    let atualizados = 0;
    let semAlteracao = 0;
    const novasCargasKeys = new Set<string>();
    const existingCargasKeys = new Set<string>();
    const amostra: ImportPreviewItem[] = [...prepared.previewInvalid];

    for (const r of prepared.validRows) {
      if (cargaKeysSet.has(r.chaveCarga)) existingCargasKeys.add(r.chaveCarga);
      else novasCargasKeys.add(r.chaveCarga);

      const prevHash = pedidoHashByKey.get(r.chaveUnica);
      let status: ImportPreviewItem['status'];
      if (!prevHash) {
        status = 'NOVO';
        inseridos++;
      } else if (prevHash !== r.hashConteudo) {
        status = 'ATUALIZADO';
        atualizados++;
      } else {
        status = 'SEM_ALTERACAO';
        semAlteracao++;
      }

      if (amostra.length < 40) {
        amostra.push({
          linha: r.linha,
          chaveUnica: r.chaveUnica,
          chaveCarga: r.chaveCarga,
          status,
          dados: r.dados,
        });
      }
    }

    res.json({
      inseridos,
      atualizados,
      semAlteracao,
      inconsistencias: prepared.detalhesInconsistencias.length,
      detalhesInconsistencias: prepared.detalhesInconsistencias.slice(0, 100),
      amostra,
      novasCargasKeys: Array.from(novasCargasKeys),
      existingCargasKeys: Array.from(existingCargasKeys),
      ...(totalAtivosDb !== undefined ? { totalAtivosDb } : {}),
    });
  });

  route.post('/importacoes/iniciar', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const importacaoId = (++importSessionCounter) * 100 + Math.floor(Math.random() * 100);
    const nomeArquivo = String(body['nomeArquivo'] ?? 'planilha.xlsx');
    const totalLinhas = Number(body['totalLinhas'] ?? 0);
    const totalBatches = Number(body['totalBatches'] ?? 0);

    pendingImportSessions.set(importacaoId, {
      userId: currentUser.id,
      nomeArquivo,
      totalLinhas,
      batches: new Map(),
    });

    if (process.env.VERCEL) {
      const supabase = getSupabase();
      const { error } = await supabase
        .from('configuracoes')
        .upsert(
          {
            chave: `__tmp_imp_${importacaoId}_meta`,
            valor: JSON.stringify({
              userId: currentUser.id,
              nomeArquivo,
              totalLinhas,
              totalBatches: Number.isFinite(totalBatches) && totalBatches > 0 ? totalBatches : 0,
            }),
            atualizado_em: new Date().toISOString(),
          },
          { onConflict: 'chave' },
        );
      if (error) handleSupabaseError(error, 'init temp import session');

      // Limpeza leve de sessões temporárias antigas (>2h), sem ler coluna valor
      try {
        const cutoff = Date.now() - 2 * 60 * 60 * 1000;
        const { data: oldMetaRows } = await supabase
          .from('configuracoes')
          .select('chave,atualizado_em')
          .like('chave', '__tmp_imp_%')
          .limit(2000);
        const expiredKeys = (oldMetaRows ?? [])
          .filter((r) => {
            const ts = Date.parse(String((r as Record<string, unknown>)['atualizado_em'] ?? ''));
            return Number.isFinite(ts) && ts < cutoff;
          })
          .map((r) => String((r as Record<string, unknown>)['chave'] ?? ''))
          .filter(Boolean);
        for (let i = 0; i < expiredKeys.length; i += 25) {
          await supabase.from('configuracoes').delete().in('chave', expiredKeys.slice(i, i + 25));
        }
      } catch {
        // non-blocking cleanup
      }
    }

    res.json({ importacaoId });
  });

  route.post('/importacoes/lote', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const importacaoId = Number(body['importacaoId']);
    const loteIndex = Number(body['loteIndex'] ?? 0);
    if (!Number.isFinite(importacaoId) || importacaoId <= 0 || !Array.isArray(body['rows'])) {
      res.status(400).json({ error: 'Dados de lote inválidos.' });
      return;
    }

    const rows = body['rows'] as Partial<PedidoExcelRow>[];
    const session = pendingImportSessions.get(importacaoId);
    if (session) {
      if (session.userId !== currentUser.id) {
        res.status(403).json({ error: 'Sessão de importação pertence a outro usuário.' });
        return;
      }
      session.batches.set(loteIndex, rows);
    }

    if (process.env.VERCEL || !session) {
      const supabase = getSupabase();
      if (!session) {
        const { data: metaRow, error: metaErr } = await supabase
          .from('configuracoes')
          .select('valor')
          .eq('chave', `__tmp_imp_${importacaoId}_meta`)
          .maybeSingle();
        if (metaErr) handleSupabaseError(metaErr, 'read temp import meta');
        if (!metaRow) {
          res.status(400).json({ error: 'Sessão de importação inválida ou expirada.' });
          return;
        }
        const meta = JSON.parse(String((metaRow as Record<string, unknown>)['valor'] ?? '{}')) as {
          userId?: number;
        };
        if (meta.userId !== currentUser.id) {
          res.status(403).json({ error: 'Sessão de importação pertence a outro usuário.' });
          return;
        }
      }
      const { error: batchErr } = await supabase
        .from('configuracoes')
        .upsert(
          {
            chave: `__tmp_imp_${importacaoId}_b_${String(loteIndex).padStart(5, '0')}`,
            valor: JSON.stringify(rows),
            atualizado_em: new Date().toISOString(),
          },
          { onConflict: 'chave' },
        );
      if (batchErr) handleSupabaseError(batchErr, 'save temp import batch');
    }

    res.json({ ok: true });
  });

  route.post('/importacoes/finalizar', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const importacaoId = Number(body['importacaoId']);
    const bodyTotalBatches = Number(body['totalBatches'] ?? 0);
    if (!Number.isFinite(importacaoId) || importacaoId <= 0) {
      res.status(400).json({ error: 'Sessão de importação inválida.' });
      return;
    }

    const session = pendingImportSessions.get(importacaoId);
    const supabase = getSupabase();
    const metaKey = `__tmp_imp_${importacaoId}_meta`;
    let batchKeysToCleanup: string[] = [];

    try {
      let nomeArquivo = session?.nomeArquivo ?? 'planilha.xlsx';
      let allRows: Partial<PedidoExcelRow>[] = [];

      if (session && !process.env.VERCEL) {
        if (session.userId !== currentUser.id) {
          res.status(403).json({ error: 'Sessão de importação pertence a outro usuário.' });
          return;
        }
        const sortedIndices = Array.from(session.batches.keys()).sort((a, b) => a - b);
        for (const idx of sortedIndices) {
          allRows.push(...(session.batches.get(idx) ?? []));
        }
      } else {
        const { data: metaRow, error: metaErr } = await supabase
          .from('configuracoes')
          .select('valor')
          .eq('chave', metaKey)
          .maybeSingle();
        if (metaErr) handleSupabaseError(metaErr, 'load temp import meta');

        if (metaRow) {
          const meta = JSON.parse(String((metaRow as Record<string, unknown>)['valor'] ?? '{}')) as {
            userId?: number;
            nomeArquivo?: string;
            totalBatches?: number;
          };
          if (meta.userId !== currentUser.id) {
            res.status(403).json({ error: 'Sessão de importação pertence a outro usuário.' });
            return;
          }
          if (meta.nomeArquivo) nomeArquivo = meta.nomeArquivo;

          const resolvedTotalBatches =
            Number.isFinite(bodyTotalBatches) && bodyTotalBatches > 0
              ? bodyTotalBatches
              : Number(meta.totalBatches ?? 0);

          let batchKeys: string[] = [];
          if (Number.isFinite(resolvedTotalBatches) && resolvedTotalBatches > 0) {
            batchKeys = Array.from(
              { length: resolvedTotalBatches },
              (_, i) => `__tmp_imp_${importacaoId}_b_${String(i).padStart(5, '0')}`,
            );
          } else {
            const { data: keyRows, error: keyErr } = await supabase
              .from('configuracoes')
              .select('chave')
              .like('chave', `__tmp_imp_${importacaoId}_b_%`)
              .order('chave', { ascending: true });
            if (keyErr) handleSupabaseError(keyErr, 'list temp import batches');
            batchKeys = (keyRows ?? [])
              .map((r) => String((r as Record<string, unknown>)['chave'] ?? ''))
              .filter(Boolean);
          }

          batchKeysToCleanup = batchKeys;

          // Busca lotes em pequenos grupos por PRIMARY KEY (4 chaves por query, 4 em paralelo)
          const keyGroups: string[][] = [];
          for (let i = 0; i < batchKeys.length; i += 4) {
            keyGroups.push(batchKeys.slice(i, i + 4));
          }

          const batchPayloads = new Map<string, string>();
          await runWithConcurrency(keyGroups, 4, async (group) => {
            const { data: rowsData, error: batchReadErr } = await supabase
              .from('configuracoes')
              .select('chave,valor')
              .in('chave', group);
            if (batchReadErr) handleSupabaseError(batchReadErr, 'load temp import batches');
            for (const r of rowsData ?? []) {
              const rec = r as Record<string, unknown>;
              batchPayloads.set(String(rec['chave'] ?? ''), String(rec['valor'] ?? ''));
            }
          });

          for (const k of batchKeys) {
            const raw = batchPayloads.get(k);
            if (!raw) continue;
            batchPayloads.delete(k);
            const parsedBatch = JSON.parse(raw) as Partial<PedidoExcelRow>[];
            allRows.push(...parsedBatch);
          }
        } else if (session && session.userId === currentUser.id) {
          const sortedIndices = Array.from(session.batches.keys()).sort((a, b) => a - b);
          for (const idx of sortedIndices) {
            allRows.push(...(session.batches.get(idx) ?? []));
          }
        } else {
          res.status(400).json({ error: 'Sessão de importação inválida ou já processada.' });
          return;
        }
      }

      const importacao = await confirmarImportacaoSupabase({
        nomeArquivo,
        rows: allRows,
        marcarAusentes: body['marcarAusentes'] !== false,
        user: currentUser,
      });
      res.json({ importacao });
    } finally {
      pendingImportSessions.delete(importacaoId);
      if (process.env.VERCEL) {
        const allDeleteKeys = [metaKey, ...batchKeysToCleanup];
        const deleteChunks: string[][] = [];
        for (let i = 0; i < allDeleteKeys.length; i += 20) {
          deleteChunks.push(allDeleteKeys.slice(i, i + 20));
        }
        await runWithConcurrency(deleteChunks, 4, async (chunk) => {
          await supabase.from('configuracoes').delete().in('chave', chunk);
        });
      }
    }
  });

  route.post('/importacoes/confirmar', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rows = Array.isArray(body['rows']) ? (body['rows'] as Partial<PedidoExcelRow>[]) : [];
    if (rows.length === 0) {
      res.status(400).json({ error: 'Nenhum registro informado para importação.' });
      return;
    }
    const importacao = await confirmarImportacaoSupabase({
      nomeArquivo: String(body['nomeArquivo'] ?? 'planilha.xlsx'),
      rows,
      marcarAusentes: body['marcarAusentes'] !== false,
      user: currentUser,
    });
    res.json({ importacao });
  });

  // 9. /api/relatorios
  route.get('/relatorios', async (req, res) => {
    const filters = extractFilters(req.query);
    const [cargasList, lancs, clienteMatchedIds, pedidosIndex] = await Promise.all([
      fetchCargas(),
      fetchLancamentos(),
      fetchCargaIdsByCliente(filters.cliente),
      fetchPedidosIndex(),
    ]);
    const aggMap = buildChapasAggByCarga(lancs);
    const filtered = cargasList.filter((c) => matchesCargaFilters(c, filters, clienteMatchedIds));
    const filteredCargaIds = new Set(filtered.map((c) => c.id));

    const cargasComCustos = filtered.map((c) => {
      const agg = aggMap.get(c.id);
      return {
        ...c,
        qtdChapas: agg?.qtdChapas ?? 0,
        valorChapas: agg?.valorTotalChapas ?? 0,
      };
    });

    type AggBucket = {
      chave: string;
      qtdCargas: number;
      cargasComChapa: number;
      qtdChapas: number;
      valorCargas: number;
      custoChapas: number;
    };
    const aggBy = (extractor: (r: (typeof cargasComCustos)[number]) => string) => {
      const map = new Map<string, AggBucket>();
      for (const r of cargasComCustos) {
        const chave = extractor(r) || 'NÃO INFORMADO';
        const cur = map.get(chave) ?? {
          chave,
          qtdCargas: 0,
          cargasComChapa: 0,
          qtdChapas: 0,
          valorCargas: 0,
          custoChapas: 0,
        };
        const vc = Number(r.valorTotal || 0);
        const vch = Number(r.valorChapas || 0);
        const qch = Number(r.qtdChapas || 0);
        cur.qtdCargas += 1;
        if (qch > 0) cur.cargasComChapa += 1;
        cur.qtdChapas += qch;
        cur.valorCargas += vc;
        cur.custoChapas += vch;
        map.set(chave, cur);
      }
      return Array.from(map.values()).map((b) => ({
        ...b,
        valorCargas: Math.round(b.valorCargas * 100) / 100,
        custoChapas: Math.round(b.custoChapas * 100) / 100,
        percentual: b.valorCargas > 0 ? Math.round((b.custoChapas / b.valorCargas) * 10000) / 100 : 0,
      }));
    };

    const porMes = aggBy((r) => r.mes || 'SEM MÊS');
    const porMotorista = aggBy((r) => r.motorista || 'SEM MOTORISTA').sort(
      (a, b) => b.custoChapas - a.custoChapas,
    );
    const porPlaca = aggBy((r) => r.placa || 'SEM PLACA').sort(
      (a, b) => b.custoChapas - a.custoChapas,
    );
    const porCidade = aggBy((r) =>
      r.cidadePrincipal ? `${r.cidadePrincipal}${r.ufPrincipal ? `/${r.ufPrincipal}` : ''}` : 'SEM CIDADE',
    ).sort((a, b) => b.custoChapas - a.custoChapas);

    const porCarga = cargasComCustos
      .map((r) => {
        const valorCargas = Number(r.valorTotal || 0);
        const custoChapas = Number(r.valorChapas || 0);
        return {
          id: r.id,
          codigoCarga: r.codigoCarga,
          ano: r.ano,
          mes: r.mes,
          semana: r.semana,
          motorista: r.motorista,
          placa: r.placa,
          cidade: r.cidadePrincipal,
          uf: r.ufPrincipal,
          qtdPedidos: r.qtdPedidos,
          qtdChapas: Number(r.qtdChapas || 0),
          valorCargas: Math.round(valorCargas * 100) / 100,
          custoChapas: Math.round(custoChapas * 100) / 100,
          percentual: valorCargas > 0 ? Math.round((custoChapas / valorCargas) * 10000) / 100 : 0,
          valorAposChapas: Math.round((valorCargas - custoChapas) * 100) / 100,
        };
      })
      .sort((a, b) => b.custoChapas - a.custoChapas);

    // Ranking de Clientes (pedidos filtrados + chapas vinculados ao cliente + representantes)
    const clientesRepStore = await fetchClientesRepresentantes();
    type ClienteRankBucket = {
      chave: string;
      codigoCliente: string;
      cargaIds: Set<number>;
      cargasComChapaIds: Set<number>;
      qtdChapas: number;
      valorCargas: number;
      custoChapas: number;
    };
    const clienteMap = new Map<string, ClienteRankBucket>();
    const byFullLabelLower = new Map<string, string>();
    const byCodLower = new Map<string, string>();
    const byRazaoLower = new Map<string, string>();

    for (const p of pedidosIndex) {
      if (!filteredCargaIds.has(p.cargaId)) continue;
      if (filters.cliente && !matchesClientePedido(p, filters.cliente)) continue;
      const cod = p.cliente.trim();
      const razao = p.razaoSocial.trim();
      const label = formatClienteLabel(cod, razao) || 'NÃO INFORMADO';
      const key = cod ? cod.toUpperCase() : razao.toUpperCase() || 'NÃO INFORMADO';

      let bucket = clienteMap.get(key);
      if (!bucket) {
        bucket = {
          chave: label,
          codigoCliente: cod,
          cargaIds: new Set<number>(),
          cargasComChapaIds: new Set<number>(),
          qtdChapas: 0,
          valorCargas: 0,
          custoChapas: 0,
        };
        clienteMap.set(key, bucket);
      } else {
        if (label.length > bucket.chave.length) {
          bucket.chave = label;
        }
        if (!bucket.codigoCliente && cod) {
          bucket.codigoCliente = cod;
        }
      }
      if (label) byFullLabelLower.set(label.toLowerCase(), key);
      if (cod) byCodLower.set(cod.toLowerCase(), key);
      if (razao) byRazaoLower.set(razao.toLowerCase(), key);

      bucket.cargaIds.add(p.cargaId);
      bucket.valorCargas += Number(p.total || 0);
    }

    const clienteTagRe = /^\[Cliente:\s*([^\]]+)\]/i;
    for (const l of lancs) {
      if (l.excluido || !filteredCargaIds.has(l.cargaId)) continue;
      const m = (l.observacao || '').trim().match(clienteTagRe);
      if (!m) continue;
      const tag = (m[1] ?? '').trim();
      if (!tag) continue;
      const tagLower = tag.toLowerCase();

      let matchedKey = byFullLabelLower.get(tagLower);
      if (!matchedKey) {
        const dashParts = tag.split(/\s+[—-]\s+/);
        if (dashParts.length >= 2) {
          const partCod = dashParts[0]!.trim().toLowerCase();
          const partRazao = dashParts.slice(1).join(' — ').trim().toLowerCase();
          matchedKey = byCodLower.get(partCod) ?? byRazaoLower.get(partRazao);
        }
      }
      if (!matchedKey) {
        matchedKey = byCodLower.get(tagLower) ?? byRazaoLower.get(tagLower);
      }
      if (!matchedKey) continue;

      const bucket = clienteMap.get(matchedKey);
      if (!bucket) continue;
      bucket.cargasComChapaIds.add(l.cargaId);
      bucket.qtdChapas += Number(l.quantidade || 0);
      bucket.custoChapas += Number(l.valorTotal || 0);
    }

    const rankingClientes = Array.from(clienteMap.values())
      .map((b) => {
        const valorCargas = Math.round(b.valorCargas * 100) / 100;
        const custoChapas = Math.round(b.custoChapas * 100) / 100;
        return {
          chave: b.chave,
          codigoCliente: b.codigoCliente,
          representantes: lookupClienteRepresentantes(b.codigoCliente, clientesRepStore),
          qtdCargas: b.cargaIds.size,
          cargasComChapa: b.cargasComChapaIds.size,
          qtdChapas: b.qtdChapas,
          valorCargas,
          custoChapas,
          percentual: valorCargas > 0 ? Math.round((custoChapas / valorCargas) * 10000) / 100 : 0,
        };
      })
      .sort(
        (a, b) =>
          b.custoChapas - a.custoChapas ||
          b.qtdChapas - a.qtdChapas ||
          b.valorCargas - a.valorCargas,
      )
      .slice(0, 1000);

    res.json({
      porMes,
      porMotorista,
      porPlaca,
      porCidade,
      porCarga: porCarga.slice(0, 500),
      cargasSemChapa: porCarga.filter((c) => c.qtdChapas === 0).slice(0, 500),
      rankingMaiorPercentual: [...porCarga]
        .filter((c) => c.custoChapas > 0)
        .sort((a, b) => b.percentual - a.percentual)
        .slice(0, 50),
      rankingMotoristas: [...porMotorista].filter((m) => m.custoChapas > 0).slice(0, 50),
      rankingClientes,
    });
  });

  // 10. /api/historico
  route.get('/historico', async (req, res) => {
    const limitNum = Math.min(200, Math.max(1, Number(req.query['limit'] ?? 50)));
    const page = Math.max(1, Number(req.query['page'] ?? 1));
    const entidade = String(req.query['entidade'] ?? '');
    const all = await fetchHistorico();
    const filtered = entidade ? all.filter((h) => h.entidade === entidade) : all;
    const offset = (page - 1) * limitNum;
    res.json({
      items: filtered.slice(offset, offset + limitNum),
      page,
      limit: limitNum,
    });
  });

  // 11. /api/usuarios
  route.get('/usuarios', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    if (currentUser.permissao !== 'ADMIN') {
      res.json({ items: [currentUser] });
      return;
    }
    const { data, error } = await getSupabase()
      .from('users')
      .select('*')
      .order('id', { ascending: true })
      .limit(500);
    if (error) handleSupabaseError(error, 'select users');
    const items: AppUserDTO[] = (data ?? []).map((row) => {
      const r = row as Record<string, unknown>;
      return {
        id: Number(r['id']),
        uid: String(r['uid']),
        email: String(r['email'] ?? ''),
        nome: String(r['nome'] ?? ''),
        permissao: String(r['permissao'] ?? 'OPERADOR'),
        ativo: Boolean(r['ativo']),
        ultimoAcesso: r['ultimo_acesso'] ? String(r['ultimo_acesso']) : null,
      };
    });
    res.json({ items });
  });

  route.patch('/usuarios/:id', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    if (currentUser.permissao !== 'ADMIN') {
      res.status(403).json({ error: 'Apenas administradores podem alterar permissões.' });
      return;
    }
    const targetId = Number(req.params.id);
    const supabase = getSupabase();
    const { data: existing, error: selErr } = await supabase
      .from('users')
      .select('*')
      .eq('id', targetId)
      .maybeSingle();
    if (selErr) handleSupabaseError(selErr, 'select user');
    if (!existing) {
      res.status(404).json({ error: 'Usuário não encontrado.' });
      return;
    }
    const ex = existing as Record<string, unknown>;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const allowedRoles = ['ADMIN', 'GESTOR', 'OPERADOR', 'VISUALIZADOR'];
    const permissao =
      typeof body['permissao'] === 'string' && allowedRoles.includes(body['permissao'])
        ? body['permissao']
        : String(ex['permissao']);
    const ativo = typeof body['ativo'] === 'boolean' ? body['ativo'] : Boolean(ex['ativo']);
    const nome =
      typeof body['nome'] === 'string' && body['nome'].trim()
        ? truncStr(body['nome'].trim(), 160)
        : String(ex['nome']);

    const { data: upd, error: updErr } = await supabase
      .from('users')
      .update({ permissao, ativo, nome })
      .eq('id', targetId)
      .select('*')
      .single();
    if (updErr || !upd) handleSupabaseError(updErr, 'update user');
    const uRow = upd as Record<string, unknown>;
    const updated: AppUserDTO = {
      id: Number(uRow['id']),
      uid: String(uRow['uid']),
      email: String(uRow['email'] ?? ''),
      nome: String(uRow['nome'] ?? nome),
      permissao: String(uRow['permissao'] ?? permissao),
      ativo: Boolean(uRow['ativo']),
      ultimoAcesso: uRow['ultimo_acesso'] ? String(uRow['ultimo_acesso']) : null,
    };

    await registrarHistorico({
      entidade: 'USUARIO',
      entidadeId: targetId,
      acao: 'EDICAO',
      descricao: `Permissão/status atualizado para ${updated.email}: ${updated.permissao} (${updated.ativo ? 'Ativo' : 'Inativo'})`,
      dadosAnteriores: { permissao: ex['permissao'], ativo: ex['ativo'], nome: ex['nome'] },
      dadosNovos: { permissao, ativo, nome },
      user: currentUser,
    });
    res.json({ usuario: updated });
  });

  // 12. /api/configuracoes
  route.get('/configuracoes', async (_req, res) => {
    const configuracoes = await fetchConfiguracoes();
    res.json({ configuracoes });
  });

  route.put('/configuracoes', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const allowedKeys = ['nomeEmpresa', 'valorPadraoChapa', 'alertaPercentualMaximo'];
    const rowsToUpsert: Array<Record<string, unknown>> = [];
    const nowIso = new Date().toISOString();

    for (const k of allowedKeys) {
      if (body[k] !== undefined) {
        const val =
          k === 'nomeEmpresa' ? truncStr(String(body[k]), 200) : String(Number(body[k]) || 0);
        rowsToUpsert.push({ chave: k, valor: val, atualizado_em: nowIso });
      }
    }
    if (rowsToUpsert.length > 0) {
      const { error } = await getSupabase()
        .from('configuracoes')
        .upsert(rowsToUpsert, { onConflict: 'chave' });
      if (error) handleSupabaseError(error, 'upsert configuracoes');
    }
    invalidateServerCache('configuracoes');
    await registrarHistorico({
      entidade: 'CONFIGURACAO',
      acao: 'EDICAO',
      descricao: 'Configurações do sistema atualizadas.',
      dadosNovos: body,
      user: currentUser,
    });
    res.json({ ok: true });
  });

  // 12b. /api/clientes-representantes
  route.get('/clientes-representantes/resumo', async (_req, res) => {
    const store = await fetchClientesRepresentantes();
    res.json({ meta: store.meta });
  });

  route.get('/clientes-representantes/buscar', async (req, res) => {
    const codigo = String(req.query['codigo'] ?? '').trim();
    if (!codigo) {
      res.status(400).json({ error: 'Informe o código do cliente.' });
      return;
    }
    const store = await fetchClientesRepresentantes();
    const representantes = lookupClienteRepresentantes(codigo, store);
    res.json({
      codigo: normalizeCodigoToken(codigo),
      representantes,
      meta: store.meta,
    });
  });

  route.post('/clientes-representantes/iniciar', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);
    const { error } = await getSupabase()
      .from('configuracoes')
      .delete()
      .like('chave', '__clientes_rep_%');
    if (error) handleSupabaseError(error, 'clear old clientes_representantes');
    invalidateServerCache('clientesRepresentantes');
    res.json({ ok: true });
  });

  route.post('/clientes-representantes/lote', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);

    const body = (req.body ?? {}) as Record<string, unknown>;
    const loteIndex = Number(body['loteIndex']);
    const rawItems = Array.isArray(body['items']) ? body['items'] : [];

    if (!Number.isInteger(loteIndex) || loteIndex < 0 || loteIndex >= 500) {
      res.status(400).json({ error: 'Índice de lote inválido.' });
      return;
    }
    if (rawItems.length === 0 || rawItems.length > 5000) {
      res.status(400).json({ error: 'Tamanho de lote inválido (máximo 5.000 por lote).' });
      return;
    }

    const tuples: Array<[string, string, string]> = [];
    for (const entry of rawItems) {
      let cod = '';
      let repCod = '';
      let repNome = '';
      if (Array.isArray(entry)) {
        cod = truncStr(normalizeCodigoToken(normalizeCellString(entry[0])), 80);
        repCod = truncStr(normalizeCodigoToken(normalizeCellString(entry[1])), 60);
        repNome = truncStr(normalizeCellString(entry[2]), 160);
      } else if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        cod = truncStr(normalizeCodigoToken(normalizeCellString(rec['codigoCliente'])), 80);
        repCod = truncStr(normalizeCodigoToken(normalizeCellString(rec['codigoRep'])), 60);
        repNome = truncStr(normalizeCellString(rec['nomeRep']), 160);
      }
      if (!cod || (!repCod && !repNome)) continue;
      tuples.push([cod, repCod, repNome]);
    }

    if (tuples.length === 0) {
      res.status(400).json({ error: 'Nenhum vínculo válido no lote.' });
      return;
    }

    const { error } = await getSupabase()
      .from('configuracoes')
      .upsert(
        {
          chave: `__clientes_rep_chunk_${loteIndex}`,
          valor: JSON.stringify(tuples),
          atualizado_em: new Date().toISOString(),
        },
        { onConflict: 'chave' },
      );
    if (error) handleSupabaseError(error, `upsert clientes_rep_chunk_${loteIndex}`);
    res.json({ ok: true, count: tuples.length });
  });

  route.post('/clientes-representantes/finalizar', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);

    const body = (req.body ?? {}) as Record<string, unknown>;
    const nomeArquivo = truncStr(
      String(body['nomeArquivo'] ?? 'clientes_representantes.xlsx').trim(),
      160,
    );
    const totalLinhasLidas = Math.max(0, Math.trunc(Number(body['totalLinhasLidas'] ?? 0) || 0));

    invalidateServerCache('clientesRepresentantes');
    const store = await fetchClientesRepresentantes(true);

    let totalVinculos = 0;
    for (const reps of store.byCodigo.values()) {
      totalVinculos += reps.length;
    }
    const nowIso = new Date().toISOString();
    const meta: ClientesRepresentantesMeta = {
      totalClientes: store.byCodigo.size,
      totalVinculos,
      totalLinhasLidas: totalLinhasLidas || totalVinculos,
      nomeArquivo,
      atualizadoEm: nowIso,
    };
    store.meta = meta;

    const { error } = await getSupabase()
      .from('configuracoes')
      .upsert(
        {
          chave: '__clientes_rep_meta',
          valor: JSON.stringify(meta),
          atualizado_em: nowIso,
        },
        { onConflict: 'chave' },
      );
    if (error) handleSupabaseError(error, 'upsert clientes_rep_meta');

    serverCache.clientesRepresentantes = store;
    serverCacheFetchedAt.clientesRepresentantes = Date.now();

    await registrarHistorico({
      entidade: 'CLIENTES_REPRESENTANTES',
      acao: 'IMPORTACAO',
      descricao: `Importação de ${meta.totalVinculos} vínculos (${meta.totalClientes} clientes únicos) da planilha "${nomeArquivo}".`,
      dadosNovos: meta as unknown as Record<string, unknown>,
      user: currentUser,
    });

    res.json({ ok: true, meta });
  });

  route.delete('/clientes-representantes', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    requireWriteRole(currentUser);
    const { error } = await getSupabase()
      .from('configuracoes')
      .delete()
      .like('chave', '__clientes_rep_%');
    if (error) handleSupabaseError(error, 'delete clientes_representantes');
    invalidateServerCache('clientesRepresentantes');
    await registrarHistorico({
      entidade: 'CLIENTES_REPRESENTANTES',
      acao: 'EXCLUSAO',
      descricao: 'Base de clientes x representantes removida.',
      user: currentUser,
    });
    res.json({ ok: true });
  });

  // 13. /api/backup & /api/backup/restore
  route.get('/backup', async (req: AuthenticatedRequest, res) => {
    const [cargasData, pedidosData, chapasData, lancamentosData, configData, importacoesData] =
      await Promise.all([
        fetchCargas(),
        fetchPedidos(),
        fetchChapas(),
        fetchLancamentos(),
        fetchConfiguracoes(),
        fetchImportacoes(),
      ]);
    await registrarHistorico({
      entidade: 'BACKUP',
      acao: 'RESTAURACAO',
      descricao: 'Exportação completa de backup JSON realizada.',
      user: req.appUser!,
    });
    res.json({
      versao: 1,
      geradoEm: new Date().toISOString(),
      tabelas: {
        cargas: cargasData,
        pedidos: pedidosData,
        chapas: chapasData,
        lancamentos_chapas: lancamentosData,
        configuracoes: Object.entries(configData).map(([chave, valor]) => ({ chave, valor })),
        importacoes: importacoesData,
      },
    });
  });

  route.post('/backup/restore', async (req: AuthenticatedRequest, res) => {
    const currentUser = req.appUser!;
    if (currentUser.permissao !== 'ADMIN') {
      res.status(403).json({ error: 'Apenas administradores podem restaurar backups.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const tabelas = body['tabelas'] as
      | {
          chapas?: Array<Record<string, unknown>>;
          cargas?: Array<Record<string, unknown>>;
          lancamentos_chapas?: Array<Record<string, unknown>>;
        }
      | undefined;
    if (!tabelas) {
      res.status(400).json({ error: 'Arquivo de backup inválido.' });
      return;
    }

    const supabase = getSupabase();
    const [existingChapas, existingCargas] = await Promise.all([fetchChapas(), fetchCargas()]);
    const existingChapaNames = new Set(existingChapas.map((c) => c.nome.toUpperCase()));
    const currentIdByKey = new Map(existingCargas.map((c) => [c.chaveCarga, c.id]));

    let chapasRestaurados = 0;
    let lancamentosRestaurados = 0;

    if (Array.isArray(tabelas.chapas)) {
      const chapasInsert: Array<Record<string, unknown>> = [];
      for (const ch of tabelas.chapas) {
        const nome = truncStr(String(ch['nome'] ?? '').trim().toUpperCase(), 160);
        if (!nome || existingChapaNames.has(nome)) continue;
        existingChapaNames.add(nome);
        chapasInsert.push({
          nome,
          apelido: truncStr(String(ch['apelido'] ?? ''), 100),
          telefone: truncStr(String(ch['telefone'] ?? ''), 60),
          documento: truncStr(String(ch['documento'] ?? ''), 60),
          cidade: truncStr(String(ch['cidade'] ?? '').toUpperCase(), 120),
          valor_padrao: Math.max(0, Number(ch['valorPadrao'] ?? 0) || 0),
          observacao: truncStr(String(ch['observacao'] ?? ''), 1000),
          ativo: ch['ativo'] !== false,
        });
      }
      if (chapasInsert.length > 0) {
        const { error } = await supabase.from('chapas').insert(chapasInsert);
        if (error) handleSupabaseError(error, 'restore chapas');
        chapasRestaurados = chapasInsert.length;
      }
    }

    if (Array.isArray(tabelas.lancamentos_chapas) && Array.isArray(tabelas.cargas)) {
      const cargaKeyByOldId = new Map<number, string>();
      for (const c of tabelas.cargas) {
        if (c['id'] && c['chaveCarga']) {
          cargaKeyByOldId.set(Number(c['id']), String(c['chaveCarga']));
        }
      }
      const lancsInsert: Array<Record<string, unknown>> = [];
      for (const lc of tabelas.lancamentos_chapas) {
        if (lc['excluido']) continue;
        const key = cargaKeyByOldId.get(Number(lc['cargaId']));
        const targetCargaId = key ? currentIdByKey.get(key) : undefined;
        if (!targetCargaId) continue;
        const quantidade = Math.min(1000, Math.max(1, Math.trunc(Number(lc['quantidade'] ?? 1) || 1)));
        const valorIndividual = Math.max(0, Number(lc['valorIndividual'] ?? 0) || 0);
        const valorTotal = Math.round(quantidade * valorIndividual * 100) / 100;
        lancsInsert.push({
          carga_id: targetCargaId,
          chapa_id: null,
          tipo_chapa: lc['tipoChapa'] === 'CADASTRADO' ? 'CADASTRADO' : 'EVENTUAL',
          nome_chapa: truncStr(String(lc['nomeChapa'] ?? 'CHAPA'), 160),
          quantidade,
          valor_individual: valorIndividual,
          valor_total: valorTotal,
          data_servico: truncStr(String(lc['dataServico'] ?? new Date().toISOString().slice(0, 10)), 20),
          observacao: truncStr(String(lc['observacao'] ?? ''), 1000),
          responsavel: truncStr(String(lc['responsavel'] ?? currentUser.nome), 160),
          usuario_id: currentUser.id,
          excluido: false,
        });
      }
      if (lancsInsert.length > 0) {
        const { error } = await supabase.from('lancamentos_chapas').insert(lancsInsert);
        if (error) handleSupabaseError(error, 'restore lancamentos');
        lancamentosRestaurados = lancsInsert.length;
      }
    }

    invalidateServerCache('chapas', 'lancamentos');
    await registrarHistorico({
      entidade: 'BACKUP',
      acao: 'RESTAURACAO',
      descricao: `Restauração de backup: ${chapasRestaurados} chapas e ${lancamentosRestaurados} lançamentos restaurados.`,
      user: currentUser,
    });
    res.json({ ok: true, chapasRestaurados, lancamentosRestaurados });
  });

  api.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Rota da API não encontrada.' });
  });

  api.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error('Erro na API:', err);
    const msg = err instanceof Error ? err.message : 'Erro interno ao processar operação.';
    res.status(500).json({ error: msg });
  });

  app.use('/api', api);
  return app;
}

async function startServer() {
  const app = createApiApp();

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${port}`);
  });
}

if (!process.env.VERCEL) {
  void startServer();
}
