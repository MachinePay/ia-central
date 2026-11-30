import { jsPDF } from 'jspdf';
import { autoTable } from 'jspdf-autotable';
import { GIRAKIDS_LOGO_PNG } from './girakids-logo.js';

/**
 * O MESMO PDF do botao "Baixar PDF" do sistema da Girakids (girakidsfrontend/src/utils/pdf.js).
 * O site monta o PDF no navegador a partir de GET /pedidos/:id; aqui fazemos igual, com os mesmos dados e layout.
 * Se mudar o layout la, copie para ca.
 */
const ROSA: [number, number, number] = [244, 63, 94];
const TZ = { timeZone: 'America/Sao_Paulo' };
const moeda = (v: unknown) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const moedaUnitaria = (v: unknown) => {
  const n = Number(v || 0);
  const casas = Math.round(n * 100) === n * 100 ? 2 : 4;
  return n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', minimumFractionDigits: 2, maximumFractionDigits: casas });
};
const numero = (v: unknown, casas = 0) => Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas });
const data = (v?: string) => (v ? new Date(v.length === 10 ? `${v}T12:00:00` : v).toLocaleDateString('pt-BR', TZ) : '-');
const pesoKg = (g: unknown) => `${numero(Number(g || 0) / 1000, 1)}kg`;
const mascaraDocumento = (v: unknown) => {
  const d = String(v || '').replace(/\D/g, '').slice(0, 14);
  if (d.length <= 11) return d.replace(/(\d{3})(\d)/, '$1.$2').replace(/(\d{3})(\d)/, '$1.$2').replace(/(\d{3})(\d{1,2})$/, '$1-$2');
  return d.replace(/^(\d{2})(\d)/, '$1.$2').replace(/^(\d{2})\.(\d{3})(\d)/, '$1.$2.$3').replace(/\.(\d{3})(\d)/, '.$1/$2').replace(/(\d{4})(\d)/, '$1-$2');
};
const METODOS_ENVIO: Record<string, string> = { RETIRAR_LOCAL: 'Retirar no local', TRANSPORTADORA: 'Transportadora', PAC: 'PAC', SEDEX: 'SEDEX' };
const FORMAS: Record<string, string> = {
  PIX_ONLINE: 'PIX online', CREDITO_ONLINE: 'Crédito online', DEBITO_ONLINE: 'Débito online', CREDITO_LINK: 'Crédito link',
  LINK_PAGAMENTO: 'Link de pagamento', MAQUININHA: 'Maquininha', PIX_PRESENCIAL: 'PIX presencial', DINHEIRO: 'Dinheiro', BOLETO: 'Boleto',
  CHEQUE: 'Cheque', TRANSFERENCIA: 'Transferência Bancária', PERMUTA: 'Permuta', A_RECEBER: 'A receber', A_DEFINIR: 'A definir', MESCLA: 'Mescla de pagamentos',
};
const nomeForma = (c?: string) => (c && FORMAS[c]) || c || '-';

