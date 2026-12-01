import { agarramais, lojas, type Loja } from './agarramais.js';

/**
 * Fechamento da AgarraMais pelo Maestro: atalho para a tela "Registrar Dinheiro" (Movimentações),
 * com a mesma logica e as mesmas rotas dela:
 *  - periodo = mes de referencia inteiro (padrao: mes anterior), do dia 1 00:00 ao ultimo dia 23:59:59;
 *  - por maquina (geradoras de dinheiro da loja): cartao/pix e taxa media vem sozinhos da MachinePay/CompactPay
 *    (GET /registro-dinheiro/machine-pay com apenasAbertas=1), o dinheiro e digitado; salvar (POST /registro-dinheiro)
 *    registra e ja fecha na MachinePay/CompactPay;
 *  - total da loja (registrarTotalLoja): dinheiro, cartao/pix, taxa media e gastos variaveis sao todos digitados.
 */

export type MaquinaAm = { id: string; nome: string; codigo?: string; lojaId: string; geradoraDinheiro?: boolean; machinePayPosId?: string | null; compactPayId?: string | null; ativo?: boolean };
type Registro = { lojaId: string; maquinaId: string | null; registrarTotalLoja: boolean; inicio: string; valorDinheiro: string; valorCartaoPix: string };

const brl = (n: number) => `R$ ${n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pad = (n: number) => String(n).padStart(2, '0');
const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

/** Mes de referencia "AAAA-MM" (padrao: mes anterior, como a tela) e o periodo no formato da tela (hora local, sem fuso). */
export function periodoDoMes(mes?: string) {
  const hoje = new Date(Date.now() - 3 * 3600_000); // Brasilia
  const ref = mes && /^\d{4}-\d{2}$/.test(mes) ? mes : `${hoje.getUTCMonth() === 0 ? hoje.getUTCFullYear() - 1 : hoje.getUTCFullYear()}-${pad(hoje.getUTCMonth() === 0 ? 12 : hoje.getUTCMonth())}`;
  const [ano, m] = ref.split('-').map(Number);
  const ultimo = new Date(Date.UTC(ano, m, 0)).getUTCDate();
  return { mes: ref, inicio: `${ano}-${pad(m)}-01T00:00:00`, fim: `${ano}-${pad(m)}-${pad(ultimo)}T23:59:59`, rotulo: `${pad(m)}/${ano}` };
}

/** Mes (AAAA-MM, horario de Brasilia) de um registro salvo. */
const mesDoRegistro = (iso: string) => { const d = new Date(new Date(iso).getTime() - 3 * 3600_000); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`; };

export async function acharLojas(busca?: string): Promise<Loja[]> {
  const todas = (await lojas()).filter((l) => l.ativo !== false);
  if (!busca || /^(todas|tudo|todas as lojas)$/i.test(busca.trim())) return todas;
  const b = norm(busca);
  const exata = todas.filter((l) => norm(l.nome) === b);
  return exata.length ? exata : todas.filter((l) => norm(l.nome).includes(b));
}

async function maquinasDaLoja(lojaId: string): Promise<MaquinaAm[]> {
  const r: any = await agarramais('/maquinas');
  const lista: MaquinaAm[] = Array.isArray(r) ? r : r.maquinas ?? r.data ?? [];
  // a tela lista as maquinas da loja marcadas como geradoras de dinheiro
  return lista.filter((m) => String(m.lojaId) === String(lojaId) && m.geradoraDinheiro && m.ativo !== false);
}

async function registrosDoMes(mes: string): Promise<Registro[]> {
  const r = await agarramais<Registro[]>(`/registro-dinheiro?fimAPartirDe=${mes}-01`);
  return (r ?? []).filter((x) => mesDoRegistro(x.inicio) === mes);
}

export type LinhaMaquina = {
  maquinaId: string; lojaId: string; loja: string; nome: string;
  automatico: boolean; cartaoPix: number | null; taxaMedia: number | null; fonte?: string;
  jaFechada: boolean; erro?: string;
};

