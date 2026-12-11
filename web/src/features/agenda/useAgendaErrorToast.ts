import { useCallback } from 'react';
import { useToast } from '@/design';

/** A failed agenda write as a toast: the action's title, the server's message under it. */
export function useAgendaErrorToast(): (title: string, error: unknown) => void {
  const { toast } = useToast();
  return useCallback((title: string, error: unknown) => {
    toast({ title, description: error instanceof Error ? error.message : undefined, tone: 'failed' });
  }, [toast]);
}
