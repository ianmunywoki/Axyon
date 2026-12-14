'use client';

import { useParams } from 'next/navigation';
import { PayslipPage } from '@/components/Payslip';

export default function MyPayslipPage() {
  const { companyId, lineId } = useParams<{ companyId: string; lineId: string }>();
  return <PayslipPage path={`/v1/companies/${companyId}/people/me/payslips/${lineId}`} back={`/c/${companyId}/people/me`} />;
}