/** O que a tela mostraria para cada maquina da(s) loja(s): valores automaticos do mes e se ja foi registrada. */
export async function previaMaquinas(lojasAlvo: Loja[], mes?: string): Promise<{ periodo: ReturnType<typeof periodoDoMes>; linhas: LinhaMaquina[] }> {
  const periodo = periodoDoMes(mes);
  const registros = await registrosDoMes(periodo.mes);
  const linhas: LinhaMaquina[] = [];
  for (const loja of lojasAlvo) {
    const maqs = await maquinasDaLoja(loja.id);
    const consultas = await Promise.all(maqs.map(async (m): Promise<LinhaMaquina> => {
      const jaFechada = registros.some((r) => !r.registrarTotalLoja && String(r.maquinaId) === String(m.id));
      const base = { maquinaId: m.id, lojaId: loja.id, loja: loja.nome, nome: m.nome, jaFechada };
      if (!m.machinePayPosId?.trim() && !m.compactPayId?.trim()) return { ...base, automatico: false, cartaoPix: null, taxaMedia: null };
      try {
        const q = new URLSearchParams({ maquinaId: m.id, inicio: periodo.inicio, fim: periodo.fim, apenasAbertas: '1' });
        const d: any = await agarramais(`/registro-dinheiro/machine-pay?${q}`);
        return {
          ...base, automatico: true, fonte: d.fonte,
          cartaoPix: Number(d.cartaoPix ?? 0),
          // a CompactPay nao informa a taxa de cada venda: a tela deixa a taxa em branco nesse caso
          taxaMedia: d.fonte === 'compactPay' ? null : Number(d.percentualTaxaMedia ?? 0),
        };
      } catch (e) {
        return { ...base, automatico: true, cartaoPix: null, taxaMedia: null, erro: String((e as Error).message).slice(0, 160) };
      }
    }));
    linhas.push(...consultas);
  }
  return { periodo, linhas };
}

export function linhaTexto(l: LinhaMaquina, dinheiro = 0): string {
  const partes = [`${l.nome}${l.loja ? ` (${l.loja})` : ''}`];
  if (l.jaFechada) partes.push('JÁ FECHADA neste mês, fica de fora');
  else if (l.erro) partes.push(`não consegui puxar os valores (${l.erro}), fica de fora`);
  else if (!l.automatico) partes.push('sem MachinePay/CompactPay: só entra se tiver dinheiro');
  else partes.push(`cartão/pix ${brl(l.cartaoPix ?? 0)}${l.taxaMedia != null ? ` (taxa média ${l.taxaMedia.toFixed(2).replace('.', ',')}%)` : ''}`);
  if (dinheiro > 0) partes.push(`+ dinheiro ${brl(dinheiro)}`);
  return partes.join(': ');
}

/** Dinheiro informado pelo dono para cada maquina (pelo nome). */
export function dinheiroPorMaquina(linhas: LinhaMaquina[], valores: Array<{ maquina: string; valor: number }> = []): { mapa: Map<string, number>; naoAchei: string[] } {
  const mapa = new Map<string, number>();
  const naoAchei: string[] = [];
  for (const v of valores) {
    const b = norm(v.maquina);
    const cands = linhas.filter((l) => norm(l.nome) === b);
    const achou = cands.length ? cands : linhas.filter((l) => norm(l.nome).includes(b));
    if (achou.length !== 1) { naoAchei.push(v.maquina); continue; }
    mapa.set(achou[0].maquinaId, (mapa.get(achou[0].maquinaId) ?? 0) + Number(v.valor || 0));
  }
  return { mapa, naoAchei };
}

const mensagemFechamento = (f: any, nome: string) => {
  if (!f?.executado) return null;
  if (f.concluido) return f.jaExistia ? `já estava fechado na ${nome}` : `fechado na ${nome}`;
  return `a ${nome} não confirmou o fechamento${f.erro ? ` (${f.erro})` : ''}`;
};

