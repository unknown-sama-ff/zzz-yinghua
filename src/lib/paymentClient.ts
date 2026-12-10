import { API_BASE } from './apiBase';

export interface SponsorEntry {
  name: string;
  amount: string;
  paidAt: string;
}

interface SponsorsResponse {
  ok: boolean;
  sponsors?: SponsorEntry[];
  message?: string;
}

export async function getSponsors(): Promise<SponsorEntry[]> {
  const response = await fetch(`${API_BASE}/payments/sponsors`, { credentials: 'include' });
  const data = await response.json() as SponsorsResponse;
  if (!response.ok || !data.ok || !data.sponsors) {
    throw new Error(data.message || '无法获取赞助名单');
  }
  return data.sponsors;
}
