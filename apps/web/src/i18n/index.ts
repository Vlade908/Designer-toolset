import { ptBR } from "./pt-BR";

export type LocaleCatalog = typeof ptBR;

export const messages: LocaleCatalog = ptBR;

export function errorMessageFromKey(key: string): string {
  const dict = messages.errors as Record<string, string>;
  return dict[key] ?? messages.errors.generic;
}
