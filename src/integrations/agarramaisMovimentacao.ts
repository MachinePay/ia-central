import { agarramais } from './agarramais.js';

/**
 * Movimentacao de maquina da AgarraMais pelo Maestro: atalho da tela "Movimentações", com a mesma logica e as
 * mesmas rotas dela (uma maquina por vez):
 *  - produto = produto da ultima visita (GET /maquinas/:id/produto-sugerido), pode trocar (vira aviso ao admin com o novo padrao);
 *  - quantidade atual (total pre): com desconto automatico MachinePay/CompactPay em modo "auto" vem sozinha
 *    (GET /movimentacoes/sugestao-total-pre/:id); senao (ou "forcar_manual", a cada 15 dias) e contada na maquina;
 *  - saiu = o que ficou na ultima movimentacao - quantidade atual; total apos = atual + abastecidas - retirada;
 *  - avisos da tela: contador IN/OUT menor que o anterior, quantidade atual maior do que ficou (travas que so a gestao passa),
 *    salto grande de contador (IN > 300, OUT > 40), divergencia com a MachinePay e estoque da loja insuficiente;
 *  - salvar = POST /movimentacoes com o mesmo corpo da tela; depois, como a tela: aviso de troca de produto,
 *    alerta de divergencia da MachinePay confirmada e devolucao da retirada ao estoque da loja.
 */

