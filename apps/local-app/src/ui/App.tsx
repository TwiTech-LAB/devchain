import { Routes, Route, Navigate } from 'react-router-dom';
import { Layout } from './components/Layout';
import { ProjectsPage } from './pages/ProjectsPage';
import { PromptsPage } from './pages/PromptsPage';
import { ProfilesPage } from './pages/ProfilesPage';
import { ProvidersPage } from './pages/ProvidersPage';
import { VaultPage } from './pages/VaultPage';
import { AgentsPage } from './pages/AgentsPage';
import { TeamsPage } from './pages/TeamsPage';
import { StatusesPage } from './pages/StatusesPage';
import { BoardPage } from './pages/BoardPage';
import { ExternalBoardMyWorkRoute } from './pages/board/ExternalBoardMyWorkPage';
import { ExternalBoardKanbanPage } from './pages/board/ExternalBoardKanbanPage';
import { ExternalLinkedTaskRoute } from './pages/board/ExternalLinkedTaskPage';
import { EpicDetailPage } from './pages/EpicDetailPage';
import { ChatPage } from './pages/ChatPage';
import { SettingsPage } from './pages/SettingsPage';
import { EventsPage } from './pages/EventsPage';
import { MessagesPage } from './pages/MessagesPage';
import { AutomationPage } from './pages/AutomationPage';
import { ReviewsPageWithSuspense } from './pages/ReviewsPage.lazy';
import { AnalyticsPage } from './pages/AnalyticsPage';
import { RemediationDraftProvider } from './components/analytics/RemediationDrafts';
import { ReviewDetailPageWithSuspense } from './pages/ReviewDetailPage.lazy';
import { NotFoundPage } from './pages/NotFoundPage';
import { ProjectSelectionProvider } from './hooks/useProjectSelection';
import { BackendProvider } from './lib/backend-provider';
import { BackendBoundary, HomeQueryScope } from './components/BackendBoundary';
import { RecordsDisabledPage } from './pages/RecordsDisabledPage';
import { RegistryPage } from './pages/RegistryPage';
import { SkillsPage } from './pages/SkillsPage';
import { PluginsPage } from './pages/PluginsPage';
import { RuntimeProvider, useRuntime } from './hooks/useRuntime';
import { CloudCallbackPage } from './components/cloud/CloudCallbackPage';
import { CloudPage } from './pages/CloudPage';
import { RouteErrorBoundary } from './components/ErrorBoundary';

export function App() {
  return (
    <RuntimeProvider>
      <AppRoutes />
    </RuntimeProvider>
  );
}

function AppRoutes() {
  const { runtimeLoading, cloudUiEnabled } = useRuntime();
  const runtimeLoadingElement = (
    <div className="px-2 py-4 text-sm text-muted-foreground">Loading runtime...</div>
  );

  return (
    <Routes>
      {/* Cloud OAuth/magic-link callback — outside Layout */}
      <Route
        path="/auth/cloud/callback"
        element={
          runtimeLoading ? (
            runtimeLoadingElement
          ) : cloudUiEnabled ? (
            <CloudCallbackPage />
          ) : (
            <NotFoundPage />
          )
        }
      />

      {/* Main App Routes */}
      <Route
        path="/*"
        element={
          <ProjectSelectionProvider>
            <BackendProvider>
              <RemediationDraftProvider>
                <BackendBoundary>
                  <Layout>
                    <RouteErrorBoundary>
                      <Routes>
                        <Route path="/" element={<Navigate to="/projects" replace />} />
                        <Route
                          path="/projects"
                          element={
                            <HomeQueryScope>
                              <ProjectsPage />
                            </HomeQueryScope>
                          }
                        />
                        <Route path="/registry" element={<RegistryPage />} />
                        <Route path="/skills" element={<SkillsPage />} />
                        <Route path="/plugins" element={<PluginsPage />} />
                        <Route path="/prompts" element={<PromptsPage />} />
                        <Route path="/profiles" element={<ProfilesPage />} />
                        <Route path="/providers" element={<ProvidersPage />} />
                        <Route path="/vault" element={<VaultPage />} />
                        <Route path="/agents" element={<AgentsPage />} />
                        <Route path="/teams" element={<TeamsPage />} />
                        <Route path="/statuses" element={<StatusesPage />} />
                        <Route path="/board" element={<BoardPage />} />
                        <Route path="/board/:provider" element={<ExternalBoardMyWorkRoute />} />
                        <Route
                          path="/board/:provider/linked/:epicId"
                          element={<ExternalLinkedTaskRoute />}
                        />
                        <Route
                          path="/board/:provider/:workAreaId"
                          element={<ExternalBoardKanbanPage />}
                        />
                        <Route
                          path="/chat"
                          element={runtimeLoading ? runtimeLoadingElement : <ChatPage />}
                        />
                        <Route
                          path="/reviews"
                          element={
                            runtimeLoading ? runtimeLoadingElement : <ReviewsPageWithSuspense />
                          }
                        />
                        <Route
                          path="/reviews/:reviewId"
                          element={
                            runtimeLoading ? (
                              runtimeLoadingElement
                            ) : (
                              <ReviewDetailPageWithSuspense />
                            )
                          }
                        />
                        <Route path="/analytics" element={<AnalyticsPage />} />
                        <Route path="/records" element={<RecordsDisabledPage />} />
                        <Route path="/epics/:id" element={<EpicDetailPage />} />
                        <Route path="/events" element={<EventsPage />} />
                        <Route path="/messages" element={<MessagesPage />} />
                        <Route path="/automation" element={<AutomationPage />} />
                        <Route
                          path="/cloud"
                          element={
                            runtimeLoading ? (
                              runtimeLoadingElement
                            ) : cloudUiEnabled ? (
                              <HomeQueryScope>
                                <CloudPage />
                              </HomeQueryScope>
                            ) : (
                              <NotFoundPage />
                            )
                          }
                        />
                        <Route path="/settings" element={<SettingsPage />} />
                        <Route path="*" element={<NotFoundPage />} />
                      </Routes>
                    </RouteErrorBoundary>
                  </Layout>
                </BackendBoundary>
              </RemediationDraftProvider>
            </BackendProvider>
          </ProjectSelectionProvider>
        }
      />
    </Routes>
  );
}
