import type { Operation } from "../api/client";
import { ptBR } from "./pt-BR";

export type LocaleCatalog = typeof ptBR;

export const messages: LocaleCatalog = ptBR;

export function errorMessageFromKey(key: string): string {
  const dict = messages.errors as Record<string, string>;
  return dict[key] ?? messages.errors.generic;
}

export function errorMessageForOperation(key: string, operation: Operation): string {
  const dict = messages.errors as Record<string, string>;
  return dict[`${key}.${operation}`] ?? dict[key] ?? messages.errors.generic;
}
