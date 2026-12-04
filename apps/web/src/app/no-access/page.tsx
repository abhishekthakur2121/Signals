import { logout } from '@/app/login/actions';
import { Empty } from '@/components/ui';
import { requireActor } from '@/lib/auth/actor';

export default async function NoAccess() {
  const actor = await requireActor();
  return (
    <div className="login-wrap">
      <div className="card" style={{ maxWidth: 460 }}>
        <Empty icon="lock" title="No businesses assigned yet"
          body={`You're signed in as ${actor.email}, but you haven't been given access to any business. Ask a group administrator to add you.`}
          action={<form action={logout}><button className="btn" type="submit">Sign out</button></form>} />
      </div>
    </div>
  );
}
