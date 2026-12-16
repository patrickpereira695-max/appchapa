/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  BarChart3,
  Clock,
  FileSpreadsheet,
  History,
  LayoutDashboard,
  LogOut,
  Menu,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Settings,
  Truck,
  Upload,
  Users,
  X,
} from 'lucide-react';
import { auth, authFetch, logOut, readJsonSafe, signInWithGoogle } from './lib/firebase.ts';
import { parseClientesRepresentantesFile } from './lib/excelClient.ts';
import { formatDateTimeBr, formatNumber } from './lib/format.ts';
import {
  EMPTY_FILTERS,
  type AppUserDTO,
  type ChapaCadastroDTO,
  type ClientesRepresentantesMeta,
  type FilterOptions,
  type GlobalFilters,
  type RepresentanteRef,
} from './shared/types.ts';
import { CargaDetalheView } from './components/CargaDetalheView.tsx';
import { CargasView } from './components/CargasView.tsx';
import { ConfiguracoesView } from './components/ConfiguracoesView.tsx';
import { ControleChapasView } from './components/ControleChapasView.tsx';
import { DashboardView } from './components/DashboardView.tsx';
import { FilterBar } from './components/FilterBar.tsx';
import { HistoricoView } from './components/HistoricoView.tsx';
import { ImportacaoView } from './components/ImportacaoView.tsx';
import { PedidosView } from './components/PedidosView.tsx';
import { RelatoriosView } from './components/RelatoriosView.tsx';

type NavSection =
  | 'dashboard'
  | 'cargas'
  | 'pedidos'
  | 'chapas'
  | 'relatorios'
  | 'importacao'
  | 'historico'
  | 'configuracoes';

const MENU_OPERACAO: Array<{
  id: NavSection;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'cargas', label: 'Cargas', icon: Truck },
  { id: 'pedidos', label: 'Pedidos', icon: Package },
  { id: 'chapas', label: 'Controle de Chapas', icon: Users },
  { id: 'relatorios', label: 'Relatórios', icon: BarChart3 },
];

const MENU_SISTEMA: Array<{
  id: NavSection;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'importacao', label: 'Importação de Planilhas', icon: Upload },
  { id: 'historico', label: 'Histórico de Importações', icon: History },
  { id: 'configuracoes', label: 'Configurações', icon: Settings },
];

const ALL_MENU_ITEMS = [...MENU_OPERACAO, ...MENU_SISTEMA];

const EMPTY_OPTIONS: FilterOptions = {
  anos: [],
  meses: [],
  semanas: [],
  motoristas: [],
  placas: [],
  cargas: [],
  cidades: [],
  ufs: [],
  clientes: [],
  chapasNomes: [],
};

