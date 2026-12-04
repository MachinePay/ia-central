import type { ModelMessage } from 'ai';
import { getContact, otherChannelSummary, recentMessages, unansweredBlock } from '../domain/repo.js';
import type { Agent, Contact, Message, Thread } from '../domain/types.js';
import { q } from '../lib/db.js';
import { fence } from '../lib/util.js';
import { maskSensitive } from '../guardrails/mask.js';

export type Company = { slug: string; name: string; description: string; topics: string; site: string | null; catalog_url: string | null; catalog_token_env: string | null };

export type ContextPack = {
  thread: Thread;
  contact: Contact;
  recent: Message[];
  block: Message[];
  blockText: string;
  otherChannel?: string;
  companies: Company[];
};

export async function buildContext(thread: Thread): Promise<ContextPack> {
  const contact = (await getContact(thread.contact_id))!;
  const [recent, block, otherChannel, companies] = await Promise.all([
    recentMessages(thread.id, 12),
    unansweredBlock(thread.id),
    otherChannelSummary(contact.id, thread.id),
    q<Company>(`SELECT slug, name, description, topics, site, catalog_url, catalog_token_env FROM companies WHERE active ORDER BY id`),
  ]);
  return { thread, contact, recent, block, blockText: block.map((m) => m.content).join('\n'), otherChannel, companies };
}

export function contactProfile(c: Contact): string {
  return JSON.stringify({
    nome: c.name, empresa: c.company, papel: c.role, estagio: c.crm_stage, tags: c.tags,
    canal: c.phone ? 'whatsapp' : 'email', observacoes: c.notes ?? undefined,
  });
}

export function companiesText(companies: Company[]): string {
  if (!companies.length) return '- SelfMachine';
  return companies.map((c) => `- ${c.slug}: ${c.name} — ${c.description}${c.topics ? ` (sinais: ${c.topics})` : ''}${c.site ? ` · site ${c.site}` : ''}`).join('\n');
}

const senderLabel = (a: Agent | null) => (a === 'HUMAN' ? '[EQUIPE]' : a ? `[${a}]` : '');

const RECENT_WINDOW_MS = 6 * 3600_000;

/** Historico como mensagens do modelo; conteudo do cliente sempre entre tags (nao confiavel). */
export function toModelMessages(recent: Message[], channel: Thread['channel']): ModelMessage[] {
  const tag = channel === 'GMAIL' ? 'email' : 'mensagem_cliente';
  const out: ModelMessage[] = [];
  // so a conversa de agora: mensagens de mais de 6 h antes da ultima ficam de fora (o passado vem pelo resumo, com data).
  // Assim um assunto velho do historico nao volta como se fosse novo.
  const last = recent.length ? new Date(recent[recent.length - 1].created_at).getTime() : Date.now();
  const window = recent.filter((m) => last - new Date(m.created_at).getTime() <= RECENT_WINDOW_MS);
  for (const m of window) {
    if (m.status === 'DRAFT' || m.status === 'DRAFT_DISCARDED') continue; // rascunho nao enviado: o cliente nao viu
    if (m.direction === 'INBOUND') {
      const quoted = m.metadata?.quotedText ? `(respondendo a: "${m.metadata.quotedText.slice(0, 200)}")\n` : '';
      out.push({ role: 'user', content: fence(tag, quoted + maskSensitive(m.content)) });
    } else {
      // o que os agentes mandaram aparece sem rotulo: para o cliente e tudo a mesma pessoa
      out.push({ role: 'assistant', content: m.sender === 'HUMAN' ? `[EQUIPE] ${m.content}` : m.content.replace(/^⁣/, '') });
    }
  }
  // o modelo precisa terminar numa mensagem do usuario
  while (out.length && out[out.length - 1].role === 'assistant') out.pop();
  if (!out.length) out.push({ role: 'user', content: fence(tag, '(sem mensagem)') });
  return out;
}

export function historyText(recent: Message[]): string {
  return recent
    .filter((m) => m.status !== 'DRAFT')
    .map((m) => `${m.direction === 'INBOUND' ? 'CLIENTE' : senderLabel(m.sender) || 'BOT'}: ${maskSensitive(m.content).slice(0, 500)}`)
    .join('\n');
}

/**
 * Contato pessoal (amigo, familia) conversa curto e informal. Mas se ele esta comprando (frete, cadastro, orcamento),
 * vira atendimento: resposta completa com valores, como para qualquer cliente.
 */
export function isPersonalChat(role: string | null | undefined, facts: unknown, log?: Array<{ tool: string }>, agent?: string): boolean {
  if (role !== 'PESSOAL') return false;
  // no suporte nao existe "papo de amigo": quem e da casa (ex.: o Leo testando) e atendido com o roteiro do suporte
  // (antes o roteiro inteiro era trocado pelo pessoal e as respostas saiam travadas, teste de 04/12)
  if (agent === 'CLARA') return false;
  const f = (facts ?? {}) as Record<string, unknown>;
  if (['login_confirmado_girakids', 'login_confirmado_primeplush', 'contas_girakids', 'frete_pendente', 'orcamento_girakids'].some((k) => f[k])) return false;
  return !(log ?? []).some((l) => /^(girakids_|primeplush_|catalogo_|login_cliente|frete_)/.test(l.tool));
}
