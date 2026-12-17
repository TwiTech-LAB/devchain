import { BoardPageView } from '@/ui/pages/board/BoardPageView';
import { ExternalBoardNav } from '@/ui/components/board/ExternalBoardNav';
import { useBoardPageController } from '@/ui/hooks/useBoardPageController';

export function BoardPage() {
  const presentation = useBoardPageController();
  return <BoardPageView presentation={presentation} sourceNav={<ExternalBoardNav />} />;
}
