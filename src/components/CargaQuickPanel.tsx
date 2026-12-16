import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Edit2,
  ExternalLink,
  Eye,
  MapPin,
  Package,
  Plus,
  Search,
  Trash2,
  Truck,
  UserCheck,
  X,
} from 'lucide-react';
import {
  buildClienteObservacao,
  formatClienteTag,
  lancamentoMatchesCliente,
  splitClienteObservacao,
} from '../lib/clienteTag.ts';
import { authFetch, readJsonSafe } from '../lib/firebase.ts';
import {
  formatBRL,
  formatDateIsoToBr,
  formatNumber,
  formatPercent,
} from '../lib/format.ts';
import type {
  AppUserDTO,
  CargaResumo,
  ChapaCadastroDTO,
  LancamentoChapaDTO,
} from '../shared/types.ts';
import { ChapaModal } from './ChapaModal.tsx';
import { PedidoModal } from './PedidoModal.tsx';

interface CargaQuickPanelProps {
  cargaId: number;
  initialCarga?: CargaResumo | null;
  currentUser: AppUserDTO;
  chapasCadastrados: ChapaCadastroDTO[];
  defaultValorPadrao: number;
  refreshTrigger?: number;
  initialTab?: 'chapa' | 'pedidos';
  onClose: () => void;
  onChanged: () => void;
  onOpenFullDetail: (cargaId: number) => void;
}

interface PedidoResumo {
  id: number;
  sequencia: string;
  nroOrdem: string;
  cliente?: string;
  razaoSocial: string;
  cidade: string;
  uf: string;
  volumes: number;
  total: number;
  entregue?: string;
}

