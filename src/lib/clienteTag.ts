import type { LancamentoChapaDTO } from '../shared/types.ts';

const CLIENTE_TAG_RE = /^\[Cliente:\s*([^\]]+)\]\s*(.*)$/s;

export function formatClienteTag(cliente?: string, razaoSocial?: string): string {
  const cod = (cliente ?? '').trim();
  const razao = (razaoSocial ?? '').trim();
  if (cod && razao) return `${cod} — ${razao}`;
  return razao || cod;
}

export function splitClienteObservacao(rawObs: string): {
  clienteTag: string;
  obsText: string;
} {
  const match = (rawObs ?? '').trim().match(CLIENTE_TAG_RE);
  if (match) {
    return {
      clienteTag: (match[1] ?? '').trim(),
      obsText: (match[2] ?? '').trim(),
    };
  }
  return { clienteTag: '', obsText: rawObs ?? '' };
}

export function buildClienteObservacao(clienteTag: string, obsText: string): string {
  const cleanClient = clienteTag.trim();
  const cleanObs = obsText.trim();
  if (!cleanClient) return cleanObs;
  if (cleanObs.toLowerCase().startsWith('[cliente:')) return cleanObs;
  return cleanObs ? `[Cliente: ${cleanClient}] ${cleanObs}` : `[Cliente: ${cleanClient}]`;
}

export function lancamentoMatchesCliente(
  lanc: Pick<LancamentoChapaDTO, 'observacao'>,
  cliente?: string,
  razaoSocial?: string,
): boolean {
  const { clienteTag } = splitClienteObservacao(lanc.observacao || '');
  if (!clienteTag) return false;

  const tagLower = clienteTag.toLowerCase();
  const fullLabel = formatClienteTag(cliente, razaoSocial).toLowerCase();
  if (fullLabel && tagLower === fullLabel) return true;

  const cod = (cliente ?? '').trim().toLowerCase();
  const razao = (razaoSocial ?? '').trim().toLowerCase();
  if (cod && (tagLower === cod || tagLower.startsWith(`${cod} `))) return true;
  if (razao && (tagLower === razao || tagLower.endsWith(` ${razao}`))) return true;
  return false;
}
