import { MicVocalIcon } from 'lucide-react';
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
    <form
      onSubmit={submit}
      className="mx-auto flex min-h-dvh w-full max-w-sm flex-col justify-center gap-5 px-6 py-10"
    >
      <div className="flex flex-col items-center gap-2 text-center">
        <span className="mb-2 grid size-16 place-items-center rounded-full bg-primary/15 text-primary">
          <MicVocalIcon className="size-8" aria-hidden="true" />
        </span>
        <h1 className="text-2xl font-semibold">{t('party.join.title')}</h1>
        <p className="text-sm text-balance text-muted-foreground">{t('party.join.description')}</p>
      </div>

      <div className="flex flex-col gap-2">
        <Label htmlFor="party-guest-name">{t('party.join.name')}</Label>
        <Input
          id="party-guest-name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          autoComplete="nickname"
          maxLength={32}
          className="h-12 text-base"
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
            className="h-12 text-base"
          />
        </div>
      ) : null}

      {error === null || error === undefined ? null : (
        <p role="alert" className="text-sm text-destructive">
          {partyErrorMessage(error)}
        </p>
      )}

      <Button type="submit" className="h-12 text-base" disabled={!ready || joining}>
        {t('party.join.submit')}
      </Button>
    </form>
  );
}
