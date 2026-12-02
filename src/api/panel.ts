import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { decideApproval } from '../approvals/approvals.js';
import { connectionState, connectQr, createInstance, logoutInstance, restartInstance, setSettings, setWebhook } from '../channels/whatsapp/evolution.js';
import { deliver } from '../delivery.js';
import { getThread, setThread } from '../domain/repo.js';
import type { Agent } from '../domain/types.js';
import { one, q } from '../lib/db.js';
import { centralInstance, EDITABLE_SETTINGS, emailsByNumber, env, instanceLabel, instanceRoles, numberRule, personaFor, setting, type EditableSetting } from '../lib/env.js';
import { buildContactTreatment, buildPersonaProfile, countPersonaMessages, getPersonaProfile, savePersonaProfile } from '../memory/persona.js';
import { EVENTS_CHANNEL } from '../lib/events.js';
import { costToday } from '../lib/llm.js';
import { normalizePhone, phoneVariants } from '../lib/phone.js';
import { cancelPendingRespond, enqueueRespond } from '../lib/queues.js';
import { TAKEOVER_SECONDS } from '../takeover.js';
import { keys, redis, redisOptions } from '../lib/redis.js';
import { saveSetting } from '../lib/settings.js';
import { ownPhone, ownPhones } from '../lib/owners.js';
import { addKnowledge } from '../memory/kb.js';
import { checkUrl } from '../sentinela/collectors/urls.js';
import { costSummary } from '../sentinela/costs.js';
import { ack, resolveManually } from '../sentinela/incidents.js';
import { sendAlert } from '../sentinela/notify.js';
import { hasGabrielKey, login, readState, requireAuth, signState } from './auth.js';
import { google } from 'googleapis';
import { GMAIL_SCOPES, gmailAccounts, oauthClient } from '../channels/gmail/gmail.js';
import { renewGmailWatch } from '../workers/maintenance.js';
import { sendDailyBrief } from '../owner/brief.js';
import { addItem, listItems, parseLocal, removeItem, updateItem, type AgendaKind } from '../owner/agenda.js';
import { guessServers, mailAccounts, saveAccount, testAccount } from '../channels/mail/imap.js';

const gmailRedirectUri = () => `${env.PUBLIC_URL.replace(/\/$/, '')}/api/gmail/callback`;

const user = (req: any): string => req.user ?? 'painel';

/** Nossos proprios numeros aparecem pelo nome da IA ("Gabriel", "Léo"); o numero do proprio numero aparece como "Você". */
async function nameResolver() {
  const phones = await ownPhones([...instanceRoles().keys()]).catch(() => new Map<string, string>());
  return (instance: string, phone: string | null | undefined, name: string | null | undefined) => {
    const owner = phone ? phones.get(phone) : undefined;
    if (owner === instance) return 'Você';
    if (owner) return `${personaFor(owner).name} (número ${owner})`;
    return name && !/^(voc[eê]|you)$/i.test(name.trim()) ? name : phone ?? name ?? '';
  };
}
const bad = (reply: any, msg: string, code = 400) => reply.code(code).send({ error: msg });

/**
 * O numero do proprio Gabriel (so ele, nao os outros numeros pessoais como o do Leo):
 * nome "gabriel", pessoa "Gabriel..." em PERSONAS, ou o aparelho conectado e o GABRIEL_PERSONAL_PHONE.
 * Fora do login do Gabriel, esse numero some do painel inteiro.
 */
async function gabrielInstances(): Promise<string[]> {
  const personal = env.GABRIEL_PERSONAL_PHONE ? phoneVariants(normalizePhone(env.GABRIEL_PERSONAL_PHONE)) : [];
  const out: string[] = [];
  for (const [name, role] of instanceRoles()) {
    if (role === 'CENTRAL') continue;
    const byName = name.toLowerCase() === 'gabriel' || /^gabriel\b/i.test(personaFor(name).name.trim());
    const phone = personal.length ? await ownPhone(name).catch(() => undefined) : undefined;
    if (byName || (phone && personal.includes(normalizePhone(phone)))) out.push(name);
  }
  return out;
}
const hiddenInstances = async (req: any): Promise<string[]> => (hasGabrielKey(req) ? [] : gabrielInstances());

