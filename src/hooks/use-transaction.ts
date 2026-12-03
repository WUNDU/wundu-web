import { useCallback, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { transactionService } from "@/services/transaction.service";
import type {
  NonPaginatedQueryOptions,
  SpendingBreakdownSlice,
  TotalsByPeriodResponse,
  TotalsGranularity,
} from "@/services/transaction.service";
import { ignoreCancelled } from "@/utils/promise";
import type { Page } from "@/types/dtos/common.dto";
import type {
  DefineCategoryRequest,
  TransactionDTO,
  TransactionPatchPayload,
  TransactionRequest,
  TransactionResponse,
  TransactionUpdateRequest,
} from "@/types/dtos/transaction.dto";
import { useUiStore } from "@/store/ui-store";
import { useUserStore } from "@/store/user-store";
import { useShallow } from "zustand/shallow";

const PAGE_SIZE = 20;
const LIST_KEY = ["transactions", "list"] as const;
const rangeKey = (options?: NonPaginatedQueryOptions) =>
  ["transactions", "range", options?.startDate ?? "all", options?.endDate ?? "all"] as const;

const sortByDate = (items: TransactionDTO[]): TransactionDTO[] =>
  [...items].sort((a, b) => {
    const dateA = a.transactionDate ? new Date(a.transactionDate).getTime() : 0;
    const dateB = b.transactionDate ? new Date(b.transactionDate).getTime() : 0;
    return dateB - dateA;
  });

const notify = (type: "success" | "error", title: string, message: string) =>
  useUiStore.getState().showNotification(type, title, message);

const errorMessage = (error: any, fallback: string) =>
  error instanceof Error ? error.message : fallback;

type ListData = InfiniteData<Page<TransactionResponse>>;

const patchListById = (old: ListData | undefined, id: string, updated: TransactionResponse): ListData | undefined => {
  if (!old) return old;
  return {
    ...old,
    pages: old.pages.map((page) => ({
      ...page,
      content: page.content.map((t) => (t.id === id ? updated : t)),
    })),
  };
};

const removeFromList = (old: ListData | undefined, id: string): ListData | undefined => {
  if (!old) return old;
  return {
    ...old,
    pages: old.pages.map((page) => ({
      ...page,
      content: page.content.filter((t) => t.id !== id),
    })),
  };
};

const prependToList = (old: ListData | undefined, created: TransactionResponse): ListData | undefined => {
  if (!old || old.pages.length === 0) return old;
  const [first, ...rest] = old.pages;
  return {
    ...old,
    pages: [
      { ...first, content: [created, ...first.content], totalElements: first.totalElements + 1 },
      ...rest,
    ],
  };
};

interface UseTransactionOptions {
  autoFetch?: boolean;
  range?: NonPaginatedQueryOptions;
}

export function useTransaction({
  autoFetch = true,
  range,
}: UseTransactionOptions = {}) {
  const queryClient = useQueryClient();
  const { isAuthenticated, isAuthLoading } = useUserStore(
    useShallow((s) => ({ isAuthenticated: s.isAuthenticated, isAuthLoading: s.isLoading })),
  );
  const authReady = isAuthenticated && !isAuthLoading;
  const [rangeRequested, setRangeRequested] = useState(false);
  const [rangeOptions, setRangeOptions] = useState<NonPaginatedQueryOptions>({});
  const activeRange = range ?? rangeOptions;

  const listQuery = useInfiniteQuery({
    queryKey: LIST_KEY,
    queryFn: ({ pageParam, signal }) =>
      transactionService.getAll(pageParam as number, PAGE_SIZE, signal),
    initialPageParam: 0,
    getNextPageParam: (lastPage) => (lastPage.last ? undefined : lastPage.number + 1),
    enabled: autoFetch && authReady,
    // Hard ceiling against unbounded memory growth (e.g. a tab left open
    // scrolling for a long session) — drops the oldest page once exceeded.
    // 50 pages (1000 transactions) is far beyond any normal scroll session,
    // so this never engages in practice; it's a safety net, not a UX limit.
    maxPages: 50,
  });

  const rangeQuery = useQuery({
    queryKey: rangeKey(activeRange),
    queryFn: ({ signal }) => transactionService.getAllNotPaginated(activeRange, signal),
    enabled: (rangeRequested || Boolean(range)) && authReady,
    // NUNCA retentar o loop inteiro: a queryFn percorre N páginas e um erro
    // perto do fim reiniciava tudo da página 0, duplicando a carga sobre um
    // backend já em esforço (amplificador de 500s). Falhou → erro visível +
    // "tentar novamente" manual.
    retry: false,
  });

  const pages = listQuery.data?.pages ?? [];
  const lastPage = pages[pages.length - 1];
  const allTransactions = listQuery.data ? pages.flatMap((p) => p.content) : null;
  const transactions = useMemo(
    () => sortByDate(((allTransactions ?? pages[0]?.content ?? []) as unknown as TransactionDTO[])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [listQuery.data],
  );

  const invalidateRanges = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ["transactions", "range"] }),
    [queryClient],
  );

  // After any write, every transaction-derived query must refresh: ranges
  // (charts/sections), balances (dashboard cards/hero), goals (progress) and
  // limits (consumption). Without this, the 5min staleTime + no focus refetch
  // keeps those screens frozen until a manual reload.
  const invalidateDerived = useCallback(() => {
    invalidateRanges();
    queryClient.invalidateQueries({ queryKey: ["transactions", "balance"] });
    queryClient.invalidateQueries({ queryKey: ["goals"] });
    queryClient.invalidateQueries({ queryKey: ["limits"] });
  }, [queryClient, invalidateRanges]);

  const createMutation = useMutation({
    mutationFn: (payload: TransactionRequest) => transactionService.create(payload),
    onSuccess: (created) => {
      queryClient.setQueryData<ListData>(LIST_KEY, (old) => prependToList(old, created));
      invalidateDerived();
      notify("success", "Transação registrada", "Transação registrada com sucesso!");
    },
    onError: (error: any) => notify("error", "Erro", errorMessage(error, "Erro ao salvar transação")),
  });

  const addMutation = useMutation({
    mutationFn: (data: TransactionDTO) => transactionService.add(data),
    onSuccess: (created) => {
      if (!created) {
        notify("error", "Erro ao adicionar", "Não foi possível concluir o registo.");
        return;
      }
      queryClient.setQueryData<ListData>(LIST_KEY, (old) =>
        prependToList(old, created as unknown as TransactionResponse),
      );
      invalidateDerived();
      notify("success", "Transação adicionada", "O movimento foi registado com sucesso.");
    },
    onError: () => notify("error", "Erro ao adicionar", "Não foi possível concluir o registo."),
  });

  const completeMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: TransactionUpdateRequest }) =>
      transactionService.complete(id, payload),
    onSuccess: (updated, { id }) => {
      queryClient.setQueryData<ListData>(LIST_KEY, (old) => patchListById(old, id, updated));
      invalidateDerived();
      notify("success", "Transação atualizada", "Transação atualizada com sucesso!");
    },
    onError: (error: any) => notify("error", "Erro", errorMessage(error, "Erro ao atualizar transação")),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: TransactionPatchPayload }) =>
      transactionService.update(id, payload),
    onSuccess: (updated, { id }) => {
      queryClient.setQueryData<ListData>(LIST_KEY, (old) => patchListById(old, id, updated));
      invalidateDerived();
      notify("success", "Transação actualizada", "Alterações guardadas com sucesso!");
    },
    onError: (error: any) => notify("error", "Erro", errorMessage(error, "Erro ao actualizar transação")),
  });

  const defineCategoryMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: DefineCategoryRequest }) =>
      transactionService.defineCategory(id, payload),
    onSuccess: (updated, { id }) => {
      queryClient.setQueryData<ListData>(LIST_KEY, (old) => patchListById(old, id, updated));
      invalidateDerived();
      notify("success", "Categoria definida", "Categoria definida com sucesso!");
    },
    onError: (error: any) => notify("error", "Erro", errorMessage(error, "Erro ao categorizar transação")),
  });

  const removeMutation = useMutation({
    mutationFn: (id: string) => transactionService.delete(id),
    onSuccess: (_void, id) => {
      queryClient.setQueryData<ListData>(LIST_KEY, (old) => removeFromList(old, id));
      invalidateDerived();
      notify("success", "Transação removida", "Transação removida com sucesso!");
    },
    onError: (error: any) => notify("error", "Erro", errorMessage(error, "Erro ao remover transação")),
  });

  const getTransactions = useCallback(() => ignoreCancelled(listQuery.refetch()), [listQuery.refetch]);
  const refreshTransactions = useCallback(() => ignoreCancelled(listQuery.refetch()), [listQuery.refetch]);

  const addTransaction = useCallback(
    (data: TransactionDTO) => addMutation.mutateAsync(data).then(() => true).catch(() => false),
    [addMutation.mutateAsync],
  );

  const clearTransactions = useCallback(
    () => queryClient.removeQueries({ queryKey: ["transactions"] }),
    [queryClient],
  );
  const clearAll = clearTransactions;

  const createTransaction = useCallback(
    (payload: TransactionRequest) => createMutation.mutateAsync(payload).then(() => true).catch(() => false),
    [createMutation.mutateAsync],
  );

  const completeTransaction = useCallback(
    (id: string, payload: TransactionUpdateRequest) =>
      completeMutation.mutateAsync({ id, payload }).then(() => true).catch(() => false),
    [completeMutation.mutateAsync],
  );

  const updateTransaction = useCallback(
    (id: string, payload: TransactionPatchPayload) =>
      updateMutation.mutateAsync({ id, payload }).then((r) => r).catch(() => null),
    [updateMutation.mutateAsync],
  );

  const defineCategoryTransaction = useCallback(
    (id: string, payload: DefineCategoryRequest) =>
      defineCategoryMutation.mutateAsync({ id, payload }).then(() => true).catch(() => false),
    [defineCategoryMutation.mutateAsync],
  );

  const removeTransaction = useCallback(
    (id: string) => removeMutation.mutateAsync(id).then(() => true).catch(() => false),
    [removeMutation.mutateAsync],
  );

  // Bails out to the SAME options reference when the range hasn't actually
  // changed — calling this from a render-triggered effect must not force a
  // new state value every time, or it loops forever (the query key is keyed
  // off the primitive start/end dates, not object identity, so this is safe).
  const getAllNotPaginated = useCallback(
    (options?: NonPaginatedQueryOptions) => {
      if (!authReady) return Promise.resolve((queryClient.getQueryData(rangeKey(options)) as any) ?? []);
      const normalized = options ?? {};
      setRangeOptions((prev) =>
        prev.startDate === normalized.startDate && prev.endDate === normalized.endDate ? prev : normalized,
      );
      setRangeRequested(true);
      return ignoreCancelled(
        queryClient.ensureQueryData({
          queryKey: rangeKey(options),
          queryFn: ({ signal }) => transactionService.getAllNotPaginated(options, signal),
        }),
      );
    },
    [queryClient, authReady],
  );

  const loadPage = useCallback(
    (page: number, force = false) => {
      if (force) return ignoreCancelled(queryClient.resetQueries({ queryKey: LIST_KEY }));
      // Página 0 = primeira do useInfiniteQuery: com autoFetch ela já corre
      // sozinha; sem dados (autoFetch: false), dispara-a explicitamente.
      if (page === 0 && !listQuery.data) return ignoreCancelled(listQuery.fetchNextPage());
      return Promise.resolve();
    },
    [queryClient, listQuery.data, listQuery.fetchNextPage],
  );

  const loadMore = useCallback(() => {
    if (listQuery.hasNextPage && !listQuery.isFetchingNextPage) return ignoreCancelled(listQuery.fetchNextPage());
    return Promise.resolve();
  }, [listQuery.hasNextPage, listQuery.isFetchingNextPage, listQuery.fetchNextPage]);

  // Garante que a página N do servidor está carregada, buscando as
  // intermédias em sequência. Permite saltar direto para qualquer página
  // (a UI mostra o total de páginas à primeira vista) sem descarregar tudo.
  const fetchNextRef = useRef(listQuery.fetchNextPage);
  fetchNextRef.current = listQuery.fetchNextPage;
  const ensuringRef = useRef(false);
  const ensurePage = useCallback(
    async (pageIndex: number) => {
      if (pageIndex < 0 || ensuringRef.current) return;
      ensuringRef.current = true;
      try {
        for (;;) {
          const data = queryClient.getQueryData<ListData>(LIST_KEY);
          const pages = data?.pages ?? [];
          if (pages.length > pageIndex) break;
          const last = pages[pages.length - 1];
          if (pages.length > 0 && last.last) break;
          await ignoreCancelled(fetchNextRef.current());
          const fresh = queryClient.getQueryData<ListData>(LIST_KEY);
          if (!fresh || fresh.pages.length === pages.length) break;
        }
      } finally {
        ensuringRef.current = false;
      }
    },
    [queryClient],
  );

  const resetPagination = useCallback(
    () => queryClient.removeQueries({ queryKey: LIST_KEY }),
    [queryClient],
  );

  return {
    transactions,
    notPaginated: rangeQuery.data ?? null,
    allTransactions,
    isLoading: listQuery.isLoading,
    isLoadingAll: rangeQuery.isLoading,
    isRefreshing: listQuery.isRefetching,
    isLoadingMore: listQuery.isFetchingNextPage,
    error: listQuery.error
      ? errorMessage(listQuery.error, "Erro ao carregar transações")
      : rangeQuery.error
        ? errorMessage(rangeQuery.error, "Erro ao carregar transações")
        : null,
    hasFetched: listQuery.isFetched,
    hasFetchedAll: rangeQuery.isFetched,
    currentPage: lastPage?.number ?? 0,
    totalPages: lastPage?.totalPages ?? 0,
    totalElements: lastPage?.totalElements ?? 0,
    isLastPage: lastPage?.last ?? false,

    getTransactions,
    refreshTransactions,
    addTransaction,
    clearTransactions,
    clearAll,
    createTransaction,
    completeTransaction,
    updateTransaction,
    defineCategoryTransaction,
    removeTransaction,
    getAllNotPaginated,
    loadPage,
    loadMore,
    ensurePage,
    resetPagination,
  };
}

