import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useMemo, useState } from 'react';
import { api } from '../lib/api';
import { ms, usd } from '../lib/format';
import { Button, Card, cx, EmptyState, ErrorState, PageHeader, Pill, Skeleton, Stat, Tab } from '../ui';

type Run = {
  id: number; instance: string; who: string; request: string; reply: string | null; actions: string[]; tools: string[];
  errors: string[]; status: 'ok' | 'parcial' | 'erro'; latency_ms: number | null; cost_usd: number | null; created_at: string;
};
type Data = { day: string; people: Array<{ instance: string; name: string }>; items: Run[] };

const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const dayLabel = (day: string) => (day === today() ? 'Hoje' : day === shift(today(), -1) ? 'Ontem' : new Date(`${day}T12:00:00Z`).toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' }));
const hour = (d: string) => new Date(d).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' });

// nome amigavel das ferramentas que aparecem nos chips
const TOOL: Record<string, string> = {
  enviar_mensagem: 'mandou mensagem', maquinas_listar: 'listou máquinas', maquina_status: 'status de máquina', maquina_credito: 'crédito na máquina',
  maquina_extrato_pdf: 'extrato PDF', maquina_fechamento: 'fechamento', maquina_desfazer_fechamento: 'desfez fechamento',
  agenda_criar: 'agenda: criou', agenda_listar: 'agenda: listou', agenda_alterar: 'agenda: alterou', agenda_apagar: 'agenda: apagou',
  girakids_vendas: 'vendas Girakids', girakids_catalogo: 'catálogo Girakids', girakids_boletos: 'boletos Girakids', girakids_orcamento: 'orçamento Girakids', girakids_fechar_pedido: 'pedido Girakids',
  agarramais_faturamento: 'faturamento AgarraMais', agarramais_lojas: 'lojas AgarraMais', ler_conversa: 'leu conversa', conversas: 'listou conversas',
  visao_geral: 'visão geral', decidir_aprovacao: 'aprovação', sistemas_consultar: 'consultou sistema', sistemas_executar: 'alterou sistema', sistemas_rotas: 'procurou rota',
};

export function Maestro() {
  const [day, setDay] = useState(today());
  const [who, setWho] = useState('');
  const q = useQuery<Data>({
    queryKey: ['maestro-runs', day, who],
    queryFn: () => api(`/api/maestro/runs?${new URLSearchParams({ day, ...(who && { instance: who }) })}`),
    refetchInterval: day === today() ? 30_000 : false,
  });
  const items = q.data?.items ?? [];
  const stats = useMemo(() => {
    const lat = items.filter((i) => i.latency_ms).map((i) => i.latency_ms!);
    return {
      total: items.length,
      ok: items.filter((i) => i.status === 'ok').length,
      bad: items.filter((i) => i.status !== 'ok').length,
      avg: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null,
      cost: items.reduce((a, i) => a + (i.cost_usd ?? 0), 0),
    };
  }, [items]);
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="Maestro" accent="var(--cyan)" subtitle="Tudo o que pediram ao Maestro: o que ele fez, se deu certo e quanto tempo levou."
        tabs={[<Tab key="" active={!who} onClick={() => setWho('')}>Todos</Tab>, ...(q.data?.people ?? []).map((p) => <Tab key={p.instance} active={who === p.instance} onClick={() => setWho(p.instance)}>{p.name}</Tab>)]}>
        <div className="flex items-center gap-1">
          <Button size="sm" variant="ghost" onClick={() => setDay(shift(day, -1))} aria-label="Dia anterior"><ChevronLeft size={16} /></Button>
          <span className="min-w-20 text-center text-[13px] font-semibold">{dayLabel(day)}</span>
          <Button size="sm" variant="ghost" disabled={day >= today()} onClick={() => setDay(shift(day, 1))} aria-label="Próximo dia"><ChevronRight size={16} /></Button>
        </div>
      </PageHeader>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Pedidos" value={stats.total} />
          <Stat label="Deram certo" value={stats.ok} />
          <Stat label="Com erro" value={stats.bad} tone={stats.bad ? 'var(--warn)' : undefined} />
          <Stat label="Tempo médio" value={ms(stats.avg)} hint={`custo ${usd(stats.cost, 3)}`} />
        </div>
        {q.isLoading ? <Skeleton lines={8} /> : q.error ? <ErrorState error={q.error} retry={() => q.refetch()} /> : !items.length ? (
          <EmptyState title="Nenhum pedido ao Maestro neste dia." text="Quando você ou o Léo pedirem algo no WhatsApp, aparece aqui." />
        ) : (
          <ul className="space-y-3">{items.map((r) => <RunCard key={r.id} r={r} />)}</ul>
        )}
      </div>
    </div>
  );
}

function RunCard({ r }: { r: Run }) {
  const [open, setOpen] = useState(false);
  const tone = r.status === 'ok' ? 'ok' : r.status === 'parcial' ? 'amber' : 'crit';
  const label = r.status === 'ok' ? 'deu certo' : r.status === 'parcial' ? 'teve erro em parte' : 'não conseguiu';
  const tools = [...new Set(r.tools)];
  return (
    <li>
      <Card className={cx('p-4', r.status === 'erro' && 'border-crit/40', r.status === 'parcial' && 'border-amber/40')}>
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-text-2">
          <span className="font-semibold text-text">{hour(r.created_at)}</span>
          <span>· {r.who}</span>
          <Pill tone={tone}>{label}</Pill>
          <span className="ml-auto tabular">{ms(r.latency_ms)}{r.cost_usd ? ` · ${usd(r.cost_usd, 3)}` : ''}</span>
        </div>
        <p className="mt-2 text-[15px] whitespace-pre-wrap"><span className="text-text-2">Pediu: </span>{r.request}</p>
        {tools.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1">{tools.map((t) => <Pill key={t}>{TOOL[t] ?? t.replace(/_/g, ' ')}</Pill>)}</div>
        )}
        {r.actions.length > 0 && (
          <ul className="mt-2 space-y-0.5 text-[13px] text-ok">{r.actions.slice(0, 6).map((a, i) => <li key={i}>✓ {a}</li>)}</ul>
        )}
        {r.errors.length > 0 && (
          <ul className="mt-2 space-y-0.5 text-[13px] text-crit">{r.errors.map((e, i) => <li key={i}>✗ {e}</li>)}</ul>
        )}
        {r.reply && (
          <div className="mt-2">
            <button onClick={() => setOpen((o) => !o)} className="cursor-pointer text-[12px] font-semibold text-cyan hover:underline">{open ? 'Esconder resposta' : 'Ver o que ele respondeu'}</button>
            {open && <p className="mt-1 rounded-[6px] bg-line/40 p-2 text-[13px] whitespace-pre-wrap">{r.reply}</p>}
          </div>
        )}
      </Card>
    </li>
  );
}