export async function panelRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------------ login
  app.post('/api/login', async (req, reply) => {
    const b = z.object({ user: z.string(), password: z.string() }).safeParse(req.body);
    if (!b.success) return bad(reply, 'Informe usuário e senha.');
    const token = await login(req.ip, b.data.user, b.data.password);
    if (!token) return bad(reply, 'Usuário ou senha incorretos.', 401);
    return { token, user: b.data.user };
  });

  // ------------------------------------------------------------------ volta do login do Google (Gmail de um numero)
  app.get('/api/gmail/callback', async (req, reply) => {
    const { code, state, error } = req.query as Record<string, string | undefined>;
    const instance = readState(state);
    const back = (ok: boolean, msg: string) => {
      const origin = env.WEB_ORIGIN.split(',').map((s) => s.trim()).find((s) => s && s !== '*');
      if (origin) return reply.redirect(`${origin}/configuracoes?gmail=${ok ? 'ok' : 'erro'}&msg=${encodeURIComponent(msg)}`);
      return reply.type('text/html; charset=utf-8').send(`<p style="font-family:sans-serif">${msg} Pode fechar esta aba.</p>`);
    };
    if (error || !code || !instance) return back(false, error ? `O Google recusou: ${error}.` : 'Link vencido. Tente conectar de novo.');
    try {
      const auth = oauthClient(gmailRedirectUri());
      const { tokens } = await auth.getToken(code);
      if (!tokens.refresh_token) return back(false, 'O Google não mandou a autorização permanente. Remova o acesso do app na sua conta Google e conecte de novo.');
      auth.setCredentials(tokens);
      const profile = await google.gmail({ version: 'v1', auth }).users.getProfile({ userId: 'me' });
      const email = String(profile.data.emailAddress ?? '').toLowerCase();
      if (!email) return back(false, 'Não consegui ler o e-mail da conta.');
      await q(
        `INSERT INTO app.gmail_accounts (email, instance, refresh_token) VALUES ($1, $2, $3)
         ON CONFLICT (email) DO UPDATE SET instance = EXCLUDED.instance, refresh_token = EXCLUDED.refresh_token`,
        [email, instance, tokens.refresh_token],
      );
      await saveSetting('EMAILS', JSON.stringify({ ...emailsByNumber(), [instance]: email }), 'google');
      await renewGmailWatch(email).catch(() => undefined);
      return back(true, `E-mail ${email} conectado ao número ${instance}.`);
    } catch (e: any) {
      return back(false, `Não consegui conectar: ${String(e.message).slice(0, 150)}`);
    }
  });

  app.register(async (api) => {
    api.addHook('onRequest', requireAuth);

    // numero do Gabriel: fora do login do Gabriel, nada dele (conversa, mensagem, e-mail, agenda, numero) sai daqui
    api.addHook('preHandler', async (req, reply) => {
      const route = req.routeOptions.url ?? '';
      const p = (req.params ?? {}) as Record<string, string>;
      if (!p.instance && !p.name && !(p.id && /^\/api\/(threads|messages)\/:id/.test(route))) return;
      const hidden = await hiddenInstances(req);
      if (!hidden.length) return;
      let instance: string | undefined;
      if (p.instance && hidden.includes(p.instance)) return bad(reply, 'Número não encontrado.', 404);
      if (p.name && hidden.includes(p.name)) return bad(reply, 'Número não encontrado.', 404);
      if (route.startsWith('/api/threads/:id')) {
        instance = (await one<{ instance: string }>(`SELECT instance FROM app.threads WHERE id::text = $1`, [p.id]).catch(() => undefined))?.instance;
      } else if (route.startsWith('/api/messages/:id')) {
        instance = (await one<{ instance: string }>(`SELECT t.instance FROM app.messages m JOIN app.threads t ON t.id = m.thread_id WHERE m.id::text = $1`, [p.id]).catch(() => undefined))?.instance;
      }
      if (instance && hidden.includes(instance)) return bad(reply, 'Conversa não encontrada.', 404);
    });


    // ---------------------------------------------------------------- inicio
    api.get('/api/summary', async (req) => {
      const hidden = await hiddenInstances(req);
      const [approvals, incidents, unanswered, promises, today, events, takeovers] = await Promise.all([
        q(`SELECT a.id, a.code, a.action, a.requested_by, a.created_at, coalesce((SELECT cn.name FROM app.contact_names cn WHERE cn.instance = t.instance AND cn.phone = c.phone), c.name, c.phone, c.email) AS contact, a.thread_id
             FROM app.pending_approvals a JOIN app.threads t ON t.id = a.thread_id JOIN app.contacts c ON c.id = t.contact_id
            WHERE a.status = 'PENDING' AND NOT (t.instance = ANY($1::text[])) ORDER BY a.created_at`, [hidden]),
        q(`SELECT id, severity, title, status, opened_at FROM sentinela.incidents WHERE status <> 'RESOLVED' ORDER BY severity DESC, opened_at`),
        q(`SELECT t.id, t.instance, coalesce((SELECT cn.name FROM app.contact_names cn WHERE cn.instance = t.instance AND cn.phone = c.phone), c.name, c.phone, c.email) AS contact, t.last_inbound_at
             FROM app.threads t JOIN app.contacts c ON c.id = t.contact_id
            WHERE t.last_inbound_at > now() - interval '3 days' AND t.last_inbound_at < now() - interval '1 hour'
              AND (t.last_outbound_at IS NULL OR t.last_outbound_at < t.last_inbound_at) AND NOT coalesce(t.last_inbound_closing, false)
              AND NOT (t.instance = ANY($1::text[]))
            ORDER BY t.last_inbound_at LIMIT 20`, [hidden]),
        q(`SELECT t.id AS thread_id, coalesce((SELECT cn.name FROM app.contact_names cn WHERE cn.instance = t.instance AND cn.phone = c.phone), c.name, c.phone, c.email) AS contact, p->>'o_que' AS what, p->>'prazo' AS due
             FROM app.threads t JOIN app.contacts c ON c.id = t.contact_id, jsonb_array_elements(coalesce(t.facts->'promessas', '[]')) p
            WHERE (p->>'prazo') ~ '^\\d{4}-\\d{2}-\\d{2}$' AND (p->>'prazo')::date <= current_date AND NOT (t.instance = ANY($1::text[])) LIMIT 20`, [hidden]),
        one(`SELECT
               (SELECT count(DISTINCT thread_id)::int FROM app.messages WHERE direction = 'INBOUND' AND created_at::date = current_date) AS conversations,
               (SELECT coalesce(avg(latency_ms), 0)::int FROM app.agent_runs WHERE created_at::date = current_date AND latency_ms > 0) AS avg_latency_ms,
               (SELECT count(*)::int FROM sentinela.incidents WHERE opened_at::date = current_date) AS incidents,
               (SELECT count(*)::int FROM app.agent_runs WHERE created_at::date = current_date AND outcome IN ('DRAFT','SENT')) AS replies`),
        redis.lrange('painel:events:log', 0, 49),
        countTakeovers(),
      ]);
      return {
        needsYou: { approvals, incidents, unanswered, promises, takeovers },
        today: { ...(today as object), costUsd: await costToday() },
        timeline: events.map((e) => JSON.parse(e)),
      };
    });

    // ---------------------------------------------------------------- cena 3D do Inicio: cada numero e uma ilha com a sua "pessoa"
    api.get('/api/scene', async (req) => {
      const hidden = await hiddenInstances(req);
      const roles = [...instanceRoles()].filter(([n, r]) => r !== 'OFF' && r !== 'CENTRAL' && !hidden.includes(n));
      const central = centralInstance();
      const [threads, resources, monitors, approvals, incidents, numbers, runs] = await Promise.all([
        q(`SELECT * FROM (
             SELECT t.id, t.instance, t.channel, t.active_agent, coalesce((SELECT cn.name FROM app.contact_names cn WHERE cn.instance = t.instance AND cn.phone = c.phone), c.name, c.phone, c.email) AS contact, c.tags, c.role, t.ai_enabled, t.ai_auto,
                    t.last_inbound_at, t.last_outbound_at, t.last_inbound_closing, left(lm.content, 120) AS last, lm.status AS last_status,
                    row_number() OVER (PARTITION BY t.instance ORDER BY coalesce(t.last_inbound_at, t.updated_at) DESC) AS rn
               FROM app.threads t JOIN app.contacts c ON c.id = t.contact_id
               LEFT JOIN LATERAL (SELECT content, status FROM app.messages m WHERE m.thread_id = t.id ORDER BY created_at DESC LIMIT 1) lm ON true
              WHERE coalesce(t.last_inbound_at, t.updated_at) > now() - interval '7 days') x
            WHERE rn <= 12 AND NOT (instance = ANY($1::text[]))`, [hidden]),
        q(`SELECT source, external_id, name, kind, status, meta FROM sentinela.resources WHERE status <> 'SUSPENDED' AND source IN ('RENDER', 'VERCEL')
            ORDER BY (status IN ('FAIL', 'WARN')) DESC, name LIMIT 14`),
        q(`SELECT id, name, url, last_status, last_latency_ms FROM sentinela.monitors WHERE enabled ORDER BY (last_status = 'FAIL') DESC, name LIMIT 6`),
        q(`SELECT thread_id FROM app.pending_approvals WHERE status = 'PENDING'`),
        q(`SELECT id, severity, title, resource_id FROM sentinela.incidents WHERE status <> 'RESOLVED'`),
        Promise.all([...instanceRoles()].filter(([n, r]) => r !== 'OFF' && !hidden.includes(n)).map(async ([name, role]) => {
          let state = 'desconhecido';
          try { state = await connectionState(name); } catch { /* Evolution fora */ }
          const c = await one<{ n24: number; threads: number }>(
            `SELECT count(*) FILTER (WHERE m.direction = 'INBOUND' AND m.created_at > now() - interval '24 hours')::int AS n24,
                    count(DISTINCT t.id) FILTER (WHERE t.last_inbound_at > now() - interval '24 hours')::int AS threads
               FROM app.threads t LEFT JOIN app.messages m ON m.thread_id = t.id WHERE t.instance = $1`, [name],
          );
          const p = personaFor(name);
          return { name, role, state, persona: p.name, about: p.about, messages24h: c?.n24 ?? 0, active24h: c?.threads ?? 0 };
        })),
        one<{ n: number; drafts: number; sent: number }>(
          `SELECT count(*)::int n, count(*) FILTER (WHERE outcome = 'DRAFT')::int drafts, count(*) FILTER (WHERE outcome = 'SENT')::int sent
             FROM app.agent_runs WHERE created_at::date = current_date`,
        ),
      ]);
      const pendingSet = new Set(approvals.map((a: any) => a.thread_id));
      const flags = threads.length ? await redis.mget(threads.map((t: any) => keys.takeover(t.id))) : [];
      const incidentBy = new Map(incidents.map((i: any) => [i.resource_id, i]));
      const ROLE_LABEL: Record<string, string> = { ATENDIMENTO: 'atende clientes', GABRIEL: 'pessoa · só contatos liberados', OBSERVAR: 'só aprendendo', CENTRAL: 'orquestrador' };
      const areas = [
        { id: 'central', kind: 'hub', name: 'Maestro', who: central ? `orquestrador · número ${central}` : 'orquestrador · fala com você pela conversa "Você"', state: central ? (numbers.find((n) => n.name === central)?.state ?? 'desconhecido') : 'open' },
        ...roles.map(([name, role]) => {
          const n = numbers.find((x) => x.name === name)!;
          return { id: name, kind: 'desks', name: n.persona, who: `${ROLE_LABEL[role] ?? role} · número ${name}`, role, state: n.state, about: n.about, messages24h: n.messages24h, active24h: n.active24h };
        }),
        { id: 'sentinela', kind: 'racks', name: 'Sentinela', who: 'Render, Vercel e sites vigiados', state: 'open' },
      ];
      const items: any[] = [{
        id: 'hub', area: 'central', name: 'Maestro', status: 'ok', link: '/agentes',
        sub: 'Lê as mensagens, escolhe quem responde e fala com você',
        extra: { Hoje: `${runs?.n ?? 0} execuções · ${runs?.sent ?? 0} enviadas · ${runs?.drafts ?? 0} rascunhos`, Número: central ?? 'ainda sem número próprio' },
      }];
      threads.forEach((t: any, i: number) => {
        if (!areas.some((a) => a.id === t.instance)) return;
        const unanswered = t.last_inbound_at && !t.last_inbound_closing && (!t.last_outbound_at || new Date(t.last_outbound_at) < new Date(t.last_inbound_at));
        const pending = pendingSet.has(t.id);
        const takeover = !!flags[i];
        const old = unanswered && Date.now() - new Date(t.last_inbound_at).getTime() > 3600_000;
        items.push({
          id: `t:${t.id}`, area: t.instance, name: t.contact, link: `/conversas/${t.id}`,
          status: pending || old ? 'warn' : 'ok',
          sub: pending ? 'Aprovação esperando você' : takeover ? 'Com você agora' : unanswered ? 'Sem resposta' : String(t.last ?? '').replace(/^⁣/, '').slice(0, 80) || 'Conversa',
          extra: {
            Canal: t.channel === 'GMAIL' ? 'Gmail' : 'WhatsApp',
            'IA liberada': t.ai_auto ? 'sim, responde sozinha' : t.ai_enabled ? 'sim, em rascunho' : 'não',
            ...(t.last_status === 'DRAFT' ? { 'Última resposta': 'rascunho esperando você' } : {}),
          },
        });
      });
      for (const r of resources as any[]) {
        const inc: any = incidentBy.get(`${String(r.source).toLowerCase()}:${r.external_id}`);
        const dep = r.meta?.lastDeploy ?? r.meta?.production;
        items.push({
          id: `r:${r.source}:${r.external_id}`, area: 'sentinela', name: r.name, link: inc ? `/sentinela?incidente=${inc.id}` : '/sentinela?aba=servicos',
          status: inc?.severity === 'CRITICAL' || r.status === 'FAIL' ? 'crit' : inc || r.status === 'WARN' ? 'warn' : 'ok',
          sub: inc ? inc.title : `${r.source === 'RENDER' ? 'Render' : 'Vercel'} · ${r.status === 'DEPLOYING' ? 'publicando' : 'no ar'}`,
          extra: { Provedor: r.source === 'RENDER' ? 'Render' : 'Vercel', ...(r.meta?.plan ? { Plano: r.meta.plan } : {}), ...(dep ? { 'Último deploy': `${dep.status ?? dep.state ?? ''} ${dep.commitId ?? dep.commitSha ?? ''} ${String(dep.commit ?? '').split('\n')[0].slice(0, 60)}`.trim() } : {}) },
        });
      }
      for (const m of monitors as any[]) {
        const inc: any = incidentBy.get(`url:${m.id}`);
        items.push({
          id: `m:${m.id}`, area: 'sentinela', name: m.name, link: inc ? `/sentinela?incidente=${inc.id}` : '/sentinela?aba=monitores',
          status: m.last_status === 'FAIL' ? 'crit' : m.last_status === 'WARN' ? 'warn' : 'ok',
          sub: `Site vigiado · ${m.last_status === 'FAIL' ? 'fora do ar' : m.last_latency_ms ? `${m.last_latency_ms} ms` : 'sem checagem'}`,
          extra: { Endereço: m.url },
        });
      }
      return { areas, items, threadAreas: Object.fromEntries(threads.map((t: any) => [t.id, t.instance])) };
    });
    // ---------------------------------------------------------------- conversas
    api.get('/api/threads', async (req) => {
      const f = req.query as Record<string, string | undefined>;
      const where: string[] = [];
      const params: unknown[] = [];
      const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('$?', `$${params.length}`)); };
      add(`NOT (t.instance = ANY($?::text[]))`, (await hiddenInstances(req)));
      if (f.channel) add(`t.channel = $?::app.channel`, f.channel);
      if (f.instance) add(`t.instance = ANY(string_to_array($?, ','))`, f.instance);
      if (f.agent) add(`t.active_agent::text = ANY(string_to_array($?, ','))`, f.agent);
      if (f.status) add(`t.status::text = ANY(string_to_array($?, ','))`, f.status);
      if (f.stage) add(`c.crm_stage::text = ANY(string_to_array($?, ','))`, f.stage);
      if (f.tag) add(`$? = ANY(c.tags)`, f.tag);
      if (f.pending === '1') where.push(`EXISTS (SELECT 1 FROM app.pending_approvals a WHERE a.thread_id = t.id AND a.status = 'PENDING')`);
      if (f.unanswered === '1') where.push(`t.last_inbound_at IS NOT NULL AND (t.last_outbound_at IS NULL OR t.last_outbound_at < t.last_inbound_at) AND NOT coalesce(t.last_inbound_closing, false)`);
      if (f.since) add(`coalesce(t.last_inbound_at, t.updated_at) > now() - make_interval(hours => $?::int)`, Number(f.since));
      if (f.q) add(`(c.name ILIKE $? OR c.phone LIKE '%' || regexp_replace($?, '\\D', '', 'g') || '%' OR c.email ILIKE $?
                     OR EXISTS (SELECT 1 FROM app.messages m2 WHERE m2.thread_id = t.id AND m2.content ILIKE $?))`.replace(/\$\?/g, `$${params.length + 1}`), `%${f.q}%`);
      if (f.cursor) add(`coalesce(lm.created_at, t.updated_at) < $?::timestamptz`, f.cursor);
      const rows = await q(
        `SELECT t.id, t.channel, t.instance, t.active_agent, t.status, t.company_slug, t.subject,
                c.id AS contact_id, coalesce((SELECT cn.name FROM app.contact_names cn WHERE cn.instance = t.instance AND cn.phone = c.phone), c.name, c.phone, c.email) AS contact, c.phone, c.email, c.tags, c.crm_stage, c.role, t.ai_enabled, t.ai_auto,
                lm.content AS last_content, lm.direction AS last_direction, lm.sender AS last_sender, lm.status AS last_status,
                coalesce(lm.created_at, t.updated_at) AS last_at,
                (SELECT count(*)::int FROM app.pending_approvals a WHERE a.thread_id = t.id AND a.status = 'PENDING') AS pending,
                (t.last_inbound_at IS NOT NULL AND (t.last_outbound_at IS NULL OR t.last_outbound_at < t.last_inbound_at) AND NOT coalesce(t.last_inbound_closing, false)) AS unanswered
           FROM app.threads t JOIN app.contacts c ON c.id = t.contact_id
           LEFT JOIN LATERAL (SELECT content, direction, sender, status, created_at FROM app.messages m
                               WHERE m.thread_id = t.id ORDER BY created_at DESC LIMIT 1) lm ON true
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY coalesce(lm.created_at, t.updated_at) DESC LIMIT 50`,
        params,
      );
      const flags = rows.length ? await redis.mget(rows.map((r: any) => keys.takeover(r.id))) : [];
      const nameOf = await nameResolver();
      let out = rows.map((r: any, i) => ({ ...r, instance_label: instanceLabel(r.instance), contact: r.channel === 'WHATSAPP' ? nameOf(r.instance, r.phone, r.contact) : r.contact, last_content: String(r.last_content ?? '').replace(/^⁣/, '').slice(0, 140), takeover: !!flags[i] }));
      if (f.takeover === '1') out = out.filter((r) => r.takeover);
      return { items: out, nextCursor: rows.length === 50 ? (rows[49] as any).last_at : null };
    });

    api.get<{ Params: { id: string } }>('/api/threads/:id', async (req, reply) => {
      const thread = await getThread(req.params.id);
      if (!thread) return bad(reply, 'Conversa não encontrada.', 404);
      const [contact, messages, approvals, tickets, runs, other, takeover] = await Promise.all([
        one(`SELECT * FROM app.contacts WHERE id = $1`, [thread.contact_id]),
        q(`SELECT id, direction, sender, status, content, media, metadata - 'raw' AS metadata, created_at FROM app.messages
            WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 200`, [thread.id]),
        q(`SELECT * FROM app.pending_approvals WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 10`, [thread.id]),
        q(`SELECT * FROM app.tickets WHERE contact_id = $1 ORDER BY created_at DESC LIMIT 10`, [thread.contact_id]),
        q(`SELECT id, agent, model, outcome, latency_ms, cost_usd, route, tool_calls, error, created_at FROM app.agent_runs
            WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 15`, [thread.id]),
        q(`SELECT id, channel, instance, summary, updated_at FROM app.threads WHERE contact_id = $1 AND id <> $2`, [thread.contact_id, thread.id]),
        redis.ttl(keys.takeover(thread.id)),
      ]);
      const nameOf = await nameResolver();
      if (contact && thread.channel === 'WHATSAPP') {
        const agenda = await one<{ name: string }>(`SELECT name FROM app.contact_names WHERE instance = $1 AND phone = $2`, [thread.instance, (contact as any).phone]);
        (contact as any).name = nameOf(thread.instance, (contact as any).phone, agenda?.name ?? (contact as any).name);
      }
      return {
        thread: { ...thread, instance_label: instanceLabel(thread.instance) }, contact, approvals, tickets, runs,
        otherThreads: other.map((t: any) => ({ ...t, instance_label: instanceLabel(t.instance) })),
        takeover: takeover === -1 ? { on: true, until: null } : takeover > 0 ? { on: true, until: new Date(Date.now() + takeover * 1000) } : { on: false },
        messages: messages.reverse().map((m: any) => ({ ...m, content: String(m.content).replace(/^⁣/, '') })),
      };
    });

    // assumir (IA em silencio por 30 min, ou ate devolver) / devolver
    api.post<{ Params: { id: string } }>('/api/threads/:id/takeover', async (req, reply) => {
      const thread = await getThread(req.params.id);
      if (!thread) return bad(reply, 'Conversa não encontrada.', 404);
      await redis.set(keys.takeover(thread.id), user(req), 'EX', TAKEOVER_SECONDS);
      await cancelPendingRespond(thread.id);
      return { ok: true };
    });
    api.post<{ Params: { id: string } }>('/api/threads/:id/release', async (req, reply) => {
      const b = z.object({ agent: z.enum(['JOAO', 'CLARA', 'GABRIEL']).optional() }).parse(req.body ?? {});
      const thread = await getThread(req.params.id);
      if (!thread) return bad(reply, 'Conversa não encontrada.', 404);
      await redis.del(keys.takeover(thread.id));
      await setThread(thread.id, { status: 'OPEN', ...(b.agent ? { active_agent: b.agent, pending_handoff: null } : {}) });
      // a IA assume de volta: se o contato ficou sem resposta, ela responde agora
      const unanswered = thread.last_inbound_at && !thread.last_inbound_closing && (!thread.last_outbound_at || new Date(thread.last_outbound_at) < new Date(thread.last_inbound_at));
      if (unanswered) await enqueueRespond(thread.id, thread.channel, { now: true });
      return { ok: true, answering: !!unanswered };
    });
    api.post<{ Params: { id: string } }>('/api/threads/:id/status', async (req, reply) => {
      const b = z.object({ status: z.enum(['OPEN', 'PAUSED', 'CLOSED']) }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Status inválido.');
      await setThread(req.params.id, { status: b.data.status });
      // resolvida: sai de "sem resposta" (ate o contato mandar algo novo que peca resposta)
      if (b.data.status === 'CLOSED') await q(`UPDATE app.threads SET last_inbound_closing = true WHERE id = $1`, [req.params.id]);
      return { ok: true };
    });
    // escrever como humano: sai na hora e coloca a conversa com voce por 30 min
    api.post<{ Params: { id: string } }>('/api/threads/:id/send', async (req, reply) => {
      const b = z.object({ text: z.string().min(1).max(4000) }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Escreva a mensagem.');
      const thread = await getThread(req.params.id);
      if (!thread) return bad(reply, 'Conversa não encontrada.', 404);
      if (!(await redis.exists(keys.takeover(thread.id)))) await redis.set(keys.takeover(thread.id), user(req), 'EX', TAKEOVER_SECONDS);
      await cancelPendingRespond(thread.id);
      await deliver({ thread, agent: 'HUMAN', text: b.data.text, force: true });
      return { ok: true };
    });
    api.patch<{ Params: { id: string } }>('/api/threads/:id/facts', async (req, reply) => {
      const b = z.object({ facts: z.record(z.string(), z.unknown()).optional(), summary: z.string().optional() }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Dados inválidos.');
      await setThread(req.params.id, { ...(b.data.facts ? { facts: b.data.facts } : {}), ...(b.data.summary !== undefined ? { summary: b.data.summary || null, summary_at: new Date() } : {}) });
      return { ok: true };
    });

    // rascunho da IA: enviar (com edicao opcional) ou descartar
    api.post<{ Params: { id: string } }>('/api/messages/:id/send', async (req, reply) => {
      const b = z.object({ text: z.string().max(4000).optional() }).parse(req.body ?? {});
      const m = await one<{ id: string; thread_id: string; sender: Agent; status: string; content: string }>(`SELECT * FROM app.messages WHERE id = $1`, [req.params.id]);
      if (!m || m.status !== 'DRAFT') return bad(reply, 'Esse rascunho já foi usado ou não existe.');
      const thread = (await getThread(m.thread_id))!;
      await q(`UPDATE app.messages SET status = 'DRAFT_DISCARDED' WHERE id = $1`, [m.id]);
      await deliver({ thread, agent: m.sender ?? 'HUMAN', text: (b.text ?? m.content).trim(), force: true });
      return { ok: true };
    });
    api.post<{ Params: { id: string } }>('/api/messages/:id/discard', async (req) => {
      await q(`UPDATE app.messages SET status = 'DRAFT_DISCARDED' WHERE id = $1 AND status = 'DRAFT'`, [req.params.id]);
      return { ok: true };
    });

    api.patch<{ Params: { id: string } }>('/api/contacts/:id', async (req, reply) => {
      const b = z.object({
        name: z.string().max(200).nullable().optional(), company: z.string().max(200).nullable().optional(),
        role: z.enum(['CLIENTE', 'LEAD', 'FORNECEDOR', 'PARCEIRO', 'PESSOAL']).optional(), tags: z.array(z.string().max(40)).max(20).optional(),
        notes: z.string().nullable().optional(), crm_stage: z.enum(['NEW', 'QUALIFIED', 'PROPOSAL', 'NEGOTIATION', 'CUSTOMER', 'LOST']).optional(),
        opted_out: z.boolean().optional(),
        treatment: z.string().nullable().optional(),
      }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Dados inválidos.');
      const cols = Object.entries(b.data).filter(([, v]) => v !== undefined);
      if (!cols.length) return { ok: true };
      await q(
        `UPDATE app.contacts SET ${cols.map(([k], i) => `${k} = $${i + 2}${k === 'crm_stage' ? '::app.crm_stage' : ''}`).join(', ')}, updated_at = now() WHERE id = $1`,
        [req.params.id, ...cols.map(([, v]) => v)],
      );
      // nome corrigido a mao: vale em todos os numeros e ganha do nome que vem do WhatsApp (perfil da pessoa)
      if (b.data.name !== undefined) {
        const c = await one<{ phone: string | null }>(`SELECT phone FROM app.contacts WHERE id = $1`, [req.params.id]);
        const name = (b.data.name ?? '').trim();
        if (c?.phone) {
          if (name) {
            for (const inst of instanceRoles().keys()) {
              await q(
                `INSERT INTO app.contact_names (instance, phone, name, manual) VALUES ($1, $2, $3, true)
                 ON CONFLICT (instance, phone) DO UPDATE SET name = EXCLUDED.name, manual = true, updated_at = now()`,
                [inst, c.phone, name.slice(0, 120)],
              );
            }
          } else {
            await q(`DELETE FROM app.contact_names WHERE phone = $1 AND manual`, [c.phone]);
          }
        }
      }
      // editado a mao: o aprendizado automatico nao sobrescreve mais (ate pedir para reaprender)
      if (b.data.treatment !== undefined) await q(`UPDATE app.contacts SET treatment_manual = true, treatment_at = now() WHERE id = $1`, [req.params.id]);
      return { ok: true };
    });
    // reaprender o jeito com este contato a partir das mensagens (desfaz edicao manual)
    api.post<{ Params: { id: string } }>('/api/threads/:id/treatment', async (req, reply) => {
      const t = await getThread(req.params.id);
      if (!t) return bad(reply, 'Conversa não encontrada.', 404);
      await q(`UPDATE app.contacts SET treatment_manual = false WHERE id = $1`, [t.contact_id]);
      const text = await buildContactTreatment(t.id).catch((e) => { throw new Error(`Não consegui gerar agora: ${e.message}`); });
      if (!text) return bad(reply, 'Ainda há poucas mensagens suas para esta pessoa (mínimo 4).');
      return { treatment: text };
    });

    // ---------------------------------------------------------------- aprovacoes
    api.get('/api/approvals', async (req) => {
      const status = (req.query as any).status ?? 'PENDING';
      return q(
        `SELECT a.*, coalesce((SELECT cn.name FROM app.contact_names cn WHERE cn.instance = t.instance AND cn.phone = c.phone), c.name, c.phone, c.email) AS contact, c.company, c.crm_stage, t.channel, t.instance, t.summary
           FROM app.pending_approvals a JOIN app.threads t ON t.id = a.thread_id JOIN app.contacts c ON c.id = t.contact_id
          WHERE ($1 = 'ALL' OR a.status = $1) AND NOT (t.instance = ANY($2::text[])) ORDER BY a.created_at DESC LIMIT 100`,
        [status, (await hiddenInstances(req))],
      );
    });
    api.post<{ Params: { id: string } }>('/api/approvals/:id/decide', async (req, reply) => {
      const b = z.object({ decision: z.enum(['APPROVE', 'REJECT', 'EDIT']), text: z.string().max(4000).optional() }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Decisão inválida.');
      try {
        return { status: await decideApproval(req.params.id, b.data.decision, b.data.text) };
      } catch (e: any) {
        return bad(reply, e.message);
      }
    });

    // ---------------------------------------------------------------- agentes
    api.get('/api/agents', async () => {
      const stats = await q(
        `SELECT agent,
                count(*)::int AS runs,
                count(*) FILTER (WHERE created_at::date = current_date)::int AS runs_today,
                count(*) FILTER (WHERE outcome = 'DRAFT')::int AS drafts,
                count(*) FILTER (WHERE outcome = 'SENT')::int AS sent,
                count(*) FILTER (WHERE outcome = 'APPROVAL')::int AS approvals,
                count(*) FILTER (WHERE outcome = 'ERROR')::int AS errors,
                count(*) FILTER (WHERE outcome = 'SILENT')::int AS silent,
                count(*) FILTER (WHERE jsonb_array_length(coalesce(route->'handoffs', '[]')) > 0)::int AS handoffs,
                coalesce(avg(latency_ms) FILTER (WHERE latency_ms > 0), 0)::int AS avg_latency_ms,
                coalesce(sum(cost_usd), 0)::float AS cost_usd,
                coalesce(sum(cost_usd) FILTER (WHERE created_at::date = current_date), 0)::float AS cost_today
           FROM app.agent_runs WHERE created_at > now() - interval '7 days' GROUP BY agent`,
      );
      const active = await q(`SELECT active_agent AS agent, count(*)::int AS n FROM app.threads WHERE last_inbound_at > now() - interval '24 hours' GROUP BY 1`);
      return { stats, active };
    });

    // base de conhecimento
    api.get('/api/knowledge', async (req) => {
      const f = req.query as Record<string, string | undefined>;
      return q(
        `SELECT id, company_slug, instance, kind, source, title, content, active, updated_at, embedding IS NOT NULL AS indexed FROM app.knowledge_chunks
          WHERE ($1::text IS NULL OR title ILIKE '%' || $1 || '%' OR content ILIKE '%' || $1 || '%')
            AND ($2::text IS NULL OR kind = $2) AND ($3::text IS NULL OR company_slug = $3) AND ($4::text IS NULL OR source LIKE $4 || '%')
            AND ($5::text IS NULL OR instance = $5 OR ($5 = '*' AND instance IS NULL)) AND active AND kind <> 'persona'
          ORDER BY updated_at DESC LIMIT 300`,
        [f.q || null, f.kind || null, f.company || null, f.source || null, f.instance || null],
      );
    });
    const KnowledgeBody = z.object({
      title: z.string().min(2).max(200), content: z.string().min(2),
      kind: z.enum(['produto', 'politica', 'faq', 'procedimento', 'contato', 'estilo', 'manual']).default('faq'),
      company_slug: z.string().nullable().optional(),
      instance: z.string().nullable().optional(),   // null = todos os numeros
    });
    api.post('/api/knowledge', async (req, reply) => {
      const b = KnowledgeBody.safeParse(req.body);
      if (!b.success) return bad(reply, 'Preencha título e conteúdo.');
      await addKnowledge({ title: b.data.title, content: b.data.content, kind: b.data.kind, company: b.data.company_slug ?? null, instance: b.data.instance ?? null, source: `painel:${user(req)}` });
      return { ok: true };
    });
    api.patch<{ Params: { id: string } }>('/api/knowledge/:id', async (req, reply) => {
      const b = KnowledgeBody.partial().safeParse(req.body);
      if (!b.success) return bad(reply, 'Dados inválidos.');
      await q(
        `UPDATE app.knowledge_chunks SET title = coalesce($2, title), content = coalesce($3, content), kind = coalesce($4, kind),
           company_slug = CASE WHEN $5 THEN $6 ELSE company_slug END,
           instance = CASE WHEN $7 THEN $8 ELSE instance END,
           embedding = CASE WHEN $3 IS NOT NULL AND $3 <> content THEN NULL ELSE embedding END, updated_at = now() WHERE id = $1`,
        [req.params.id, b.data.title ?? null, b.data.content ?? null, b.data.kind ?? null, b.data.company_slug !== undefined, b.data.company_slug ?? null, b.data.instance !== undefined, b.data.instance ?? null],
      );
      return { ok: true };
    });
    api.delete<{ Params: { id: string } }>('/api/knowledge/:id', async (req) => {
      await q(`UPDATE app.knowledge_chunks SET active = false, updated_at = now() WHERE id = $1`, [req.params.id]);
      return { ok: true };
    });
    api.get('/api/knowledge/gaps', async (req) =>
      q(`SELECT g.*, (SELECT coalesce(c.name, c.phone) FROM app.threads t JOIN app.contacts c ON c.id = t.contact_id WHERE t.id = g.thread_id) AS contact
           FROM app.knowledge_gaps g WHERE resolved_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM app.threads t WHERE t.id = g.thread_id AND t.instance = ANY($1::text[]))
          ORDER BY created_at DESC LIMIT 100`, [(await hiddenInstances(req))]));
    api.post<{ Params: { id: string } }>('/api/knowledge/gaps/:id/answer', async (req, reply) => {
      const b = z.object({ answer: z.string().min(2), instances: z.array(z.string().min(1)).optional() }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Escreva a resposta.');
      const g = await one<{ question: string; company_slug: string | null; instance: string | null }>(`SELECT * FROM app.knowledge_gaps WHERE id = $1`, [req.params.id]);
      if (!g) return bad(reply, 'Pergunta não encontrada.', 404);
      // cada IA marcada aprende a resposta (so ela usa); sem escolha, vale para quem perguntou
      const targets = b.data.instances?.length ? [...new Set(b.data.instances)] : [g.instance];
      for (const inst of targets) await addKnowledge({ title: g.question.slice(0, 200), content: b.data.answer, kind: 'faq', company: g.company_slug, instance: inst, source: `painel:${user(req)}` });
      await q(`UPDATE app.knowledge_gaps SET resolved_at = now() WHERE id = $1`, [req.params.id]);
      return { ok: true };
    });
    api.post<{ Params: { id: string } }>('/api/knowledge/gaps/:id/dismiss', async (req) => {
      await q(`UPDATE app.knowledge_gaps SET resolved_at = now() WHERE id = $1`, [req.params.id]);
      return { ok: true };
    });

    api.get('/api/companies', async () => q(`SELECT * FROM app.companies ORDER BY id`));
    api.patch<{ Params: { slug: string } }>('/api/companies/:slug', async (req, reply) => {
      const b = z.object({
        name: z.string().max(200).optional(), description: z.string().optional(), topics: z.string().optional(),
        site: z.string().nullable().optional(), catalog_url: z.string().nullable().optional(), active: z.boolean().optional(),
      }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Dados inválidos.');
      const cols = Object.entries(b.data).filter(([, v]) => v !== undefined);
      if (cols.length) await q(`UPDATE app.companies SET ${cols.map(([k], i) => `${k} = $${i + 2}`).join(', ')} WHERE slug = $1`, [req.params.slug, ...cols.map(([, v]) => v)]);
      return { ok: true };
    });

    // ---------------------------------------------------------------- sentinela
    api.get('/api/sentinela/incidents', async (req) => {
      const status = (req.query as any).status ?? 'ACTIVE';
      return q(
        `SELECT * FROM sentinela.incidents WHERE ($1 = 'ALL' OR ($1 = 'ACTIVE' AND status <> 'RESOLVED') OR status = $1)
          ORDER BY (status = 'RESOLVED'), opened_at DESC LIMIT 200`,
        [status],
      );
    });
    api.get<{ Params: { id: string } }>('/api/sentinela/incidents/:id', async (req, reply) => {
      const inc = await one(`SELECT * FROM sentinela.incidents WHERE id = $1`, [Number(req.params.id)]);
      if (!inc) return bad(reply, 'Incidente não encontrado.', 404);
      const [events, observations] = await Promise.all([
        q(`SELECT * FROM sentinela.incident_events WHERE incident_id = $1 ORDER BY created_at`, [inc.id]),
        q(`SELECT kind, value, status, details, observed_at FROM sentinela.observations WHERE resource_id = $1
            AND observed_at > $2::timestamptz - interval '2 hours' ORDER BY observed_at LIMIT 500`, [inc.resource_id, inc.opened_at]),
      ]);
      return { incident: inc, events, observations };
    });
    api.post<{ Params: { id: string } }>('/api/sentinela/incidents/:id/ack', async (req) => ({ ok: !!(await ack(Number(req.params.id), user(req))) }));
    api.post<{ Params: { id: string } }>('/api/sentinela/incidents/:id/resolve', async (req) => {
      const b = z.object({ rootCause: z.string().max(1000).optional() }).parse(req.body ?? {});
      return { ok: !!(await resolveManually(Number(req.params.id), user(req), b.rootCause)) };
    });
    api.get('/api/sentinela/resources', async () =>
      q(`SELECT * FROM sentinela.resources ORDER BY (status = 'SUSPENDED'), source, name`));

    const MonitorBody = z.object({
      name: z.string().min(1).max(120), url: z.string().url(), method: z.enum(['GET', 'HEAD', 'POST']).default('GET'),
      expect_status: z.array(z.number().int()).default([200]), max_latency_ms: z.number().int().min(200).max(60000).default(5000),
      must_contain: z.array(z.string().max(200)).default([]), must_not_contain: z.array(z.string().max(200)).default([]),
      interval_sec: z.number().int().min(60).max(86400).default(60), failures_to_alert: z.number().int().min(1).max(20).default(3),
      linked_resource: z.string().nullable().optional(), enabled: z.boolean().default(true),
    });
    api.get('/api/sentinela/monitors', async () => q(`SELECT * FROM sentinela.monitors ORDER BY name`));
    api.post('/api/sentinela/monitors', async (req, reply) => {
      const b = MonitorBody.safeParse(req.body);
      if (!b.success) return bad(reply, 'Confira o nome e o endereço (com https://).');
      const m = b.data;
      const row = await one(
        `INSERT INTO sentinela.monitors (name, url, method, expect_status, max_latency_ms, must_contain, must_not_contain, interval_sec, failures_to_alert, linked_resource, enabled)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (url, method) DO UPDATE SET name = EXCLUDED.name, enabled = true RETURNING *`,
        [m.name, m.url, m.method, m.expect_status, m.max_latency_ms, m.must_contain, m.must_not_contain, m.interval_sec, m.failures_to_alert, m.linked_resource ?? null, m.enabled],
      );
      return row;
    });
    api.patch<{ Params: { id: string } }>('/api/sentinela/monitors/:id', async (req, reply) => {
      const b = MonitorBody.partial().safeParse(req.body);
      if (!b.success) return bad(reply, 'Dados inválidos.');
      const cols = Object.entries(b.data).filter(([, v]) => v !== undefined);
      if (cols.length) await q(`UPDATE sentinela.monitors SET ${cols.map(([k], i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [req.params.id, ...cols.map(([, v]) => v)]);
      return { ok: true };
    });
    api.delete<{ Params: { id: string } }>('/api/sentinela/monitors/:id', async (req) => {
      await q(`DELETE FROM sentinela.monitors WHERE id = $1`, [req.params.id]);
      return { ok: true };
    });
    api.post('/api/sentinela/check', async (req, reply) => {
      const b = MonitorBody.pick({ url: true }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Informe um endereço com https://');
      return checkUrl({ url: b.data.url, method: 'GET', expect_status: [200], max_latency_ms: 5000, must_contain: [], must_not_contain: [] });
    });
    api.get('/api/sentinela/series', async (req) => {
      const f = req.query as Record<string, string>;
      return q(
        `SELECT extract(epoch from observed_at)::bigint AS t, value, status FROM sentinela.observations
          WHERE resource_id = $1 AND kind = $2 AND observed_at > now() - make_interval(hours => $3::int) ORDER BY observed_at`,
        [f.resource, f.kind ?? 'http_check', Number(f.hours ?? 24)],
      );
    });
    api.get('/api/sentinela/uptime', async () =>
      q(`SELECT resource_id,
                round(100.0 * count(*) FILTER (WHERE status <> 'FAIL' AND observed_at > now() - interval '24 hours') / nullif(count(*) FILTER (WHERE observed_at > now() - interval '24 hours'), 0), 2) AS d1,
                round(100.0 * count(*) FILTER (WHERE status <> 'FAIL') / nullif(count(*), 0), 2) AS d7
           FROM sentinela.observations WHERE kind = 'http_check' AND observed_at > now() - interval '7 days' GROUP BY resource_id`));

    // contatos de alerta
    api.get('/api/sentinela/contacts', async () => q(`SELECT id, name, phone, role, groups, min_severity, sources, quiet_start, quiet_end, escalation_level, verified_at, active FROM sentinela.contacts ORDER BY name`));
    const ContactBody = z.object({
      name: z.string().min(1).max(100), phone: z.string().min(8).max(20),
      role: z.enum(['OWNER', 'ENGINEER', 'FINANCE', 'CLIENT_VIEWER']).default('ENGINEER'),
      min_severity: z.enum(['INFO', 'WARNING', 'CRITICAL']).default('WARNING'),
      sources: z.array(z.enum(['RENDER', 'VERCEL', 'URL', 'SELF', 'COST'])).default([]),
      quiet_start: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(), quiet_end: z.string().regex(/^\d{2}:\d{2}$/).nullable().optional(),
      escalation_level: z.number().int().min(1).max(2).default(1), active: z.boolean().default(true),
    });
    api.post('/api/sentinela/contacts', async (req, reply) => {
      const b = ContactBody.safeParse(req.body);
      if (!b.success) return bad(reply, 'Confira nome e telefone.');
      const c = b.data;
      const phone = normalizePhone(c.phone);
      const codeNum = String(Math.floor(100000 + Math.random() * 900000));
      const row = await one(
        `INSERT INTO sentinela.contacts (name, phone, role, min_severity, sources, quiet_start, quiet_end, escalation_level, active, verify_code)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (phone) DO NOTHING RETURNING id`,
        [c.name, phone, c.role, c.min_severity, c.sources, c.quiet_start ?? null, c.quiet_end ?? null, c.escalation_level, c.active, codeNum],
      );
      if (!row) return bad(reply, 'Esse número já está cadastrado.');
      await sendAlert(phone, `Olá, ${c.name}! Você foi cadastrado para receber alertas do Sentinela da SelfMachine. Para confirmar, responda com o código: ${codeNum}`).catch(() => undefined);
      return { ok: true, note: 'Código enviado por WhatsApp. O contato passa a receber alertas depois de responder o código.' };
    });
    api.patch<{ Params: { id: string } }>('/api/sentinela/contacts/:id', async (req, reply) => {
      const b = ContactBody.omit({ phone: true }).partial().safeParse(req.body);
      if (!b.success) return bad(reply, 'Dados inválidos.');
      const cols = Object.entries(b.data).filter(([, v]) => v !== undefined);
      if (cols.length) await q(`UPDATE sentinela.contacts SET ${cols.map(([k], i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`, [req.params.id, ...cols.map(([, v]) => v)]);
      return { ok: true };
    });
    api.delete<{ Params: { id: string } }>('/api/sentinela/contacts/:id', async (req) => {
      await q(`DELETE FROM sentinela.contacts WHERE id = $1`, [req.params.id]);
      return { ok: true };
    });

    // ---------------------------------------------------------------- custos
    api.get('/api/costs', async () => {
      const [summary, byAgent, byContact, priceBook, fixed, budgets, resources] = await Promise.all([
        costSummary(),
        q(`SELECT agent, coalesce(sum(cost_usd), 0)::float usd FROM app.agent_runs WHERE created_at >= date_trunc('month', now()) GROUP BY agent ORDER BY 2 DESC`),
        q(`SELECT coalesce(c.name, c.phone, c.email) AS contact, coalesce(sum(a.cost_usd), 0)::float usd, count(*)::int runs
             FROM app.agent_runs a JOIN app.threads t ON t.id = a.thread_id JOIN app.contacts c ON c.id = t.contact_id
            WHERE a.created_at >= date_trunc('month', now()) GROUP BY 1 ORDER BY 2 DESC LIMIT 20`),
        q(`SELECT * FROM sentinela.price_book ORDER BY provider, usd_per_month`),
        q(`SELECT * FROM sentinela.fixed_costs ORDER BY name`),
        q(`SELECT * FROM sentinela.budgets`),
        q(`SELECT name, meta->>'plan' AS plan, status FROM sentinela.resources WHERE source = 'RENDER' AND status <> 'SUSPENDED' ORDER BY name`),
      ]);
      return { summary, byAgent, byContact, priceBook, fixed, budgets, renderServices: resources };
    });
    api.put('/api/costs/budget', async (req, reply) => {
      const b = z.object({ provider: z.string().default('TOTAL'), monthly_usd: z.number().min(0) }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Valor inválido.');
      await q(`INSERT INTO sentinela.budgets (provider, monthly_usd) VALUES ($1, $2) ON CONFLICT (provider) DO UPDATE SET monthly_usd = EXCLUDED.monthly_usd`, [b.data.provider, b.data.monthly_usd]);
      return { ok: true };
    });
    api.put('/api/costs/price', async (req, reply) => {
      const b = z.object({ provider: z.string(), item: z.string(), usd_per_month: z.number().min(0) }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Valor inválido.');
      await q(`INSERT INTO sentinela.price_book (provider, item, usd_per_month) VALUES ($1, $2, $3) ON CONFLICT (provider, item) DO UPDATE SET usd_per_month = EXCLUDED.usd_per_month`, [b.data.provider, b.data.item, b.data.usd_per_month]);
      return { ok: true };
    });
    api.post('/api/costs/fixed', async (req, reply) => {
      const b = z.object({ name: z.string().min(1).max(100), usd_per_month: z.number().min(0) }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Informe nome e valor.');
      await q(`INSERT INTO sentinela.fixed_costs (name, usd_per_month) VALUES ($1, $2)`, [b.data.name, b.data.usd_per_month]);
      return { ok: true };
    });
    api.delete<{ Params: { id: string } }>('/api/costs/fixed/:id', async (req) => {
      await q(`DELETE FROM sentinela.fixed_costs WHERE id = $1`, [req.params.id]);
      return { ok: true };
    });

    // ---------------------------------------------------------------- o que o Maestro fez (pedidos dos donos)
    // ---------------------------------------------------------------- respostas prontas e revisao da IA
    api.get('/api/quick-replies', async (req) => {
      const hidden = await hiddenInstances(req);
      const items = await q(
        `SELECT id, instance, intent, periodo, perfil, text, source, vezes_equipe, usos, last_used_at, active, updated_at
           FROM app.quick_replies WHERE NOT (instance = ANY($1::text[])) ORDER BY instance, intent, periodo, active DESC, vezes_equipe DESC`, [hidden],
      );
      const audits = await q(
        `SELECT a.id, a.instance, a.dia, a.tipo, a.gravidade, a.o_que, a.regra, a.thread_id, coalesce(c.name, c.phone) contato
           FROM app.ai_audits a LEFT JOIN app.threads t ON t.id = a.thread_id LEFT JOIN app.contacts c ON c.id = t.contact_id
          WHERE a.dia > current_date - 7 AND NOT (a.instance = ANY($1::text[])) ORDER BY a.dia DESC, a.created_at DESC LIMIT 100`, [hidden],
      ).catch(() => []);
      return { items, audits, instances: [...instanceRoles().keys()].filter((n) => !hidden.includes(n)) };
    });
    api.post('/api/quick-replies', async (req, reply) => {
      const b = z.object({
        instance: z.string().min(1), intent: z.enum(['saudacao_simples', 'saudacao_pergunta', 'catalogo']),
        periodo: z.enum(['manha', 'tarde', 'noite', 'qualquer']).default('qualquer'), perfil: z.enum(['novo', 'recorrente', 'todos']).default('todos'),
        text: z.string().min(1).max(2000),
      }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Resposta inválida.');
      if ((await hiddenInstances(req)).includes(b.data.instance) || !instanceRoles().has(b.data.instance)) return bad(reply, 'Número não encontrado.', 404);
      const r = await one(
        `INSERT INTO app.quick_replies (instance, intent, periodo, perfil, text, source, vezes_equipe) VALUES ($1,$2,$3,$4,$5,'manual',5)
         ON CONFLICT (instance, intent, periodo, perfil, text) DO UPDATE SET active = true, source = 'manual', updated_at = now() RETURNING id`,
        [b.data.instance, b.data.intent, b.data.periodo, b.data.perfil, b.data.text.trim()],
      );
      return { ok: true, id: (r as any)?.id };
    });
    api.patch<{ Params: { id: string } }>('/api/quick-replies/:id', async (req, reply) => {
      const b = z.object({ text: z.string().min(1).max(2000).optional(), active: z.boolean().optional() }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Alteração inválida.');
      const hidden = await hiddenInstances(req);
      const r = await one(
        `UPDATE app.quick_replies SET text = coalesce($2, text), active = coalesce($3, active), source = CASE WHEN $2::text IS NULL THEN source ELSE 'manual' END, updated_at = now()
          WHERE id = $1 AND NOT (instance = ANY($4::text[])) RETURNING id`,
        [req.params.id, b.data.text?.trim() ?? null, b.data.active ?? null, hidden],
      ).catch(() => undefined);
      if (!r) return bad(reply, 'Não encontrada (ou já existe uma igual).', 404);
      return { ok: true };
    });

    api.get('/api/maestro/runs', async (req) => {
      const f = req.query as Record<string, string | undefined>;
      const day = /^\d{4}-\d{2}-\d{2}$/.test(f.day ?? '') ? f.day! : new Intl.DateTimeFormat('sv-SE', { timeZone: env.TIMEZONE }).format(new Date());
      const hidden = await hiddenInstances(req);
      const params: unknown[] = [day, env.TIMEZONE, hidden];
      let extra = '';
      if (f.instance) { params.push(f.instance); extra = ` AND instance = $${params.length}`; }
      const items = await q(
        `SELECT id, instance, request, reply, actions, tools, errors, status, latency_ms, cost_usd::float AS cost_usd, created_at
           FROM app.maestro_runs
          WHERE (created_at AT TIME ZONE $2)::date = $1::date AND NOT (instance = ANY($3::text[]))${extra}
          ORDER BY created_at DESC LIMIT 300`,
        params,
      );
      const people = [...instanceRoles()].filter(([n, r]) => r === 'GABRIEL' && !hidden.includes(n)).map(([n]) => ({ instance: n, name: personaFor(n).name }));
      return { day, people, items: items.map((i: any) => ({ ...i, who: personaFor(i.instance).name })) };
    });

    // revisao da semana do Maestro agora (send=0 so mostra, nao manda no WhatsApp)
    api.post('/api/maestro/review', async (req) => {
      const { weeklyMaestroReview } = await import('../owner/review.js');
      return { text: await weeklyMaestroReview((req.query as any)?.send !== '0') };
    });

    // ---------------------------------------------------------------- jeito de escrever de cada numero
    api.get('/api/personas', async (req) => { const hidden = await hiddenInstances(req); return Promise.all([...instanceRoles()].filter(([n, r]) => r !== 'OFF' && !hidden.includes(n)).map(async ([instance, role]) => {
      const p = await getPersonaProfile(instance);
      return { instance, role, persona: personaFor(instance), profile: p?.content ?? '', updatedAt: p?.updated_at ?? null, messages: await countPersonaMessages(instance) };
    })); });
    api.post<{ Params: { instance: string } }>('/api/personas/:instance/rebuild', async (req, reply) => {
      try {
        const guide = await buildPersonaProfile(req.params.instance);
        if (!guide) return bad(reply, 'Ainda há poucas mensagens suas neste número (mínimo 15). Continue usando o WhatsApp normalmente e tente de novo.');
        return { profile: guide };
      } catch (e: any) {
        return bad(reply, `Não consegui gerar agora: ${e.message}`);
      }
    });
    api.put<{ Params: { instance: string } }>('/api/personas/:instance', async (req, reply) => {
      const b = z.object({ profile: z.string().min(10) }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Escreva o jeito de escrever (mínimo 10 caracteres).');
      await savePersonaProfile(req.params.instance, b.data.profile, `painel:${user(req)}`);
      return { ok: true };
    });

    // ---------------------------------------------------------------- cada IA (numero): regras e contatos liberados
    api.get('/api/numbers', async (req) => { const hidden = await hiddenInstances(req); return Promise.all([...instanceRoles()].filter(([n, r]) => r !== 'OFF' && !hidden.includes(n)).map(async ([instance, role]) => {
      const p = await getPersonaProfile(instance);
      const c = await one<{ total: number; marked: number; auto: number; active: number; msgs: number }>(
        `SELECT count(*)::int total, count(*) FILTER (WHERE ai_enabled)::int marked, count(*) FILTER (WHERE ai_auto)::int auto,
                count(*) FILTER (WHERE coalesce(last_inbound_at, updated_at) > now() - interval '7 days')::int active,
                (SELECT count(*)::int FROM app.messages m JOIN app.threads t2 ON t2.id = m.thread_id
                  WHERE t2.instance = $1 AND m.direction = 'OUTBOUND' AND m.sender NOT IN ('HUMAN') AND m.created_at > now() - interval '7 days') msgs
           FROM app.threads WHERE instance = $1 AND channel = 'WHATSAPP'`,
        [instance],
      );
      let state = 'desconhecido';
      try { state = await connectionState(instance); } catch { /* Evolution fora */ }
      return {
        instance, role, state, persona: personaFor(instance), rule: numberRule(instance),
        profile: p?.content ?? '', profileAt: p?.updated_at ?? null, styleMessages: await countPersonaMessages(instance),
        contacts: c ?? { total: 0, marked: 0, auto: 0, active: 0, msgs: 0 },
      };
    })); });

    api.put<{ Params: { instance: string } }>('/api/numbers/:instance/rule', async (req, reply) => {
      const b = z.object({ reply: z.enum(['all', 'selected']), auto: z.boolean(), horario: z.object({ ativo: z.boolean(), inicio: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), fim: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) }).optional() }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Regra inválida.');
      if (!instanceRoles().has(req.params.instance)) return bad(reply, 'Número não encontrado.', 404);
      let all: Record<string, unknown> = {};
      try { all = JSON.parse(setting('NUMBER_RULES') || '{}'); } catch { /* recomeca */ }
      all[req.params.instance] = b.data;
      await saveSetting('NUMBER_RULES', JSON.stringify(all), user(req));
      return { ok: true, rule: numberRule(req.params.instance) };
    });

    api.get<{ Params: { instance: string } }>('/api/numbers/:instance/contacts', async (req) => {
      const f = req.query as Record<string, string | undefined>;
      const params: unknown[] = [req.params.instance];
      const where = [`t.instance = $1`, `t.channel = 'WHATSAPP'`];
      if (f.q) { params.push(`%${f.q}%`, f.q.replace(/\D/g, '')); where.push(`(c.name ILIKE $2 OR ($3 <> '' AND c.phone LIKE '%' || $3 || '%'))`); }
      if (f.show === 'marked') where.push('t.ai_enabled');
      if (f.show === 'unmarked') where.push('NOT t.ai_enabled');
      if (f.show === 'personal') where.push(`c.role = 'PESSOAL'`);
      const rows = await q(
        `SELECT t.id, t.ai_enabled, t.ai_auto, c.id AS contact_id, coalesce((SELECT cn.name FROM app.contact_names cn WHERE cn.instance = t.instance AND cn.phone = c.phone), c.name, c.phone, c.email) AS contact, c.phone, c.role,
                c.treatment IS NOT NULL AS has_treatment,
                coalesce(t.last_inbound_at, t.updated_at) AS last_at,
                (SELECT count(*)::int FROM app.messages m WHERE m.thread_id = t.id) AS messages
           FROM app.threads t JOIN app.contacts c ON c.id = t.contact_id
          WHERE ${where.join(' AND ')}
          ORDER BY t.ai_enabled DESC, coalesce(t.last_inbound_at, t.updated_at) DESC NULLS LAST LIMIT 500`,
        params,
      );
      const tk = rows.length ? await redis.mget(rows.map((r: any) => keys.takeover(r.id))) : [];
      const nameOf = await nameResolver();
      return { items: rows.map((r: any, i) => ({ ...r, contact: nameOf(req.params.instance, r.phone, r.contact), with_you: !!tk[i] })), rule: numberRule(req.params.instance) };
    });

    api.patch<{ Params: { id: string } }>('/api/threads/:id/ai', async (req, reply) => {
      const b = z.object({ enabled: z.boolean().optional(), auto: z.boolean().optional() }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Dados inválidos.');
      // responder sozinha liga a IA; desligar a IA desliga o "sozinha"
      const r = await one<{ ai_enabled: boolean; ai_auto: boolean }>(
        `UPDATE app.threads SET
           ai_enabled = CASE WHEN $3::boolean IS TRUE THEN true ELSE coalesce($2::boolean, ai_enabled) END,
           ai_auto = CASE WHEN $2::boolean IS FALSE THEN false ELSE coalesce($3::boolean, ai_auto) END
         WHERE id = $1 RETURNING ai_enabled, ai_auto`,
        [req.params.id, b.data.enabled ?? null, b.data.auto ?? null],
      );
      if (!r) return bad(reply, 'Conversa não encontrada.', 404);
      return r;
    });

    api.post<{ Params: { instance: string } }>('/api/numbers/:instance/contacts/bulk', async (req, reply) => {
      const b = z.object({ ids: z.array(z.string().uuid()).optional(), enabled: z.boolean(), auto: z.boolean().optional() }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Dados inválidos.');
      const { ids, enabled, auto } = b.data;
      const r = await q(
        `UPDATE app.threads SET ai_enabled = $2, ai_auto = CASE WHEN NOT $2 THEN false ELSE coalesce($3::boolean, ai_auto) END
          WHERE instance = $1 AND channel = 'WHATSAPP' AND ($4::uuid[] IS NULL OR id = ANY($4::uuid[])) RETURNING id`,
        [req.params.instance, enabled, auto ?? null, ids ?? null],
      );
      return { changed: r.length };
    });

    // ---------------------------------------------------------------- configuracoes
    api.get('/api/settings', async () => {
      const instances = await Promise.all([...instanceRoles()].map(async ([name, role]) => {
        let state = 'desconhecido';
        try { state = await connectionState(name); } catch { /* Evolution fora */ }
        return { name, role, state, phone: await ownPhone(name).catch(() => undefined) };
      }));
      const values = Object.fromEntries(EDITABLE_SETTINGS.map((k) => [k, setting(k)]));
      const connected = new Set([...(await gmailAccounts()).map((a) => a.email), ...(await mailAccounts()).map((a) => a.email)]);
      const emails = Object.fromEntries(Object.entries(emailsByNumber()).map(([inst, mail]) => [inst, { email: mail, connected: connected.has(mail.toLowerCase()) }]));
      return {
        values, instances, emails, gmailRedirectUri: gmailRedirectUri(), gmailReady: !!(env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET),
        info: {
          approvalInstance: env.APPROVAL_INSTANCE, gabrielPhone: env.GABRIEL_PERSONAL_PHONE, models: { agent: env.LLM_AGENT_MODEL, router: env.LLM_ROUTER_MODEL, small: env.LLM_SMALL_MODEL },
          integrations: {
            openai: !!env.OPENAI_API_KEY, anthropic: !!env.ANTHROPIC_API_KEY, render: !!env.RENDER_API_KEY, vercel: !!env.VERCEL_TOKEN,
            gmail: !!env.GMAIL_ACCOUNT, renderKeyEnd: env.RENDER_API_KEY.slice(-4), vercelKeyEnd: env.VERCEL_TOKEN.slice(-4),
          },
        },
      };
    });
    api.put('/api/settings', async (req, reply) => {
      const b = z.record(z.string(), z.string()).safeParse(req.body);
      if (!b.success) return bad(reply, 'Dados inválidos.');
      for (const [k, v] of Object.entries(b.data)) {
        if (!(EDITABLE_SETTINGS as readonly string[]).includes(k)) return bad(reply, `Ajuste desconhecido: ${k}`);
        if (k === 'SEND_MODE' && !['draft', 'auto'].includes(v)) return bad(reply, 'Modo de envio inválido.');
        if (k === 'WA_INSTANCES' && !/^([\w-]+:(ATENDIMENTO|GABRIEL|OBSERVAR|CENTRAL|OFF),?)+$/.test(v)) return bad(reply, 'Papéis inválidos.');
        if (k === 'WA_INSTANCES' && (v.match(/:CENTRAL/g) ?? []).length > 1) return bad(reply, 'Só um número pode ser o número da IA (central).');
        await saveSetting(k as EditableSetting, v, user(req));
      }
      // numero ligado: garante que o webhook dele aponta para este sistema (idempotente)
      if (b.data.WA_INSTANCES) {
        for (const [name, role] of instanceRoles()) if (role !== 'OFF') await setWebhook(name).catch(() => undefined);
      }
      return { ok: true };
    });

    // ---------------------------------------------------------------- conectar numero novo (QR code)
    api.post('/api/whatsapp/instances', async (req, reply) => {
      const b = z.object({
        name: z.string().regex(/^[a-z0-9-]{3,30}$/, 'Use só letras minúsculas, números e hífen (3 a 30).'),
        role: z.enum(['CENTRAL', 'ATENDIMENTO', 'GABRIEL', 'OBSERVAR']),
        persona: z.string().max(60).optional(),
        about: z.string().optional(),
      }).safeParse(req.body);
      if (!b.success) return bad(reply, b.error.issues[0]?.message ?? 'Dados inválidos.');
      const { name, role, persona, about } = b.data;
      if (instanceRoles().has(name)) return bad(reply, 'Já existe um número com esse nome.');
      if (role === 'CENTRAL' && [...instanceRoles().values()].includes('CENTRAL')) return bad(reply, 'Já existe um número da IA (central). Mude o papel dele antes.');
      try {
        await createInstance(name);
      } catch (e: any) {
        if (!/already|exist/i.test(String(e.message))) return bad(reply, `A Evolution recusou: ${String(e.message).slice(0, 200)}`);
      }
      await setWebhook(name).catch(() => undefined);
      await setSettings(name, { rejectCall: role !== 'GABRIEL' }).catch(() => undefined);
      await saveSetting('WA_INSTANCES', [...[...instanceRoles()].map(([n, r]) => `${n}:${r}`), `${name}:${role}`].join(','), user(req));
      if (persona) {
        const others = setting('PERSONAS').split(/[;\n]/).filter((p) => p.trim() && !p.startsWith(`${name}:`));
        await saveSetting('PERSONAS', [...others, `${name}:${persona}|${(about ?? '').replace(/[;|]/g, ',')}`].join(';'), user(req));
      }
      return connectQr(name).catch(() => ({}));
    });
    api.get<{ Params: { name: string } }>('/api/whatsapp/instances/:name/qr', async (req, reply) => {
      try {
        return await connectQr(req.params.name);
      } catch (e: any) {
        return bad(reply, `Não consegui o QR agora: ${String(e.message).slice(0, 150)}`);
      }
    });

    // reiniciar a conexao do numero sem desconectar (numero "mudo": conectado, mas nada chega)
    api.post<{ Params: { name: string } }>('/api/whatsapp/instances/:name/restart', async (req, reply) => {
      if (!instanceRoles().has(req.params.name)) return bad(reply, 'Número não encontrado.', 404);
      try {
        await restartInstance(req.params.name);
        return { ok: true };
      } catch (e: any) {
        return bad(reply, `A Evolution recusou: ${String(e.message).slice(0, 150)}`);
      }
    });

    // desconectar o WhatsApp do numero (para conectar outro chip no lugar)
    api.post<{ Params: { name: string } }>('/api/whatsapp/instances/:name/logout', async (req, reply) => {
      if (!instanceRoles().has(req.params.name)) return bad(reply, 'Número não encontrado.', 404);
      try {
        await logoutInstance(req.params.name);
        return { ok: true };
      } catch (e: any) {
        return bad(reply, `A Evolution recusou: ${String(e.message).slice(0, 150)}`);
      }
    });

    // ---------------------------------------------------------------- e-mail (Gmail) de cada numero
    api.get<{ Params: { instance: string } }>('/api/gmail/connect/:instance', async (req, reply) => {
      if (!env.GMAIL_CLIENT_ID || !env.GMAIL_CLIENT_SECRET) return bad(reply, 'Faltam GMAIL_CLIENT_ID e GMAIL_CLIENT_SECRET no Render.');
      if (!instanceRoles().has(req.params.instance)) return bad(reply, 'Número não encontrado.', 404);
      const url = oauthClient(gmailRedirectUri()).generateAuthUrl({
        access_type: 'offline', prompt: 'consent', scope: GMAIL_SCOPES, state: signState(req.params.instance),
        login_hint: String((req.query as any).email ?? '') || undefined,
      });
      return { url, redirectUri: gmailRedirectUri() };
    });
    // e-mail que nao e Google: descobre os servidores pelo dominio
    api.get('/api/mail/guess', async (req, reply) => {
      const email = String((req.query as any).email ?? '').trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return bad(reply, 'E-mail inválido.');
      const g = await guessServers(email);
      return { ...g, google: /google|gmail/i.test(g.provider) };
    });
    api.post<{ Params: { instance: string } }>('/api/mail/:instance', async (req, reply) => {
      const b = z.object({
        email: z.string().email(), password: z.string().min(1), username: z.string().optional(),
        imap_host: z.string().min(3), imap_port: z.coerce.number().int(), smtp_host: z.string().min(3), smtp_port: z.coerce.number().int(),
      }).safeParse(req.body);
      if (!b.success) return bad(reply, 'Preencha e-mail, senha e servidores.');
      if (!instanceRoles().has(req.params.instance)) return bad(reply, 'Número não encontrado.', 404);
      const d = { ...b.data, email: b.data.email.toLowerCase(), username: b.data.username?.trim() || b.data.email.toLowerCase() };
      let smtpOk = true;
      try {
        smtpOk = (await testAccount(d, d.password)).smtpOk;
      } catch (e: any) {
        return bad(reply, String(e.message).slice(0, 300));
      }
      await saveAccount({ ...d, instance: req.params.instance, smtp_ok: smtpOk });
      await saveSetting('EMAILS', JSON.stringify({ ...emailsByNumber(), [req.params.instance]: d.email }), user(req));
      return { ok: true, smtpOk };
    });
    api.delete<{ Params: { instance: string } }>('/api/gmail/:instance', async (req) => {
      const map = emailsByNumber();
      const email = map[req.params.instance];
      if (email) await q(`DELETE FROM app.gmail_accounts WHERE email = $1`, [email.toLowerCase()]);
      if (email) await q(`DELETE FROM app.mail_accounts WHERE email = $1`, [email.toLowerCase()]);
      delete map[req.params.instance];
      await saveSetting('EMAILS', JSON.stringify(map), user(req));
      return { ok: true };
    });

    // ---------------------------------------------------------------- agenda de cada IA
    api.get('/api/agenda', async (req) => {
      const f = req.query as Record<string, string | undefined>;
      const hidden = await hiddenInstances(req);
      if (f.instance && hidden.includes(f.instance)) return [];
      const items = await listItems({
        instance: f.instance || undefined,
        from: f.from ? parseLocal(`${f.from.slice(0, 10)}T00:00`)?.at : undefined,
        to: f.to ? parseLocal(`${f.to.slice(0, 10)}T23:59`)?.at : undefined,
        includeDone: f.done === '1',
        kind: (f.kind as AgendaKind) || undefined,
      });
      return items.filter((it: any) => !hidden.includes(it.instance));
    });
    const AgendaBody = z.object({
      instance: z.string().min(1), kind: z.enum(['evento', 'tarefa', 'nota']), title: z.string().trim().min(1),
      notes: z.string().nullable().optional(), when: z.string().nullable().optional(), reminders: z.array(z.number().int().min(0)).optional(), done: z.boolean().optional(),
    });
    api.post('/api/agenda', async (req, reply) => {
      const b = AgendaBody.safeParse(req.body);
      if (!b.success) return bad(reply, 'Escreva o título.');
      if (b.data.when && !parseLocal(b.data.when)) return bad(reply, 'Data inválida.');
      return addItem({ instance: b.data.instance, kind: b.data.kind, title: b.data.title, notes: b.data.notes ?? undefined, when: b.data.when ?? undefined, reminders: b.data.reminders, via: 'painel' });
    });
    api.patch<{ Params: { id: string } }>('/api/agenda/:id', async (req, reply) => {
      const b = AgendaBody.partial().safeParse(req.body);
      if (!b.success) return bad(reply, 'Dados inválidos.');
      if (b.data.when && !parseLocal(b.data.when)) return bad(reply, 'Data inválida.');
      const it = await updateItem(Number(req.params.id), b.data);
      return it ?? bad(reply, 'Item não encontrado.', 404);
    });
    api.delete<{ Params: { id: string } }>('/api/agenda/:id', async (req) => { await removeItem(Number(req.params.id)); return { ok: true }; });

    // ---------------------------------------------------------------- pagina E-mail
    api.get('/api/email/accounts', async (req) => {
      const hidden = await hiddenInstances(req);
      const google = new Set((await gmailAccounts()).map((a) => a.email));
      const imap = new Map((await mailAccounts()).map((a) => [a.email, a]));
      return Object.entries(emailsByNumber()).filter(([instance]) => !hidden.includes(instance)).map(([instance, mail]) => {
        const m = mail.toLowerCase();
        return {
          instance, email: m, persona: personaFor(instance),
          provider: google.has(m) ? 'google' : imap.has(m) ? 'imap' : 'desconectado',
          canSend: google.has(m) || !!imap.get(m)?.smtp_ok,
        };
      });
    });
    api.get<{ Params: { instance: string } }>('/api/email/:instance/messages', async (req) => {
      const f = req.query as Record<string, string | undefined>;
      const params: unknown[] = [req.params.instance];
      const where = ['e.instance = $1'];
      if (f.action) { params.push(f.action); where.push(`e.action = $${params.length}`); }
      if (f.q) { params.push(`%${f.q}%`); const n = params.length; where.push(`(e.from_email ILIKE $${n} OR e.from_name ILIKE $${n} OR e.subject ILIKE $${n} OR e.snippet ILIKE $${n})`); }
      const items = await q(
        `SELECT e.*, (SELECT m.status FROM app.messages m WHERE m.thread_id = e.thread_id AND m.direction = 'OUTBOUND' ORDER BY m.created_at DESC LIMIT 1) AS reply_status
           FROM app.emails e WHERE ${where.join(' AND ')} ORDER BY e.received_at DESC LIMIT 200`,
        params,
      );
      const stats = await one(
        `SELECT count(*) FILTER (WHERE received_at > now() - interval '24 hours')::int AS today,
                count(*) FILTER (WHERE action = 'ia' AND received_at > now() - interval '7 days')::int AS ia,
                count(*) FILTER (WHERE action = 'apagado' AND received_at > now() - interval '7 days')::int AS deleted,
                count(*) FILTER (WHERE notified AND received_at > now() - interval '7 days')::int AS notified,
                count(*) FILTER (WHERE action IN ('guardado', 'filtrado') AND received_at > now() - interval '7 days')::int AS kept
           FROM app.emails WHERE instance = $1`,
        [req.params.instance],
      );
      return { items, stats };
    });
    const RuleBody = z.object({ kind: z.enum(['from', 'domain', 'subject']), pattern: z.string().trim().min(2).max(300), action: z.enum(['reply', 'delete', 'notify', 'ignore']), active: z.boolean().optional() });
    api.get<{ Params: { instance: string } }>('/api/email/:instance/rules', async (req) =>
      q(`SELECT * FROM app.email_rules WHERE instance = $1 ORDER BY created_at DESC`, [req.params.instance]));
    api.post<{ Params: { instance: string } }>('/api/email/:instance/rules', async (req, reply) => {
      const b = RuleBody.safeParse(req.body);
      if (!b.success) return bad(reply, 'Preencha quando e o que fazer.');
      const dup = await one(`SELECT id FROM app.email_rules WHERE instance = $1 AND kind = $2 AND lower(pattern) = lower($3) AND action = $4`, [req.params.instance, b.data.kind, b.data.pattern, b.data.action]);
      if (dup) return bad(reply, 'Essa regra já existe.');
      return one(`INSERT INTO app.email_rules (instance, kind, pattern, action) VALUES ($1, $2, $3, $4) RETURNING *`, [req.params.instance, b.data.kind, b.data.pattern.toLowerCase(), b.data.action]);
    });
    api.patch<{ Params: { instance: string; id: string } }>('/api/email/:instance/rules/:id', async (req, reply) => {
      const b = RuleBody.partial().safeParse(req.body);
      if (!b.success) return bad(reply, 'Dados inválidos.');
      const cols = Object.entries(b.data).filter(([, v]) => v !== undefined);
      if (cols.length) await q(`UPDATE app.email_rules SET ${cols.map(([k], i) => `${k} = ${i + 3}`).join(', ')} WHERE id = $1 AND instance = $2`, [req.params.id, req.params.instance, ...cols.map(([, v]) => v)]);
      return { ok: true };
    });
    api.delete<{ Params: { instance: string; id: string } }>('/api/email/:instance/rules/:id', async (req) => {
      await q(`DELETE FROM app.email_rules WHERE id = $1 AND instance = $2`, [req.params.id, req.params.instance]);
      return { ok: true };
    });

    // resumo do dia: manda agora (teste)
    api.post('/api/brief/send', async (req) => ({ sent: await sendDailyBrief((req.body as any)?.kind === 'noite' ? 'noite' : 'manha') }));

    // ---------------------------------------------------------------- busca global
    api.get('/api/search', async (req) => {
      const term = String((req.query as any).q ?? '').trim();
      if (term.length < 2) return { contacts: [], messages: [], incidents: [], knowledge: [] };
      const like = `%${term}%`;
      const hidden = await hiddenInstances(req);
      const [contacts, messages, incidents, knowledge] = await Promise.all([
        q(`SELECT c.id, coalesce(c.name, c.phone, c.email) AS name, c.phone, c.company,
                  (SELECT t.id FROM app.threads t WHERE t.contact_id = c.id AND NOT (t.instance = ANY($4::text[])) ORDER BY t.updated_at DESC LIMIT 1) AS thread_id
             FROM app.contacts c WHERE (c.name ILIKE $1 OR c.phone LIKE $2 OR c.email ILIKE $1 OR c.company ILIKE $1)
              AND (NOT EXISTS (SELECT 1 FROM app.threads t WHERE t.contact_id = c.id)
                   OR EXISTS (SELECT 1 FROM app.threads t WHERE t.contact_id = c.id AND NOT (t.instance = ANY($4::text[]))))
            ORDER BY similarity(coalesce(c.name, ''), $3) DESC LIMIT 8`, [like, `%${term.replace(/\D/g, '') || term}%`, term, hidden]),
        q(`SELECT m.thread_id, left(m.content, 160) AS snippet, m.created_at, coalesce(c.name, c.phone) AS contact
             FROM app.messages m JOIN app.threads t ON t.id = m.thread_id JOIN app.contacts c ON c.id = t.contact_id
            WHERE m.content ILIKE $1 AND NOT (t.instance = ANY($2::text[])) ORDER BY m.created_at DESC LIMIT 8`, [like, hidden]),
        q(`SELECT id, title, status, severity FROM sentinela.incidents WHERE title ILIKE $1 OR ('#i-' || lpad(id::text, 3, '0')) ILIKE $1 OR id::text = $2 ORDER BY opened_at DESC LIMIT 5`, [like, term.replace(/\D/g, '')]),
        q(`SELECT id, title, kind FROM app.knowledge_chunks WHERE active AND (title ILIKE $1 OR content ILIKE $1) LIMIT 5`, [like]),
      ]);
      return { contacts, messages, incidents, knowledge };
    });

    // ---------------------------------------------------------------- tempo real (SSE)
    api.get('/api/events', async (req, reply) => {
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive',
        'x-accel-buffering': 'no', 'access-control-allow-origin': String(req.headers.origin ?? '*'),
      });
      const write = (raw: string) => {
        const e = JSON.parse(raw);
        res.write(`id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      };
      // reconexao: manda o que perdeu
      const last = Number(req.headers['last-event-id'] ?? (req.query as any).last ?? 0);
      if (last) {
        const log = await redis.lrange('painel:events:log', 0, 499);
        for (const raw of log.reverse()) if (JSON.parse(raw).id > last) write(raw);
      }
      res.write(`event: ready\ndata: {}\n\n`);
      clients.add(write);
      const ping = setInterval(() => res.write(`: ping\n\n`), 25_000);
      req.raw.on('close', () => { clients.delete(write); clearInterval(ping); });
    });
  });
}

// um assinante do Redis por processo, repassando para todos os navegadores conectados
const clients = new Set<(raw: string) => void>();
let sub: Redis | undefined;
export function startEventFanout() {
  if (sub) return;
  sub = new Redis(redisOptions());
  void sub.subscribe(EVENTS_CHANNEL);
  sub.on('message', (_ch, raw) => { for (const c of clients) c(raw); });
}

async function countTakeovers(): Promise<number> {
  let cursor = '0';
  let n = 0;
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', 'takeover:*', 'COUNT', 500);
    cursor = next;
    n += batch.length;
  } while (cursor !== '0');
  return n;
}
