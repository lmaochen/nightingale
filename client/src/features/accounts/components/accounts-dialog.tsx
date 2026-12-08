import { useState } from 'react';
import { toast } from 'sonner';

import {
  getAccount,
  registerUrl,
  type AccountSummary,
  type InviteSummary,
  type NewInvite,
} from '@/bridge/account';
import {
  useAccounts,
  useCreateInvite,
  useRemoveAccount,
  useRevokeInvite,
} from '@/features/accounts/queries/use-accounts';
import { useDialog } from '@/features/menu/hooks/use-dialog';
import { useTranslation } from '@/i18n';
import { Badge } from '@/shared/components/ui/badge';
import { Button } from '@/shared/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/shared/components/ui/dialog';

const formatDate = (unixSeconds: number): string =>
  new Date(unixSeconds * 1000).toLocaleDateString();

const CreatedInvite = ({ invite }: { invite: NewInvite }) => {
  const { t } = useTranslation();

  // Missing clipboard API on insecure origins and denied permission both reject.
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t('accounts.invites.copied'));
    } catch {
      toast.error(t('accounts.invites.copyFailed'));
    }
  };

  return (
    <output className="flex flex-col gap-2 rounded-md border border-primary/40 bg-muted/30 p-3">
      <p className="select-all font-mono text-lg font-semibold tracking-widest">{invite.code}</p>
      <p className="text-xs text-muted-foreground">
        {t('accounts.invites.onceHint', { date: formatDate(invite.expiresAt) })}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => void copy(registerUrl(invite.code))}>
          {t('accounts.invites.copyLink')}
        </Button>
        <Button size="sm" variant="outline" onClick={() => void copy(invite.code)}>
          {t('accounts.invites.copyCode')}
        </Button>
      </div>
    </output>
  );
};

const InviteRow = ({ invite }: { invite: InviteSummary }) => {
  const { t } = useTranslation();
  const revoke = useRevokeInvite();

  return (
    <li className="flex items-center justify-between gap-3 text-sm">
      <span className="text-muted-foreground">
        {t('accounts.invites.expires', { date: formatDate(invite.expiresAt) })}
      </span>
      <Button
        size="sm"
        variant="outline"
        disabled={revoke.isPending}
        onClick={() => revoke.mutate(invite.id)}
      >
        {t('accounts.invites.revoke')}
      </Button>
    </li>
  );
};

const AccountRow = ({ account, isSelf }: { account: AccountSummary; isSelf: boolean }) => {
  const { t } = useTranslation();
  const remove = useRemoveAccount();
  const [confirming, setConfirming] = useState(false);

  return (
    <li className="flex items-center justify-between gap-3 text-sm">
      <div className="flex min-w-0 flex-col">
        <span className="flex items-center gap-2">
          <span className="truncate font-medium">{account.username}</span>
          <Badge variant={account.role === 'admin' ? 'default' : 'secondary'}>
            {account.role === 'admin' ? t('accounts.role.admin') : t('accounts.role.member')}
          </Badge>
        </span>
        <span className="text-xs text-muted-foreground">
          {t('accounts.joined', { date: formatDate(account.createdAt) })}
        </span>
      </div>
      {!isSelf && (
        <Button
          size="sm"
          variant={confirming ? 'destructive' : 'outline'}
          disabled={remove.isPending}
          onBlur={() => setConfirming(false)}
          onClick={() => {
            if (confirming) {
              remove.mutate(account.id);
            } else {
              setConfirming(true);
            }
          }}
        >
          {confirming ? t('accounts.removeConfirm') : t('accounts.remove')}
        </Button>
      )}
    </li>
  );
};

const AccountsPanel = () => {
  const { t } = useTranslation();
  const { data, isError } = useAccounts(true);
  const create = useCreateInvite();
  const self = getAccount();

  if (isError) {
    return (
      <p role="alert" className="text-sm text-destructive">
        {t('accounts.loadFailed')}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-sm font-medium">{t('accounts.invites.title')}</h3>
          <Button size="sm" disabled={create.isPending} onClick={() => create.mutate(undefined)}>
            {t('accounts.invites.create')}
          </Button>
        </div>
        {create.data !== undefined && <CreatedInvite invite={create.data} />}
        {data !== undefined && data.invites.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('accounts.invites.empty')}</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {data?.invites.map((invite) => (
              <InviteRow key={invite.id} invite={invite} />
            ))}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">{t('accounts.people')}</h3>
        <ul className="flex flex-col gap-2">
          {data?.accounts.map((account) => (
            <AccountRow
              key={account.id}
              account={account}
              isSelf={account.username === self?.username}
            />
          ))}
        </ul>
      </section>
    </div>
  );
};

export const AccountsDialog = () => {
  const { t } = useTranslation();
  const { mode, close } = useDialog();
  const open = mode === 'accounts';

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('accounts.title')}</DialogTitle>
          <DialogDescription>{t('accounts.description')}</DialogDescription>
        </DialogHeader>

        {open && <AccountsPanel />}

        <DialogFooter>
          <Button variant="outline" onClick={close}>
            {t('common.actions.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
