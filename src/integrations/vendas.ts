import { sendDocument, sendText } from '../channels/whatsapp/evolution.js';
import { pdfPedidoGirakids } from '../lib/pdf-girakids.js';
import { criarPedidoPrimeplush, pdfPedidoPrimeplush, type OrcamentoPp } from './primeplush.js';
import { saveOutbound, upsertContact, upsertThread } from '../domain/repo.js';
import type { InboundEvent } from '../domain/types.js';
import { q } from '../lib/db.js';
import { normalizePhone } from '../lib/phone.js';
import { notifyGabriel } from '../delivery.js';
import { env, instanceRoles, personaFor, setting } from '../lib/env.js';
import { acharProduto, criarOrcamento, formaLabel, gerarPedido, girakids, opcoesPagamento, resumoPedido, type ClientePedido, type ItemPedido, type PedidoResumo } from './girakids.js';

/**
 * Vendas da Girakids: monta orcamento a partir do catalogo e, com o sim, vira pedido e avisa o comercial.
 * Quem vende e o Joao (numero da Girakids); o orquestrador tambem pode, a pedido do Gabriel ou do Leo.
 */
export type Entrega = 'RETIRAR_LOCAL' | 'TRANSPORTADORA' | 'PAC' | 'SEDEX';
export type Pagamento = 'PIX_ONLINE' | 'CREDITO_ONLINE' | 'DEBITO_ONLINE' | 'CREDITO_LINK' | 'BOLETO' | 'TRANSFERENCIA' | 'A_DEFINIR';

export async function montarOrcamento(o: { itens: ItemPedido[]; cliente: ClientePedido; clienteId?: string; entrega?: Entrega; pagamento?: Pagamento; parcelas?: number; observacoes?: string; via: string }):
  Promise<{ erro: string; opcoes?: string[] } | { orcamento: PedidoResumo; resumo: string; opcoes_pagamento: string[] }> {
  const itens: Array<{ produtoId: string; quantidade: number }> = [];
  for (const it of o.itens) {
    const p = await acharProduto(it.produto);
    if (!p) return { erro: `Não achei "${it.produto}" no catálogo da Girakids. Pergunte ao cliente o nome do produto como ele conhece (nunca peça SKU ou código a ele).` };
    if ('varios' in p) return { erro: `"${it.produto}" bate com vários produtos; qual deles?`, opcoes: p.varios };
    if (!p.disponivel) return { erro: `${p.nome} está esgotado.` };
    itens.push({ produtoId: p.id, quantidade: it.pacotes });
  }
  const orcamento = await criarOrcamento({
    itens, cliente: o.cliente, clienteId: o.clienteId, metodoEnvio: o.entrega, formaPagamento: o.pagamento, parcelasCartao: o.pagamento === 'CREDITO_ONLINE' ? o.parcelas || 1 : undefined,
    observacoes: `${o.observacoes ? `${o.observacoes} · ` : ''}feito pela IA (${o.via})`,
  });
  return { orcamento, resumo: resumoPedido(orcamento), opcoes_pagamento: await opcoesPagamento(orcamento).catch(() => []) };
}

/** Numero do vendedor da Girakids (o Joao): o que tem persona Joao, ou a instancia "joao". */
export function numeroVendedor(): string | undefined {
  const roles = [...instanceRoles()].filter(([, r]) => r !== 'OFF' && r !== 'CENTRAL').map(([n]) => n);
  return roles.find((n) => /jo[aã]o/i.test(personaFor(n).name)) ?? roles.find((n) => n === 'joao');
}