/** Registra o dinheiro de cada maquina, como o botao "Registrar" da tela (e o sistema ja fecha na MachinePay/CompactPay). */
export async function registrarMaquinas(linhas: LinhaMaquina[], periodo: ReturnType<typeof periodoDoMes>, dinheiro: Map<string, number>, observacao: string) {
  const feitas: string[] = [];
  const puladas: string[] = [];
  for (const l of linhas) {
    const din = dinheiro.get(l.maquinaId) ?? 0;
    if (l.jaFechada) { puladas.push(`${l.nome}: já estava fechada`); continue; }
    if (l.erro) { puladas.push(`${l.nome}: não consegui puxar os valores`); continue; }
    if (!l.automatico && din <= 0) { puladas.push(`${l.nome}: sem valor`); continue; }
    try {
      const r: any = await agarramais('/registro-dinheiro', { method: 'POST', body: {
        loja: l.lojaId, maquina: l.maquinaId, registrarTotalLoja: false, inicio: periodo.inicio, fim: periodo.fim,
        valorDinheiro: din, valorCartaoPix: l.cartaoPix, percentualTaxaCartaoMedia: l.taxaMedia, observacoes: observacao, gastosVariaveis: [],
      } });
      const plataformas = [mensagemFechamento(r?.fechamentoMachinePay, 'MachinePay'), mensagemFechamento(r?.fechamentoCompactPay, 'CompactPay')].filter(Boolean);
      feitas.push(`${linhaTexto(l, din)}${plataformas.length ? ` · ${plataformas.join(', ')}` : ''}`);
    } catch (e) {
      puladas.push(`${l.nome}: não registrou (${String((e as Error).message).slice(0, 160)})`);
    }
  }
  return { feitas, puladas };
}

/**
 * Valores da trocadora de fichas da loja no Blynk (GET /blynk/lojas/:id/resumo?mes=AAAA-MM), como a tela:
 * cartao/pix entra sozinho e o dinheiro da trocadora e o sugerido. Loja sem trocadora vinculada: erro (valores digitados).
 */
export async function resumoBlynkLoja(loja: Loja, mes?: string) {
  const periodo = periodoDoMes(mes);
  try {
    const r: any = await agarramais(`/blynk/lojas/${loja.id}/resumo?mes=${periodo.mes}`);
    const m = r?.mesReferencia;
    if (!m) return { erro: 'o Blynk não trouxe o mês de referência' };
    return {
      periodo, trocadora: r.trocadora?.nome ?? 'trocadora',
      cartaoPix: Number(m.cartaoPix || 0), dinheiro: Number(m.dinheiro || 0), total: Number(m.total || 0),
      parcial: m.origem === 'mes_atual_parcial',
    };
  } catch (e) {
    const msg = String((e as Error).message);
    const dentro = msg.match(/"error"\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1]?.replace(/\\"/g, '"');
    return { erro: (dentro ?? msg.replace(/^AgarraMais respondeu \d+ em [^:]+: /, '')).replace(/\s*Vincule em .*$/, '').slice(0, 200) };
  }
}

/** Total da loja (registrarTotalLoja). Com trocadora no Blynk os valores vem de la; sem, sao digitados. */
export async function registrarTotalLoja(o: {
  loja: Loja; periodo: ReturnType<typeof periodoDoMes>; dinheiro: number; cartaoPix: number; taxaMedia?: number;
  gastos?: Array<{ nome: string; valor: number; observacao?: string }>; observacao: string;
}) {
  const ja = (await registrosDoMes(o.periodo.mes)).some((r) => r.registrarTotalLoja && String(r.lojaId) === String(o.loja.id));
  if (ja) return { erro: `O total da loja ${o.loja.nome} já foi registrado em ${o.periodo.rotulo}.` };
  const r: any = await agarramais('/registro-dinheiro', { method: 'POST', body: {
    loja: o.loja.id, maquina: null, registrarTotalLoja: true, inicio: o.periodo.inicio, fim: o.periodo.fim,
    valorDinheiro: o.dinheiro, valorCartaoPix: o.cartaoPix, percentualTaxaCartaoMedia: o.taxaMedia ?? null, observacoes: o.observacao,
    gastosVariaveis: (o.gastos ?? []).map((g) => ({ nome: g.nome, valor: g.valor, observacao: g.observacao ?? null })),
  } });
  return {
    ok: true,
    resumo: `${o.loja.nome} (${o.periodo.rotulo}): dinheiro ${brl(o.dinheiro)}, cartão/pix ${brl(o.cartaoPix)}${o.taxaMedia != null ? `, taxa média ${o.taxaMedia}%` : ''}`
      + `${o.gastos?.length ? `, gastos variáveis ${o.gastos.map((g) => `${g.nome} ${brl(g.valor)}`).join(', ')}` : ''}`
      + (r?.gastoTotalPeriodo != null ? ` · gasto total do período no sistema ${brl(Number(r.gastoTotalPeriodo))}` : ''),
  };
}
