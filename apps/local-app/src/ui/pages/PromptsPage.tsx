import type { PromptsController } from '@/modules/prompts/controllers/prompts.controller';
import { useState, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  promptQueries,
  promptQueryKeys,
  type PromptSummary,
  type Prompt,
  type PromptsResponse,
} from '@/ui/lib/prompts';
import { Button } from '@/ui/components/ui/button';
import { Input } from '@/ui/components/ui/input';
import { Label } from '@/ui/components/ui/label';
import { Textarea } from '@/ui/components/ui/textarea';
import { Badge } from '@/ui/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/ui/components/ui/dialog';
import { useToast } from '@/ui/hooks/use-toast';
import { X, Plus, Tag as TagIcon } from 'lucide-react';
import { useSelectedProject } from '@/ui/hooks/useProjectSelection';
import { ConfirmDialog } from '@/ui/components/shared/ConfirmDialog';
import {
  canonicalizePromptTypeTags,
  getPromptType,
  isPromptTypeTag,
  PROMPT_TYPE,
  type PromptType,
} from '@/common/prompt-type';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/components/ui/select';
import type { FetchFn } from '@/ui/lib/api-transport';
import { useFetchFactory } from '@/ui/hooks/useFetchFactory';

function promptContentPreview(content: string): string {
  return content.length > 200 ? content.slice(0, 200) + '…' : content;
}

const PROMPT_VARIABLES = [
  { token: '{agent_name}', description: 'Current agent name' },
  { token: '{project_name}', description: 'Selected project name' },
  { token: '{epic_title}', description: 'Epic title (empty when no epic)' },
  { token: '{provider_name}', description: 'Provider name (e.g., claude, codex)' },
  { token: '{profile_name}', description: 'Agent profile name' },
  { token: '{session_id}', description: 'Session UUID at launch' },
  { token: '{session_id_short}', description: '8-char session ID prefix for MCP tools' },
];

const PROMPT_TYPE_LABEL = {
  [PROMPT_TYPE.System]: 'System',
  [PROMPT_TYPE.Custom]: 'Custom',
} as const satisfies Record<PromptType, string>;

