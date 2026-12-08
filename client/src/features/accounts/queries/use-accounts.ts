import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { createInvite, loadAccounts, removeAccount, revokeInvite } from '@/bridge/account';
import { t } from '@/i18n';
import { ACCOUNTS } from '@/shared/query-keys';

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const reportFailure = (error: unknown): void => {
  toast.error(t('accounts.actionFailed', { message: errorMessage(error) }));
};

export const useAccounts = (enabled: boolean) =>
  useQuery({ queryKey: ACCOUNTS, queryFn: loadAccounts, enabled });

const useAccountsMutation = <TInput, TOutput>(mutationFn: (input: TInput) => Promise<TOutput>) => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ACCOUNTS }),
    onError: reportFailure,
  });
};

export const useCreateInvite = () => useAccountsMutation(createInvite);

export const useRevokeInvite = () => useAccountsMutation(revokeInvite);

export const useRemoveAccount = () => useAccountsMutation(removeAccount);
