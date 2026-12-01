import { generateObject } from 'ai';
import { z } from 'zod';
import { sendText } from '../channels/whatsapp/evolution.js';
import { q } from '../lib/db.js';
import { env, instanceRoles } from '../lib/env.js';
import { addCost, costUsd, withFallback } from '../lib/llm.js';
import { logger } from '../lib/logger.js';
import { ownPhone } from '../lib/owners.js';

/**
 * Revisao diaria: um modelo leve le as conversas que a IA atendeu nas ultimas 24 h e aponta os erros
 * (quantidade trocada, pergunta repetida, disse que fez sem fazer, valor errado, resposta repetida, tom de robo...).
 * Salva em app.ai_audits e manda o resumo para o Gabriel e o Leo. Cada erro pode virar regra nova.
 */
const Achado = z.object({
  problemas: z.array(z.object({
    tipo: z.enum(['quantidade_ou_item_errado', 'pergunta_repetida', 'disse_que_fez_sem_fazer', 'valor_ou_prazo_errado', 'mensagem_repetida', 'nao_respondeu', 'tom_de_robo', 'informacao_inventada', 'outro']),
    gravidade: z.enum(['alta', 'media', 'baixa']),
    o_que: z.string().max(240).describe('o erro em uma frase, citando o trecho'),
    regra: z.string().max(200).describe('regra curta para nao repetir'),
  })).max(5),
});

const SISTEMA = `Você revisa conversas de WhatsApp em que uma IA atendeu clientes no lugar da equipe (vendas da Girakids e suporte da AgarraMais).
Aponte SÓ erros reais da IA (mensagens [IA]), com o trecho: quantidade ou produto diferente do que o cliente pediu, pergunta que o cliente já tinha respondido,
dizer que fez algo (cancelou, liberou, enviou) sem ter feito, valor ou prazo errado, mesma informação repetida em seguida, cliente sem resposta, tom de robô,
link ou informação inventada. Não aponte estilo pessoal nem coisas da [EQUIPE]. Se a conversa estiver boa, devolva problemas vazio.
Só aponte o que tiver CERTEZA pelo texto. Na dúvida, não aponte.
Como funcionam os preços da Girakids (isto está CERTO, não é erro): o site mostra o preço por unidade (ex.: R$ 0,61) e o pacote tem várias unidades (ex.: 100),
então o pacote sai R$ 61,00. Frete, PDF, PIX e link de pagamento mandados pelo sistema aparecem como mensagens da [IA] e são reais.`;

export async function auditarConversas(send = true): Promise<{ conversas: number; problemas: number; texto: string }> {
  await q(`CREATE TABLE IF NOT EXISTS app.ai_audits (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), thread_id uuid NOT NULL, instance text NOT NULL, dia date NOT NULL,
    tipo text NOT NULL, gravidade text NOT NULL, o_que text NOT NULL, regra text, created_at timestamptz NOT NULL DEFAULT now())`);
  const threads = await q<{ id: string; instance: string; contato: string }>(
    `SELECT DISTINCT t.id, t.instance, coalesce(c.name, c.phone, c.email, '?') contato
       FROM messages m JOIN threads t ON t.id = m.thread_id JOIN contacts c ON c.id = t.contact_id
      WHERE m.created_at > now() - interval '24 hours' AND m.direction = 'OUTBOUND' AND m.sender IN ('JOAO', 'CLARA')
        AND c.role <> 'PESSOAL' LIMIT 60`,
  );
  const dia = new Intl.DateTimeFormat('sv-SE', { timeZone: env.TIMEZONE || 'America/Sao_Paulo' }).format(new Date());
  const achados: Array<{ contato: string; instance: string; tipo: string; gravidade: string; o_que: string }> = [];
  for (const t of threads) {
    const ms = await q<{ direction: string; sender: string | null; content: string }>(
      `SELECT direction, sender, content FROM messages WHERE thread_id = $1 AND created_at > now() - interval '24 hours' ORDER BY created_at LIMIT 60`, [t.id],
    );
    const conversa = ms.map((m) => `${m.direction === 'INBOUND' ? '[CLIENTE]' : m.sender === 'HUMAN' ? '[EQUIPE]' : '[IA]'} ${m.content.replace(/\s+/g, ' ').slice(0, 400)}`).join('\n');
    try {
      const r = await withFallback('small', ({ model }) => generateObject({ model, schema: Achado, system: SISTEMA, prompt: conversa, maxRetries: 1, providerOptions: { openai: { reasoningEffort: 'low' } } }));
      await addCost(costUsd(r.modelSpec, r.usage.inputTokens, r.usage.outputTokens));
      for (const p of r.object.problemas) {
        // erro de valor nao vira regra sozinho (o revisor pode ter entendido errado): fica so no resumo para conferir
        if (p.tipo === 'valor_ou_prazo_errado') p.regra = '';
        await q(`INSERT INTO app.ai_audits (thread_id, instance, dia, tipo, gravidade, o_que, regra) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [t.id, t.instance, dia, p.tipo, p.gravidade, p.o_que, p.regra]);
        achados.push({ contato: t.contato, instance: t.instance, ...p });
      }
    } catch (e) {
      logger.warn({ err: String(e), thread: t.id }, 'revisao de conversa falhou');
    }
  }
  const ordem = { alta: 0, media: 1, baixa: 2 } as Record<string, number>;
  achados.sort((a, b) => ordem[a.gravidade] - ordem[b.gravidade]);
  const texto = !achados.length
    ? `Revisão das conversas da IA (últimas 24 h): ${threads.length} conversas, nenhum erro encontrado.`
    : `Revisão das conversas da IA (últimas 24 h): ${threads.length} conversas, ${achados.length} problema(s).\n\n`
      + achados.slice(0, 12).map((a) => `• ${a.gravidade === 'alta' ? '🔴' : a.gravidade === 'media' ? '🟡' : '⚪'} ${a.contato} (${a.instance}): ${a.o_que}`).join('\n')
      + (achados.length > 12 ? `\n… e mais ${achados.length - 12} no painel.` : '');
  if (send && threads.length) {
    for (const [inst, role] of instanceRoles()) {
      if (role !== 'GABRIEL') continue;
      const to = await ownPhone(inst).catch(() => undefined);
      if (to) await sendText(inst, to, texto).catch((e) => logger.warn({ err: String(e), inst }, 'revisao diaria nao enviada'));
    }
  }
  return { conversas: threads.length, problemas: achados.length, texto };
}
