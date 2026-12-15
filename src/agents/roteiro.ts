import { numberOf, personaFor, type Persona } from '../lib/env.js';

/**
 * Numero que atende por ROTEIRO (15/12, Gabriel): a IA nao usa a base de conhecimento, o aprendiz automatico,
 * as respostas prontas nem o jeito de falar aprendido. Ela segue so o roteiro fixo (prompts/<prompt>.md) e o que
 * o Gabriel e o Leo ensinarem (pelo Maestro ou pelo "Voce" de cada um), gravado em owner_memory para este numero.
 * O numero do Leo (nucleo) e atendido pelo Gustavo, assessor do Leo, das 19h as 6h (horario na tela IAs).
 */
export type Roteiro = { prompt: string; nome: string; sobre: string };

const ROTEIROS: Record<string, Roteiro> = {
  nucleo: { prompt: 'gustavo', nome: 'Gustavo', sobre: 'assessor do Léo (Leonardo)' },
};

export function roteiroDo(instance: string): Roteiro | undefined {
  return ROTEIROS[numberOf(instance)];
}

/** Numero que recebe o que os donos ensinam ao assessor (hoje so o do Leo). */
export function numeroDoAssessor(): string {
  return Object.keys(ROTEIROS)[0];
}

export const numerosComRoteiro = () => Object.keys(ROTEIROS);

/** Quem fala com o cliente neste numero: o assessor (Gustavo) ou a pessoa dona do numero. */
export function personaAtendimento(instance: string): Persona {
  const r = roteiroDo(instance);
  return r ? { name: r.nome, about: r.sobre } : personaFor(instance);
}
