import { stripEmojis } from '../channels/whatsapp/format.js';
import { deliver } from '../delivery.js';
import { getThread } from '../domain/repo.js';
import { girakids } from '../integrations/girakids.js';
import { q } from '../lib/db.js';
import { emojisAllowed, instanceRole, numberOf } from '../lib/env.js';
import { logger } from '../lib/logger.js';

/**
 * Acompanhamento das vendas (a cada 5 min):
 * - pedido pago na Girakids: avisa o cliente na hora ("pagamento confirmado, ja estamos separando");
 * - pedido sem pagamento ha 3 h: um lembrete gentil (so de dia);
 * - orcamento sem resposta do cliente ha 20 h: uma mensagem puxando a conversa (so de dia, uma vez).
 */
type PedidoConversa = { id: string; numero: number; em?: string; pago?: boolean; lembrado?: boolean; cancelado?: boolean };

const horaBr = () => Number(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: 'numeric', hour12: false })) % 24;
const deDia = () => { const h = horaBr(); return h >= 9 && h < 20; };
const txt = (t: string) => (emojisAllowed() ? t : stripEmojis(t) || t);

async function salvarPedidos(threadId: string, lista: PedidoConversa[]) {
  await q(`UPDATE threads SET facts = jsonb_set(coalesce(facts, '{}'), '{pedidos_girakids}', $2::jsonb) WHERE id = $1`, [threadId, JSON.stringify(lista)]);
}

export async function acompanharPedidos(): Promise<void> {
  const threads = await q<{ id: string; instance: string; pedidos: PedidoConversa[] }>(
    `SELECT t.id, t.instance, t.facts->'pedidos_girakids' pedidos FROM threads t
      WHERE jsonb_typeof(t.facts->'pedidos_girakids') = 'array' AND t.channel = 'WHATSAPP'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.facts->'pedidos_girakids') p WHERE NOT coalesce((p->>'pago')::boolean, false) AND NOT coalesce((p->>'cancelado')::boolean, false))
        AND greatest(t.updated_at, coalesce(t.last_outbound_at, t.updated_at)) > now() - interval '4 days'`,
  );
  for (const t of threads) {
    const lista = [...(t.pedidos ?? [])];
    let mudou = false;
    for (const p of lista) {
      if (p.pago || p.cancelado || !p.em) continue; // pedido antigo sem data: nao mexe
      const ped: any = await girakids(`/pedidos/${p.id}`).catch(() => undefined);
      if (!ped) continue;
      const thread = await getThread(t.id);
      if (!thread) break;
      if (ped.statusVendas === 'CANCELADO') { p.cancelado = true; mudou = true; continue; }
      if (ped.statusFinanceiro === 'PAGO') {
        const retirada = ped.metodoEnvio === 'RETIRAR_LOCAL';
        await deliver({ thread, agent: 'JOAO', force: true, text: txt(`Pagamento confirmado! 😃\n\n${retirada ? 'Já vamos separar seu pedido pra retirada, te aviso quando estiver pronto.' : 'Já vamos separar e despachar seu pedido. Assim que sair, te mando o rastreio.'}`) });
        p.pago = true; mudou = true;
        continue;
      }
      // lembrete: uma vez, 3 h depois, de dia
      if (!p.lembrado && Date.now() - Date.parse(p.em) > 3 * 3600_000 && Date.now() - Date.parse(p.em) < 72 * 3600_000 && deDia()) {
        await deliver({ thread, agent: 'JOAO', text: 'Oi! Passando só pra lembrar do seu pedido. Se precisar de ajuda com o pagamento ou quiser mudar alguma coisa, é só me chamar.' });
        p.lembrado = true; mudou = true;
      }
    }
    if (mudou) await salvarPedidos(t.id, lista);
  }
}

export async function acompanharOrcamentos(): Promise<void> {
  if (!deDia()) return;
  // orcamento montado, a ultima mensagem foi nossa e o cliente sumiu ha 20-48 h
  const rows = await q<{ id: string; instance: string; orc: string }>(
    `SELECT t.id, t.instance, t.facts->>'orcamento_girakids' orc FROM threads t JOIN contacts c ON c.id = t.contact_id
      WHERE t.channel = 'WHATSAPP' AND t.status = 'OPEN' AND c.role <> 'PESSOAL'
        AND coalesce(t.facts->>'orcamento_girakids', '') <> ''
        AND coalesce(t.facts->>'followup_orcamento', '') <> t.facts->>'orcamento_girakids'
        AND t.last_outbound_at > t.last_inbound_at
        AND t.last_inbound_at BETWEEN now() - interval '48 hours' AND now() - interval '20 hours'`,
  );
  for (const r of rows) {
    if (instanceRole(numberOf(r.instance)) !== 'ATENDIMENTO') continue;
    const thread = await getThread(r.id);
    if (!thread) continue;
    await deliver({ thread, agent: 'JOAO', text: 'Oi! Conseguiu ver o orçamento? Se quiser, já fecho o pedido pra você.' }).catch((e) => logger.warn({ err: String(e) }, 'acompanhamento de orcamento falhou'));
    await q(`UPDATE threads SET facts = jsonb_set(coalesce(facts, '{}'), '{followup_orcamento}', to_jsonb($2::text)) WHERE id = $1`, [r.id, r.orc]);
  }
}
