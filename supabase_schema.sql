-- Schema SQL para Supabase (PostgreSQL) - CONTROLE DE CHAPAS
-- Execute este script no SQL Editor do seu projeto Supabase (Dashboard -> SQL Editor -> New query -> Run)

CREATE TABLE IF NOT EXISTS public.users (
  id BIGSERIAL PRIMARY KEY,
  uid TEXT UNIQUE NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  nome TEXT NOT NULL,
  permissao TEXT NOT NULL DEFAULT 'OPERADOR' CHECK (permissao IN ('ADMIN', 'GESTOR', 'OPERADOR', 'VISUALIZADOR')),
  ativo BOOLEAN NOT NULL DEFAULT TRUE,
  ultimo_acesso TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.cargas (
  id BIGSERIAL PRIMARY KEY,
  chave_carga TEXT UNIQUE NOT NULL,
  codigo_carga TEXT NOT NULL,
  ano INTEGER NOT NULL DEFAULT 0,
  mes TEXT NOT NULL DEFAULT '',
  semana TEXT NOT NULL DEFAULT '',
  motorista TEXT NOT NULL DEFAULT '',
  placa TEXT NOT NULL DEFAULT '',
  data_referencia TEXT NOT NULL DEFAULT '',
  cidade_principal TEXT NOT NULL DEFAULT '',
  uf_principal TEXT NOT NULL DEFAULT '',
  qtd_pedidos INTEGER NOT NULL DEFAULT 0,
  qtd_clientes INTEGER NOT NULL DEFAULT 0,
  total_volumes DOUBLE PRECISION NOT NULL DEFAULT 0,
  peso_total DOUBLE PRECISION NOT NULL DEFAULT 0,
  valor_total DOUBLE PRECISION NOT NULL DEFAULT 0,
  conferencia_pendente BOOLEAN NOT NULL DEFAULT FALSE,
  ausente_ultima_importacao BOOLEAN NOT NULL DEFAULT FALSE,
  observacoes TEXT NOT NULL DEFAULT '',
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.pedidos (
  id BIGSERIAL PRIMARY KEY,
  chave_unica TEXT UNIQUE NOT NULL,
  carga_id BIGINT NOT NULL REFERENCES public.cargas(id) ON DELETE CASCADE,
  importacao_id BIGINT NOT NULL DEFAULT 0,
  hash_conteudo TEXT NOT NULL DEFAULT '',
  presente_ultima_importacao BOOLEAN NOT NULL DEFAULT TRUE,
  mes TEXT NOT NULL DEFAULT '',
  semana TEXT NOT NULL DEFAULT '',
  motorista TEXT NOT NULL DEFAULT '',
  placa TEXT NOT NULL DEFAULT '',
  sequencia TEXT NOT NULL DEFAULT '',
  tipo_ordem TEXT NOT NULL DEFAULT '',
  nro_ordem TEXT NOT NULL DEFAULT '',
  cliente TEXT NOT NULL DEFAULT '',
  razao_social TEXT NOT NULL DEFAULT '',
  volumes DOUBLE PRECISION NOT NULL DEFAULT 0,
  praca TEXT NOT NULL DEFAULT '',
  total DOUBLE PRECISION NOT NULL DEFAULT 0,
  rota TEXT NOT NULL DEFAULT '',
  endereco TEXT NOT NULL DEFAULT '',
  cidade TEXT NOT NULL DEFAULT '',
  uf TEXT NOT NULL DEFAULT '',
  tipo1 TEXT NOT NULL DEFAULT '',
  tipo2 TEXT NOT NULL DEFAULT '',
  entregas DOUBLE PRECISION NOT NULL DEFAULT 0,
  roteiro TEXT NOT NULL DEFAULT '',
  roteiro2 TEXT NOT NULL DEFAULT '',
  populacao TEXT NOT NULL DEFAULT '',
  carga TEXT NOT NULL DEFAULT '',
  cidades_uf TEXT NOT NULL DEFAULT '',
  agendado TEXT NOT NULL DEFAULT '',
  ano INTEGER NOT NULL DEFAULT 0,
  peso DOUBLE PRECISION NOT NULL DEFAULT 0,
  dados TEXT NOT NULL DEFAULT '',
  entregue TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '',
  hora TEXT NOT NULL DEFAULT '',
  faturado TEXT NOT NULL DEFAULT '',
  data_em TEXT NOT NULL DEFAULT '',
  hora_em TEXT NOT NULL DEFAULT '',
  dig TEXT NOT NULL DEFAULT '',
  ent TEXT NOT NULL DEFAULT '',
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.chapas (
  id BIGSERIAL PRIMARY KEY,
  nome TEXT NOT NULL,
  apelido TEXT NOT NULL DEFAULT '',
  telefone TEXT NOT NULL DEFAULT '',
  documento TEXT NOT NULL DEFAULT '',
  cidade TEXT NOT NULL DEFAULT '',
  valor_padrao DOUBLE PRECISION NOT NULL DEFAULT 0,
  observacao TEXT NOT NULL DEFAULT '',
  ativo BOOLEAN NOT NULL DEFAULT TRUE,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.lancamentos_chapas (
  id BIGSERIAL PRIMARY KEY,
  carga_id BIGINT NOT NULL REFERENCES public.cargas(id) ON DELETE CASCADE,
  chapa_id BIGINT NULL REFERENCES public.chapas(id) ON DELETE SET NULL,
  tipo_chapa TEXT NOT NULL CHECK (tipo_chapa IN ('CADASTRADO', 'EVENTUAL')),
  nome_chapa TEXT NOT NULL,
  quantidade INTEGER NOT NULL DEFAULT 1,
  valor_individual DOUBLE PRECISION NOT NULL DEFAULT 0,
  valor_total DOUBLE PRECISION NOT NULL DEFAULT 0,
  data_servico TEXT NOT NULL,
  observacao TEXT NOT NULL DEFAULT '',
  responsavel TEXT NOT NULL,
  usuario_id BIGINT NOT NULL DEFAULT 1,
  excluido BOOLEAN NOT NULL DEFAULT FALSE,
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.importacoes (
  id BIGSERIAL PRIMARY KEY,
  nome_arquivo TEXT NOT NULL,
  usuario_id BIGINT NOT NULL,
  usuario_nome TEXT NOT NULL DEFAULT '',
  usuario_email TEXT NOT NULL DEFAULT '',
  total_linhas INTEGER NOT NULL DEFAULT 0,
  inseridos INTEGER NOT NULL DEFAULT 0,
  atualizados INTEGER NOT NULL DEFAULT 0,
  sem_alteracao INTEGER NOT NULL DEFAULT 0,
  ausentes_na_planilha INTEGER NOT NULL DEFAULT 0,
  cargas_criadas INTEGER NOT NULL DEFAULT 0,
  cargas_atualizadas INTEGER NOT NULL DEFAULT 0,
  inconsistencias INTEGER NOT NULL DEFAULT 0,
  detalhes_inconsistencias JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'CONCLUIDA',
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.historico_alteracoes (
  id BIGSERIAL PRIMARY KEY,
  entidade TEXT NOT NULL,
  entidade_id BIGINT NULL,
  acao TEXT NOT NULL,
  descricao TEXT NOT NULL,
  dados_anteriores JSONB NULL,
  dados_novos JSONB NULL,
  usuario_id BIGINT NOT NULL DEFAULT 1,
  usuario_email TEXT NOT NULL DEFAULT '',
  usuario_nome TEXT NOT NULL DEFAULT '',
  criado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.configuracoes (
  chave TEXT PRIMARY KEY,
  valor TEXT NOT NULL DEFAULT '',
  atualizado_em TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cargas_ano_mes ON public.cargas (ano, mes);
CREATE INDEX IF NOT EXISTS idx_cargas_codigo ON public.cargas (codigo_carga);
CREATE INDEX IF NOT EXISTS idx_pedidos_carga_id ON public.pedidos (carga_id);
CREATE INDEX IF NOT EXISTS idx_pedidos_ano_mes ON public.pedidos (ano, mes);
CREATE INDEX IF NOT EXISTS idx_pedidos_nro_ordem ON public.pedidos (nro_ordem);
CREATE INDEX IF NOT EXISTS idx_lancamentos_carga_id ON public.lancamentos_chapas (carga_id) WHERE excluido = FALSE;
CREATE INDEX IF NOT EXISTS idx_historico_criado_em ON public.historico_alteracoes (criado_em DESC);
CREATE INDEX IF NOT EXISTS idx_importacoes_criado_em ON public.importacoes (criado_em DESC);

-- Ativa RLS em todas as tabelas (o backend usa a Service Role Key com autenticação verificada)
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cargas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pedidos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chapas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lancamentos_chapas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.importacoes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.historico_alteracoes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.configuracoes ENABLE ROW LEVEL SECURITY;

INSERT INTO public.configuracoes (chave, valor) VALUES
  ('nomeEmpresa', 'Operação Logística'),
  ('valorPadraoChapa', '50'),
  ('alertaPercentualMaximo', '3')
ON CONFLICT (chave) DO NOTHING;

GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;

