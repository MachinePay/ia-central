import { agarramais } from './agarramais.js';
import { acharLojas } from './agarramaisFechamento.js';

/**
 * Trocadora de fichas das lojas AgarraMais (Blynk, pelo sistema da AgarraMais).
 * Regra da equipe (04/12): o cliente pagou na trocadora e as fichas nao sairam.
 *  1. a venda tem que bater com o comprovante: valor, horario e (cartao) os 4 ultimos digitos
 *  2. trocadora com problema (LCD diferente de "PRONTA: Aguardando Venda"): reinicia e libera as fichas
 *  3. trocadora funcionando: nao libera; diz ao cliente que vai falar com o tecnico e avisa a equipe
 *     no numero do suporte para olhar as cameras
 */

export type VendaTrocadora = {
  quando: string; dia: string; hora: string; tipo: string; valor: number;
  meio: 'cartao' | 'pix'; final: string; fichas: number; linha: string;
};
export type UltimasVendas = {
  loja: { id: string; nome: string };
  trocadora: { id: number; nome: string; status?: string };
  status: { lcd: string; online: boolean; pronta: boolean; hopperNivelPercentual?: number };
  pacotes: Array<{ preco: number; fichas: number; texto: string }>;
  vendas: VendaTrocadora[];
};

export async function ultimasVendasTrocadora(lojaId: string): Promise<UltimasVendas> {
  return agarramais<UltimasVendas>(`/blynk/lojas/${encodeURIComponent(lojaId)}/ultimas-vendas`);
}

export async function liberarFichasTrocadora(lojaId: string, quantidade: number, motivo: string) {
  return agarramais<{ ok: boolean; confirmado?: boolean; quantidade: number; valorReais: number; status?: string }>(
    `/blynk/lojas/${encodeURIComponent(lojaId)}/liberar-fichas`, { method: 'POST', body: { quantidade, motivo } },
  );
}

export async function reiniciarTrocadora(lojaId: string, alvo: 'maquina' | 'hopper' | 'noteiro', motivo: string) {
  // segura o botao, espera "REINICIANDO" e depois "PRONTA" (ate 5 min; ~3 min no Tatuape)
  return agarramais<{ ok: boolean; voltouPronta: boolean; viuReiniciando: boolean; depois: { lcd: string } }>(
    `/blynk/lojas/${encodeURIComponent(lojaId)}/reiniciar`, { method: 'POST', body: { alvo, motivo }, timeoutMs: 360_000 },
  );
}

/** Loja pelo que o cliente disse ("Tatuapé", "shopping Aricanduva"). Mais de uma = perguntar. */
export async function lojasDaTrocadora(local: string) {
  const limpo = local.replace(/\b(shopping|loja|agarra\s*mais|agarramais)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  let achou = await acharLojas(local);
  if (!achou.length && limpo) achou = await acharLojas(limpo);
  return achou;
}

// ------------------------------------------------------------------ comprovante x venda
export type DadosComprovante = { valores: number[]; horas: number[]; datas: string[]; finais: string[] };
export type CasamentoTrocadora =
  | { resultado: 'confere'; venda: VendaTrocadora; linha: string }
  | { resultado: 'nao_confere'; linha: string }
  | { resultado: 'ilegivel'; linha: string };

const minutos = (hora: string) => { const [h, m] = hora.split(':').map(Number); return h * 60 + m; };
const TOLERANCIA_MIN = 10;
const brl = (v: number) => `R$ ${v.toFixed(2).replace('.', ',')}`;

/**
 * Acha a venda da trocadora que bate com o comprovante: mesmo valor, horario a ate 10 min (e o dia, se o print
 * mostrar) e, para cartao, os 4 ultimos digitos (quando o print mostra o final do cartao).
 */
export function casarVendaTrocadora(vendas: VendaTrocadora[], c: DadosComprovante): CasamentoTrocadora {
  if (!c.valores.length || !c.horas.length) {
    return { resultado: 'ilegivel', linha: 'não deu para ler o valor e a hora no comprovante' };
  }
  let melhor: { v: VendaTrocadora; diff: number } | undefined;
  for (const v of vendas) {
    if (!c.valores.some((x) => Math.abs(x - v.valor) < 0.01)) continue;
    if (c.datas.length && !c.datas.includes(v.dia)) continue;
    if (v.meio === 'cartao' && c.finais.length && !c.finais.includes(v.final.slice(-4))) continue;
    for (const h of c.horas) {
      const diff = Math.abs(minutos(v.hora) - h);
      if (diff <= TOLERANCIA_MIN && (!melhor || diff < melhor.diff)) melhor = { v, diff };
    }
  }
  if (melhor) {
    const v = melhor.v;
    return {
      resultado: 'confere', venda: v,
      linha: `${v.tipo} ${brl(v.valor)} às ${v.hora.slice(0, 5)} de ${v.dia}${v.meio === 'cartao' ? ` (cartão final ${v.final.slice(-4)})` : ' (Pix)'}`,
    };
  }
  const hh = c.horas.map((m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`).join(' / ');
  return { resultado: 'nao_confere', linha: `nenhuma venda de ${c.valores.map(brl).join(' / ')} perto de ${hh}${c.finais.length ? ` com cartão final ${c.finais.join('/')}` : ''} nas últimas vendas da trocadora` };
}
