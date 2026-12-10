import { BudgetRequestReview } from '@/components/budget/BudgetAdmin';
import { requireBudgetUser } from '@/lib/dailyBudgetServer';
import { redirect } from 'next/navigation';
export default async function BudgetRequestPage({ params }: { params: Promise<{ id: string }> }) {
  try { await requireBudgetUser(true); } catch { redirect('/dashboard'); }
  return <BudgetRequestReview id={(await params).id} />;
}