export function CargaQuickPanel({
  cargaId,
  initialCarga = null,
  currentUser,
  chapasCadastrados,
  defaultValorPadrao,
  refreshTrigger = 0,
  initialTab = 'chapa',
  onClose,
  onChanged,
  onOpenFullDetail,
}: CargaQuickPanelProps) {
  const [carga, setCarga] = useState<CargaResumo | null>(initialCarga);
  const [lancamentos, setLancamentos] = useState<LancamentoChapaDTO[]>([]);
  const [pedidos, setPedidos] = useState<PedidoResumo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [activeTab, setActiveTab] = useState<'chapa' | 'pedidos'>(initialTab);

  // Pedidos filter inside the load
  const [pedidoSearch, setPedidoSearch] = useState('');
  const [pedidoClienteFilter, setPedidoClienteFilter] = useState('');
  const [pedidoChapaStatus, setPedidoChapaStatus] = useState<'TODOS' | 'COM_CHAPA' | 'SEM_CHAPA'>(
    'TODOS',
  );
  const [selectedPedidoId, setSelectedPedidoId] = useState<number | null>(null);

  // Inline fast launch form state
  const ativos = chapasCadastrados.filter((c) => c.ativo);
  const [tipoChapa, setTipoChapa] = useState<'CADASTRADO' | 'EVENTUAL'>(
    ativos.length > 0 ? 'CADASTRADO' : 'EVENTUAL',
  );
  const [selectedChapaId, setSelectedChapaId] = useState<string>('');
  const [nomeChapa, setNomeChapa] = useState('');
  const [quantidade, setQuantidade] = useState(1);
  const [valorIndividual, setValorIndividual] = useState(defaultValorPadrao);
  const [dataServico, setDataServico] = useState(new Date().toISOString().slice(0, 10));
  const [selectedClienteTag, setSelectedClienteTag] = useState('');
  const [observacao, setObservacao] = useState('');
  const [saving, setSaving] = useState(false);

  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [editingLanc, setEditingLanc] = useState<LancamentoChapaDTO | null>(null);
  const nomeInputRef = useRef<HTMLInputElement | null>(null);

  const canWrite = currentUser.permissao !== 'VISUALIZADOR';

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab, cargaId]);

  const clientesNaCarga = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const p of pedidos) {
      const label = formatClienteTag(p.cliente, p.razaoSocial);
      if (!label) continue;
      const key = label.toUpperCase();
      if (!seen.has(key)) {
        seen.add(key);
        list.push(label);
      }
    }
    return list;
  }, [pedidos]);

  const getChapasDoPedido = useCallback(
    (p: PedidoResumo) =>
      lancamentos.filter((l) => lancamentoMatchesCliente(l, p.cliente, p.razaoSocial)),
    [lancamentos],
  );

  const filteredPedidos = useMemo(() => {
    const needle = pedidoSearch.trim().toLowerCase();
    const clienteNeedle = pedidoClienteFilter.trim().toLowerCase();
    return pedidos.filter((p) => {
      const clLabel = formatClienteTag(p.cliente, p.razaoSocial);
      if (clienteNeedle) {
        const hitCliente =
          clLabel.toLowerCase().includes(clienteNeedle) ||
          (p.cliente ?? '').toLowerCase().includes(clienteNeedle) ||
          (p.razaoSocial ?? '').toLowerCase().includes(clienteNeedle);
        if (!hitCliente) return false;
      }
      if (needle) {
        const match =
          (p.cliente ?? '').toLowerCase().includes(needle) ||
          (p.razaoSocial ?? '').toLowerCase().includes(needle) ||
          (p.nroOrdem ?? '').toLowerCase().includes(needle) ||
          (p.cidade ?? '').toLowerCase().includes(needle) ||
          clLabel.toLowerCase().includes(needle);
        if (!match) return false;
      }
      if (pedidoChapaStatus !== 'TODOS') {
        const hasChapa = getChapasDoPedido(p).length > 0;
        if (pedidoChapaStatus === 'COM_CHAPA' && !hasChapa) return false;
        if (pedidoChapaStatus === 'SEM_CHAPA' && hasChapa) return false;
      }
      return true;
    });
  }, [pedidos, pedidoSearch, pedidoClienteFilter, pedidoChapaStatus, getChapasDoPedido]);

  const loadCarga = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
        setError('');
      }
      try {
        const res = await authFetch(`/api/cargas/${cargaId}`);
        const json = await readJsonSafe<{
          error?: string;
          carga?: CargaResumo;
          lancamentos?: LancamentoChapaDTO[];
          pedidos?: PedidoResumo[];
        }>(res);
        if (!res.ok) throw new Error(json.error || 'Erro ao carregar carga.');
        if (json.carga) setCarga(json.carga);
        setLancamentos(json.lancamentos ?? []);
        setPedidos(json.pedidos ?? []);
      } catch (err) {
        if (!silent) {
          setError(err instanceof Error ? err.message : 'Erro ao carregar carga.');
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [cargaId],
  );

  // Only reset form fields when switching to a different cargaId
  useEffect(() => {
    setCarga(initialCarga ?? null);
    setLancamentos([]);
    setPedidos([]);
    setSuccessMsg('');
    setConfirmDeleteId(null);
    setTipoChapa(chapasCadastrados.some((c) => c.ativo) ? 'CADASTRADO' : 'EVENTUAL');
    setNomeChapa('');
    setSelectedChapaId('');
    setQuantidade(1);
    setValorIndividual(defaultValorPadrao);
    setSelectedClienteTag('');
    setObservacao('');
    setPedidoSearch('');
    setPedidoClienteFilter('');
    setPedidoChapaStatus('TODOS');
    void loadCarga(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cargaId]);

  // Silent background refresh when multi-PC sync triggers
  useEffect(() => {
    if (refreshTrigger > 0) {
      void loadCarga(true);
    }
  }, [refreshTrigger, loadCarga]);

  const handlePickChapa = (ch: ChapaCadastroDTO) => {
    setTipoChapa('CADASTRADO');
    setSelectedChapaId(String(ch.id));
    setNomeChapa(ch.nome);
    if (ch.valorPadrao > 0) {
      setValorIndividual(ch.valorPadrao);
    } else {
      setValorIndividual(defaultValorPadrao);
    }
  };

  const handleSelectDropdown = (idStr: string) => {
    setSelectedChapaId(idStr);
    const found = ativos.find((c) => String(c.id) === idStr);
    if (found) {
      setTipoChapa('CADASTRADO');
      setNomeChapa(found.nome);
      if (found.valorPadrao > 0) setValorIndividual(found.valorPadrao);
    }
  };

  const handleSelectClienteParaChapa = (clTag: string) => {
    setSelectedClienteTag(clTag);
    setActiveTab('chapa');
    setSuccessMsg('');
    setTimeout(() => {
      nomeInputRef.current?.focus();
    }, 50);
  };

  const valorTotalPreview =
    Math.round(Math.max(1, quantidade) * Math.max(0, valorIndividual) * 100) / 100;
  const impactoPercentual =
    carga && carga.valorTotal > 0
      ? Math.round((valorTotalPreview / carga.valorTotal) * 10000) / 100
      : 0;

  const handleQuickSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!carga || !canWrite) return;
    if (!nomeChapa.trim()) {
      setError('Selecione ou digite o nome do chapa.');
      return;
    }

    setSaving(true);
    setError('');
    setSuccessMsg('');
    try {
      const res = await authFetch('/api/lancamentos', {
        method: 'POST',
        body: JSON.stringify({
          cargaId: carga.id,
          chapaId: tipoChapa === 'CADASTRADO' && selectedChapaId ? Number(selectedChapaId) : null,
          tipoChapa,
          nomeChapa: nomeChapa.trim().toUpperCase(),
          quantidade: Math.max(1, Math.trunc(quantidade)),
          valorIndividual: Math.max(0, Number(valorIndividual) || 0),
          dataServico,
          observacao: buildClienteObservacao(selectedClienteTag, observacao),
          responsavel: currentUser.nome,
        }),
      });
      const json = await readJsonSafe<{ error?: string }>(res);
      if (!res.ok) throw new Error(json.error || 'Falha ao salvar chapa.');

      const savedClient = selectedClienteTag;
      setNomeChapa('');
      setSelectedChapaId('');
      setQuantidade(1);
      setSelectedClienteTag('');
      setObservacao('');
      setSuccessMsg(
        savedClient
          ? `Chapa lançado para o cliente ${savedClient}.`
          : 'Chapa lançado na carga com sucesso.',
      );
      await loadCarga(true);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao registrar chapa.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: number) => {
    try {
      const res = await authFetch(`/api/lancamentos/${id}`, { method: 'DELETE' });
      const json = await readJsonSafe<{ error?: string }>(res);
      if (!res.ok) throw new Error(json.error || 'Erro ao excluir lançamento.');
      setConfirmDeleteId(null);
      await loadCarga(true);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao excluir.');
    }
  };

  return (
    <div className="bg-white border border-slate-200 rounded-lg overflow-hidden flex flex-col">
      {/* Header */}
      <div className="bg-[#0B1F3A] text-white px-4 py-3 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-[11px] text-blue-200">
            <Truck className="w-3.5 h-3.5 shrink-0" />
            <span>Painel da Carga</span>
            {carga && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  {carga.mes} {carga.ano || ''}
                </span>
              </>
            )}
          </div>
          <h3 className="text-base font-bold font-mono-num tracking-tight mt-0.5 truncate">
            {carga ? `Carga ${carga.codigoCarga}` : 'Carregando...'}
          </h3>
          {carga && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-300 mt-1">
              <span>{carga.motorista || 'Motorista N/I'}</span>
              {carga.placa && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono-num">{carga.placa}</span>
                </>
              )}
              {carga.cidadePrincipal && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="inline-flex items-center gap-1">
                    <MapPin className="w-3 h-3" />
                    {carga.cidadePrincipal}/{carga.ufPrincipal}
                  </span>
                </>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {carga && (
            <button
              type="button"
              onClick={() => onOpenFullDetail(carga.id)}
              title="Abrir ficha completa da carga"
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-blue-200 hover:text-white hover:bg-white/10 rounded transition-colors whitespace-nowrap"
            >
              <ExternalLink className="w-3 h-3" />
              Completa
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar painel"
            className="p-1 text-slate-300 hover:text-white hover:bg-white/10 rounded transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Mode Switcher Tabs: Lançar Chapa vs Pedidos & Clientes da Carga */}
      {carga && (
        <div className="grid grid-cols-2 border-b border-slate-200 bg-slate-50 text-xs font-semibold">
          <button
            type="button"
            onClick={() => setActiveTab('chapa')}
            className={`py-2.5 px-3 flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
              activeTab === 'chapa'
                ? 'border-[#1D63DC] text-[#1D63DC] bg-white'
                : 'border-transparent text-slate-600 hover:text-[#0B1F3A]'
            }`}
          >
            <UserCheck className="w-3.5 h-3.5" />
            <span>Chapas ({lancamentos.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('pedidos')}
            className={`py-2.5 px-3 flex items-center justify-center gap-1.5 border-b-2 transition-colors ${
              activeTab === 'pedidos'
                ? 'border-[#1D63DC] text-[#1D63DC] bg-white'
                : 'border-transparent text-slate-600 hover:text-[#0B1F3A]'
            }`}
          >
            <Package className="w-3.5 h-3.5" />
            <span>
              Pedidos / Clientes ({loading && pedidos.length === 0 ? carga.qtdPedidos : pedidos.length})
            </span>
          </button>
        </div>
      )}

      {loading && !carga ? (
        <div className="p-8 text-center text-xs text-slate-500">Carregando dados da carga...</div>
      ) : !carga ? (
        <div className="p-6 text-xs text-red-600">{error || 'Carga não encontrada.'}</div>
      ) : (
        <div className="divide-y divide-slate-200 overflow-y-auto max-h-[calc(100vh-230px)]">
          {/* Live Financial Summary */}
          <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 bg-slate-50/70">
            <div className="p-3">
              <span className="text-[11px] text-slate-500 block">Valor Carga</span>
              <span className="text-xs font-bold text-[#0B1F3A] font-mono-num">
                {formatBRL(carga.valorTotal)}
              </span>
            </div>
            <div className="p-3">
              <span className="text-[11px] text-slate-500 block">Qtd. Chapas</span>
              <span className="text-xs font-bold text-[#0B1F3A] font-mono-num">
                {formatNumber(carga.qtdChapas)}
              </span>
            </div>
            <div className="p-3">
              <span className="text-[11px] text-slate-500 block">Custo Chapas</span>
              <span className="text-xs font-bold text-amber-800 font-mono-num">
                {formatBRL(carga.valorTotalChapas)}
              </span>
            </div>
            <div className="p-3">
              <span className="text-[11px] text-slate-500 block">% Custo</span>
              <span className="text-xs font-bold text-[#1D63DC] font-mono-num">
                {formatPercent(carga.percentualChapas)}
              </span>
            </div>
          </div>

          {activeTab === 'pedidos' ? (
            /* TAB: Pedidos & Clientes inside this load with dedicated client filter */
            <div className="p-4 space-y-3">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-xs font-bold text-[#0B1F3A]">
                    Pedidos desta Carga ({filteredPedidos.length} de {pedidos.length})
                  </h4>
                  <button
                    type="button"
                    onClick={() => onOpenFullDetail(carga.id)}
                    className="text-[11px] font-semibold text-[#1D63DC] hover:underline"
                  >
                    Abrir tela cheia
                  </button>
                </div>

                {/* Filter orders inside load by client */}
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={pedidoSearch}
                    onChange={(e) => setPedidoSearch(e.target.value)}
                    placeholder="Filtrar pedido por cliente (cód. ou nome), ordem, cidade..."
                    className="w-full h-8 pl-8 pr-7 text-xs bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-[#1D63DC]"
                  />
                  {pedidoSearch && (
                    <button
                      type="button"
                      onClick={() => setPedidoSearch('')}
                      aria-label="Limpar busca"
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                {clientesNaCarga.length > 0 && (
                  <div className="relative">
                    <input
                      type="text"
                      list="panel-carga-clientes-list"
                      aria-label="Filtrar por cliente da carga"
                      value={pedidoClienteFilter}
                      onChange={(e) => setPedidoClienteFilter(e.target.value)}
                      placeholder={`Todos os clientes desta carga (${clientesNaCarga.length}) — digite ou selecione...`}
                      className={`w-full h-8 pl-2.5 ${pedidoClienteFilter ? 'pr-7' : 'pr-2.5'} text-xs bg-slate-50 border border-slate-200 rounded-md text-slate-800 focus:outline-none focus:border-[#1D63DC]`}
                    />
                    {pedidoClienteFilter && (
                      <button
                        type="button"
                        onClick={() => setPedidoClienteFilter('')}
                        aria-label="Limpar cliente da carga"
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                    <datalist id="panel-carga-clientes-list">
                      {clientesNaCarga.map((cl) => (
                        <option key={cl} value={cl} />
                      ))}
                    </datalist>
                  </div>
                )}

                <div className="grid grid-cols-3 gap-1 p-0.5 bg-slate-100 rounded text-[11px]">
                  {[
                    { key: 'TODOS' as const, label: 'Todos' },
                    { key: 'SEM_CHAPA' as const, label: 'Sem Chapa' },
                    { key: 'COM_CHAPA' as const, label: 'Com Chapa' },
                  ].map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => setPedidoChapaStatus(opt.key)}
                      className={`py-1 rounded font-medium transition-colors ${
                        pedidoChapaStatus === opt.key
                          ? 'bg-white text-[#0B1F3A] shadow-xs'
                          : 'text-slate-600'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {loading && pedidos.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-500 border border-slate-200 rounded-md bg-slate-50/50">
                  Carregando pedidos da carga...
                </div>
              ) : filteredPedidos.length === 0 ? (
                <div className="py-6 text-center text-xs text-slate-400 border border-dashed border-slate-200 rounded-md">
                  Nenhum pedido encontrado com esse filtro de cliente.
                </div>
              ) : (
                <div className="divide-y divide-slate-100 border border-slate-200 rounded-md">
                  {filteredPedidos.map((p) => {
                    const clTag = formatClienteTag(p.cliente, p.razaoSocial);
                    const chapasCliente = getChapasDoPedido(p);
                    return (
                      <div key={p.id} className="p-2.5 space-y-1.5 text-[11px] hover:bg-slate-50/70">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-semibold text-[#0B1F3A] leading-snug break-words">
                              {p.cliente ? (
                                <span className="font-mono-num text-[#1D63DC] mr-1.5">
                                  {p.cliente}
                                </span>
                              ) : null}
                              {p.razaoSocial || '—'}
                            </div>
                            <div className="text-slate-500 font-mono-num mt-0.5">
                              Ord. {p.nroOrdem || '—'} · Seq. {p.sequencia || '—'} · {p.cidade}/
                              {p.uf}
                            </div>
                          </div>
                          <div className="text-right shrink-0 font-mono-num">
                            <div className="font-bold text-[#0B1F3A]">{formatBRL(p.total)}</div>
                            <div className="text-slate-400">
                              {formatNumber(p.volumes, 0)} vol.
                            </div>
                          </div>
                        </div>

                        {chapasCliente.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {chapasCliente.map((ch) => (
                              <span
                                key={ch.id}
                                className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold bg-emerald-50 border border-emerald-200 text-emerald-800 rounded"
                              >
                                <Check className="w-2.5 h-2.5" />
                                {ch.nomeChapa} ({formatBRL(ch.valorTotal)})
                              </span>
                            ))}
                          </div>
                        )}

                        <div className="flex items-center justify-between gap-2 pt-0.5">
                          <button
                            type="button"
                            onClick={() => setSelectedPedidoId(p.id)}
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 hover:text-[#1D63DC]"
                          >
                            <Eye className="w-3 h-3" />
                            Ver pedido completo
                          </button>

                          {canWrite && clTag && (
                            <button
                              type="button"
                              onClick={() => handleSelectClienteParaChapa(clTag)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded bg-[#1D63DC] text-white hover:bg-[#1752ba] transition-colors"
                            >
                              <Plus className="w-3 h-3" />
                              {chapasCliente.length > 0 ? 'Adicionar Chapa' : 'Colocar Chapa'}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            /* TAB: Fast Inline Chapa Form + Registered Chapas on Load */
            <>
              {canWrite && (
                <form onSubmit={handleQuickSubmit} className="p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="text-xs font-bold text-[#0B1F3A] flex items-center gap-1.5">
                      <Plus className="w-3.5 h-3.5 text-[#1D63DC]" />
                      Lançar Chapa nesta Carga
                    </h4>
                    <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded text-[11px]">
                      <button
                        type="button"
                        onClick={() => setTipoChapa('CADASTRADO')}
                        className={`px-2 py-1 rounded font-medium transition-colors ${
                          tipoChapa === 'CADASTRADO'
                            ? 'bg-white text-[#0B1F3A] shadow-xs'
                            : 'text-slate-600'
                        }`}
                      >
                        Cadastrado
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setTipoChapa('EVENTUAL');
                          setSelectedChapaId('');
                        }}
                        className={`px-2 py-1 rounded font-medium transition-colors ${
                          tipoChapa === 'EVENTUAL'
                            ? 'bg-white text-[#0B1F3A] shadow-xs'
                            : 'text-slate-600'
                        }`}
                      >
                        Eventual
                      </button>
                    </div>
                  </div>

                  {error && (
                    <div className="p-2.5 bg-red-50 border border-red-200 rounded text-xs text-red-700">
                      {error}
                    </div>
                  )}

                  {successMsg && (
                    <div className="p-2.5 bg-emerald-50 border border-emerald-200 rounded text-xs text-emerald-800 flex items-center gap-1.5">
                      <Check className="w-3.5 h-3.5 shrink-0" />
                      <span>{successMsg}</span>
                    </div>
                  )}

                  {/* Selected Client Banner / Selector */}
                  {clientesNaCarga.length > 0 && (
                    <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-md space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-[11px] font-semibold text-slate-700">
                          Cliente que vai usar o Chapa
                        </label>
                        <button
                          type="button"
                          onClick={() => setActiveTab('pedidos')}
                          className="text-[11px] font-semibold text-[#1D63DC] hover:underline"
                        >
                          Filtrar pedidos ({pedidos.length})
                        </button>
                      </div>
                      <div className="relative">
                        <input
                          type="text"
                          list="panel-chapa-clientes-list"
                          aria-label="Cliente que vai usar o Chapa"
                          value={selectedClienteTag}
                          onChange={(e) => setSelectedClienteTag(e.target.value)}
                          placeholder="Carga geral / digite cód. ou nome do cliente..."
                          className={`w-full h-8 pl-2.5 ${selectedClienteTag ? 'pr-7' : 'pr-2.5'} text-xs rounded-md border focus:outline-none focus:border-[#1D63DC] ${
                            selectedClienteTag
                              ? 'bg-blue-50 border-blue-300 text-[#0B1F3A] font-semibold'
                              : 'bg-white border-slate-300 text-slate-700'
                          }`}
                        />
                        {selectedClienteTag && (
                          <button
                            type="button"
                            onClick={() => setSelectedClienteTag('')}
                            aria-label="Limpar cliente do chapa"
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <datalist id="panel-chapa-clientes-list">
                          {clientesNaCarga.map((cl) => (
                            <option key={cl} value={cl} />
                          ))}
                        </datalist>
                      </div>
                    </div>
                  )}

                  {/* Quick pick chips for registered chapas */}
                  {tipoChapa === 'CADASTRADO' && ativos.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap gap-1.5">
                        {ativos.slice(0, 6).map((ch) => {
                          const active = selectedChapaId === String(ch.id);
                          return (
                            <button
                              key={ch.id}
                              type="button"
                              onClick={() => handlePickChapa(ch)}
                              className={`px-2.5 py-1 text-[11px] rounded-md border transition-colors text-left ${
                                active
                                  ? 'bg-[#1D63DC] border-[#1D63DC] text-white font-semibold'
                                  : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-blue-50 hover:border-blue-200'
                              }`}
                            >
                              {ch.apelido || ch.nome}
                              {ch.valorPadrao > 0 && (
                                <span
                                  className={`ml-1 font-mono-num ${active ? 'text-blue-100' : 'text-slate-500'}`}
                                >
                                  {formatBRL(ch.valorPadrao)}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                      {ativos.length > 6 && (
                        <select
                          value={selectedChapaId}
                          onChange={(e) => handleSelectDropdown(e.target.value)}
                          className="w-full h-8 px-2.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-[#1D63DC]"
                        >
                          <option value="">Ou escolha outro chapa cadastrado...</option>
                          {ativos.map((ch) => (
                            <option key={ch.id} value={String(ch.id)}>
                              {ch.nome} {ch.valorPadrao > 0 ? `— ${formatBRL(ch.valorPadrao)}` : ''}
                            </option>
                          ))}
                        </select>
                      )}
                    </div>
                  )}

                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Nome do Chapa *
                    </label>
                    <input
                      ref={nomeInputRef}
                      type="text"
                      required
                      value={nomeChapa}
                      onChange={(e) => setNomeChapa(e.target.value)}
                      placeholder="Ex.: CARLOS ALBERTO"
                      className="w-full h-9 px-3 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-[#1D63DC]"
                    />
                  </div>

                  <div className="grid grid-cols-12 gap-2 items-end">
                    <div className="col-span-5">
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                        Quantidade
                      </label>
                      <div className="flex items-center gap-1">
                        {[1, 2, 3].map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => setQuantidade(n)}
                            className={`h-9 w-8 text-xs font-mono-num font-semibold rounded border transition-colors ${
                              quantidade === n
                                ? 'bg-[#0B1F3A] border-[#0B1F3A] text-white'
                                : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                            }`}
                          >
                            {n}
                          </button>
                        ))}
                        <input
                          type="number"
                          min={1}
                          value={quantidade}
                          onChange={(e) => setQuantidade(Math.max(1, Number(e.target.value) || 1))}
                          className="w-full min-w-[44px] h-9 px-2 text-xs text-center font-mono-num bg-white border border-slate-300 rounded-md focus:outline-none focus:border-[#1D63DC]"
                        />
                      </div>
                    </div>

                    <div className="col-span-4">
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                        Valor Unit. (R$)
                      </label>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        required
                        value={valorIndividual}
                        onChange={(e) =>
                          setValorIndividual(Math.max(0, Number(e.target.value) || 0))
                        }
                        className="w-full h-9 px-2.5 text-xs font-mono-num bg-white border border-slate-300 rounded-md focus:outline-none focus:border-[#1D63DC]"
                      />
                    </div>

                    <div className="col-span-3">
                      <span className="block text-[11px] font-semibold text-slate-700 mb-1">
                        Total
                      </span>
                      <div className="h-9 px-2 flex items-center justify-end bg-blue-50 border border-blue-200 rounded-md text-xs font-bold text-[#0B1F3A] font-mono-num">
                        {formatBRL(valorTotalPreview)}
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-12 gap-2">
                    <div className="col-span-5">
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                        Data Serviço
                      </label>
                      <input
                        type="date"
                        value={dataServico}
                        onChange={(e) => setDataServico(e.target.value)}
                        className="w-full h-8 px-2 text-xs font-mono-num bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-[#1D63DC]"
                      />
                    </div>
                    <div className="col-span-7">
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                        Observação (opcional)
                      </label>
                      <input
                        type="text"
                        value={observacao}
                        onChange={(e) => setObservacao(e.target.value)}
                        placeholder="Recibo, horário, ocorrência..."
                        className="w-full h-8 px-2.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-[#1D63DC]"
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1">
                    <span className="text-[11px] text-slate-500 font-mono-num">
                      Impacto na carga: +{formatPercent(impactoPercentual)}
                    </span>
                    <button
                      type="submit"
                      disabled={saving}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#1D63DC] hover:bg-[#1752ba] disabled:opacity-60 rounded-md transition-colors whitespace-nowrap"
                    >
                      <UserCheck className="w-3.5 h-3.5" />
                      {saving ? 'Salvando...' : 'Salvar Chapa'}
                    </button>
                  </div>
                </form>
              )}

              {/* Chapas already attached to this load */}
              <div className="p-4 space-y-2.5">
                <h4 className="text-xs font-bold text-[#0B1F3A]">
                  Chapas Registrados nesta Carga ({lancamentos.length})
                </h4>

                {loading && lancamentos.length === 0 ? (
                  <div className="py-4 text-center text-xs text-slate-500 border border-slate-200 rounded-md bg-slate-50/50">
                    Carregando chapas da carga...
                  </div>
                ) : lancamentos.length === 0 ? (
                  <div className="py-4 text-center text-xs text-slate-400 border border-dashed border-slate-200 rounded-md">
                    Nenhum chapa lançado ainda nesta carga.
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 border border-slate-200 rounded-md">
                    {lancamentos.map((l) => {
                      const { clienteTag, obsText } = splitClienteObservacao(l.observacao || '');
                      return (
                        <div
                          key={l.id}
                          className="p-2.5 flex items-start justify-between gap-2 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="font-semibold text-[#0B1F3A] truncate">
                              {l.nomeChapa}
                            </div>
                            <div className="text-[11px] text-slate-500 font-mono-num mt-0.5">
                              {l.quantidade}x {formatBRL(l.valorIndividual)} ={' '}
                              <strong className="text-amber-800">{formatBRL(l.valorTotal)}</strong>{' '}
                              · {formatDateIsoToBr(l.dataServico)}
                            </div>
                            {clienteTag && (
                              <div className="mt-1 inline-block px-1.5 py-0.5 text-[10px] font-semibold bg-blue-50 border border-blue-200 text-[#1D63DC] rounded max-w-full truncate">
                                Cliente: {clienteTag}
                              </div>
                            )}
                            {obsText && (
                              <div className="text-[11px] text-slate-500 truncate mt-0.5">
                                {obsText}
                              </div>
                            )}
                          </div>

                          {canWrite && (
                            <div className="shrink-0 flex items-center gap-1">
                              {confirmDeleteId === l.id ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => handleDelete(l.id)}
                                    className="px-2 py-1 text-[10px] font-semibold bg-red-600 text-white rounded"
                                  >
                                    Excluir
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteId(null)}
                                    className="px-2 py-1 text-[10px] bg-slate-200 text-slate-700 rounded"
                                  >
                                    Não
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => setEditingLanc(l)}
                                    title="Editar lançamento"
                                    className="p-1 text-slate-500 hover:text-[#1D63DC]"
                                  >
                                    <Edit2 className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteId(l.id)}
                                    title="Remover lançamento"
                                    className="p-1 text-slate-500 hover:text-red-600"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {editingLanc && carga && (
        <ChapaModal
          open={true}
          cargaId={carga.id}
          codigoCarga={carga.codigoCarga}
          defaultResponsavel={currentUser.nome}
          defaultValorPadrao={defaultValorPadrao}
          editing={editingLanc}
          chapasCadastrados={chapasCadastrados}
          clientesNaCarga={clientesNaCarga}
          onClose={() => setEditingLanc(null)}
          onSaved={() => {
            void loadCarga(true);
            onChanged();
          }}
        />
      )}

      <PedidoModal
        pedidoId={selectedPedidoId}
        onClose={() => setSelectedPedidoId(null)}
        onOpenCarga={onOpenFullDetail}
      />
    </div>
  );
}
