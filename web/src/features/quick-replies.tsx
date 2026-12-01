import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { api, patch, post } from '../lib/api';
import { toast, toastError } from '../lib/toast';
import { Button, Card, cx, EmptyState, ErrorState, inputCls, PageHeader, Pill, Skeleton, Tab } from '../ui';

type Reply = {
  id: string; instance: string; intent: string; periodo: string; perfil: string; text: string; source: string;
  vezes_equipe: number; usos: number; last_used_at: string | null; active: boolean;
};
type Audit = { id: string; instance: string; dia: string; tipo: string; gravidade: string; o_que: string; regra: string | null; thread_id: string; contato: string | null };
type Data = { items: Reply[]; audits: Audit[]; instances: string[] };

const INTENT: Record<string, string> = { saudacao_simples: 'Cumprimento ("boa tarde")', saudacao_pergunta: 'Cumprimento com pergunta ("boa tarde, tudo bem?")', catalogo: 'Pedido de catálogo' };
const PERIODO: Record<string, string> = { manha: 'manhã', tarde: 'tarde', noite: 'noite', qualquer: 'qualquer hora' };
const GRAV: Record<string, 'crit' | 'amber' | 'default'> = { alta: 'crit', media: 'amber', baixa: 'default' };

export default function QuickRepliesPage() {
  const [tab, setTab] = useState<'prontas' | 'revisao'>('prontas');
  const q = useQuery({ queryKey: ['quick-replies'], queryFn: () => api<Data>('/api/quick-replies') });
  return (
    <div>
      <PageHeader title="Respostas prontas e revisão" subtitle="Versões que a IA usa sem gastar o modelo grande, e os erros achados na revisão diária das conversas."
        tabs={<>
          <Tab active={tab === 'prontas'} onClick={() => setTab('prontas')} count={q.data?.items.filter((i) => i.active).length}>Respostas prontas</Tab>
          <Tab active={tab === 'revisao'} onClick={() => setTab('revisao')} count={q.data?.audits.length}>Revisão da IA</Tab>
        </>} />
      <div className="px-7 pb-8">
        {q.isLoading ? <Skeleton /> : q.error ? <ErrorState error={q.error} retry={() => q.refetch()} /> : tab === 'prontas' ? <Prontas d={q.data!} /> : <Revisao d={q.data!} />}
      </div>
    </div>
  );
}

function Prontas({ d }: { d: Data }) {
  const qc = useQueryClient();
  const [inst, setInst] = useState(d.instances[0] ?? '');
  const refresh = () => void qc.invalidateQueries({ queryKey: ['quick-replies'] });
  const items = useMemo(() => d.items.filter((i) => i.instance === inst), [d.items, inst]);
  const grupos = useMemo(() => {
    const g = new Map<string, Reply[]>();
    for (const i of items) g.set(i.intent, [...(g.get(i.intent) ?? []), i]);
    return [...g.entries()];
  }, [items]);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        {d.instances.map((n) => (
          <button key={n} onClick={() => setInst(n)} className={cx('h-8 cursor-pointer rounded-[6px] border px-2.5 text-[12px] font-semibold', inst === n ? 'border-cyan/60 bg-cyan/10 text-cyan' : 'border-line text-text-2')}>{n}</button>
        ))}
      </div>
      <p className="text-[12px] text-text-2">Cada pergunta precisa de pelo menos 2 versões ativas (ou uma escrita por vocês) para sair pronta. A versão é sorteada e nunca repete a última mandada para o mesmo cliente. O sistema aprende versões novas da equipe a cada 6 horas.</p>
      {!grupos.length && <EmptyState title="Nenhuma resposta pronta neste número" text="Crie uma abaixo ou espere o sistema aprender com as respostas da equipe." />}
      {grupos.map(([intent, rs]) => (
        <Card key={intent} className="p-4">
          <h3 className="mb-2 font-semibold">{INTENT[intent] ?? intent} <span className="text-[12px] font-normal text-text-2">· {rs.filter((r) => r.active).length} ativa(s)</span></h3>
          <div className="space-y-2">{rs.map((r) => <Linha key={r.id} r={r} onSaved={refresh} />)}</div>
        </Card>
      ))}
      <Nova instance={inst} onSaved={refresh} />
    </div>
  );
}

