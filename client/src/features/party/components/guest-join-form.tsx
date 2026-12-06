import { useState, type FormEvent } from 'react';

import { partyErrorMessage } from '@/features/party/lib/party-error';
import { t, useTranslation } from '@/i18n';
import { Button } from '@/shared/components/ui/button';
import { Input } from '@/shared/components/ui/input';
import { Label } from '@/shared/components/ui/label';

type GuestJoinFormProps = {
  invitePin: string;
  joining: boolean;
  error: unknown;
  onJoin: (input: { pin: string; name: string }) => void;
};

/** Name, plus the join code when the invite link did not carry it. */
export function GuestJoinForm({ invitePin, joining, error, onJoin }: GuestJoinFormProps) {
  useTranslation();
  const [name, setName] = useState('');
  const [pin, setPin] = useState('');
  const needsPin = invitePin === '';
  const ready = name.trim() !== '' && (!needsPin || pin.trim() !== '');

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (ready) {
      onJoin({ pin: needsPin ? pin : invitePin, name });
    }
  };

  return (
    <form onSubmit={submit} className="mx-auto flex w-full max-w-sm flex-col gap-4 px-4 py-10">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">{t('party.join.title')}</h1>
        <p className="text-sm text-muted-foreground">{t('party.join.description')}</p>
      </div>

      <div className="flex flex-col gap-2">
        <Label htmlFor="party-guest-name">{t('party.join.name')}</Label>
        <Input
          id="party-guest-name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          autoComplete="nickname"
          maxLength={32}
          className="h-11 text-base"
        />
      </div>

      {needsPin ? (
        <div className="flex flex-col gap-2">
          <Label htmlFor="party-join-code">{t('party.join.code')}</Label>
          <Input
            id="party-join-code"
            value={pin}
            onChange={(event) => setPin(event.target.value)}
            inputMode="numeric"
            autoComplete="off"
            className="h-11 text-base"
          />
        </div>
      ) : null}

      {error === null || error === undefined ? null : (
        <p role="alert" className="text-sm text-destructive">
          {partyErrorMessage(error)}
        </p>
      )}

      <Button type="submit" className="h-11" disabled={!ready || joining}>
        {t('party.join.submit')}
      </Button>
    </form>
  );
}