async function createPrompt(
  fetchFn: FetchFn,
  data: {
    projectId: string;
    title: string;
    content: string;
    tags?: string[];
  },
) {
  const res = await fetchFn('/api/prompts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error('Failed to create prompt');
  return res.json() as Promise<Awaited<ReturnType<PromptsController['createPrompt']>>>;
}

async function updatePrompt(fetchFn: FetchFn, id: string, data: Partial<Prompt>) {
  const res = await fetchFn(`/api/prompts/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error('Failed to update prompt');
  return res.json() as Promise<Awaited<ReturnType<PromptsController['updatePrompt']>>>;
}

async function deletePrompt(fetchFn: FetchFn, id: string) {
  const res = await fetchFn(`/api/prompts/${id}`, { method: 'DELETE' });
  if (!res.ok) throw new Error('Failed to delete prompt');
}

// Markdown Preview Component
function MarkdownPreview({ content }: { content: string }) {
  // Simple markdown-like rendering
  const renderContent = (text: string) => {
    const lines = text.split('\n');
    return lines.map((line, idx) => {
      if (line.startsWith('# ')) {
        return (
          <h1 key={idx} className="text-2xl font-bold mb-2">
            {line.substring(2)}
          </h1>
        );
      }
      if (line.startsWith('## ')) {
        return (
          <h2 key={idx} className="text-xl font-semibold mb-2">
            {line.substring(3)}
          </h2>
        );
      }
      if (line.startsWith('### ')) {
        return (
          <h3 key={idx} className="text-lg font-semibold mb-1">
            {line.substring(4)}
          </h3>
        );
      }
      if (line.startsWith('- ')) {
        return (
          <li key={idx} className="ml-4">
            {line.substring(2)}
          </li>
        );
      }
      if (line.trim() === '') {
        return <div key={idx} className="h-2" />;
      }
      return (
        <p key={idx} className="mb-2">
          {line}
        </p>
      );
    });
  };

  return (
    <div className="prose prose-sm max-w-none dark:prose-invert">{renderContent(content)}</div>
  );
}

// Tag Input Component with Autocomplete
function TagInput({
  tags,
  suggestions,
  onAddTag,
  onRemoveTag,
  onInputChange,
}: {
  tags: string[];
  suggestions: string[];
  onAddTag: (tag: string) => void;
  onRemoveTag: (tag: string) => void;
  onInputChange?: (value: string) => void;
}) {
  const [input, setInput] = useState('');
  const [showSuggestions, setShowSuggestions] = useState(false);

  const filteredSuggestions = useMemo(() => {
    if (!input) return [];
    return suggestions
      .filter(
        (suggestion) =>
          !isPromptTypeTag(suggestion) &&
          suggestion.toLowerCase().includes(input.toLowerCase()) &&
          !tags.includes(suggestion),
      )
      .slice(0, 5);
  }, [input, suggestions, tags]);

  const handleAddTag = (tag: string) => {
    const trimmed = tag.trim();
    if (isPromptTypeTag(trimmed)) {
      setInput('');
      setShowSuggestions(false);
      onInputChange?.('');
      return;
    }

    if (trimmed && !tags.includes(trimmed)) {
      onAddTag(trimmed);
      setInput('');
      setShowSuggestions(false);
      onInputChange?.('');
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      handleAddTag(input);
    } else if (e.key === 'Backspace' && !input && tags.length > 0) {
      onRemoveTag(tags[tags.length - 1]);
    }
  };

  const handleInputChange = (value: string) => {
    setInput(value);
    onInputChange?.(value);
  };

  return (
    <div className="relative">
      <div className="flex flex-wrap gap-2 p-2 border rounded-md min-h-[42px] items-center bg-background">
        {tags.map((tag) => (
          <Badge key={tag} variant="secondary" className="gap-1">
            <TagIcon className="h-3 w-3" />
            {tag}
            <button
              type="button"
              onClick={() => onRemoveTag(tag)}
              className="ml-1 hover:bg-muted rounded-full"
            >
              <X className="h-3 w-3" />
            </button>
          </Badge>
        ))}
        <input
          id="prompt-tags"
          aria-label="Tags"
          type="text"
          value={input}
          onChange={(e) => {
            handleInputChange(e.target.value);
            setShowSuggestions(true);
          }}
          onKeyDown={handleKeyDown}
          onFocus={() => setShowSuggestions(true)}
          onBlur={() => setTimeout(() => setShowSuggestions(false), 200)}
          placeholder={tags.length === 0 ? 'Add tags (label or key:value)...' : ''}
          className="flex-1 min-w-[120px] outline-none bg-transparent"
        />
      </div>
      {showSuggestions && filteredSuggestions.length > 0 && (
        <div className="absolute z-10 w-full mt-1 bg-popover border rounded-md shadow-lg">
          {filteredSuggestions.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              onClick={() => handleAddTag(suggestion)}
              className="w-full px-3 py-2 text-left hover:bg-muted transition-colors"
            >
              {suggestion}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function PromptsPage() {
  const fetchFn = useFetchFactory();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { selectedProjectId } = useSelectedProject();
  const [showDialog, setShowDialog] = useState(false);
  const [editingPrompt, setEditingPrompt] = useState<Prompt | null>(null);
  const [formData, setFormData] = useState({ title: '', content: '', tags: [] as string[] });
  const [promptType, setPromptType] = useState<PromptType>(PROMPT_TYPE.Custom);
  const [filterTag, setFilterTag] = useState('');
  const [showPreview, setShowPreview] = useState(false);
  const [pendingTagInput, setPendingTagInput] = useState('');
  const [pendingDeletePromptId, setPendingDeletePromptId] = useState<string | null>(null);

  const { data, isLoading } = useQuery({
    ...promptQueries.list(fetchFn, selectedProjectId),
    enabled: !!selectedProjectId,
  });

  const createMutation = useMutation({
    mutationFn: (data: { projectId: string; title: string; content: string; tags?: string[] }) =>
      createPrompt(fetchFn, data),
    onMutate: async (newPrompt) => {
      // Optimistic update
      await queryClient.cancelQueries({ queryKey: promptQueryKeys.project(selectedProjectId) });
      const previousData = queryClient.getQueryData(promptQueryKeys.list(selectedProjectId));

      queryClient.setQueryData(
        promptQueryKeys.list(selectedProjectId),
        (old: PromptsResponse | undefined) =>
          old && {
            ...old,
            items: [
              {
                id: 'temp-' + Date.now(),
                projectId: newPrompt.projectId,
                title: newPrompt.title,
                contentPreview: promptContentPreview(newPrompt.content),
                tags: newPrompt.tags ?? [],
                version: 1,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
              ...old.items,
            ],
          },
      );

      return { previousData };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: promptQueryKeys.project(selectedProjectId) });
      setShowDialog(false);
      resetForm();
      toast({
        title: 'Success',
        description: 'Prompt created successfully',
      });
    },
    onError: (error, variables, context) => {
      if (context?.previousData) {
        queryClient.setQueryData(promptQueryKeys.list(selectedProjectId), context.previousData);
      }
      toast({
        title: 'Error',
        description: error instanceof Error ? error.message : 'Failed to create prompt',
        variant: 'destructive',
      });
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, data }: { id: string; data: Partial<Prompt> }) =>
      updatePrompt(fetchFn, id, data),
    onMutate: async ({ id, data }) => {
      await queryClient.cancelQueries({ queryKey: promptQueryKeys.project(selectedProjectId) });
      const previousData = queryClient.getQueryData(promptQueryKeys.list(selectedProjectId));

      queryClient.setQueryData(
        promptQueryKeys.list(selectedProjectId),
        (old: PromptsResponse | undefined) => {
          if (!old) return old;
          const { content, ...summaryUpdates } = data;
          return {
            ...old,
            items: old.items.map((p) =>
              p.id === id
                ? {
                    ...p,
                    ...summaryUpdates,
                    ...(content === undefined
                      ? {}
                      : { contentPreview: promptContentPreview(content) }),
                    updatedAt: new Date().toISOString(),
                  }
                : p,
            ),
          };
        },
      );

      return { previousData };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: promptQueryKeys.project(selectedProjectId) });
      setShowDialog(false);
      setEditingPrompt(null);
      resetForm();
      toast({
        title: 'Success',
        description: 'Prompt updated successfully',
      });
    },
    onError: (error, variables, context) => {
      if (context?.previousData) {
        queryClient.setQueryData(promptQueryKeys.list(selectedProjectId), context.previousData);
      }
      toast({
        title: 'Error',
        description: error instanceof Error ? error.message : 'Failed to update prompt',
        variant: 'destructive',
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deletePrompt(fetchFn, id),
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: promptQueryKeys.project(selectedProjectId) });
      const previousData = queryClient.getQueryData(promptQueryKeys.list(selectedProjectId));

      queryClient.setQueryData(
        promptQueryKeys.list(selectedProjectId),
        (old: PromptsResponse | undefined) =>
          old && {
            ...old,
            items: old.items.filter((p) => p.id !== id),
          },
      );

      return { previousData };
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: promptQueryKeys.project(selectedProjectId) });
      toast({
        title: 'Success',
        description: 'Prompt deleted successfully',
      });
    },
    onError: (error, variables, context) => {
      if (context?.previousData) {
        queryClient.setQueryData(promptQueryKeys.list(selectedProjectId), context.previousData);
      }
      toast({
        title: 'Error',
        description: error instanceof Error ? error.message : 'Failed to delete prompt',
        variant: 'destructive',
      });
    },
  });

  const resetForm = () => {
    setFormData({ title: '', content: '', tags: [] });
    setPromptType(PROMPT_TYPE.Custom);
    setEditingPrompt(null);
    setShowPreview(false);
    setPendingTagInput('');
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProjectId) {
      toast({
        title: 'Error',
        description: 'Please select a project first',
        variant: 'destructive',
      });
      return;
    }

    // Add any pending tag input before submitting
    let finalTags = formData.tags;
    if (pendingTagInput.trim()) {
      const trimmed = pendingTagInput.trim();
      if (!isPromptTypeTag(trimmed) && !finalTags.includes(trimmed)) {
        finalTags = [...formData.tags, trimmed];
      }
    }
    finalTags = canonicalizePromptTypeTags(finalTags, promptType);

    if (editingPrompt) {
      updateMutation.mutate({
        id: editingPrompt.id,
        data: {
          title: formData.title,
          content: formData.content,
          tags: finalTags,
          version: editingPrompt.version,
        },
      });
    } else {
      createMutation.mutate({
        projectId: selectedProjectId,
        title: formData.title,
        content: formData.content,
        tags: finalTags,
      });
    }
  };

  const handleEdit = async (prompt: PromptSummary) => {
    try {
      const response = await fetchFn(`/api/prompts/${prompt.id}`);
      if (!response.ok) {
        throw new Error('Failed to fetch prompt');
      }
      const fullPrompt: Prompt = await response.json();
      setEditingPrompt(fullPrompt);
      setFormData({
        title: fullPrompt.title,
        content: fullPrompt.content,
        tags: fullPrompt.tags.filter((tag) => !isPromptTypeTag(tag)),
      });
      setPromptType(getPromptType(fullPrompt.tags, PROMPT_TYPE.System));
      setPendingTagInput('');
      setShowDialog(true);
    } catch {
      toast({
        title: 'Error',
        description: 'Failed to load prompt for editing',
        variant: 'destructive',
      });
    }
  };

  const handleDelete = (id: string) => {
    setPendingDeletePromptId(id);
  };

  const handleConfirmDelete = () => {
    if (!pendingDeletePromptId) {
      return;
    }
    deleteMutation.mutate(pendingDeletePromptId);
    setPendingDeletePromptId(null);
  };

  const filteredPrompts = useMemo(() => {
    return (
      data?.items.filter(
        (prompt: PromptSummary) =>
          !filterTag || prompt.tags.some((tag) => !isPromptTypeTag(tag) && tag === filterTag),
      ) || []
    );
  }, [data, filterTag]);

  const allTags = useMemo(() => {
    return Array.from(
      new Set(
        data?.items.flatMap((prompt: PromptSummary) =>
          prompt.tags.filter((tag) => !isPromptTypeTag(tag)),
        ) || [],
      ),
    ) as string[];
  }, [data]);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Label htmlFor="filter-tag">Filter by tag:</Label>
          <select
            id="filter-tag"
            value={filterTag}
            onChange={(e) => setFilterTag(e.target.value)}
            className="h-10 min-w-0 max-w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <option value="">All</option>
            {allTags.map((tag) => (
              <option key={tag} value={tag}>
                {tag}
              </option>
            ))}
          </select>
          {filterTag && (
            <Button variant="outline" size="sm" onClick={() => setFilterTag('')}>
              Clear
            </Button>
          )}
        </div>
        <Button
          className="ml-auto"
          onClick={() => {
            resetForm();
            setShowDialog(true);
          }}
        >
          <Plus className="h-4 w-4 mr-2" />
          Create Prompt
        </Button>
      </div>

      {isLoading && <p className="text-muted-foreground">Loading...</p>}

      {data && (
        <div className="grid gap-4">
          {filteredPrompts.map((prompt: PromptSummary) => (
            <div key={prompt.id} className="border rounded-lg p-4 bg-card">
              <div className="flex justify-between items-start mb-3">
                <div className="flex-1">
                  <h3 className="text-lg font-semibold">{prompt.title}</h3>
                  <p className="text-sm text-muted-foreground">
                    Version {prompt.version} • Updated{' '}
                    {new Date(prompt.updatedAt).toLocaleDateString()}
                  </p>
                  <Badge className="mt-2" variant="outline">
                    Type: {PROMPT_TYPE_LABEL[getPromptType(prompt.tags, PROMPT_TYPE.System)]}
                  </Badge>
                </div>
                <div className="flex gap-2">
                  <Button variant="outline" size="sm" onClick={() => handleEdit(prompt)}>
                    Edit
                  </Button>
                  <Button variant="destructive" size="sm" onClick={() => handleDelete(prompt.id)}>
                    Delete
                  </Button>
                </div>
              </div>
              <pre className="bg-muted p-3 rounded-md overflow-auto max-h-48 text-sm mb-3 font-mono whitespace-pre-wrap break-words">
                {prompt.contentPreview}
              </pre>
              {prompt.tags.some((tag) => !isPromptTypeTag(tag)) && (
                <div className="flex flex-wrap gap-2">
                  {prompt.tags
                    .filter((tag) => !isPromptTypeTag(tag))
                    .map((tag) => (
                      <Badge key={tag} variant="secondary">
                        <TagIcon className="h-3 w-3 mr-1" />
                        {tag}
                      </Badge>
                    ))}
                </div>
              )}
            </div>
          ))}
          {filteredPrompts.length === 0 && (
            <p className="text-center text-muted-foreground py-8">
              No prompts found. Create your first prompt to get started.
            </p>
          )}
        </div>
      )}

      <Dialog open={showDialog} onOpenChange={setShowDialog}>
        <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{editingPrompt ? 'Edit Prompt' : 'Create Prompt'}</DialogTitle>
            <DialogDescription>
              {editingPrompt
                ? 'Update prompt details, content, and tags.'
                : 'Create a reusable prompt for this project.'}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-6 md:grid-cols-[minmax(0,1fr)_280px]">
            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <Label htmlFor="prompt-type">Type</Label>
                <Select
                  value={promptType}
                  onValueChange={(value: PromptType) => setPromptType(value)}
                >
                  <SelectTrigger id="prompt-type">
                    <SelectValue placeholder="Select prompt type" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={PROMPT_TYPE.System}>System</SelectItem>
                    <SelectItem value={PROMPT_TYPE.Custom}>Custom</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div>
                <Label htmlFor="title">Title *</Label>
                <Input
                  id="title"
                  type="text"
                  value={formData.title}
                  onChange={(e) => setFormData({ ...formData, title: e.target.value })}
                  required
                  placeholder="Enter prompt title"
                />
              </div>

              <div>
                <div className="flex justify-between items-center mb-2">
                  <Label htmlFor="content">Content *</Label>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setShowPreview(!showPreview)}
                  >
                    {showPreview ? 'Edit' : 'Preview'}
                  </Button>
                </div>
                {showPreview ? (
                  <div className="border rounded-md p-4 min-h-[300px] bg-muted/50">
                    {formData.content ? (
                      <MarkdownPreview content={formData.content} />
                    ) : (
                      <p className="text-muted-foreground">No content to preview</p>
                    )}
                  </div>
                ) : (
                  <Textarea
                    id="content"
                    value={formData.content}
                    onChange={(e) => setFormData({ ...formData, content: e.target.value })}
                    required
                    placeholder="Enter prompt content (supports markdown)"
                    className="min-h-[300px] font-mono"
                  />
                )}
              </div>

              <div>
                <Label htmlFor="prompt-tags">Tags</Label>
                <TagInput
                  tags={formData.tags}
                  suggestions={allTags}
                  onAddTag={(tag) => setFormData({ ...formData, tags: [...formData.tags, tag] })}
                  onRemoveTag={(tag) =>
                    setFormData({ ...formData, tags: formData.tags.filter((t) => t !== tag) })
                  }
                  onInputChange={setPendingTagInput}
                />
                <p className="text-sm text-muted-foreground mt-1">
                  Supports both single labels (e.g., "bug") and key:value pairs (e.g.,
                  "category:feature"). Press Enter or comma to add.
                </p>
              </div>

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setShowDialog(false);
                    resetForm();
                  }}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={createMutation.isPending || updateMutation.isPending}
                >
                  {editingPrompt ? 'Update' : 'Create'}
                </Button>
              </DialogFooter>
            </form>

            <aside className="rounded-md border bg-muted/50 p-4 space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-foreground">Available Variables</h3>
                <p className="text-xs text-muted-foreground mt-1">
                  These placeholders are replaced when a session starts.
                </p>
              </div>
              <div className="space-y-3 text-sm">
                {PROMPT_VARIABLES.map((variable) => (
                  <div key={variable.token} className="space-y-1">
                    <code className="font-mono text-xs bg-background/60 px-2 py-1 rounded">
                      {variable.token}
                    </code>
                    <p className="text-xs text-muted-foreground">{variable.description}</p>
                  </div>
                ))}
              </div>
            </aside>
          </div>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={pendingDeletePromptId !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingDeletePromptId(null);
          }
        }}
        onConfirm={handleConfirmDelete}
        title="Delete prompt?"
        description="Are you sure you want to delete this prompt?"
        confirmText="Delete"
        cancelText="Cancel"
        variant="destructive"
      />
    </div>
  );
}