const LIMITE_IN = 300;
const LIMITE_OUT = 40;
const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim();
const brl = (n: number) => `R$ ${n.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

type Maquina = { id: string; nome: string; codigo?: string; lojaId: string; loja?: { nome?: string }; ativo?: boolean; semFicha?: boolean; valorFicha?: string | number; capacidadePadrao?: number | null; descontoAutomaticoMachinePay?: boolean };
type Produto = { id: string; nome: string };

export async function acharMaquina(busca: string, loja?: string): Promise<{ maquina: Maquina } | { erro: string; opcoes?: string[] }> {
  const r: any = await agarramais('/maquinas');
  let lista: Maquina[] = (Array.isArray(r) ? r : r.maquinas ?? r.data ?? []).filter((m: Maquina) => m.ativo !== false);
  if (loja) {
    const l = norm(loja);
    const daLoja = lista.filter((m) => norm(m.loja?.nome ?? '').includes(l));
    if (daLoja.length) lista = daLoja;
  }
  const b = norm(busca);
  const exata = lista.filter((m) => norm(m.nome) === b || norm(m.codigo ?? '') === b);
  const achou = exata.length ? exata : lista.filter((m) => norm(`${m.nome} ${m.codigo ?? ''}`).includes(b) || b.split(' ').every((w) => norm(`${m.nome} ${m.codigo ?? ''}`).includes(w)));
  if (achou.length === 1) return { maquina: achou[0] };
  if (!achou.length) return { erro: `Não achei a máquina "${busca}"${loja ? ` na loja ${loja}` : ''}.` };
  return { erro: 'Mais de uma máquina bate com isso: qual delas?', opcoes: achou.slice(0, 12).map((m) => `${m.nome}${m.loja?.nome ? ` (${m.loja.nome})` : ''}`) };
}

async function acharProduto(busca: string): Promise<Produto | { erro: string; opcoes?: string[] }> {
  const r: any = await agarramais('/produtos');
  const lista: Produto[] = Array.isArray(r) ? r : r.produtos ?? r.data ?? [];
  const b = norm(busca);
  const exata = lista.filter((p) => norm(p.nome) === b);
  const achou = exata.length ? exata : lista.filter((p) => norm(p.nome).includes(b));
  if (achou.length === 1) return achou[0];
  return achou.length ? { erro: 'Mais de um produto com esse nome: qual?', opcoes: achou.slice(0, 10).map((p) => p.nome) } : { erro: `Não achei o produto "${busca}".` };
}

export type DadosMov = {
  maquina: string; loja?: string;
  quantidade_atual?: number; abastecidas?: number; fichas?: number;
  contador_in?: number; contador_out?: number;
  produto?: string; novo_padrao?: number;
  retirada?: number; devolver_retirada?: boolean; retirada_estoque?: boolean;
  observacao?: string;
};

/** Monta a movimentacao como a tela: o que ja vem pronto, o que falta, as contas e os avisos. */
export async function prepararMovimentacao(d: DadosMov) {
  const m = await acharMaquina(d.maquina, d.loja);
  if ('erro' in m) return m;
  const maq = m.maquina;
  const [ultimaRes, sugeridoRes, sugestaoRes] = await Promise.all([
    agarramais<any[]>(`/movimentacoes?maquinaId=${maq.id}&limite=1`).catch(() => []),
    agarramais<any>(`/maquinas/${maq.id}/produto-sugerido`).catch(() => null),
    maq.descontoAutomaticoMachinePay ? agarramais<any>(`/movimentacoes/sugestao-total-pre/${maq.id}`).catch(() => null) : Promise.resolve(null),
  ]);
  const ultima = ultimaRes?.[0] ?? null;
  const padrao: Produto | null = sugeridoRes?.produtoSugerido ? { id: sugeridoRes.produtoSugerido.id, nome: sugeridoRes.produtoSugerido.nome } : null;
  const sugestao = sugestaoRes?.sugestaoDisponivel ? sugestaoRes : null;
  const fonte = sugestao?.fonte === 'compactPay' ? 'CompactPay' : 'MachinePay';

  // produto: o da ultima visita; se o dono disser outro, troca (e precisa do novo padrao, como na tela)
  let produto = padrao;
  if (d.produto && (!padrao || norm(d.produto) !== norm(padrao.nome))) {
    const p = await acharProduto(d.produto);
    if ('erro' in p) return p;
    produto = p;
  }
  const trocouProduto = !!padrao && !!produto && produto.id !== padrao.id;

  const faltam: string[] = [];
  let totalPre = d.quantidade_atual;
  if (totalPre == null && sugestao?.modo === 'auto') totalPre = Number(sugestao.sugestaoTotalPre);
  if (totalPre == null) faltam.push(sugestao?.modo === 'forcar_manual' ? `quantidade atual na máquina (hoje é dia de contar na mão; a ${fonte} espera ${sugestao.sugestaoTotalPre})` : 'quantidade atual na máquina (contar)');
  if (!produto) faltam.push('produto da máquina');
  if (trocouProduto && !(Number(d.novo_padrao) > 0)) faltam.push(`novo padrão (capacidade) da máquina com ${produto!.nome}, porque trocou o produto`);
  const fichas = maq.semFicha ? 0 : d.fichas;
  if (fichas == null) faltam.push('fichas');
  if (d.abastecidas == null) faltam.push('quantos abasteceu (0 se não abasteceu)');

  const abastecidas = Number(d.abastecidas ?? 0);
  const retirada = Number(d.retirada ?? 0);
  const anteriorPos = ultima?.totalPos ?? null;
  const saiu = totalPre != null && anteriorPos != null ? Math.max(0, anteriorPos - totalPre) : 0;
  const totalPos = totalPre != null ? totalPre + abastecidas - retirada : null;

  const avisos: string[] = [];
  const travas: string[] = [];
  const cin = d.contador_in, cout = d.contador_out;
  if (cin && ultima?.contadorIn != null && cin < ultima.contadorIn) travas.push(`contador IN (${cin}) menor que o último registrado (${ultima.contadorIn})`);
  if (cout && ultima?.contadorOut != null && cout < ultima.contadorOut) travas.push(`contador OUT (${cout}) menor que o último registrado (${ultima.contadorOut})`);
  if (totalPre != null && anteriorPos != null && totalPre > anteriorPos) travas.push(`quantidade atual (${totalPre}) maior do que ficou na máquina na última movimentação (${anteriorPos})`);
  if (cin != null && ultima?.contadorIn != null && Math.abs(cin - ultima.contadorIn) > LIMITE_IN) avisos.push(`diferença grande no contador IN (de ${ultima.contadorIn} para ${cin}): confira a leitura`);
  if (cout != null && ultima?.contadorOut != null && Math.abs(cout - ultima.contadorOut) > LIMITE_OUT) avisos.push(`diferença grande no contador OUT (de ${ultima.contadorOut} para ${cout}): confira a leitura`);
  const divergencia = !!sugestao && (sugestao.modo === 'auto' || sugestao.modo === 'forcar_manual') && totalPre != null && totalPre !== Number(sugestao.sugestaoTotalPre);
  if (divergencia) avisos.push(`a ${fonte} esperava ${sugestao.sugestaoTotalPre} na máquina (${brl(Number(sugestao.totalRecebidoDesdeUltimaMovimentacao))} recebidos ÷ ${brl(Number(sugestao.valorDesconto))} = ${sugestao.pulsos} pulso(s)) e foi informado ${totalPre}: reconte; se confirmar, o admin recebe o alerta da divergência`);
  if (abastecidas > 0 && produto) {
    const est: any[] = await agarramais<any[]>(`/estoque-lojas/${maq.lojaId}`).catch(() => []);
    const disp = Number(est.find((e) => String(e.produtoId) === String(produto!.id))?.quantidade ?? 0);
    if (abastecidas > disp) return { erro: `Não há estoque suficiente na loja para abastecer ${produto.nome}. Disponível: ${disp}, pedido: ${abastecidas}.` };
  }

  const valorFicha = Number(maq.valorFicha ?? 0);
  const resumo = [
    `${maq.nome}${maq.loja?.nome ? ` (${maq.loja.nome})` : ''}`,
    `produto: ${produto?.nome ?? '?'}${trocouProduto ? ` (trocado; antes ${padrao!.nome}, novo padrão ${d.novo_padrao ?? '?'})` : ''}`,
    ultima ? `última movimentação: ficou ${anteriorPos ?? '?'} na máquina` : 'primeira movimentação desta máquina',
    `quantidade atual: ${totalPre ?? '?'}${sugestao?.modo === 'auto' && d.quantidade_atual == null ? ` (automático pela ${fonte})` : ''}`,
    `saiu: ${saiu} · abasteceu: ${abastecidas}${retirada ? ` · retirada: ${retirada}${d.devolver_retirada ? ' (volta ao estoque da loja)' : ''}` : ''} · total depois: ${totalPos ?? '?'}`,
    maq.semFicha ? 'máquina sem ficha' : `fichas: ${fichas ?? '?'}${fichas && valorFicha ? ` (${brl(fichas * valorFicha)})` : ''}`,
    cin != null || cout != null ? `contador IN ${cin ?? '-'} · OUT ${cout ?? '-'}` : '',
    d.retirada_estoque ? 'retirada de estoque (não é venda)' : '',
    d.observacao ? `obs.: ${d.observacao}` : '',
  ].filter(Boolean).join('\n');

  return {
    pronto: faltam.length === 0,
    faltam, travas, avisos, resumo,
    corpo: faltam.length ? null : {
      maquinaId: maq.id,
      totalPre: totalPre!, sairam: saiu, abastecidas, totalPos: totalPos!,
      fichas: fichas ?? 0,
      contadorIn: cin || null, contadorOut: cout || null, contadorMaquina: null,
      retiradaEstoque: !!d.retirada_estoque, semFicha: !!maq.semFicha,
      observacoes: [d.retirada_estoque ? '⚠️ RETIRADA DE ESTOQUE - NÃO É VENDA' : '', d.observacao?.trim() ?? ''].filter(Boolean).join('. ') || null,
      origemTotalPre: sugestao ? (sugestao.modo === 'auto' ? 'automatico' : 'manual') : null,
      produtos: [{ produtoId: produto!.id, quantidadeSaiu: saiu, quantidadeAbastecida: abastecidas, retiradaProduto: retirada }],
    },
    extras: { maquina: maq, padraoId: padrao?.id ?? null, trocouProduto, novoPadrao: d.novo_padrao, divergencia, sugestao, retirada, devolver: !!d.devolver_retirada, produtoId: produto?.id ?? null },
  };
}

/** Salva como o botao "Registrar" da tela e faz o que a tela faz depois. */
export async function registrarMovimentacao(p: Extract<Awaited<ReturnType<typeof prepararMovimentacao>>, { pronto: boolean }>) {
  if (!p.corpo) return { erro: 'Faltam dados.' };
  const mov: any = await agarramais('/movimentacoes', { method: 'POST', body: p.corpo });
  const extras: string[] = [];
  const x = p.extras;
  if (x.trocouProduto && x.padraoId) {
    await agarramais('/notificacoes-mudanca', { method: 'POST', body: { tipo: 'TROCA_PRODUTO', maquinaId: x.maquina.id, produtoAnteriorId: x.padraoId, produtoNovoId: x.produtoId, capacidadeSugerida: Number(x.novoPadrao) } })
      .then(() => extras.push('troca de produto avisada ao admin')).catch(() => extras.push('não consegui avisar a troca de produto ao admin'));
  }
  if (x.divergencia && x.sugestao) {
    const s = x.sugestao;
    const fonte = s.fonte === 'compactPay' ? 'CompactPay' : 'Machine Pay';
    const informado = p.corpo.totalPre;
    const diferenca = informado - Number(s.sugestaoTotalPre);
    await agarramais('/alertas-movimentacao', { method: 'POST', body: {
      maquinaId: x.maquina.id,
      observacao: `Divergência na conferência manual da ${fonte}: era pra ter ${s.sugestaoTotalPre} (calculado com base em R$ ${Number(s.totalRecebidoDesdeUltimaMovimentacao).toFixed(2)} recebidos na ${fonte} desde a movimentação anterior ÷ R$ ${Number(s.valorDesconto).toFixed(2)} por pulso = ${s.pulsos} pulso(s)), mas foi registrado ${informado} pelo Maestro mesmo após o aviso de recontagem. Diferença: ${diferenca > 0 ? '+' : ''}${diferenca}.`,
      dadosAbastecimento: { esperado: s.sugestaoTotalPre, informado, diferenca, totalRecebidoMachinePay: s.totalRecebidoDesdeUltimaMovimentacao, pulsos: s.pulsos, valorDesconto: s.valorDesconto },
    } }).then(() => extras.push('divergência enviada ao admin')).catch(() => extras.push('não consegui registrar o alerta de divergência'));
  }
  if (x.devolver && x.retirada > 0 && x.produtoId) {
    await agarramais('/movimentacao-estoque-loja', { method: 'POST', body: { lojaId: x.maquina.lojaId, produtos: [{ produtoId: x.produtoId, quantidade: x.retirada, tipoMovimentacao: 'entrada' }], observacao: 'Devolução automática de retirada de produto da máquina' } })
      .then(() => extras.push(`retirada de ${x.retirada} devolvida ao estoque da loja`)).catch(() => extras.push('não consegui devolver a retirada ao estoque da loja'));
  }
  return { ok: true, saiu: mov?.sairam ?? p.corpo.sairam, total_depois: mov?.totalPos ?? p.corpo.totalPos, extras };
}
