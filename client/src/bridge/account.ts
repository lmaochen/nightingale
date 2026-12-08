import { z } from 'zod';

import { getServerFlags } from './server-flags';

export const accountSchema = z.object({
  username: z.string(),
  role: z.enum(['admin', 'member']),
});

export type Account = z.infer<typeof accountSchema>;

const accountSummarySchema = accountSchema.extend({
  id: z.string(),
  createdAt: z.number(),
});

const inviteSummarySchema = z.object({
  id: z.string(),
  createdAt: z.number(),
  expiresAt: z.number(),
});

const accountsOverviewSchema = z.object({
  accounts: z.array(accountSummarySchema),
  invites: z.array(inviteSummarySchema),
});

const newInviteSchema = z.object({
  id: z.string(),
  code: z.string(),
  expiresAt: z.number(),
});

export type AccountSummary = z.infer<typeof accountSummarySchema>;
export type InviteSummary = z.infer<typeof inviteSummarySchema>;
export type AccountsOverview = z.infer<typeof accountsOverviewSchema>;
export type NewInvite = z.infer<typeof newInviteSchema>;

export const getAccount = (): Account | null => getServerFlags().account;

/** Server administration is hidden from member accounts. */
export const canAdminister = (): boolean => getAccount()?.role !== 'member';

export const signOut = (): void => {
  window.location.assign('/logout');
};

export const registerUrl = (code: string): string =>
  `${window.location.origin}/register?code=${encodeURIComponent(code)}`;

const request = async (path: string, method: 'GET' | 'POST' | 'DELETE'): Promise<Response> => {
  const response = await fetch(path, { method });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(body || `HTTP ${response.status}`);
  }

  return response;
};

export const loadAccounts = async (): Promise<AccountsOverview> => {
  const response = await request('/api/accounts', 'GET');

  return accountsOverviewSchema.parse(await response.json());
};

export const createInvite = async (): Promise<NewInvite> => {
  const response = await request('/api/accounts/invites', 'POST');

  return newInviteSchema.parse(await response.json());
};

export const revokeInvite = async (id: string): Promise<void> => {
  await request(`/api/accounts/invites/${encodeURIComponent(id)}`, 'DELETE');
};

export const removeAccount = async (id: string): Promise<void> => {
  await request(`/api/accounts/${encodeURIComponent(id)}`, 'DELETE');
};
