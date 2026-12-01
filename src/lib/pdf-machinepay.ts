/**
 * PDF do extrato no MESMO layout da impressao do painel da MachinePay / Machine Coin (botao de imprimir da tela
 * "Extrato · Recebimentos"): A4 deitado, logo e "Relatorio de Pagamentos", timbrado, tabela com as colunas que saem
 * na impressao (Datas & Horas, Financeiro, Nome do Ponto, Situacoes, POS/Status) e o quadro "RESUMO DE VENDAS".
 * Le o proprio HTML da tela (os mesmos dados que o painel imprime) e desenha com pdfkit, sem navegador.
 */
type Img = any;
type Tok = { t: string; bg?: string; cor?: string; bold?: boolean };

const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}\u{231A}-\u{231B}\u{23E9}-\u{23FA}]/gu;
const ent = (s: string) => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");
const limpa = (s: string) => ent(s.replace(/<[^>]+>/g, ' ')).replace(EMOJI, '').replace(/\s+/g, ' ').trim();
const estilo = (attrs: string, prop: string) => attrs.match(new RegExp(`(?:^|[;"'\\s])${prop}\\s*:\\s*(#[0-9a-fA-F]{3,6})`))?.[1];

/** Pedacos de texto de uma celula, com a cor de fundo/letra do elemento em volta (as "pilulas" do painel). */
function tokens(html: string): Tok[] {
  const out: Tok[] = [];
  const pilha: Array<{ tag: string; bg?: string; cor?: string; bold?: boolean }> = [];
  const re = /<(\/?)([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[4] !== undefined) {
      const t = ent(m[4]).replace(EMOJI, '').replace(/\s+/g, ' ').trim();
      if (!t) continue;
      const bg = [...pilha].reverse().find((p) => p.bg)?.bg;
      const cor = [...pilha].reverse().find((p) => p.cor)?.cor;
      const bold = pilha.some((p) => p.bold);
      out.push({ t, bg, cor, bold });
      continue;
    }
    const [, fecha, tag, attrs] = m;
    const tg = tag.toLowerCase();
    if (['br', 'img', 'input', 'i', 'hr', 'option'].includes(tg) || attrs.endsWith('/')) continue;
    if (tg === 'select') { re.lastIndex = html.indexOf('</select>', re.lastIndex) + 9 || re.lastIndex; continue; }
    if (fecha) { const i = pilha.map((p) => p.tag).lastIndexOf(tg); if (i >= 0) pilha.length = i; continue; }
    pilha.push({ tag: tg, bg: estilo(attrs, 'background-color') ?? estilo(attrs, 'background'), cor: estilo(attrs, 'color'), bold: tg === 'b' || tg === 'strong' || /font-weight:\s*(bold|[6-9]00)/.test(attrs) });
  }
  return out;
}

const imagens = (html: string) => [...html.matchAll(/<img[^>]*src="([^"]+)"/g)].map((x) => x[1]);

export type ExtratoPainel = { colunas: string[]; linhas: Array<{ cel: string[] }>; resumo: string[]; timbrado: { logo?: string; texto: string[] }; logoTopo?: string };

/** Separa a tabela de pagamentos (dv_pagtos) e o resumo, tirando o que a impressao do painel tira (.hide-print). */
export function lerExtratoPainel(html: string): ExtratoPainel {
  const ini = html.indexOf('id="dv_pagtos"');
  const corpo = ini >= 0 ? html.slice(ini, html.indexOf('id="dv_especie"', ini) > 0 ? html.indexOf('id="dv_especie"', ini) : undefined) : html;
  const thead = corpo.match(/<thead>([\s\S]*?)<\/thead>/)?.[1] ?? '';
  const timb = thead.match(/<tr class="timbrado-print"[\s\S]*?<\/tr>/)?.[0] ?? '';
  const colunas = [...thead.replace(timb, '').matchAll(/<th([^>]*)>([\s\S]*?)<\/th>/g)].filter((x) => !/hide-print/.test(x[1])).map((x) => limpa(x[2]));
  const tbody = corpo.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1] ?? '';
  const linhas = tbody.split(/<tr\b[^>]*>/).slice(1).map((tr) => ({
    cel: [...tr.matchAll(/<td\b([^>]*)>([\s\S]*?)<\/td>/g)].filter((x) => !/hide-print/.test(x[1])).map((x) => `<td${x[1]}>${x[2]}</td>`),
  })).filter((l) => l.cel.length);
  const resumoHtml = corpo.match(/<div class="custom-text-right">([\s\S]*?)<\/div>/)?.[1] ?? '';
  const resumo = resumoHtml.split(/<br\s*\/?>/i).map(limpa).filter(Boolean);
  const timbTexto = (timb.match(/<div[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '').split(/<br\s*\/?>/i).map(limpa).filter(Boolean);
  return { colunas, linhas, resumo, timbrado: { logo: imagens(timb)[0], texto: timbTexto }, logoTopo: html.match(/<img src="([^"]+)" alt="Logo"/)?.[1] };
}

/** Baixa as imagens do painel (so PNG/JPG, que o pdfkit desenha), uma vez cada. */
async function baixarImagens(base: string, srcs: string[], headers: Record<string, string>): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  await Promise.all([...new Set(srcs)].filter((s) => /\.(png|jpe?g)$/i.test(s)).map(async (s) => {
    try {
      const r = await fetch(new URL(s, base), { headers, signal: AbortSignal.timeout(15_000) });
      const b = Buffer.from(await r.arrayBuffer());
      if (r.ok && (b[0] === 0x89 || b[0] === 0xff)) out.set(s, b);
    } catch { /* sem a imagem, segue so com o texto */ }
  }));
  return out;
}