// ── Agregados calculados no servidor ───────────────────────────────────────
// Evitam descarregar o histórico todo para desenhar gráficos: o backend
// devolve buckets/totais prontos (isolados por utilizador do token).

export function useTotalsByPeriod(
  granularity: TotalsGranularity = "month",
  from?: string,
  to?: string,
  options?: { enabled?: boolean },
) {
  const { isAuthenticated, isAuthLoading } = useUserStore(
    useShallow((s) => ({ isAuthenticated: s.isAuthenticated, isAuthLoading: s.isLoading })),
  );
  const authReady = isAuthenticated && !isAuthLoading;
  return useQuery<TotalsByPeriodResponse>({
    queryKey: ["transactions", "totals-by-period", granularity, from ?? null, to ?? null],
    queryFn: ({ signal }) =>
      transactionService.getTotalsByPeriod(granularity, from, to, signal),
    enabled: authReady && (options?.enabled ?? true),
  });
}

export function useSpendingBreakdown(
  period = "1M",
  options?: { enabled?: boolean },
) {
  const { isAuthenticated, isAuthLoading } = useUserStore(
    useShallow((s) => ({ isAuthenticated: s.isAuthenticated, isAuthLoading: s.isLoading })),
  );
  const authReady = isAuthenticated && !isAuthLoading;
  return useQuery<SpendingBreakdownSlice[]>({
    queryKey: ["transactions", "spending-breakdown", period],
    queryFn: ({ signal }) => transactionService.getSpendingBreakdown(period, signal),
    enabled: authReady && (options?.enabled ?? true),
  });
}
