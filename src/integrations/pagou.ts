/**
 * A mensagem do cliente mostra que ele ja pagou? Foto ou PDF de comprovante de pagamento, ou ele diz que pagou
 * ("o pix ja foi feito", "paguei pelo outro numero"). Cartao do CNPJ ("Comprovante de Inscricao") e PDF de
 * orcamento ("nao e comprovante de pagamento") nao contam.
 */
export function pareceComprovante(t: string): boolean {
  if (/^\s*\[(imagem|pdf)/i.test(t)) {
    const topo = t.slice(0, 300);
    if (/(n[aã]o [eé] (um )?comprovante|inscri[cç][aã]o|situa[cç][aã]o cadastral|or[cç]amento)/i.test(topo)) return false;
    return /(comprovante( de)? (de )?(pagamento|pix|transfer)|^\s*\[(imagem|pdf)[^:\]]*:\s*(tipo:\s*|documento:\s*)?comprovante\b|pagamento (via )?pix|transfer[eê]ncia (pix|realizada|enviada)|pix (enviado|realizado|efetuado))/i.test(topo);
  }
  return /(j[aá] (fiz o |foi feito o |efetuei o )?pag(uei|o|amento)\b|pix j[aá] (foi )?(feito|pago|enviado)|j[aá] fiz o pix|j[aá] transferi|paguei (pelo|no|do) outro|(mandei|enviei) o comprovante (no|pelo|pro|para o) outro|comprovante (est[aá]|t[aá]|foi) (no|pelo|pro) outro)/i.test(t);
}
