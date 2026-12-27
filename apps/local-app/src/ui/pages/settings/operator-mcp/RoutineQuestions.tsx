import { useId, useState } from 'react';
import { useIsMutating, useMutation, useQuery } from '@tanstack/react-query';
import { useHomeQueryClient } from '@/ui/components/BackendBoundary';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import { Button } from '@/ui/components/ui/button';
import { Switch } from '@/ui/components/ui/switch';
import { fetchRoutineAnswers, updateRoutineAnswers } from '@/ui/lib/operator-mcp';
import { useConfirmationFocus } from './useConfirmationFocus';

const queryKey = ['operator-mcp', 'routine-answers'] as const;

export function RoutineQuestions() {
  const title = useId();
  const client = useHomeQueryClient();
  const [confirm, setConfirm] = useState(false);
  const { trigger, heading, onCloseAutoFocus } = useConfirmationFocus();
  const pending = useIsMutating({ mutationKey: queryKey }, client) > 0;
  const query = useQuery(
    { queryKey, queryFn: fetchRoutineAnswers, enabled: !pending, retry: false },
    client,
  );
  const change = useMutation(
    {
      mutationKey: queryKey,
      mutationFn: updateRoutineAnswers,
      onMutate: () => client.cancelQueries({ queryKey }),
      onSuccess: (data) => client.setQueryData(queryKey, data),
      onError: () => client.invalidateQueries({ queryKey }),
    },
    client,
  );
  const { data } = query;
  const busy = pending || query.isFetching || query.isError;
  return (
    <section
      aria-labelledby={title}
      aria-busy={pending || query.isFetching}
      className="space-y-3 rounded-lg border bg-card p-4 text-sm"
    >
      <h3 ref={heading} tabIndex={-1} id={title} className="text-base font-semibold">
        Routine questions
      </h3>
      <p>
        Turning a project on grants no access by itself. Only apps with Full access and “May answer
        routine questions for me” can answer. Each app decides which questions are routine.
        Permission prompts always stay with you.
      </p>
      <p className="text-muted-foreground">
        For an existing app, reconnect it, choose “Replace connection” and check “May answer routine
        questions for me”.
      </p>
      {query.isError ? (
        <div role="alert">
          Could not load routine question settings from Home.{' '}
          <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
            Retry
          </Button>
        </div>
      ) : (
        !data && <p>Loading projects…</p>
      )}
      {change.isError && (
        <p role="alert">Could not confirm the change. Check the current settings on Home.</p>
      )}
      {data?.unreadable && (
        <div role="alert" className="space-y-2 rounded-md border p-3">
          <p>Home cannot read these settings. Routine answers are off for all projects.</p>
          <Button
            ref={trigger}
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => setConfirm(true)}
          >
            Repair settings
          </Button>
          <ConfirmDialog
            open={confirm}
            onOpenChange={setConfirm}
            onCloseAutoFocus={onCloseAutoFocus}
            title="Repair routine question settings?"
            description="This replaces the unreadable settings and keeps routine answers off for every current project. You can turn them on individually afterwards."
            confirmText="Repair and keep all off"
            confirmDisabled={busy}
            onConfirm={() => change.mutate({ repair: true })}
          />
        </div>
      )}
      {data &&
        (data.projects.length === 0 ? (
          <p>No projects on Home.</p>
        ) : (
          <fieldset className="min-w-0">
            <legend className="font-medium">Operators may answer routine questions</legend>
            {data.projects.map((project) => (
              <label
                key={project.id}
                className="flex items-center justify-between gap-3 border-b py-2 last:border-b-0"
              >
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {project.name}
                  <span className="block text-xs text-muted-foreground">
                    {project.workspace && project.workspace + ' · '}
                    {project.remote ?? 'Home'}
                  </span>
                </span>
                <Switch
                  checked={project.enabled}
                  disabled={busy || data.unreadable}
                  aria-label={'Operators may answer routine questions for ' + project.name}
                  onCheckedChange={(enabled) => change.mutate({ projectId: project.id, enabled })}
                />
              </label>
            ))}
          </fieldset>
        ))}
    </section>
  );
}
