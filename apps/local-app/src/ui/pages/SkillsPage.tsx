import { useEffect, useState } from 'react';
import { BarChart3, Sparkles } from 'lucide-react';
import { SkillDetailDrawer } from '@/ui/components/skills/SkillDetailDrawer';
import { SkillsListTab } from '@/ui/components/skills/SkillsListTab';
import { SkillsStatsTab } from '@/ui/components/skills/SkillsStatsTab';
import { SourcesPopover } from '@/ui/components/skills/SourcesPopover';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/ui/components/ui/tabs';

type SkillsTabValue = 'skills' | 'stats';

export function SkillsPage() {
  const [activeTab, setActiveTab] = useState<SkillsTabValue>('skills');
  const [toolbarTarget, setToolbarTarget] = useState<HTMLDivElement | null>(null);
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null);

  useEffect(() => {
    if (activeTab !== 'skills') {
      setSelectedSkillId(null);
    }
  }, [activeTab]);

  return (
    <>
      <Tabs
        value={activeTab}
        onValueChange={(value) => setActiveTab(value as SkillsTabValue)}
        className="flex h-full min-h-0 flex-col gap-3"
      >
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <TabsList aria-label="Skill views">
            <TabsTrigger value="skills" className="gap-1 px-1.5 sm:gap-2 sm:px-3">
              <Sparkles className="h-4 w-4" />
              Skills
            </TabsTrigger>
            <TabsTrigger value="stats" className="gap-1 px-1.5 sm:gap-2 sm:px-3">
              <BarChart3 className="h-4 w-4" />
              Stats
            </TabsTrigger>
          </TabsList>
          <SourcesPopover />
          <div ref={setToolbarTarget} className="contents" />
        </div>

        <TabsContent value="skills" className="mt-0 min-h-40 flex-1">
          <SkillsListTab toolbarTarget={toolbarTarget} onSelectSkill={setSelectedSkillId} />
        </TabsContent>

        <TabsContent value="stats" className="mt-0">
          <SkillsStatsTab />
        </TabsContent>
      </Tabs>

      <SkillDetailDrawer skillId={selectedSkillId} onClose={() => setSelectedSkillId(null)} />
    </>
  );
}