function Linha({ r, onSaved }: { r: Reply; onSaved: () => void }) {
  const [edit, setEdit] = useState(false);
  const [text, setText] = useState(r.text);
  const save = useMutation({
    mutationFn: (b: { text?: string; active?: boolean }) => patch(`/api/quick-replies/${r.id}`, b),
    onSuccess: () => { toast('Salvo.'); setEdit(false); onSaved(); },
    onError: toastError,
  });
  return (
    <div className={cx('rounded-[8px] border border-line p-3', !r.active && 'opacity-50')}>
      <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px]">
        <Pill>{PERIODO[r.periodo] ?? r.periodo}</Pill>
        <Pill>{r.perfil === 'todos' ? 'todos os clientes' : `cliente ${r.perfil}`}</Pill>
        <Pill tone={r.source === 'manual' ? 'cyan' : 'default'}>{r.source === 'manual' ? 'escrita por vocês' : `da equipe · ${r.vezes_equipe}x`}</Pill>
        <span className="text-text-2">usada {r.usos}x pela IA</span>
        <div className="ml-auto flex gap-1.5">
          {!edit && <Button size="sm" onClick={() => setEdit(true)}>Editar</Button>}
          <Button size="sm" busy={save.isPending} onClick={() => save.mutate({ active: !r.active })}>{r.active ? 'Desligar' : 'Ligar'}</Button>
        </div>
      </div>
      {edit ? (
        <div className="space-y-2">
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={Math.min(14, text.split('\n').length + 1)} className={cx(inputCls, 'h-auto py-2')} />
          <div className="flex gap-2">
            <Button size="sm" variant="primary" busy={save.isPending} disabled={!text.trim() || text === r.text} onClick={() => save.mutate({ text })}>Salvar</Button>
            <Button size="sm" onClick={() => { setText(r.text); setEdit(false); }}>Cancelar</Button>
          </div>
        </div>
      ) : <p className="text-[13px] whitespace-pre-wrap">{r.text}</p>}
    </div>
  );
}

function Nova({ instance, onSaved }: { instance: string; onSaved: () => void }) {
  const [intent, setIntent] = useState('saudacao_simples');
  const [periodo, setPeriodo] = useState('qualquer');
  const [perfil, setPerfil] = useState('todos');
  const [text, setText] = useState('');
  const add = useMutation({
    mutationFn: () => post('/api/quick-replies', { instance, intent, periodo, perfil, text }),
    onSuccess: () => { toast('Resposta criada.'); setText(''); onSaved(); },
    onError: toastError,
  });
  const sel = (v: string, set: (v: string) => void, opts: Record<string, string>) => (
    <select value={v} onChange={(e) => set(e.target.value)} className={cx(inputCls, 'w-auto')}>
      {Object.entries(opts).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
    </select>
  );
  return (
    <Card className="p-4">
      <h3 className="mb-2 font-semibold">Nova versão em {instance}</h3>
      <div className="mb-2 flex flex-wrap gap-2">
        {sel(intent, setIntent, INTENT)}
        {sel(periodo, setPeriodo, PERIODO)}
        {sel(perfil, setPerfil, { todos: 'todos os clientes', novo: 'cliente novo', recorrente: 'cliente recorrente' })}
      </div>
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} placeholder="Escreva como a equipe escreveria. Linha em branco separa em duas mensagens." className={cx(inputCls, 'h-auto py-2')} />
      <div className="mt-2"><Button size="sm" variant="primary" busy={add.isPending} disabled={!text.trim() || !instance} onClick={() => add.mutate()}>Criar</Button></div>
    </Card>
  );
}

function Revisao({ d }: { d: Data }) {
  if (!d.audits.length) return <EmptyState title="Nenhum erro achado nos últimos 7 dias" text="A revisão roda todo dia às 9h e manda o resumo no WhatsApp do Gabriel e do Léo." />;
  return (
    <Card className="divide-y divide-line">
      {d.audits.map((a) => (
        <div key={a.id} className="p-3">
          <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[12px]">
            <Pill tone={GRAV[a.gravidade] ?? 'default'}>{a.gravidade}</Pill>
            <span className="font-semibold">{a.contato ?? 'contato'}</span>
            <span className="text-text-2">· {a.instance} · {new Date(`${a.dia}T12:00:00Z`).toLocaleDateString('pt-BR')} · {a.tipo.replace(/_/g, ' ')}</span>
            <Link to="/conversas/$id" params={{ id: a.thread_id }} className="ml-auto text-cyan hover:underline">abrir conversa</Link>
          </div>
          <p className="text-[13px]">{a.o_que}</p>
          {a.regra && <p className="mt-1 text-[12px] text-text-2">Regra que a IA passou a seguir: {a.regra}</p>}
        </div>
      ))}
    </Card>
  );
}