export default function App() {
  const [fbUser, setFbUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState('');
  const [appUser, setAppUser] = useState<AppUserDTO | null>(null);
  const [ultimaAtualizacao, setUltimaAtualizacao] = useState<string | null>(null);
  const [ultimaPlanilha, setUltimaPlanilha] = useState<string | null>(null);

  const [section, setSection] = useState<NavSection>('cargas');
  const [selectedCargaId, setSelectedCargaId] = useState<number | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  const [filters, setFilters] = useState<GlobalFilters>(EMPTY_FILTERS);
  const [filterOptions, setFilterOptions] = useState<FilterOptions>(EMPTY_OPTIONS);
  const [chapasCadastrados, setChapasCadastrados] = useState<ChapaCadastroDTO[]>([]);
  const [defaultValorPadrao, setDefaultValorPadrao] = useState(50);
  const [refreshTrigger, setRefreshTrigger] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const [repMeta, setRepMeta] = useState<ClientesRepresentantesMeta | null>(null);
  const [repUploading, setRepUploading] = useState(false);
  const [repProgressText, setRepProgressText] = useState('');
  const [repStatusMsg, setRepStatusMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [repLookupOpen, setRepLookupOpen] = useState(false);
  const [repSearchCode, setRepSearchCode] = useState('');
  const [repSearchLoading, setRepSearchLoading] = useState(false);
  const [repSearchError, setRepSearchError] = useState('');
  const [repSearchResult, setRepSearchResult] = useState<{
    codigo: string;
    representantes: RepresentanteRef[];
  } | null>(null);

  const repFileInputRef = useRef<HTMLInputElement>(null);
  const lastSyncAtRef = useRef(0);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      setFbUser(user);
      setAuthReady(true);
    });
    return () => unsub();
  }, []);

  const loadWorkspaceBootstrap = useCallback(
    async (silent = false) => {
      if (!fbUser) return;
      if (!silent) setRefreshing(true);
      try {
        const [meRes, filtrosRes, chapasRes, cfgRes, repRes] = await Promise.all([
          authFetch('/api/me'),
          authFetch('/api/filtros'),
          authFetch('/api/chapas'),
          authFetch('/api/configuracoes'),
          authFetch('/api/clientes-representantes/resumo'),
        ]);

        const meJson = await readJsonSafe<{
          error?: string | { code?: string; message?: string };
          user?: AppUserDTO;
          meta?: { ultimaAtualizacao?: string | null; ultimaPlanilha?: string | null };
        }>(meRes);

        if (!meRes.ok || !meJson.user) {
          const errText =
            typeof meJson.error === 'string'
              ? meJson.error
              : meJson.error?.message || 'Erro ao autenticar sessão no servidor.';
          throw new Error(errText);
        }

        setAppUser(meJson.user);
        setUltimaAtualizacao(meJson.meta?.ultimaAtualizacao ?? null);
        setUltimaPlanilha(meJson.meta?.ultimaPlanilha ?? null);

        if (filtrosRes.ok) {
          setFilterOptions(await readJsonSafe<FilterOptions>(filtrosRes));
        }
        if (chapasRes.ok) {
          const chJson = await readJsonSafe<{ items?: ChapaCadastroDTO[] }>(chapasRes);
          setChapasCadastrados(chJson.items ?? []);
        }
        if (cfgRes.ok) {
          const cfgJson = await readJsonSafe<{ configuracoes?: { valorPadraoChapa?: number } }>(cfgRes);
          if (cfgJson.configuracoes?.valorPadraoChapa) {
            setDefaultValorPadrao(Number(cfgJson.configuracoes.valorPadraoChapa));
          }
        }
        if (repRes.ok) {
          const repJson = await readJsonSafe<{ meta?: ClientesRepresentantesMeta }>(repRes);
          if (repJson.meta) {
            setRepMeta(repJson.meta);
          }
        }
        lastSyncAtRef.current = Date.now();
        if (!silent) setAuthError('');
      } catch (err) {
        if (!silent) {
          const raw = err instanceof Error ? err.message : 'Erro ao conectar ao servidor.';
          setAuthError(raw);
        }
      } finally {
        if (!silent) setRefreshing(false);
      }
    },
    [fbUser],
  );

  useEffect(() => {
    if (authReady && fbUser) {
      void loadWorkspaceBootstrap(false);
    } else if (authReady && !fbUser) {
      setAppUser(null);
    }
  }, [authReady, fbUser, loadWorkspaceBootstrap]);

  // Automatic multi-PC synchronization: polls every 20s and on window focus/tab return
  useEffect(() => {
    if (!fbUser || !appUser) return;

    const triggerSilentSync = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastSyncAtRef.current < 8_000) return;
      lastSyncAtRef.current = now;
      void loadWorkspaceBootstrap(true);
      setRefreshTrigger((n) => n + 1);
    };

    const intervalId = window.setInterval(triggerSilentSync, 20_000);
    window.addEventListener('focus', triggerSilentSync);
    document.addEventListener('visibilitychange', triggerSilentSync);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', triggerSilentSync);
      document.removeEventListener('visibilitychange', triggerSilentSync);
    };
  }, [fbUser, appUser, loadWorkspaceBootstrap]);

  const handleTriggerRefresh = async () => {
    await loadWorkspaceBootstrap(false);
    setRefreshTrigger((n) => n + 1);
  };

  const handleOpenCarga = (cargaId: number) => {
    setSelectedCargaId(cargaId);
    setSection('cargas');
  };

  const handleLogin = async () => {
    setAuthError('');
    try {
      await signInWithGoogle();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Falha ao entrar com Google.');
    }
  };

  const handleImportClientesReps = async (file: File | undefined) => {
    if (!file) return;
    setRepUploading(true);
    setRepProgressText('Lendo planilha...');
    setRepStatusMsg(null);
    try {
      const parsed = await parseClientesRepresentantesFile(file);
      const batchSize = 4000;
      const totalBatches = Math.max(1, Math.ceil(parsed.items.length / batchSize));

      setRepProgressText('Preparando base...');
      const initRes = await authFetch('/api/clientes-representantes/iniciar', {
        method: 'POST',
      });
      const initJson = await readJsonSafe<{ error?: string }>(initRes);
      if (!initRes.ok) {
        throw new Error(initJson.error || 'Erro ao iniciar importação.');
      }

      let completedBatches = 0;
      let nextIdx = 0;
      const concurrency = Math.min(4, totalBatches);

      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (true) {
            const b = nextIdx++;
            if (b >= totalBatches) break;
            const start = b * batchSize;
            const slice = parsed.items
              .slice(start, start + batchSize)
              .map((item) => [item.codigoCliente, item.codigoRep, item.nomeRep]);

            const res = await authFetch('/api/clientes-representantes/lote', {
              method: 'POST',
              body: JSON.stringify({
                loteIndex: b,
                items: slice,
              }),
            });
            const json = await readJsonSafe<{ error?: string }>(res);
            if (!res.ok) {
              throw new Error(json.error || `Erro ao enviar lote ${b + 1}/${totalBatches}.`);
            }
            completedBatches++;
            setRepProgressText(`Salvando ${completedBatches}/${totalBatches}...`);
          }
        }),
      );

      setRepProgressText('Finalizando...');
      const finRes = await authFetch('/api/clientes-representantes/finalizar', {
        method: 'POST',
        body: JSON.stringify({
          nomeArquivo: parsed.nomeArquivo,
          totalLinhasLidas: parsed.totalLinhasLidas,
        }),
      });
      const finJson = await readJsonSafe<{ error?: string; meta?: ClientesRepresentantesMeta }>(
        finRes,
      );
      if (!finRes.ok || !finJson.meta) {
        throw new Error(finJson.error || 'Erro ao finalizar importação.');
      }

      setRepMeta(finJson.meta);
      setRepStatusMsg({
        ok: true,
        text: `${formatNumber(finJson.meta.totalClientes)} cli. · ${formatNumber(finJson.meta.totalVinculos)} vínc.`,
      });
      setRefreshTrigger((n) => n + 1);
    } catch (err) {
      setRepStatusMsg({
        ok: false,
        text: err instanceof Error ? err.message : 'Erro ao importar planilha.',
      });
    } finally {
      setRepUploading(false);
      setRepProgressText('');
    }
  };

  const handleSearchClienteRep = async (e: React.FormEvent) => {
    e.preventDefault();
    const cod = repSearchCode.trim();
    if (!cod) return;
    setRepSearchLoading(true);
    setRepSearchError('');
    try {
      const res = await authFetch(
        `/api/clientes-representantes/buscar?codigo=${encodeURIComponent(cod)}`,
      );
      const json = await readJsonSafe<{
        error?: string;
        codigo?: string;
        representantes?: RepresentanteRef[];
        meta?: ClientesRepresentantesMeta;
      }>(res);
      if (!res.ok) {
        throw new Error(json.error || 'Erro ao consultar cliente.');
      }
      if (json.meta) setRepMeta(json.meta);
      setRepSearchResult({
        codigo: json.codigo ?? cod,
        representantes: json.representantes ?? [],
      });
    } catch (err) {
      setRepSearchError(err instanceof Error ? err.message : 'Erro ao consultar.');
    } finally {
      setRepSearchLoading(false);
    }
  };

  if (!authReady) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#f4f6f9]">
        <div className="text-xs font-medium text-slate-600">Inicializando sistema...</div>
      </div>
    );
  }

  if (!fbUser || !appUser) {
    return (
      <div className="min-h-screen bg-[#f4f6f9] flex flex-col items-center justify-center p-4">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-lg overflow-hidden shadow-sm">
          <div className="h-1.5 bg-gradient-to-r from-[#082454] via-[#0047B3] to-[#FFD400]" />
          <div className="bg-white px-6 pt-6 pb-4 text-center border-b border-slate-100">
            <img
              src="/assets/aistudio/Logo.pdf_cd9b83c7.png"
              alt="Millenium Utilidades Domésticas"
              referrerPolicy="no-referrer"
              className="h-24 w-auto mx-auto object-contain"
            />
          </div>
          <div className="bg-[#082454] px-6 py-3.5 text-white text-center">
            <h1 className="font-display text-sm font-bold tracking-wide">CONTROLE DE CHAPAS</h1>
            <p className="text-[11px] text-slate-300 mt-0.5">
              Gestão Operacional de Descarga, Custos por Carga e Conciliação Excel
            </p>
          </div>
          <div className="p-6 space-y-4">
            <p className="text-xs text-slate-600 leading-relaxed">
              Acesse com sua conta corporativa Google para gerenciar cargas importadas, lançar custos de chapas e auditar relatórios financeiros com persistência em nuvem.
            </p>
            {authError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded text-xs text-red-700">
                {authError}
              </div>
            )}
            {fbUser ? (
              <button
                type="button"
                onClick={() => void loadWorkspaceBootstrap(false)}
                disabled={refreshing}
                className="w-full h-10 px-4 text-xs font-semibold text-white bg-[#0047B3] hover:bg-[#003585] disabled:opacity-60 rounded-md transition-colors flex items-center justify-center gap-2"
              >
                <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
                {refreshing ? 'Conectando...' : 'Tentar Novamente'}
              </button>
            ) : (
              <button
                type="button"
                onClick={handleLogin}
                className="w-full h-10 px-4 text-xs font-semibold text-white bg-[#0047B3] hover:bg-[#003585] rounded-md transition-colors flex items-center justify-center gap-2"
              >
                Entrar com Google
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const todayFormatted = new Date().toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });

  const currentMenuTitle =
    section === 'cargas' && selectedCargaId
      ? 'Detalhamento da Carga'
      : ALL_MENU_ITEMS.find((m) => m.id === section)?.label ?? 'Cargas';

  const supportsFilterBar =
    section === 'dashboard' ||
    (section === 'cargas' && !selectedCargaId) ||
    section === 'pedidos' ||
    section === 'chapas' ||
    section === 'relatorios';

  const renderNavButton = (item: (typeof ALL_MENU_ITEMS)[number]) => {
    const Icon = item.icon;
    const active = section === item.id;
    return (
      <button
        key={item.id}
        type="button"
        title={sidebarCollapsed ? item.label : undefined}
        onClick={() => {
          setSection(item.id);
          setSelectedCargaId(null);
          setSidebarOpen(false);
        }}
        className={`w-full flex items-center ${
          sidebarCollapsed ? 'lg:justify-center px-2.5' : 'gap-3 px-3'
        } py-2.5 rounded-md text-xs font-medium transition-colors text-left ${
          active
            ? 'bg-[#0047B3] text-white font-semibold'
            : 'text-slate-200/85 hover:bg-white/10 hover:text-white'
        }`}
      >
        <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-[#FFD400]' : ''}`} />
        <span className={`truncate ${sidebarCollapsed ? 'lg:hidden' : ''}`}>{item.label}</span>
      </button>
    );
  };

  return (
    <div className="min-h-screen flex bg-[#f4f6f9] text-slate-900">
      {/* Mobile Sidebar Backdrop */}
      {sidebarOpen && (
        <div
          onClick={() => setSidebarOpen(false)}
          className="fixed inset-0 z-30 bg-slate-900/40 lg:hidden"
        />
      )}

      {/* Left Sidebar (Millenium Royal Navy ERP) */}
      <aside
        className={`fixed lg:static inset-y-0 left-0 z-40 bg-[#082454] text-white flex flex-col shrink-0 transition-all duration-200 border-r border-white/10 ${
          sidebarCollapsed ? 'lg:w-16 w-60' : 'w-60'
        } ${sidebarOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'}`}
      >
        <div className="h-[3px] bg-gradient-to-r from-[#0047B3] via-[#FFD400] to-[#0047B3]" />
        <div className="min-h-14 px-3 py-2 flex items-center justify-between gap-2 border-b border-white/10">
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className={`bg-white rounded-md p-0.5 flex items-center justify-center shrink-0 shadow-xs ${
                sidebarCollapsed ? 'w-9 h-9' : 'w-10 h-10'
              }`}
            >
              <img
                src="/assets/aistudio/Logo.pdf_cd9b83c7.png"
                alt="Millenium"
                referrerPolicy="no-referrer"
                className="w-full h-full object-contain"
              />
            </div>
            {!sidebarCollapsed && (
              <div className="min-w-0">
                <span className="block font-display font-bold text-sm tracking-tight text-white leading-tight truncate">
                  MILLENIUM
                </span>
                <span className="block text-[11px] font-medium text-[#FFD400] leading-tight truncate">
                  Controle de Chapas
                </span>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => setSidebarOpen(false)}
            className="lg:hidden text-slate-300 hover:text-white p-1"
            aria-label="Fechar menu"
          >
            <X className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setSidebarCollapsed((c) => !c)}
            title={sidebarCollapsed ? 'Expandir menu lateral' : 'Recolher menu lateral'}
            className="hidden lg:inline-flex text-slate-300 hover:text-[#FFD400] p-1 transition-colors shrink-0"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="w-4 h-4" />
            ) : (
              <PanelLeftClose className="w-4 h-4" />
            )}
          </button>
        </div>

        <nav className="flex-1 py-3 px-2 space-y-4 overflow-y-auto">
          <div className="space-y-1">
            {!sidebarCollapsed && (
              <div className="px-3 pb-1 text-[11px] font-medium text-slate-300/70">Operação</div>
            )}
            {MENU_OPERACAO.map(renderNavButton)}
          </div>

          <div className="space-y-1 pt-2 border-t border-white/10">
            {!sidebarCollapsed && (
              <div className="px-3 pb-1 text-[11px] font-medium text-slate-300/70">
                Dados & Sistema
              </div>
            )}
            {MENU_SISTEMA.map(renderNavButton)}

            {appUser.permissao !== 'VISUALIZADOR' && (
              <div className="pt-1.5">
                <input
                  ref={repFileInputRef}
                  type="file"
                  accept=".xlsx,.xls,.xlsb,.csv"
                  onChange={(e) => {
                    void handleImportClientesReps(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                  className="hidden"
                />
                {sidebarCollapsed ? (
                  <button
                    type="button"
                    disabled={repUploading}
                    onClick={() => repFileInputRef.current?.click()}
                    title="Importar Clientes x Representantes (.xlsx)"
                    className="w-full flex items-center justify-center px-2.5 py-2 rounded-md text-xs text-slate-300/80 hover:bg-white/10 hover:text-white transition-colors"
                  >
                    <FileSpreadsheet className={`w-4 h-4 ${repUploading ? 'animate-pulse' : ''}`} />
                  </button>
                ) : (
                  <div className="mx-1 px-2.5 py-2 rounded-md bg-white/[0.04] border border-white/10">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="text-[11px] font-medium text-slate-300/85 truncate">
                        Clientes x Rep.
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {repMeta && repMeta.totalClientes > 0 && (
                          <span
                            className="text-[10px] font-mono-num text-[#FFD400]/90"
                            title={`${formatNumber(repMeta.totalClientes)} clientes únicos e ${formatNumber(repMeta.totalVinculos)} vínculos`}
                          >
                            {formatNumber(repMeta.totalClientes)} cli.
                          </span>
                        )}
                        {repMeta && repMeta.totalVinculos > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setRepSearchError('');
                              setRepSearchResult(null);
                              setRepLookupOpen(true);
                            }}
                            title="Verificar cliente importado"
                            className="text-slate-300/80 hover:text-[#FFD400] transition-colors p-0.5"
                          >
                            <Search className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={repUploading}
                      onClick={() => repFileInputRef.current?.click()}
                      title="Importar planilha com Codigo Cliente, Codigo Rep e Nome Rep"
                      className="w-full mt-1.5 h-7 px-2 rounded bg-white/5 hover:bg-white/10 disabled:opacity-60 border border-dashed border-white/20 text-[11px] text-slate-200 flex items-center justify-between gap-1.5 transition-colors"
                    >
                      <span className="inline-flex items-center gap-1.5 truncate">
                        <FileSpreadsheet className="w-3.5 h-3.5 text-slate-300 shrink-0" />
                        <span className="truncate">
                          {repUploading
                            ? repProgressText || 'Importando...'
                            : repMeta?.nomeArquivo
                              ? 'Atualizar planilha'
                              : 'Importar planilha'}
                        </span>
                      </span>
                      <Upload className="w-3 h-3 text-slate-400 shrink-0" />
                    </button>
                    {repStatusMsg ? (
                      <p
                        className={`mt-1 text-[10px] leading-tight truncate ${
                          repStatusMsg.ok ? 'text-emerald-300' : 'text-red-300'
                        }`}
                        title={repStatusMsg.text}
                      >
                        {repStatusMsg.text}
                      </p>
                    ) : repMeta && repMeta.totalVinculos > 0 ? (
                      <p
                        className="mt-1 text-[10px] font-mono-num text-slate-300/75 truncate"
                        title={`${repMeta.nomeArquivo} — ${formatNumber(repMeta.totalVinculos)} vínculos em ${formatNumber(repMeta.totalClientes)} clientes`}
                      >
                        {formatNumber(repMeta.totalVinculos)} vínculos salvos
                      </p>
                    ) : null}
                  </div>
                )}
              </div>
            )}
          </div>
        </nav>

        <div className="p-2.5 border-t border-white/10 text-xs">
          {!sidebarCollapsed && (
            <div className="mb-2 px-1">
              <p className="font-semibold text-white truncate">{appUser.nome}</p>
              <p className="text-[11px] text-slate-300/80 truncate">{appUser.email}</p>
              <p className="text-[11px] text-[#FFD400] mt-0.5 font-medium">{appUser.permissao}</p>
            </div>
          )}
          <button
            type="button"
            onClick={() => logOut()}
            title="Sair do Sistema"
            className="w-full flex items-center justify-center gap-2 py-2 px-2.5 bg-white/10 hover:bg-white/15 rounded text-xs font-medium text-slate-100 transition-colors"
          >
            <LogOut className="w-3.5 h-3.5 shrink-0" />
            <span className={sidebarCollapsed ? 'lg:hidden' : ''}>Sair do Sistema</span>
          </button>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Clean Light Top Header with subtle Millenium accent strip */}
        <header className="bg-white border-b border-slate-200 sticky top-0 z-20">
          <div className="h-[3px] bg-gradient-to-r from-[#082454] via-[#0047B3] to-[#FFD400]" />
          <div className="min-h-14 px-4 lg:px-6 py-2 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                onClick={() => setSidebarOpen(true)}
                className="lg:hidden p-1.5 text-slate-700 hover:bg-slate-100 rounded"
                aria-label="Abrir menu"
              >
                <Menu className="w-5 h-5" />
              </button>
              <img
                src="/assets/aistudio/Logo.pdf_cd9b83c7.png"
                alt="Millenium"
                referrerPolicy="no-referrer"
                className="w-8 h-8 object-contain rounded border border-slate-200 p-0.5 lg:hidden shrink-0"
              />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500">
                  <span className="font-semibold text-[#082454] whitespace-nowrap">
                    MILLENIUM · CONTROLE DE CHAPAS
                  </span>
                  <span aria-hidden="true">/</span>
                  <span className="font-mono-num whitespace-nowrap">{todayFormatted}</span>
                  {ultimaPlanilha && (
                    <>
                      <span className="hidden md:inline" aria-hidden="true">
                        ·
                      </span>
                      <span className="hidden md:inline-flex items-center gap-1 truncate max-w-[220px]">
                        <FileSpreadsheet className="w-3 h-3 text-emerald-600 shrink-0" />
                        <span className="truncate">{ultimaPlanilha}</span>
                      </span>
                    </>
                  )}
                  {ultimaAtualizacao && (
                    <>
                      <span className="hidden lg:inline" aria-hidden="true">
                        ·
                      </span>
                      <span className="hidden lg:inline-flex items-center gap-1 whitespace-nowrap">
                        <Clock className="w-3 h-3 text-slate-400" />
                        Atualizado em {formatDateTimeBr(ultimaAtualizacao)}
                      </span>
                    </>
                  )}
                </div>
                <h1 className="text-base font-bold text-[#082454] truncate">{currentMenuTitle}</h1>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleTriggerRefresh}
                disabled={refreshing}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-[#082454] bg-slate-100 hover:bg-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                Atualizar Dados
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedCargaId(null);
                  setSection('importacao');
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-[#0047B3] hover:bg-[#003585] rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                <Upload className="w-3.5 h-3.5 text-[#FFD400]" />
                Importar Excel
              </button>
            </div>
          </div>
        </header>

        {/* Main Viewport */}
        <main className="flex-1 p-4 lg:p-6 max-w-[1640px] w-full mx-auto">
          {supportsFilterBar && (
            <FilterBar filters={filters} options={filterOptions} onChange={setFilters} />
          )}

          {section === 'dashboard' && (
            <DashboardView
              filters={filters}
              refreshTrigger={refreshTrigger}
              onNavigateImport={() => setSection('importacao')}
              onNavigateCargas={() => {
                setSelectedCargaId(null);
                setSection('cargas');
              }}
            />
          )}

          {section === 'cargas' &&
            (selectedCargaId ? (
              <CargaDetalheView
                cargaId={selectedCargaId}
                currentUser={appUser}
                chapasCadastrados={chapasCadastrados}
                defaultValorPadrao={defaultValorPadrao}
                refreshTrigger={refreshTrigger}
                onBack={() => setSelectedCargaId(null)}
                onChanged={handleTriggerRefresh}
              />
            ) : (
              <CargasView
                filters={filters}
                currentUser={appUser}
                chapasCadastrados={chapasCadastrados}
                defaultValorPadrao={defaultValorPadrao}
                refreshTrigger={refreshTrigger}
                onChanged={handleTriggerRefresh}
                onOpenFullDetail={(id) => setSelectedCargaId(id)}
              />
            ))}

          {section === 'pedidos' && (
            <PedidosView
              filters={filters}
              currentUser={appUser}
              chapasCadastrados={chapasCadastrados}
              defaultValorPadrao={defaultValorPadrao}
              refreshTrigger={refreshTrigger}
              onChanged={handleTriggerRefresh}
              onOpenCarga={handleOpenCarga}
            />
          )}

          {section === 'chapas' && (
            <ControleChapasView
              filters={filters}
              currentUser={appUser}
              chapasCadastrados={chapasCadastrados}
              refreshTrigger={refreshTrigger}
              onChanged={handleTriggerRefresh}
              onOpenCarga={handleOpenCarga}
            />
          )}

          {section === 'relatorios' && (
            <RelatoriosView
              filters={filters}
              refreshTrigger={refreshTrigger}
              onOpenCarga={handleOpenCarga}
            />
          )}

          {section === 'importacao' && (
            <ImportacaoView
              onImportSuccess={handleTriggerRefresh}
              onNavigateCargas={() => {
                setSelectedCargaId(null);
                setSection('cargas');
              }}
            />
          )}

          {section === 'historico' && <HistoricoView refreshTrigger={refreshTrigger} />}

          {section === 'configuracoes' && (
            <ConfiguracoesView currentUser={appUser} onChanged={handleTriggerRefresh} />
          )}
        </main>
      </div>

      {repLookupOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-white border border-slate-200 rounded-lg shadow-lg overflow-hidden">
            <div className="bg-[#082454] px-4 py-3 text-white flex items-center justify-between">
              <h3 className="text-xs font-bold tracking-wide">
                Conferir Base Clientes x Representantes
              </h3>
              <button
                type="button"
                onClick={() => setRepLookupOpen(false)}
                className="text-slate-300 hover:text-white p-0.5"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 space-y-3 text-xs">
              {repMeta && (
                <div className="grid grid-cols-3 gap-2 bg-slate-50 border border-slate-200 rounded-md p-2.5">
                  <div>
                    <div className="text-[10px] text-slate-500">Linhas lidas</div>
                    <div className="font-mono-num font-bold text-[#082454]">
                      {formatNumber(repMeta.totalLinhasLidas || repMeta.totalVinculos)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500">Vínculos salvos</div>
                    <div className="font-mono-num font-bold text-[#0047B3]">
                      {formatNumber(repMeta.totalVinculos)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-500">Clientes únicos</div>
                    <div className="font-mono-num font-bold text-emerald-700">
                      {formatNumber(repMeta.totalClientes)}
                    </div>
                  </div>
                </div>
              )}

              <form onSubmit={handleSearchClienteRep} className="flex gap-2">
                <input
                  type="text"
                  value={repSearchCode}
                  onChange={(e) => setRepSearchCode(e.target.value)}
                  placeholder="Digite o código do cliente (ex.: 173108)..."
                  className="flex-1 h-9 px-3 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-[#0047B3]"
                />
                <button
                  type="submit"
                  disabled={repSearchLoading}
                  className="h-9 px-3.5 text-xs font-semibold text-white bg-[#0047B3] hover:bg-[#003585] disabled:opacity-60 rounded-md"
                >
                  {repSearchLoading ? 'Buscando...' : 'Consultar'}
                </button>
              </form>

              {repSearchError && (
                <div className="p-2.5 bg-red-50 border border-red-200 rounded text-red-700">
                  {repSearchError}
                </div>
              )}

              {repSearchResult && (
                <div className="border border-slate-200 rounded-md p-3">
                  <div className="font-semibold text-[#082454] mb-1.5">
                    Cliente <span className="font-mono-num">{repSearchResult.codigo}</span>
                  </div>
                  {repSearchResult.representantes.length === 0 ? (
                    <p className="text-slate-500">
                      Nenhum representante associado a este código na base importada.
                    </p>
                  ) : (
                    <ul className="space-y-1">
                      {repSearchResult.representantes.map((r, i) => (
                        <li key={`${r.codigoRep}-${i}`} className="flex items-center gap-2">
                          <span className="font-mono-num font-bold text-[#0047B3]">
                            {r.codigoRep || '—'}
                          </span>
                          <span className="text-slate-400">—</span>
                          <span className="font-medium text-slate-800">{r.nomeRep || '—'}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
