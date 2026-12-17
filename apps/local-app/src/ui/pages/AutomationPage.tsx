import { useState } from 'react';
import { Eye, Bell, Clock } from 'lucide-react';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/ui/components/ui/tabs';
import { WatchersTab } from '@/ui/components/automation/WatchersTab';
import { SubscribersTab } from '@/ui/components/automation/SubscribersTab';
import { ScheduledEpicsTab } from '@/ui/components/automation/ScheduledEpicsTab';

type TabValue = 'watchers' | 'subscribers' | 'scheduled-epics';

export function AutomationPage() {
  const [activeTab, setActiveTab] = useState<TabValue>('watchers');

  return (
    <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as TabValue)}>
      <TabsList aria-label="Automation" className="h-auto flex-wrap justify-start">
        <TabsTrigger value="watchers">
          <Eye className="w-4 h-4 mr-2" />
          Watchers
        </TabsTrigger>
        <TabsTrigger value="subscribers">
          <Bell className="w-4 h-4 mr-2" />
          Subscribers
        </TabsTrigger>
        <TabsTrigger value="scheduled-epics">
          <Clock className="w-4 h-4 mr-2" />
          Scheduled Epics
        </TabsTrigger>
      </TabsList>

      <TabsContent className="mt-3" value="watchers">
        <WatchersTab />
      </TabsContent>
      <TabsContent className="mt-3" value="subscribers">
        <SubscribersTab />
      </TabsContent>
      <TabsContent className="mt-3" value="scheduled-epics">
        <ScheduledEpicsTab />
      </TabsContent>
    </Tabs>
  );
}
