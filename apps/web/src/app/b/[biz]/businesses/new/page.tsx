import Link from 'next/link';
import { BRAND_SWATCHES, countries, currencies, EMPLOYEE_RANGES, INDUSTRIES, timeZones } from '@signal/db';
import { Empty, Icon } from '@/components/ui';
import { requireActor } from '@/lib/auth/actor';
import { canCreateBusiness } from '@/lib/auth/permissions';
import { ROLE_INFO } from '@/lib/auth/team-rules';
import { listGroupPeople } from '@/lib/businesses';
import { loadScope } from '@/lib/scope';
import { Wizard } from './wizard';

export const metadata = { title: 'New business · Signal' };

export default async function NewBusiness({ params }: { params: Promise<{ biz: string }> }) {
  const { biz } = await params;
  await loadScope(biz);
  const actor = await requireActor();
  const header = (
    <div className="ph"><div>
      <div className="crumb"><Link href={`/b/${biz}/businesses`}>Businesses</Link><Icon n="chevR" s={12} />New</div>
      <h1>Create a business</h1>
    </div></div>
  );
  if (!canCreateBusiness(actor)) {
    return (
      <div className="page">{header}
        <div className="card"><Empty icon="lock" title="Group admins only" body="Only a group admin can create a business. Ask one of your group admins if you need a new one." /></div>
      </div>
    );
  }
  const people = await listGroupPeople(actor);
  return (
    <div className="page page-narrow">
      {header}
      <Wizard
        lists={{ industries: INDUSTRIES, employeeRanges: EMPLOYEE_RANGES, currencies: currencies(), countries: countries(), timeZones: timeZones(), swatches: BRAND_SWATCHES }}
        people={people} roleInfo={ROLE_INFO} defaultTimezone="Europe/London" />
    </div>
  );
}
