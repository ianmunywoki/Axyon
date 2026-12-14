'use client';

import { useParams } from 'next/navigation';
import { PayslipPage } from '@/components/Payslip';

export default function PayslipPrintPage() {
  const { companyId, runId, lineId } = useParams<{ companyId: string; runId: string; lineId: string }>();
  return <PayslipPage path={`/v1/companies/${companyId}/payroll/runs/${runId}/payslips/${lineId}`} back={`/c/${companyId}/people/payroll/${runId}`} />;
}
