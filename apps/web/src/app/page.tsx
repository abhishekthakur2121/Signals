import { redirect } from 'next/navigation';
import { requireActor } from '@/lib/auth/actor';
import { defaultBiz } from '@/lib/auth/permissions';

export default async function Home() {
  const actor = await requireActor();
  const biz = defaultBiz(actor);
  redirect(biz ? `/b/${biz}/overview` : '/no-access');
}
