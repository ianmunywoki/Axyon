import { Shell } from '@/components/Shell';

export default async function CompanyLayout({ children, params }: { children: React.ReactNode; params: Promise<{ companyId: string }> }) {
  const { companyId } = await params;
  return <Shell companyId={companyId}>{children}</Shell>;
}