/** Orcamento -> pedido e aviso no WhatsApp configurado (ou no "Voce" do numero de quem vendeu). */
export async function fecharPedido(orcamentoId: string, quem: { cliente?: string; instance?: string; telefone?: string; threadId?: string; pix?: boolean }): Promise<{ pedido: PedidoResumo; resumo: string; pdf?: string; pix?: string; pagamento?: string }> {
  const pedido = await gerarPedido(orcamentoId);
  const resumo = resumoPedido(pedido);
  const via = quem.instance ?? numeroVendedor();
  await avisarPedido(`Pedido novo Girakids pela IA${quem.cliente ? ` (${quem.cliente})` : ''}: ${resumo}`, via);
  let pdf: string | undefined;
  let pix: string | undefined;
  let pagamento: string | undefined;
  if (quem.telefone && via) {
    const to = normalizePhone(quem.telefone);
    // o mesmo PDF do botao "Baixar PDF" do sistema da Girakids, com os dados do pedido de la
    const completo = await girakids<any>(`/pedidos/${pedido.id}`).catch(() => undefined);
    pdf = await (async () => {
      if (!completo) throw new Error('não consegui ler o pedido no sistema da Girakids');
      const { buf, nome } = pdfPedidoGirakids(completo);
      await sendDocument(via, to, buf, nome);
      if (quem.threadId) await saveOutbound(quem.threadId, `[PDF do pedido ${completo.numeroFormatado ?? pedido.numero}]`, 'JOAO', 'SENT', {}, `pdf:${pedido.id}`).catch(() => undefined);
      return 'PDF do pedido enviado ao cliente';
    })().catch((e) => `PDF não foi enviado (${String((e as Error).message ?? e).slice(0, 120)})`);
    // pagamento por link: a cobranca da Girakids (SumUp) ja tem o valor final (produtos + frete + taxa do cartao)
    const forma = String(completo?.formaPagamento ?? '');
    const total = `R$ ${Number(completo?.total ?? pedido.total).toFixed(2).replace('.', ',')}`;
    const mandar = async (texto: string, chave: string) => {
      await sendText(via, to, texto);
      if (quem.threadId) await saveOutbound(quem.threadId, texto, 'JOAO', 'SENT', {}, `${chave}:${pedido.id}`).catch(() => undefined);
    };
    if ((forma === 'CREDITO_ONLINE' || forma === 'DEBITO_ONLINE') && completo?.pagamentoLink) {
      pagamento = await (async () => {
        await mandar(`Link para pagar o pedido ${completo.numeroFormatado ?? pedido.numero} no ${formaLabel(forma, completo.parcelasCartao).replace(' (link)', '')}: ${total}
${completo.pagamentoLink}`, 'link');
        return `link de pagamento (${formaLabel(forma, completo.parcelasCartao)}, ${total}) enviado ao cliente`;
      })().catch((e) => `link de pagamento não foi enviado (${String((e as Error).message ?? e).slice(0, 120)})`);
    } else if (forma === 'PIX_ONLINE' && completo?.pagamentoQrCode) {
      pagamento = await (async () => {
        await mandar(`PIX do pedido ${completo.numeroFormatado ?? pedido.numero}: ${total}. Copie o código abaixo e cole no app do banco (PIX copia e cola); o pagamento é confirmado sozinho.`, 'pix-info');
        await mandar(String(completo.pagamentoQrCode), 'pix');
        return `PIX copia e cola de ${total} enviado ao cliente (confirma sozinho quando pagar)`;
      })().catch((e) => `PIX copia e cola não foi enviado (${String((e as Error).message ?? e).slice(0, 120)})`);
      pix = pagamento;
    } else if ((forma === 'CREDITO_ONLINE' || forma === 'DEBITO_ONLINE') && completo) {
      pagamento = 'a Girakids não gerou o link de pagamento: avise o cliente que o comercial manda o link e use avisar_dono';
    } else if (quem.pix || /PIX/.test(forma)) {
      const chave = env.GIRAKIDS_PIX_KEY;
      pix = await (async () => {
        await sendText(via, to, `PIX:${chave}`);
        if (quem.threadId) await saveOutbound(quem.threadId, `PIX:${chave}`, 'JOAO', 'SENT', {}, `pix:${pedido.id}`).catch(() => undefined);
        return `chave PIX ${chave} enviada ao cliente`;
      })().catch((e) => `chave PIX não foi enviada (${String((e as Error).message ?? e).slice(0, 120)})`);
    }
  }
  return { pedido, resumo, pdf, pix: pix ?? pagamento, pagamento: pagamento ?? pix };
}

/** Aviso de pedido novo no numero cadastrado (GIRAKIDS_AVISO_PEDIDOS), ou no "Voce" do numero de quem vendeu. */
async function avisarPedido(texto: string, via?: string) {
  const aviso = setting('GIRAKIDS_AVISO_PEDIDOS').replace(/\D/g, '');
  if (aviso && via) await sendText(via, aviso, texto).catch(() => notifyGabriel(texto, via));
  else await notifyGabriel(texto, via);
}

/** PrimePlush: cria o pedido com os itens do orcamento, avisa e manda ao cliente o PDF gerado pelo proprio sistema. */
export async function fecharPedidoPrimeplush(orc: OrcamentoPp, cliente: { nome: string; documento: string; pagamento?: string; observacao?: string }, quem: { instance?: string; telefone?: string }) {
  const pedido = await criarPedidoPrimeplush({ itens: orc.itens, total: orc.total, nome: cliente.nome, documento: cliente.documento, pagamento: cliente.pagamento, observacao: cliente.observacao });
  const resumo = `Pedido PrimePlush ${pedido.id}: ${orc.resumo}`;
  const via = quem.instance ?? numeroVendedor();
  await avisarPedido(`Pedido novo PrimePlush pela IA (${cliente.nome}): ${orc.resumo}`, via);
  let pdf: string | undefined;
  if (quem.telefone && via) {
    pdf = await pdfPedidoPrimeplush(pedido.id)
      .then((buf) => sendDocument(via, normalizePhone(quem.telefone!), buf, `pedido-primeplush.pdf`))
      .then(() => 'PDF do pedido enviado ao cliente')
      .catch((e) => `PDF não foi enviado (${String((e as Error).message ?? e).slice(0, 120)})`);
  }
  return { pedido, resumo, pdf };
}

/**
 * Manda o orcamento ao cliente pelo WhatsApp do vendedor e deixa registrado na conversa dele com o cliente
 * (historico + qual e o orcamento), para o Joao fechar quando o cliente responder "pode fechar".
 */
export async function mandarOrcamentoAoCliente(o: { vendedor: string; telefone: string; nome: string; resumo: string; orcamentoId: string }) {
  const phone = normalizePhone(o.telefone);
  const jid = `${phone}@s.whatsapp.net`;
  const text = `Oi ${o.nome.split(' ')[0]}, segue o orçamento: ${o.resumo}. Posso fechar o pedido?`;
  const ev = { channel: 'WHATSAPP', instance: o.vendedor, externalMessageId: `orc:${o.orcamentoId}`, externalThreadId: jid, sender: { phone, jid, name: o.nome }, content: '', media: [], needsMedia: false, metadata: {}, receivedAt: new Date().toISOString() } as InboundEvent;
  const contact = await upsertContact(ev);
  const thread = await upsertThread(ev, contact.id);
  await sendText(o.vendedor, phone, text);
  await saveOutbound(thread.id, text, 'JOAO', 'SENT', {}, `orc:${o.orcamentoId}`);
  await q(`UPDATE app.threads SET facts = jsonb_set(coalesce(facts, '{}'), '{orcamento_girakids}', to_jsonb($2::text)), ai_enabled = true WHERE id = $1`, [thread.id, o.orcamentoId]);
  return thread.id;
}