/** pedido = resposta de GET /pedidos/:id da Girakids. Devolve o PDF e o nome do arquivo (igual ao do site). */
export function pdfPedidoGirakids(pedido: any): { buf: Buffer; nome: string } {
  const doc = new jsPDF();
  const orcamento = pedido.tipo === 'ORCAMENTO';
  try { doc.addImage(GIRAKIDS_LOGO_PNG, 'PNG', 14, 10, 18, 18); } catch { /* sem logo */ }
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(16);
  doc.text('Gira Kids', 36, 18);
  doc.setFontSize(11);
  doc.setTextColor(...ROSA);
  doc.text(`${orcamento ? 'Orçamento' : 'Pedido'} ${pedido.numeroFormatado}`, 36, 25);
  doc.setTextColor(0);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text(`Emitido em ${data(pedido.createdAt)}`, 196, 18, { align: 'right' });

  const endereco = [pedido.rua, pedido.numeroEndereco, pedido.complemento].filter(Boolean).join(', ');
  const linhasCliente = [
    `Cliente: ${pedido.clienteNome}`,
    pedido.documento ? `${pedido.documentoTipo || 'Documento'}: ${mascaraDocumento(pedido.documento)}` : null,
    [pedido.clienteEmail, pedido.clienteTelefone].filter(Boolean).join(' • '),
    endereco ? `${endereco} - ${pedido.bairro || ''} - ${pedido.cidade || ''}/${pedido.estado || ''} - CEP ${pedido.cep || ''}` : null,
    `Entrega: ${METODOS_ENVIO[pedido.metodoEnvio] || 'A definir'}${pedido.prazoEntregaDias ? ` (${pedido.prazoEntregaDias} dias úteis)` : ''} • Peso: ${pesoKg(pedido.pesoTotalGramas)}`,
    `Pagamento: ${nomeForma(pedido.formaPagamento)}${pedido.parcelasCartao ? ` em ${pedido.parcelasCartao}x` : ''}`,
  ].filter(Boolean) as string[];
  doc.setFontSize(10);
  linhasCliente.forEach((l, i) => doc.text(doc.splitTextToSize(l, 180), 14, 38 + i * 6));

  autoTable(doc, {
    startY: 40 + linhasCliente.length * 6,
    head: [['Produto', 'SKU', 'Emb.', 'Qtd (un)', 'Preço un.', 'Subtotal']],
    body: (pedido.itens ?? []).map((i: any) => [
      `${i.nome}${i.categoria ? `\n${i.categoria}` : ''}`,
      i.sku || '-',
      i.quantidade,
      i.quantidade * i.unidadesPacote,
      moedaUnitaria(i.precoUnitario),
      moeda(i.total),
    ]),
    headStyles: { fillColor: ROSA },
    styles: { fontSize: 9 },
    columnStyles: { 2: { halign: 'center' }, 3: { halign: 'center' }, 4: { halign: 'right' }, 5: { halign: 'right' } },
  });

  let y = (doc as any).lastAutoTable.finalY + 8;
  const totais = ([
    ['Subtotal dos produtos', moeda(pedido.subtotal)],
    pedido.desconto > 0 && ['Desconto', `- ${moeda(pedido.desconto)}`],
    pedido.creditoUsado > 0 && ['Crédito utilizado', `- ${moeda(pedido.creditoUsado)}`],
    ['Frete', pedido.frete > 0 ? moeda(pedido.frete) : pedido.metodoEnvio === 'RETIRAR_LOCAL' ? 'Grátis' : 'A definir'],
    pedido.freteAdicional > 0 && ['Custo adicional', moeda(pedido.freteAdicional)],
    pedido.taxas > 0 && ['Taxas', moeda(pedido.taxas)],
    ['Total', moeda(pedido.total)],
  ].filter(Boolean)) as Array<[string, string]>;
  totais.forEach(([rotulo, valor], i) => {
    const ultimo = i === totais.length - 1;
    doc.setFont('helvetica', ultimo ? 'bold' : 'normal');
    doc.setFontSize(ultimo ? 12 : 10);
    doc.text(rotulo, 140, y, { align: 'right' });
    doc.text(valor, 196, y, { align: 'right' });
    y += ultimo ? 8 : 6;
  });
  if (pedido.observacoes) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.text(doc.splitTextToSize(`Observações: ${pedido.observacoes}`, 180), 14, y + 4);
  }
  if (orcamento) {
    doc.setFontSize(8);
    doc.setTextColor(120);
    doc.text('Orçamento sujeito à disponibilidade de estoque. Valores podem ser alterados sem aviso prévio.', 105, 287, { align: 'center' });
  }
  return { buf: Buffer.from(doc.output('arraybuffer')), nome: `${orcamento ? 'orcamento' : 'pedido'}-${pedido.numeroFormatado}.pdf` };
}
