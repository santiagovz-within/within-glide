import { BudgetRequestList } from '@/components/budget/BudgetAdmin';
import { requireBudgetUser } from '@/lib/dailyBudgetServer';
import { redirect } from 'next/navigation';
export default async function BudgetRequestsPage() {
  try { await requireBudgetUser(true); } catch { redirect('/dashboard'); }
  return <BudgetRequestList />;
}
