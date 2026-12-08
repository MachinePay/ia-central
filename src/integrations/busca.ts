/**
 * Busca por semelhanca no catalogo (08/12): o cliente nao escreve o nome certinho do produto ("maquininha de cartao",
 * "ursinho", "capsula 2 pol", "bolinha pula-pula", "pokemom"). Compara palavra por palavra com o nome, a descricao e a
 * categoria, aceitando plural, erro de digitacao, sinonimo e tamanho escrito de qualquer jeito (2", 2 pol, 2 polegadas).
 */
export type Buscavel = { nome: string; descricao?: string | null; categoria: string; sku?: string; disponivel?: boolean };

const STOP = new Set(('de da do das dos com para pra pro por minha meu minhas meus uma um umas uns o a os as e ou que tem tens voce vc vcs ' +
  'quero queria preciso precisava gostaria comprar compra valor preco precos quanto custa custam qual quais sobre esse essa esses essas isso ' +
  'aquele aquela ai la aqui me te nos no na nas em ja tambem mais menos bem muito tipo modelo modelos alguma algum foto fotos ver vende vendem ' +
  'voces tiver teria tenho temos ter pacote pacotes pct unidade unidades un und loja site girakids gira kids oi ola bom boa dia tarde noite tudo').split(' '));

// palavras que o cliente usa -> palavras que estao no catalogo
const SINONIMOS: Record<string, string[]> = {
  maquininha: ['maquininha', 'point', 'smart', 'machine', 'cartao'], cartao: ['cartao', 'point', 'smart', 'machine'],
  leitor: ['machine', 'point', 'maquininha'], pix: ['machine', 'coin'], pagamento: ['pagamento', 'machine', 'point'],
  telemetria: ['machine', 'coin'], noteiro: ['machine', 'coin'], moedeiro: ['machine', 'coin', 'ficha'],
  urso: ['pelucia'], ursinho: ['pelucia'], bicho: ['pelucia'], bichinho: ['pelucia'], pelucias: ['pelucia'], peluche: ['pelucia'],
  garra: ['grua', 'garra'], pegador: ['grua'], claw: ['grua'], crane: ['grua'], gruas: ['grua'],
  bola: ['bolinha'], bolas: ['bolinha'], bolinhas: ['bolinha'], pula: ['pula', 'bolinha'], quica: ['pula', 'bolinha'],
  caps: ['capsula'], capsulinha: ['capsula'], ovinho: ['capsula'], bolha: ['capsula'],
  slime: ['geleca'], massinha: ['geleca'], amoeba: ['geleca'], meleca: ['geleca'],
  heroi: ['herois'], vingadores: ['herois'], marvel: ['herois'], aranha: ['herois'], batman: ['herois'],
  grande: ['gg', 'grande'], gigante: ['gg'], pikachu: ['pokemon'], pokebola: ['pokemon'], pokemons: ['pokemon'],
  frozen: ['princesa', 'disney'], elsa: ['princesa'], stitch: ['stitch', 'disney'],
  headphone: ['fone'], airpods: ['fone', 'inpods'], earbuds: ['fone'], fones: ['fone'],
  moeda: ['ficha'], token: ['ficha'], fichas: ['ficha'],
  letreiro: ['testeira'], painel: ['testeira', 'display'], tela: ['tela', 'display'],
  adesivo: ['adesivo', 'sleeve'], envelopamento: ['sleeve'], envelope: ['sleeve'],
  globo: ['cuba', 'globo'], cupula: ['cuba'], vitrine: ['expositor', 'mostruario'], mostruario: ['mostruario', 'expositor'],
  takeball: ['take', 'ball'], chiclete: ['chiclete'], chicle: ['chiclete'], goma: ['chiclete'],
};
// palavras que quase todo produto tem: valem pouco
const GENERICAS = new Set(['capsula', 'brinquedo', 'maquina', 'encapsulado', 'kit', 'produto', 'peca', 'reposicao', 'prime', 'mini']);

