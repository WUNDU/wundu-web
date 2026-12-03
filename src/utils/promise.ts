import { isCancelledError } from "@tanstack/react-query";

/**
 * Envolve uma promise do React Query para engolir apenas cancelamentos.
 *
 * `prefetchQuery`, `fetchQuery`, `ensureQueryData`, `refetch` e
 * `fetchNextPage` rejeitam com `CancelledError` quando a busca é cancelada
 * (navegação rápida entre telas, StrictMode/HMR em dev, `resetQueries` ou
 * `removeQueries` com fetch em voo). Sem `.catch`, isso vira
 * `unhandledRejection` e o overlay de Runtime Error em dev.
 *
 * Erros reais (rede, 401, 500) continuam a propagar normalmente.
 */
export function ignoreCancelled<T>(promise: Promise<T>): Promise<T | undefined> {
  return promise.catch((error: unknown) => {
    if (
      isCancelledError(error) ||
      (error as { name?: string })?.name === "AbortError" ||
      (error as { code?: string })?.code === "ERR_CANCELED"
    ) {
      return undefined;
    }
    throw error;
  });
}