export async function pdfExtratoPainel(html: string, base: string, headers: Record<string, string>): Promise<Buffer> {
  const ex = lerExtratoPainel(html);
  const todas = [ex.timbrado.logo, ex.logoTopo, ...ex.linhas.flatMap((l) => l.cel.flatMap(imagens))].filter(Boolean) as string[];
  const bufs = await baixarImagens(base, todas, headers);
  const { default: PDFDocument } = await import('pdfkit');
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 20, bufferPages: false });
    const parts: Buffer[] = [];
    doc.on('data', (c: Buffer) => parts.push(c)); doc.on('end', () => resolve(Buffer.concat(parts))); doc.on('error', reject);
    const reg = new Map<string, Img>();
    const img = (s?: string): Img | undefined => {
      if (!s || !bufs.has(s)) return undefined;
      if (!reg.has(s)) { try { reg.set(s, (doc as any).openImage(bufs.get(s))); } catch { reg.set(s, undefined); } }
      return reg.get(s);
    };
    const W = doc.page.width - 40;
    const X0 = 20;
    const fundoPagina = () => doc.page.height - 20;

    // topo igual ao da impressao: logo centralizado e "Relatorio de Pagamentos"
    let y = 20;
    const logo = img(ex.timbrado.logo ?? ex.logoTopo);
    if (logo) { const h = Math.min(60, (logo.height * 200) / logo.width); doc.image(logo, X0 + (W - (logo.width * h) / logo.height) / 2, y, { height: h }); y += h + 8; }
    doc.font('Helvetica-Bold').fontSize(18).fillColor('#000').text('Relatório de Pagamentos', X0, y, { width: W, align: 'center' }); y += 30;

    // cabecalho da tabela: timbrado (logo a direita + dados) e a linha escura com as colunas
    const larg = (() => { const p = [0.17, 0.25, 0.25, 0.18, 0.15]; const n = ex.colunas.length || 5; return Array.from({ length: n }, (_, i) => W * (p[i] ?? 1 / n)); })();
    const cabecalho = () => {
      const tl = img(ex.timbrado.logo);
      const yi = y;
      if (tl) { const h = Math.min(50, (tl.height * 200) / tl.width); doc.image(tl, X0 + W - (tl.width * h) / tl.height - 8, y + 6, { height: h }); y += h + 10; }
      doc.font('Helvetica').fontSize(9).fillColor('#000');
      for (const t of ex.timbrado.texto) { doc.text(t, X0, y, { width: W - 8, align: 'right' }); y += 12; }
      y += 4; doc.moveTo(X0 + 4, y).lineTo(X0 + W - 4, y).lineWidth(1).strokeColor('#000').stroke(); y += 8;
      doc.rect(X0, yi, W, y - yi).lineWidth(0.5).strokeColor('#ddd').stroke();
      let x = X0;
      doc.rect(X0, y, W, 28).fill('#2e2e2e');
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#fff');
      ex.colunas.forEach((c, i) => { doc.text(c, x, y + 9, { width: larg[i], align: 'center' }); x += larg[i]; });
      y += 28;
    };
    cabecalho();

    // uma "pilula" (fundo colorido arredondado com texto)
    const pilula = (t: Tok, cx: number, cy: number, maxW: number, tam = 8.5) => {
      doc.font(t.bold || t.bg ? 'Helvetica-Bold' : 'Helvetica').fontSize(tam);
      const tw = Math.min(doc.widthOfString(t.t), maxW - 8);
      const w = tw + (t.bg ? 10 : 0);
      if (t.bg) doc.roundedRect(cx - w / 2, cy - 1, w, tam + 5, 5).fill(t.bg);
      doc.fillColor(t.cor ?? (t.bg ? '#fff' : '#222')).text(t.t, cx - tw / 2, cy + 2, { width: tw + 1, lineBreak: false, ellipsis: true });
      return tam + 7;
    };

    const ALTURA = 74;
    ex.linhas.forEach((l, li) => {
      if (y + ALTURA > fundoPagina()) { doc.addPage(); y = 20; cabecalho(); }
      if (li % 2 === 1) doc.rect(X0, y, W, ALTURA).fill('#f9f9f9');
      let x = X0;
      l.cel.forEach((cel, ci) => {
        const w = larg[ci] ?? 80;
        const bgCel = estilo(cel.match(/^<td([^>]*)>/)?.[1] ?? '', 'background-color');
        if (bgCel) doc.rect(x, y, w, ALTURA).fill(bgCel);
        doc.rect(x, y, w, ALTURA).lineWidth(0.5).strokeColor('#ddd').stroke();
        let toks = tokens(cel).filter((t) => t.t.length > 0);
        const ims = imagens(cel).map(img).filter(Boolean);
        let tx = x + w / 2;
        let tw = w;
        // Financeiro: a taxa vai num circulo laranja a esquerda (igual ao painel)
        if (toks[1]?.t.toUpperCase() === 'TAXA') {
          const r = 19; const ccx = x + 8 + r; const ccy = y + ALTURA / 2;
          doc.circle(ccx, ccy, r).fill(toks[0].bg ?? '#ff8c00');
          doc.font('Helvetica-Bold').fontSize(9).fillColor('#fff').text(toks[0].t, ccx - r, ccy - 8, { width: 2 * r, align: 'center' });
          doc.fontSize(6).text('TAXA', ccx - r, ccy + 3, { width: 2 * r, align: 'center' });
          toks = toks.slice(2);
          tx = x + 16 + 2 * r + (w - 2 * r - 20) / 2; tw = w - 2 * r - 20;
        } else if (ims[0] && /<img[^>]*(Gateway|Device)/.test(cel)) {
          // imagem principal da celula (gateway, maquininha) a esquerda, texto a direita
          const principal = ims[0];
          const h = 34; const iw = Math.min((principal.width * h) / principal.height, w * 0.3);
          doc.image(principal, x + 6, y + (ALTURA - h) / 2, { fit: [iw, h] });
          tx = x + 10 + iw + (w - iw - 14) / 2; tw = w - iw - 14;
        }
        // valor com fundo seguido do nome na mesma cor ("R$ 20.00  Cliente Pagou") fica na mesma linha
        const linhas: Tok[][] = [];
        for (let i = 0; i < toks.length; i++) {
          const a = toks[i]; const b = toks[i + 1];
          if (a.bg && b && !b.bg && b.cor && b.cor.toLowerCase() === a.bg.toLowerCase()) { linhas.push([a, b]); i++; } else linhas.push([a]);
        }
        const vis = linhas.slice(0, 5);
        let cy = y + Math.max(4, (ALTURA - vis.length * 13.5) / 2);
        for (const ln of vis) {
          for (const t of ln) if (bgCel && !t.bg) t.cor = t.cor ?? '#fff';
          if (ln.length === 1) { cy += pilula(ln[0], tx, cy, tw, ln[0].bg ? 8.5 : 8) - 0.5; continue; }
          doc.font('Helvetica-Bold').fontSize(8.5);
          const w1 = doc.widthOfString(ln[0].t) + 10; const w2 = doc.widthOfString(ln[1].t);
          const ini = tx - (w1 + 5 + w2) / 2;
          pilula(ln[0], ini + w1 / 2, cy, w1 + 8);
          doc.font('Helvetica-Bold').fontSize(8.5).fillColor(ln[1].cor ?? '#222').text(ln[1].t, ini + w1 + 5, cy + 2, { lineBreak: false });
          cy += 15;
        }
        x += w;
      });
      y += ALTURA;
    });
    if (!ex.linhas.length) { doc.font('Helvetica').fontSize(11).fillColor('#444').text('Nenhum pagamento no período.', X0, y + 10, { width: W, align: 'center' }); y += 30; }

    // quadro do resumo (custom-text-right do painel)
    const hRes = 24 + ex.resumo.length * 15;
    if (y + hRes + 20 > fundoPagina()) { doc.addPage(); y = 20; }
    y += 14;
    doc.roundedRect(X0, y, W, hRes, 10).fill('#f0f0f0');
    let ry = y + 12;
    for (const linha of ex.resumo) {
      const titulo = /RESUMO|DETALHAMENTO/.test(linha);
      const destaque = /^L[ií]quido/.test(linha);
      const nota = /^\(|^Soma/.test(linha);
      doc.font(titulo || destaque ? 'Helvetica-Bold' : 'Helvetica').fontSize(nota ? 8.5 : 10.5)
        .fillColor(destaque ? '#28a745' : /DETALHAMENTO FINANCEIRO/.test(linha) ? '#0066CC' : /Devolvidos/.test(linha) ? '#cc0000' : nota ? '#888' : '#000')
        .text(linha, X0 + 10, ry, { width: W - 24, align: 'right' });
      ry += 15;
    }
    doc.end();
  });
}