export function normBusca(s: string): string {
  return s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/machine\s*pay/g, 'machine pay').replace(/machine\s*coin/g, 'machine coin').replace(/compact\s*pay/g, 'compact pay')
    .replace(/take\s*ball/g, 'take ball').replace(/pula[\s-]*pula/g, 'pula pula').replace(/\bgv\s*-?\s*(\d+)/g, 'gv$1')
    .replace(/(\d+)\s*(?:polegadas?|pol\b|pols\b|"|''|”)/g, ' $1pol ')
    .replace(/(\d+)\s*(?:mm|milimetros?)\b/g, ' $1mm ')
    .replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function raiz(w: string): string {
  if (/^\d/.test(w) || w.length <= 3) return w;
  if (w.endsWith('oes') || w.endsWith('aes')) return `${w.slice(0, -3)}ao`;
  if (w.endsWith('is') && w.length > 4) return `${w.slice(0, -2)}l`;
  if (/[rsz]es$/.test(w) && w.length > 5) return w.slice(0, -2);
  if (w.endsWith('s')) return w.slice(0, -1);
  return w;
}

function distancia(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 9;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}

const TAMANHO = /^\d+(pol|mm)$/;
const palavrasDe = (s: string) => normBusca(s).split(' ').filter(Boolean).map(raiz);

// escrita pelo som: "fixa" = "ficha", "pokemom" ~ "pokemon", "kit" = "cit"
const som = (w: string) => w.replace(/ch|sh/g, 'x').replace(/qu|k/g, 'c').replace(/y/g, 'i').replace(/ph/g, 'f').replace(/(.)/g, '$1');

/** Quanto a palavra do cliente bate com as palavras do produto (1 = igual, 0 = nada). */
function bateu(q: string, hay: string[]): number {
  let best = 0;
  for (const h of hay) {
    if (h === q) return 1;
    // numero solto vale como tamanho ("bolinha 32" = 32mm, "capsula 105" = 105mm)
    if (/^\d+$/.test(q)) { if (h === `${q}mm` || h === `${q}pol`) best = Math.max(best, 0.9); continue; }
    if (TAMANHO.test(q)) continue; // tamanho: so igual
    if (q.length >= 4 && som(q) === som(h)) { best = Math.max(best, 0.95); continue; }
    if (q.length >= 4 && h.length >= 4 && (h.startsWith(q) || q.startsWith(h))) best = Math.max(best, 0.9);
    else if (q.length >= 4 && distancia(q, h) <= 1) best = Math.max(best, 0.8);
    else if (q.length >= 7 && distancia(q, h) <= 2) best = Math.max(best, 0.7);
  }
  return best;
}

export function buscaParecida<T extends Buscavel>(produtos: T[], busca: string): { produtos: T[]; exato: boolean; pontos: number[] } {
  const termos = [...new Set(palavrasDe(busca).filter((w) => !STOP.has(w) && w.length > 1))];
  if (!termos.length) return { produtos: [], exato: false, pontos: [] };
  // mostruario/expositor (sem capsula) so quando o cliente fala disso: "minions 2 pol" e o encapsulado
  const querMostruario = termos.some((t) => /^(mostruario|expositor|vitrine|sem)$/.test(t));
  const tamanhos = termos.filter((t) => TAMANHO.test(t));
  // sinonimo so entra quando a palavra do cliente nao aparece em produto nenhum ("ursinho" -> pelucia); "garra" fica garra
  const todasDoCatalogo = produtos.map((p) => palavrasDe(`${p.nome} ${p.sku ?? ''} ${p.descricao ?? ''} ${p.categoria}`));
  const variantesDe = new Map(termos.map((t) => [t, todasDoCatalogo.some((h) => bateu(t, h) >= 0.8) ? [t] : [t, ...(SINONIMOS[t] ?? [])]]));
  const pontuados = produtos.map((p) => {
    const nome = palavrasDe(`${p.nome} ${p.sku ?? ''}`);
    const resto = palavrasDe(`${p.descricao ?? ''} ${p.categoria}`);
    const todas = [...nome, ...resto];
    // pediu um tamanho e o produto e de outro tamanho da mesma medida: nao serve (nunca troca 2 pol por 105 mm)
    const tamProd = todas.filter((t) => TAMANHO.test(t));
    if (tamanhos.length && tamProd.length && !tamanhos.some((t) => tamProd.includes(t))) return { p, pontos: 0, exatas: 0, fortes: 0 };
    let pontos = 0; let exatas = 0; let fortes = 0;
    for (const t of termos) {
      const variantes = variantesDe.get(t)!;
      const noNome = Math.max(...variantes.map((v) => bateu(v, nome)));
      const geral = Math.max(noNome * 1.3, ...variantes.map((v) => bateu(v, resto)));
      const peso = GENERICAS.has(t) ? 0.3 : 1;
      pontos += geral * peso;
      if (geral >= 1 && bateu(t, todas) === 1) exatas++;
      if (geral > 0 && !GENERICAS.has(t)) fortes++;
    }
    if (!querMostruario && /mostruario|sem caps/.test(normBusca(`${p.nome} ${p.descricao ?? ''}`))) pontos *= 0.6;
    if (p.disponivel === false) pontos *= 0.9;
    return { p, pontos, exatas, fortes };
  });
  const temForte = termos.some((t) => !GENERICAS.has(t));
  const validos = pontuados.filter((x) => x.pontos > 0 && (!temForte || x.fortes > 0));
  if (!validos.length) return { produtos: [], exato: false, pontos: [] };
  const melhor = Math.max(...validos.map((x) => x.pontos));
  const lista = validos.filter((x) => x.pontos >= melhor * 0.5)
    .sort((a, b) => b.pontos - a.pontos || Number(b.p.disponivel ?? true) - Number(a.p.disponivel ?? true));
  return { produtos: lista.map((x) => x.p), exato: lista[0].exatas === termos.length, pontos: lista.map((x) => x.pontos) };
}
